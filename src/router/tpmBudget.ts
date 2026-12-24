// Per-minute token-budget (TPM) rejections vs context-window overflow (2026-12-24).
//
// A free-tier provider can answer HTTP 413 "Request too large ... on tokens per minute (TPM):
// Limit 8000, Requested 24000" while the prompt is tiny compared with the model's 128k context
// window. Treating that as context overflow cools a healthy model AND — when tools are offered —
// marks it tool-incompatible in picker.noteModelFailure. Instead, learn the provider's per-minute
// cap, fit a request to it per candidate (always derived from an immutable baseline so a trim
// made for one provider never leaks into the next), and fail over without penalising model health.
//
// Scope is deliberately narrow: only an explicit TPM message on 413 (or a 400 that also says the
// request is too large) is a TPM budget rejection. A bare 413 keeps its historical context-overflow
// behaviour so `dropUnfit` still protects models whose context windows genuinely are too small.

import { ProviderHttpError } from '../providers/base';
import type { ChatMessage } from '../shared/types';
import { estimateMessagesTokens, fitMessages } from '../agent/budget';

const TPM_WORDS_RE = /\btokens\s+per\s+minute\b|\btpm\b|tokens\s*\/\s*min/i;
const REQUEST_TOO_LARGE_RE = /request too large|single request|reduce your (?:message|prompt|input)/i;

/** Pure message/status predicate (shared with picker.noteModelFailure's quarantine guard). */
export function isTpmBudgetMessage(message: string | undefined, status?: number): boolean {
  if (!message || !TPM_WORDS_RE.test(message)) return false;
  if (status === undefined) return true;
  return status === 413 || (status === 400 && REQUEST_TOO_LARGE_RE.test(message));
}

/** True only for an HTTP rejection that names a per-minute token budget — never for context length. */
export function isTpmBudgetError(e: unknown): boolean {
  return e instanceof ProviderHttpError && isTpmBudgetMessage(e.message, e.status);
}

/** Pull the provider's declared `Limit N` (TPM), not `Requested` or `Used`. Undefined when absent. */
export function parseTpmLimit(e: unknown): number | undefined {
  if (!(e instanceof Error) || !TPM_WORDS_RE.test(e.message)) return undefined;
  const m = /\blimit\s*[:=]?\s*([\d][\d,]*(?:\s*[kK])?)\b/i.exec(e.message)
    ?? /\b(?:tpm|tokens\s+per\s+minute)[^\d]{0,40}([\d][\d,]*(?:\s*[kK])?)\b/i.exec(e.message);
  if (!m) return undefined;
  const raw = m[1].replace(/[\s,]/g, '').toLowerCase();
  const n = raw.endsWith('k') ? Math.round(Number(raw.slice(0, -1)) * 1000) : Number(raw);
  return Number.isFinite(n) && n >= 1_000 && n <= 100_000_000 ? Math.floor(n) : undefined;
}

/** How long a learned cap is trusted in memory (in case a key moves tier). Refreshed on each 413. */
const TPM_CAP_TTL_MS = 10 * 60_000;
/** Send at 85% of the learned cap, accept up to 95% (chars/token estimates vary across tokenizers). */
const TARGET_RATIO = 0.85;
const ACCEPT_RATIO = 0.95;
const MAX_TRACKED_CAPS = 512;

interface CapEntry { limit: number; expiresAt: number }
const caps = new Map<string, CapEntry>();

function capKey(platform: string, modelId: string, keyIndex: number): string {
  return `${platform}::${modelId}#${keyIndex}`;
}

export function rememberTpmCap(platform: string, modelId: string, keyIndex: number, limit: number, now = Date.now()): void {
  if (!Number.isFinite(limit) || limit <= 0) return;
  const key = capKey(platform, modelId, keyIndex);
  // Per (model, key-slot) rather than per platform: two keys in one pool can belong to orgs with
  // different Groq tiers, and one provider's models do not share a single TPM budget. Index, never
  // the raw key, so secrets are never stored as map keys or logged.
  caps.delete(key);
  caps.set(key, { limit: Math.floor(limit), expiresAt: now + TPM_CAP_TTL_MS });
  while (caps.size > MAX_TRACKED_CAPS) caps.delete(caps.keys().next().value as string);
}

export function tpmCapFor(platform: string, modelId: string, keyIndex: number, now = Date.now()): number | undefined {
  const key = capKey(platform, modelId, keyIndex);
  const hit = caps.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= now) { caps.delete(key); return undefined; }
  return hit.limit;
}

/** Learn from a TPM rejection if it names a limit; returns the effective cap for this slot (or undefined). */
export function learnTpmCapFromError(platform: string, modelId: string, keyIndex: number, e: unknown): number | undefined {
  const parsed = parseTpmLimit(e);
  if (parsed !== undefined) rememberTpmCap(platform, modelId, keyIndex, parsed);
  return parsed ?? tpmCapFor(platform, modelId, keyIndex);
}

export function resetTpmCapsForTests(): void { caps.clear(); }

export interface TpmFit {
  messages: ChatMessage[];
  fits: boolean;
  tokensBefore: number;
  tokensAfter: number;
}

/** Fit `baselineMessages` to `tpmLimit` (messages + tool schemas together). Never mutates inputs. */
export function fitPromptForTpm(baselineMessages: ChatMessage[], tpmLimit: number, toolTokens: number): TpmFit {
  const tokensBefore = estimateMessagesTokens(baselineMessages) + toolTokens;
  const hardTotal = Math.floor(tpmLimit * ACCEPT_RATIO);
  if (toolTokens >= hardTotal) return { messages: baselineMessages, fits: false, tokensBefore, tokensAfter: tokensBefore };
  const targetMessages = Math.max(1, Math.floor(tpmLimit * TARGET_RATIO) - toolTokens);
  const fitted = fitMessages(baselineMessages, targetMessages);
  const tokensAfter = estimateMessagesTokens(fitted.messages) + toolTokens;
  const fits = tokensAfter <= hardTotal;
  return { messages: fits ? fitted.messages : baselineMessages, fits, tokensBefore, tokensAfter };
}

/** Before dialing a slot whose TPM cap was learned earlier: pre-fit its prompt, or skip a request
 *  that cannot fit even after trimming (tools + system alone exceed the cap). */
export function requestMessagesForTpmCap(
  platform: string,
  modelId: string,
  keyIndex: number,
  baseMessages: ChatMessage[],
  toolTokens: number,
): { messages: ChatMessage[]; skip: boolean; trimmed: boolean; tokensBefore: number; tokensAfter: number; reason?: string } {
  const cap = tpmCapFor(platform, modelId, keyIndex);
  const tokensBefore = estimateMessagesTokens(baseMessages) + toolTokens;
  if (cap === undefined) return { messages: baseMessages, skip: false, trimmed: false, tokensBefore, tokensAfter: tokensBefore };
  const fit = fitPromptForTpm(baseMessages, cap, toolTokens);
  if (!fit.fits) {
    return {
      messages: baseMessages, skip: true, trimmed: false, tokensBefore: fit.tokensBefore, tokensAfter: fit.tokensAfter,
      reason: `skipped (~${fit.tokensAfter} fixed tokens incl. tools vs learned ${cap.toLocaleString('en-US')} TPM cap)`,
    };
  }
  return { messages: fit.messages, skip: false, trimmed: fit.messages !== baseMessages, tokensBefore: fit.tokensBefore, tokensAfter: fit.tokensAfter };
}

/** After a TPM 413: learn the cap and compute ONE shrunk retry derived from the immutable baseline.
 *  Returns no retryMessages when the prompt is already near the cap or cannot fit — the caller then
 *  fails over to the next candidate without cooling or tool-quarantining this model. */
export function planTpmRetry(opts: {
  platform: string;
  modelId: string;
  keyIndex: number;
  error: unknown;
  attemptMessages: ChatMessage[];
  baselineMessages: ChatMessage[];
  toolTokens: number;
  aborted?: boolean;
}): { limit?: number; retryMessages?: ChatMessage[]; tokensBefore: number; tokensAfter: number } {
  if (!isTpmBudgetError(opts.error) || opts.aborted) return { tokensBefore: 0, tokensAfter: 0 };
  const limit = learnTpmCapFromError(opts.platform, opts.modelId, opts.keyIndex, opts.error);
  const attemptTokens = estimateMessagesTokens(opts.attemptMessages) + opts.toolTokens;
  if (limit === undefined) return { tokensBefore: attemptTokens, tokensAfter: attemptTokens };
  const fit = fitPromptForTpm(opts.baselineMessages, limit, opts.toolTokens);
  // Require a real reduction so an estimate mismatch cannot re-send the same payload in a loop.
  if (!fit.fits || fit.tokensAfter >= attemptTokens * 0.95) {
    return { limit, tokensBefore: attemptTokens, tokensAfter: fit.tokensAfter };
  }
  return { limit, retryMessages: fit.messages, tokensBefore: attemptTokens, tokensAfter: fit.tokensAfter };
}
