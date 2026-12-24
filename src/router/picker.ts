// Model picker: task kind → candidate chain, plus per-model cooldown and declared rpm/rpd
// windows. Ordering is readable: pin → task table → speed class → intelligence rank, with an
// OPTIONAL user-feedback tiebreak (👍/👎 from ModelStatsStore) that picks the preferred model
// among otherwise-equal peers. No learned health scoring, no hedging — a slow-model demotion
// was tried for a day in 2026-09 and removed; do not re-add. Measured TTFT (latencyTracker)
// is a tiebreak only: it sits between headroom and declared speed in the tail order, so it
// can reorder peers the deterministic keys already tied but never lift/demote across
// tier/rank/vote; unmeasured models keep their declared speed class. Sources are injected at
// activation via setModelSources; headless callers get keyless platforms only.

import type { Catalog } from '../catalog/catalog';
import type { SettingsStore } from '../config/settingsStore';
import type { SecretStore } from '../config/secrets';
import type { ModelStatsStore } from '../config/modelStats';
import { allPlatformInfo, platformCarriesRawPdf, platformFlattensContent, setCustomEndpointSource } from '../providers';
import type { ChatMessage, CatalogModel } from '../shared/types';
import { classifyTask, type TaskKind } from '../agent/routing';
import { RateTracker } from './rateTracker';
import { isTpmBudgetMessage } from './tpmBudget';
import { LatencyTracker } from './latencyTracker';
import type { LatencyStore } from '../config/latencyStore';
import { TIER_ORDER, tierOf, type ModelTier } from '../catalog/discovery';
import type { QuotaStore } from '../config/quotaStore';
import type { TaskRoundStore } from '../config/taskRoundStore';
import { diagLog } from '../util/diag';
import { NoVisionModelError } from './errors';

/** Skip reason for a model whose provider the user switched off — recorded so no other reason
 *  can claim it, never reported (see the skipList filter). */
const PROVIDER_OFF = 'provider switched off in Manage Models & Keys';

/** Layer-wise head floor (2026-09-22, tightened 2026-11-11): the minimum quality tier allowed
 *  to LEAD each task kind — real work (agent/coding/debug/plan) leads only with frontier/strong.
 *  Until 2026-11-11 a below-floor row could buy the lead with speedRank ≤ 2 ("latency is the
 *  product") — which in practice meant every curated fast-mid head led real work, and the
 *  2026-11-11 audit traced "slow AND weak on big tasks" straight to it: the fast head was
 *  neither fast enough to matter nor strong enough to finish. Speed no longer buys the lead
 *  for a floored kind; the all-blocked fallback below still guarantees the chain never empties.
 *  Kinds absent from the map (trivial, vision) keep the legacy small/unknown-only gate. */
const HEAD_MIN_TIER: Partial<Record<TaskKind, ModelTier>> = {
  agent: 'strong', coding: 'strong', debug: 'strong', plan: 'strong',
  chat: 'mid', longContext: 'mid',
};

/** Auto leads with windows that can hold a long session (2026-09-24, user direction). A smaller
 *  or undeclared window (budgeted as 32k, executionProfile.ts) forces early compaction and the
 *  session forgets what it read. 1 = small, sorts after 0. */
const LARGE_WINDOW = 128_000;
function smallWindow(meta: CatalogModel | undefined): number {
  return (meta?.contextWindow ?? 0) >= LARGE_WINDOW ? 0 : 1;
}

/** Whether tier/speed is allowed to LEAD taskKind on a tool turn — single source of truth
 *  for both the table loop (chain membership) and the tail sort (so a gated-out candidate
 *  can never outrank a gate-passing one after falling through to the enabled-tail pad,
 *  2026-09-23: the head gate above used to only filter the table, and a demoted candidate
 *  walked right back in via the unconditional tail pad and could still lead). `undefined`
 *  = passes the gate. Only meaningful when the caller has already checked
 *  `opts.requireTools` — this has no opinion on non-tool turns, same as the gate it
 *  replaces. Every task kind not in HEAD_MIN_TIER (trivial, vision) keeps only the
 *  small/unknown check — no speed cap, since speed IS trivial's product and vision is
 *  curated/capability-bound (see HEAD_MIN_TIER's own comment).
 *
 *  Wording note: this string is shown twice — as a table-loop skip reason AND (via
 *  blockedReason) as the tail's "why isn't this leading" label for a candidate that IS in
 *  the chain. "Never leads" would be false in the all-blocked fallback case, so every
 *  reason says "may serve if no eligible model exists" rather than an absolute. */
function headGateSkipReason(taskKind: TaskKind, tier: ModelTier, speed: number): string | undefined {
  if (tier === 'small' || tier === 'unknown') {
    return `${tier} tier — utility/last-resort tier, demoted while an eligible model exists`;
  }
  const floor = HEAD_MIN_TIER[taskKind];
  if (floor === undefined) return undefined;
  if (TIER_ORDER[tier] > TIER_ORDER[floor]) {
    return `${tier} tier, speedRank ${speed} — below the ${taskKind} head floor; may serve if no eligible model exists`;
  }
  if (speed >= 4) {
    return `speedRank ${speed} — tail last resort; may serve if no eligible model exists`;
  }
  return undefined;
}

/** platform::modelId → candidate chain per task kind. Ordered: best first. */
export const TASK_ROUTING: Record<TaskKind, string[]> = {
  // Every id here MUST exist in media/catalog.json; a renamed gateway id goes dead silently
  // (11 of 13 were once dead), which is why the tail below is rank-sorted, not table-dependent.
  // opencode:: rows use the official-client costume (4-tool fingerprint quartet, Bearer public,
  // canonical descending session ID) matching 9router/omniroute; keyless traffic reaches the
  // free lane cleanly.
  coding: ['groq::openai/gpt-oss-120b', 'cerebras::gpt-oss-120b', 'kilo::nvidia/nemotron-3-ultra-550b-a55b:free', 'opencode::big-pickle', 'opencode::nemotron-3.5-lightning-free'],
  debug: ['groq::openai/gpt-oss-120b', 'cerebras::gpt-oss-120b', 'kilo::nvidia/nemotron-3-ultra-550b-a55b:free', 'opencode::big-pickle'],
  // Gemini leads when a Google key exists, but the tail below is NOT a safety net on a vision
  // turn — it used to pad the chain with every enabled model regardless of supportsVision, so a
  // keyless install with no Google key answered an image with a text-only model that silently
  // dropped it. The three keyless entries are tool-capable frontier/strong-tier vision rows, so
  // Auto mode routes an attachment with zero setup. ovh::Qwen3.5-397B-A17B is vision-capable too
  // but speedRank 5, and the table head has no slow-row cap the way the tail does — it stays a
  // tail-only last resort (2026-09-04: a speed-5 row took ~5 minutes to answer).
  // 2026-12-13: the three keyless rows went dead when kilo/opencode rotated their free
  // catalogs (ids removed), which silently left keyless installs with NO vision candidate —
  // the table is the whole safety net here. Replacements are current catalog rows: all
  // vision+tools capable, rank 2, keyless. routerSticky/routingGates lock table↔catalog.
  vision: ['google::gemini-2.5-flash', 'opencode::deepseek-v4.1-flash-free', 'kilo::nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 'kilo::nvidia/nemotron-3.5-super-vl:free'],
  longContext: ['google::gemini-2.5-flash', 'groq::openai/gpt-oss-120b', 'kilo::nvidia/nemotron-3-ultra-550b-a55b:free'],
  plan: ['groq::openai/gpt-oss-120b', 'kilo::nvidia/nemotron-3-ultra-550b-a55b:free', 'opencode::big-pickle'],
  // Latency IS the product here (inline completions, commit messages, titles), so this table is
  // ordered by speedRank, not tier. No keyless row is speedRank 1 since step-3.7-flash left the
  // catalog; the two Kilo rows are speedRank 2 and answered a tool call in 2-3s (2026-10-13), so a
  // zero-setup install still gets a fast head. kilo::kilo-auto/free is speedRank 1 but a router
  // alias — kilo picks the model, so its latency is unknowable; it stays out on purpose.
  // 2026-11-11: inclusionai/ling-3.1-flash and stepfun/step-5-preview-free left Kilo's catalog —
  // ernie-5.5-flash-preview:free is the current speedRank-2 keyless head.
  // 2026-12-21: baidu/ernie-5.5-flash-preview:free left Kilo's catalog — opencode::deepseek-v4.1-flash-free
  // is a live speedRank-2, tool-capable, keyless row.
  trivial: ['cerebras::gemma-4-31b', 'opencode::deepseek-v4.1-flash-free', 'groq::openai/gpt-oss-20b', 'kilo::nvidia/nemotron-3-ultra-550b-a55b:free'],
  chat: ['groq::openai/gpt-oss-120b', 'kilo::nvidia/nemotron-3-ultra-550b-a55b:free', 'opencode::big-pickle', 'kilo::nvidia/nemotron-3.5-lightning:free'],
  agent: ['groq::openai/gpt-oss-120b', 'cerebras::gpt-oss-120b', 'kilo::nvidia/nemotron-3-ultra-550b-a55b:free', 'opencode::big-pickle', 'opencode::nemotron-3.5-lightning-free'],
};

/** One row of the "Why this model?" report — numeric fields mirror the old scoring Router's
 *  shape so the webview popover renders unchanged (it calls .toFixed on score/capability/
 *  runtime/confidence). Runtime 1.0 / confidence 0 = v3 keeps no learned health multiplier. */
export interface SelectionRationale {
  taskKind: TaskKind;
  picked?: string;
  entries: Array<{
    model: string;
    selected: boolean;
    score: number;
    capability: number;
    runtime: number;
    preference: number;
    confidence: number;
    reason: string;
    /** Skip reason when absent from the chain (mirrors the old Router's string skip). */
    skip?: string;
    /** Keyless platforms need no API key — the webview lists only these as candidates. */
    keyless?: boolean;
  }>;
}

/** Re-point a rationale at the model that ACTUALLY served the turn. selectModel() builds the
 *  report before a byte is sent, so after a failover the popover named a model that never ran
 *  (2026-08-31). Candidates passed over on the way are relabelled tried-and-failed. Unchanged
 *  when the served model is already selected or not in the report. */
export function rationaleForServed(
  rationale: SelectionRationale,
  platform: string,
  modelId: string,
): SelectionRationale {
  const served = `${platform}::${modelId}`;
  if (rationale.picked === served) return rationale;
  const at = rationale.entries.findIndex((e) => e.model === served);
  if (at === -1) return rationale;
  return {
    ...rationale,
    picked: served,
    entries: rationale.entries.map((e, i) => {
      if (e.model === served) {
        // Keep the label that explains HOW it got into the chain, drop the "failover #n"
        // tail — it is not a failover any more, it is the answer.
        const how = e.reason.replace(/\s*—\s*failover #\d+$/, '').replace(/\s*—\s*serves this turn$/, '');
        return { ...e, selected: true, reason: `${how} — served this turn` };
      }
      // Only candidates BEFORE the winner were actually attempted; later ones were never dialed.
      if (i < at && !e.skip) {
        const how = e.reason.replace(/\s*—\s*(serves this turn|failover #\d+)$/, '');
        return { ...e, selected: false, reason: `${how} — tried first, failed over` };
      }
      return { ...e, selected: false };
    }),
  };
}

export interface ModelSelection {
  /** First choice as `platform::modelId`. */
  model: string;
  /** Rest of the chain, tried in order on 429/5xx/network failure. */
  fallbackChain: string[];
  taskKind: TaskKind;
  /** Present when sources are wired — drives the footer's "Why this model?" popup. */
  rationale?: SelectionRationale;
}

export interface ModelSources {
  catalog: Catalog;
  settings: SettingsStore;
  secrets: SecretStore;
  /** Optional per-task-kind 👍/👎 feedback store. When wired, a model's net vote score
   *  breaks ties among otherwise-equal peers (same speed class + intelligence rank).
   *  Absent for headless/library callers, so ordering there equals no-vote behavior. */
  stats?: ModelStatsStore;
}

let sources: ModelSources | undefined;

/** Wired once by extension.ts at activation. */
export function setModelSources(s: ModelSources): void {
  sources = s;
  setCustomEndpointSource(() => s.settings.getCustomEndpoints?.() ?? []);
}

/** API keys for a platform from the wired SecretStore — [''] for keyless platforms
 *  (BaseProvider.authHeader omits the header entirely). [] for a keyed platform with no
 *  stored key: the caller treats that as "candidate unavailable", so selection falls
 *  through to whatever the user CAN use instead of sending a guaranteed-401 request.
 *  A `keyOptional` platform (OpenCode Zen) is neither: its anonymous free tier serves with
 *  no key, so the pool is preferred when it is non-empty and '' is the fallback. */
export async function getApiKeysFor(platform: string, modelId?: string): Promise<string[]> {
  // A custom endpoint's key is optional and stored per endpoint or per model, never in the platform pool.
  if (platform === 'custom') {
    const [epId, ...upstream] = (modelId ?? '').split('::');
    if (!epId || !sources) return [''];
    const key = await sources.secrets.getCustomModelKey?.(epId, upstream.join('::')) ?? await sources.secrets.getCustomKey?.(epId);
    return [key ?? ''];
  }
  const provider = allPlatformInfo().find((p) => p.platform === platform);
  if (provider?.keyless && !provider.keyOptional) return [''];
  if (!sources) return provider?.keyOptional ? [''] : [];
  // Empty strings must not count as "usable": a stale '' entry in the pool passed the
  // platformUsable check, then died at provider key parsing instead of failing over
  // (live repro 2026-08-28: turns killed by `Cloudflare key must be "account_id:api_token"`
  // at 18:22/18:44 with cloudflare unticked and no key set in the UI).
  const keys = (await sources.secrets.getKeys(platform as import('../shared/types').Platform)).filter((k) => k.trim());
  if (platform === 'cloudflare') {
    // Cloudflare stores accountId and token separately; the wire format is `accountId:token`
    // (parseKey throws on a bare token). No accountId ⇒ platform unavailable.
    const accountId = await sources.secrets.getCloudflareAccountId();
    if (!accountId) return [];
    return keys.map((k) => (k.startsWith(accountId + ':') ? k : `${accountId}:${k}`));
  }
  return keys.length ? keys : (provider?.keyOptional ? [''] : []);
}

/** Whether a model key needs no API key — keyless platforms run free with zero setup. The
 *  webview's "Other candidates" section lists only keyless models (the fallbacks that can
 *  actually join a turn), so the picker stamps every rationale entry with this flag. */
function keylessOf(key: string): boolean {
  return allPlatformInfo().find((p) => p.platform === key.split('::')[0])?.keyless ?? false;
}

/** Net user feedback (👍−👎) for a model on this task kind. 0 when no stats store is wired
 *  (headless/library) or no votes exist, so the comparator collapses back to today's exact
 *  ordering. */
function voteScore(taskKind: string, key: string): number {
  const sep = key.indexOf('::');
  return sources?.stats?.score(taskKind, sep >= 0 ? key.slice(0, sep) : key, sep >= 0 ? key.slice(sep + 2) : '') ?? 0;
}

/** Declared-quota accounting, inherited from the deleted Router (plan §4.2). Hydrated from the
 *  QuotaStore at activation so a window reload keeps respecting limits already consumed.
 *  Module-level like the health map: one tracker per extension host. */
let rateTracker = new RateTracker();
export function setQuotaStore(store: QuotaStore | undefined): void {
  rateTracker = new RateTracker(store);
}
/** Record a request against the declared rpm/rpd windows — called on every served candidate. */
export function recordRequest(platform: string, modelId: string): void {
  rateTracker.record(platform, modelId);
}

/** Measured-TTFT aggregates for the tail-order tiebreak (latencyTracker.ts). Hydrated from
 *  the LatencyStore at activation so samples survive reloads and accumulate for the models
 *  this user actually runs; module-level like rateTracker: one tracker per extension host. */
let latencyTracker = new LatencyTracker();
export function setLatencyStore(store: LatencyStore | undefined): void {
  latencyTracker = new LatencyTracker(store);
}
/** Record one TTFT sample — called by routerProvider at every served candidate's first chunk. */
export function recordLatency(platform: string, modelId: string, ttftMs: number): void {
  latencyTracker.record(platform, modelId, ttftMs);
}
/** Test seam (latencyTiebreak e2e shares this module across scenarios). */
export function __resetLatencyTracker(): void {
  latencyTracker = new LatencyTracker();
}

/** Catalog lookup through the wired sources — lets callers resolve a served model's metadata
 *  (context window, ranks) without holding their own Catalog reference. `undefined` when no
 *  sources are wired (headless) or the id is not in the catalog, which every caller must treat
 *  as "unknown model" rather than an error. */
export function findCatalogModel(platform: string, modelId: string): CatalogModel | undefined {
  return sources?.catalog.find(platform, modelId);
}

/** The model that WOULD serve this task kind right now, without a request (the auto-compaction
 *  budget needs its context window before the turn starts). Saves/restores the rotation
 *  counter so a peek never changes what the next real turn picks. */
export async function peekTopModel(taskKind: string): Promise<CatalogModel | undefined> {
  if (!sources) return undefined;
  const saved = taskRoundCounters.get(taskKind);
  try {
    const sel = await selectModel([], { taskKind, requireTools: true });
    const [platform, ...rest] = sel.model.split('::');
    return findCatalogModel(platform, rest.join('::'));
  } catch {
    return undefined; // a peek must never fail a turn
  } finally {
    if (saved === undefined) taskRoundCounters.delete(taskKind);
    else taskRoundCounters.set(taskKind, saved);
  }
}

/** Expand 'auto' into the full enabled-model list when no sources are wired (headless). */
function keylessFallback(): ModelSelection {
  const keyless = allPlatformInfo().filter((p) => p.keyless).map((p) => p.platform);
  const chain = keyless.map((p) => `${p}::auto`);
  return { model: chain[0] ?? 'groq::llama-3.3-70b-versatile', fallbackChain: chain.slice(1), taskKind: 'chat' };
}

/** Per-model cooldown — the ONLY resilience state the picker keeps. A failing model is skipped
 *  until its cooldown elapses; a success resets it. Exponential 30s → 10m. In-memory only:
 *  persisting it (tried 2026-09-04) left stale cooldowns shadowing recovered models. */
interface ModelHealth { failures: number; cooldownUntil: number; }
const modelHealth = new Map<string, ModelHealth>();
const HEALTH_BASE_MS = 30_000;
/** 2m → 10m (2026-09-04): a 429/500-ing free provider stays down for minutes, and a 2-minute
 *  memory re-paid its failure latency on almost every turn. The 30s base still lets a
 *  recovered model back within a minute of its FIRST failure. */
const HEALTH_MAX_MS = 10 * 60_000;
function healthKey(platform: string, modelId: string): string { return `${platform}::${modelId}`; }
function cooldownFor(failures: number): number {
  return Math.min(HEALTH_BASE_MS * 2 ** Math.max(0, failures - 1), HEALTH_MAX_MS);
}
export function recordOutcome(platform: string, modelId: string, ok: boolean): void {
  const key = healthKey(platform, modelId);
  if (ok) { modelHealth.set(key, { failures: 0, cooldownUntil: 0 }); return; }
  const failures = (modelHealth.get(key)?.failures ?? 0) + 1;
  modelHealth.set(key, { failures, cooldownUntil: Date.now() + cooldownFor(failures) });
}
export function isInCooldown(platform: string, modelId: string): boolean {
  const key = healthKey(platform, modelId);
  const h = modelHealth.get(key);
  return (!!h && h.cooldownUntil > Date.now()) || (quotaUntil.get(key) ?? 0) > Date.now();
}

/** Windows a provider itself announced — remaining quota at zero, or a 429's retry-after. Kept
 *  apart from modelHealth on purpose: the response that reports "0 left" SUCCEEDS, and its
 *  recordOutcome(true) must not lift the window it just announced. */
const quotaUntil = new Map<string, number>();
/** Models the picker last skipped for their declared rpm, and when their next slot frees up. */
const rateLimitedUntil = new Map<string, number>();

/** Time until the first cooled-down model is due back; undefined when none is cooling down. */
export function soonestRecoveryMs(now = Date.now()): number | undefined {
  const due = [...[...modelHealth.values()].map((h) => h.cooldownUntil), ...quotaUntil.values(), ...rateLimitedUntil.values(), ...laneExhaustedUntil.values()].filter((t) => t > now);
  return due.length ? Math.min(...due) - now : undefined;
}
const QUOTA_MIN_MS = 5_000;
const QUOTA_MAX_MS = 24 * 3_600_000;
const QUOTA_DEFAULT_MS = 60_000;
/** kenari's plan quota names no reset; past it the next call bills the balance or swaps the model. */
const PLAN_EXHAUSTED_MS = 3_600_000;

/** "2m59.56s" / "6s" / "1h2m" (OpenAI, Groq), seconds, epoch seconds or epoch ms → ms from now. */
function resetToMs(raw: string | null, now: number): number | undefined {
  if (!raw) return undefined;
  const v = raw.trim();
  const units = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(v);
  if (units && units.slice(1).some((x) => x !== undefined)) {
    const [, h, m, sec, ms] = units.map((x) => Number(x ?? 0));
    return h * 3_600_000 + m * 60_000 + sec * 1000 + ms;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return undefined;
  if (n > 1e12) return n - now;
  if (n > 1e9) return n * 1000 - now;
  return n * 1000;
}

/** How long to skip a model whose response says its quota is spent; undefined when it is not. */
export function quotaCooldownMs(headers: { get(name: string): string | null }, platform: string, now = Date.now()): number | undefined {
  const pairs: Array<[string, string | undefined]> = [
    ['x-ratelimit-remaining-requests', 'x-ratelimit-reset-requests'],
    ['x-ratelimit-remaining-tokens', 'x-ratelimit-reset-tokens'],
    ['ratelimit-remaining', 'ratelimit-reset'],
    ['x-ratelimit-remaining', 'x-ratelimit-reset'],
    ['x-kenari-plan-remaining', undefined],
  ];
  let wait: number | undefined;
  for (const [remainingKey, resetKey] of pairs) {
    const remaining = headers.get(remainingKey);
    if (remaining === null || remaining.trim() === '' || Number(remaining) > 0) continue;
    if (!Number.isFinite(Number(remaining))) continue;
    const ms = resetKey ? resetToMs(headers.get(resetKey), now) : platform === 'kenari' ? PLAN_EXHAUSTED_MS : undefined;
    const bounded = Math.min(Math.max(ms ?? QUOTA_DEFAULT_MS, QUOTA_MIN_MS), QUOTA_MAX_MS);
    wait = Math.max(wait ?? 0, bounded);
  }
  return wait;
}

export function noteQuotaHeaders(platform: string, modelId: string, headers: { get(name: string): string | null }): void {
  const ms = quotaCooldownMs(headers, platform);
  if (ms === undefined) return;
  const key = healthKey(platform, modelId);
  quotaUntil.set(key, Math.max(quotaUntil.get(key) ?? 0, Date.now() + ms));
  diagLog('picker.quota', `${key} reports its quota spent — skipped for ${Math.round(ms / 1000)}s`);
}

export function noteRetryAfter(platform: string, modelId: string, retryAfterMs: number): void {
  const ms = Math.min(Math.max(retryAfterMs, QUOTA_MIN_MS), QUOTA_MAX_MS);
  const key = healthKey(platform, modelId);
  quotaUntil.set(key, Math.max(quotaUntil.get(key) ?? 0, Date.now() + ms));
}

/** The anonymous free tier's own refusal. OpenCode v2 answers a client it does not recognise with
 *  `429 "Free usage limit reached"` (the older spelling was `403 FreeTierError: OpenCode's free
 *  tier can only be used from within OpenCode`). It is the GATE's verdict on the request, not this
 *  account's quota, so retrying cannot spend it down and rotating models cannot dodge it — every
 *  model on that keyless lane answers the same. */
export function isFreeTierRefusal(message: string | undefined): boolean {
  return !!message
    && /free usage limit reached|freeusagelimiterror|free models work in opencode|free tier can only be used/i.test(message);
}

/** How long a shut keyless lane stays out of the chain: long enough that a turn which already
 *  burned a candidate on it does not do so again, short enough that a shared pool that clears is
 *  picked back up on its own. An upstream retry-after, when it sends one, still wins — it lands
 *  in `quotaUntil` through noteRetryAfter and this map only ever extends a window. */
const FREE_TIER_QUARANTINE_MS = 30 * 60_000;
/** Per PLATFORM, unlike quotaUntil: the zero-key free lane is one shared pool behind one gate. */
const laneExhaustedUntil = new Map<string, number>();

export function noteFreeTierExhausted(platform: string, now = Date.now()): void {
  const until = Math.max(laneExhaustedUntil.get(platform) ?? 0, now + FREE_TIER_QUARANTINE_MS);
  laneExhaustedUntil.set(platform, until);
  diagLog('picker.freetier', `${platform} answered "free usage limit reached" — keyless lane skipped for ${Math.round((until - now) / 1000)}s`);
}

export function isLaneExhausted(platform: string, now = Date.now()): boolean {
  return (laneExhaustedUntil.get(platform) ?? 0) > now;
}

/** For a report or a wait message: how long the lane stays shut, 0 when it is open. */
export function laneExhaustedMs(platform: string, now = Date.now()): number {
  return Math.max(0, (laneExhaustedUntil.get(platform) ?? 0) - now);
}

/** The upstream names the MODEL as gone or down, whatever status carries it (OpenCode Zen:
 *  401 "Model hy3-free is not supported", 400 "Endpoint is unavailable" — live 2026-10-06). */
export function isModelUnavailable(message: string | undefined): boolean {
  return !!message && /\bmodel \S+ is not supported\b|\bmodel is (currently )?unavailable\b|\bendpoint is unavailable\b/i.test(message);
}

/** Detects free tier limit reached on OpenCode Zen or similar gateways. */
export function isFreeLimitReached(message: string | undefined): boolean {
  return !!message && /\bfree usage limit reached\b|\bsubscribe to opencode go\b|\bfree models work in opencode\b/i.test(message);
}

/** Time-boxed quarantines on top of the cooldown, for failures that say something specific
 *  about the MODEL rather than the moment: a 400 while tools were offered means it rejects the
 *  tools payload (10 min), a 404 means it is gone from the provider (24 h), a model-unavailable
 *  answer sidelines it for 1 h. The old Router set these; the picker read them but nothing had
 *  set them since it was retired (2026-09-05). */
export function noteModelFailure(platform: string, modelId: string, status: number | undefined, toolsOffered: boolean, message?: string): void {
  if (!sources) return;
  if (status === 404) sources.secrets.markDeprecated?.(platform as never, modelId);
  // A 429 carries the same text when Zen rate-limits a model (ling-3.1-flash-free, live
  // 2026-10-06) — a moment, not a dead model, so 429 stays OUT of this dead-mark branch (the
  // free-limit branch below and the plain cooldown own it). 30d434b folded 429 in here and a
  // throttled-but-healthy model sat out an hour.
  else if ((status === 400 || status === 401) && isModelUnavailable(message)) sources.secrets.markDeprecated?.(platform as never, modelId, 3_600_000);
  else if (status === 429 && isFreeLimitReached(message)) {
    sources.secrets.markDeprecated?.(platform as never, modelId, 900_000);
    // Platform-wide 429: sideline all models on this platform for 15 minutes so Auto-routing fails over immediately
    for (const entry of sources.settings.getFallback()) {
      if (entry.platform === platform) {
        sources.secrets.markDeprecated?.(platform as never, entry.modelId, 900_000);
      }
    }
  }
  // A 413 naming tokens-per-minute is the request size against THIS minute's token budget, not
  // a tool rejection — never quarantine the model's tool calling for it (2026-12-24).
  else if ((status === 400 || status === 413) && toolsOffered && !(status === 413 && isTpmBudgetMessage(message, status))) sources.secrets.markToolIncompatible?.(platform as never, modelId);
}

/** The model behind a catalog row, independent of who serves it: `openai/gpt-oss-120b` on
 *  groq, `gpt-oss-120b` on cerebras and `openai/gpt-oss-120b:free` on openrouter are one
 *  model. Ranking is by MODEL; speed stays per row, because the same weights on a slow gateway
 *  genuinely are slower. */
export function canonicalModelId(modelId: string): string {
  let s = modelId.toLowerCase().replace(/:(free|latest|floor|exp)$|-free$/, '');
  // Vendor namespace, all of it — "@cf/meta/llama-4-scout" carries two segments. A trailing
  // auto/free/default/router names a routing POLICY rather than a model, and which policy it
  // is comes entirely from the namespace in front of it, so those keep theirs: "kilo-auto/free"
  // and "openrouter/free" are different routers over different pools.
  const tail = s.slice(s.lastIndexOf('/') + 1);
  if (!/^(auto|free|default|router)$/.test(tail)) s = tail;
  // Separators are spelling, not identity. opencode ships "mimo-v2.5-free" where kenari ships
  // "mimo-v2-5:free" for the same weights; unfolded, the two sat in different rank groups and
  // stopped rotating as peers, each drawing a full share of the traffic. Kept in step with
  // modelTierKey() in scripts/modelTiers.mjs, which folds the tier table the same way — tier and
  // rank have to agree on what "the same model" means, or the twin lands in one band by tag and
  // in another by rank. A routing-gates case asserts the two agree on every catalog id.
  s = s.replace(/@.*$/, '').replace(/[._:]/g, '-').replace(/-+/g, '-');
  let prev: string;
  do { prev = s; s = s.replace(/-(think-search|thinking|search|instruct|it)$/, ''); } while (s !== prev);
  return s.replace(/-+(?=\d)/g, '');
}

/** Intelligence rank per MODEL, not per row. The catalog derives a rank per provider row, so
 *  the same model carried different ranks on different gateways (nemotron-3-super: 2 on kilo,
 *  6 on openrouter) and the tail interleaved them as if they were different models. The best
 *  rank any provider reports for the model is the model's rank. */
function rankByModel(keys: Iterable<string>): Map<string, number> {
  const best = new Map<string, number>();
  if (!sources) return best;
  for (const key of keys) {
    const platform = key.split('::')[0];
    const modelId = key.split('::').slice(1).join('::');
    const r = sources.catalog.find(platform, modelId)?.intelligenceRank;
    if (typeof r !== 'number') continue;
    const id = canonicalModelId(modelId);
    best.set(id, Math.min(best.get(id) ?? Number.POSITIVE_INFINITY, r));
  }
  return best;
}

/** Monotonic per-task-kind counter driving the equal-rank rotation — module-level so it
 *  advances across turns within a session (and across sessions sharing this module).
 *  Post-increment: the FIRST call returns 0 (no rotation — picker order stands until a
 *  same-rank peer has proven itself), then 1, 2, … walk the group. */
const taskRoundCounters = new Map<string, number>();
/** Optional persistent backing (2026-09-23) — without it, a window reload zeroes this Map,
 *  which a rarely-exercised task kind (vision: often one turn per session) could never
 *  outlive long enough to rotate past round 0, so its table head never moved off index 0 in
 *  practice. See setTaskRoundStore/config/taskRoundStore.ts. */
let taskRoundStore: TaskRoundStore | undefined;
export function setTaskRoundStore(store: TaskRoundStore | undefined): void {
  taskRoundStore = store;
  if (store) for (const [kind, round] of store.snapshot()) taskRoundCounters.set(kind, round);
}
function nextTaskRound(kind: string): number {
  const cur = taskRoundCounters.get(kind) ?? 0;
  taskRoundCounters.set(kind, cur + 1);
  taskRoundStore?.setRound(kind, cur + 1);
  return cur;
}

/** Test seam ONLY — routing-gates e2e resets the rotation counters between blocks so
 *  order-sensitive assertions are deterministic. Production never calls this. */
export function __resetTaskRoundCounters(): void {
  taskRoundCounters.clear();
}

/** The v3 selection: classify → table → pinned/user order first → enabled filter.
 *  `modelId` 'auto' inside a key (e.g. `kilo::auto`) is resolved to the platform's best
 *  enabled model when sources are wired. */
export async function selectModel(
  messages: ChatMessage[],
  opts: { pinnedModel?: string; excludeModels?: string[]; taskKind?: string; sessionId?: string; requireTools?: boolean; requireVision?: boolean; requireRawPdf?: boolean } = {},
): Promise<ModelSelection> {
  if (!sources) return keylessFallback();

  const text = messages
    .filter((m) => m.role === 'user' && typeof m.content === 'string')
    .map((m) => m.content as string)
    .join('\n');
  const taskKind = (opts.taskKind as TaskKind | undefined) ?? classifyTask(text);
  // One counter drives BOTH the task-table rotation below and the tail's equal-rank rotation
  // (2026-09-04) — a single per-task-kind round, so "which candidate leads" only advances once
  // per turn. Post-increment: the FIRST call this session returns 0 (no rotation — today's
  // ordering is unchanged), then 1, 2, … walk the group. __resetTaskRoundCounters() resets it
  // for tests.
  const round = nextTaskRound(taskKind);
  // enabledByPriority(), NOT getFallback(): the provider-level switch lives in a separate
  // disabled-providers list and never clears per-model `enabled` flags, so getFallback() still
  // offered every model of a switched-off provider.
  const enabled = new Set(
    sources.settings.enabledByPriority().map((e) => `${e.platform}::${e.modelId}`),
  );
  const disabledProviders = new Set<string>(sources.settings.getDisabledProviders());
  const exclude = new Set(opts.excludeModels ?? []);

  // "Enabled AND usable": a keyed platform with no stored key is as unavailable as a
  // disabled model — checking this HERE (not after candidate resolution) is what lets the
  // fallback loops below reach keyless platforms instead of shipping a chain whose every
  // entry dies at resolveCandidates. Memoized: SecretStore lookups are async.
  const usableCache = new Map<string, boolean>();
  const platformUsable = async (platform: string): Promise<boolean> => {
    if (usableCache.has(platform)) return usableCache.get(platform)!;
    const keys = await getApiKeysFor(platform);
    const ok = keys.length > 0;
    usableCache.set(platform, ok);
    return ok;
  };

  // "Why this model?" data — every candidate considered, with WHY it made the chain or was
  // skipped. Capability derives from intelligence rank; Runtime is a neutral 1.0 with
  // confidence 0 (no learned health multiplier exists).
  const skipReasons = new Map<string, string>();
  const pickLabels = new Map<string, string>();
  const skip = (key: string, reason: string) => { if (!skipReasons.has(key)) skipReasons.set(key, reason); };
  // Seeded FIRST so a switched-off provider's model can never be blamed on a missing key
  // (skip() keeps the first reason). They are then dropped from the report below: the user
  // switched them off, so they are not candidates, and listing ten of them ate the skip cap
  // that cooldown / no-key entries actually need (2026-09-05).
  for (const e of sources.settings.getFallback()) {
    if (e.enabled && disabledProviders.has(e.platform)) {
      skip(`${e.platform}::${e.modelId}`, PROVIDER_OFF);
    }
  }
  // `platform::auto` is a WILDCARD — "whichever enabled model of this platform is usable" —
  // but only where the platform has no model actually CALLED auto. dreamprompting publishes
  // one (its own router alias, supportsTools=false in the catalog), and treating that row as a
  // wildcard returned it before the gates below ran, so a tool turn could be handed the one
  // row the catalog says cannot call tools (2026-09-16).
  const isWildcard = (key: string): boolean =>
    key.endsWith('::auto') && !sources?.catalog.find(key.slice(0, -6), 'auto');

  const pickOne = async (key: string, label: string): Promise<string | undefined> => {
    if (exclude.has(key)) { skip(key, 'excluded for this retry'); return undefined; }
    const platform = key.split('::')[0];
    const modelId = key.split('::').slice(1).join('::');
    // Provider switched off in Manage Models & Keys — checked before the key lookup so the
    // rationale says "provider off" rather than blaming a key that is actually stored. The
    // pinned model is exempt for the same reason it is exempt from the enabled filter below:
    // explicit user choice for this one turn.
    if (disabledProviders.has(platform) && key !== opts.pinnedModel) { skip(key, PROVIDER_OFF); return undefined; }
    if (!(await platformUsable(platform))) { skip(key, 'no API key stored for this platform'); return undefined; }
    // Per-model cooldown: skip a model still inside its failure cooldown (429/5xx/timeout) so
    // the chain prefers healthy models. The pinned model is exempt — explicit user choice,
    // only the Stop button cancels it.
    if (modelId && isInCooldown(platform, modelId) && key !== opts.pinnedModel) { skip(key, 'in failure cooldown (recent errors)'); return undefined; }
    // A shut keyless lane has nothing to retry: the gate refuses the client, so its every model
    // answers the same "free usage limit reached". Platform-wide, because the pool is. The pinned
    // model keeps its exemption (explicit user choice, only Stop cancels it) — and pays for it with
    // the one refusal that then explains itself.
    if (isLaneExhausted(platform) && key !== opts.pinnedModel) { skip(key, 'the free tier refuses outside clients — Go or paid models only, not a key'); return undefined; }
    if (enabled.size > 0 && !enabled.has(key) && opts.pinnedModel !== key) { skip(key, 'not enabled in Manage Models & Keys'); return undefined; }
    // An agent turn offers tools, so a model the catalog marks supportsTools=false would
    // deflect ("I don't have access to…") and every tool would silently "not work".
    // Declared rpm/rpd quota from the catalog: free tiers publish hard limits, and learning one
    // by being 429'd costs a real request plus a cooldown.
    if (sources) {
      const modelId = key.split('::').slice(1).join('::');
      const meta = sources.catalog.find(platform, modelId);
      if (meta && !rateTracker.canSend(platform, modelId, meta.rpmLimit, meta.rpdLimit)) {
        skip(key, 'at its declared rate limit (rpm/rpd) right now');
        const slot = rateTracker.nextMinuteSlotMs(platform, modelId);
        if (slot !== undefined) rateLimitedUntil.set(key, Date.now() + slot);
        return undefined;
      }
    }
    if (sources) {
      const modelId = key.split('::').slice(1).join('::');
      if (sources.secrets.isDeprecated?.(platform as never, modelId) && opts.pinnedModel !== key) {
        skip(key, 'the provider returned 404 for this model — deprecated or removed'); return undefined;
      }
      if (opts.requireTools) {
        const meta = sources.catalog.find(platform, modelId);
        if (meta?.supportsTools === false) { skip(key, 'catalog says this model cannot call tools'); return undefined; }
        if (sources.secrets.isToolIncompatible?.(platform as never, modelId)) { skip(key, 'tool-incompatible platform'); return undefined; }
      }
      // Attachment capability, gated exactly like supportsTools above — no pin exemption,
      // because reading an image is a hard capability, not a transient condition a retry
      // clears. Unknown rows (custom endpoints) stay allowed, same permissive stance as tools.
      if (opts.requireVision) {
        const meta = sources.catalog.find(platform, modelId);
        if (meta?.supportsVision === false) { skip(key, 'catalog says this model cannot read image or PDF attachments'); return undefined; }
        if (platformFlattensContent(platform as never)) { skip(key, 'this provider flattens attachments to plain text — an image can never reach the model'); return undefined; }
        if (opts.requireRawPdf && !platformCarriesRawPdf(platform as never)) { skip(key, 'this provider drops raw PDF bytes (only Gemini forwards them)'); return undefined; }
      }
    }
    pickLabels.set(key, label);
    return key;
  };

  // The wildcard resolves by running candidates through the SAME gates, so what it hands back
  // is a model that passed cooldown, rate limit, deprecation and the tools check — not merely
  // the first enabled row of the platform.
  const pick = async (key: string, label: string): Promise<string | undefined> => {
    if (!isWildcard(key)) return pickOne(key, label);
    if (exclude.has(key)) { skip(key, 'excluded for this retry'); return undefined; }
    const platform = key.slice(0, -6);
    if (disabledProviders.has(platform) && key !== opts.pinnedModel) { skip(key, PROVIDER_OFF); return undefined; }
    if (!(await platformUsable(platform))) { skip(key, 'no API key stored for this platform'); return undefined; }
    for (const candidate of enabled) {
      if (!candidate.startsWith(`${platform}::`) || isWildcard(candidate)) continue;
      const hit = await pickOne(candidate, label);
      if (hit) return hit;
    }
    skip(key, 'platform enabled but no model of it is usable right now');
    return undefined;
  };

  const chain: string[] = [];
  // 'auto' is the webview selector's default and arrives as pinnedModel on every Auto send —
  // it means "no pin", never a model named auto (2026-09-01: every Auto turn died as an
  // unroutable pin).
  if (opts.pinnedModel && opts.pinnedModel !== 'auto') {
    const pinned = await pick(opts.pinnedModel, 'pinned by you');
    if (pinned) {
      // PIN = EXACT (2026-08-31, user direction): a set model runs ALONE. Padding the pin with
      // the tail let a failing pin be answered by another provider's model while the footer
      // still credited the pin.
      return {
        model: pinned,
        fallbackChain: [],
        taskKind,
        rationale: {
          taskKind,
          picked: pinned,
          entries: [{
            model: pinned, selected: true,
            score: 1, capability: 1, runtime: 1, preference: 1, confidence: 0,
            reason: 'pinned by you — serves this turn (no failover: a set model runs alone)',
            keyless: keylessOf(pinned),
          }],
        },
      };
    }
    // The pin could not be honored at all (no key / excluded as unavailable). Rerouting would
    // repeat the exact "asked for A, got B" confusion, so hand back an empty selection with
    // the skip reason — resolveCandidates turns it into a visible turn error. The one
    // exception is a deliberate excludeModels retry, where moving past the pin IS the point.
    if (!exclude.has(opts.pinnedModel)) {
      const reason = skipReasons.get(opts.pinnedModel) ?? 'unavailable';
      return {
        model: '',
        fallbackChain: [],
        taskKind,
        rationale: {
          taskKind,
          entries: [{
            model: opts.pinnedModel, selected: false,
            score: 0, capability: 0, runtime: 1, preference: 1, confidence: 0,
            reason, skip: reason,
            keyless: keylessOf(opts.pinnedModel),
          }],
        },
      };
    }
  }
  // Declared-quota headroom (RateTracker) for a chained key — [0..1], 1 = untouched. Used below
  // to nudge rotation toward whichever candidate has more room left, same idea LiteLLM's
  // usage-based-routing and Vercel AI Gateway's load balancing use, just off the catalog's
  // declared rpm/rpd rather than a learned/live signal.
  const headroomOf = (key: string): number => {
    if (!sources) return 1;
    const platform = key.split('::')[0];
    const modelId = key.split('::').slice(1).join('::');
    const meta = sources.catalog.find(platform, modelId);
    return rateTracker.headroom(platform, modelId, meta?.rpmLimit ?? null, meta?.rpdLimit ?? null);
  };

  // Best rank per CANONICAL model (across gateways) — computed once here because BOTH the
  // table-head gate and the tail's tier fallback need it: a tier must belong to the model,
  // never to the gateway row it happens to sit on.
  const modelRank = rankByModel(enabled);

  const tableCandidates: Array<{ key: string; headroom: number }> = [];
  for (const key of TASK_ROUTING[taskKind] ?? TASK_ROUTING.chat) {
    const [tPlatform, ...tRest] = key.split('::');
    const tModelId = tRest.join('::');
    // Dead-ID guard: a renamed/retired gateway model must say so in the rationale instead of
    // silently contributing nothing while the turn falls into the settings-order tail.
    if (tPlatform && tModelId && !sources.catalog.find(tPlatform, tModelId) && !skipReasons.has(key)) {
      skip(key, 'routing table entry not in catalog (renamed or retired?)');
    }
    const picked = await pick(key, `task table (${taskKind})`);
    if (!picked) continue;
    // Tier gate on the HEAD (2026-09-16): small/unassessed models never lead a tool turn.
    // The engine always offers tools, so this is the guarantee that a table edit, an `::auto`
    // resolution or a renamed id can't hand the front of the chain to a nano-class model
    // (the 2026-09-15 gpt-4.1-nano repro). Since 2026-09-22 the head is also LAYER-WISE per
    // task kind: below-floor tiers (mid on agent/coding/debug/plan) lead only when fast
    // enough, and no interactive kind leads with a speedRank ≥ 4 row. Skipped rows stay in
    // the tail below as failover — the chain never empties, and (2026-09-23) the tail sort
    // now enforces the SAME gate so a skipped row can't silently re-lead from there either.
    if (opts.requireTools && opts.pinnedModel !== picked) {
      const [pPlatform, ...pRest] = picked.split('::');
      const pModelId = pRest.join('::');
      const meta = sources.catalog.find(pPlatform, pModelId);
      const tier = tierOf(meta, modelRank.get(canonicalModelId(pModelId)));
      const speed = meta?.speedRank ?? 5;
      const reason = headGateSkipReason(taskKind, tier, speed);
      if (reason) {
        skip(picked, reason);
        continue;
      }
    }
    tableCandidates.push({ key: picked, headroom: headroomOf(picked) });
  }
  // Rotate the table itself, not just the tail below: the SAME curated candidate used to lead
  // every turn as long as it was merely reachable (2026-09-15 — the free/keyless leader almost
  // never hard-fails canSend's cliff, so its declared quota never got a chance to spread and
  // its task-table siblings never ran). `round` (offset 0 on the first call) rotates the start
  // position; a headroom floor then lets a sibling with meaningfully more quota jump the queue
  // even mid-rotation, so quota drains toward whoever has room rather than by blind turn order.
  const HEADROOM_YIELD_BELOW = 0.25;
  const HEADROOM_MEANINGFULLY_MORE = 0.25;
  if (tableCandidates.length > 1) {
    const offset = round % tableCandidates.length;
    let ordered = [...tableCandidates.slice(offset), ...tableCandidates.slice(0, offset)];
    const leader = ordered[0];
    const fresher = ordered.slice(1).find((c) => c.headroom > leader.headroom + HEADROOM_MEANINGFULLY_MORE);
    if (leader.headroom < HEADROOM_YIELD_BELOW && fresher) {
      ordered = [fresher, ...ordered.filter((c) => c !== fresher)];
    }
    for (const c of ordered) if (!chain.includes(c.key)) chain.push(c.key);
  } else {
    for (const c of tableCandidates) if (!chain.includes(c.key)) chain.push(c.key);
  }
  // Stable: rotation and the headroom yield still order each window class.
  chain.sort((a, b) => {
    const meta = (key: string) => sources?.catalog.find(key.split('::')[0], key.split('::').slice(1).join('::'));
    return smallWindow(meta(a)) - smallWindow(meta(b));
  });
  // ALWAYS pad the chain with the rest of the usable enabled models, best intelligence rank
  // first (settings order let whichever model sat first serve every task — 2026-08-28,
  // nemotron-3-ultra-free). Pinned models are exempt.
  const ranked: Array<{ key: string; tier: ReturnType<typeof tierOf>; rank: number; speed: number; vote: number; headroom: number; ttft: number; small: number; blockedReason: string | undefined }> = [];
  // A wildcard resolves to a model that may also be enabled in its own right, so dedupe on what
  // was PICKED — chain alone is not enough, it is filled only after this loop.
  const takenTail = new Set<string>();
  for (const key of enabled) {
    // Already chained (pin/table pick)? Skip BEFORE re-picking: pick() would overwrite the
    // entry's original label ('pinned by you' / 'task table (chat)') with 'enabled model' and
    // the "Why this model?" popover would lie about WHY it served (live repro 2026-08-28:
    // table-picked opencode/hy3-free reported "enabled model — serves this turn").
    if (chain.includes(key)) continue;
    const picked = await pick(key, 'enabled model');
    if (!picked || chain.includes(picked) || takenTail.has(picked)) continue;
    takenTail.add(picked);
    // Read the metadata off what was PICKED, not off the key that asked for it: a
    // `platform::auto` entry resolves to a real model, and describing that model by the
    // wildcard's own id gave it no catalog row at all — tier 'unknown', an infinite rank and
    // speed 5, so a resolved frontier model sorted below every judged row (2026-09-16).
    const platform = picked.split('::')[0];
    const modelId = picked.split('::').slice(1).join('::');
    const meta = sources.catalog.find(platform, modelId);
    const tailTier = tierOf(meta, modelRank.get(canonicalModelId(modelId)));
    const tailSpeed = meta?.speedRank ?? 5;
    ranked.push({
      key: picked,
      // Hand-maintained quality band (worker tag); rank only as the legacy fallback, taken
      // from the MODEL's best rank so a twin's tier doesn't drift with its gateway row.
      tier: tailTier,
      rank: modelRank.get(canonicalModelId(modelId)) ?? meta?.intelligenceRank ?? Number.POSITIVE_INFINITY,
      speed: tailSpeed,
      // Net 👍−👎 for this task kind — the tiebreak that lets feedback pick the preferred
      // model among equal peers. Zero without a stats store or any votes.
      vote: voteScore(taskKind, picked),
      headroom: rateTracker.headroom(platform, modelId, meta?.rpmLimit ?? null, meta?.rpdLimit ?? null),
      // Measured-TTFT bucket (seconds) when ≥3 fresh samples exist, else the declared
      // speed-class estimate on the same scale — see latencyTracker.ts.
      ttft: latencyTracker.bucketSeconds(platform, modelId, tailSpeed),
      small: smallWindow(meta),
      // Same gate the table loop applies (2026-09-23) — a candidate the table skipped must
      // not silently re-lead from here just because it fell through to the unconditional
      // pad. undefined when the gate doesn't apply (no tools offered) or it passes.
      blockedReason: opts.requireTools ? headGateSkipReason(taskKind, tailTier, tailSpeed) : undefined,
    });
  }
  // Tail order: speed class, then MODEL rank, then user feedback, then measured TTFT, then
  // this row's declared speed (the
  // fastest gateway for a model leads its slower twins) — all from the catalog. Feedback sits
  // between rank and speed on purpose: a liked model leads its rank even if a peer is faster,
  // and a disliked one sinks to the rank's end, but a vote can NEVER skip a higher rank. A
  // speedRank-5 row (397B-class, a minute of prefill on a free gateway) stays in the pool as
  // a last resort but is never rotated into the head (2026-09-04: a chat turn took ~5 minutes
  // that way).
  const slowCapable = (e: { speed: number }): number => (e.speed >= 4 ? 1 : 0);
  // Blocked-by-the-head-gate sits ahead of everything else (2026-09-23): a candidate the
  // table loop demoted must never outrank an eligible one just because it fell through to
  // this unconditional pad — it can still lead when literally nothing else qualifies
  // (chain never empties), just never ahead of something that clears the gate. Peers
  // sharing tier+speed always share blockedReason too (it's derived from exactly those),
  // so this can't split an equal-rank rotation group.
  const blocked = (e: { blockedReason: string | undefined }): number => (e.blockedReason ? 1 : 0);
  // Tier sits directly after the slow-capable cap: the best HAND-MAINTAINED quality band
  // leads, and a small/unassessed model can only follow every judged one — rank (regex
  // derived, kept for ordering within a tier) no longer decides alone.
  // Window class sits after both gates and before tier: a large window leads any tier, but never
  // lifts a gated or slow row.
  ranked.sort((a, b) => blocked(a) - blocked(b) || slowCapable(a) - slowCapable(b) || a.small - b.small || TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || a.rank - b.rank || b.vote - a.vote || b.headroom - a.headroom || a.ttft - b.ttft || a.speed - b.speed);
  // Quota-spreading among peers: rotate the head of each equal-tier, equal-rank, equal-speed,
  // equal-vote group so the NEXT turn leads with a different peer ("600 models, but it keeps
  // using the same 1-2"). Deterministic per taskKind via the SAME round counter the
  // task-table rotation above uses — no RNG. Vote equals are required for a peer group,
  // otherwise rotating would scramble the feedback order.
  {
    const counter = round;
    let i = 0;
    while (i < ranked.length) {
      const groupTier = ranked[i].tier;
      const groupRank = ranked[i].rank;
      const groupSpeed = ranked[i].speed;
      const groupVote = ranked[i].vote;
      const groupTtft = ranked[i].ttft;
      const groupSmall = ranked[i].small;
      let j = i;
      // Peers = same tier, model rank, speed class, vote score, TTFT bucket AND window class,
      // so rotation never lifts a slower gateway above a faster one of the same quality (by
      // declared speed OR measured TTFT), nor a disliked model back above a liked one, nor a
      // lower tier above a higher one.
      while (j < ranked.length && ranked[j].tier === groupTier && ranked[j].rank === groupRank && ranked[j].speed === groupSpeed && ranked[j].vote === groupVote && ranked[j].ttft === groupTtft && ranked[j].small === groupSmall) j++;
      if (j - i > 1 && Number.isFinite(groupRank)) {
        const offset = counter % (j - i);          // 0..(groupSize-1)
        const rotated = [...ranked.slice(i, j).slice(offset), ...ranked.slice(i, j).slice(0, offset)];
        ranked.splice(i, j - i, ...rotated);
      }
      i = j;
    }
  }
  for (const r of ranked) {
    // A blocked-but-serving candidate keeps its real reason instead of the generic label,
    // so the popover explains WHY it isn't leading rather than looking like an ordinary
    // rank-based failover entry (2026-09-23).
    const label = r.blockedReason
      ? `enabled tail · ${r.blockedReason}`
      : `enabled tail · ${r.tier} tier${Number.isFinite(r.rank) ? ` · rank ${r.rank}` : ''}`;
    pickLabels.set(r.key, label);
    chain.push(r.key);
  }
  if (chain.length === 0) {
    // The keyless fallback is an UNFILTERED `platform::auto` chain, so handing a vision turn to
    // it would undo the gate above and drop the attachment silently. Stop with the message
    // NoVisionModelError has carried since it was written (nothing ever threw it until now).
    if (opts.requireVision) throw new NoVisionModelError(opts.requireRawPdf ? 'no_raw_pdf_provider' : 'no_vision_model');
    return keylessFallback();
  }

  // "Why this model?" report: the chain in order (chain[0] = selected), then a BOUNDED sample
  // of skipped candidates — an unbounded list hit 361 entries and was re-posted every step.
  const rankOf = (key: string): number | undefined => {
    const platform = key.split('::')[0];
    const modelId = key.split('::').slice(1).join('::');
    const meta = sources?.catalog.find(platform, modelId);
    return meta && typeof meta.intelligenceRank === 'number' ? meta.intelligenceRank : undefined;
  };
  const MAX_SKIP_SHOWN = 15;
  const skipList = [...skipReasons.entries()]
    .filter(([key, reason]) => !chain.includes(key) && reason !== PROVIDER_OFF)
    .slice(0, MAX_SKIP_SHOWN);
  const rationale: SelectionRationale = {
    taskKind,
    picked: chain[0],
    entries: [
      ...chain.map((key, i) => {
        const rank = rankOf(key);
        const capability = rank !== undefined ? +((6 - rank) / 5).toFixed(2) : 0.5;
        const label = pickLabels.get(key) ?? 'enabled model';
        const vote = voteScore(taskKind, key);
        // The winner explains WHY it won: label, plus a "your feedback" tag when the user's
        // 👍/👎 actually moved it (rationaleForServed strips everything through the
        // "— serves this turn" tail, so the tag rides in the label half).
        const [rp, ...rr] = key.split('::');
        const measuredTtft = latencyTracker.ttftMs(rp, rr.join('::'));
        const why = i === 0
          ? `${label}${vote !== 0 ? ` · your ${vote > 0 ? '👍' : '👎'} (score ${vote > 0 ? '+' : ''}${vote})` : ''}${measuredTtft !== undefined ? ` · TTFT ~${(measuredTtft / 1000).toFixed(1)}s` : ''} — serves this turn`
          : `${label} — failover #${i}`;
        return {
          model: key,
          selected: i === 0,
          score: capability, capability, runtime: 1, preference: 1, confidence: 0,
          reason: why,
          keyless: keylessOf(key),
        };
      }),
      ...skipList.map(([key, reason]) => ({
        model: key, selected: false, score: 0, capability: 0, runtime: 1, preference: 1, confidence: 0,
        reason, skip: reason,
        keyless: keylessOf(key),
      })),
    ],
  };
  // Report the bound (diag-visible, never in the popover) so the cap itself is auditable.
  const hiddenSkips = skipReasons.size - skipList.length;
  if (hiddenSkips > 0) diagLog('picker.rationale', `${chain.length} chained · ${skipList.length} of ${skipReasons.size} skips shown (${hiddenSkips} hidden)`);

  return { model: chain[0], fallbackChain: chain.slice(1), taskKind, rationale };
}
