import type { CatalogModel } from '../shared/types';
import { allPlatformInfo } from '../providers';

/** Fallback context window when the catalog doesn't declare one. */
const FALLBACK_CONTEXT_WINDOW = 32_768;
/** Prune target = this fraction of the context window (OpenCode compacts at ~0.90). */
const PRUNE_TARGET_FRACTION = 0.85;
/** Floor/ceiling for the fraction-based target on large windows. On SMALL windows the floor
 *  must NOT apply: max(fraction, 12k) on an 8k-window model yielded a target 1.5× the window,
 *  so pruning could never fire before the provider call overflowed (2026-08-25 live repro).
 *  The ceiling was 120k, which silently clipped real working sets — a 200k-window model pruned
 *  at 120k threw away 40% of its usable context mid-task, and tier-2 pruning then dropped reads
 *  the exact-match edits still needed (live 2026-11-11 audit). 400k keeps every catalog window
 *  whole (largest realistic is ~1M; the fraction still bounds those) while capping the payload
 *  a flaky free tier is asked to prefill. */
const PRUNE_TARGET_MIN = 12_000;
const PRUNE_TARGET_MAX = 400_000;

/** Free-lane working-set cap. Keyless platforms and catalog rows tagged `free` are served by
 *  gateways with no prompt cache and slow prefill, and prepareStep re-sends the WHOLE
 *  transcript every step — so on those lanes a 300k-token budget is not "more context", it is
 *  20-60s of wall-clock per step (live repro 2026-12-03: ~180k-token transcript in auto mode,
 *  ~18s/step for 33 minutes on one catalog audit). Capping the budget makes compaction fire
 *  while the prompt is still cheap to re-send. Paid/keyed providers keep the full window
 *  budget — their prefill is cached or billed, not waited on. */
const FREE_PRUNE_TARGET_MAX = 131_072;

/** Whether this model rides a free lane: the catalog's own `free` tag, or a platform whose
 *  tier needs no key at all (kilo/pollinations/opencode/…). Either way the provider is an
 *  uncached free gateway as far as prompt cost is concerned. Exported for the router's
 *  free-lane reasoning-effort default (routerProvider.effortForCandidate). */
export function isFreeLane(model: CatalogModel): boolean {
  if (model.tags?.includes('free')) return true;
  return allPlatformInfo().some((p) => p.platform === model.platform && p.keyless);
}

/** Per-model execution budget, resolved once per step from the model that will serve it. */
export interface ExecutionProfile {
  /** Resolved context window (never null — fallback applies). */
  contextWindow: number;
  /** Token level at which prepareStep compaction starts firing (compact.ts). */
  pruneTarget: number;
}

export function resolveExecutionProfile(model: CatalogModel | undefined): ExecutionProfile {
  const contextWindow = model?.contextWindow && model.contextWindow > 0 ? model.contextWindow : FALLBACK_CONTEXT_WINDOW;
  const fraction = Math.floor(contextWindow * PRUNE_TARGET_FRACTION);
  const floored = fraction < PRUNE_TARGET_MIN ? fraction : Math.max(fraction, PRUNE_TARGET_MIN);
  const cap = model && isFreeLane(model) ? FREE_PRUNE_TARGET_MAX : PRUNE_TARGET_MAX;
  return { contextWindow, pruneTarget: Math.min(floored, cap) };
}
