/** Structured end-of-turn report, imported by host AND webview (type-only imports here).
 *  TurnTelemetry tokens accumulate across the turn's model calls (COST); ContextTelemetry is the
 *  most recent request's context size against the serving model's window (PRESSURE). */

import type { TaskKind } from '../agent/routing';

/** THE accounting object for one turn — the live status line, footer, ResultCard, and replay
 *  all read these numbers from one place. No component recomputes its own copy. */
export interface TurnTelemetry {
  /** "provider/modelId" of the model that actually served, or "unknown". Always present —
   *  deterministic rendering beats defensive optionality. */
  model: string;
  taskKind: TaskKind;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  thoughts: number;
  failovers: number;
  elapsedMs: number;
}

/** Request/window pressure state for the most recent serving request — NOT turn accounting. */
export interface ContextTelemetry {
  /** Actual context size of the most recent model request (conversation + retained history +
   *  tool output + system prompt, as fitted and sent). */
  contextTokens: number;
  /** The SERVING model's declared context window. */
  contextWindow: number;
  /** Math.floor(contextTokens / contextWindow * 100), precomputed host-side. */
  percent: number;
  // Future: breakdown { system, retained, user, tools }
}

export interface WorkReportChangedFile {
  path: string;
  status: 'A' | 'M' | 'D';
}

export interface WorkReportToolCount {
  name: string;
  count: number;
}

export interface WorkReportData {
  /** Persisted in transcripts — readers switch on this for forward compatibility. */
  version: 1;
  verifyOutcome: 'verified' | 'failed' | 'unverified' | 'changes-only';
  /** Whether a verify command existed for this workspace at all. false ⇒ "unverified" is a
   *  property of the PROJECT, so the UI stays silent. Older transcripts are treated as true. */
  verifyAvailable?: boolean;
  verifyCmd?: string;
  auditOutcome?: 'verified' | 'incomplete';
  /** Per-edit lint gate outcome — present only when a linter actually ran on the changed
   *  files. Persisted for the record; the card stays silent either way (same philosophy as
   *  the verify gate: success is expected, failure is the agent's closing sentence). */
  lintOutcome?: 'passed' | 'failed';
  lintCmd?: string;
  lintRounds?: number;
  /** Independent review-gate verdict — present only when the critic actually ran. Persisted
   *  for the record; the card stays silent either way (same philosophy as the other gates:
   *  success is expected, findings are the agent's closing sentence). */
  reviewOutcome?: 'clean' | 'findings';
  fixRounds: number;
  changedFiles: WorkReportChangedFile[];
  toolTally: WorkReportToolCount[];
  stopReason: string;
  telemetry: TurnTelemetry;
  context?: ContextTelemetry;
  /** The turn's own checkpoint (requestId) — turn-scoped and immutable after the turn ends,
   *  so replay-time changed-file clicks always diff against this turn's baseline. Stamped by
   *  the HOST (chatViewProvider), which owns the requestId; the agent loop leaves it unset. */
  checkpointId?: string;
}

// ── Legacy markdown serialization — only so transcripts persisted before WorkReportData keep
// rendering. Never PARSE it back; emit and strip share one implementation.

/** Marker phrases here are load-bearing: e2e suites key on them ('Unverified'), and the wording
 *  is user-facing copy — change with care. The failed outcome emits NO verify line at all
 *  (2026-09-17) — only its changed-files block. */
export function renderLegacyMarkdown(report: WorkReportData): string {
  const lines: string[] = [];
  const rounds = report.fixRounds;
  if (report.verifyOutcome === 'verified') {
    const rTxt = rounds ? ` (after ${rounds} fix round${rounds === 1 ? '' : 's'})` : '';
    lines.push(`**✅ Verified** — \`${report.verifyCmd}\` passed${rTxt}.`);
  } else if (report.verifyOutcome === 'failed') {
    // SILENT (2026-09-17, user direction) — no line at all. The gate never runs the command
    // before the changes, so a non-zero exit cannot be attributed to this turn; a suite that was
    // already red reads identically (live repro 2026-09-16: a CSS edit on a Laravel repo with 56
    // pre-existing failures). Every wording tried here still landed as "the agent broke it", so
    // the report stops claiming a verdict it cannot support. The agent's closing sentence is
    // where a real failure gets reported; the block below still lists what changed.
    // Superseded: the ❌ badge and the agent-owns-the-recheck "say keep fixing" copy (2026-08-25).
  } else if (report.verifyOutcome === 'changes-only') {
    lines.push('**✅ Changes applied** — your changes are saved to disk.');
  } else if (report.verifyAvailable === false) {
    // No test/build command exists in this workspace for ANY stack. Flagging the turn as
    // untested (and asking for a command) blames the turn for a property of the project, on
    // every single turn — pure noise. State what IS true and stop there.
    lines.push('**\u2705 Changes applied** \u2014 your changes are saved to disk.');
  } else {
    // Every untested mutating turn says so: what IS true (changes saved), why untested, one
    // next step addressed to the AGENT. A command DOES exist here (verifyAvailable !== false).
    // Transcripts persisted before 2026-12-22 stamped the turn's plain finishReason ('stop') into
    // stopReason, so `report.stopReason` was ALWAYS truthy and this copy always claimed the run
    // was cut. Only a real early stop counts.
    const cut = !!report.stopReason && report.stopReason !== 'stop' && report.stopReason !== 'unknown';
    const reason = cut
      ? 'the run ended before the final check could run'
      : report.verifyAvailable
        ? 'the final check didn\'t run this turn'
        : 'this project has no test command I could run';
    const next = cut
      ? 'Ask me to verify the changes and I\'ll run the check myself.'
      : report.verifyAvailable
        ? 'Ask me to verify and I\'ll run it again.'
        : 'Tell me which command tests this project and I\'ll run it from now on.';
    lines.push(`**⚠️ Unverified** — your changes are saved but not tested yet (${reason}). ${next}`);
  }
  if (report.changedFiles.length) {
    const byStatus = (st: WorkReportChangedFile['status']) => report.changedFiles.filter((f) => f.status === st).map((f) => f.path);
    const parts: string[] = [];
    const created = byStatus('A'), modified = byStatus('M'), deleted = byStatus('D');
    if (created.length) parts.push(`created: ${created.join(', ')}`);
    if (modified.length) parts.push(`modified: ${modified.join(', ')}`);
    if (deleted.length) parts.push(`deleted: ${deleted.join(', ')}`);
    // Always present — a structured report may repeat what the prose above already said.
    lines.push(`**Files changed:** ${parts.join('; ')}.`);
  }
  if (report.toolTally.length) {
    const total = report.toolTally.reduce((s, t) => s + t.count, 0);
    const top = report.toolTally.slice(0, 6).map((t) => `${t.name}×${t.count}`).join(', ');
    const more = report.toolTally.length > 6 ? `, +${report.toolTally.length - 6} more` : '';
    lines.push(`**Tools used:** ${total} call${total === 1 ? '' : 's'} — ${top}${more}`);
  }
  return `\n\n---\n${lines.join('\n')}`;
}

/** Remove exactly what renderLegacyMarkdown appended — same input ⇒ same string, so a suffix
 *  match is lossless. Returns `text` unchanged when no report block is present (e.g. legacy
 *  prose that never had one). */
export function stripLegacyMarkdown(text: string, report: WorkReportData): string {
  const md = renderLegacyMarkdown(report);
  return text.endsWith(md) ? text.slice(0, text.length - md.length) : text;
}
