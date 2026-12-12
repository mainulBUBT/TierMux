/* Measured TTFT (latencyTracker) is a TIEBREAK among otherwise-equal tail peers only:
 * (1) no samples → settings order unchanged (control); (2) a fast-measured peer beats a
 * slow-measured peer listed before it, same tier/rank/speed/vote; (3) rotation never
 * re-lifts the slow peer above the fast one (unequal TTFT buckets are not rotation peers);
 * (4) tracker thresholds: <3 samples or stale samples read as unknown (declared fallback).
 * Run: npm run test:e2e:latency-tiebreak */
import { setModelSources, setLatencyStore, __resetTaskRoundCounters, __resetLatencyTracker, recordOutcome, recordLatency, selectModel } from '../src/router/picker';
import { LatencyTracker } from '../src/router/latencyTracker';
import { LatencyStore } from '../src/config/latencyStore';
import type { FallbackEntry } from '../src/shared/types';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

const entry = (platform: string, modelId: string, priority: number): FallbackEntry =>
  ({ platform, modelId, enabled: true, priority } as unknown as FallbackEntry);

/** slow-m listed FIRST; both mocks share tier/rank/speed/window so ONLY measured TTFT differs. */
function useModels() {
  const fallback = [entry('groq', 'slow-m', 1), entry('groq', 'fast-m', 2)];
  setModelSources({
    catalog: { find: (_p: string, m: string) => ({ modelId: m, intelligenceRank: 2, speedRank: 3, supportsTools: true, contextWindow: 200_000 }) },
    settings: {
      getFallback: () => fallback,
      getDisabledProviders: () => [],
      enabledByPriority: () => fallback,
    },
    secrets: {
      getKeys: async () => ['sk-test'],
      getCloudflareAccountId: async () => undefined,
      isToolIncompatible: () => false,
    },
  } as unknown as Parameters<typeof setModelSources>[0]);
  for (const id of ['slow-m', 'fast-m']) recordOutcome('groq', id, true);
  __resetTaskRoundCounters();
  __resetLatencyTracker();
}

const order = async () => {
  const sel = await selectModel([], { taskKind: 'chat' });
  return [sel.model, ...sel.fallbackChain].map((k) => k.split('::')[1]);
};

async function main() {
  console.log('— control: no samples → settings order leads —');
  useModels();
  const control = await order();
  ok('1. unmeasured peers keep settings order', control[0] === 'slow-m', control.join(','));

  console.log('— measured TTFT breaks the tie —');
  useModels();
  for (let i = 0; i < 4; i++) recordLatency('groq', 'slow-m', 9000);
  for (let i = 0; i < 4; i++) recordLatency('groq', 'fast-m', 800);
  const measured = await order();
  ok('2. fast-measured peer beats slow-measured peer listed before it', measured[0] === 'fast-m', measured.join(','));
  // A second call rotates the round counter; unequal buckets must NOT be rotation peers.
  const measured2 = await order();
  ok('3. rotation never re-lifts the slow peer above the fast one', measured2[0] === 'fast-m', measured2.join(','));

  console.log('— tracker thresholds —');
  const tr = new LatencyTracker();
  tr.record('groq', 'fast-m', 800);
  tr.record('groq', 'fast-m', 800);
  ok('4. two samples read as unknown', tr.ttftMs('groq', 'fast-m') === undefined);
  tr.record('groq', 'fast-m', 800);
  const ewma = tr.ttftMs('groq', 'fast-m');
  ok('5. third sample unlocks the EWMA', ewma !== undefined && Math.abs(ewma - 800) < 1, String(ewma));
  ok('6. stale samples (>6h) read as unknown again', tr.ttftMs('groq', 'fast-m', Date.now() + 7 * 60 * 60 * 1000) === undefined);
  ok('7. unmeasured bucket falls back to the declared speed estimate', tr.bucketSeconds('openai', 'never-seen', 5) === 20 && tr.bucketSeconds('openai', 'never-seen', 1) === 1);
  tr.record('groq', 'fast-m', 60 * 60 * 1000);
  ok('8. absurd samples (>5min) are rejected, not recorded', Math.abs((tr.ttftMs('groq', 'fast-m') ?? -1) - 800) < 1);

  console.log('— persistence across reload —');
  const mem = new Map<string, unknown>();
  const memento = {
    get: (k: string, d: unknown) => (mem.has(k) ? mem.get(k) : d),
    update: async (k: string, v: unknown) => { mem.set(k, JSON.parse(JSON.stringify(v))); },
  };
  const store1 = new LatencyStore(memento as unknown as ConstructorParameters<typeof LatencyStore>[0]);
  const t1 = new LatencyTracker(store1);
  for (let i = 0; i < 3; i++) t1.record('groq', 'fast-m', 800);
  store1.flush();
  const t2 = new LatencyTracker(new LatencyStore(memento as unknown as ConstructorParameters<typeof LatencyStore>[0]));
  const restored = t2.ttftMs('groq', 'fast-m');
  ok('9. samples survive a reload (store round-trip)', restored !== undefined && Math.abs(restored - 800) < 1, String(restored));
  // Picker-level: a store-backed tracker re-hydrates after __reset (simulated reload).
  setLatencyStore(store1);
  __resetTaskRoundCounters();
  for (const id of ['slow-m', 'fast-m']) recordOutcome('groq', id, true);
  const afterReload = await order();
  ok('10. persisted fast peer still leads after reload', afterReload[0] === 'fast-m', afterReload.join(','));
  __resetLatencyTracker();

  console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILURE(S)`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
