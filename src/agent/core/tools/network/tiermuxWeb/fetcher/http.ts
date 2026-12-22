import type { Fetcher, FetcherResult, FetcherOptions, FetcherSource } from "./types";
import { DEFAULT_FETCHER_OPTIONS, truncateContent } from "./types";
import { LRUCache, InflightMap } from "../cache";
import { TIERMUXWEB_CONFIG } from "../config";
import { safeFetch } from "./safe-fetch";

interface DomNode {
  textContent: string | null;
  querySelector(sel: string): DomNode | null;
  querySelectorAll(sel: string): DomNode[];
  remove(): void;
  href?: string;
}
interface DomDocument {
  title: string;
  body: DomNode | null;
  querySelector(sel: string): DomNode | null;
  querySelectorAll(sel: string): DomNode[];
}
type JSDOMConstructor = new (html: string) => { window: { document: DomDocument } };

const cache = new LRUCache<FetcherResult>(TIERMUXWEB_CONFIG.cacheMaxEntries, TIERMUXWEB_CONFIG.cacheTTL);
const inflight = new InflightMap<FetcherResult | null>();

/** The cache/inflight key. Both options change the RESULT (links present or not, content cut to
 *  a different length), so keying on the bare URL served a link-less body to a later browse that
 *  asked for links (audit 2026-12-22). */
export function fetcherCacheKey(
  url: string,
  opts: { extractLinks?: boolean; maxContentLength?: number } = {},
): string {
  const links = (opts.extractLinks ?? DEFAULT_FETCHER_OPTIONS.extractLinks) ? 1 : 0;
  const max = opts.maxContentLength ?? DEFAULT_FETCHER_OPTIONS.maxContentLength;
  return `${url}|links:${links}|max:${max}`;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const BODY_READ_TIMEOUT_MS = 15_000;

/** `res.text()` has no size or time limit once headers are in; a slow-drip or multi-GB body
 *  would hold the turn. Reads up to `maxBytes`, then aborts the connection. */
async function readTextCapped(res: Response, maxBytes: number, ctrl: AbortController): Promise<string> {
  if (!res.body) return "";
  const timer = setTimeout(() => ctrl.abort(), BODY_READ_TIMEOUT_MS);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } finally {
    clearTimeout(timer);
    if (bytes >= maxBytes) ctrl.abort();
    reader.releaseLock();
  }
  return out;
}

/** jsdom (~15 MB) is loaded lazily on first use — the chain usually succeeds via markdown/RSS/
 *  github-raw first. Dynamic import() keeps it external in esbuild and resolved at runtime. */
let jsdomCtorPromise: Promise<JSDOMConstructor> | undefined;
function loadJSDOM(): Promise<JSDOMConstructor> {
  if (!jsdomCtorPromise) jsdomCtorPromise = import("jsdom").then((m) => m.JSDOM as unknown as JSDOMConstructor);
  return jsdomCtorPromise;
}

function normalizeText(text: string): string {
  return text
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
}

function stripNoiseNodes(el: DomNode): void {
  const removeSelectors = [
    "script", "style", "noscript", "svg", "iframe",
    "nav", "header", "footer", "aside",
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    ".nav", ".navbar", ".sidebar", ".toc", ".breadcrumb", ".menu",
    ".header", ".footer", ".breadcrumbs",
    ".alert", ".notification", ".toast", ".banner",
    ".search", ".searchbar", ".cookie", ".gdpr",
    ".ad", ".ads", ".advertisement",
    ".edit", ".feedback", ".contributors",
    ".prev-next", ".pagination",
    "[aria-hidden='true']", ".sr-only", ".visually-hidden",
    "button", ".btn", ".button", ".copy", ".copy-button",
    ".code-example .example-header", ".example-header",
    ".toolbar", ".code-toolbar", ".language-label",
    ".on-this-page", ".table-of-contents", ".toc-tree",
    ".metadata", ".page-metadata", ".article-meta",
    ".related", ".seealso", ".see-also",
  ];
  for (const sel of removeSelectors) {
    el.querySelectorAll(sel).forEach((n: DomNode) => n.remove());
  }
}

function extractMainContent(JSDOM: JSDOMConstructor, html: string): { title: string; text: string; selector: string } | null {
  try {
    const dom = new JSDOM(html);
    const doc = dom.window.document;

    const title = doc.title || "";

    const selectors = [
      "article", "main", '[role="main"]', "#mw-content-text",
      ".content", ".post-content", ".article-content",
      "#content", ".markdown-body", ".readme",
    ];

    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (el) {
        stripNoiseNodes(el);
        const text = normalizeText(el.textContent || "");
        if (text.length > 100) {
          return { title, text, selector: sel };
        }
      }
    }

    if (doc.body) {
      stripNoiseNodes(doc.body);
      const bodyText = normalizeText(doc.body.textContent || "");
      if (bodyText.length > 100) {
        return { title, text: bodyText, selector: "body" };
      }
    }
  } catch {}
  return null;
}

function detectSpa(html: string): boolean {
  return /__next|data-reactroot|data-v-app|ng-version|<div id="app"/.test(html);
}

function extractLinksFromHtml(JSDOM: JSDOMConstructor, html: string): { text: string; href: string }[] {
  try {
    const dom = new JSDOM(html);
    const doc = dom.window.document;
    return Array.from(doc.querySelectorAll("a[href]"))
      .map((el: DomNode) => ({
        text: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 100),
        href: el.href || "",
      }))
      .filter((l) => l.href.startsWith("http") && l.text.length > 2);
  } catch {
    return [];
  }
}

export const httpFetcher: Fetcher = {
  name: "http-jsdom",
  priority: 40,

  canHandle(_url: string): boolean {
    return true;
  },

  async fetch(url: string, opts?: FetcherOptions): Promise<FetcherResult | null> {
    const maxContentLength = opts?.maxContentLength ?? DEFAULT_FETCHER_OPTIONS.maxContentLength;
    const timeout = opts?.timeout ?? DEFAULT_FETCHER_OPTIONS.timeout;
    const shouldExtractLinks = opts?.extractLinks ?? DEFAULT_FETCHER_OPTIONS.extractLinks;

    const cacheKey = fetcherCacheKey(url, { extractLinks: shouldExtractLinks, maxContentLength });
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    return inflight.getOrSet(cacheKey, async () => {
      const start = Date.now();

      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeout);
        let res: Response;
        try {
          res = await safeFetch(url, {
            signal: ctrl.signal,
            headers: {
              "User-Agent": TIERMUXWEB_CONFIG.userAgent,
              Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain,*/*;q=0.1",
              "Accept-Language": "en-US,en;q=0.9",
            },
          });
        } finally {
          // Cleared on the throw path too — an SSRF block left the abort timer armed for the
          // whole timeout window (audit 2026-12-22).
          clearTimeout(timer);
        }

        if (!res.ok) return null;

        const contentType = res.headers.get("content-type") || "";
        if (!contentType.includes("text/html") && !contentType.includes("text/plain") && !contentType.includes("application/xhtml")) {
          return null;
        }

        const html = await readTextCapped(res, MAX_BODY_BYTES, ctrl);
        if (html.length < 200) return null;

        // jsdom loaded lazily — only when we actually have HTML to parse.
        const JSDOM = await loadJSDOM();
        const content = extractMainContent(JSDOM, html);
        if (!content) return null;

        const isSpa = detectSpa(html);
        const links = shouldExtractLinks ? extractLinksFromHtml(JSDOM, html) : undefined;
        const ms = Date.now() - start;

        const result: FetcherResult = {
          url,
          finalUrl: res.url || url,
          title: content.title,
          content: truncateContent(content.text, maxContentLength),
          isSpa,
          contentSource: "http-jsdom" as FetcherSource,
          links,
          fetcherName: "http-jsdom",
          ms,
        };

        cache.set(cacheKey, result);
        return result;
      } catch {
        return null;
      }
    });
  },
};
