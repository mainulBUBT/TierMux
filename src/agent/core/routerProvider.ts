// The AI SDK seam: a LanguageModelV4 over the picker. Owns the candidate loop, API-key lookup,
// V4-part ↔ OpenAI-wire translation, and two failover rules reported to the picker's cooldown:
// availability (429/5xx/401/network/timeout) and quality (nothing usable came back).

import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamResult,
  LanguageModelV4StreamPart,
  LanguageModelV4FunctionTool,
  LanguageModelV4FilePart,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';
import type { ChatMessage, ChatCompletionChunk, ChatToolChoice, ChatToolDefinition, ReasoningEffort, Platform } from '../../shared/types';
import { platformFlattensContent, resolveProvider } from '../../providers';
import { ProviderHttpError } from '../../providers/base';
import { selectModel, setModelSources, soonestRecoveryMs, getApiKeysFor, recordOutcome, recordRequest, recordLatency, noteModelFailure, noteQuotaHeaders, noteRetryAfter, isModelUnavailable, isFreeTierRefusal, noteFreeTierExhausted, rationaleForServed, isInCooldown, findCatalogModel, type ModelSources, type SelectionRationale } from '../../router/picker';
import { estimateMessagesTokens, estimateTokens } from '../budget';
import { isTpmBudgetError, learnTpmCapFromError, planTpmRetry, requestMessagesForTpmCap } from '../../router/tpmBudget';
import { ThinkStripper, stripThinkTags, reasoningFromDelta } from '../../util/thinkTags';
import { adoptInlineToolCalls, foldNamelessToolCalls, sanitizeToolName } from '../toolArgs';
import { diagLog } from '../../util/diag';
import { clearTimeout, setTimeout } from 'node:timers';

/** Post-headers STALL bound: a stream that has produced no chunk at all is abandoned after this
 *  (headers then no body — no header timeout can fire). Tracks FAILOVER_CONNECT_TIMEOUT_MS; the
 *  old 8s hedge made the 60s tolerance unreachable (kilo, 10.4s to headers). 0 for pinned
 *  models and custom/local endpoints, whose cold load may run minutes. */
function ttftGateMsFor(platform: Platform, pinned: boolean): number {
  if (pinned || platform === 'custom') return 0;
  return failoverConnectTimeoutMs();
}

export { setModelSources };
export type { ModelSources };

export interface RouterProviderOptions {
  effort?: ReasoningEffort;
  taskKind?: string;
  pinnedModel?: string;
  sessionId?: string;
  excludeModels?: string[];
  /** The caller offers tools — selection must skip catalog models marked supportsTools=false
   *  (they cannot call anything and deflect instead). */
  requireTools?: boolean;
  /** The turn carries an image/PDF attachment — selection must skip models the catalog marks
   *  supportsVision=false and providers that flatten content blocks to text. */
  requireVision?: boolean;
  /** The attachment is a raw PDF block (the webview could not render page images), which only
   *  a provider with carriesRawPdf forwards. */
  requireRawPdf?: boolean;
  /** An earlier turn's raw PDF is still in the transcript: providers that deliver it go first,
   *  the normal chain after them (which gets a not-delivered note instead of the bytes). */
  preferRawPdf?: boolean;
  onFailover?: (from: string, reason: string) => void;
  /** Every model is cooling down and this step is waiting `seconds` for the first one back. */
  onCapacityWait?: (seconds: number) => void;
  onModelSelected?: (platform: string, model: string, runtimeName?: string) => void;
  onUsage?: (info: { inputTokens: number; outputTokens: number; model: string }) => void;
  /** "Why this model?" report from selection — forwarded to the host so the footer's
   *  (?)/⇄ button has data (v3 selection never produced one; the old scoring Router did). */
  onSelectionRationale?: (info: import('../../router/picker').SelectionRationale) => void;
}

/** A provider-side content-policy refusal — the model's ANSWER, not an outage. Failover
 *  must not route around it (LiteLLM keeps `content_policy_fallbacks` as a SEPARATE list for
 *  the same reason; routing around a filter is how a filter gets bypassed), and it must not
 *  cool the model down — a refusal says nothing about health. Patterns are the strong,
 *  provider-generated phrases (OpenAI `content_policy_violation`, Azure
 *  `ResponsibleAIPolicyViolation`, generic moderation/filter wording); bare "policy" or
 *  "safety" would false-positive on legitimate provider errors. */
const CONTENT_POLICY_RE = /content[_ ]?policy|usage polic|moderation|responsibleaipolicyviolation|content[_ ]?filter|flagged|jailbreak|harmful content|safety (?:system|violation|policy|filter|settings|guidelines)|terms of service|rejected as a result/i;

export function isContentPolicyRefusal(e: unknown): boolean {
  return e instanceof Error && CONTENT_POLICY_RE.test(e.message);
}

/** Retryable candidate failure: rate limit, auth, quota/credit (402/403 — free gateways
 *  answer "out of credit" that way), server error, network abort/timeout, 400/413 ("context
 *  length exceeded" is per-model; the next model can succeed) and 404 (the model is gone from
 *  this provider). 401 counts so the key loop can rotate a single dead key first. A content
 *  policy refusal is NOT retryable — see isContentPolicyRefusal. */
export function isFailoverWorthy(e: unknown): boolean {
  if (isContentPolicyRefusal(e)) return false;
  if (e instanceof ProviderHttpError) {
    return e.status === 400 || e.status === 401 || e.status === 402 || e.status === 403
      || e.status === 404 || e.status === 408 || e.status === 413 || e.status === 429
      || (e.status !== undefined && e.status >= 500);
  }
  return e instanceof Error && (/network|fetch failed|timed out|ECONN/i.test(e.message) || isConnectionDrop(e));
}

/** A connection that dropped under us. When a socket is torn down mid-reply, Node's fetch fails
 *  the body read with a bare `TypeError: terminated` and hides the real reason in `cause`
 *  (`SocketError: other side closed`, code UND_ERR_SOCKET). The message alone matches none of the
 *  network patterns above, so the turn did not fail over. Live repro 2026-11-25: a real local
 *  socket destroyed mid-reply, readSseStream's reader rejecting with exactly that error. */
export function isConnectionDrop(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (/terminated|other side closed|socket hang up|ECONNRESET|EPIPE/i.test(e.message)) return true;
  let cause = (e as { cause?: unknown }).cause;
  for (let depth = 0; cause != null && depth < 4; depth++) {
    const c = cause as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof c.code === 'string' && /^(UND_ERR_SOCKET|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT|ECONNRESET|EPIPE|ETIMEDOUT)/.test(c.code)) return true;
    if (typeof c.message === 'string' && /other side closed|socket hang up|ECONNRESET|EPIPE/i.test(c.message)) return true;
    cause = c.cause;
  }
  return false;
}

/** Failover time bounds read from settings (2026-09-22) — they were hard-coded before, so a
 *  keyless install stuck behind slow gateways had no way to tighten them. Defaults are the
 *  exact historical values; nothing changes until the user sets the setting. Lazy require:
 *  this module also runs under test mocks without a real VS Code host (routeOnce pattern). */
function agentNumberSetting(key: string, fallback: number): number {
  try {
    const vscode = require('vscode') as typeof import('vscode');
    const v = vscode?.workspace?.getConfiguration?.('tiermux.agent')?.get<number>(key, fallback);
    return typeof v === 'number' && v > 0 ? v : fallback;
  } catch {
    return fallback; // headless/library caller with no vscode shim — routeOnce pattern
  }
}

/** Per-candidate ceiling on TIME TO HEADERS while failing over — never on generation length; the
 *  registry's single-shot timeouts would let one dead provider hold a turn. 25s → 60s on
 *  2026-09-04 (65k prefill on poolside/laguna-s-2.1). Not applied to custom/local endpoints.
 *  `tiermux.agent.connectTimeoutMs` (default 60 000). */
function failoverConnectTimeoutMs(): number {
  return agentNumberSetting('connectTimeoutMs', 60_000);
}
/** Ceiling on time to the first CONTENT chunk (reply text, reasoning, tool call, finish),
 *  counted from the FIRST chunk — not from the request, or connect+prefill would share this
 *  budget and silently undo the connect bound above. Data-frame heartbeats (empty `choices`,
 *  role-only deltas) prove liveness, not progress; SSE comment keep-alives never reach us at
 *  all, the parser drops them (providers/base.ts). Not applied to custom/local endpoints.
 *  `tiermux.agent.firstContentTimeoutMs` (default 30 000). */
function firstContentTimeoutMs(): number {
  return agentNumberSetting('firstContentTimeoutMs', 30_000);
}

/** Ceiling on SILENCE once a stream has started answering: no chunk of any kind for this long
 *  mid-reply ⇒ the stream is abandoned and the next model continues behind the seam. The two
 *  gates above only cover the START of a stream — after the first content chunk nothing watched
 *  the socket, so a connection that went silent mid-answer hung until Node's own 5-minute body
 *  timeout and then failed the turn WITHOUT failover (that error is not a ProviderHttpError).
 *  Counted from the most recent chunk, so a slow-but-flowing reply is never cut.
 *  `tiermux.agent.streamIdleTimeoutMs` (default 60 000; 0 disables). Same exemption as the
 *  other gates: never for pinned models or custom/local endpoints. Test: router-sticky. */
function streamIdleTimeoutMs(): number {
  try {
    const vscode = require('vscode') as typeof import('vscode');
    const v = vscode?.workspace?.getConfiguration?.('tiermux.agent')?.get<number>('streamIdleTimeoutMs', 60_000);
    return typeof v === 'number' && v >= 0 ? v : 60_000;
  } catch {
    return 60_000; // headless/library caller with no vscode shim — routeOnce pattern
  }
}

/** Stop STARTING new candidates once the chain has burned this long. Never interrupts a
 *  candidate already streaming — it only declines to open another one. Bounds the pathological
 *  case (every candidate unresponsive) at roughly this plus one connect timeout, instead of
 *  candidates × timeout. `tiermux.agent.chainDeadlineMs` (default 60 000, lowered from 120 000
 *  on 2026-11-11: a silent multi-minute walk to a first token reads as a hang to the user —
 *  past a minute the honest chain report beats another cold candidate). EXCEPT: at least TWO
 *  candidates are always dialled (enforced at the call sites) — the defaults collide exactly
 *  (silent-head gate 60s = deadline 60s), so the deadline used to refuse candidate #2 unread:
 *  Auto looked stuck, then died, without failover ever reaching a working model (2026-12-13). */
function chainDeadlineMs(): number {
  return agentNumberSetting('chainDeadlineMs', 60_000);
}

/** Delayed hedge. When a candidate has produced no content this long after the request opened,
 *  the NEXT candidate is opened as a standby and whichever produces content first serves the
 *  step. A slow start is the one wait serial failover cannot hide: the head is silent and the
 *  next candidate is not even dialled until a 30–60 s gate cuts the head. The loser is aborted
 *  before it has shown anything, and the standby's buffered chunks are adopted by the normal loop,
 *  so it is never dialled twice.
 *
 *  ON by default since 2026-12-08 (owner request; it had been deferred in 2026-09 over free-tier
 *  429 cascades). Evidence for turning it on: the smoke bench's E2 took 203 s to its first token
 *  with nobody else dialled — the head was silent and serial failover had nothing running
 *  (` .benchmarks/2026-07-04T18-48-18-775Z-smoke.json`). It costs one extra request on exactly the
 *  steps where the head was that slow.
 *  `tiermux.agent.hedgeAfterMs` — 0 turns it off. Never for a pinned model (it runs alone) or a
 *  custom/local head (see hedgeFor). Test: router-sticky. */
const HEDGE_AFTER_MS_DEFAULT = 8_000;
function hedgeAfterSetting(): number {
  try {
    const vscode = require('vscode') as typeof import('vscode');
    const v = vscode?.workspace?.getConfiguration?.('tiermux.agent')?.get<number>('hedgeAfterMs', HEDGE_AFTER_MS_DEFAULT);
    // 0 is a REAL value here ("never hedge"), not "unset". agentNumberSetting's `> 0` test would
    // hand a deliberate 0 straight back to the default — the switch would silently do nothing now
    // that the default is not 0 itself.
    return typeof v === 'number' && v >= 0 ? v : HEDGE_AFTER_MS_DEFAULT;
  } catch {
    return HEDGE_AFTER_MS_DEFAULT; // headless/library caller with no vscode shim — routeOnce pattern
  }
}

/** Every way an OpenAI-compatible provider spells "ran out of output budget". Only the exact
 *  string 'length' used to map to the SDK's finishReason 'length', so a truncated reply from
 *  any other spelling shipped as 'stop' — complete-looking, no continuation (2026-08-31,
 *  Opencode / Kilo / OrcaRouter). google.ts normalizes its own MAX_TOKENS. */
const TRUNCATION_FINISH_REASONS = new Set([
  'length',              // OpenAI, Mistral, llama.cpp, most compat servers
  'max_tokens',          // Anthropic-style, and aggregators that proxy it verbatim
  'max_output_tokens',
  'model_length',
  'token_limit',
  'length_limit',
  'output_limit',
]);

/** True when the provider says the reply was cut at its output budget, whatever it calls it.
 *  Anything unrecognized is traced, because that is precisely the case that maps to 'stop' and
 *  silently skips the continuation — the set above can only grow from spellings we've seen. */
function isTruncationFinish(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  if (TRUNCATION_FINISH_REASONS.has(norm)) return true;
  if (norm !== 'stop' && norm !== 'tool_calls' && norm !== 'function_call' && norm !== 'content_filter') {
    diagLog('routerProvider.finishReason', `unrecognized finish_reason "${raw}" — treated as 'stop'`);
  }
  return false;
}

/** The connect cap for one candidate, or undefined to leave the provider's own timeout alone
 *  (custom/local endpoints, which declare no timeout on purpose). */
function connectTimeoutFor(platform: Platform): number | undefined {
  return platform === 'custom' ? undefined : failoverConnectTimeoutMs();
}

/** The turn-killing error, naming every candidate and its outcome so failover is visible — a
 *  bare "Cerebras API error 402" read as no failover (2026-08-30). */
function chainExhaustedError(
  candidates: Candidate[],
  attempts: string[],
  lastError: unknown,
  refusals?: FreeTierRefusals,
): Error {
  const remedy = freeTierRemedy(lastError, refusals) ?? '';
  if (candidates.length <= 1) {
    return lastError instanceof Error
      ? remedy ? new Error(`${lastError.message}${remedy}`) : lastError
      : new Error('TierMux: the only model candidate failed');
  }
  const detail = attempts.length ? ` — ${attempts.join('; ')}` : '';
  return new Error(`TierMux: all ${candidates.length} model candidates failed${detail}${remedy}`);
}

/** Which advice a free-tier refusal deserves — and `undefined` when this turn was not refused.
 *  Exported for e2e: the anonymous and keyed remedies must never be swapped. */
export function freeTierRemedy(lastError: unknown, refusals?: FreeTierRefusals): string | undefined {
  const refused = isFreeTierRefusal(lastError instanceof Error ? lastError.message : undefined)
    || refusals?.anonymous || refusals?.keyed;
  if (!refused) return undefined;
  return ` — ${refusals?.keyed ? FREE_TIER_KEYED_REMEDY : FREE_TIER_ANONYMOUS_REMEDY}`;
}

/** No key was sent. Their own docs are explicit (opencode.ai/docs/console/models): "Free-tier chat
 *  models require OpenCode; use paid models or Go from other clients." A key therefore does NOT
 *  unlock these models here — only Go, or Console credits spent on paid models, do. The one free
 *  route from TierMux is the bun shim: the gate admits only the official client's network family,
 *  and bun is in it (see bunTransport.ts). */
const FREE_TIER_ANONYMOUS_REMEDY =
  "OpenCode's free-tier chat models are served to its own client's network stack only — install bun (https://bun.sh) and TierMux will route its keyless OpenCode lane through it, or use OpenCode Go (https://opencode.ai/go), or a Console key with credits for paid models; a key alone does not unlock the free models.";

/** A refusal that came back on a request that DID carry a key. The key is already being sent, so
 *  the allowance being empty is the account's — and a free-tier model is not on offer to this
 *  client either way. */
const FREE_TIER_KEYED_REMEDY =
  "the key was sent with this request, so this is the account's own allowance — OpenCode serves its free-tier models only to its own client; add credits at https://opencode.ai/console for paid models, subscribe to Go, or route this task elsewhere.";

/** 401/402/403 are ACCOUNT-level (dead key, unpaid bill), so the platform's other models cannot
 *  succeed either (ollama/cerebras 402, 2026-08-30). 429 and 5xx are per-model and not here, and
 *  neither is a 401 that names the model itself as unsupported. */
export function isAccountLevel(e: unknown): boolean {
  return e instanceof ProviderHttpError
    && (e.status === 401 || e.status === 402 || e.status === 403)
    && !isModelUnavailable(e.message);
}

/** What a failed candidate teaches the picker, shared by the generate and stream loops: a 429's
 *  retry-after, and the free-tier refusal — which condemns the whole KEYLESS LANE for this turn,
 *  because the gate rejects the client rather than any one model, so the remaining models on that
 *  platform would only repeat the same answer at one round-trip each.
 *
 *  `hadKey` is recorded because the remedy differs: a refusal on an ANONYMOUS attempt means "store
 *  a key", while the same refusal on a KEYED attempt means the key is already being sent and its
 *  own allowance is spent — telling that user to add a key is advice they already followed. */
function noteCandidateRefusal(
  c: Candidate,
  e: unknown,
  deadPlatforms: Set<string>,
  hadKey: boolean,
  refusals: FreeTierRefusals,
): void {
  if (e instanceof ProviderHttpError && e.status === 429 && e.retryAfterMs) noteRetryAfter(c.platform, c.modelId, e.retryAfterMs);
  if (isFreeTierRefusal(e instanceof Error ? e.message : undefined)) {
    noteFreeTierExhausted(c.platform);
    deadPlatforms.add(c.platform);
    if (hadKey) refusals.keyed = true; else refusals.anonymous = true;
  }
}

/** Which way the free-tier gate refused this turn — see noteCandidateRefusal. */
export interface FreeTierRefusals { anonymous: boolean; keyed: boolean }

function toV4Usage(promptTokens?: number, completionTokens?: number): LanguageModelV4Usage {
  return {
    inputTokens: { total: promptTokens, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: completionTokens, text: undefined, reasoning: undefined },
  };
}

/** Splits a streamed content/reasoning pair into chat text + reasoning. Some gateways send the
 *  SAME thinking as a native reasoning field AND as `<think>` markup in content: the first
 *  channel to produce output wins and the other is suppressed for the stream. Exported for e2e. */
export function createStreamTextSplitter() {
  const think = new ThinkStripper();
  let source: 'native' | 'think' | null = null;
  return {
    feed(contentDelta: string | undefined, nativeReasoning: string): { text: string; reasoning: string } {
      const out = { text: '', reasoning: '' };
      if (nativeReasoning) {
        if (source === null) source = 'native';
        if (source === 'native') out.reasoning += nativeReasoning;
      }
      const parts = think.feedParts(contentDelta ?? '');
      if (parts.reasoning) {
        if (source === null) source = 'think';
        if (source === 'think') out.reasoning += parts.reasoning;
      }
      out.text = parts.text;
      return out;
    },
    flush(): { text: string; reasoning: string } {
      const f = think.flushParts();
      return { text: f.text, reasoning: source === 'think' ? f.reasoning : '' };
    },
  };
}

function filePartToDataUrl(part: LanguageModelV4FilePart): string | undefined {
  const mediaType = part.mediaType || 'application/octet-stream';
  const d = part.data as { type?: string; data?: unknown; url?: unknown } | undefined;
  if (!d || typeof d !== 'object') return undefined;
  if (d.type === 'data') {
    if (typeof d.data === 'string') {
      return d.data.startsWith('data:') ? d.data : `data:${mediaType};base64,${d.data}`;
    }
    if (d.data instanceof Uint8Array) {
      return `data:${mediaType};base64,${Buffer.from(d.data).toString('base64')}`;
    }
  } else if (d.type === 'url' && d.url != null) {
    return String(d.url);
  }
  return undefined;
}

/** Flatten the SDK's tool-result output union to the plain text the OpenAI wire expects.
 *  Shipping the `{"type":"text","value":…}` envelope made models read JSON soup as their
 *  observation and return empty synthesis steps (gpt-oss-120b, nemotron-3-ultra-free). */
function toolResultToText(output: unknown): string {
  if (output && typeof output === 'object') {
    const o = output as { type?: string; value?: unknown; reason?: string };
    if (o.type === 'execution-denied') return o.reason ? `Tool execution denied by the user: ${o.reason}` : 'Tool execution denied by the user.';
    // Text parts only — image parts travel in the user message that follows (toRouterMessages).
    if (o.type === 'content' && Array.isArray(o.value)) {
      return (o.value as Array<{ type?: string; text?: unknown }>).filter((p) => p?.type === 'text').map((p) => String(p.text ?? '')).join('\n');
    }
    if (typeof o.value === 'string') return o.value; // 'text' | 'error-text'
    if (o.value !== undefined) return JSON.stringify(o.value); // 'json' | 'error-json'
  }
  return typeof output === 'string' ? output : JSON.stringify(output ?? '');
}

/** Lead text of the user message that carries a tool's image (OpenAI-shaped tool messages are
 *  text-only, so the picture rides in a user message right after the tool results — the shape
 *  Cline/OpenCode use). withoutToolImages finds these by this prefix. */
export const TOOL_IMAGE_LEAD = '[Image returned by the ';

/** Shown when a second model continues a reply the first one dropped mid-stream. */
const TAKEOVER_SEAM = '\n\n*(connection to the model dropped — continuing with another)*\n\n';
/** Tool images kept as pixels in a request; older ones become a one-line note. Each costs a
 *  vision model ~1k+ tokens on every following step. */
const MAX_TOOL_IMAGES = 2;

/** Image parts of a `content` tool output, as data URLs. */
function toolOutputImages(output: unknown): string[] {
  const o = output as { type?: string; value?: unknown } | undefined;
  if (o?.type !== 'content' || !Array.isArray(o.value)) return [];
  const urls: string[] = [];
  for (const p of o.value as Array<{ type?: string; mediaType?: string; data?: unknown }>) {
    if (p?.type !== 'file' || !String(p.mediaType ?? '').startsWith('image')) continue;
    const url = filePartToDataUrl(p as unknown as LanguageModelV4FilePart);
    if (url) urls.push(url);
  }
  return urls;
}

/** For a candidate that cannot see images: each tool-image message becomes a text note, so a
 *  text-only model (or a provider that flattens blocks) is never sent pixels it would drop or
 *  reject. Decided per candidate, so failover between vision and text models just works. */
export function withoutToolImages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (m.role !== 'user' || !Array.isArray(m.content)) return m;
    const first = m.content[0] as { type?: string; text?: unknown } | undefined;
    if (first?.type !== 'text' || typeof first.text !== 'string' || !first.text.startsWith(TOOL_IMAGE_LEAD)) return m;
    return { role: 'user' as const, content: `${first.text.replace(/:$/, '')} — not shown: this model cannot see images.` };
  });
}

/** Whether this candidate gets tool images as pixels: the catalog says the model reads images
 *  and the platform does not flatten content blocks to text. */
function candidateSeesImages(c: { platform: Platform; modelId: string }): boolean {
  try {
    return findCatalogModel(c.platform, c.modelId)?.supportsVision === true && !platformFlattensContent(c.platform);
  } catch {
    return false;
  }
}

export function toRouterMessages(prompt: LanguageModelV4CallOptions['prompt']): ChatMessage[] {
  const msgs: ChatMessage[] = [];
  // Newest tool images first get pixels; count them up front.
  let imagesLeft = 0;
  for (const msg of prompt) {
    if (msg.role !== 'tool') continue;
    for (const part of msg.content) if (part.type === 'tool-result' && toolOutputImages(part.output).length) imagesLeft++;
  }
  let skipOld = Math.max(0, imagesLeft - MAX_TOOL_IMAGES);
  for (const msg of prompt) {
    if (msg.role === 'system') {
      msgs.push({ role: 'system', content: msg.content });
    } else if (msg.role === 'user') {
      const text = msg.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('');
      const fileParts = msg.content.filter((p): p is LanguageModelV4FilePart => p.type === 'file');
      if (fileParts.length === 0) {
        msgs.push({ role: 'user', content: text || '' });
      } else {
        const blocks: Array<{ type: string; [key: string]: unknown }> = [];
        if (text) blocks.push({ type: 'text', text });
        for (const p of fileParts) {
          const url = filePartToDataUrl(p);
          if (!url) continue;
          const mime = p.mediaType || 'application/octet-stream';
          if (mime.startsWith('image/')) {
            blocks.push({ type: 'image_url', image_url: { url, mime, filename: p.filename } });
          } else {
            blocks.push({ type: 'file', file: { filename: p.filename, file_data: url, mime } });
          }
        }
        msgs.push({ role: 'user', content: blocks.length ? blocks : (text || '') });
      }
    } else if (msg.role === 'assistant') {
      const textParts = msg.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text');
      const toolParts = msg.content.filter((p): p is { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown } => p.type === 'tool-call');
      msgs.push({
        role: 'assistant',
        content: textParts.map((p) => p.text).join('') || null,
        tool_calls: toolParts.length > 0
          ? toolParts.map((p) => ({ id: p.toolCallId, type: 'function' as const, function: { name: p.toolName, arguments: JSON.stringify(p.input) } }))
          : undefined,
      });
    } else if (msg.role === 'tool') {
      const images: Array<{ tool: string; urls: string[] }> = [];
      for (const part of msg.content) {
        if (part.type === 'tool-result') {
          msgs.push({ role: 'tool', content: toolResultToText(part.output), tool_call_id: part.toolCallId });
          const urls = toolOutputImages(part.output);
          if (urls.length) images.push({ tool: part.toolName, urls });
        }
      }
      for (const img of images) {
        const lead = `${TOOL_IMAGE_LEAD}${img.tool} call above`;
        if (skipOld > 0) {
          skipOld--;
          msgs.push({ role: 'user', content: `${lead} — omitted (older image; re-run the tool to see it again).` });
          continue;
        }
        msgs.push({ role: 'user', content: [{ type: 'text', text: `${lead}:` }, ...img.urls.map((url) => ({ type: 'image_url', image_url: { url } }))] });
      }
    }
  }
  return msgs;
}

/** `inputExamples` folded into the description — the OpenAI-shaped wire has no field for them.
 *  Folded examples ride EVERY step of a turn, so the fold is capped at 2 (2026-12-13 free-lane
 *  prefill diet): the first two carry the call shape a weak model mimics; the rest mostly
 *  restate modes the description prose already names, and on TPM-limited free gateways each
 *  resent line is rate-limit budget burned 15–25× per turn. */
const MAX_FOLDED_EXAMPLES = 2;
function describeWithExamples(t: LanguageModelV4FunctionTool): string | undefined {
  const examples = (t.inputExamples ?? []).slice(0, MAX_FOLDED_EXAMPLES);
  if (examples.length === 0) return t.description;
  const lines = examples.map((e) => JSON.stringify(e.input)).join('\n');
  return `${t.description ?? ''}\n\nInput examples:\n${lines}`.trim();
}

function toRouterTools(tools?: LanguageModelV4CallOptions['tools']): ChatToolDefinition[] | undefined {
  if (!tools?.length) return undefined;
  return tools
    .filter((t): t is LanguageModelV4FunctionTool => t.type === 'function')
    .map((t) => ({ type: 'function' as const, function: { name: t.name, description: describeWithExamples(t), parameters: t.inputSchema as Record<string, unknown> } }));
}

/** `toolChoice` → the wire's `tool_choice`. Until 2026-09-01 nothing populated it, so every
 *  toolChoice the engine set was dropped and the plan-gap "forced" step was never forced. */
export function toRouterToolChoice(choice?: LanguageModelV4CallOptions['toolChoice']): ChatToolChoice | undefined {
  if (!choice) return undefined;
  switch (choice.type) {
    case 'auto': return 'auto';
    case 'none': return 'none';
    case 'required': return 'required';
    case 'tool': return { type: 'function', function: { name: choice.toolName } };
    default: return undefined;
  }
}

interface Candidate {
  platform: Platform;
  modelId: string;
  /** Every stored key for the platform ([''] when keyless) — tried in order within the
   *  candidate before the candidate itself is abandoned. */
  apiKeys: string[];
}

/** Resolve the candidate chain (first choice + fallbacks) into live provider instances.
 *  Keyed platforms with no stored key are SKIPPED — an unauthenticated request is a
 *  guaranteed 401, so selection falls through to a platform the user can actually use. */
export async function resolveCandidates(
  opts: RouterProviderOptions,
  /** Out-param: receives the selection report so the caller can re-point it at whichever
   *  candidate actually served (see `rationaleForServed`). Optional — the e2e gates call
   *  this for the chain alone and have no popover to feed. */
  out?: { rationale?: SelectionRationale },
): Promise<Candidate[]> {
  if (opts.preferRawPdf && !opts.requireRawPdf && !opts.pinnedModel) {
    const rest = await resolveCandidates({ ...opts, preferRawPdf: false }, out);
    let pdf: Candidate[] = [];
    try {
      pdf = await resolveCandidates({ ...opts, preferRawPdf: false, requireVision: true, requireRawPdf: true });
    } catch { /* nothing forwards raw PDF bytes */ }
    const key = (c: Candidate) => `${c.platform}::${c.modelId}`;
    const first = new Set(pdf.map(key));
    if (pdf.length) diagLog('rp.chain', `earlier PDF in the transcript — ${pdf.length} raw-PDF candidate(s) first`);
    return [...pdf, ...rest.filter((c) => !first.has(key(c)))];
  }
  const selectT0 = Date.now();
  const selection = await selectModel([], {
    pinnedModel: opts.pinnedModel,
    excludeModels: opts.excludeModels,
    taskKind: opts.taskKind,
    sessionId: opts.sessionId,
    requireTools: opts.requireTools,
    requireVision: opts.requireVision,
    requireRawPdf: opts.requireRawPdf,
  });
  // Emitted up front so the popover still has data when every candidate fails. It names
  // chain[0] — only correct when chain[0] actually serves, which is why the caller re-emits
  // through `rationaleForServed` as soon as a candidate succeeds.
  if (selection.rationale) opts.onSelectionRationale?.(selection.rationale);
  if (out) out.rationale = selection.rationale;

  // A bounded chain needs PLATFORM DIVERSITY: ollama alone ships five rank-1 models, and one
  // provider-wide 402 burned a single-platform chain (2026-08-30). MAX_PER_PLATFORM first, then
  // top up from the overflow. Never rotate the platform order here — that made the rationale
  // popover name a model that never ran (removed 413ecb5).
  const MAX_CANDIDATES = 20;
  /** Cap on how deep one platform's bucket goes — only reachable when few platforms are
   *  usable, which is exactly when repeating a platform is the best option left. */
  const MAX_PER_PLATFORM = MAX_CANDIDATES;
  /** Chain entries examined before giving up the scan. The picker's tail is every enabled
   *  model, which can run to hundreds; the buckets need only enough to fill the rounds. */
  const MAX_SCAN = 200;

  // Memoized so one secret lookup per platform covers every model of that platform.
  const keyCache = new Map<string, string[]>();
  const keysFor = async (platform: string): Promise<string[]> => {
    let keys = keyCache.get(platform);
    if (!keys) { keys = await getApiKeysFor(platform); keyCache.set(platform, keys); }
    return keys;
  };

  const buckets = new Map<string, Candidate[]>();
  const platformOrder: string[] = [];
  let scanned = 0;
  for (const key of [selection.model, ...selection.fallbackChain]) {
    if (scanned++ >= MAX_SCAN) break;
    const [platform, ...rest] = key.split('::');
    const modelId = rest.join('::');
    if (!modelId || modelId === 'auto') continue;
    if (!resolveProvider(platform as Platform, modelId)) continue;
    const apiKeys = platform === 'custom' ? await getApiKeysFor(platform, modelId) : await keysFor(platform);
    if (apiKeys.length === 0) continue;
    let bucket = buckets.get(platform);
    if (!bucket) { bucket = []; buckets.set(platform, bucket); platformOrder.push(platform); }
    if (bucket.length < MAX_PER_PLATFORM) {
      bucket.push({ platform: platform as Platform, modelId, apiKeys });
    }
  }

  // Interleave: round 0 is every platform's first choice (in the picker's platform order),
  // round 1 every platform's second, and so on until the bound.
  const chain: Candidate[] = [];
  for (let round = 0; chain.length < MAX_CANDIDATES; round++) {
    let addedThisRound = false;
    for (const platform of platformOrder) {
      const bucket = buckets.get(platform)!;
      if (round >= bucket.length) continue;
      chain.push(bucket[round]);
      addedThisRound = true;
      if (chain.length >= MAX_CANDIDATES) break;
    }
    if (!addedThisRound) break; // every bucket is spent
  }

  // The resolved chain answers "was there anything to fail over TO?"; the elapsed is the real
  // routing cost (selection + key lookups + interleave), not generation time.
  diagLog('rp.chain', `${Date.now() - selectT0}ms to resolve — `
    + (chain.length
      ? `${platformOrder.length} platform(s): ${chain.map((c) => `${c.platform}::${c.modelId}`).join(' \u2192 ')}`
      : '<empty \u2014 no usable candidate>'));
  // A pinned model runs ALONE (2026-08-31, user direction): a pin with no runnable candidate
  // fails the turn with its reason instead of falling back. 'auto' means "no pin".
  if (chain.length === 0 && opts.pinnedModel && opts.pinnedModel !== 'auto'
    && !opts.excludeModels?.includes(opts.pinnedModel)) {
    const skipEntry = selection.rationale?.entries.find((e) => e.model === opts.pinnedModel);
    const why = skipEntry?.skip ?? 'no usable provider/key for it right now';
    throw new Error(`Pinned model ${opts.pinnedModel} could not run: ${why}.`);
  }
  return chain;
}

/** A declared window must hold the prompt plus this much room for the reply. */
const CONTEXT_HEADROOM = 1.25;

/** The conversation's context size, not the candidate's per-minute quota, is the failure: bare
 *  413s and the 400s whose text names the context window. A 413 naming TPM/tokens-per-minute is a
 *  per-MINUTE budget on an otherwise roomy model (e.g. Groq 8k TPM on a 128k model) and is
 *  EXCLUDED here so dropUnfit never drops big-context candidates over a per-minute cap. Exported
 *  for e2e. */
export function isContextOverflow(e: unknown): boolean {
  return e instanceof ProviderHttpError
    && !isTpmBudgetError(e)
    && (e.status === 413
      || (e.status === 400 && /context length|context window|too many tokens|maximum context|prompt is too long|tokens.*exceed|exceeds.*tokens/i.test(e.message)));
}

/** After a confirmed overflow, the candidates whose declared window cannot hold this prompt are
 *  no longer "later" — they are impossible. Drop them (unknown windows keep their place: the
 *  error text may miscount). Returns the survivors plus a one-line reason per drop for the
 *  chain report. Exported for e2e. */
export function dropUnfit<T extends { platform: string; modelId: string }>(chain: T[], after: number, promptTokens: number): { kept: T[]; dropped: string[] } {
  const need = promptTokens * CONTEXT_HEADROOM;
  const kept: T[] = [];
  const dropped: string[] = [];
  for (let i = 0; i < chain.length; i++) {
    if (i <= after) { kept.push(chain[i]); continue; }
    const w = findCatalogModel(chain[i].platform, chain[i].modelId)?.contextWindow;
    if (w && w > 0 && w < need) dropped.push(`${chain[i].platform}::${chain[i].modelId} skipped (window ~${Math.round(w / 1000)}k < ~${Math.round(need / 1000)}k needed)`);
    else kept.push(chain[i]);
  }
  return { kept, dropped };
}

/** Candidates whose declared window cannot hold this prompt go LAST, not away — the chain never
 *  empties. Served by one, a long transcript either 400s or, from the next step on, is pruned to
 *  that small window for the rest of the turn. Unknown windows keep their place. Exported for e2e. */
export function preferFittingWindows<T extends { platform: string; modelId: string }>(chain: T[], promptTokens: number): T[] {
  const need = promptTokens * CONTEXT_HEADROOM;
  const tooSmall = (c: T): boolean => {
    const w = findCatalogModel(c.platform, c.modelId)?.contextWindow;
    return !!w && w > 0 && w < need;
  };
  const small = chain.filter(tooSmall);
  if (small.length === 0) return chain;
  diagLog('rp.fit', `~${promptTokens} prompt tokens — ${small.length} candidate(s) moved behind the chain: ${small.map((c) => `${c.platform}::${c.modelId}`).join(', ')}`);
  return [...chain.filter((c) => !tooSmall(c)), ...small];
}

/** Wraps the picker as an AI-SDK LanguageModelV4 with bounded failover. */
export function createRouterProvider(providerOpts: RouterProviderOptions = {}): LanguageModelV4 {
  // The webview sends 'auto' for Auto; below, a pin means a real model id (session sticky, stall gate).
  const pinnedModel = providerOpts.pinnedModel === 'auto' ? undefined : providerOpts.pinnedModel;
  return createPickerProvider({ ...providerOpts, pinnedModel });
}

/** True when the text ends in the same block three times in a row — a decoding loop. Live
 *  repro 2026-09-06: a free model repeated one paragraph ~30 times to the token cap.
 *  2026-11-12: token-level collapse added. The exact-suffix check missed a model that
 *  degenerated into `function. Function. f f f. functions.` (live repro 2026-11-11) — case and
 *  spelling churn on every repetition, so no byte-identical tail ever forms. The word-collapse
 *  metric catches that class: after 60+ words, one word alone covering ≥55% of the reply, or a
 *  vocabulary shrunk below 12% unique. Real prose sits far above both lines (a varied list of
 *  100 identifiers is 100% unique), so a healthy answer cannot trip it. */
export function isDegenerateRepeat(text: string): boolean {
  if (text.length < 600) return false;
  const max = Math.min(1500, Math.floor(text.length / 3));
  for (let period = 40; period <= max; period++) {
    const tail = text.slice(-period);
    if (text.endsWith(tail + tail + tail)) return true;
  }
  return isWordCollapse(text);
}

function isWordCollapse(text: string): boolean {
  // Alphanumeric runs as tokens — punctuation churn (`function.` vs `function`) folds to one
  // token, braces/operators in code listings count as nothing, and NUMBERS count (dropping
  // them made a numeric-findings list look collapsed: its variety WAS the numbers).
  const words = text.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  if (words.length < 60) return false;
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  let top = 0;
  for (const n of counts.values()) if (n > top) top = n;
  if (top >= Math.ceil(words.length * 0.55)) return true;
  return counts.size / words.length < 0.12;
}

/** Degenerate stream end: reasoning present, NO text, NO tool calls. ONE continuation is
 *  warranted before folding the reasoning into the reply. Exported for e2e. */
export function needsFinalNudge(textStarted: boolean, toolCallCount: number, reasoning: string): boolean {
  return !textStarted && toolCallCount === 0 && reasoning.trim().length > 0;
}

/** Empty-final fold: no text, no tool calls, but reasoning ⇒ the reasoning IS the reply
 *  (gpt-oss/Groq shape). Last resort, after a nudge also came back empty. Exported for e2e. */
export function foldEmptyFinal(textStarted: boolean, toolCallCount: number, reasoning: string): string {
  if (!textStarted && toolCallCount === 0 && reasoning.trim()) return reasoning.trim();
  return '';
}

/** How long one Auto step may wait for a cooled-down model before the turn stops. agentBench
 *  2026-11-04: ovh announced "quota spent, 49s" and kilo/opencode answered 429, so a task died
 *  18s in with 24 tool calls done, and every later task failed in 0.0s, when waiting 49s was enough. */
const CAPACITY_WAIT_MAX_MS = 120_000;
/** One drop retried before the turn stops. agentBench 2026-11-04: a single `fetch failed` ended a
 *  pinned run 128s in, with the service edits done and the tests still to write. */
const NETWORK_RETRY_MS = 2_000;
const STICKY_SLOW_FIRST_BYTE_MS = 20_000;

/** Last model that served each conversation, so the next TURN starts on it (cross-turn prompt
 *  cache stays warm; see the session-sticky seed inside candidatesForStep). Provider instances
 *  are per-turn, so this map is the only thing that carries the choice across the boundary. */
const sessionSticky = new Map<string, { platform: Platform; modelId: string; displaced?: Array<{ platform: Platform; modelId: string }> }>();

/** Reasoning effort for one candidate. An explicit user choice always wins. Unset defaults to
 *  'medium' on every lane: the 2026-12-13 free-lane 'low' default weakened reasoning and coding,
 *  and quality now outranks the extra latency (owner request 2026-12-21). */
function effortForCandidate(_c: Candidate, explicit?: ReasoningEffort): ReasoningEffort {
  return explicit ?? 'medium';
}
const SESSION_STICKY_MAX = 64;

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function isNetworkDrop(e: unknown): boolean {
  return !(e instanceof ProviderHttpError) && isFailoverWorthy(e);
}

function createPickerProvider(providerOpts: RouterProviderOptions): LanguageModelV4 {
  const waitForCapacity = async (waited: { ms: number }, signal: AbortSignal | undefined): Promise<boolean> => {
    if (providerOpts.pinnedModel) return false;
    const ms = soonestRecoveryMs();
    if (ms === undefined || signal?.aborted || waited.ms + ms > CAPACITY_WAIT_MAX_MS) return false;
    waited.ms += ms;
    diagLog('rp.capacityWait', `no model free — waiting ${Math.ceil(ms / 1000)}s (${Math.round(waited.ms / 1000)}s this step)`);
    providerOpts.onCapacityWait?.(Math.ceil(ms / 1000));
    await abortableSleep(ms + 100, signal);
    return !signal?.aborted;
  };
  // ── Turn-level stickiness (2026-09-06) ──────────────────────────────────────────────────
  // One provider instance = one turn (engine.ts creates it per runTurn). The SDK calls
  // doStream once per STEP, and selectModel's equal-rank rotation counter post-increments on
  // every call — so a 12-step Auto turn walked 12 peers, each switch a cold provider, the whole
  // transcript re-sent and no prompt cache (live: free-tier turns "switch models and get
  // slower"). The candidate that last served goes first on later steps; the picker chain is
  // resolved ONLY if it fails, so a healthy sticky costs no selection at all. A cooled-down,
  // excluded or vanished sticky falls straight through to the normal chain — rotation, 429
  // handling and cooldowns are untouched, they just stop firing mid-turn for no reason.
  let sticky: Candidate | undefined;
  const isSticky = (c: Candidate): boolean => !!sticky && c.platform === sticky.platform && c.modelId === sticky.modelId;
  /** The models the picker preferred over the sticky one, when it took over by failover. Stickiness
   *  must not outlive their cooldown. agentBench 2026-11-04: kilo answered 429 once, pollinations
   *  took over and kept all 17 remaining steps at ~50s each, hitting the 900s timeout, where kilo's
   *  steps took ~4s. Going back to a preferred model is not routing to a weaker one. */
  let displaced: Array<{ platform: Platform; modelId: string }> = [];
  const noteServed = (c: Candidate, chain: Candidate[]): void => {
    if (!isSticky(c)) displaced = chain.slice(0, chain.findIndex((x) => x.platform === c.platform && x.modelId === c.modelId));
    sticky = c;
    // Remember it for the next TURN in the same conversation (see the session-sticky seed in
    // candidatesForStep); bounded, oldest-first eviction.
    if (providerOpts.sessionId) {
      if (sessionSticky.size >= SESSION_STICKY_MAX) sessionSticky.delete(sessionSticky.keys().next().value as string);
      // The displaced list rides along: without it the next turn seeded the failover winner with
      // an empty displaced, so a preferred model coming back from cooldown NEVER re-took the
      // lead across turns — the slow stand-in became the permanent resident (2026-12-13).
      sessionSticky.set(providerOpts.sessionId, { platform: c.platform, modelId: c.modelId, displaced: displaced.map((p) => ({ platform: p.platform, modelId: p.modelId })) });
    }
  };
  /** agentBench 2026-11-12: pollinations took ~41s to first byte on every step and stayed first
   *  as the sticky. A slow sticky loses only its stickiness; the next step re-ranks normally. */
  const unstick = (c: Candidate, ttftMs: number): void => {
    if (!isSticky(c)) return;
    diagLog('rp.sticky', `${c.platform}::${c.modelId} took ${Math.round(ttftMs / 1000)}s to first byte — not sticky, next step re-ranks`);
    sticky = undefined;
    displaced = [];
    if (providerOpts.sessionId) sessionSticky.delete(providerOpts.sessionId);
  };
  const stickyRunnable = (): Candidate | undefined => {
    const s = sticky;
    if (!s) return undefined;
    if (displaced.some((p) => !isInCooldown(p.platform, p.modelId))) {
      diagLog('rp.sticky', `a model preferred over ${s.platform}::${s.modelId} is back — re-resolving the chain`);
      return undefined;
    }
    if (providerOpts.excludeModels?.includes(`${s.platform}::${s.modelId}`)) return undefined;
    if (isInCooldown(s.platform, s.modelId) || !resolveProvider(s.platform, s.modelId)) return undefined;
    return s;
  };
  /** The step's candidate list: `[sticky]` with the chain deferred, or the full chain. `extend`
   *  appends the (deduped) picker chain once the sticky head has failed — call it when the loop
   *  runs off the end; it is a no-op after the first time. */
  const candidatesForStep = async (sel: { rationale?: SelectionRationale }, promptTokens: number): Promise<{ candidates: Candidate[]; extend: () => Promise<void> }> => {
    const chain = async () => preferFittingWindows(await resolveCandidates(providerOpts, sel), promptTokens);
    // Session-sticky seed (2026-11-11): the turn-level sticky above dies with the provider
    // instance, so turn N+1 re-selected from scratch — a healthy model's warm prompt cache
    // thrown away at every turn boundary. The candidate that served the LAST turn in this
    // conversation goes first again (cooldown-, exclusion- and resolution-checked by
    // stickyRunnable below, and never against an explicit pin). Costs nothing when it fails
    // the checks — the normal chain resolves as if no sticky existed.
    if (!sticky && !providerOpts.pinnedModel && providerOpts.sessionId) {
      const prev = sessionSticky.get(providerOpts.sessionId);
      if (prev && !providerOpts.excludeModels?.includes(`${prev.platform}::${prev.modelId}`)) {
        // The modelId is load-bearing for a custom endpoint: its key is stored per
        // endpoint/model and `getApiKeysFor('custom')` with no id returns [''] — the seed then
        // dialled the endpoint unauthenticated on EVERY step and reported a spurious failover
        // before falling back to the same model with the real key (audit 2026-12-22). The main
        // resolution path below already passes it.
        const keys = await getApiKeysFor(prev.platform, prev.modelId);
        if (keys.length > 0) {
          sticky = { platform: prev.platform, modelId: prev.modelId, apiKeys: keys };
          displaced = prev.displaced ?? [];
          diagLog('rp.sticky', `session resumes on ${prev.platform}::${prev.modelId} (served the previous turn)`);
        }
      }
    }
    const s = stickyRunnable();
    if (!s) return { candidates: await chain(), extend: async () => {} };
    diagLog('rp.sticky', `${s.platform}::${s.modelId} served this turn already — going first, chain deferred`);
    const candidates: Candidate[] = [s];
    let extended = false;
    return {
      candidates,
      extend: async () => {
        if (extended) return;
        extended = true;
        diagLog('rp.sticky', `${s.platform}::${s.modelId} failed — resolving the fallback chain`);
        candidates.push(...(await chain()).filter((c) => !isSticky(c)));
      },
    };
  };

  return {
    specificationVersion: 'v4',
    provider: 'tiermux',
    modelId: providerOpts.pinnedModel ?? `auto-${providerOpts.effort ?? 'medium'}`,
    supportedUrls: {},

    async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
      const messages = toRouterMessages(options.prompt);
      const tools = toRouterTools(options.tools);
      const sel: { rationale?: SelectionRationale } = {};
      const promptTokens = estimateMessagesTokens(messages) + (tools ? estimateTokens(JSON.stringify(tools)) : 0);
      const { candidates, extend } = await candidatesForStep(sel, promptTokens);
      /** Report the model that really served — and fix the rationale to name it, so the
       *  "Why this model?" popover can't credit a candidate that failed over. On a sticky hit
       *  there is no fresh rationale; the one emitted when it first served still names it. */
      const reportServed = (c: Candidate, runtimeName?: string): void => {
        noteServed(c, candidates);
        providerOpts.onModelSelected?.(c.platform, c.modelId, runtimeName);
        if (sel.rationale) providerOpts.onSelectionRationale?.(rationaleForServed(sel.rationale, c.platform, c.modelId));
      };
      if (candidates.length === 0) throw new Error('TierMux: no model candidate resolved');

      let lastError: unknown;
      const deadPlatforms = new Set<string>();
      const refusals: FreeTierRefusals = { anonymous: false, keyed: false };
      const attempts: string[] = [];
      const startedAt = Date.now();
      // Candidates actually dialled this step — the chain deadline may not refuse the first
      // failover (see chainDeadlineMs). Fast failures (429 in ms) never approach it either way.
      let dialedCandidates = 0;
      // Open-ended on purpose: when the sticky head fails, `extend` appends the picker chain
      // and the same loop keeps walking it.
      for (let i = 0; ; i++) {
        if (i >= candidates.length) {
          await extend();
          if (i >= candidates.length) break;
        }
        const c = candidates[i];
        const provider = resolveProvider(c.platform, c.modelId);
        if (!provider) continue;
        if (dialedCandidates >= 2 && Date.now() - startedAt > chainDeadlineMs()) {
          attempts.push(`${c.platform}::${c.modelId} not started (chain deadline reached)`);
          break;
        }
        if (deadPlatforms.has(c.platform)) {
          attempts.push(`${c.platform}::${c.modelId} skipped (platform auth/billing already failed)`);
          continue;
        }
        let candidateError: unknown;
        // Try every stored key within the candidate (rotation on dead/quota'd keys) before
        // abandoning it for the next candidate.
        dialedCandidates++;
        for (let keyIndex = 0; keyIndex < c.apiKeys.length; keyIndex++) {
          const apiKey = c.apiKeys[keyIndex];
          // A key whose silent gate burned the whole chain budget must not exact the same from
          // its sibling key — the next candidate is the failover, not key #2 (2026-12-13).
          // Fast failures never get near the deadline, so ordinary key rotation is untouched.
          if (keyIndex > 0 && Date.now() - startedAt > chainDeadlineMs()) break;
          const baseMessages = candidateSeesImages(c) ? messages : withoutToolImages(messages);
          const toolTokens = tools ? estimateTokens(JSON.stringify(tools)) : 0;
          const preFit = requestMessagesForTpmCap(c.platform, c.modelId, keyIndex, baseMessages, toolTokens);
          if (preFit.skip) {
            attempts.push(`${c.platform}::${c.modelId} ${preFit.reason}`);
            diagLog('rp.tpm', `${c.platform}::${c.modelId} skipped pre-flight — ${preFit.reason}`);
            continue;
          }
          if (preFit.trimmed) diagLog('rp.tpm', `${c.platform}::${c.modelId} pre-fitted to learned TPM cap (~${preFit.tokensBefore} → ~${preFit.tokensAfter} tokens)`);
          const send = (reqMessages: ChatMessage[]) => provider.chatCompletion(apiKey, reqMessages, c.modelId, {
            temperature: options.temperature,
            max_tokens: options.maxOutputTokens,
            tools,
            // `toolChoice` used to stop at toRouterToolChoice()'s definition: the field was never
            // mapped into the adapter options, so `tool_choice` never reached ANY wire and the
            // engine's forced step (toolChoice:'required' on the plan-gap continuation) could not be
            // forced on any provider (audit 2026-12-22).
            tool_choice: toRouterToolChoice(options.toolChoice),
            parallel_tool_calls: true,
            reasoningEffort: effortForCandidate(c, providerOpts.effort),
            sessionId: providerOpts.sessionId,
            abortSignal: options.abortSignal,
            timeoutMs: connectTimeoutFor(c.platform),
            onResponseHeaders: (h: Headers) => noteQuotaHeaders(c.platform, c.modelId, h),
          });
          try {
          let data;
          try {
            data = await send(preFit.messages);
          } catch (firstErr) {
            const plan = isTpmBudgetError(firstErr)
              ? planTpmRetry({ platform: c.platform, modelId: c.modelId, keyIndex, error: firstErr, attemptMessages: preFit.messages, baselineMessages: baseMessages, toolTokens, aborted: options.abortSignal?.aborted })
              : undefined;
            if (!plan?.retryMessages) throw firstErr;
            diagLog('rp.tpm', `${c.platform}::${c.modelId} TPM 413 — retrying once with fitted prompt (~${plan.tokensBefore} → ~${plan.tokensAfter} tokens)`);
            data = await send(plan.retryMessages);
          }
          recordRequest(c.platform, c.modelId);
          reportServed(c, provider.runtimeName);
          // Reported even when the gateway omits usage: this model SERVED, and the footer says
          // so from reportServed above — a silent row is how the two drifted apart.
          providerOpts.onUsage?.({ inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0, model: `${c.platform}::${c.modelId}` });
          const msg = data.choices?.[0]?.message;
          const content: LanguageModelV4GenerateResult['content'] = [];
          if (msg?.content) {
            const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
            const clean = stripThinkTags(raw);
            if (clean) content.push({ type: 'text', text: clean });
          }
          for (const tc of msg?.tool_calls ?? []) {
            content.push({ type: 'tool-call', toolCallId: tc.id, toolName: tc.function.name, input: tc.function.arguments ?? '{}', providerExecuted: false });
          }
          const hasCalls = !!msg?.tool_calls?.length;
          const rawFR = data.choices?.[0]?.finish_reason;
          // Quality failover: a generate that produced neither text nor a tool call is useless —
          // advance to the next candidate instead of returning an empty result.
          if (content.length === 0 && !hasCalls) {
            recordOutcome(c.platform, c.modelId, false);
            continue;
          }
          recordOutcome(c.platform, c.modelId, true);
          return {
            content,
            finishReason: { unified: hasCalls ? 'tool-calls' : (isTruncationFinish(rawFR) ? 'length' : 'stop'), raw: hasCalls ? 'tool_calls' : (rawFR ?? 'stop') },
            usage: toV4Usage(data.usage?.prompt_tokens, data.usage?.completion_tokens),
            warnings: [],
          };
          } catch (e) {
            // An abort is the user's Stop (or a parent's deadline), not a failure of the model.
            // Live probe 2026-11-25: pressing Stop mid-reply put a healthy model into cooldown.
            if (options.abortSignal?.aborted) throw options.abortSignal.reason ?? e;
            // A policy refusal is the provider's answer: surface it verbatim — no cooldown
            // (it says nothing about the model's health) and no failover (routing around a
            // refusal is how a filter gets bypassed).
            if (isContentPolicyRefusal(e)) {
              diagLog('rp.policyRefusal', `${c.platform}::${c.modelId} refused on content policy — surfacing, no failover`);
              throw e;
            }
            lastError = e;
            candidateError = e;
            if (isTpmBudgetError(e)) {
              // Healthy model, unshrinkable request for THIS minute's TPM cap. Neither modelHealth
              // cooldown (recordOutcome) nor noteModelFailure's 413+tools tool quarantine applies.
              learnTpmCapFromError(c.platform, c.modelId, keyIndex, e);
            } else {
              recordOutcome(c.platform, c.modelId, false);
              noteModelFailure(c.platform, c.modelId, e instanceof ProviderHttpError ? e.status : undefined, !!tools?.length, e instanceof Error ? e.message : undefined);
            }
            noteCandidateRefusal(c, e, deadPlatforms, !!apiKey, refusals);
            if (isFailoverWorthy(e)) {
              providerOpts.onFailover?.(`${c.platform}::${c.modelId}`, e instanceof Error ? e.message : String(e));
              // A confirmed overflow condemns every remaining too-small candidate — drop them
              // instead of re-buying the same error from each; the loop then ends with the
              // chain report naming the overflow and every skip.
              if (isContextOverflow(e)) {
                const { kept, dropped } = dropUnfit(candidates, i, promptTokens);
                if (dropped.length) {
                  diagLog('rp.fit', `overflow on ${c.platform}::${c.modelId} — dropping ${dropped.length} impossible candidate(s)`);
                  attempts.push(...dropped);
                  candidates.length = 0;
                  candidates.push(...kept);
                }
              }
              continue; // next key; when keys run out, the candidate loop advances
            }
            throw e;
          }
        }
        if (candidateError) {
          attempts.push(`${c.platform}::${c.modelId} ${candidateError instanceof Error ? candidateError.message : String(candidateError)}`);
          if (isAccountLevel(candidateError)) deadPlatforms.add(c.platform);
        }
      }
      throw chainExhaustedError(candidates, attempts, lastError, refusals);
    },

    async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
      const messages = toRouterMessages(options.prompt);
      const tools = toRouterTools(options.tools);
      const toolTokens = tools ? estimateTokens(JSON.stringify(tools)) : 0;
      const sel: { rationale?: SelectionRationale } = {};
      const promptTokens = estimateMessagesTokens(messages) + (tools ? estimateTokens(JSON.stringify(tools)) : 0);
      const waited = { ms: 0 };
      let { candidates, extend } = await candidatesForStep(sel, promptTokens);
      while (candidates.length === 0 && await waitForCapacity(waited, options.abortSignal)) {
        ({ candidates, extend } = await candidatesForStep(sel, promptTokens));
      }
      /** Report the model that really served — and fix the rationale to name it, so the
       *  "Why this model?" popover can't credit a candidate that failed over. On a sticky hit
       *  there is no fresh rationale; the one emitted when it first served still names it. */
      const reportServed = (c: Candidate, runtimeName?: string): void => {
        noteServed(c, candidates);
        providerOpts.onModelSelected?.(c.platform, c.modelId, runtimeName);
        if (sel.rationale) providerOpts.onSelectionRationale?.(rationaleForServed(sel.rationale, c.platform, c.modelId));
      };
      if (candidates.length === 0) throw new Error('TierMux: no model candidate resolved');
      // Wire visibility: on a tool step the LAST message is the observation the model must
      // read — if it ever renders as JSON-envelope soup again, this line shows it instantly.
      const lastMsg = messages[messages.length - 1];
      if (lastMsg?.role === 'tool') {
        diagLog('rp.toolResult', `msgs=${messages.length} head="${String(lastMsg.content).slice(0, 140).replace(/\n/g, '⏎')}"`);
      }

      let controller!: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
      const stream = new ReadableStream<LanguageModelV4StreamPart>({ start(c) { controller = c; } });
      controller.enqueue({ type: 'stream-start', warnings: [] });

      // Anything thrown outside the per-candidate try (extend() → "Pinned model X could not run")
      // must still error the stream, or the SDK's reader waits forever and the run slot is never
      // released (live repro 2026-10-18: pinned model skipped by the rpm tracker on step N).
      void (async () => { try {
        let lastError: unknown;
        // Platforms that answered 401/402/403 — their remaining models are skipped, and the
        // attempt log below reports WHY so an exhausted chain is legible instead of surfacing
        // one provider's raw error as if no failover had run.
        const deadPlatforms = new Set<string>();
        const refusals: FreeTierRefusals = { anonymous: false, keyed: false };
        const attempts: string[] = [];
        // Candidates whose TPM 413 could not be shrunk away this step. Kept OUT of model cooldown
        // (the model is healthy), but excluded if this step later re-resolves its chain so the
        // capacity-wait loop can never spin re-buying the same 413.
        const tpmFailedModels = new Set<string>();
        let startedAt = Date.now();
        // Candidates actually dialled this step — the chain deadline may not refuse the first
        // failover (see chainDeadlineMs): the silent-head gate and the deadline are both 60s
        // by default, so without this the head's timeout exhausted the step unread.
        let dialedCandidates = 0;

        // ── Delayed hedge (opt-in — see hedgeAfterSetting) ────────────────────────────────────
        // One standby per step at most. It is opened while a silent head is still racing, pulls
        // chunks only until it has content, and is then either adopted by the normal loop when the
        // turn reaches its candidate (buffered chunks first, live stream after) or dropped.
        interface Standby {
          c: Candidate;
          /** The key its request was opened with — adoption only matches the loop's same key. */
          apiKey: string;
          iterator: AsyncIterator<ChatCompletionChunk>;
          buffered: ChatCompletionChunk[];
          hasContent: boolean;
          ctl: AbortController;
          deadline: ReturnType<typeof setTimeout>;
          /** Set by the head currently racing this standby — called when the standby wins. */
          onWin?: () => void;
        }
        let standby: Standby | undefined;
        /** The candidate that lost its race: its remaining keys are skipped, so the loop lands on
         *  the standby that beat it instead of retrying the loser with its next key. */
        let lostRace: Candidate | undefined;
        const hedgeAfter = providerOpts.pinnedModel ? 0 : hedgeAfterSetting();
        /** 0 = this head is never raced. Same exemption every other time gate in this file
         *  applies: a custom/local endpoint's cold load is not a stall (0 for pinned models is
         *  already folded into `hedgeAfter`). Without this, a local Ollama/LM Studio model that
         *  needed 30 s to load would lose its step to a cloud candidate AND burn that candidate's
         *  quota — with hedging defaulting to on, that is every cold local start. */
        const hedgeFor = (c: Candidate): number => (c.platform === 'custom' ? 0 : hedgeAfter);
        const isContent = (chunk: ChatCompletionChunk): boolean => {
          const choice = chunk.choices?.[0];
          if (!choice) return false;
          const delta = choice.delta ?? {};
          return !!delta.content || (delta.tool_calls?.length ?? 0) > 0 || !!choice.finish_reason
            || !!reasoningFromDelta(delta as unknown as Record<string, unknown>);
        };
        const dropStandby = (s: Standby): void => {
          clearTimeout(s.deadline);
          s.onWin = undefined;
          s.ctl.abort(new Error('standby dropped'));
          void s.iterator.return?.(undefined).catch(() => undefined);
          if (standby === s) standby = undefined;
        };
        const openStandby = async (index: number): Promise<Standby | undefined> => {
          if (index >= candidates.length) await extend(); // a sticky head defers the chain until now
          const c = candidates[index];
          const provider = c && resolveProvider(c.platform, c.modelId);
          const apiKey = c?.apiKeys[0];
          if (!c || !provider || !apiKey || deadPlatforms.has(c.platform) || tpmFailedModels.has(`${c.platform}::${c.modelId}`)) return undefined;
          const standbyBase = candidateSeesImages(c) ? messages : withoutToolImages(messages);
          const standbyFit = requestMessagesForTpmCap(c.platform, c.modelId, 0, standbyBase, toolTokens);
          if (standbyFit.skip) return undefined; // fixed prompt already exceeds its learned TPM cap
          const ctl = new AbortController();
          const iterator = provider.streamChatCompletion(apiKey, standbyFit.messages, c.modelId, {
            temperature: options.temperature,
            max_tokens: options.maxOutputTokens,
            tools,
            tool_choice: toRouterToolChoice(options.toolChoice),
            parallel_tool_calls: true,
            reasoningEffort: effortForCandidate(c, providerOpts.effort),
            sessionId: providerOpts.sessionId,
            abortSignal: options.abortSignal ? AbortSignal.any([options.abortSignal, ctl.signal]) : ctl.signal,
            timeoutMs: connectTimeoutFor(c.platform),
            onResponseHeaders: (h: Headers) => noteQuotaHeaders(c.platform, c.modelId, h),
          })[Symbol.asyncIterator]();
          const s: Standby = { c, apiKey, iterator, buffered: [], hasContent: false, ctl, deadline: undefined! };
          standby = s;
          diagLog('rp.hedge', `${c.platform}::${c.modelId} opened as a standby`);
          // Its own bound: a standby with no content after this long is dropped, unpenalised — the
          // normal loop dials and judges that candidate itself if the turn ever gets there.
          s.deadline = setTimeout(() => {
            diagLog('rp.hedge', `${c.platform}::${c.modelId} standby dropped — no content`);
            dropStandby(s);
          }, firstContentTimeoutMs());
          void (async () => {
            try {
              for (;;) {
                const { value, done } = await iterator.next();
                if (done) break;
                s.buffered.push(value);
                if (isContent(value)) { s.hasContent = true; s.onWin?.(); break; }
              }
            } catch {
              // It failed on its own (429/5xx/network): nothing is recorded and nothing is cooled
              // down — the normal loop will dial it and judge it if the turn ever gets there.
              if (standby === s) dropStandby(s); else { clearTimeout(s.deadline); s.onWin = undefined; }
            }
          })();
          return s;
        };
        /** Hands a live standby over to the normal loop for its candidate; undefined when none. */
        const takeStandby = (c: Candidate, apiKey: string): Standby | undefined => {
          const s = standby;
          if (!s || s.c !== c || s.apiKey !== apiKey) return undefined;
          standby = undefined;
          clearTimeout(s.deadline);
          s.onWin = undefined;
          diagLog('rp.hedge', `${c.platform}::${c.modelId} standby adopted — no second request`);
          return s;
        };
        /** An adopted standby replays what it already received, then continues its live stream and
         *  reports how that stream ended (readSseStream's return value). */
        const replay = (s: Standby): AsyncGenerator<ChatCompletionChunk, any> => (async function* () {
          for (const buffered of s.buffered) yield buffered;
          for (;;) {
            const { value, done } = await s.iterator.next();
            if (done) return value;
            yield value;
          }
        })();
        // Open-ended on purpose: when the sticky head fails, `extend` appends the picker chain
        // and the same loop keeps walking it.
        // Shared across candidates: a part already enqueued cannot be retracted, so a candidate
        // that takes over after a mid-stream drop writes into the SAME text/reasoning channel
        // instead of opening a second `text-0`.
        const textId = 'text-0';
        let textStarted = false;
        const reasoningId = 'reasoning-0';
        let reasoningStarted = false;
        let networkRetried = false;
        /** Set when a candidate dropped AFTER text had started: the next candidate that is actually
         *  dialled writes into the same channel behind a visible seam. Deferred until that dial, so
         *  a pinned model or an exhausted chain never announces a continuation that cannot happen. */
        let seamPending = false;
        for (let i = 0; ; i++) {
          if (options.abortSignal?.aborted) { controller.error(options.abortSignal.reason ?? new Error('aborted')); return; }
          if (i >= candidates.length) {
            await extend();
            if (i >= candidates.length) {
              if (textStarted || reasoningStarted) break;
              if (!networkRetried && isNetworkDrop(lastError) && tpmFailedModels.size === 0) {
                networkRetried = true;
                diagLog('rp.networkRetry', `every candidate dropped — one retry in ${NETWORK_RETRY_MS}ms`);
                await abortableSleep(NETWORK_RETRY_MS, options.abortSignal);
                i = -1;
                continue;
              }
              if (!(await waitForCapacity(waited, options.abortSignal))) break;
              const fresh = preferFittingWindows(await resolveCandidates(providerOpts, sel), promptTokens)
                .filter((cand) => !tpmFailedModels.has(`${cand.platform}::${cand.modelId}`));
              if (fresh.length === 0) break; // nothing left that can serve this step — never spin
              candidates.push(...fresh);
              startedAt = Date.now();
              dialedCandidates = 0;
              i--;
              continue;
            }
          }
          const c = candidates[i];
          if (tpmFailedModels.has(`${c.platform}::${c.modelId}`)) continue;
          const provider = resolveProvider(c.platform, c.modelId);
          if (!provider) continue;
          // A live standby for this candidate is already answering — the deadline does not refuse it.
          if (dialedCandidates >= 2 && Date.now() - startedAt > chainDeadlineMs() && standby?.c !== c) {
            attempts.push(`${c.platform}::${c.modelId} not started (chain deadline reached)`);
            break;
          }
          if (deadPlatforms.has(c.platform)) {
            attempts.push(`${c.platform}::${c.modelId} skipped (platform auth/billing already failed)`);
            continue;
          }
          let candidateError: unknown;
          // diagTrace: this candidate's wall-clock + first-chunk time, for the per-model
          // slow-spot hunt. Diagnostic ONLY — selection stays un-learned by design (picker.ts
          // header); this is the read-only descendant of the 2026-09-05 instrumentation.
          const candidateStart = Date.now();
          let firstChunkAt: number | undefined;
          // Every stored key gets a turn within the candidate before it is abandoned — a
          // dead or quota'd key must not cost the whole platform.
          dialedCandidates++;
          for (let keyIndex = 0; keyIndex < c.apiKeys.length; keyIndex++) {
            const apiKey = c.apiKeys[keyIndex];
            // A candidate that lost a hedge race is done: skip its remaining keys so the loop lands
            // on the standby that beat it instead of retrying the loser.
            if (lostRace === c) break;
            // A key whose silent gate burned the chain budget must not exact the same from its
            // sibling key — the next candidate is the failover, not key #2 (2026-12-13). Fast
            // failures (429) stay far under the deadline, so key rotation is untouched.
            if (keyIndex > 0 && Date.now() - startedAt > chainDeadlineMs()) break;
            const baseMessages = candidateSeesImages(c) ? messages : withoutToolImages(messages);
            const preFit = requestMessagesForTpmCap(c.platform, c.modelId, keyIndex, baseMessages, toolTokens);
            if (preFit.skip) {
              attempts.push(`${c.platform}::${c.modelId} ${preFit.reason}`);
              diagLog('rp.tpm', `${c.platform}::${c.modelId} skipped pre-flight — ${preFit.reason}`);
              continue;
            }
            if (preFit.trimmed) diagLog('rp.tpm', `${c.platform}::${c.modelId} pre-fitted to learned TPM cap (~${preFit.tokensBefore} → ~${preFit.tokensAfter} tokens)`);
            let tpmRetryMessages: ChatMessage[] | undefined;
            let tpmRetried = false;
          try {
            // Everything the reasoning channel carried — feeds the nudge decision and the
            // last-resort fold below.
            let reasoningAccum = '';
            /** Streams a reasoning chunk, but does NOT open the block for whitespace alone. A
             *  candidate whose reasoning channel carries only "\n" has shown the user nothing, so
             *  leaving `reasoningStarted` false keeps the silent-candidate failover below armed —
             *  before this, one newline on that channel marked the empty answer HEALTHY and ended
             *  the turn blank (audit 2026-12-22). The held whitespace is flushed with the first
             *  real chunk so the streamed text matches the accumulated one. */
            const emitReasoning = (chunk: string): void => {
              reasoningAccum += chunk;
              if (reasoningStarted) { controller.enqueue({ type: 'reasoning-delta', id: reasoningId, delta: chunk }); return; }
              if (!reasoningAccum.trim()) return;
              reasoningStarted = true;
              controller.enqueue({ type: 'reasoning-start', id: reasoningId });
              controller.enqueue({ type: 'reasoning-delta', id: reasoningId, delta: reasoningAccum });
            };
            let textAccum = '';
            let nextLoopCheck = 600;
            let looped = false;
            // Accumulated tool calls, merged by index across chunks (OpenAI wire behavior).
            const acc = new Map<number, { id: string; name: string; args: string }>();
            let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
            let finish: string | null = null;
            /** How the provider's stream ended — 'done' (its [DONE] terminator arrived), 'eof' (the
             *  connection just closed), undefined (an adapter that synthesises its own finish). */
            let streamEnd: 'done' | 'eof' | undefined;
            // ONE mechanical continuation: a stream that ends with reasoning but no text
            // and no tool calls gets a "final answer now" nudge before anything is folded.
            let nudged = false;

            while (true) {
              // Fresh splitter per attempt — attempt 1 was fully flushed before the nudge.
              const splitter = createStreamTextSplitter();
              const sees = candidateSeesImages(c);
              const base = sees ? messages : withoutToolImages(messages);
              const toolImages = messages.filter((m) => m.role === 'user' && Array.isArray(m.content) && JSON.stringify(m.content).includes(TOOL_IMAGE_LEAD)).length;
              if (toolImages) diagLog('rp.toolImage', `${toolImages} tool image(s) → ${c.platform}::${c.modelId} ${sees ? 'as pixels' : 'as a note (no vision)'}`);
              const attemptBase = tpmRetryMessages ?? preFit.messages;
              const attemptMessages = nudged
                ? [...attemptBase, { role: 'user' as const, content: 'You produced reasoning but no final answer and called no tool. Reply now with your final answer to the user — concise, no meta-commentary, no tool calls.' }]
                : attemptBase;

              // Stall failover, two gates. Headers gate: no chunk AT ALL within ttftGateMsFor ⇒
              // abandon. Content gate: armed on the FIRST chunk, so a stream that heartbeats
              // without ever producing content is abandoned too. Never a cap on generation length.
              const ttftGate = ttftGateMsFor(c.platform, !!providerOpts.pinnedModel);
              const contentGate = ttftGate > 0 ? firstContentTimeoutMs() : 0;
              const ttftController = new AbortController();
              const armStall = (ms: number, what: string) => ms > 0
                ? setTimeout(() => {
                    ttftController.abort(new ProviderHttpError(
                      `${provider.name} produced no ${what} within ${ms}ms — failing over`, 408));
                  }, ms)
                : undefined;
              const headersTimer = armStall(ttftGate, 'response');
              let contentTimer: ReturnType<typeof setTimeout> | undefined;
              let contentSeen = false;
              // Mid-stream stall gate (see streamIdleTimeoutMs), under the same "gates apply" test.
              const idleGate = ttftGate > 0 ? streamIdleTimeoutMs() : 0;
              let idleTimer: ReturnType<typeof setTimeout> | undefined;
              // The SDK's own abort (Stop button / sub-agent timeout) must still kill the
              // request — combine both signals rather than replacing the caller's.
              const ttftSignal = options.abortSignal
                ? AbortSignal.any([options.abortSignal, ttftController.signal])
                : ttftController.signal;
              let loopCut = false;
              /** This attempt itself received a finish_reason (unlike `finish`, which an earlier
               *  nudge attempt of the same candidate may have set). */
              let sawFinish = false;
              streamEnd = undefined;

              // Delayed hedge (opt-in): while THIS attempt is still silent, race the next candidate.
              // One timer per attempt, disarmed the moment the head has content or the attempt ends.
              const adopted = nudged ? undefined : takeStandby(c, apiKey);
              if (adopted) {
                // The standby's request predates this attempt's gates, so forward their aborts to it.
                ttftSignal.addEventListener('abort', () => adopted.ctl.abort(ttftSignal.reason), { once: true });
              }
              let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
              let racing: Standby | undefined;
              let headSettled = false;
              const hedgeDisarm = (headWon: boolean): void => {
                headSettled = true;
                if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = undefined; }
                if (!racing) return;
                const s = racing;
                racing = undefined;
                s.onWin = undefined;
                // When the head answered, its rival is released whatever it has. When the head
                // merely ENDED (its own gate, an error, silence), a rival that already has content
                // is kept for the loop to adopt; one still silent is released.
                if (headWon || !s.hasContent) dropStandby(s);
              };
              const hedgeMs = hedgeFor(c);
              if (hedgeMs > 0 && !nudged && !adopted) {
                hedgeTimer = setTimeout(() => {
                  void (async () => {
                    const opened = !standby;
                    const s = standby ?? await openStandby(i + 1);
                    if (!s) return;
                    if (headSettled) { if (opened) dropStandby(s); return; }
                    racing = s;
                    const lose = (): void => {
                      racing = undefined; // the standby stays — the loop is about to adopt it
                      s.onWin = undefined;
                      lostRace = c;
                      hedgeDisarm(false);
                      ttftController.abort(new ProviderHttpError(
                        `${provider.name} was still silent after ${hedgeMs}ms — ${s.c.platform}::${s.c.modelId} answered first`, 408));
                    };
                    if (s.hasContent) { lose(); return; }
                    s.onWin = lose;
                  })();
                }, hedgeMs);
              }

              // Time-to-first-chunk is NOT measured here any more (2026-09-05). It existed to
              // feed a learned slow-model demotion in the picker; that is gone, and the engine
              // already logs the same number for diagnostics (engine.ttft, off turn start).
              // A candidate that takes over after a mid-stream drop: what is already on screen
              // stays, and this one writes into the SAME channel behind a visible seam rather than
              // restarting a second copy of the answer. Posted here, at the dial, so a pinned model
              // or an exhausted chain never announces a continuation that cannot happen.
              if (seamPending && textStarted) {
                controller.enqueue({ type: 'text-delta', id: textId, delta: TAKEOVER_SEAM });
                seamPending = false;
              }
              // An adopted standby replays its buffered chunks and then continues the request it
              // already has; otherwise this is a fresh request.
              const stream = adopted
                ? replay(adopted)
                : provider.streamChatCompletion(apiKey, attemptMessages, c.modelId, {
                  temperature: options.temperature,
                  max_tokens: options.maxOutputTokens,
                  tools,
                  tool_choice: toRouterToolChoice(options.toolChoice),
                  parallel_tool_calls: true,
                  reasoningEffort: effortForCandidate(c, providerOpts.effort),
                  sessionId: providerOpts.sessionId,
                  abortSignal: ttftSignal,
                  timeoutMs: connectTimeoutFor(c.platform),
                  onResponseHeaders: (h: Headers) => noteQuotaHeaders(c.platform, c.modelId, h),
                });
              const iterator = stream[Symbol.asyncIterator]();
              let drained = false;
              try {
                // Manual iteration rather than for-await so the generator's RETURN value — how the
                // stream ended — is captured; `yield*` forwards it up from readSseStream.
                while (true) {
                const next = await iterator.next();
                if (next.done) { streamEnd = next.value; drained = true; break; }
                const chunk = next.value;
                  // First chunk: the stream is alive, so the headers gate is done and the
                  // content gate's clock starts HERE.
                  if (firstChunkAt === undefined) {
                    firstChunkAt = Date.now();
                    diagLog('rp.ttft', `${c.platform}::${c.modelId} first chunk after ${firstChunkAt - candidateStart}ms`);
                    // Local TTFT telemetry: the picker reads this EWMA as a tiebreak among
                    // otherwise-equal tail peers (latencyTracker.ts) — measured speed only
                    // ever orders peers the deterministic keys already tied.
                    recordLatency(c.platform, c.modelId, firstChunkAt - candidateStart);
                  }
                  if (headersTimer) clearTimeout(headersTimer);
                  // Mid-stream stall gate: once armed, EVERY chunk re-arms it — a heartbeat proves
                  // the socket is alive even when it carries no progress.
                  if (idleTimer) { clearTimeout(idleTimer); idleTimer = armStall(idleGate, 'data mid-stream'); }
                  if (contentGate > 0 && !contentSeen && !contentTimer) contentTimer = armStall(contentGate, 'content chunk');
                  if (chunk.usage) usage = chunk.usage;
                  const choice = chunk.choices?.[0];
                  if (!choice) continue;
                  if (choice.finish_reason) { finish = choice.finish_reason; sawFinish = true; }
                  const delta = choice.delta ?? {};
                  // Thinking arrives as native reasoning fields or `<think>` markup in content;
                  // the splitter routes both to the reasoning channel without doubling.
                  const split = splitter.feed(delta.content, reasoningFromDelta(delta as unknown as Record<string, unknown>));
                  if (split.text || split.reasoning || (delta.tool_calls?.length ?? 0) > 0 || choice.finish_reason) {
                    contentSeen = true;
                    // The head answered: whichever standby was opened for it loses.
                    hedgeDisarm(true);
                    if (contentTimer) { clearTimeout(contentTimer); contentTimer = undefined; }
                    if (idleGate > 0 && !idleTimer) idleTimer = armStall(idleGate, 'data mid-stream');
                  }
                  if (split.reasoning) emitReasoning(split.reasoning);
                  if (split.text) {
                    if (!textStarted) { textStarted = true; controller.enqueue({ type: 'text-start', id: textId }); }
                    controller.enqueue({ type: 'text-delta', id: textId, delta: split.text });
                    textAccum += split.text;
                  }
                  // Either channel can loop — the live repro looped in reasoning.
                  const streamed = textAccum.length + reasoningAccum.length;
                  if (streamed >= nextLoopCheck) {
                    nextLoopCheck = streamed + 400;
                    if (isDegenerateRepeat(textAccum) || isDegenerateRepeat(reasoningAccum)) {
                      loopCut = true;
                      diagLog('rp.loop', `${c.platform}::${c.modelId} repeating itself after ${streamed} chars — cutting the stream`);
                      ttftController.abort(new Error('degenerate repetition'));
                      break;
                    }
                  }
                  for (const tc of delta.tool_calls ?? []) {
                    const idx = tc.index ?? 0;
                    const slot = acc.get(idx) ?? { id: tc.id ?? `call-${idx}`, name: '', args: '' };
                    if (tc.id) slot.id = tc.id;
                    if (tc.function?.name) slot.name += tc.function.name;
                    if (tc.function?.arguments) slot.args += tc.function.arguments;
                    acc.set(idx, slot);
                  }
                }
              } catch (e) {
                // A connection that drops AFTER the provider's own finish_reason is a complete
                // reply on a badly terminated body — keep it rather than failing over and
                // re-buying the whole answer. Before that frame the same error is a cut reply.
                if (sawFinish && isConnectionDrop(e)) {
                  diagLog('rp.candidate', `${c.platform}::${c.modelId} connection dropped after its finish frame — keeping the reply`);
                } else if (!loopCut) {
                  // TPM 413 arrives before any answer bytes: learn the per-minute cap and retry
                  // THIS model once with a baseline-derived fitted prompt before giving up on it.
                  // Nothing has reached the UI, so retrying in place is invisible and duplicate-free.
                  if (!tpmRetried && !nudged && !adopted && lostRace !== c && !options.abortSignal?.aborted
                    && textAccum.length === 0 && acc.size === 0 && !reasoningAccum.trim() && isTpmBudgetError(e)) {
                    const plan = planTpmRetry({ platform: c.platform, modelId: c.modelId, keyIndex, error: e, attemptMessages, baselineMessages: base, toolTokens });
                    if (plan.retryMessages) {
                      tpmRetried = true;
                      tpmRetryMessages = plan.retryMessages;
                      diagLog('rp.tpm', `${c.platform}::${c.modelId} TPM 413 — retrying once with fitted prompt (~${plan.tokensBefore} → ~${plan.tokensAfter} tokens)`);
                      continue; // finally clears timers and closes the failed iterator first
                    }
                  }
                  throw e;
                }
              } finally {
                // ALWAYS clear, including the throw-before-first-chunk path. A candidate
                // that fails to connect (the common 429/5xx) skipped the old post-loop
                // clear entirely, leaving an armed timer for the whole gate window that
                // later fired into an AbortController nobody was listening to any more.
                if (headersTimer) clearTimeout(headersTimer);
                if (contentTimer) clearTimeout(contentTimer);
                if (idleTimer) clearTimeout(idleTimer);
                if (hedgeTimer) clearTimeout(hedgeTimer);
                hedgeDisarm(false);
                // Close a stream we stopped reading (loop cut, gate abort) so its reader is released.
                if (!drained) void iterator.return?.(undefined).catch(() => undefined);
              }
              if (loopCut) { looped = true; finish = 'stop'; }

              const flushed = splitter.flush();
              if (flushed.reasoning) emitReasoning(flushed.reasoning);
              if (flushed.text) {
                textAccum += flushed.text;
                if (!textStarted) { textStarted = true; controller.enqueue({ type: 'text-start', id: textId }); }
                controller.enqueue({ type: 'text-delta', id: textId, delta: flushed.text });
              }

              // Degenerate end → ONE "final answer now" nudge, then give up on nudging.
              if (needsFinalNudge(textStarted, acc.size, reasoningAccum) && !nudged) {
                nudged = true;
                continue;
              }
              break;
            }

            // gpt-oss leaks Harmony tokens into streamed names (`grep<|channel|>commentary`); the
            // non-streaming path always cleaned them, this one did not (pollinations openai-fast, 2026-10-12).
            for (const tc of acc.values()) tc.name = sanitizeToolName(tc.name);
            foldNamelessToolCalls(acc);
            // Tool calls written as text, or split between the call and the text (adoptInlineToolCalls).
            const adopted = adoptInlineToolCalls(textAccum, [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc), tools ?? []);
            if (adopted) {
              diagLog('rp.inline', `${c.platform}::${c.modelId} ${acc.size ? 'filled a split tool call from its text' : `adopted ${adopted.length} text tool call(s)`}`);
              acc.clear();
              adopted.forEach((tc, i) => acc.set(i, tc));
            }

            // Empty-final fold — see foldEmptyFinal. LAST RESORT for a candidate that already
            // streamed reasoning: promote whatever the reasoning channel carried rather than
            // switch mid-stream (that would corrupt the output with a half-shown model).
            const folded = foldEmptyFinal(textStarted, acc.size, reasoningAccum);
            if (folded) {
              textStarted = true;
              controller.enqueue({ type: 'text-start', id: textId });
              controller.enqueue({ type: 'text-delta', id: textId, delta: folded });
            }
            const hasOutput = textStarted || acc.size > 0;
            if (!hasOutput) {
              // Truly silent candidate (no text, no tools, and no foldable reasoning): treat as
              // a quality failure and fail over to the next candidate instead of ending the turn
              // empty. Only safe when nothing was already streamed to the user — if this candidate
              // showed reasoning, the nudge/fold above keeps the turn alive instead of switching.
              if (!reasoningStarted && acc.size === 0) {
                diagLog('rp.candidate', `${c.platform}::${c.modelId} silent after ${Date.now() - candidateStart}ms — quality failover`);
                recordOutcome(c.platform, c.modelId, false);
                continue; // → Model B / C / D
              }
            }

            recordRequest(c.platform, c.modelId);
          reportServed(c, provider.runtimeName);
            if (firstChunkAt !== undefined && firstChunkAt - candidateStart > STICKY_SLOW_FIRST_BYTE_MS) unstick(c, firstChunkAt - candidateStart);
            // A FOLDED turn (reasoning only, no content, no tool call) is not a success: reporting
            // it healthy kept Auto re-picking nemotron-3-ultra-free every turn (×3, 2026-08-28).
            // The answer still ships; the cooldown steers the NEXT turn elsewhere.
            recordOutcome(c.platform, c.modelId, !folded && !looped);
            providerOpts.onUsage?.({ inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0, model: `${c.platform}::${c.modelId}` });
            if (reasoningStarted) controller.enqueue({ type: 'reasoning-end', id: reasoningId });
            if (textStarted) controller.enqueue({ type: 'text-end', id: textId });
            const hasCalls = acc.size > 0;
            for (const [idx, tc] of [...acc.entries()].sort((a, b) => a[0] - b[0])) {
              controller.enqueue({ type: 'tool-input-start', id: tc.id, toolName: tc.name });
              controller.enqueue({ type: 'tool-input-delta', id: tc.id, delta: tc.args });
              controller.enqueue({ type: 'tool-input-end', id: tc.id });
              controller.enqueue({ type: 'tool-call', toolCallId: tc.id, toolName: tc.name, input: tc.args });
              void idx;
            }
            // ai >= 7.0.149 'interrupted': the connection closed before the stream's completion
            // signal — no finish_reason AND no [DONE] terminator (readSseStream's return value,
            // forwarded up by `yield*`). Such a reply is a prefix; the engine pauses it with
            // Continue instead of shipping it as complete. A provider that ends on [DONE] without
            // ever sending a finish_reason is NOT cut, so it is not flagged (streamEnd is 'done').
            const cut = finish === null && streamEnd === 'eof' && hasOutput;
            if (finish === null) {
              diagLog('rp.noFinishReason', `${c.platform}::${c.modelId} stream ended without a finish_reason (ended by ${streamEnd ?? 'adapter'}) after ${Date.now() - candidateStart}ms — reported as ${cut ? "'interrupted'" : "'stop'"}`);
            }
            // A 200 that ends on content_filter is the provider's refusal arriving as a normal
            // finish (OpenAI shape): the filtered output IS the answer — never a failover, and
            // now visible in diag instead of looking like an ordinary stop.
            if (finish === 'content_filter') {
              diagLog('rp.contentFilter', `${c.platform}::${c.modelId} stream ended on content_filter — reply cut by the provider's filter`);
            }
            controller.enqueue({
              type: 'finish',
              finishReason: {
                unified: cut ? 'interrupted' : hasCalls ? 'tool-calls' : (isTruncationFinish(finish) ? 'length' : 'stop'),
                raw: cut ? 'eof' : hasCalls ? 'tool_calls' : (finish ?? 'stop'),
              },
              usage: toV4Usage(usage?.prompt_tokens, usage?.completion_tokens),
            });
            diagLog('rp.candidate', `${c.platform}::${c.modelId} served in ${Date.now() - candidateStart}ms${folded ? ' (folded)' : ''}`);
            if (standby) dropStandby(standby);
            controller.close();
            return;
          } catch (e) {
            // An abort is the user's Stop (or a parent's deadline), not a failure of the model.
            // Live probe 2026-11-25: pressing Stop mid-reply put a healthy model into cooldown.
            if (options.abortSignal?.aborted) { controller.error(options.abortSignal.reason ?? e); return; }
            // Same policy-refusal rule as doGenerate: the provider's answer, surfaced
            // verbatim — no cooldown, no failover around the filter.
            if (isContentPolicyRefusal(e)) {
              diagLog('rp.policyRefusal', `${c.platform}::${c.modelId} refused on content policy — surfacing, no failover`);
              controller.error(e);
              return;
            }
            lastError = e;
            candidateError = e;
            diagLog('rp.candidate', `${c.platform}::${c.modelId} failed after ${Date.now() - candidateStart}ms`);
            if (isTpmBudgetError(e)) {
              learnTpmCapFromError(c.platform, c.modelId, keyIndex, e);
              tpmFailedModels.add(`${c.platform}::${c.modelId}`);
            } else {
              recordOutcome(c.platform, c.modelId, false);
              noteModelFailure(c.platform, c.modelId, e instanceof ProviderHttpError ? e.status : undefined, !!tools?.length, e instanceof Error ? e.message : undefined);
            }
            noteCandidateRefusal(c, e, deadPlatforms, !!apiKey, refusals);
            // A pinned model runs alone (2026-08-31): its dropped connection is its own visible
            // failure — no failover notice for a continuation that cannot happen.
            if (isFailoverWorthy(e) && !(providerOpts.pinnedModel && isConnectionDrop(e))) {
              // Text already on screen stays; the next candidate that is ACTUALLY dialled continues
              // in the same channel behind a visible seam (seamPending, posted just before that
              // dial) rather than restarting a second copy of the answer.
              if (textStarted) seamPending = true;
              providerOpts.onFailover?.(`${c.platform}::${c.modelId}`, e instanceof Error ? e.message : String(e));
              // Same as doGenerate: a confirmed overflow makes the remaining too-small
              // candidates impossible — drop them rather than replay the error on each.
              if (isContextOverflow(e)) {
                const { kept, dropped } = dropUnfit(candidates, i, promptTokens);
                if (dropped.length) {
                  diagLog('rp.fit', `overflow on ${c.platform}::${c.modelId} — dropping ${dropped.length} impossible candidate(s)`);
                  attempts.push(...dropped);
                  candidates.length = 0;
                  candidates.push(...kept);
                }
              }
              continue; // next key; when keys run out, the candidate loop advances
            }
            controller.error(e);
            return;
          }
          }
          // Every key for this candidate is spent. An account-level refusal condemns the whole
          // platform, not just this model.
          if (candidateError) {
            attempts.push(`${c.platform}::${c.modelId} ${candidateError instanceof Error ? candidateError.message : String(candidateError)}`);
            if (isAccountLevel(candidateError)) deadPlatforms.add(c.platform);
          }
          if (lostRace === c) lostRace = undefined;
        }
        if (standby) dropStandby(standby);
        controller.error(chainExhaustedError(candidates, attempts, lastError, refusals));
      } catch (e) {
        try { controller.error(e); } catch { /* already closed or errored */ }
      } })();

      return { stream };
    },
  };
}
