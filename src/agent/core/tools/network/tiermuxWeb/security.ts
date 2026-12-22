const BLOCKED_DOMAINS = [
  "malware", "phishing", "spam", "scam", "hack", "crack", "warez", "pirate",
  "porn", "xxx", "adult", "sex",
];

const BLOCKED_DOWNLOAD_EXTENSIONS = [
  ".zip", ".exe", ".dmg", ".pkg", ".msi", ".apk", ".ipa",
  ".tar", ".gz", ".tgz", ".rar", ".7z", ".bin", ".iso",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt",
];

import { CONTENT_SAFETY_NOTICE } from "./constants";

export { BLOCKED_DOMAINS, BLOCKED_DOWNLOAD_EXTENSIONS };

export function tagExternalContent(text: string): string {
  return `${CONTENT_SAFETY_NOTICE}\n\n<external-content>\n${text}\n</external-content>`;
}

export function isUrlSafe(url: string): { safe: boolean; reason?: string } {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { safe: false, reason: `Unsafe protocol: ${parsed.protocol}` };
    }
    const hostname = parsed.hostname.toLowerCase();
    // Block all IPv6 literals (bracketed hosts contain ":"), consistent with
    // blocking all IPv4 literals below — raw IP access is not a public site and
    // ::1 / ::ffff:127.0.0.1 / fd00::1 etc. are SSRF vectors to loopback/private.
    if (hostname.includes(":") || hostname.startsWith("[")) {
      return { safe: false, reason: "IP address not allowed" };
    }
    // Cloud metadata endpoints are reachable by NAME, not just by IP — they are the classic
    // SSRF target and never a public site (audit 2026-12-22).
    const privateHosts = [
      "localhost", "localhost.localdomain",
      "metadata", "metadata.google.internal", "metadata.azure.com", "metadata.tencentyun.com",
    ];
    if (privateHosts.includes(hostname)) {
      return { safe: false, reason: "Private hostname not allowed" };
    }
    // Block single-label / dotless hostnames (e.g. intranet, router, metadata) —
    // never a public site, commonly internal SSRF targets.
    if (!hostname.includes(".")) {
      return { safe: false, reason: "Non-public hostname not allowed" };
    }
    const hostSegments = new Set(hostname.split("."));
    for (const blocked of BLOCKED_DOMAINS) {
      if (hostSegments.has(blocked)) {
        return { safe: false, reason: `Blocked domain` };
      }
    }
    if (parsed.port && !["80", "443", "8080", "3000", "5000"].includes(parsed.port)) {
      return { safe: false, reason: `Suspicious port` };
    }
    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
      return { safe: false, reason: "IP address not allowed" };
    }
    return { safe: true };
  } catch {
    return { safe: false, reason: "Invalid URL" };
  }
}

export function checkDownloadRequest(url: string): { allowed: boolean; warning?: string } {
  let pathname: string;
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    // Not a URL at all — nothing can be downloaded from it, and a throw here would take the
    // whole link list down (audit 2026-12-22).
    return { allowed: true };
  }
  const isDownload = pathname.includes("/download/") ||
                     pathname.includes("/releases/download/") ||
                     BLOCKED_DOWNLOAD_EXTENSIONS.some(ext => pathname.endsWith(ext));
  if (isDownload) {
    return { allowed: false, warning: `⚠️ Download link - user permission required` };
  }
  return { allowed: true };
}
