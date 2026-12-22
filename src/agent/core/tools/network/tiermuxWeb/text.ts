import { QUERY_STOP_WORDS } from "./constants";

export function cleanText(text: string): string {
  return text
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripMarkdown(text: string): string {
  return cleanText(
    text
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
  );
}

/** The handful of entities scraped pages actually carry. Without this the model reads
 *  `&amp;#x27;` and `&quot;` inside every snippet and title (audit 2026-12-22). */
export function decodeHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
    mdash: "—", ndash: "–", hellip: "…", middot: "·", laquo: "«", raquo: "»",
    lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™",
    times: "×", divide: "÷", deg: "°", euro: "€", pound: "£", yen: "¥",
  };
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]*);/gi, (m, name: string) => named[name.toLowerCase()] ?? m);
}

/** Percent-decoding that never throws — scraped hrefs carry broken escapes (`%E0%A4%A`). */
export function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Markdown stripped per LINE. `stripMarkdown` funnels everything through cleanText, which
 *  collapses every whitespace run — so a whole document came out as one enormous line with its
 *  headings, lists and code blocks welded together (audit 2026-12-22). */
export function stripMarkdownLines(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => stripMarkdown(line));
  const out: string[] = [];
  for (const line of lines) {
    if (!line) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

export function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<!-- BEGIN WAYBACK TOOLBAR INSERT -->[\s\S]*?<!-- END WAYBACK TOOLBAR INSERT -->/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim());
}

export function cleanSearchText(text: string): string {
  return text
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*·\s*/g, " · ")
    .trim();
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function cleanSearchSnippet(snippet: string, title: string): string {
  let cleaned = cleanSearchText(snippet)
    .replace(/^\d+\s+more\s*/i, "")
    .replace(/^\s*[-–—:]\s*/, "")
    .trim();

  if (title) {
    // The separator between title and snippet is an em/en dash on most engines, which the
    // leading-dash strip above cannot see yet (it ran BEFORE the title was known) — so
    // "Pricing | Acme — plans and billing" kept its "— " (audit 2026-12-22).
    const titleRegex = new RegExp(`^${escapeRegExp(cleanSearchText(title))}\\s*[·:|\\-–—]?\\s*`, "i");
    cleaned = cleaned.replace(titleRegex, "").replace(/^\s*[·:|\-–—]\s*/, "").trim();
  }

  return cleaned;
}

export function buildQueryTokens(query: string): string[] {
  return Array.from(new Set(
    query
      .toLowerCase()
      .split(/[^a-z0-9.#+-]+/i)
      .map((token) => token.trim())
      .filter((token) => token.length > 1 && !QUERY_STOP_WORDS.has(token))
  ));
}

export function countQueryHits(text: string, tokens: string[]): number {
  const haystack = text.toLowerCase();
  return tokens.reduce((count, token) => count + (haystack.includes(token) ? 1 : 0), 0);
}
