/* The shipped defaults ARE behaviour: a wrong one silently changes how every turn runs (latency,
 * autonomy, spend). This suite reads `package.json` + `src/settingsMeta.ts` and pins the settings
 * that decide exactly that, so a future edit cannot quietly revert them, and it checks that no
 * declared row is dead (declared, rendered, read by nothing).
 * Run: npm run test:e2e:settings-defaults */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SETTINGS_META } from '../src/settingsMeta';
import { AUTO_CONTINUE_UNLIMITED, DEFAULT_AUTO_CONTINUE_ROUNDS, MAX_STALLED_ROUNDS } from '../src/session/autoContinue';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

interface Prop { type?: string; default?: unknown; minimum?: number; maximum?: number }
const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, Prop> } };
};
const props = pkg.contributes.configuration.properties;
const meta = new Map(SETTINGS_META.map((m) => [m.key, m]));

// ── Every row is a real setting, and every setting it declares exists as declared ───────────
console.log('— package.json ↔ settingsMeta —');
ok('the settings tab has rows', SETTINGS_META.length >= 20, String(SETTINGS_META.length));
const dead = SETTINGS_META.filter((m) => !props[`tiermux.${m.key}`]).map((m) => m.key);
ok('every row names a setting package.json declares', dead.length === 0, dead.join(',') || 'all present');

const typeMismatch: string[] = [];
for (const m of SETTINGS_META) {
  const p = props[`tiermux.${m.key}`];
  if (!p) continue;
  const want = m.type === 'enum' ? 'string' : m.type;
  if (p.type !== want) typeMismatch.push(`${m.key}: meta ${m.type} vs package.json ${p.type}`);
}
ok('every row\'s type matches package.json', typeMismatch.length === 0, typeMismatch.join(' | ') || 'all match');

const rangeMismatch: string[] = [];
for (const m of SETTINGS_META) {
  const p = props[`tiermux.${m.key}`];
  if (!p || m.type !== 'number') continue;
  // The UI bound must not be wider than what VS Code itself accepts — otherwise the settings row
  // happily saves a value the host then refuses.
  if (m.min !== undefined && p.minimum !== undefined && m.min < p.minimum) rangeMismatch.push(`${m.key}: row min ${m.min} < package.json minimum ${p.minimum}`);
  if (m.max !== undefined && p.maximum !== undefined && m.max > p.maximum) rangeMismatch.push(`${m.key}: row max ${m.max} > package.json maximum ${p.maximum}`);
}
ok('no row offers a range package.json would reject', rangeMismatch.length === 0, rangeMismatch.join(' | ') || 'all inside');

// ── No dead rows: a declared setting nobody reads is a lie ──────────────────────────────────
console.log('— every declared setting is actually read —');
{
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk(join(root, 'src'));
  // settingsMeta.ts declares them all; the READ has to be somewhere else.
  const blob = files.filter((f) => !f.endsWith('settingsMeta.ts')).map((f) => readFileSync(f, 'utf8')).join('\n');
  const unread = [...meta.keys()].filter((k) => {
    const leaf = k.split('.').pop() as string;
    return !blob.includes(`'${leaf}'`) && !blob.includes(`"${leaf}"`) && !blob.includes(k);
  });
  ok('every setting in the tab is read by the host', unread.length === 0, unread.join(',') || `${meta.size} read`);
}

// ── The defaults that decide latency, autonomy and spend ────────────────────────────────────
console.log('— the pinned defaults —');
const def = (k: string): unknown => props[`tiermux.${k}`]?.default;
const min = (k: string): number | undefined => props[`tiermux.${k}`]?.minimum;

ok('hedging is ON by default (8 000 ms)', def('agent.hedgeAfterMs') === 8000, String(def('agent.hedgeAfterMs')));
ok('…and 0 is still a legal value (the off switch)', min('agent.hedgeAfterMs') === 0, String(min('agent.hedgeAfterMs')));
ok('auto-Continue has no round budget by default', def('agent.autoContinueRounds') === AUTO_CONTINUE_UNLIMITED,
  String(def('agent.autoContinueRounds')));
ok('…and -1 is a legal value (unlimited)', min('agent.autoContinueRounds') === AUTO_CONTINUE_UNLIMITED, String(min('agent.autoContinueRounds')));
ok('the code agrees with package.json on auto-Continue', DEFAULT_AUTO_CONTINUE_ROUNDS === AUTO_CONTINUE_UNLIMITED,
  String(DEFAULT_AUTO_CONTINUE_ROUNDS));
ok('the stall bound is small and not configurable by accident', MAX_STALLED_ROUNDS === 2, String(MAX_STALLED_ROUNDS));
ok('the step cap stays a 200-step runaway backstop', def('agent.maxStepsPerTurn') === 200, String(def('agent.maxStepsPerTurn')));
ok('the mid-reply stall gate stays 60 000', def('agent.streamIdleTimeoutMs') === 60000, String(def('agent.streamIdleTimeoutMs')));
ok('the failover chain deadline stays 60 000', def('agent.chainDeadlineMs') === 60000, String(def('agent.chainDeadlineMs')));
ok('connect / first-content gates keep their historical values',
  def('agent.connectTimeoutMs') === 60000 && def('agent.firstContentTimeoutMs') === 30000,
  `${def('agent.connectTimeoutMs')} / ${def('agent.firstContentTimeoutMs')}`);
ok('verify runs one fix round, not a ladder', def('agent.verifyFixRounds') === 1, String(def('agent.verifyFixRounds')));

console.log(bad === 0 ? '\nSettings defaults hold.' : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
