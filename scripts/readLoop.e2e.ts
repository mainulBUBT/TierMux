/* A model that explores several BIG files round-robin and never answers must be stopped by the
 * repeat-read guard, not run to the step cap. Live repro 2026-09-21 (ask mode, ~6 min, 70+ tool
 * calls, the same 4 files re-read ~7-9× each): ageToolOutputs stubs a big result once 3 newer tool
 * messages exist, so every re-read comes AFTER a stub. A first attempt to treat "re-read after a
 * stub" as a recovery (evicting the dedupe cache) reset the repeat count each time and removed the
 * backstop entirely — 30 reads ran, no stop. The count must survive stubbing.
 *
 * Ask mode then ends with an ANSWER instead of a silent pause: one tool-less continuation after the
 * stuck stop, and a tool-less last step at the step cap; every mode keeps tool results verbatim until
 * the aging budget (~60% of the window) so a round-robin rarely needs re-reading at all.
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

  // ── 3. The step cap: the LAST budgeted step is tool-less and asks for the answer (ask only) ───
  {
    // Cap of 4: three grep steps, then the LAST budgeted step — where a real model, told no more tools,
    // answers (the mock cannot honour toolChoice, so its scripted 4th step is the answer).
    const steps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 3; i++) steps.push({ toolCalls: [{ toolName: 'grep', input: { pattern: `p${i}`, path: '.' } }] });
    steps.push({ text: 'Answer from what I found.' });
    const m = createMockModel(steps as never, 'cap');
    const r = await run(m, 'ask', { maxStepsPerTurn: 4 });
    const lastCall = m.calls[3];
    ok('steps before the last leave toolChoice alone', m.calls.slice(0, 3).every((c) => (c.toolChoice as { type?: string } | undefined)?.type !== 'none'));
    ok('the last budgeted step is sent toolChoice none plus the wrap-up request',
      (lastCall?.toolChoice as { type?: string } | undefined)?.type === 'none' && JSON.stringify(lastCall?.messages).includes('Step budget used up'), JSON.stringify(lastCall?.toolChoice));
    ok('the capped ask turn ships an answer, not a pause', r.text.includes('Answer from what I found') && !r.paused, JSON.stringify({ text: r.text, paused: r.paused }));

    const agentSteps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 6; i++) agentSteps.push({ toolCalls: [{ toolName: 'grep', input: { pattern: `p${i}`, path: '.' } }] });
    const ma = createMockModel(agentSteps as never, 'cap-agent');
    const ra = await run(ma, 'agent', { maxStepsPerTurn: 4 });
    ok('agent mode at the cap is unchanged (a resumable pause, no forced step)', ra.paused === true && !ma.calls.some((c) => (c.toolChoice as { type?: string } | undefined)?.type === 'none'));
  }

  // ── 3b. Plan mode's reading budget: step 15 offers only the closers, and prose stays possible ───
  {
    const reads = (): Array<Record<string, unknown>> => [
      { toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] },
      ...Array.from({ length: 13 }, (_, i) => ({ toolCalls: [{ toolName: 'grep', input: { pattern: `b${i}`, path: '.' } }] })),
    ];
    const offered = (c: { tools: string[] } | undefined) => [...(c?.tools ?? [])].sort().join(',');

    const planned = createMockModel([...reads(), { toolCalls: [{ toolName: 'exitPlanMode', input: { outcome: 'plan', title: 'Fix', interpretation: 'r', steps: [{ what: 'change it', files: ['A.php'], evidence: 'A.php:1' }] } }] }] as never, 'plan-budget');
    const rp = await run(planned, 'plan');
    const budgetCall = planned.calls[14];
    ok('steps before the budget keep the read tools', offered(planned.calls[13]).includes('readFile'), offered(planned.calls[13]));
    ok('the budget step offers only the closers', offered(budgetCall) === 'askUser,exitPlanMode', offered(budgetCall));
    ok('and asks for a decision', JSON.stringify(budgetCall?.messages).includes('Reading budget used up'));
    ok('so the turn ends on a plan, not a pause', !!(rp as { plan?: unknown }).plan && !rp.paused, JSON.stringify({ paused: rp.paused }));

    const answered = createMockModel([...reads(), { text: 'It fails because of A.php:1.' }] as never, 'plan-budget-question');
    const ra = await run(answered, 'plan');
    ok('a plan-mode question can still be answered in prose on the budget step',
      answered.calls.length === 15 && (answered.calls[14]?.toolChoice as { type?: string } | undefined)?.type !== 'required' && ra.text.includes('A.php:1'), `${answered.calls.length} model calls`);

    const short = createMockModel([{ toolCalls: [{ toolName: 'readFile', input: { path: 'A.php' } }] }, { text: 'done' }] as never, 'plan-no-budget');
    await run(short, 'plan');
    ok('a short plan turn never sees the budget', !JSON.stringify(short.calls).includes('Reading budget used up'));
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

  fs.rmSync(root, { recursive: true, force: true });
  console.log(bad === 0 ? '\nRepeat-read backstop and ask-mode wrap-up hold.' : `\n${bad} FAILED`);
  process.exit(bad === 0 ? 0 : 1);
}
void main();
