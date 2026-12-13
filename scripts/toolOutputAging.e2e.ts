/* Tool-output aging — the budget-independent sibling of compactIfNeeded, which fires only at
 * 80% of the window and so let a big-window model re-send every 30k readFile result on each of
 * 15–25 round trips. Locks down: the most recent tool message stays verbatim; stubs are
 * instructive (tool + input named, re-run hint); short outputs and errors stay untouched;
 * idempotent across steps; user/assistant text is never touched.
 * Run: npm run test:e2e:tool-output-aging */
import type { ModelMessage } from 'ai';
import { ageToolOutputs, estimateTokens } from '../src/agent/core/compact';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

// FIXTURE SHAPE IS THE POINT: the SDK's ToolResultPart carries ONLY toolCallId/toolName/
// output — the arguments live on the ASSISTANT message's tool-call part. Fixtures that also
// put `input` on the result part are why the "stub names the path" assertion passed while
// production stubs shipped pathless for a day. Never re-add it here.
const result = (id: string, value: string): ModelMessage => ({
  role: 'tool',
  content: [{ type: 'tool-result', toolCallId: id, toolName: 'readFile', output: { type: 'text', value } }],
} as unknown as ModelMessage);

const call = (id: string, input: Record<string, unknown> = { path: `src/f${id}.ts` }): ModelMessage => ({
  role: 'assistant',
  content: [{ type: 'tool-call', toolCallId: id, toolName: 'readFile', input }],
} as unknown as ModelMessage);

// ── 1+2: the RECENT WINDOW (last 8 tool messages, raised from 3 in 4352c58) stays verbatim,
// older fat output is stubbed, stub is instructive ──
{
  const sizes = [30_000, 28_000, 27_000, 26_000, 25_000, 24_000, 23_000, 22_000, 21_000, 20_000];
  const chars = 'abcdefghij';
  const messages: ModelMessage[] = [{ role: 'user', content: 'explore' }];
  for (let i = 0; i < 10; i++) messages.push(call(`a${i + 1}`), result(`a${i + 1}`, chars[i].repeat(sizes[i])));
  messages.push({ role: 'assistant', content: [{ type: 'text', text: 'thinking' }] } as unknown as ModelMessage);
  const r = ageToolOutputs(messages);
  const out = r.messages!;
  ok('stubbed chars counted (only the two outside the 8-window)', r.stubbedChars === 58_000, `${r.stubbedChars}`);
  const first = (out[2] as any).content[0];
  ok('older fat output elided', first.output.value.includes('elided') && first.output.value.length < 400, `${first.output.value.length} chars`);
  ok('stub names tool + input', first.output.value.includes('readFile src/fa1.ts'));
  ok('stub carries re-run hint', /re-run narrower/.test(first.output.value), first.output.value.slice(0, 120));
  ok('the eight most recent tool messages stay verbatim',
    (out[4] as any).content[0].output.value.includes('elided')
    && (out[6] as any).content[0].output.value === 'c'.repeat(27_000)
    && (out[20] as any).content[0].output.value === 'j'.repeat(20_000));
  ok('user + assistant text untouched', (out[0] as any).content === 'explore' && (out[21] as any).content[0].text === 'thinking');
  ok('no stub when nothing to age (single tool step)', ageToolOutputs([call('z'), result('z', 'x'.repeat(30_000))]).stubbedChars === 0);
  ok('no stub while the window is not yet full (two tool steps)',
    ageToolOutputs([call('p'), result('p', 'x'.repeat(30_000)), call('q'), result('q', 'y'.repeat(30_000))]).stubbedChars === 0);
}

// ── 3: short + error outputs untouched ──
{
  const messages: ModelMessage[] = [
    call('s1', { path: 'small.ts' }),
    { role: 'tool', content: [
      { type: 'tool-result', toolCallId: 's1', toolName: 'readFile', output: { type: 'text', value: 'tiny' } },
      { type: 'tool-result', toolCallId: 's2', toolName: 'readFile', output: { type: 'json', value: { error: 'EACCES' } } },
    ] },
  ] as unknown as ModelMessage[];
  const r = ageToolOutputs(messages);
  ok('short output kept', r.stubbedChars === 0 && r.messages === undefined);
  ok('error payload kept', ((r.messages ?? messages)[1] as any).content[1].output.value.error === 'EACCES');
}

// ── 4: idempotent — re-aging an aged transcript is a no-op ──
{
  const messages: ModelMessage[] = [];
  const chars = 'abcdefghij';
  for (let i = 0; i < 10; i++) messages.push(call(`a${i + 1}`), result(`a${i + 1}`, chars[i].repeat(20_000)));
  const once = ageToolOutputs(messages);
  const twice = ageToolOutputs(once.messages!);
  ok('idempotent on second pass', twice.stubbedChars === 0 && twice.messages === undefined);
  ok('aged transcript keeps structure', (once.messages!.length) === messages.length && (once.messages![19] as any).content[0].output.value === 'j'.repeat(20_000));
}

// ── 6: json outputs are error payloads (every v3 tool returns `string | {error}`) and are
//       never aged, however fat — even when they fall OUTSIDE the recent window ──
{
  const messages: ModelMessage[] = [
    call('j1'), { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'j1', toolName: 'runCommand', output: { type: 'json', value: { error: 'x'.repeat(30_000) } } }] },
  ] as unknown as ModelMessage[];
  for (let i = 1; i <= 9; i++) messages.push(call(`r${i}`), result(`r${i}`, 'y'.repeat(20_000)));
  const r = ageToolOutputs(messages);
  ok('only the in-window text result ages', r.stubbedChars === 20_000, `${r.stubbedChars}`);
  ok('fat error payload never aged', (r.messages![1] as any).content[0].output.value.error.length === 30_000);
}

// ── 7: the stub's path comes from the ASSISTANT tool-call part, the only place it lives ──
{
  const messages: ModelMessage[] = [
    call('p1', { path: 'src/deep/target.ts' }), result('p1', 'x'.repeat(30_000)),
  ] as unknown as ModelMessage[];
  for (let i = 2; i <= 9; i++) messages.push(call(`p${i}`), result(`p${i}`, 'y'.repeat(20_000)));
  const stub = (ageToolOutputs(messages).messages![1] as any).content[0].output.value as string;
  ok('stub names the path with no input on the result part', stub.includes('readFile src/deep/target.ts'), stub.slice(0, 80));
}

// ── 8: read → read → edit. THE reason the window is 3 and not 1 (2026-09-05) ──
// With a one-message window, file A's content was already a stub by the time the model wrote
// the edit for it — while editFile.search has to match A byte-for-byte. Aging was manufacturing
// the exact failure editMatch.ts then had to diagnose.
{
  const fileA = 'export function a() {\n' + '  // body\n'.repeat(3000) + '}\n';
  const messages: ModelMessage[] = [
    { role: 'user', content: 'update a.ts using b.ts as a reference' },
    call('rA', { path: 'src/a.ts' }), result('rA', fileA),
    call('rB', { path: 'src/b.ts' }), result('rB', 'y'.repeat(28_000)),
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: { path: 'src/a.ts', search: 'export function a() {', replace: 'export function a(x: number) {' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', output: { type: 'text', value: 'Edited src/a.ts.' } }] },
  ] as unknown as ModelMessage[];
  const r = ageToolOutputs(messages);
  ok('read → read → edit keeps the FIRST read verbatim', r.stubbedChars === 0 && r.messages === undefined,
    `stubbed=${r.stubbedChars}`);
}

// ── 9: with a budget, output stays verbatim until the transcript passes it, then oldest-first ──
{
  const messages: ModelMessage[] = [{ role: 'user', content: 'explore' }];
  for (let i = 0; i < 6; i++) messages.push(call(`b${i}`), result(`b${i}`, String(i).repeat(30_000)));
  const roomy = ageToolOutputs(messages, 2_000, 3, 100_000);
  ok('under the budget nothing is elided, however many steps ago', roomy.stubbedChars === 0 && roomy.messages === undefined);
  const tight = ageToolOutputs(messages, 2_000, 3, 40_000);
  const values = (tight.messages ?? []).filter((m) => m.role === 'tool').map((m) => (m as any).content[0].output.value as string);
  const stubbed = values.map((v) => v.includes('elided'));
  ok('over the budget the OLDEST results go first', stubbed[0] && !stubbed[5] && stubbed.indexOf(false) > 0 && stubbed.slice(stubbed.indexOf(false)).every((x) => !x),
    JSON.stringify(stubbed));
  ok('only as many as it takes to fit', stubbed.filter(Boolean).length < 3 && estimateTokens(tight.messages!) <= 40_000, `${stubbed.filter(Boolean).length} stubbed`);
  const floor = ageToolOutputs(messages, 2_000, 3, 1);
  ok('a budget nothing fits still keeps the recent three verbatim',
    floor.stubbedChars === 90_000 && (floor.messages![12] as any).content[0].output.value === '5'.repeat(30_000));
}

// ── 5: no tool messages at all → no-op ──
{
  const r = ageToolOutputs([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] as ModelMessage[]);
  ok('pure chat untouched', r.stubbedChars === 0 && r.messages === undefined);
}

console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILURES`);
process.exit(bad === 0 ? 0 : 1);
