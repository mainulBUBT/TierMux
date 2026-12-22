/** hooks e2e — lifecycle hook loading, glob matching, consent gating, and the tool wrapper.
 *  Real shell commands against a temp workspace; the payload each hook receives on stdin is
 *  asserted through marker files the hook scripts write. Run: npm run test:e2e:hooks */

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ToolSet } from 'ai';
import {
  loadProjectHooks, loadUserHooks, loadApprovedHooks, hookMatches,
  createHookRunner, withToolHooks,
} from '../src/hooks/hooks';

const g = globalThis as { __tiermuxTestConfig?: Record<string, unknown> };

let pass = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { pass++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tiermux-hooks-'));
const root = path.join(tmp, 'ws');
fs.mkdirSync(path.join(root, '.tiermux'), { recursive: true });
(vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = [
  { uri: { fsPath: root, path: root } },
];

// Hook scripts the fixtures invoke — they record the stdin payload and decide by event/tool.
const preJs = path.join(tmp, 'pre.js');
fs.writeFileSync(preJs, `
let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{
  const p=JSON.parse(d||'{}');
  require('fs').appendFileSync(${JSON.stringify(path.join(tmp, 'seen-pre.jsonl'))}, JSON.stringify(p)+'\\n');
  if(p.tool==='writeFile'){process.stderr.write('no writes allowed');process.exit(2);}
  process.exit(0);
});`);
const postJs = path.join(tmp, 'post.js');
fs.writeFileSync(postJs, `
let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{
  const p=JSON.parse(d||'{}');
  require('fs').appendFileSync(${JSON.stringify(path.join(tmp, 'seen-post.jsonl'))}, JSON.stringify(p)+'\\n');
  process.exit(0);
});`);
const startJs = path.join(tmp, 'start.js');
fs.writeFileSync(startJs, `process.stdout.write('session is live');`);

const hooksJson = [
  { event: 'PreToolUse', matcher: 'writeFile', command: `node ${preJs}` },
  { event: 'PostToolUse', command: `node ${postJs}` },
  { event: 'SessionStart', command: `node ${startJs}` },
  { event: 'Bogus', command: 'x' },        // unknown event — dropped
  { command: 'no event field' },          // missing event — dropped
  'garbage',                              // non-object — dropped
];
fs.writeFileSync(path.join(root, '.tiermux', 'hooks.json'), JSON.stringify(hooksJson));

async function main(): Promise<void> {
  // --- loading + parsing ---
  const proj = loadProjectHooks(root);
  assert(proj.hooks.length === 3, `project hooks: 3 valid of 6 entries (got ${proj.hooks.length})`);
  assert(!!proj.hash, 'project hooks carry a consent hash');
  assert(proj.hooks[0].matcher === 'writeFile' && proj.hooks[0].event === 'PreToolUse', 'matcher + event parsed');

  // --- matching ---
  const pre = proj.hooks[0];
  const post = proj.hooks[1];
  assert(hookMatches(pre, 'writeFile') && !hookMatches(pre, 'readFile')
    && hookMatches({ event: 'PreToolUse', matcher: 'write*', command: 'x' }, 'writeFile'), 'matcher glob: writeFile / write*');
  assert(hookMatches(post, 'anythingAtAll'), 'no matcher = every tool');
  assert(hookMatches(proj.hooks[2], 'whatever'), 'SessionStart matches unconditionally');

  // --- user hooks via settings (array and JSON-string forms) ---
  g.__tiermuxTestConfig = { hooks: [{ event: 'PreToolUse', command: 'node -v' }] };
  assert(loadUserHooks().length === 1, 'user hooks from settings array');
  g.__tiermuxTestConfig = { hooks: JSON.stringify([{ event: 'SessionStart', command: 'true' }]) };
  assert(loadUserHooks().length === 1 && loadUserHooks()[0].event === 'SessionStart', 'user hooks from JSON string');
  g.__tiermuxTestConfig = {};
  assert(loadUserHooks().length === 0, 'no user hooks by default');

  // --- consent gating: project hooks only when approved ---
  const unapproved = loadApprovedHooks({ projectApproved: false });
  const approved = loadApprovedHooks({ projectApproved: true });
  assert(unapproved.length === 0, 'unapproved project hooks stay inert');
  assert(approved.length === 3, `approved project hooks load (${approved.length})`);

  // --- commandApproval 'never' disables the whole surface ---
  g.__tiermuxTestConfig = { commandApproval: 'never' };
  const off = createHookRunner({ hooks: approved, sessionId: 's1' });
  assert(off === undefined, "commandApproval 'never' → no runner");
  g.__tiermuxTestConfig = {};

  // --- runner behavior ---
  const warnings: string[] = [];
  const runner = createHookRunner({ hooks: approved, sessionId: 's-test', onWarning: (m) => warnings.push(m) })!;
  assert(!!runner, 'runner built with hooks present');

  // PreToolUse on a non-matching tool: the hook does not even fire.
  const denyRead = await runner.preToolUse('readFile', { path: 'a.ts' });
  const preSeenPath = path.join(tmp, 'seen-pre.jsonl');
  assert(denyRead === undefined && !fs.existsSync(preSeenPath),
    'PreToolUse readFile: matcher kept the hook from firing');

  // PreToolUse on writeFile: the hook runs (records its stdin payload), exit 2 → deny reason.
  const denyWrite = await runner.preToolUse('writeFile', { path: 'b.ts', content: 'x' });
  assert(typeof denyWrite === 'string' && denyWrite.includes('no writes allowed'), `PreToolUse writeFile blocked with stderr reason (got ${JSON.stringify(denyWrite)})`);
  const seenPre = fs.readFileSync(preSeenPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert(seenPre.length === 1 && seenPre[0].event === 'PreToolUse' && seenPre[0].tool === 'writeFile'
    && seenPre[0].sessionId === 's-test' && typeof seenPre[0].cwd === 'string',
    'stdin payload carries event/tool/sessionId/cwd');

  // PostToolUse observes and records.
  await runner.postToolUse('readFile', { path: 'a.ts' }, 'file contents');
  const seenPost = fs.readFileSync(path.join(tmp, 'seen-post.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert(seenPost.length === 1 && seenPost[0].event === 'PostToolUse' && seenPost[0].tool === 'readFile',
    'PostToolUse fired with payload');

  // SessionStart returns transcript notices.
  const notices = await runner.sessionStart();
  assert(notices.length === 1 && notices[0].includes('session is live'), `SessionStart notice surfaced (got ${JSON.stringify(notices)})`);

  // --- withToolHooks: deny short-circuits execute; success runs PostToolUse ---
  let execCalls = 0;
  const tools = {
    readFile: { execute: async () => { execCalls++; return 'READ'; } },
    writeFile: { execute: async () => { execCalls++; return 'WROTE'; } },
  } as unknown as ToolSet;
  const wrapped = withToolHooks(tools, runner);
  const readRes = await (wrapped.readFile as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute({}, {});
  assert(readRes === 'READ' && execCalls === 1, 'allowed tool executes normally');
  const writeRes = await (wrapped.writeFile as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute({}, {});
  assert(execCalls === 1 && typeof (writeRes as { error?: string }).error === 'string'
    && (writeRes as { error: string }).error.includes('no writes allowed'),
    'denied tool returns {error} and never executes');
  const postCount = fs.readFileSync(path.join(tmp, 'seen-post.jsonl'), 'utf8').trim().split('\n').length;
  assert(postCount === 2, 'PostToolUse fired for the successful call only');

  // A payload over the cap must stay VALID JSON — the bulky field drops to '[truncated]'
  // rather than slicing the serialization mid-structure (a hook's JSON.parse would break).
  await runner.postToolUse('readFile', { path: 'big.ts', blob: 'z'.repeat(20_000) }, 'ok');
  const bigLine = fs.readFileSync(path.join(tmp, 'seen-post.jsonl'), 'utf8').trim().split('\n').pop()!;
  const bigPayload = JSON.parse(bigLine) as { input?: unknown };
  assert(bigPayload.input === '[truncated]', 'oversized payload stays valid JSON with input truncated');

  // Failing hook (non-zero, non-2) warns but never blocks.
  const badRunner = createHookRunner({
    hooks: [{ event: 'PreToolUse', command: 'false' }], sessionId: 's2', onWarning: (m) => warnings.push(m),
  })!;
  const warnDeny = await badRunner.preToolUse('readFile', {});
  assert(warnDeny === undefined && warnings.some((w) => w.includes('Hook failed')), 'non-zero hook warns, does not block');

  // --- a stopped turn fires no hooks and reports no failures ---
  // The abort path used to spawn one shell per hook per tool call and surface each killed one as
  // "Hook failed", so pressing Stop buried the transcript in warnings (audit 2026-12-22).
  {
    const marker = path.join(tmp, 'aborted-marker.txt');
    const warningsAbort: string[] = [];
    const ctrl = new AbortController();
    ctrl.abort();
    const abortRunner = createHookRunner({
      hooks: [
        { event: 'PreToolUse', command: `node -e "require('fs').appendFileSync(${JSON.stringify(marker)},'x')"` },
        { event: 'PostToolUse', command: `node -e "require('fs').appendFileSync(${JSON.stringify(marker)},'y')"` },
        { event: 'SessionStart', command: `node -e "require('fs').appendFileSync(${JSON.stringify(marker)},'z')"` },
      ],
      sessionId: 's-abort', signal: ctrl.signal, onWarning: (m) => warningsAbort.push(m),
    })!;
    const denyAborted = await abortRunner.preToolUse('readFile', {});
    await abortRunner.postToolUse('readFile', {}, 'RESULT');
    const noticesAborted = await abortRunner.sessionStart();
    assert(denyAborted === undefined && !fs.existsSync(marker), 'an aborted turn spawns no hook shell');
    assert(warningsAbort.length === 0, `an aborted turn reports no hook failures (got ${JSON.stringify(warningsAbort)})`);
    assert(noticesAborted.length === 0, 'an aborted turn surfaces no SessionStart notices');
  }

  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
