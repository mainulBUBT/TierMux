/* A model that explores several BIG files round-robin and never answers must be stopped by the
 * repeat-read guard, not run to the step cap. Live repro 2026-09-21 (ask mode, ~6 min, 70+ tool
 * calls, the same 4 files re-read ~7-9× each): ageToolOutputs stubs a big result once 3 newer tool
 * messages exist, so every re-read comes AFTER a stub. A first attempt to treat "re-read after a
 * stub" as a recovery (evicting the dedupe cache) reset the repeat count each time and removed the
 * backstop entirely — 30 reads ran, no stop. The count must survive stubbing.
 *
 * Ask mode then gets one tool-less continuation after the stuck stop, and empty Ask replies get one
 * tool-less close; every mode keeps tool results verbatim until the aging budget (~60% of the window)
 * so a round-robin rarely needs re-reading at all. No mode has its own reading budget: Ask, Plan and
 * Agent all run to the same cap and pause there.
 * Run: npm run test:e2e:read-loop */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createMockModel } from './mockModel';
import { runAskStream, runAgentStream, runPlanStream } from '../src/agent/agent';
import { __setEngineModelForTests } from '../src/agent/core/engine';
import { runWithWorkspaceRoot } from '../src/agent/core/tools/workspaceRoot';
import type { AgentOpts } from '../src/agent/agent';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-loop-'));
const files = ['A.php', 'B.php', 'C.php', 'D.php'];
for (const f of files) fs.writeFileSync(path.join(root, f), Array.from({ length: 120 }, (_, i) => `// ${f} line ${i} ${'x'.repeat(40)}`).join('\n'));

const baseOpts = (mode: 'ask' | 'agent' | 'plan', over: Partial<AgentOpts> = {}): AgentOpts => ({
  messages: [{ role: 'user', content: 'why does it fail?' }], mode, effort: 'medium',
  onChunk: () => {}, onTool: () => {}, onReasoning: () => {}, onModel: () => {}, onFailover: () => {}, onStep: () => {}, onTodos: () => {},
  onAskUser: async () => ({ status: 'cancelled' as const, answers: [] }), onError: () => {},
  ...over,
} as AgentOpts);

async function run(model: ReturnType<typeof createMockModel>, mode: 'ask' | 'agent' | 'plan', over: Partial<AgentOpts> = {}) {
  __setEngineModelForTests(model);
  try { return await runWithWorkspaceRoot(root, () => (mode === 'ask' ? runAskStream : mode === 'plan' ? runPlanStream : runAgentStream)(baseOpts(mode, over))); }
  finally { __setEngineModelForTests(undefined); }
}

const stubbed = (m: ReturnType<typeof createMockModel>, call: number) => JSON.stringify(m.calls[call]?.messages ?? '').includes('output elided');

async function main() {
  // ── 1. The repeat-read guard still stops a round-robin loop, and ask mode still ANSWERS ──────
  {
    // 13 reads, then the answer: the 4th identical read (A.php again, read #13) trips REPEAT_READ_LIMIT,
    // so the model's 14th call is the wrap-up continuation — where a real model would answer.
    const steps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 13; i++) steps.push({ toolCalls: [{ toolName: 'readFile', input: { path: files[i % 4] } }] });
    steps.push({ text: 'The answer.' });
    const m = createMockModel(steps as never, 'read-loop');
    const r = await run(m, 'ask');
    // Four small files fit the aging budget, so the round-robin is served from cache and counted — no
    // stub-then-re-read cycle to reset anything. The guard fires at the 4th identical read.
    ok('the loop was stopped by the guard, then exactly one wrap-up call', m.calls.length === 14, `${m.calls.length} model calls`);
    ok('the stop is still a resumable pause (Continue stays available), not a failure', r.paused === true && !r.failed, JSON.stringify({ paused: r.paused, failed: r.failed }));
    ok('and it names the repeat-read guard', (r as { stopReason?: string }).stopReason === 'stuck', String((r as { stopReason?: string }).stopReason));
    const last = m.calls.at(-1);
    ok('ask mode then got ONE tool-less continuation asking for the answer',
      (last?.toolChoice as { type?: string } | undefined)?.type === 'none' && JSON.stringify(last?.messages).includes('Stop using tools and answer'), JSON.stringify(last?.toolChoice));
    ok('so the paused turn carries an answer instead of nothing', r.text.length > 0, JSON.stringify(r.text));
  }

  // ── 2. Agent mode: the same loop gets ONE tool-less wrap-up that reports found / changed / left ──
  {
    const steps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 13; i++) steps.push({ toolCalls: [{ toolName: 'readFile', input: { path: files[i % 4] } }] });
    steps.push({ text: 'Found it; the change goes in A.php:10.' });
    const m = createMockModel(steps as never, 'read-loop-agent');
    const r = await run(m, 'agent');
    ok('agent mode stops on the guard, then exactly one wrap-up call', m.calls.length === 14, `${m.calls.length} model calls`);
    ok('still a resumable stuck pause', r.paused === true && (r as { stopReason?: string }).stopReason === 'stuck');
    const last = m.calls.at(-1);
    ok('the wrap-up is tool-less and asks for what is changed and left',
      (last?.toolChoice as { type?: string } | undefined)?.type === 'none' && JSON.stringify(last?.messages).includes('what is still left to do'), JSON.stringify(last?.toolChoice));
    ok('so the paused agent turn carries a report instead of nothing', r.text.includes('A.php:10'), JSON.stringify(r.text));
  }

  // ── 2b. Plan mode: the same loop gets ONE continuation forced onto a closer (exitPlanMode/askUser) ──
  {
    const steps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 13; i++) steps.push({ toolCalls: [{ toolName: 'readFile', input: { path: files[i % 4] } }] });
    steps.push({ toolCalls: [{ toolName: 'exitPlanMode', input: { outcome: 'plan', title: 'Fix', interpretation: 'r', steps: [{ what: 'change it', files: ['A.php'], evidence: 'A.php:1' }] } }] });
    const m = createMockModel(steps as never, 'read-loop-plan');
    const r = await run(m, 'plan');
    ok('plan mode stops on the guard, then exactly one wrap-up call', m.calls.length === 14, `${m.calls.length} model calls`);
    const last = m.calls.at(-1);
    ok('the wrap-up step is forced onto a closer, not tool-less',
      (last?.toolChoice as { type?: string } | undefined)?.type === 'required' && JSON.stringify(last?.messages).includes('Close this turn with a tool call'), JSON.stringify(last?.toolChoice));
    ok('so the paused turn carries a plan instead of nothing', !!(r as { plan?: unknown }).plan && (r as { stopReason?: string }).stopReason === 'stuck');
  }

  // ── 3. No per-mode reading budget: Ask/Plan read like Agent; the cap is a plain pause ─────
  {
    const reads: Array<Record<string, unknown>> = Array.from({ length: 16 }, (_, i) => ({
      toolCalls: [{ toolName: 'grep', input: { pattern: `nb${i}`, path: '.' } }],
    }));
    for (const mode of ['ask', 'plan'] as const) {
      const m = createMockModel([...reads, { text: 'Answered after 16 reads.' }] as never, `no-budget-${mode}`);
      const r = await run(m, mode);
      ok(`${mode} mode does not wrap at step 15 (reads past it and answers)`,
        m.calls.length === 17
        && (m.calls[14]?.toolChoice as { type?: string } | undefined)?.type !== 'none'
        && (m.calls[15]?.tools?.length ?? 0) > 0
        && !JSON.stringify(m.calls).includes('Step budget used up')
        && !JSON.stringify(m.calls).includes('Reading budget used up')
        && r.text.includes('Answered after 16 reads.'),
        `${m.calls.length} calls, tools=${m.calls[15]?.tools?.length ?? 0}`);
    }

    for (const mode of ['ask', 'agent', 'plan'] as const) {
      const capped = createMockModel(
        Array.from({ length: 6 }, (_, i) => ({ toolCalls: [{ toolName: 'grep', input: { pattern: `cap-${mode}-${i}`, path: '.' } }] })) as never,
        `cap-${mode}`,
      );
      const r = await run(capped, mode, { maxStepsPerTurn: 4 });
      ok(`${mode} mode pauses at an explicit cap without a synthetic wrap step`,
        r.paused === true
        && capped.calls.length === 4
        && !capped.calls.some((c) => (c.toolChoice as { type?: string } | undefined)?.type === 'none')
        && !JSON.stringify(capped.calls).includes('Step budget used up')
        && !JSON.stringify(capped.calls).includes('Reading budget used up'),
        `${capped.calls.length} calls, paused=${r.paused}`);
    }
  }

  // ── 3c. Every model failed mid-turn: a resumable stop, never half a thought shipped as the answer ──
  {
    const m = createMockModel([
      { reasoning: 'We need to investigate', toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { error: new Error('TierMux: all 6 model candidates failed') },
    ] as never, 'provider-cut');
    const r = await run(m, 'agent');
    ok('the turn pauses and names the provider stop', r.paused === true && (r as { stopReason?: string }).stopReason === 'provider' && !r.failed, JSON.stringify({ paused: r.paused, stop: (r as { stopReason?: string }).stopReason, failed: r.failed }));
    ok('the reasoning is not promoted to the reply', !r.text.includes('We need to investigate'), JSON.stringify(r.text));
    ok('the work done so far survives for Continue, once', (r.workMessages ?? []).filter((x) => x.role === 'tool').length === 1 && JSON.stringify(r.workMessages).includes('readFile'), JSON.stringify(r.workMessages).slice(0, 200));
  }

  // ── 3d. The stream ended WITHOUT a completion signal (ai >= 7.0.149 finishReason 'interrupted'): the same
  //        resumable provider pause — the partial reply ships, nothing is continued or folded onto it, and a call
  //        the cut step had streamed is neither left spinning in the UI nor left dangling in the transcript ──
  {
    // Step 1 reads a file; step 2 starts the answer and the connection closes before the finish frame.
    const cut = createMockModel([
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { text: 'A.php fails because of ', finish: 'interrupted' },
    ] as never, 'interrupted-text');
    const r = await run(cut, 'agent');
    ok('the cut turn pauses and names the provider stop', r.paused === true && (r as { stopReason?: string }).stopReason === 'provider' && !r.failed, JSON.stringify({ paused: r.paused, stop: (r as { stopReason?: string }).stopReason, failed: r.failed, finish: r.finishReason }));
    ok('the partial reply ships as it was cut', r.text === 'A.php fails because of ', JSON.stringify(r.text));
    ok('nothing runs on top of it — no nudge, no length pass', cut.calls.length === 2, `${cut.calls.length} model calls`);
    ok('the work done before the cut survives for Continue', (r.workMessages ?? []).filter((x) => x.role === 'tool').length === 1, JSON.stringify(r.workMessages).slice(0, 160));

    // The cut hits a TOOL step: the call streamed, its execution never happened.
    const cutTool = createMockModel([
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { text: 'Now B.php.', toolCalls: [{ toolName: 'readFile', input: { path: 'B.php' } }], finish: 'interrupted' },
    ] as never, 'interrupted-tool');
    const tools: string[] = [];
    const rt = await run(cutTool, 'agent', { onTool: (e) => tools.push(`${e.name}:${e.state}`) });
    const keptCalls = (rt.workMessages ?? []).flatMap((x) => (x.tool_calls ?? []).map((c) => c.function.name));
    ok('the unexecuted call is closed as an error, never left running', tools.join(',') === 'readFile:running,readFile:done,readFile:running,readFile:error', tools.join(','));
    ok('and is not left dangling in the transcript Continue will send', JSON.stringify(keptCalls) === JSON.stringify(['readFile']) && (rt.workMessages ?? []).filter((x) => x.role === 'tool').length === 1, JSON.stringify(keptCalls));
    ok('its narration is not shipped as the reply', rt.text === '', JSON.stringify(rt.text));
    ok('the turn is the same provider pause, after two model calls', rt.paused === true && (rt as { stopReason?: string }).stopReason === 'provider' && cutTool.calls.length === 2, JSON.stringify({ paused: rt.paused, stop: (rt as { stopReason?: string }).stopReason, calls: cutTool.calls.length }));

    // Reasoning streamed, the connection dropped before any text: no fold, no half a thought as the answer.
    const cutReasoning = createMockModel([{ reasoning: 'We need to investigate', finish: 'interrupted' }] as never, 'interrupted-reasoning');
    const rr = await run(cutReasoning, 'agent');
    ok('reasoning from a cut stream is not promoted to the reply', !rr.text.includes('We need to investigate') && rr.paused === true && (rr as { stopReason?: string }).stopReason === 'provider', JSON.stringify({ text: rr.text, paused: rr.paused, stop: (rr as { stopReason?: string }).stopReason }));

    // An earlier step's planning narration is not the reply to a turn whose last step was cut silent.
    const cutSilent = createMockModel([
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { text: 'Let me also check B.php.', toolCalls: [{ toolName: 'readFile', input: { path: 'B.php' } }] },
      { finish: 'interrupted' },
    ] as never, 'interrupted-silent');
    const rs = await run(cutSilent, 'agent');
    ok('a silent cut ships no earlier narration as the answer', rs.text === '' && rs.paused === true && cutSilent.calls.length === 3, JSON.stringify({ text: rs.text, paused: rs.paused, calls: cutSilent.calls.length }));
  }

  // ── 4. Evidence retention: a big read survives six more tool results in every mode ───
  {
    const steps: Array<Record<string, unknown>> = [{ toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] }];
    for (let i = 0; i < 6; i++) steps.push({ toolCalls: [{ toolName: 'grep', input: { pattern: `q${i}`, path: '.' } }] });
    steps.push({ text: 'done' });
    const ask = createMockModel(steps as never, 'keep-ask');
    await run(ask, 'ask');
    ok('ask: after six more tool results A.php is still verbatim in the final request', !stubbed(ask, ask.calls.length - 1));
    const agent = createMockModel(steps as never, 'keep-agent');
    await run(agent, 'agent');
    ok('agent: the same read is still verbatim too', !stubbed(agent, agent.calls.length - 1));
  }

  // ── 5. Cross-turn read cache: same read next turn served (verified), changed file re-read ───
  {
    const cache = new Map<string, { result: string; stamps: string }>();
    const readStep = { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] };
    const m1 = createMockModel([readStep, { text: 'one' }] as never, 'cache-t1');
    await run(m1, 'agent', { readCache: cache });
    ok('turn 1 read the file for real (cache filled)', cache.size === 1, `${cache.size}`);
    const m2 = createMockModel([readStep, { text: 'two' }] as never, 'cache-t2');
    await run(m2, 'agent', { readCache: cache });
    ok('turn 2 same read served from the session cache, not re-run', JSON.stringify(m2.calls[1]?.messages ?? '').includes("session's earlier readFile"));
    fs.appendFileSync(path.join(root, 'A.php'), '\n// changed between turns\n');
    const m3 = createMockModel([readStep, { text: 'three' }] as never, 'cache-t3');
    await run(m3, 'agent', { readCache: cache });
    const t3 = JSON.stringify(m3.calls[1]?.messages ?? '');
    ok('turn 3 file changed → fresh read with new content, no cache note', !t3.includes("session's earlier readFile") && t3.includes('changed between turns'));
  }

  // ── 6. A read-only command between reads keeps the cache; a mutating one busts it ──────────
  {
    const ro = createMockModel([
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { toolCalls: [{ toolName: 'runCommand', input: { command: 'git log --oneline -3' } }] },
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { text: 'done' },
    ] as never, 'cache-ro-command');
    await run(ro, 'agent');
    const roLast = JSON.stringify(ro.calls.at(-1)?.messages ?? '');
    ok('a read-only command between reads keeps the cache (second read served, not re-run)', roLast.includes('Identical readFile call #2'), roLast.slice(roLast.indexOf('Identical readFile') - 20, roLast.indexOf('Identical readFile') + 60));

    const mut = createMockModel([
      { toolCalls: [{ toolName: 'readFile', input: { path: 'B.php' } }] },
      { toolCalls: [{ toolName: 'runCommand', input: { command: "printf '// MUTATED-BY-COMMAND\\n' >> B.php" } }] },
      { toolCalls: [{ toolName: 'readFile', input: { path: 'B.php' } }] },
      { text: 'done' },
    ] as never, 'cache-mut-command');
    await run(mut, 'agent', { onPermissionAsk: async () => 'once' });
    const mutLast = JSON.stringify(mut.calls.at(-1)?.messages ?? '');
    ok('a mutating command clears the cache — the re-read is fresh, never the pre-write copy', mutLast.includes('MUTATED-BY-COMMAND') && !mutLast.includes('Identical readFile call'), mutLast.includes('MUTATED-BY-COMMAND') ? 'marker present' : 'marker MISSING');
  }

  // ── 7. Ask mode: empty act/report-gap close, dedupe, and mode-aware taskKind ──────────────────
  {
    const askEmpty = createMockModel([
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { text: '' },
      { text: 'Recovered answer from A.php:1.' },
    ] as never, 'ask-report-gap');
    const re = await run(askEmpty, 'ask');
    ok('ask mode with tools + empty reply gets one tool-less continuation',
      askEmpty.calls.length === 3
      && (askEmpty.calls[2]?.toolChoice as { type?: string } | undefined)?.type === 'none'
      && (askEmpty.calls[2]?.tools?.length ?? 0) === 0
      && re.text.includes('Recovered answer from A.php:1.'),
      `${askEmpty.calls.length} calls, tools=${askEmpty.calls[2]?.tools?.length ?? 0}, text=${JSON.stringify(re.text)}`);

    const askSilent = createMockModel([
      { text: '' },
      { text: 'Recovered direct answer.' },
    ] as never, 'ask-act-gap');
    const rs = await run(askSilent, 'ask');
    ok('ask mode with no tools + empty reply also gets one tool-less continuation',
      askSilent.calls.length === 2
      && (askSilent.calls[1]?.toolChoice as { type?: string } | undefined)?.type === 'none'
      && (askSilent.calls[1]?.tools?.length ?? 0) === 0
      && rs.text.includes('Recovered direct answer.'),
      `${askSilent.calls.length} calls, tools=${askSilent.calls[1]?.tools?.length ?? 0}, text=${JSON.stringify(rs.text)}`);

    const dupCmd = createMockModel([
      { toolCalls: [{ toolName: 'runCommand', input: { command: 'ls' } }] },
      { toolCalls: [{ toolName: 'runCommand', input: { command: 'ls' } }] },
      { text: 'done' },
    ] as never, 'dedupe-ro-cmd');
    await run(dupCmd, 'ask');
    const dupLast = JSON.stringify(dupCmd.calls.at(-1)?.messages ?? '');
    ok('identical read-only runCommand is served from turn cache',
      dupLast.includes('Identical runCommand call #2'),
      dupLast.slice(Math.max(0, dupLast.indexOf('Identical runCommand') - 10), Math.max(0, dupLast.indexOf('Identical runCommand') + 60)));

    const planRoute = createMockModel([{ text: 'ok' }] as never, 'plan-task-kind');
    const pr = await run(planRoute, 'plan', { messages: [{ role: 'user', content: 'update the cache handler' }] });
    ok('plan mode routes as taskKind plan', pr.taskKind === 'plan', pr.taskKind);

    const askRoute = createMockModel([{ text: 'ok' }] as never, 'ask-task-kind');
    const ar = await run(askRoute, 'ask', { messages: [{ role: 'user', content: 'update the cache handler' }] });
    ok('ask mode never routes ambiguous/action text as agent or coding', ar.taskKind === 'chat', ar.taskKind);

    const altSpellings = createMockModel([
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      { toolCalls: [{ toolName: 'readFile', input: { path: './A.php', offset: 1, limit: 800 } }] },
      { toolCalls: [{ toolName: 'readFile', input: { path: ['A.php'] } }] },
      { text: 'done' },
    ] as never, 'canonical-read-dedupe');
    await run(altSpellings, 'ask');
    const canonMsg = JSON.stringify(altSpellings.calls.at(-1)?.messages ?? '');
    ok('readFile spellings of the default window share one cache entry and repeat count',
      canonMsg.includes('Identical readFile call #3'), canonMsg.slice(canonMsg.indexOf('Identical readFile') - 5, canonMsg.indexOf('Identical readFile') + 60));

    // Distinct command strings (distinct cache sigs, so cache never serves them) returning
    // BYTE-IDENTICAL stdout must stop at SAME_OUTPUT_STEP_LIMIT (4) steps + ONE wrap-up.
    // `cat ././A.php` variants have unique command strings but identical output bytes.
    const spinSteps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 8; i++) {
      spinSteps.push({ toolCalls: [{ toolName: 'runCommand', input: { command: `cat ${'./'.repeat(i)}A.php` } }] });
    }
    spinSteps.push({ text: 'Same ranking every time; monthly seller data is not in this output.' });
    const spinCmd = createMockModel(spinSteps as never, 'same-output-cmd-spin');
    const sp = await run(spinCmd, 'agent');
    ok('different runCommand strings returning identical output stop at 4 steps, then ONE wrap-up',
      spinCmd.calls.length === 5 && (sp as { stopReason?: string }).stopReason === 'stuck' && sp.paused === true,
      `calls=${spinCmd.calls.length}, stop=${String((sp as { stopReason?: string }).stopReason)}, paused=${sp.paused}`);

    // Non-read-only runCommand (inline `$` script) runs fresh every time by design, but the exact
    // same command run 4× in a row still trips the shared LoopMonitor.
    let nonRoExecutions = 0;
    const { dedupeReads: wrapDedupe } = await import('../src/agent/core/dedupeReads');
    const { LoopMonitor: MonitorCtor } = await import('../src/agent/core/loopMonitor');
    const mon = new MonitorCtor();
    const wrapped = wrapDedupe({
      runCommand: {
        execute: async () => { nonRoExecutions++; return 'ok-table'; },
      } as never,
    }, mon);
    for (let i = 0; i < 4; i++) {
      await (wrapped.runCommand as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute({ command: 'node -e "const $x=1"' }, {});
    }
    ok('repeating an exact non-read-only command 4x trips LoopMonitor without caching it away',
      nonRoExecutions === 4 && mon.stopped, `exec=${nonRoExecutions}, stopped=${mon.stopped}, reason=${mon.reason}`);

    // Distinct output multisets must never share a fingerprint (a space-join collision once
    // existed when one output ended in " B" and another started with "B ").
    const { commandOutputFingerprint: fpOf } = await import('../src/agent/core/loopMonitor');
    const fpA = fpOf([
      { toolName: 'runCommand', output: 'A'.repeat(40) + ' B' },
      { toolName: 'runCommand', output: 'C'.repeat(40) },
    ]);
    const fpB = fpOf([
      { toolName: 'runCommand', output: 'A'.repeat(40) },
      { toolName: 'runCommand', output: 'B ' + 'C'.repeat(40) },
    ]);
    ok('distinct runCommand output multisets have distinct fingerprints',
      !!fpA && !!fpB && fpA !== fpB);

    // QA 2026-12-24: whitespace INSIDE quotes is significant — `echo "a  b"` and `echo "a b"`
    // are different commands. Collapsing all whitespace made them share one cache entry and
    // served the first one's output for the second.
    const { canonicalToolSig: sigOf } = await import('../src/agent/core/dedupeReads');
    ok('runCommand signatures keep whitespace inside quotes distinct',
      sigOf('runCommand', { command: 'echo "a  b"' }) !== sigOf('runCommand', { command: 'echo "a b"' })
      && sigOf('runCommand', { command: "printf 'x  y'" }) !== sigOf('runCommand', { command: "printf 'x y'" }));
    ok('runCommand signatures still fold unquoted whitespace spellings together',
      sigOf('runCommand', { command: 'git   status\t--short' }) === sigOf('runCommand', { command: 'git status --short' }));
    {
      const m2 = new MonitorCtor();
      let quotedRuns = 0;
      const w2 = wrapDedupe({
        runCommand: {
          execute: async (inp: unknown) => { quotedRuns++; return `out:${(inp as { command: string }).command}`; },
        } as never,
      }, m2);
      const execCmd = (w2.runCommand as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute;
      await execCmd({ command: 'echo "a  b"' }, {});
      const second = await execCmd({ command: 'echo "a b"' }, {});
      ok('a quoted-whitespace variant is executed fresh, never served from the other one\'s cache',
        quotedRuns === 2 && second === 'out:echo "a b"', `runs=${quotedRuns} second=${JSON.stringify(second)}`);
    }

    // QA 2026-12-24: a step that issues the SAME read twice in parallel must execute it once
    // and the second result must carry the cache note (previously both ran; the second missed
    // `seen` because the first had not finished yet).
    {
      const m3 = new MonitorCtor();
      let diskReads = 0;
      const w3 = wrapDedupe({
        readFile: {
          execute: async () => { diskReads++; await new Promise((r) => setTimeout(r, 5)); return 'file-body'; },
        } as never,
      }, m3);
      const execRead = (w3.readFile as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute;
      const [a, b] = await Promise.all([
        execRead({ path: 'A.php' }, {}),
        execRead({ path: 'A.php' }, {}),
      ]);
      ok('parallel identical reads execute the underlying tool ONCE',
        diskReads === 1, `diskReads=${diskReads}`);
      ok('the concurrent duplicate gets the cache note and the content',
        String(a) === 'file-body' && String(b).includes('Identical readFile call #2') && String(b).includes('file-body'),
        `a=${JSON.stringify(a).slice(0, 40)} b=${JSON.stringify(b).slice(0, 60)}`);
    }

    // QA 2026-12-24: control tools in READ_ONLY_TOOLS (todoWrite, askUser, delegateTask …) are
    // never cached and never counted as repeat reads.
    {
      const m4 = new MonitorCtor();
      let todoRuns = 0;
      const w4 = wrapDedupe({
        todoWrite: {
          execute: async () => { todoRuns++; return 'ok'; },
        } as never,
      }, m4);
      const execTodo = (w4.todoWrite as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute;
      for (let i = 0; i < 5; i++) await execTodo({ todos: [] }, {});
      ok('repeated todoWrite is neither cached nor counted as a repeat read',
        todoRuns === 5 && !m4.stopped, `runs=${todoRuns} stopped=${m4.stopped} reason=${m4.reason}`);
    }
  }

  fs.rmSync(root, { recursive: true, force: true });
  console.log(bad === 0 ? '\nRepeat-read backstop, silent-close recovery and no-budget loop hold.' : `\n${bad} FAILED`);
  process.exit(bad === 0 ? 0 : 1);
}
void main();
