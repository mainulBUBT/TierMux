/** workReport e2e: renderLegacyMarkdown for every verifyOutcome (incl. the marker phrases other
 *  suites key on), the emit/strip round-trip, and WorkReportData shape invariants.
 *  Run: npm run test:e2e:workReport */

import {
  renderLegacyMarkdown,
  stripLegacyMarkdown,
  type WorkReportData,
} from '../src/shared/workReport';

let pass = 0;
let failed = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) { pass++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

function baseReport(over: Partial<WorkReportData>): WorkReportData {
  return {
    version: 1,
    verifyOutcome: 'unverified',
    fixRounds: 0,
    changedFiles: [],
    toolTally: [],
    stopReason: '',
    telemetry: {
      model: 'openrouter/deepseek/deepseek-chat-v3.1',
      taskKind: 'coding',
      inputTokens: 1234,
      outputTokens: 567,
      toolCalls: 7,
      thoughts: 2,
      failovers: 1,
      elapsedMs: 42_500,
    },
    ...over,
  } as WorkReportData;
}

console.log('workReport.e2e');

// ── Outcome rendering ───────────────────────────────────────────────────────────────────
{
  const md = renderLegacyMarkdown(baseReport({
    verifyOutcome: 'verified', verifyCmd: 'npm run build', fixRounds: 1,
  }));
  assert(md.includes('**✅ Verified** — `npm run build` passed (after 1 fix round).'), 'verified line with fix round');
}
{
  // A failed gate says NOTHING (2026-09-17, user direction). The command is never run before the
  // changes, so a non-zero exit cannot be attributed to this turn — a suite that was already red
  // reads identically (live repro 2026-09-16: a CSS edit on a Laravel repo with 56 pre-existing
  // failures). Superseded here: the ❌ badge, the "exit code only" explanation, and the
  // agent-owns-the-recheck "say keep fixing" follow-up (2026-08-25). The agent's own closing
  // sentence reports a real failure; the report block only lists what changed.
  const md = renderLegacyMarkdown(baseReport({ verifyOutcome: 'failed', verifyCmd: 'npm test', fixRounds: 2 }));
  for (const leak of ['❌', 'Verification failed', 'exits non-zero', 'fix round', 'keep fixing', 'npm test']) {
    assert(!md.includes(leak), `failed outcome never mentions ${JSON.stringify(leak)}`);
  }
  const withFiles = renderLegacyMarkdown(baseReport({
    verifyOutcome: 'failed', verifyCmd: 'npm test', fixRounds: 2,
    changedFiles: [{ path: 'x.ts', status: 'M' }],
  }));
  assert(withFiles.includes('modified: x.ts'), 'a failed turn still reports what it changed');
  assert(!/npm test|fix round/.test(withFiles), '…and still says nothing about the gate');
}
{
  const md = renderLegacyMarkdown(baseReport({ verifyOutcome: 'unverified' }));
  assert(md.includes('**⚠️ Unverified**'), 'load-bearing marker: Unverified');
  assert(md.includes('no test command'), 'untested reason present');
}
{
  const md = renderLegacyMarkdown(baseReport({ verifyOutcome: 'unverified', stopReason: 'budget' }));
  assert(md.includes('run ended before the final check'), 'stopReason switches the untested reason');
  assert(!md.includes('quick look'), 'untested copy never asks the user to inspect the work');
}
{
  // Transcripts persisted before 2026-12-22 stamped the turn's plain finishReason ('stop') into
  // stopReason, which made every untested turn claim "the run ended before the final check could
  // run". A normal finish is not a stop (audit 2026-12-22).
  const normal = renderLegacyMarkdown(baseReport({
    verifyOutcome: 'unverified', verifyAvailable: true, stopReason: 'stop',
  }));
  assert(!normal.includes('run ended before the final check'),
    "a normal finish ('stop') never claims the run was cut");
  assert(normal.includes('the final check didn\'t run this turn'),
    'the honest reason is used instead');
}
{
  const md = renderLegacyMarkdown(baseReport({ verifyOutcome: 'changes-only' }));
  assert(md.includes('**✅ Changes applied**'), 'changes-only outcome renders');
}
{
  // No verify command exists for ANY stack in this workspace ⇒ "untested" is a property of the
  // project, not of the turn. Saying so every turn (and asking for a command) is noise, so the
  // report states what IS true and stops. Absent field ⇒ old behavior, for existing transcripts.
  const quiet = renderLegacyMarkdown(baseReport({ verifyOutcome: 'unverified', verifyAvailable: false }));
  assert(!quiet.includes('Unverified') && quiet.includes('**✅ Changes applied**'),
    'unverified + no command available: no untested warning, no request for a command');
  const loud = renderLegacyMarkdown(baseReport({ verifyOutcome: 'unverified', verifyAvailable: true }));
  assert(loud.includes('**⚠️ Unverified**'), 'unverified + a command exists: still says so');
  assert(renderLegacyMarkdown(baseReport({ verifyOutcome: 'unverified' })).includes('**⚠️ Unverified**'),
    'unverified with the field absent (legacy transcript): unchanged');
}

// ── Files grouping (A/M/D → created/modified/deleted wording) ────────────────────────────
{
  const md = renderLegacyMarkdown(baseReport({
    changedFiles: [
      { path: 'new.ts', status: 'A' },
      { path: 'edit.ts', status: 'M' },
      { path: 'old.ts', status: 'D' },
    ],
  }));
  assert(
    md.includes('created: new.ts') && md.includes('modified: edit.ts') && md.includes('deleted: old.ts'),
    'file statuses group by created/modified/deleted',
  );
}

// ── Tool tally: top-6 + overflow ────────────────────────────────────────────────────────
{
  const tally = ['readFile', 'grep', 'writeFile', 'listDir', 'glob', 'bash', 'todoWrite']
    .map((name, i) => ({ name, count: 10 - i }));
  const md = renderLegacyMarkdown(baseReport({ toolTally: tally }));
  assert(md.includes('**Tools used:** 49 calls'), `total calls counted (got: ${md.match(/\*\*Tools used:\*\* [0-9]+ [a-z]+/)?.[0]})`);
  assert(md.includes('+1 more'), 'overflow beyond top-6 noted');
}

// ── Round-trip: emit → append to prose → strip is lossless; re-render is stable ──────────
for (const outcome of ['verified', 'failed', 'unverified', 'changes-only'] as const) {
  const report = baseReport({
    verifyOutcome: outcome,
    verifyCmd: outcome === 'unverified' ? undefined : 'make check',
    changedFiles: [{ path: 'x.ts', status: 'M' }],
    toolTally: [{ name: 'readFile', count: 3 }],
  });
  const prose = 'Done — rewrote the handler.';
  const withMd = prose + renderLegacyMarkdown(report);
  const stripped = stripLegacyMarkdown(withMd, report);
  assert(stripped === prose, `${outcome}: strip removes exactly the emitted block`);
  assert(renderLegacyMarkdown(report) === withMd.slice(prose.length), `${outcome}: re-render is byte-stable`);
  // Legacy transcript WITHOUT a block (old prose only) passes through unchanged.
  assert(stripLegacyMarkdown(prose, report) === prose, `${outcome}: stripping absent block is a no-op`);
}

// ── Shape invariants ────────────────────────────────────────────────────────────────────
{
  const r = baseReport({});
  assert(r.version === 1, 'report is versioned');
  assert(typeof r.telemetry.model === 'string' && r.telemetry.model.includes('/'), 'telemetry.model is "provider/modelId"');
  assert(!('inputTokens' in r), 'no duplicated token fields at the top level (nested under telemetry)');
}

console.log(`\n${pass} passed, ${failed} failed`);
if (failed) process.exit(1);
