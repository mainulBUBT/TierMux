// The agent loop: streamText is the execution engine, this file is the policy around it —
// message conversion, the mode-filtered toolset, toolApproval, repairToolCall, prepareStep
// compaction, stopWhen, and AgentResult assembly. Mechanical recovery only — never
// answer-quality judgment (docs/SIMPLE_CORE_RESET_2026-08-24.md).

import {
  streamText,
  stepCountIs,
  experimental_createSteering,
  type ModelMessage,
  type StepResult,
  type StopCondition,
  type ToolSet,
  type LanguageModel,
} from 'ai';
import type { ChatMessage, ChatContentBlock, ProposedPlan, TodoItem } from '../../shared/types';
import type { AgentOpts, AgentResult, ToolEvent } from '../agent';
import { createRouterProvider } from './routerProvider';
import { buildV3ToolSet } from './tools/v3';
import { runSubagent } from './subagent';
import { getMcpManager } from './tools/mcp/manager';
import { makeRepairViaModelSelfCorrection } from './repair';
import { compactIfNeeded, ageToolOutputs } from './compact';
import { resolveVerifyCommand, runVerifyCommand } from './tools/workspace/verifyCommand';
import { resolveLintCommand, runLintCommand } from './tools/workspace/lintCommand';
import { loadApprovedHooks, createHookRunner, withToolHooks } from '../../hooks/hooks';
import { capMiddle } from './tools/capOutput';
import { resolvePolicy, policyFromSettings } from '../../permissions/policy';
import { recordOutcome, findCatalogModel, peekTopModel } from '../../router/picker';
import { resolveExecutionProfile } from '../executionProfile';
import { composeSystemPrompt } from '../../context/system';
import { gatherPromptContext } from '../../context/promptContext';
import { symbolBudgetForWindow } from '../../context/fileMap';
import { diagLog } from '../../util/diag';
import type { WorkReportData } from '../../shared/workReport';
import { classifyConversation, attachmentKindsFromContent, type TaskKind } from '../routing';
import { contentToString } from '../content';
import { dedupeReads } from './dedupeReads';

/** Near-deterministic tool calls; not 0 — greedy decoding sent a free model into a repetition loop (2026-09-06). */
const TOOL_CALL_TEMPERATURE = 0.2;

/** Profile used until the serving model is known (see currentProfile() in runTurn). */
const FALLBACK_PROFILE = resolveExecutionProfile(undefined);

// Withdrawn on small-window models (schema tax). delegateTask stays — on a small window it is
// how exploration is kept OUT of the context. `skill` goes too: its listing can run ~1k tokens.
// Never a capability tool.
const COORDINATION_TOOLS = ['todoWrite', 'skill'];
/** At/below this window the schema tax stops being affordable. */
const SMALL_WINDOW_MAX = 16_384;

/** Tool output stays verbatim until the transcript passes this share of pruneTarget (~60% of the
 *  window), then the oldest big results are stubbed first. A fixed keep-count forgot a four-file
 *  round-robin on any window (live repros: ask 2026-09-21 ~6 min; agent 2026-09-29 ~7 min). */
const AGING_BUDGET_FRACTION = 0.7;

/** A stuck read turn gets one tool-less continuation — mechanical (the repeat guard's own signal),
 *  never a judgment of the answer. */
const STUCK_WRAPUP = 'You keep re-reading the same files without converging. Stop using tools and answer the user\'s question now from what you have already found — cite path:line and say plainly what you could not confirm.';
/** Plan mode's version: the only closes are tool calls, so the stuck continuation forces a closer
 *  (PLAN_CLOSERS) instead of prose. Probe 2026-09-29: a stuck plan turn ended with no plan, no
 *  text and no continuation — the plan-gap nudge is gated on finish 'stop', and a guard stop
 *  finishes 'tool-calls'. */
const STUCK_PLAN_WRAPUP = 'You keep re-reading the same files without converging. Close this turn with a tool call NOW: exitPlanMode with concrete steps built from the files you have already read (real paths, path:line for each step), or askUser if you are genuinely unsure which reading the user meant. Do not read anything else.';
/** Agent's version stays tool-less: the guard would stop the pass after one step anyway, and the
 *  verify gate skips stuck turns, so an edit made here would ship unverified. */
const STUCK_AGENT_WRAPUP = 'You keep repeating the same tool call without making progress. Stop using tools and report to the user now from what you have already found: what you changed so far (paths), and what is still left to do with the exact path:line for each change. Say plainly what you could not confirm.';
/** Shown when the user skipped an askUser card in agent/ask mode and the turn stopped there. */
const DISMISSED_NOTE = '_Stopped — you skipped the question, so nothing more was done. Reply with how you want to proceed._';
/** Tool-card copy for a call that streamed but never executed (see unexecutedCalls). */
const NOT_RUN_DETAIL = 'Not run — the connection to the model dropped before this call executed.';

/** UI-facing copy of a tool's result (ToolEvent.detail) — the tool card's "View output" body
 *  and the crash-recovery snapshot both read it. Capped separately from what the model sees:
 *  this copy crosses the webview bridge on every call and lives in the DOM all session. */
const UI_DETAIL_CAP = 8_000;
function toolDetail(output: unknown): string | undefined {
  if (output == null) return undefined;
  const text = typeof output === 'string'
    ? output
    : (() => { try { return JSON.stringify(output, null, 2); } catch { return String(output); } })();
  if (!text.trim()) return undefined;
  return text.length > UI_DETAIL_CAP
    ? `${text.slice(0, UI_DETAIL_CAP)}\n\n[… truncated for display — ${text.length - UI_DETAIL_CAP} more characters]`
    : text;
}

// ── Wire-format conversion (OpenAI ChatMessage ↔ AI SDK ModelMessage) ──────────

function blocksToUserContent(content: ChatContentBlock[] | string): string | Array<{ type: 'text'; text: string } | { type: 'file'; data: string; mediaType: string }> {
  if (typeof content === 'string') return content;
  const parts: Array<{ type: 'text'; text: string } | { type: 'file'; data: string; mediaType: string }> = [];
  for (const b of content) {
    if (typeof b === 'string') { parts.push({ type: 'text', text: b }); continue; }
    if (b?.type === 'text' && typeof b.text === 'string') {
      parts.push({ type: 'text', text: b.text });
    } else if (b?.type === 'image_url') {
      const url = (b as { image_url?: { url?: string } }).image_url?.url ?? '';
      if (url.startsWith('data:')) {
        const mediaType = url.slice(5, url.indexOf(';')) || 'image/png';
        parts.push({ type: 'file', data: url, mediaType });
      }
    } else if (b?.type === 'file') {
      // Raw PDF bytes (scanned attachment the webview could not render into pages). Forwarded
      // as an AI SDK file part: a carriesRawPdf provider (Gemini inlineData) delivers them, every
      // other provider swaps the block for an explicit not-delivered note in stripFileBlocks —
      // the model is told what it did NOT get instead of guessing at the file's contents.
      const f = (b as { file?: { file_data?: unknown; mime?: unknown } }).file;
      if (typeof f?.file_data === 'string' && f.file_data.startsWith('data:')) {
        parts.push({ type: 'file', data: f.file_data, mediaType: typeof f.mime === 'string' && f.mime ? f.mime : 'application/pdf' });
      }
    }
  }
  return parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts;
}

/** ModelMessage assistant content is string | parts; narrow once, reuse everywhere. */
function assistantText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Array<{ type?: string; text?: string }>)
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');
}

export function toModelMessages(messages: ChatMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  // toolName lookup for tool messages (the OpenAI wire shape carries only tool_call_id).
  const nameById = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'system') {
      if (typeof m.content === 'string' && m.content) out.push({ role: 'system', content: m.content });
    } else if (m.role === 'user') {
      out.push({ role: 'user', content: blocksToUserContent(m.content ?? '') });
    } else if (m.role === 'assistant') {
      const text = assistantText(m.content);
      const calls = (m.tool_calls ?? []).map((tc) => {
        nameById.set(tc.id, tc.function.name);
        let input: unknown;
        try { input = JSON.parse(tc.function.arguments || '{}'); } catch { input = {}; }
        return { type: 'tool-call' as const, toolCallId: tc.id, toolName: tc.function.name, input };
      });
      const parts: Array<{ type: 'text'; text: string } | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }> = [];
      if (text) parts.push({ type: 'text', text });
      out.push({ role: 'assistant', content: [...parts, ...calls] });
    } else if (m.role === 'tool') {
      const name = nameById.get(m.tool_call_id ?? '') ?? 'tool';
      const value = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      out.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: m.tool_call_id ?? '', toolName: name, output: { type: 'text', value } }] });
    }
  }
  return out;
}

/** ModelMessage[] → ChatMessage[] (for AgentResult.workMessages — the host persists the
 *  OpenAI-wire shape in its session transcripts). */
function toChatMessages(messages: ModelMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      out.push({ role: 'system', content: m.content });
    } else if (m.role === 'user') {
      const text = typeof m.content === 'string' ? m.content : m.content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join('');
      out.push({ role: 'user', content: text });
    } else if (m.role === 'assistant') {
      const text = assistantText(m.content);
      const calls = (Array.isArray(m.content) ? m.content : [])
        .filter((p): p is { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown } => p?.type === 'tool-call')
        .map((p) => ({ id: p.toolCallId, type: 'function' as const, function: { name: p.toolName, arguments: JSON.stringify(p.input ?? {}) } }));
      out.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else if (m.role === 'tool') {
      for (const part of m.content) {
        if (part.type === 'tool-result') {
          const o = part.output as { type?: string; value?: unknown; reason?: unknown } | undefined;
          // A `content` output (text + an image for vision models): history keeps the text and
          // a note — base64 pixels never go into the persisted transcript.
          const value = typeof part.output === 'string' ? part.output
            : o?.type === 'text'
              ? String(o.value ?? '')
              : o?.type === 'execution-denied'
                ? `Tool execution denied by the user${typeof o.reason === 'string' && o.reason ? `: ${o.reason}` : ''}`
                : o?.type === 'content' && Array.isArray(o.value)
                  ? (o.value as Array<{ type?: string; text?: unknown; mediaType?: unknown }>)
                      .map((p) => (p?.type === 'text' ? String(p.text ?? '') : `[${String(p?.mediaType ?? 'file')} shown to the model in that step]`))
                      .join('\n')
                  : JSON.stringify(part.output);
          out.push({ role: 'tool', content: value, tool_call_id: part.toolCallId });
        }
      }
    }
  }
  return out;
}

/** Files this turn touched, derived deterministically from the executed tool calls. A call the
 *  approval policy DENIED is not a change (review 2026-11-25, finding 4): its paired tool result
 *  is the denial sentence toChatMessages writes for an execution-denied output, and counting it
 *  claimed work that never happened — work report "M" badge, verify command, fix rounds. */
function changedFilesFrom(messages: ChatMessage[]): Array<{ path: string; status: 'created' | 'modified' | 'deleted' }> {
  const out: Array<{ path: string; status: 'created' | 'modified' | 'deleted' }> = [];
  const seen = new Set<string>();
  const denied = new Set<string>(
    messages.filter((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.startsWith('Tool execution denied'))
      .map((m) => m.tool_call_id ?? ''),
  );
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.tool_calls) continue;
    for (const tc of m.tool_calls) {
      if (denied.has(tc.id)) continue;
      let input: { path?: string; out?: string } = {};
      try { input = JSON.parse(tc.function.arguments || '{}'); } catch { continue; }
      if (tc.function.name === 'renderImage' && input.out) input = { path: input.out.replace(/\.[A-Za-z0-9]+$/, '') + '.png' };
      if (tc.function.name === 'generateImage' && input.out) input = { path: input.out };
      if (!input.path || seen.has(`${tc.function.name}:${input.path}`)) continue;
      seen.add(`${tc.function.name}:${input.path}`);
      if (tc.function.name === 'editFile') out.push({ path: input.path, status: 'modified' });
      if (tc.function.name === 'writeFile' || tc.function.name === 'renderImage' || tc.function.name === 'generateImage') out.push({ path: input.path, status: 'created' });
      if (tc.function.name === 'deleteFile') out.push({ path: input.path, status: 'deleted' });
    }
  }
  return out;
}

// ── The turn ────────────────────────────────────────────────────────────────────

/** Test seam: when set, the engine uses this scripted LanguageModelV4 instead of the picker.
 *  Production never sets it. */
let modelOverride: LanguageModel | undefined;
export function __setEngineModelForTests(m: LanguageModel | undefined): void {
  modelOverride = m;
}

/** Plan mode's stop condition: stop on an ACCEPTED exitPlanMode result, not on the call.
 *  Stopping on the call ended the turn even when the tool rejected the plan, so the model
 *  never saw the error and the user got a dead turn with no card. Reads the tool's structural
 *  verdict only, never the plan's content. */
const planAccepted: StopCondition<ToolSet> = ({ steps }) =>
  (steps.at(-1)?.toolResults ?? []).some(
    (r) => r.toolName === 'exitPlanMode'
      && !(typeof r.output === 'object' && r.output !== null && 'error' in r.output),
  );

/** Default step cap: a RUNAWAY BACKSTOP, not a working limit (2026-11-12). The 2026-11-11
 *  "no cap" default left the turn unbounded for the one shape the progress guards cannot see —
 *  a fail/succeed/fail alternation (edit lands, test fails, a different edit, …), which clears
 *  the repeat-failure table on every success. 200 is far past any legit single turn; a hit is
 *  invariant 7's resumable pause, so Continue (or auto-Continue) picks it up. The setting still
 *  takes 0 for a truly unlimited turn. */
const DEFAULT_MAX_STEPS = 200;

/** Plan and Ask once wrapped after a fixed 15 reading steps (with a retuned wrap-up prompt and,
 *  for Plan, only the closers). Removed 2026-12-21 at the owner's request: other coding agents do
 *  not impose a mode-specific reading limit, and the artificial step cut off legitimate work. The
 *  200-step runaway cap plus the repeat/stuck guard are the only limits every mode now shares. */

/** Todos this turn declared complete get ONE evidence check, then at most one fix pass — the
 *  same bounded shape as the verify gate, and for the same reason: the user should not have to
 *  re-check the agent's own "done". Only fires on turns that used todoWrite. */
const DEFAULT_AUDIT_TODOS = true;

/** Fix-and-recheck rounds after the verify command fails. `tiermux.agent.verifyFixRounds`
 *  overrides it. 0 disables the retry (the failure is reported as-is), never the gate.
 *  2 → 1 on 2026-09-06: each round is a full model call over the whole transcript, and on free
 *  tiers a second one rarely fixed what the first did not — it just doubled the wait. */
const DEFAULT_VERIFY_FIX_ROUNDS = 1;

/** Fix-and-recheck rounds after the per-edit lint command fails — same bounded shape as the
 *  verify gate's, one notch tighter: a linter's findings are cheaper to fix but also more
 *  often stylistic, so the default stays at one round. `tiermux.agent.lintFixRounds` overrides. */
const DEFAULT_LINT_FIX_ROUNDS = 1;

/** Independent review gate (L3): on by default — `tiermux.agent.reviewGate` disables it.
 *  Fires only on multi-file turns: a one-file edit is usually small enough that the
 *  mechanical gates already cover it, and the critic's cost is justified where a diff
 *  crosses file boundaries. */
const DEFAULT_REVIEW_GATE = true;
const REVIEW_MIN_FILES = 2;

/** Identical failing tool call this many times IN A ROW ⇒ not progressing. Three, not two: one
 *  legitimate retry after a re-read is still a decision; a third identical failure is not. */
const REPEAT_FAILURE_LIMIT = 3;
/** Identical read-only call this many times in a turn ⇒ a loop; the turn pauses. The second and
 *  later copies never re-run — the cached result comes back with a note. Live repro 2026-09-06:
 *  grep "distance" 15×, readFile of the same file 8×, three minutes, no answer. */
const REPEAT_READ_LIMIT = 4;

/** True when a tool RESULT is a failure — either the SDK's tool-error state or the v3
 *  contract's `{ error }` return, which the SDK reports as an ordinary json result. */
function isFailureOutput(output: unknown): boolean {
  if (typeof output !== 'object' || output === null) return false;
  const o = output as { type?: unknown; value?: unknown };
  if (o.type === 'error-text' || o.type === 'error-json') return true;
  const v = o.type === 'json' || o.type === 'text' ? o.value : output;
  return typeof v === 'object' && v !== null && 'error' in (v as Record<string, unknown>);
}

/** Tool calls of a FINISHED step that got neither a result nor an error part, so nothing will ever
 *  settle them. Repro (readLoop 3d, ai 7.0.181): a step whose stream ended without its completion
 *  signal (`finishReason: 'interrupted'`) keeps the tool calls it had streamed, but the SDK does not
 *  execute them. Structural — a missing outcome — never a judgment about the call. */
function unexecutedCalls(step: StepResult<ToolSet>): Array<{ toolCallId: string; toolName: string; input: unknown }> {
  const settled = new Set<string>();
  for (const p of step.content as Array<Record<string, unknown>>) {
    if (p.type === 'tool-error' && typeof p.toolCallId === 'string') settled.add(p.toolCallId);
    // An approval-policy DENIAL settles its call too. There is no 'tool-output-denied' content
    // part: the verdict rides on a 'tool-approval-response' part with `approved: false` and the id
    // nested in `toolCall` (raw dump 2026-11-25). Without this the denial was misreported as a
    // dropped connection and its result orphaned in the transcript.
    if (p.type === 'tool-approval-response' && p.approved === false) {
      const id = (p.toolCall as { toolCallId?: unknown } | undefined)?.toolCallId;
      if (typeof id === 'string') settled.add(id);
    }
  }
  for (const tr of step.toolResults ?? []) settled.add(tr.toolCallId);
  return (step.toolCalls ?? []).filter((tc) => !settled.has(tc.toolCallId));
}

/** Calls the approval policy DENIED this step, with the policy's reason when it gave one. */
function deniedCalls(step: StepResult<ToolSet>): Array<{ toolCallId: string; toolName: string; input: unknown; reason?: string }> {
  return (step.content as Array<Record<string, unknown>>)
    .filter((p) => p.type === 'tool-approval-response' && p.approved === false)
    .map((p) => {
      const tc = p.toolCall as { toolCallId?: unknown; toolName?: unknown; input?: unknown } | undefined;
      const reason = typeof p.reason === 'string' && p.reason.trim() ? p.reason.trim() : undefined;
      return {
        toolCallId: typeof tc?.toolCallId === 'string' ? tc.toolCallId : '',
        toolName: typeof tc?.toolName === 'string' ? tc.toolName : 'unknown',
        input: tc?.input,
        ...(reason ? { reason } : {}),
      };
    })
    .filter((d) => d.toolCallId !== '');
}

/** A step's response messages for the transcript, minus its unexecuted calls. A call with no result
 *  must not reach the next model call — providers reject an assistant tool call that nothing
 *  answers — and must not count as work (changedFilesFrom reads tool calls). An assistant message
 *  left with no parts goes too. */
function stepMessages(step: StepResult<ToolSet>): ModelMessage[] {
  const dropped = new Set(unexecutedCalls(step).map((tc) => tc.toolCallId));
  if (dropped.size === 0) return [...step.response.messages];
  const out: ModelMessage[] = [];
  for (const m of step.response.messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) { out.push(m); continue; }
    const content = m.content.filter((p) => !(p.type === 'tool-call' && dropped.has(p.toolCallId)));
    if (content.length > 0) out.push({ ...m, content });
  }
  return out;
}

export async function runTurn(_router: unknown, opts: AgentOpts): Promise<AgentResult> {
  // Turn-start facts: if signalAborted=true here, no model request can ever run this turn.
  diagLog('engine.start', `mode=${opts.mode} msgs=${opts.messages?.length ?? 0} signalAborted=${opts.abortSignal?.aborted ?? 'none'} requestId=${opts.requestId ?? '-'}`);
  // diagTrace anchor: every stage below logs elapsed ms from here.
  const turnT0 = Date.now();
  /** diagTrace: prepareStep timestamps so onStepEnd can log each step's wall-clock — the one
   *  number that localizes a slow turn (model step vs tool execution is the next split). */
  const stepStartAt = new Map<number, number>();
  // WorkReportData.telemetry — accumulated across EVERY model call this turn makes
  // (continuations and verify-fix rounds included).
  let usageIn = 0;
  let usageOut = 0;
  let lastContextTokens = 0;
  let failovers = 0;
  /** 1 for the initial pass, 2 for the one continuation — forwarded with each usage event so the
   *  host can label which pass a model answered in. Mechanical: set in runPass, never judged. */
  let turnPass = 0;
  const modelMessages = toModelMessages(opts.messages);
  // Classified here, once per turn — the picker sees no messages and would route everything as chat.
  // Mode wins when it narrows the turn: plan turns use the `plan` table (unless visual input needs
  // a vision model), and ask turns never fall through to `agent`/`coding` (keeping debug/longContext/
  // vision/trivial intact so bug questions and large pastes still route properly).
  const userTurns = opts.messages.filter((m) => m.role === 'user');
  const latestUserContent = userTurns[userTurns.length - 1]?.content;
  const latestKinds = latestUserContent !== undefined ? attachmentKindsFromContent(latestUserContent) : [];
  const hasVisual = latestKinds.some((k) => k === 'image' || k === 'pdf');
  const classifiedKind: TaskKind = classifyConversation(
    userTurns.map((m) => contentToString(m.content)),
    {
      mentions: opts.mentionCount,
      auto: !opts.pinnedModel || opts.pinnedModel === 'auto',
      attachmentKinds: latestKinds,
      attachments: latestKinds.length,
    },
  ).kind;
  const modeAwareKind: TaskKind = !hasVisual && opts.mode === 'plan'
    ? 'plan'
    : !hasVisual && opts.mode === 'ask' && (classifiedKind === 'agent' || classifiedKind === 'coding')
      ? 'chat'
      : classifiedKind;
  const taskKind: TaskKind = (opts.taskKind as TaskKind | undefined) ?? modeAwareKind;
  diagLog('engine.taskKind', taskKind);
  // exitPlanMode's validated structure; the host renders the plan card from it. Last call wins.
  let proposedPlan: ProposedPlan | undefined;
  /** The signature that tripped REPEAT_FAILURE_LIMIT or REPEAT_READ_LIMIT — the stop condition's trigger. */
  let stuckSignature: string | undefined;
  /** The user skipped an askUser card (agent/ask). A skip is a "no": the turn ends on that step
   *  and no continuation pass runs — "proceed with the safest approach" read as consent and the
   *  agent went on to edit (live report 2026-09-29). Plan mode keeps its re-ask/assumption rule. */
  let askDismissed = false;
  const userDismissed: StopCondition<ToolSet> = () => askDismissed;
  /** The task list as it stands: inherited on a Continue, replaced by each todoWrite. Drives
   *  the audit gate and the caller's remaining-items note. */
  let lastTodos: TodoItem[] | undefined = opts.todos;
  const deduped = dedupeReads(buildV3ToolSet(opts.mode, {
    abortSignal: opts.abortSignal,
    sessionId: opts.sessionId,
    requestId: opts.requestId,
    onTodos: (todos) => { lastTodos = todos; opts.onTodos(todos); },
    currentTodos: () => lastTodos,
    onBeforeWrite: opts.onBeforeWrite,
    onAskUser: async (questions) => {
      const result = await opts.onAskUser(questions);
      if (opts.mode !== 'plan' && result.status !== 'cancelled' && !result.answers.some((x) => x?.trim())) askDismissed = true;
      return result;
    },
    onPlanProposed: (plan) => { proposedPlan = plan; },
    skills: opts.skills,
    onToolOutput: opts.onToolOutput,
    // Call-time vision probe for browserVerify's screenshot gate. `served` (declared below,
    // updated by onModelSelected) is the model that LAST settled a step — failover can switch
    // models mid-session, so the gate must read the live one, not a session-start snapshot.
    visionCapable: () => {
      if (!served.platform || !served.model) return false;
      try { return findCatalogModel(served.platform, served.model)?.supportsVision === true; } catch { return false; }
    },
  }) as ToolSet, (sig, count) => {
    if (count >= REPEAT_READ_LIMIT && !stuckSignature) {
      stuckSignature = sig;
      diagLog('engine.stuck', `${sig.slice(0, 80)} repeated ${count}× — stopping the turn (resumable)`);
    }
  }, opts.readCache);

  // Hooks wrap OUTSIDE dedupeReads: a hook-denied call must not be served from the read cache,
  // and PostToolUse observes every real execution. Consent-gated project hooks + always-trusted
  // user hooks; commandApproval:'never' disables the whole surface inside createHookRunner.
  const hookRunner = createHookRunner({
    hooks: loadApprovedHooks({ projectApproved: opts.hooksApproved === true }),
    sessionId: opts.sessionId,
    signal: opts.abortSignal,
    onWarning: opts.onWarning,
  });
  const tools: ToolSet = hookRunner ? withToolHooks(deduped, hookRunner) : deduped;

  const model: LanguageModel = modelOverride ?? createRouterProvider({
    effort: opts.effort,
    taskKind,
    pinnedModel: opts.pinnedModel,
    sessionId: opts.sessionId,
    excludeModels: opts.excludeModels,
    requireTools: true, // the engine always offers tools — non-tool models would deflect
    // Attachment capability from the SAME kinds that produced the taskKind above. A scanned PDF
    // reaches here as `image` kinds (the webview renders page images), so a surviving `pdf`
    // means a raw file block, which only a carriesRawPdf provider forwards.
    requireVision: latestKinds.some((k) => k === 'image' || k === 'pdf'),
    requireRawPdf: latestKinds.includes('pdf'),
    preferRawPdf: modelMessages.slice(0, -1).some((m) => m.role === 'user' && Array.isArray(m.content)
      && m.content.some((p) => p.type === 'file' && p.mediaType === 'application/pdf')),
    onFailover: (...args: Parameters<NonNullable<typeof opts.onFailover>>) => {
      failovers++;
      opts.onFailover?.(...args);
    },
    onCapacityWait: (seconds) => opts.onStep('thinking', `Free models are busy — retrying in ${seconds}s…`),
    onSelectionRationale: opts.onSelectionRationale,
    onModelSelected: (platform, mdl, runtimeName) => {
      served = { platform, model: mdl, runtimeName };
      opts.onModel(platform, mdl, runtimeName);
      // Fires when the candidate's response SETTLES (routerProvider's reportServed), not at
      // pick time.
      diagLog('engine.served', `${Date.now() - turnT0}ms into the turn — ${platform}::${mdl} reported as the serving model`);
    },
    // Accumulate here as well as forwarding: the host's sink is session-wide accounting, the
    // work report needs this turn's.
    onUsage: (info) => {
      usageIn += info.inputTokens || 0;
      usageOut += info.outputTokens || 0;
      lastContextTokens = info.inputTokens || lastContextTokens;
      opts.usageSink?.({ inputTokens: info.inputTokens, outputTokens: info.outputTokens, contextTokens: info.inputTokens, model: info.model, pass: turnPass });
      opts.onTokens?.(usageOut);
    },
  });

  const { repair } = makeRepairViaModelSelfCorrection({ model, signal: opts.abortSignal });
  const policy = policyFromSettings(opts.autoApprove ?? false, opts.mode, opts.sessionId);
  const toolEvents: ToolEvent[] = [];
  let reasoningText = '';
  // ── Turn-level stop bookkeeping. Both facts are wire-level (a step count; identical bytes
  // in / error out N times), not answer judgment. Without them a cut turn and a finished turn
  // looked identical: no `paused`, no Continue button.
  // 0 means "no limit" (documented in package.json) — Math.max(1, 0) used to silently invert
  // that into the most restrictive setting (stop after step 1) instead of turning the cap off.
  const rawMaxSteps = opts.maxStepsPerTurn ?? DEFAULT_MAX_STEPS;
  const maxSteps = rawMaxSteps === 0 ? Infinity : Math.max(1, rawMaxSteps);
  /** Set when the step cap cut the turn while the model was still calling tools. */
  let hitStepCap = false;
  /** `toolName+input` → consecutive failure count, turn-scoped across continuation passes. */
  const failureCounts = new Map<string, number>();
  const notMakingProgress: StopCondition<ToolSet> = () => stuckSignature !== undefined;
  // ai v7 consumeStream() RESOLVES on stream errors (they go to its onError option) — the
  // try/catch below never sees provider failures; captured here for the post-pass guard.
  let streamError: string | undefined;
  /** The provider's completion signal never arrived — ai >= 7.0.149 `finishReason: 'interrupted'`
   *  (the stream closed cleanly before its finish frame; readSseStream does not throw on EOF). What
   *  streamed is a prefix, so the turn takes the same resumable provider pause as a mid-turn failure:
   *  nothing is continued, verified or folded onto it. Test: readLoop 3d. */
  let interrupted = false;
  /** A continuation pass that dies on the wire never reaches onEnd: its finished steps — edits
   *  included — join the transcript here instead of vanishing (the pass-1 path does the same
   *  after its catch). After a clean pass onEnd already emptied unsettledWork, so this is a no-op. */
  const settleUnsettled = (): void => {
    // A steer delivered into a step that never completed would otherwise vanish (review
    // 2026-11-25, finding 1): steeredForStep is folded only by onStepEnd/onEnd, and neither runs
    // when the step's stream errors — the user's message is already echoed in the webview.
    for (const msgs of steeredForStep.values()) outcome.responseMessages.push(...msgs);
    steeredForStep.clear();
    outcome.responseMessages.push(...unsettledWork);
    unsettledWork = [];
  };
  /** consumeStream() RESOLVES on stream errors, so a continuation pass that dies on the wire
   *  is invisible unless this option catches it. It also marks the turn provider-cut (2026-11-24):
   *  a nudge pass that dies used to leave pass 1's EMPTY reply shipping as a finished turn — the
   *  same silent-empty shape the pass-1 stream-error guard below exists for. Test: close-loop. */
  const passError = (tag: string) => (error: unknown) => {
    streamError = error instanceof Error ? error.message : String(error);
    diagLog(`engine.${tag}StreamError`, streamError.slice(0, 160));
  };
  // True while the current step has streamed reply text but no tool call yet (see onChunk).
  let narrationSinceToolCall = false;
  /** Finished steps of the running pass. onEnd never fires when the stream errors, so without this
   *  a provider failure lost the whole transcript and Continue re-read everything from scratch
   *  (agentBench 2026-11-04: tools=24, steps=0). */
  let unsettledWork: ModelMessage[] = [];
  // Armed for the plan-gap continuation only: step 0 must close the turn with a tool call
  // (toolChoice 'required' + PLAN_CLOSERS). Does not pin WHICH closer — pinning exitPlanMode
  // forced a plan out of a hesitating model (2026-09-01); askUser is the other legitimate close.
  let forcePlanToolOnNextStep = false;
  // Armed for a tool-less close (Ask silent close, or Agent/Ask stuck wrap-up): step 0 must
  // answer in prose (toolChoice 'none').
  let forceAnswerOnNextStep = false;
  /** The only two tool calls that close a plan-mode turn. askUser does not stop the turn — its
   *  answer comes back and the loop continues. */
  const PLAN_CLOSERS = ['exitPlanMode', 'askUser'];

  let outcome: { finishReason: string; text: string; responseMessages: ModelMessage[] } = {
    finishReason: 'unknown', text: '', responseMessages: [],
  };
  // Which model actually served the turn — surfaced in AgentResult so the host's per-bubble
  // footer shows the real model (failover can switch it mid-turn; the LAST server wins).
  let served: { platform?: string; model?: string; runtimeName?: string } = {};
  /** diagTrace: when the first content delta arrived (TTFT). */
  let firstDeltaAt: number | undefined;

  // Auto's step 0 has no serving model yet. Compacting it against FALLBACK_PROFILE's 32k pruned
  // a long session's history before a 1M-window model ever saw it, and the prune is sticky for
  // the turn (compact.ts) — so budget step 0 against the model the picker is about to try.
  const autoHead = !modelOverride && (!opts.pinnedModel || opts.pinnedModel === 'auto')
    ? await peekTopModel(taskKind)
    : undefined;

  /** Serving model's ExecutionProfile, resolved per step. onModelSelected fires at step END,
   *  so step 0 falls back (pinned model → explicit lookup; Auto → the picker's head; else
   *  FALLBACK_PROFILE). */
  const currentProfile = () => {
    let meta = served.platform && served.model
      ? findCatalogModel(served.platform, served.model)
      : undefined;
    if (!meta && opts.pinnedModel?.includes('::')) {
      const [platform, ...rest] = opts.pinnedModel.split('::');
      meta = findCatalogModel(platform, rest.join('::'));
    }
    meta ??= autoHead;
    return meta ? resolveExecutionProfile(meta) : FALLBACK_PROFILE;
  };

  // System prompt + context gathered ONCE per turn: both passes share the identical prefix
  // (provider prompt-cache friendly) and the async reads never happen per-pass. The symbol
  // sketch's budget comes from the turn's model class (autoHead = the picker's head; a pin
  // resolves its own window below in currentProfile, but the sketch is composed pre-turn).
  const sessionFilesBlock = await opts.sessionFiles?.().catch(() => undefined);
  const symbolBudget = opts.mode === 'agent' || opts.mode === 'ask'
    ? symbolBudgetForWindow(autoHead?.contextWindow)
    : undefined;
  const system = composeSystemPrompt(opts.mode, await gatherPromptContext(symbolBudget), opts.todos,
    opts.mode === 'agent' ? getMcpManager()?.instructions() : undefined)
    + (sessionFilesBlock ? `\n\n${sessionFilesBlock}` : '');
  // ── Steering (ai v7): a message the user sends while the turn is running joins the model's input
  // at the next step boundary instead of waiting for the whole turn (200 steps can be minutes).
  // One steering object per pass; between passes and after the turn `steer` resolves false, and
  // the host queues the message exactly as before. Text only — the host never steers a message
  // that carries attachments or a mode change. Test: close-loop.
  let steering: ReturnType<typeof experimental_createSteering> | undefined;
  let steerAnnounced = false;
  /** Steered messages keyed by the step whose model call received them, so each lands in the
   *  transcript right before the reply it shaped. StepResult.experimental_steeringMessages is
   *  NOT usable for that: the SDK lists a delivered message on every step, earlier ones included,
   *  which put it in front of step 1 (close-loop). Cleared at each pass start — a pass that ended
   *  has already folded its own. */
  const steeredForStep = new Map<number, ModelMessage[]>();
  // Remake-consumed steers: delivered into the step already in flight at steer time (interrupt
  // retry) — no later step acknowledges them structurally.
  const remadeSteerSteps = new Set<number>();
  let stepsStartedThisPass = 0;
  /** Delivered-but-unconsumed steers (pass ended before their step) — captured in onEnd. */
  let unconsumedSteer: ModelMessage[] = [];
  /** Texts pulled back while their steer was pending — next prepareStep drops them. */
  const cancelledSteer: string[] = [];
  const cancelSteer = (text: string): void => { cancelledSteer.push(text); };
  const userMsgText = (m: ModelMessage): string | undefined => {
    if (m.role !== 'user') return undefined;
    const c = (m as { content?: unknown }).content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.filter((p) => (p as { type?: string }).type === 'text').map((p) => (p as { text?: string }).text ?? '').join('');
    return undefined;
  };
  const steeredBefore = (step: StepResult<ToolSet>): ModelMessage[] => steeredForStep.get(step.stepNumber) ?? [];
  const steer = async (text: string): Promise<boolean> => {
    const s = steering;
    if (!s) return false;
    // interrupt: remake a no-output call at once instead of waiting out TTFT (live repro
    // 2026-12-12: steer sat queued through thinking). Running tools are never interrupted.
    // Remake check uses the in-flight step at CALL time — the outcome resolves only after the
    // retry's prepareStep has already bumped the counter.
    const inFlightAtSteer = stepsStartedThisPass - 1;
    const outcome = await s.steer(text, { interrupt: true });
    if (outcome.type !== 'delivered') return false;
    steeredForStep.set(outcome.stepNumber, [...(steeredForStep.get(outcome.stepNumber) ?? []), outcome.message]);
    if (outcome.stepNumber === inFlightAtSteer) remadeSteerSteps.add(outcome.stepNumber);
    return true;
  };
  const runPass = (messages: ModelMessage[]) => {
    turnPass++;
    steeredForStep.clear();
    remadeSteerSteps.clear();
    stepsStartedThisPass = 0;
    // Per-PASS state, reset here so onChunk can close over it. Leaking it across passes fired
    // a second onRetractDraft for an already-retracted draft (exitPlanMode.e2e plan-gap case).
    narrationSinceToolCall = false;
    unsettledWork = [];
    // The onStep seam (host → webview status label) was wired end-to-end but never fired, so
    // the status line sat on the send-time activity verb for the whole turn. A pass that
    // follows tool results is synthesizing; the first pass is thinking. The phase string is
    // the host's ('thinking' | 'synthesizing'); the label is what the webview shows.
    opts.onStep(
      toolEvents.length ? 'synthesizing' : 'thinking',
      turnPass > 1 ? `Continuing (pass ${turnPass})…` : toolEvents.length ? 'Writing the reply…' : 'Thinking…',
    );
    const passSteering = experimental_createSteering();
    steering = passSteering;
    const result = streamText({
      model,
      instructions: system, // `system` is deprecated in ai v7 — same prompt position, new name
      messages,
      tools,
      temperature: TOOL_CALL_TEMPERATURE,

      toolApproval: ({ toolCall }) =>
        resolvePolicy({ toolName: toolCall.toolName, input: toolCall.input }, policy, async (req) => {
          if (!opts.onPermissionAsk) return 'deny';
          // Mutating INPUT passed through so the host's isDangerous(command) gate can fire and
          // the approval card renders the real command/paths, not a bare "Allow X?".
          const input = (req.input ?? {}) as { command?: string; path?: string };
          const verdict = await opts.onPermissionAsk({
            title: `Allow ${req.tool}?`,
            toolName: req.tool,
            ...(input.command ? { command: input.command } : {}),
            ...(input.path ? { pattern: input.path } : {}),
          });
          return verdict === 'once' ? 'allow' : verdict === 'always' ? 'allow-always' : 'deny';
        }),

      repairToolCall: repair,
      prepareStep: ({ messages, stepNumber }) => {
        stepStartAt.set(stepNumber, Date.now());
        stepsStartedThisPass++;
        const profile = currentProfile();
        const offer = profile.contextWindow <= SMALL_WINDOW_MAX
          ? Object.keys(tools).filter((t) => !COORDINATION_TOOLS.includes(t))
          : undefined;
        const forcePlan = forcePlanToolOnNextStep && stepNumber === 0;
        const forceAnswer = forceAnswerOnNextStep && stepNumber === 0;
        // Age FIRST (every step, against the aging budget), then compact against the aged transcript.
        // tiermux.agent.toolCompaction sets only the aging threshold: 'off', 'light' (2,000
        // chars), 'aggressive' (800). Unknown values → light.
        const compactionMode = opts.toolCompaction ?? 'light';
        const aging = compactionMode === 'off'
          ? { stubbedChars: 0 as number, messages: undefined as ModelMessage[] | undefined }
          : ageToolOutputs(messages, compactionMode === 'aggressive' ? 800 : 2_000, undefined, Math.floor(profile.pruneTarget * AGING_BUDGET_FRACTION));
        if (aging.stubbedChars > 0) {
          diagLog('engine.ageToolOutputs', `${aging.stubbedChars.toLocaleString()} chars of earlier tool output elided before step ${stepNumber}`);
        }
        const compaction = compactIfNeeded(aging.messages ?? messages, profile.pruneTarget);
        const stepMessages = compaction.messages ?? aging.messages;
        let baseMessages: ModelMessage[] = stepMessages ?? messages;
        // Pulled-back steers are dropped here; the SDK then resolves them not-delivered.
        let filteredSteer = false;
        if (cancelledSteer.length) {
          const counts = new Map<string, number>();
          for (const t of cancelledSteer) counts.set(t, (counts.get(t) ?? 0) + 1);
          let pending = cancelledSteer.length;
          cancelledSteer.length = 0;
          // NEWEST first. The forward filter decremented the count on the FIRST message with the
          // same text, so a user who sent the identical steer twice lost the copy the model had
          // already acted on and kept the pulled-back one — the question vanished from the
          // transcript the model sees (audit 2026-12-22).
          const before = baseMessages.length;
          const drop = new Set<number>();
          for (let i = baseMessages.length - 1; i >= 0 && pending > 0; i--) {
            const tx = userMsgText(baseMessages[i]);
            const n = tx !== undefined ? counts.get(tx) ?? 0 : 0;
            if (n > 0) { counts.set(tx as string, n - 1); drop.add(i); pending--; }
          }
          if (drop.size) baseMessages = baseMessages.filter((_, i) => !drop.has(i));
          filteredSteer = baseMessages.length !== before;
        }
        return {
          ...(stepMessages || filteredSteer ? { messages: baseMessages } : {}),
          ...(forceAnswer ? { activeTools: [], toolChoice: 'none' as const } : {}),
          // forcePlan's activeTools wins over the small-window offer: on this one step the turn
          // has to close, and every tool outside PLAN_CLOSERS is a way not to.
          ...(forcePlan
            ? { activeTools: PLAN_CLOSERS, toolChoice: 'required' as const }
            : !forceAnswer && offer ? { activeTools: offer } : {}),
        };
      },
      // planAccepted: an accepted plan is the end of a plan-mode turn — a further step could
      // only narrate it a second time under the card. notMakingProgress reads the counter
      // onStepEnd fills below. Both are StopConditions, not aborts: the SDK finishes the step
      // cleanly and the turn returns paused/resumable like the step cap does.
      stopWhen: [stepCountIs(maxSteps), planAccepted, notMakingProgress, userDismissed],
      abortSignal: opts.abortSignal,
      maxRetries: 1,
      experimental_steering: passSteering,
      // SDK warnings (a deprecated option, a setting the provider ignored) go to the diag trace
      // instead of the SDK's global logger, which the extension host never surfaces.
      onWarning: ({ warnings, provider, model }) => {
        for (const w of warnings) diagLog('engine.sdkWarning', `${provider ?? '?'}/${model ?? '?'} ${JSON.stringify(w)}`.slice(0, 240));
      },

      onChunk: ({ chunk }) => {
        // First streamed delta of the pass — the TTFT number (diagTrace). Logged once per pass.
        if (firstDeltaAt == null && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call')) {
          firstDeltaAt = Date.now();
          diagLog('engine.ttft', `${firstDeltaAt - turnT0}ms to first delta (${chunk.type})`);
        }
        if (chunk.type === 'text-delta') {
          narrationSinceToolCall = true;
          opts.onChunk(chunk.text);
        } else if (chunk.type === 'reasoning-delta') {
          reasoningText += chunk.text;
          opts.onReasoning(chunk.text);
        } else if (chunk.type === 'tool-call' && narrationSinceToolCall) {
          // Text streamed in the same step just before a tool call is planning narration, not
          // the reply — retract the live draft so the webview re-routes it to Chain-of-Thought.
          narrationSinceToolCall = false;
          opts.onRetractDraft?.();
        }
      },

      onStepEnd: (step) => {
        unsettledWork.push(...steeredBefore(step), ...stepMessages(step));
        // Per-step wall-clock (diagTrace): the split that localizes a slow turn — this one
        // number per step, plus rp.ttft's per-candidate first-chunk times in routerProvider.
        const started = stepStartAt.get(step.stepNumber);
        if (started !== undefined) {
          // Model-vs-tool split (ai v7 StepResult.performance) — the number that says whether a slow
          // step was the provider's or ours. Read-only observability; nothing routes on it.
          const toolMs = Object.values(step.performance.toolExecutionMs).reduce((a, b) => a + b, 0);
          diagLog('engine.step', `step ${step.stepNumber} took ${Date.now() - started}ms`
            + ` (model ${Math.round(step.performance.responseTimeMs)}ms, tools ${Math.round(toolMs)}ms; `
            + `${(step.toolCalls?.length ?? 0)} tool call${(step.toolCalls?.length ?? 0) === 1 ? '' : 's'}, ${Date.now() - turnT0}ms into the turn)`);
        }
        for (const tc of step.toolCalls ?? []) {
          const ev: ToolEvent = { toolCallId: tc.toolCallId, name: tc.toolName, args: tc.input, state: 'running' };
          toolEvents.push(ev);
          opts.onTool(ev);
        }
        const errorParts = (step.content as Array<
          { type?: string; toolCallId?: string; toolName?: string; input?: unknown; error?: unknown }
        >).filter((p) => p.type === 'tool-error' && p.toolCallId);
        const failed = new Set(errorParts.map((p) => p.toolName).filter((n): n is string => !!n));
        for (const ep of errorParts) {
          // A 'tool-error' part (e.g. args the SDK couldn't repair, see repair.ts) never appears
          // in step.toolResults — the SDK excludes it there — so without this its 'running' event
          // (posted above, from step.toolCalls) never gets a matching 'done'/'error', and the
          // webview's step card is stuck showing a spinner forever even though the turn finishes
          // and ships an answer (repro 2026-09-19: a malformed runCommand call left "Running …"
          // frozen while later steps and the final answer rendered normally).
          const ev: ToolEvent = {
            toolCallId: ep.toolCallId as string,
            name: ep.toolName ?? 'unknown',
            args: ep.input,
            state: 'error',
            detail: toolDetail(ep.error instanceof Error ? ep.error.message : ep.error),
          };
          toolEvents.push(ev);
          opts.onTool(ev);
        }
        for (const tr of step.toolResults ?? []) {
          const isFailed = failed.has(tr.toolName);
          const ev: ToolEvent = {
            toolCallId: tr.toolCallId,
            name: tr.toolName,
            args: tr.input,
            state: isFailed ? 'error' : 'done',
            detail: toolDetail(tr.output),
          };
          toolEvents.push(ev);
          opts.onTool(ev);

          // No-progress counting: identical bytes in + error out, REPEAT_FAILURE_LIMIT times IN A
          // ROW; the tool's reason is never read. ANY success clears the WHOLE table (foundation
          // 27b). A fail/succeed/fail alternation never trips this — the step cap is the backstop.
          const signature = `${tr.toolName}:${JSON.stringify(tr.input ?? null)}`;
          if (!isFailed && !isFailureOutput(tr.output)) {
            failureCounts.clear();
            continue;
          }
          const n = (failureCounts.get(signature) ?? 0) + 1;
          failureCounts.set(signature, n);
          if (n >= REPEAT_FAILURE_LIMIT && !stuckSignature) {
            stuckSignature = signature;
            diagLog('engine.stuck', `${tr.toolName} failed ${n}× with identical input — stopping the turn (resumable)`);
          }
        }
        // Denied calls get their terminal event here, with the policy's reason — before
        // 2026-11-25 they spun forever, and the unexecutedCalls fallback below mislabeled them.
        for (const dc of deniedCalls(step)) {
          const ev: ToolEvent = { toolCallId: dc.toolCallId, name: dc.toolName, args: dc.input, state: 'error', detail: `Denied — not approved to run.${dc.reason ? ` (${dc.reason})` : ''}` };
          toolEvents.push(ev);
          opts.onTool(ev);
        }
        // Calls that streamed but never executed (a step cut before its completion signal) get their
        // terminal event here — see unexecutedCalls. Without it the 'running' event posted above
        // never gets a match and the step card spins forever.
        for (const tc of unexecutedCalls(step)) {
          const ev: ToolEvent = { toolCallId: tc.toolCallId, name: tc.toolName, args: tc.input, state: 'error', detail: NOT_RUN_DETAIL };
          toolEvents.push(ev);
          opts.onTool(ev);
        }
      },

      onError: ({ error }) => {
        // streamText's onError does NOT fire for MID-STREAM model failures in ai v7 (the real
        // capture for those is consumeStream's onError below) — but it IS where a doStream
        // SETUP rejection lands, e.g. resolveCandidates' "Pinned model X could not run: …".
        // That error used to be only diagLogged and the turn shipped as an empty 'unknown'
        // "success" (repro 2026-09-05 22:50, pinned Experiential Labs/qwen3.8-27b,
        // supportsTools=false → silent "No model request completed this turn" bubble). Capture
        // it into streamError so the existing post-pass guard fails the turn with the reason.
        streamError = error instanceof Error ? error.message : String(error);
        diagLog('engine.error', streamError.slice(0, 160));
      },

      onEnd: ({ steps, finishReason }) => {
        unsettledWork = [];
        // V4 finishReason is an OBJECT ({unified, raw}) — String() gave "[object Object]" and
        // silently disabled every finish-based recovery. Use the unified string.
        const fr = typeof finishReason === 'string'
          ? finishReason
          : ((finishReason as { unified?: string } | undefined)?.unified ?? 'unknown');
        if (fr === 'interrupted') interrupted = true;
        // Last NON-empty step text, not steps.at(-1): a reasoning model can emit text + a tool
        // call, then a silent step (gpt-oss-120b: 270 out tokens discarded at settle).
        // Cap hit WHILE still calling tools ⇒ cut, not finished. A final answer landing exactly
        // on step `maxSteps` also satisfies stepCountIs, and that turn IS complete. A step cut by
        // the provider (interrupted) is not a cap hit even when it lands on the cap (review
        // 2026-11-25, finding 6) — the pause would be mislabeled budget.
        if (fr !== 'interrupted' && steps.length >= maxSteps && (steps.at(-1)?.toolCalls?.length ?? 0) > 0) {
          hitStepCap = true;
          diagLog('engine.stepCap', `stopped at the ${maxSteps}-step cap with tool calls still in flight — turn is resumable`);
        }
        // A cut pass contributes only what its OWN last step streamed: an earlier step's planning
        // narration is not the reply to a turn that never finished, and when the cut step was
        // calling tools its text is narration by onChunk's rule, so nothing ships (readLoop 3d).
        // A pass that received steers can have TWO user-shipped answers (the pre-steer answer and
        // the post-steer revision); taking only the last wipes the first from the bubble and from
        // the transcript (review finding 3) — concatenate the tool-less text steps in order.
        // Steps whose text arrived WITH a tool call are planning narration (onChunk retracted it)
        // and stay out.
        const lastStep = steps.at(-1);
        const steeredAnswers = steeredForStep.size > 0
          ? steps.filter((s) => (s.toolCalls?.length ?? 0) === 0 && s.text?.trim()).map((s) => s.text.trim())
          : [];
        const passText = fr === 'interrupted'
          ? ((lastStep?.toolCalls?.length ?? 0) > 0 ? '' : (lastStep?.text ?? ''))
          : steeredAnswers.length > 1
            ? steeredAnswers.join('\n\n')
            : [...steps].reverse().find((s) => s.text?.trim())?.text ?? '';
        const doneSteps = new Set(steps.map((s) => s.stepNumber));
        const lastDone = steps.length ? Math.max(...doneSteps) : -1;
        // Leftovers for the steer-leftover pass: delivered for a step that never ran, or into a
        // remade final step (live repro 2026-12-12) — host already echoed them, don't drop.
        const leftoverKeys = new Set([...steeredForStep.keys()].filter((n) => !doneSteps.has(n) || (n === lastDone && remadeSteerSteps.has(n))));
        outcome = {
          finishReason: fr,
          text: passText || outcome.text,
          responseMessages: [...outcome.responseMessages, ...steps.flatMap((s) => [...(leftoverKeys.has(s.stepNumber) ? [] : steeredBefore(s)), ...stepMessages(s)])],
        };
        unconsumedSteer = [...leftoverKeys].flatMap((n) => steeredForStep.get(n) ?? []);
        steeredForStep.clear();
      },
    });
    // Announced only once the loop exists — a steer sent before that has nothing to take it.
    if (!steerAnnounced) {
      steerAnnounced = true;
      opts.onSteerReady?.(steer, cancelSteer);
    }
    return result;
  };

  /** A post-answer fix pass (verify/audit) replaces outcome.text in onEnd — keep the turn's own
   *  summary in front of the fix note so the reply still says what was done. */
  const keepSummary = (prior: string) => {
    const next = outcome.text;
    if (prior.trim() && next.trim() && next !== prior && !next.startsWith(prior)) outcome.text = `${prior}\n\n${next}`;
  };

  try {
    await runPass(modelMessages).consumeStream({
      // ai v7: consumeStream resolves even when the provider stream errors — this option is the
      // ONLY place the failure is reported.
      onError: (error: unknown) => {
        streamError = error instanceof Error ? error.message : String(error);
        diagLog('engine.streamError', streamError.slice(0, 160));
      },
    });
  } catch (e) {
    const aborted = opts.abortSignal?.aborted || (e as Error)?.name === 'AbortError';
    const message = e instanceof Error ? e.message : String(e);
    diagLog('engine.catch', `aborted=${aborted} name=${(e as Error)?.name ?? '?'} msg="${message.slice(0, 140)}"`);
    // Abort with NOTHING streamed (stale token, or Stop within the first second): return
    // paused:true so the turn stays resumable instead of a 0-token mystery placeholder.
    if (aborted && !outcome.text.trim() && toolEvents.length === 0) {
      diagLog('engine.abortEmpty', 'abort before any output — returning paused:true so the turn stays resumable');
      return {
        text: '',
        finishReason: 'unknown',
        paused: true,
        platform: served.platform,
        model: served.model,
        runtimeName: served.runtimeName,
        workMessages: [],
        changedFiles: [],
      };
    }
    if (!aborted) opts.onError(message);
    // The throw path never reaches onEnd, so the pass's finished steps and any steer delivered
    // into a step that did not finish live only in unsettledWork/steeredForStep — fold both, or a
    // resume loses the edits already made and the message the user already saw echoed (review
    // 2026-11-25, findings 1 and 7).
    outcome.responseMessages.push(...unsettledWork);
    for (const msgs of steeredForStep.values()) outcome.responseMessages.push(...msgs);
    steeredForStep.clear();
    unsettledWork = [];
    return {
      text: outcome.text,
      reasoning: reasoningText || undefined,
      finishReason: outcome.finishReason,
      platform: served.platform,
      model: served.model,
      runtimeName: served.runtimeName,
      workMessages: toChatMessages(outcome.responseMessages),
      failed: !aborted,
      ...(aborted ? {} : { errorMessage: message }),
      changedFiles: changedFilesFrom(toChatMessages(outcome.responseMessages)),
    };
  }

  outcome.responseMessages.push(...unsettledWork);
  // Main-pass wire failure: onEnd never ran, so a steer delivered into the failing step is still
  // only in steeredForStep (review 2026-11-25, finding 1) — the user already saw it echoed.
  for (const msgs of steeredForStep.values()) outcome.responseMessages.push(...msgs);
  steeredForStep.clear();
  unsettledWork = [];

  // Dead-at-start abort, RESOLVED path: consumeStream resolves on abort (ai v7), so the catch
  // block's guard never ran and Stop within the first second returned a "successful" blank
  // turn with no Continue button (foundation scenario 7).
  if (opts.abortSignal?.aborted && !outcome.text.trim() && !reasoningText.trim() && toolEvents.length === 0) {
    diagLog('engine.abortEmpty', 'abort before any output (resolved path) — returning paused:true so the turn stays resumable');
    return {
      text: '',
      finishReason: 'unknown',
      paused: true,
      platform: served.platform,
      model: served.model,
      runtimeName: served.runtimeName,
      workMessages: [],
      changedFiles: [],
    };
  }

  // Stream-error guard: a provider failure consumeStream resolved used to ship as a "successful"
  // empty turn with the real reason swallowed (repro 1:18 AM, dead in 1s). Surfaced only when the
  // turn produced NOTHING; partial output from a later-step failure still ships.
  if (
    streamError
    && !opts.abortSignal?.aborted
    && !outcome.text.trim() && !reasoningText.trim() && toolEvents.length === 0
  ) {
    diagLog('engine.streamFailed', `no output + stream error — surfacing: "${streamError.slice(0, 140)}"`);
    return {
      text: '',
      finishReason: outcome.finishReason,
      failed: true,
      errorMessage: streamError,
      platform: served.platform,
      model: served.model,
      runtimeName: served.runtimeName,
      workMessages: [],
      changedFiles: [],
    };
  }

  // STEER LEFTOVER — pass ended with a steer the SDK called delivered but no step consumed
  // (live repro 2026-12-12: steered bubble, no reply). One mechanical pass over
  // responseMessages + the leftover user messages; pending-input delivery, not a recovery
  // continuation — `continued` untouched, runs at most once.
  if (unconsumedSteer.length && !interrupted && !askDismissed && !opts.abortSignal?.aborted) {
    diagLog('engine.steerLeftover', `${unconsumedSteer.length} unconsumed steered message(s) at pass end — one delivery pass`);
    const priorText = outcome.text;
    const pendingSteer = unconsumedSteer;
    unconsumedSteer = [];
    try {
      await runPass([...modelMessages, ...outcome.responseMessages, ...pendingSteer])
        .consumeStream({ onError: passError('steerLeftover') })
        .then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
    } catch {
      // Keep pass-1 output; settleUnsettled folded what finished.
    }
    keepSummary(priorText);
  }

  // CONTINUATION NUDGE — ONE continuation when the turn ends without closing, on wire-level
  // signals only: act-gap (no tool, empty reply), report-gap (tools ran, empty synthesis),
  // plan-gap (plan mode ended without exitPlanMode). Unfinished todos go to the host's Continue
  // button, never a second model call on a guess.
  const lastUser = [...opts.messages].reverse().find((m) => m.role === 'user');
  const lastUserText = typeof lastUser?.content === 'string' ? lastUser.content : '';
  // The carve-out that keeps plan mode able to ANSWER a question instead of being forced into
  // a plan. Interrogatives, a trailing "?", and phrases that cannot be a build request ("give me
  // an example of…", 2026-09-01) — "give me" alone IS work ("give me a dark mode toggle").
  // The `m` flag made `$` line-local, so ANY earlier line ending in "?" (e.g. "Why does it
  // fail?\nFix it") classified a build request as a question and suppressed the plan-gap nudge
  // in plan mode — the turn ended with no plan (audit 2026-12-22). The whole message must END on
  // the question.
  const looksLikeQuestion = !!lastUserText
    && (/\?\s*$/.test(lastUserText)
      || /^(how|what|why|when|who|which|explain|tell me|describe|review)\b/i.test(lastUserText.trim())
      || /\b(an? example of|examples? of|the difference between|compare\b|walk me through|summar(?:y of|ise|ize))\b/i.test(lastUserText));
  const replyEmpty = outcome.text.trim().length === 0;
  diagLog('engine.turnEnd', `finish=${outcome.finishReason} textLen=${outcome.text.length} steps=${outcome.responseMessages.length} tools=${toolEvents.length} reasoningLen=${reasoningText.length} empty=${replyEmpty}`);
  const didWork = toolEvents.length > 0;
  // SIMPLE_CORE_RESET invariant 3: AT MOST ONE continuation pass per turn, whichever trigger
  // fires first. Without this flag a nudge pass cut at the output budget fell into the length
  // guard too (probe: 4 model calls in one turn).
  let continued = false;
  const actGap = !didWork && replyEmpty;
  const reportGap = didWork && replyEmpty;
  // plan-gap — plan mode ended on narration instead of a tool call (2026-08-31 nemotron-3-ultra;
  // 2026-09-01 step-3.7-flash). The only legitimate closes are a plan, a no-change finding
  // (both tool calls) or a prose answer to a question, so no tool call + non-question = unclosed.
  // The reply's shape is deliberately NOT tested — a narration regex was a tower.
  const planGap = opts.mode === 'plan' && !proposedPlan;
  // Ask's only close is an answer, so a silent close is unclosed whether or not tools ran; this
  // is the existing act/report-gap trigger applied to a read-only turn (reset invariant 3).
  const askGap = opts.mode === 'ask' && (actGap || reportGap);
  if (
    (opts.mode === 'agent' || planGap || askGap)
    && !askDismissed
    && !opts.abortSignal?.aborted
    && outcome.finishReason === 'stop'
    && (opts.mode === 'ask' || !looksLikeQuestion)
    && (actGap || reportGap || planGap)
  ) {
    diagLog('engine.applyNudge', `${planGap ? 'plan-gap (no exitPlanMode call)' : reportGap ? 'report-gap (tools ran, empty synthesis)' : 'act-gap (no tools ran, empty reply)'} (textLen=${outcome.text.length}) — continuation pass`);
    // Pass-1 narration triggered the nudge — retract it (repro: nemotron-3-ultra-free 12:57
    // AM, both passes' narration stacked in one bubble); pass 2's text is the sole draft.
    if (outcome.text.trim()) opts.onRetractDraft?.();
    // The continuation's first step is FORCED to call one of PLAN_CLOSERS — "narrate a third
    // time" is the only outcome this removes; askUser stays available. A provider that ignores
    // toolChoice makes the SDK raise ToolChoiceViolationError on that step: the turn still ships the
    // second narration, is not failed, and reports finishReason 'error' (nothing reads it).
    // Pinned by exitPlanMode.e2e.ts 4d.
    const askReportGap = opts.mode === 'ask' && reportGap;
    const askActGap = opts.mode === 'ask' && actGap;
    forcePlanToolOnNextStep = planGap;
    forceAnswerOnNextStep = askReportGap || askActGap;
    try {
      await runPass([
        ...modelMessages,
        ...outcome.responseMessages,
        {
          role: 'user',
          content: planGap
            ? 'You stopped mid-investigation without finishing. You cannot edit files in this mode, so you must close this turn with a tool call NOW: either exitPlanMode with the concrete steps for the change the user asked for — using the files you have already read, naming the real paths and the path:line that justifies each step — or, if you are genuinely unsure which of two readings the user meant, askUser with those readings as options. Do not end the turn describing what you are about to look at next, and do not invent steps to fill a plan you are not sure about.'
            : askReportGap
              ? 'You ran tools but ended the turn without an answer. Answer the user now from what you already read — cite path:line and say plainly what you could not confirm.'
              : askActGap
                ? 'You ended the turn without an answer or a tool call. Answer the user now from what you already know and what is in the conversation — cite anything you observed and say plainly what you could not confirm. No more tools this step.'
                : reportGap
                ? 'You ran tools but ended the turn without a final answer. CLOSE the task now: tell the user what you found or changed (with file paths) and the result. If the task is not actually finished, keep working with your tools instead of stopping. Never end a turn silently.'
                : 'You stopped after describing what you would do — no tool ran and no file changed. Continue NOW: perform the task yourself with your tools (readFile to inspect, editFile/writeFile to change, then re-read the changed region to verify). Only reply in prose, without tools, if the task genuinely requires no file change.',
        },
      ]).consumeStream({ onError: passError('nudge') }).then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
    } catch {
      // Keep the pass-1 output rather than failing the turn.
    } finally {
      forcePlanToolOnNextStep = false;
      forceAnswerOnNextStep = false;
    }
    continued = true;
    // act-gap repeated through the continuation ⇒ this model talks instead of acting;
    // recordOutcome(false) feeds the picker's cooldown so the NEXT Auto turn routes elsewhere
    // (pinned exempt). Repro ×3, 2026-08-28: nemotron-3-ultra-free narrated on every task.
    if (!planGap && actGap && !reportGap && toolEvents.length === 0 && served.platform && served.model) {
      recordOutcome(served.platform, served.model, false);
      diagLog('engine.actGapDemote', `no tool work after continuation — cooldown for ${served.platform}::${served.model}`);
    }
  }

  // STUCK WRAP-UP — the repeat guard cut the turn with tool calls still in flight, so no answer
  // exists. ONE continuation asks for it from what was already read: tool-less in ask (live repro
  // 2026-09-21: ~6 min of re-reads, then nothing) and agent — repeated reads or a repeated failing
  // edit (live repro 2026-09-29: ~2 min, then only "Stopped: no progress") — a forced closer in plan
  // (probe 2026-09-29). Same at-most-one rule
  // as the other triggers; the turn still reports stopReason 'stuck', so Continue stays available.
  const stuckPlan = opts.mode === 'plan' && !proposedPlan;
  const stuckSilent = opts.mode !== 'plan' && outcome.text.trim().length === 0;
  if (stuckSignature && !askDismissed && !continued && !opts.abortSignal?.aborted && (stuckSilent || stuckPlan)) {
    diagLog('engine.stuckWrapUp', `${opts.mode} turn stuck on ${stuckSignature.slice(0, 60)} with no ${stuckPlan ? 'plan' : 'answer'} — one continuation`);
    forceAnswerOnNextStep = !stuckPlan;
    forcePlanToolOnNextStep = stuckPlan;
    try {
      await runPass([
        ...modelMessages,
        ...outcome.responseMessages,
        { role: 'user', content: stuckPlan ? STUCK_PLAN_WRAPUP : opts.mode === 'agent' ? STUCK_AGENT_WRAPUP : STUCK_WRAPUP },
      ]).consumeStream({ onError: passError('stuckWrapUp') }).then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
    } catch {
      // Keep the paused turn rather than failing it.
    } finally {
      forceAnswerOnNextStep = false;
      forcePlanToolOnNextStep = false;
    }
    continued = true;
  }

  // LENGTH-CUT CONTINUATION — finish 'length' (the reply hit the output budget mid-sentence;
  // 2026-08-30 ×2, deepseek-r1-distill-qwen-32b). The partial answer stands and this pass
  // appends to the same draft. ai v7 never continues a 'length' step on its own. ONE
  // continuation per turn (`!continued`); a nudge pass that is itself cut ships truncated.
  if (outcome.finishReason === 'length' && !askDismissed && !opts.abortSignal?.aborted && !continued) {
    diagLog('engine.lengthContinue', `finish=length (textLen=${outcome.text.length}) — one continuation pass`);
    // Stitch both halves into the shipped reply: onEnd keeps the earlier text only when the
    // newer pass ends silent, but here pass 1's text is half the real answer.
    const partial = outcome.text;
    try {
      await runPass([
        ...modelMessages,
        ...outcome.responseMessages,
        {
          role: 'user',
          content: 'Your previous reply was cut off mid-sentence by the output token limit. Continue from exactly where it stopped. Do not repeat any earlier text, do not restart the answer, and do not mention the cutoff.',
        },
      ]).consumeStream({ onError: passError('lengthContinue') }).then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
      // Mechanical de-dup only: a model that ignored "do not restart" and re-emitted the whole
      // answer already CONTAINS the partial, so concatenating would ship it twice.
      const cont = outcome.text;
      if (cont.trim() && cont !== partial && !cont.startsWith(partial)) outcome.text = partial + cont;
    } catch {
      // Keep the partial answer rather than failing the turn.
    }
    continued = true;
  }

  // LAST-RESORT reasoning fold: every pass's content channel empty ⇒ promote the accumulated
  // thinking as the reply (repro: gemini-2.5-flash 11:49 PM — 2 files edited correctly, all
  // narration in the thinking channel). A little duplication beats an empty bubble.
  // Not after a provider failure: agentBench 2026-11-04 shipped half a thought ("We need to
  // investigate…") as the answer, with no error and no Continue, once every model had failed.
  // Read fresh each time: a verify-fix or audit pass can be cut after the first pass was not.
  const providerCut = (): boolean => (!!streamError || interrupted) && !opts.abortSignal?.aborted;
  if (!outcome.text.trim() && reasoningText.trim() && !providerCut()) {
    diagLog('engine.reasoningFold', `empty reply after all passes — promoting ${reasoningText.length} chars of reasoning as the reply`);
    outcome.text = reasoningText.trim();
  }

  // ── VERIFY GATE — runs the user's own verify command (manifest or setting) after a turn
  // that mutated files, and reacts to a real exit code: mechanical, not answer judgment.
  // Bounded: agent mode only, at most `verifyFixRounds` extra model calls, skipped on abort;
  // a command that cannot run (`ok: null`) is "no signal", never a failure.
  let verifyOutcome: AgentResult['verifyOutcome'];
  let verifyCmd: string | undefined;
  // VERDICT FRESHNESS (audit 2026-12-22). The verify gate runs FIRST, and the audit / review /
  // lint fix passes below can edit files AFTER it — so `verifyOutcome` described a tree that no
  // longer existed while the report still rendered "✅ Verified — `<cmd>` passed" (live shape:
  // the reviewer returns FINDINGS, its fix pass breaks the build, the card says verified). Any
  // fix pass that appends a mutating tool call arms exactly ONE re-run of the same command, so
  // the verdict always describes the final tree. Mechanical: the trigger is a tool call.
  let mutatedAfterVerify = false;
  const mutatingCall = (msgs: ModelMessage[]): boolean =>
    changedFilesFrom(toChatMessages(msgs)).length > 0;
  let verifyAvailable = false;
  let fixRounds = 0;
  const mutated = changedFilesFrom(toChatMessages(outcome.responseMessages));
  if (opts.mode === 'agent' && mutated.length > 0 && !opts.abortSignal?.aborted && !stuckSignature && !askDismissed && !providerCut()) {
    verifyCmd = resolveVerifyCommand(mutated);
    verifyAvailable = !!verifyCmd;
    if (!verifyCmd) {
      // Nothing detectable and nothing configured: the turn is unverified as a property of the
      // PROJECT, not of the work. The report says so quietly rather than flagging it.
      verifyOutcome = 'unverified';
      diagLog('engine.verify', `${mutated.length} file(s) changed but no verify command — unverified`);
    } else {
      const maxFixRounds = Math.max(0, opts.verifyFixRounds ?? DEFAULT_VERIFY_FIX_ROUNDS);
      let run = await runVerifyCommand(verifyCmd, opts.abortSignal);
      diagLog('engine.verify', `\`${verifyCmd}\` → ${run.ok === null ? 'could not run' : run.ok ? 'passed' : 'FAILED'}`);
      while (run.ok === false && fixRounds < maxFixRounds && !opts.abortSignal?.aborted) {
        fixRounds++;
        diagLog('engine.verifyFix', `round ${fixRounds}/${maxFixRounds} — feeding the failure back`);
        const beforeFix = outcome.text;
        try {
          await runPass([
            ...modelMessages,
            ...outcome.responseMessages,
            {
              role: 'user',
              // TRY FIRST, EXPLAIN LAST (2026-09-17, user direction): the old text offered
              // "if it is unrelated, say so and stop" on EVERY round, so round 1 could be spent
              // writing an excuse instead of attempting the fix — and the excuse then arrived
              // twice, once here and once in the report card. Only the final round asks for the
              // one-sentence verdict. `fixRounds`/`maxFixRounds` are the loop's own counters, so
              // this stays mechanical: no judging of what the model wrote.
              content: fixRounds < maxFixRounds
                ? `The verify command \`${verifyCmd}\` failed after your changes. Fix it, then stop — `
                  + 'it is re-run automatically. Do not revert your work, do not re-run the command yourself, '
                  + `and do not explain the failure yet.\n\nOutput:\n${capMiddle(run.output, 6_000)}`
                : `The verify command \`${verifyCmd}\` still fails and this is the last attempt. If you can fix it, do so. `
                  + 'Otherwise reply with ONE sentence saying why it still fails — no preamble, no restating what you changed, '
                  + `no advice. Do not revert your work and do not re-run the command yourself.\n\nOutput:\n${capMiddle(run.output, 6_000)}`,
            },
          ]).consumeStream({ onError: passError('verifyFix') }).then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
        } catch {
          break; // a failed fix round must not lose the turn's real work
        }
        keepSummary(beforeFix);
        run = await runVerifyCommand(verifyCmd, opts.abortSignal);
        diagLog('engine.verify', `after fix round ${fixRounds}: ${run.ok === null ? 'could not run' : run.ok ? 'passed' : 'still failing'}`);
      }
      verifyOutcome = run.ok === true ? 'passed' : run.ok === false ? 'failed' : 'unverified';
    }
  }

  // ── TODO AUDIT — the turn said some todos are done; check the workspace, not the claim.
  // Bounded exactly like the verify gate: agent mode, only when todoWrite ran, one read-only
  // sub-agent, at most one fix pass, skipped on abort or a stuck stop.
  let auditOutcome: AgentResult['auditOutcome'];
  const completedTodos = (lastTodos ?? []).filter((t) => t.status === 'completed');
  if ((opts.auditTodos ?? DEFAULT_AUDIT_TODOS) && opts.mode === 'agent' && completedTodos.length > 0 && (lastTodos?.length ?? 0) >= 3
    && !opts.abortSignal?.aborted && !stuckSignature && !askDismissed && !providerCut()) {
    try {
      const list = completedTodos.map((t, i) => `${i + 1}. ${t.content}`).join('\n');
      const audit = await runSubagent({
        task: `These todos were just marked complete. Verify each against the workspace as it is now.\n\n${list}`,
        agent: 'audit',
        sessionId: opts.sessionId,
        requestId: opts.requestId,
        abortSignal: opts.abortSignal,
      });
      const verdict = audit.summary.trim();
      const firstLine = verdict.replace(/^[*#_\s\-]+/, '');
      const incomplete = /^INCOMPLETE\b/i.test(firstLine);
      // NO VERDICT IS NOT A CLEAN VERDICT (audit 2026-12-22). A sub-agent whose provider call
      // died returns summary 'Sub-agent investigation stopped early: …' with stepsCount 0
      // (subagent.ts) — the old code read any non-INCOMPLETE text as 'verified', so the work
      // report claimed independent verification that never happened. The review gate below
      // already treats a missing verdict as "gate skipped"; this is the same rule.
      if (audit.stepsCount === 0) {
        diagLog('engine.audit', 'audit sub-agent ran no steps (provider failure) — no verdict');
      } else if (incomplete) {
        auditOutcome = 'incomplete';
        diagLog('engine.audit', `${completedTodos.length} completed todo(s) → incomplete`);
        if (!opts.abortSignal?.aborted) {
          const beforeAuditLen = outcome.responseMessages.length;
          const beforeAudit = outcome.text;
          await runPass([
            ...modelMessages,
            ...outcome.responseMessages,
            {
              role: 'user',
              content: 'A read-only check of the workspace could not find evidence for work you marked complete. '
                + 'Finish it now, or — if the check is wrong and the work IS there — say where in one line and stop. '
                + `Do not restart the task or re-plan.\n\n${verdict.slice(0, 2_000)}`,
            },
          ]).consumeStream({ onError: passError('auditFix') }).then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
          keepSummary(beforeAudit);
          if (mutatingCall(outcome.responseMessages.slice(beforeAuditLen))) mutatedAfterVerify = true;
        }
      } else {
        auditOutcome = 'verified';
        diagLog('engine.audit', `${completedTodos.length} completed todo(s) → verified`);
      }
    } catch {
      // The audit is best-effort: it must never lose the turn's real work.
    }
  }

  // ── REVIEW GATE (L3) — an independent read-only critic reads the diff after the mechanical
  // gates pass. arXiv 2610.34577 ("Rethinking Verification in Agent Harnesses"): independent
  // review is the best accuracy-per-cost verification layer (+3.9–6.6pp SWE-bench Verified at
  // ~1.0× baseline cost), and the failure classes it targets — insufficient validation (12.8%)
  // and wrong/incomplete fixes (32.9%) — are exactly what a verify/lint exit code cannot see:
  // they prove the project still works, not that the change is right. Same bounded shape as
  // the audit gate: agent mode, multi-file turns only, one read-only sub-agent, ONE fix pass,
  // and it must never lose the turn. Runs BEFORE the lint gate so review-fix edits are linted
  // too — the lint verdict then always describes the final state.
  let reviewOutcome: AgentResult['reviewOutcome'];
  // changedFilesFrom keys on tool+path, so writeFile+editFile on ONE file yields two entries —
  // the multi-file threshold must count distinct paths or a single-file turn pays for a review.
  const reviewFiles = [...changedFilesFrom(toChatMessages(outcome.responseMessages))
    .reduce((m, f) => m.set(f.path, f), new Map<string, { path: string; status: 'created' | 'modified' | 'deleted' }>())
    .values()];
  if ((opts.reviewGate ?? DEFAULT_REVIEW_GATE) && opts.mode === 'agent' && reviewFiles.length >= REVIEW_MIN_FILES
    && !opts.abortSignal?.aborted && !stuckSignature && !askDismissed && !providerCut()) {
    try {
      const list = reviewFiles.map((f) => `- ${f.path} (${f.status})`).join('\n');
      const review = await runSubagent({
        task: `This turn changed these files:\n${list}\n\n`
          + 'Review the changes for defects — start from the diff (git diff is read-only and allowed), then read enough '
          + 'surrounding code to judge. Rank findings by severity and lead with them; for each give path:line, what is '
          + 'wrong, and the concrete input or state that makes it go wrong. A finding you cannot make fail is a question, '
          + 'not a finding. If you find nothing, say that plainly.\n\n'
          + 'End your report with a line exactly of the form "VERDICT: CLEAN" or "VERDICT: FINDINGS".',
        agent: 'review',
        sessionId: opts.sessionId,
        requestId: opts.requestId,
        abortSignal: opts.abortSignal,
      });
      const report = review.summary;
      const verdict = [...report.matchAll(/VERDICT:\s*(CLEAN|FINDINGS)/gi)].at(-1)?.[1]?.toUpperCase();
      if (verdict === 'CLEAN') {
        reviewOutcome = 'clean';
        diagLog('engine.review', `${reviewFiles.length} changed file(s) → clean`);
      } else if (verdict === 'FINDINGS') {
        reviewOutcome = 'findings';
        diagLog('engine.review', `${reviewFiles.length} changed file(s) → findings, one fix pass`);
        if (!opts.abortSignal?.aborted) {
          const beforeReviewLen = outcome.responseMessages.length;
          const beforeReview = outcome.text;
          await runPass([
            ...modelMessages,
            ...outcome.responseMessages,
            {
              role: 'user',
              content: 'A read-only review of your changes found defects. Fix them now, then stop — the review is not '
                + 're-run. Do not revert unrelated work; if a finding is wrong, say why in one line and stop.\n\n'
                + capMiddle(report, 6_000),
            },
          ]).consumeStream({ onError: passError('reviewFix') }).then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
          keepSummary(beforeReview);
          if (mutatingCall(outcome.responseMessages.slice(beforeReviewLen))) mutatedAfterVerify = true;
        }
      } else {
        diagLog('engine.review', `${reviewFiles.length} changed file(s) → no verdict, gate skipped`);
      }
    } catch {
      // The review is best-effort: it must never lose the turn's real work.
    }
  }

  // ── LINT GATE — the same mechanical family as the verify gate (invariant 8): a linter's
  // exit code on the files THIS turn touched is the trigger, never answer quality; bounded
  // fix rounds; a linter that cannot run is "no signal", never a failure. Runs AFTER the audit
  // and review gates so verify-fix, audit-fix and review-fix edits are linted too —
  // changedFilesFrom is recomputed on the accumulated transcript, which already holds every
  // pass's tool calls.
  let lintOutcome: AgentResult['lintOutcome'];
  let lintCmd: string | undefined;
  let lintRounds = 0;
  if (opts.mode === 'agent' && !opts.abortSignal?.aborted && !stuckSignature && !askDismissed && !providerCut()) {
    const lint = resolveLintCommand(changedFilesFrom(toChatMessages(outcome.responseMessages)));
    if (lint) {
      lintCmd = lint.command;
      const maxLintRounds = Math.max(0, opts.lintFixRounds ?? DEFAULT_LINT_FIX_ROUNDS);
      let run = await runLintCommand(lint.command, opts.abortSignal);
      diagLog('engine.lint', `${lint.files.length} file(s) via \`${lint.command}\` → ${run.ok === null ? 'no signal' : run.ok ? 'clean' : 'FAILED'}`);
      while (run.ok === false && lintRounds < maxLintRounds && !opts.abortSignal?.aborted) {
        lintRounds++;
        diagLog('engine.lintFix', `round ${lintRounds}/${maxLintRounds} — feeding the findings back`);
        const beforeLintFixLen = outcome.responseMessages.length;
        const beforeLintFix = outcome.text;
        try {
          await runPass([
            ...modelMessages,
            ...outcome.responseMessages,
            {
              role: 'user',
              // Same TRY FIRST, EXPLAIN LAST shape as the verify-fix round: only the final
              // round asks for the one-sentence verdict (see the comment there, 2026-09-17).
              content: lintRounds < maxLintRounds
                ? `The linter reported problems in files you changed. Fix them, then stop — `
                  + 'it is re-run automatically. Do not revert your work, do not re-run the command yourself, '
                  + `and do not explain the findings yet.\n\nOutput:\n${capMiddle(run.output, 6_000)}`
                : `The linter still reports problems and this is the last attempt. If you can fix them, do so. `
                  + 'Otherwise reply with ONE sentence saying why they remain — no preamble, no restating what you changed, '
                  + `no advice. Do not revert your work and do not re-run the command yourself.\n\nOutput:\n${capMiddle(run.output, 6_000)}`,
            },
          ]).consumeStream({ onError: passError('lintFix') }).then(settleUnsettled, (e: unknown) => { settleUnsettled(); throw e; });
        } catch {
          break; // a failed lint round must not lose the turn's real work
        }
        keepSummary(beforeLintFix);
        if (mutatingCall(outcome.responseMessages.slice(beforeLintFixLen))) mutatedAfterVerify = true;
        run = await runLintCommand(lint.command, opts.abortSignal);
        diagLog('engine.lint', `after fix round ${lintRounds}: ${run.ok === null ? 'no signal' : run.ok ? 'clean' : 'still failing'}`);
      }
      lintOutcome = run.ok === true ? 'passed' : run.ok === false ? 'failed' : undefined;
    }
  }

  // VERDICT FRESHNESS — one re-run so `verifyOutcome` describes the tree the report ships with.
  // Only when the first run produced a verdict and a later fix pass actually edited something.
  if (mutatedAfterVerify && verifyCmd && (verifyOutcome === 'passed' || verifyOutcome === 'failed') && !opts.abortSignal?.aborted) {
    const again = await runVerifyCommand(verifyCmd, opts.abortSignal);
    diagLog('engine.verify', `re-run after a later fix pass: \`${verifyCmd}\` → ${again.ok === null ? 'could not run' : again.ok ? 'passed' : 'FAILED'}`);
    if (again.ok !== null) verifyOutcome = again.ok ? 'passed' : 'failed';
  }

  // Steer residue from a later pass: keep in history (next turn sees it), never drop silently.
  if (unconsumedSteer.length) outcome.responseMessages.push(...unconsumedSteer);

  const workMessages = toChatMessages(outcome.responseMessages);
  // A turn cut by the step cap or by no-progress is NOT finished: `paused` shows the Continue
  // button and stopReason names the stop. `stuck` outranks `budget` (the more specific fact).
  const stopReason = stuckSignature ? 'stuck' as const : hitStepCap ? 'budget' as const : providerCut() ? 'provider' as const : undefined;

  // ── WORK REPORT — emitted only for turns that CHANGED something; a card saying "0 files,
  // unverified" is worse than no card.
  const changedFiles = changedFilesFrom(workMessages);
  const workReport = changedFiles.length > 0 ? {
    version: 1 as const,
    // 'unverified' splits in two for the user: 'changes-only' when the project has no verify
    // command at all, 'unverified' when one exists but produced no signal.
    verifyOutcome: verifyOutcome === 'passed' ? 'verified' as const
      : verifyOutcome === 'failed' ? 'failed' as const
      : verifyAvailable ? 'unverified' as const : 'changes-only' as const,
    verifyAvailable,
    ...(verifyCmd ? { verifyCmd } : {}),
    fixRounds,
    ...(auditOutcome ? { auditOutcome } : {}),
    ...(lintOutcome ? { lintOutcome, ...(lintCmd ? { lintCmd } : {}), ...(lintRounds ? { lintRounds } : {}) } : {}),
    ...(reviewOutcome ? { reviewOutcome } : {}),
    changedFiles: changedFiles.map((f) => ({
      path: f.path,
      status: (f.status === 'created' ? 'A' : f.status === 'deleted' ? 'D' : 'M') as 'A' | 'M' | 'D',
    })),
    toolTally: [...toolEvents.reduce((m, e) => (
      e.state === 'done' || e.state === 'error' ? m.set(e.name, (m.get(e.name) ?? 0) + 1) : m
    ), new Map<string, number>())].map(([name, count]) => ({ name, count })),
    // Only a REAL early stop (stuck / budget / provider cut) is a stop reason — stamping a
    // normal turn's finishReason ('stop') made the untested-turn copy always claim "the run
    // ended before the final check could run" (audit 2026-12-22).
    stopReason: stopReason ?? (outcome.finishReason === 'stop' || outcome.finishReason === 'unknown' ? '' : outcome.finishReason),
    telemetry: {
      model: served.platform && served.model ? `${served.platform}/${served.model}` : 'unknown',
      taskKind,
      inputTokens: usageIn,
      outputTokens: usageOut,
      toolCalls: toolEvents.filter((e) => e.state === 'done' || e.state === 'error').length,
      thoughts: reasoningText ? 1 : 0,
      failovers,
      elapsedMs: Date.now() - turnT0,
    },
    ...(lastContextTokens > 0 ? {
      context: {
        contextTokens: lastContextTokens,
        contextWindow: currentProfile().contextWindow,
        percent: Math.floor((lastContextTokens / currentProfile().contextWindow) * 100),
      },
    } : {}),
  } satisfies WorkReportData : undefined;

  return {
    text: askDismissed ? [outcome.text.trim(), DISMISSED_NOTE].filter(Boolean).join('\n\n') : outcome.text,
    reasoning: reasoningText || undefined,
    finishReason: outcome.finishReason,
    platform: served.platform,
    model: served.model,
    runtimeName: served.runtimeName,
    taskKind,
    workMessages,
    changedFiles,
    ...(verifyOutcome ? { verifyOutcome } : {}),
    ...(auditOutcome ? { auditOutcome } : {}),
    ...(lintOutcome ? { lintOutcome } : {}),
    ...(reviewOutcome ? { reviewOutcome } : {}),
    ...(workReport ? { workReport } : {}),
    ...(stopReason ? { stopReason, paused: true } : {}),
    ...(proposedPlan ? { plan: proposedPlan } : {}),
  };
}
