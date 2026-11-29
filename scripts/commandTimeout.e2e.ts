/* `tiermux.agent.commandTimeoutMs` was declared, rendered in the settings UI and read by NOTHING —
 * the tool hardcoded the same 120 000, so the setting looked fine until someone changed it. Found
 * by `test:e2e:settings-defaults`'s "every declared setting is read" scan (2026-12-08). These are
 * the tests that prove the setting actually bites at the tool boundary, and that the ways of
 * bypassing it still work.
 * Run: npm run test:e2e:command-timeout */
import { createRunCommandTool } from '../src/agent/core/tools/v3/runCommand';
import { runWithWorkspaceRoot } from '../src/agent/core/tools/workspaceRoot';

let failures = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) failures++; };

const g = globalThis as { __tiermuxTestConfig?: Record<string, unknown> };
type Exec = { execute: (a: unknown, o?: unknown) => Promise<string | { error: string }> };
const tool = createRunCommandTool({}) as Exec;
const run = (input: Record<string, unknown>) => runWithWorkspaceRoot(process.cwd(), () => tool.execute(input, {}));
const show = (r: unknown): string => (typeof r === 'string' ? r.slice(0, 200) : JSON.stringify(r));

/** Installs the settings the vscode mock reads for the duration of one call. */
async function withConfig<T>(cfg: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const prev = g.__tiermuxTestConfig;
  g.__tiermuxTestConfig = { ...(prev ?? {}), ...cfg };
  try { return await fn(); } finally { g.__tiermuxTestConfig = prev; }
}

(async () => {
  // C1 — the setting IS the default ceiling.
  const started = Date.now();
  const killed = await withConfig({ commandTimeoutMs: 400 }, () => run({ command: 'sleep 30' }));
  const tookMs = Date.now() - started;
  ok('C1: commandTimeoutMs kills a long command and names the value it used',
    typeof killed === 'string' && killed.includes('timed out after 400ms'), show(killed));
  ok('C1: …immediately, not after the built-in 120 s', tookMs < 10_000, `${tookMs}ms`);

  // C2 — an explicit per-call timeout still wins over the setting.
  const explicit = await withConfig({ commandTimeoutMs: 60_000 }, () => run({ command: 'sleep 30', timeoutMs: 300 }));
  ok('C2: the tool\'s own timeoutMs beats the setting',
    typeof explicit === 'string' && explicit.includes('timed out after 300ms'), show(explicit));

  // C3 — an unusable value falls back to the default instead of killing every command at once.
  const fine = await withConfig({ commandTimeoutMs: 0 }, () => run({ command: 'sleep 1; echo finished' }));
  ok('C3: commandTimeoutMs 0 falls back to the 120 s default (a 1 s command finishes)',
    typeof fine === 'string' && fine.includes('finished') && fine.includes('Exit code: 0'), show(fine));

  // C4 — no setting at all keeps the historical behaviour.
  const plain = await run({ command: 'echo hello' });
  ok('C4: with no setting the tool runs normally', typeof plain === 'string' && plain.includes('hello'), show(plain));

  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
})();
