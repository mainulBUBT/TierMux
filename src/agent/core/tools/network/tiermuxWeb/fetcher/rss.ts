import type { Fetcher, FetcherResult, FetcherOptions, FetcherSource } from "./types";
import { DEFAULT_FETCHER_OPTIONS, truncateContent, fetcherCacheKey } from "./types";
import { decodeHtmlEntities } from "../text";
import { LRUCache, InflightMap } from "../cache";
import { safeFetch } from "./safe-fetch";

const cache = new LRUCache<FetcherResult>(200, 30 * 60 * 1000);
const inflight = new InflightMap<FetcherResult | null>();

const FEED_PATHS = ["/feed.xml", "/rss.xml", "/atom.xml", "/feed/", "/rss/", "/index.xml"];

/** Feed titles carry numeric entities (`&#8230;`, `&#x27;`) that the hand-rolled five-entity
 *  decode missed, so they reached the model literally (audit 2026-12-22). */
export function stripFeedText(xml: string): string {
  // A CDATA-wrapped description keeps its `]]>` tail once the tags are gone, so snippets came
  // out as "]]> Hi" (audit 2026-12-22).
  return decodeHtmlEntities(
    xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
  );
}

function extractFeedTitle(xml: string): string {
  const match = xml.match(/<title[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/title>/)
    || xml.match(/<title[^>]*>([\s\S]*?)<\/title>/);
  return match ? stripFeedText(match[1]).slice(0, 100) : "";
}

function extractFeedItems(xml: string): { title: string; url: string; snippet: string }[] {
  const itemBlocks = xml.match(/<item[\s\S]*?<\/item>/g)
    || xml.match(/<entry[\s\S]*?<\/entry>/g)
    || [];

  return itemBlocks.slice(0, 25).map((block) => {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/);
    const linkMatch = block.match(/<link[^>]*href="([^"]+)"[^>]*\/?>/)
      || block.match(/<link>([^<]+)<\/link>/);
    const descMatch = block.match(/<description[^>]*>([\s\S]*?)<\/description>/)
      || block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)
      || block.match(/<content[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/content>/);

    return {
      title: titleMatch ? stripFeedText(titleMatch[1]).slice(0, 120) : "",
      url: linkMatch ? linkMatch[1] : "",
      snippet: descMatch ? stripFeedText(descMatch[1]).slice(0, 300) : "",
    };
  }).filter((item) => item.title || item.url);
}

function looksLikeFeed(text: string): boolean {
  return text.includes("<rss") || text.includes("<feed") || text.includes("<channel");
}

export const rssFetcher: Fetcher = {
  name: "rss",
  priority: 30,

  canHandle(url: string): boolean {
    try {
      const pathname = new URL(url).pathname.toLowerCase();
      return /\/(blog|feed|rss|news|articles?|posts?)\/?$/.test(pathname)
        || pathname.includes("/feed")
        || pathname.includes("/rss")
        || pathname.endsWith(".xml");
    } catch {
      return false;
    }
  },

  async fetch(url: string, opts?: FetcherOptions): Promise<FetcherResult | null> {
    const maxContentLength = opts?.maxContentLength ?? DEFAULT_FETCHER_OPTIONS.maxContentLength;
    const timeout = opts?.timeout ?? DEFAULT_FETCHER_OPTIONS.timeout;

    const cacheKey = fetcherCacheKey(url, { maxContentLength });
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    // Try the URL as given first (it may already point directly at a feed,
    // possibly at a non-root path like /blog/feed.xml), then probe common
    // root-level feed paths as fallbacks.
    const candidates = [url, ...FEED_PATHS.map((p) => {
      try {
        const base = new URL(url);
        base.pathname = p;
        return base.toString();
      } catch {
        return "";
      }
    })].filter(Boolean).filter((c, i, arr) => arr.indexOf(c) === i);

    return inflight.getOrSet(cacheKey, async () => {
      const start = Date.now();

      for (const feedUrl of candidates) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), timeout);
          let res: Response;
          try {
            res = await safeFetch(feedUrl, {
              signal: ctrl.signal,
              headers: { Accept: "application/rss+xml, application/atom+xml, text/xml, */*" },
            });
          } finally {
            clearTimeout(timer);
          }

          if (!res.ok) continue;

          const xml = await res.text();
          if (!looksLikeFeed(xml)) continue;

          const title = extractFeedTitle(xml);
          const items = extractFeedItems(xml);
          if (items.length === 0) continue;

          const content = items.map((item, i) => {
            let line = `[${i + 1}] ${item.title}`;
            if (item.url) line += `\n    ${item.url}`;
            if (item.snippet) line += `\n    ${item.snippet.slice(0, 150)}`;
            return line;
          }).join("\n\n");

          const ms = Date.now() - start;
          const result: FetcherResult = {
            url,
            finalUrl: feedUrl,
            title: title || `Feed (${items.length} items)`,
            content: truncateContent(content, maxContentLength),
            isSpa: false,
            contentSource: "rss" as FetcherSource,
            fetcherName: "rss",
            ms,
          };

          cache.set(cacheKey, result);
          return result;
        } catch {
          continue;
        }
      }

      return null;
    });
  },
};
