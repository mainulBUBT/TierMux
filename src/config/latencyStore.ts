import * as vscode from 'vscode';

/** Persistent backing for the LatencyTracker's TTFT EWMA. In-memory only, a window reload
 *  used to zero every sample and the picker fell back to declared speed classes until enough
 *  fresh turns re-accumulated — for a casual user rotating models that threshold rarely
 *  crossed, so the measured tiebreak almost never fired. Same Memento idiom as QuotaStore:
 *  versioned shape, hydrate once, debounced write-back. Local-only by construction. */

export interface LatencyEntry { ewma: number; n: number; updatedAt: number }

interface PersistedLatencyV1 {
  version: 1;
  /** Per-model (`platform::modelId`) TTFT aggregates. */
  entries: Record<string, LatencyEntry>;
}

const STORE_KEY = 'tiermux.latencyLedger';
const EMPTY: PersistedLatencyV1 = { version: 1, entries: {} };
/** Entries older than this are dropped on hydrate/write — the tracker treats them as
 *  unknown anyway, so persisting them only bloats globalState. */
const STALE_MS = 6 * 60 * 60 * 1000;
/** Debounce for write-back after record(); keeps globalState writes off the request path. */
const FLUSH_DELAY_MS = 2_000;
/** Force a write after this many records even inside the debounce window. */
const FLUSH_EVERY_N = 50;
/** Bound on persisted models; past it the stalest entries drop, so globalState stays small. */
const MAX_ENTRIES = 1_000;

export class LatencyStore {
  private data: PersistedLatencyV1;
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingSinceFlush = 0;

  constructor(private readonly mem: vscode.Memento) {
    const raw = mem.get<PersistedLatencyV1>(STORE_KEY, EMPTY);
    this.data = raw && raw.version === 1 && raw.entries && typeof raw.entries === 'object'
      ? raw
      : { ...EMPTY };
  }

  /** All stored entries with sane fields. Called once, at LatencyTracker construction. */
  snapshot(): Map<string, LatencyEntry> {
    const out = new Map<string, LatencyEntry>();
    for (const [key, e] of Object.entries(this.data.entries)) {
      if (e && Number.isFinite(e.ewma) && Number.isFinite(e.n) && Number.isFinite(e.updatedAt)) {
        out.set(key, { ewma: e.ewma, n: e.n, updatedAt: e.updatedAt });
      }
    }
    return out;
  }

  /** Replace one model's aggregate (the tracker's post-record state). Debounced write-back. */
  setEntry(key: string, entry: LatencyEntry): void {
    const now = Date.now();
    const entries = { ...this.data.entries, [key]: entry };
    // Prune stale + overflow here so the persisted shape stays bounded without a sweep timer.
    let keys = Object.keys(entries).filter((k) => now - (entries[k]?.updatedAt ?? 0) <= STALE_MS);
    if (keys.length > MAX_ENTRIES) {
      keys = keys.sort((a, b) => (entries[b].updatedAt - entries[a].updatedAt)).slice(0, MAX_ENTRIES);
    }
    const pruned: Record<string, LatencyEntry> = {};
    for (const k of keys) pruned[k] = entries[k];
    this.data = { version: 1, entries: pruned };
    this.dirty = true;
    this.pendingSinceFlush++;
    this.scheduleFlush();
    if (this.pendingSinceFlush >= FLUSH_EVERY_N) this.flush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, FLUSH_DELAY_MS);
  }

  /** Write pending data now (also usable as an explicit flush on shutdown paths). */
  flush(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty) return;
    this.dirty = false;
    this.pendingSinceFlush = 0;
    try {
      void this.mem.update(STORE_KEY, this.data).then(undefined, () => { /* best-effort */ });
    } catch {
      /* best-effort — a failed persist must never break routing */
    }
  }
}
