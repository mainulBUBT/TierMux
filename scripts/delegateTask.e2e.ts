// delegateTask e2e — minimal harness. See scenarios 1-6 below.
// Run: npm run test:e2e:delegate-task

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createMockModel } from './mockModel';
import { runSubagent } from '../src/agent/core/subagent';
import { buildV3ToolSet, READ_ONLY_TOOLS } from '../src/agent/core/tools/v3/index';
import { runWithWorkspaceRoot } from '../src/agent/core/tools/workspaceRoot';

let failures = 0;
let caseNo = 0;
const ok = (name: string, cond: boolean, detail = ''): void => {
  caseNo++;
  const tag = cond ? 'PASS' : 'FAIL';
  console.log(`${tag}  ${caseNo}. ${name}${cond ? '' : ` — ${detail}`}`);
  if (!cond) failures++;
};

function makeWorkspace(): { root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tiermux-subagent-'));
  fs.writeFileSync(path.join(root, 'notes.txt'), 'alpha secret-token-123\nbeta\n');
  return { root };
}

async function main(): Promise<void> {
  const agent = buildV3ToolSet('agent');
  const plan = buildV3ToolSet('plan');
  const ask = buildV3ToolSet('ask');
  ok('1a. delegateTask offered in agent mode', 'delegateTask' in agent);
  ok('1b. delegateTask offered in plan mode', 'delegateTask' in plan);
  ok('1c. offered in ask mode', 'delegateTask' in ask);
  ok('1d. READ_ONLY', READ_ONLY_TOOLS.has('delegateTask'));

  // ── 2. Happy path: sub-agent investigates via real readFile, then synthesizes ──
  const ws = makeWorkspace();
  const model = createMockModel([
    { toolCalls: [{ toolName: 'readFile', input: { path: 'notes.txt' } }] },
    { text: 'The token is secret-token-123 in notes.txt:1.' },
  ], 'subagent-happy');
  const report = await runWithWorkspaceRoot(ws.root, () => runSubagent({
    task: 'Find the secret token in notes.txt and report it.',
    model: model as never,
    maxSteps: 4,
  }));
  ok('2a. ran 2 steps (tool call + synthesis)', report.stepsCount === 2, `steps=${report.stepsCount}`);
  ok('2b. synthesis reached the parent', report.summary.includes('secret-token-123'), report.summary.slice(0, 120));
  ok('2c. sub-agent saw the delegated task',
    JSON.stringify(model.calls[0]?.messages).includes('Find the secret token'));
  ok('2d. sub-agent toolset includes readFile', model.calls[0]?.tools.includes('readFile') === true);
  ok('2e. sub-agent toolset includes code navigation (outline/findSymbol/references/definition/hover)',
    ['outline', 'findSymbol', 'references', 'definition', 'hover'].every((t) => model.calls[0]?.tools.includes(t)), JSON.stringify(model.calls[0]?.tools));

  // ── 3. Isolation + read-only guarantee ────────────────────────────────────
  const SUB_MUTATING = ['editFile', 'writeFile', 'deleteFile', 'delegateTask'];
  ok('3a. no mutating tools, no recursive delegateTask',
    !model.calls[0].tools.some((t) => SUB_MUTATING.includes(t)), JSON.stringify(model.calls[0].tools));
  ok('3b. runCommand offered to the sub-agent', model.calls[0].tools.includes('runCommand'));
  {
    const { createRunCommandTool } = await import('../src/agent/core/tools/v3/runCommand');
    const ro = createRunCommandTool({ readOnly: true }) as unknown as { execute: (i: { command: string }) => Promise<unknown> };
    const denied = await ro.execute({ command: 'rm -rf build' });
    ok('3c. read-only runCommand refuses a mutating command', typeof denied === 'object' && denied !== null && 'error' in denied);
    const redirect = await ro.execute({ command: 'echo hi > out.txt' });
    ok('3d. …and a write redirection', typeof redirect === 'object' && redirect !== null && 'error' in redirect);
  }

  // ── 4. Step cap: maxSteps=1 → one step, fallback summary ─────────────────
  const cappedModel = createMockModel([
    { toolCalls: [{ toolName: 'readFile', input: { path: 'notes.txt' } }] },
  ], 'subagent-capped');
  const capped = await runWithWorkspaceRoot(ws.root, () => runSubagent({
    task: 'List what you see.',
    model: cappedModel as never,
    maxSteps: 1,
  }));
  ok('4a. step cap holds (maxSteps=1 → 1 step)', capped.stepsCount === 1, `steps=${capped.stepsCount}`);
  // The fallback must NOT claim the work was done: it used to say "completed the investigation
  // without additional notes", which the parent read as a finished, verified result
  // (audit 2026-12-22).
  ok('4b. capped run yields an honest no-findings fallback',
    capped.summary.includes('returned no findings') && !/completed the investigation/i.test(capped.summary),
    capped.summary.slice(0, 120));

  // ── 4c. The LAST step is tool-less and asks for the report ────────────────
  const wrapModel = createMockModel([
    { toolCalls: [{ toolName: 'readFile', input: { path: 'notes.txt' } }] },
    { toolCalls: [{ toolName: 'readFile', input: { path: 'notes.txt', offset: 2 } }] },
    { text: 'Report: notes.txt holds a secret-token-123 line.' },
  ], 'subagent-wrapup');
  const wrapped = await runWithWorkspaceRoot(ws.root, () => runSubagent({
    task: 'Look around.',
    model: wrapModel as never,
    maxSteps: 3,
  }));
  const choice = (wrapModel.calls[2]?.toolChoice as { type?: string } | undefined)?.type;
  ok('4c. earlier steps leave toolChoice alone', wrapModel.calls[0]?.toolChoice === undefined || (wrapModel.calls[0].toolChoice as { type?: string }).type === 'auto');
  ok('4d. the final step is sent toolChoice none', choice === 'none', JSON.stringify(wrapModel.calls[2]?.toolChoice));
  ok('4e. the final step is told to write the report', JSON.stringify(wrapModel.calls[2]?.messages).includes('Write your final report now'));
  ok('4f. the report reaches the parent', wrapped.summary.includes('secret-token-123'), wrapped.summary.slice(0, 100));

  // ── 4g. Default step cap is 30, not the old 8-step fallback ───────────────
  const defaultModel = createMockModel([
    ...Array.from({ length: 29 }, () => ({
      toolCalls: [{ toolName: 'readFile', input: { path: 'notes.txt', offset: 1, limit: 1 } }],
    })),
    { text: 'Report: reached the default 30-step budget.' },
  ], 'subagent-default');
  const defaulted = await runWithWorkspaceRoot(ws.root, () => runSubagent({
    task: 'Use the default step budget.',
    model: defaultModel as never,
  }));
  const defaultChoice = (defaultModel.calls[29]?.toolChoice as { type?: string } | undefined)?.type;
  ok('4g. default step cap is 30', defaulted.stepsCount === 30, `steps=${defaulted.stepsCount}`);
  ok('4h. the default final step is tool-less', defaultChoice === 'none', JSON.stringify(defaultModel.calls[29]?.toolChoice));

  // ── 5. Validation — no model call on an empty task ────────────────────────
  const tool = buildV3ToolSet('agent').delegateTask;
  const empty = await tool.execute!({ task: '   ' } as never, { tools: {} as never });
  ok('5a. empty task returns { error }', typeof empty === 'object' && empty !== null && 'error' in empty);

  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`);
  process.exit(failures ? 1 : 0);
}

main().catch((e: unknown) => { console.error(e); process.exit(1); });
