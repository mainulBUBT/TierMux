// Local-only TTFT telemetry for the picker (2026-12-12). The routerProvider records
// time-to-first-chunk for every served candidate; the picker reads an EWMA of recent
// samples as a TIEBREAK among otherwise-equal tail peers (same tier/rank/vote/headroom
// bucket), ahead of the declared speed class. This is deliberately NOT learned health
// scoring: a measured value can only order peers the deterministic keys already tied,
// never demote across tier/rank (picker.ts header rule), and a model with too few (or
// stale) samples falls back to its catalog-declared speed class estimate — so today's
// ordering is unchanged until real traffic exists. Aggregates persist via LatencyStore
// (picker.setLatencyStore) so samples accumulate across reloads for the models a user
// actually runs — no population needed, the user's own repeated turns are the signal.
// Nothing leaves the machine.

import type { LatencyStore } from '../config/latencyStore';

const MIN_SAMPLES = 3;
const STALE_MS = 6 * 60 * 60 * 1000;
const ALPHA = 0.35;
/** Samples above this are stall/timeout territory, not latency signal — the stall gates
 *  and cooldown already handle them; recording them would poison the EWMA. */
const MAX_RECORDED_MS = 5 * 60 * 1000;
/** Declared speedRank (1=fastest … 5=slowest) expressed as a TTFT estimate in seconds,
 *  so measured and declared values share one comparable bucket scale. */
const DECLARED_BUCKET_S: Record<number, number> = { 1: 1, 2: 2, 3: 5, 4: 10, 5: 20 };

interface Entry { ewma: number; n: number; updatedAt: number }

export class LatencyTracker {
  private entries = new Map<string, Entry>();

  /** @param store Optional persistent ledger (LatencyStore): hydrates aggregates from the
   *  last session and writes each record back (debounced inside the store), mirroring
   *  RateTracker's QuotaStore wiring. Entries stale at hydrate are dropped — ttftMs()
   *  would read them as unknown anyway. */
  constructor(private readonly store?: LatencyStore) {
    if (store) {
      const now = Date.now();
      for (const [key, e] of store.snapshot()) {
        if (now - e.updatedAt <= STALE_MS) this.entries.set(key, e);
      }
    }
  }

  record(platform: string, modelId: string, ttftMs: number): void {
    if (!Number.isFinite(ttftMs) || ttftMs <= 0 || ttftMs > MAX_RECORDED_MS) return;
    const key = `${platform}::${modelId}`;
    const prev = this.entries.get(key);
    const ewma = prev ? prev.ewma + ALPHA * (ttftMs - prev.ewma) : ttftMs;
    const entry: Entry = { ewma, n: (prev?.n ?? 0) + 1, updatedAt: Date.now() };
    this.entries.set(key, entry);
    this.store?.setEntry(key, entry);
  }

  /** EWMA TTFT in ms once enough fresh samples exist; undefined otherwise (unknown). */
  ttftMs(platform: string, modelId: string, now = Date.now()): number | undefined {
    const e = this.entries.get(`${platform}::${modelId}`);
    if (!e || e.n < MIN_SAMPLES || now - e.updatedAt > STALE_MS) return undefined;
    return e.ewma;
  }

  /** Whole-second bucket for sorting: measured TTFT when known, else the declared
   *  speed-class estimate. Bucketed (not raw ms) so sub-second jitter between peers
   *  never reorders them — only a real speed gap does. */
  bucketSeconds(platform: string, modelId: string, declaredSpeedRank: number): number {
    const measured = this.ttftMs(platform, modelId);
    if (measured !== undefined) return Math.max(0, Math.round(measured / 1000));
    const rank = Math.min(5, Math.max(1, Math.round(declaredSpeedRank) || 3));
    return DECLARED_BUCKET_S[rank];
  }

  clear(): void { this.entries.clear(); }
}

// No module singleton: picker.ts owns the instance (like rateTracker — hydrated via
// setLatencyStore at activation, recorded through recordLatency, read in selectModel).
