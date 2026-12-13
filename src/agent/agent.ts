

// The stable contract chatViewProvider.ts depends on — TierMux's own types only, no AI SDK
// type here or above. Everything AI-SDK-shaped lives in ./core/*, loaded lazily so this file
// stays vscode-free.
import type { ChatMessage, TodoItem, ReasoningEffort, ProposedPlan, AskQuestion, AskResult } from '../shared/types';

export interface ToolEvent {
  toolCallId: string;
  name: string;
  args?: unknown;
  state: 'queued' | 'running' | 'done' | 'error';
  detail?: string;
}

export interface AgentResult {
  text: string;
  reasoning?: string;
  /** SDK finish reason ('stop' | 'length' | 'tool-calls' | 'unknown') so the webview's
   *  empty-reply placeholder can tell budget exhaustion from a model that chose to stop. */
  finishReason?: string;
  platform?: string;
  model?: string;
  runtimeName?: string;
  taskKind?: string;
  workMessages?: ChatMessage[];
  paused?: boolean;
  /** Set when the turn STOPPED ITSELF: 'budget' — the step cap cut it mid-tool-calls; 'stuck'
   *  — the same tool call failed identically REPEAT_FAILURE_LIMIT times. Both also set
   *  `paused`. Undefined = the model concluded on its own terms. */
  stopReason?: 'budget' | 'stuck' | 'provider';
  /** The validated structure plan mode's `exitPlanMode` tool produced; the host renders the
   *  plan card from it. Undefined = no plan proposed this turn. */
  plan?: ProposedPlan;
  /** Set when the turn ended via the genuine-error catch path (not abort) — `onError` already
   *  surfaced a message to the UI. Callers must NOT also render this as a normal completed
   *  turn (empty text + a real footer reads as a phantom "successful" blank reply). */
  failed?: boolean;
  /** The failure message when `failed` is true — same text already sent to `onError`, exposed
   *  here so the caller can render it as a proper reply bubble instead of leaving the user with
   *  only the thin error notice and no visible response in the conversation. */
  errorMessage?: string;
  /** Files this turn created/modified/deleted via mutating tools, derived from the tool calls in
   *  `workMessages`. Lets the caller render a deterministic "Files changed" recap independent of
   *  the model's prose, so a turn that ended on a bare tool call still surfaces what it changed. */
  changedFiles?: { path: string; status: 'created' | 'modified' | 'deleted' }[];
  /** End-of-turn todo audit: 'verified' — a read-only pass found evidence for every todo the
   *  turn marked complete; 'incomplete' — it did not, and one fix pass ran. Undefined when the
   *  turn wrote no todos or the gate is off. */
  auditOutcome?: 'verified' | 'incomplete';
  /** End-of-turn verify gate: 'passed' — the verify command exited 0 (possibly after fix
   *  rounds); 'failed' — non-zero even after `agent.verifyFixRounds`; 'unverified' — files were
   *  mutated but no verify command produced a signal. Undefined — no mutation. */
  verifyOutcome?: 'passed' | 'failed' | 'unverified';
  /** End-of-turn lint gate: 'passed' — the detected linter exited 0 on the files this turn
   *  touched (possibly after fix rounds); 'failed' — non-zero even after `agent.lintFixRounds`.
   *  Undefined — no linter detected, no lintable files changed, or no signal. */
  lintOutcome?: 'passed' | 'failed';
  /** End-of-turn review gate: 'clean' — an independent read-only critic found no defects in
   *  the diff; 'findings' — it did and one fix pass ran. Undefined — gate off, too few files
   *  changed, or no verdict. */
  reviewOutcome?: 'clean' | 'findings';
  /** Structured end-of-turn report, emitted for turns that changed files; the host persists it
   *  and the webview renders the ResultCard from it. */
  workReport?: import('../shared/workReport').WorkReportData;
}

/** "Why this model?" rationale from the picker, forwarded by routerProvider. */
export interface SelectionRationaleInfo {
  taskKind: string;
  picked?: string;
  entries: Array<{ model: string; selected: boolean; score: number; capability: number; runtime: number; preference: number; confidence: number; reason: string; skip?: string; keyless?: boolean }>;
}

export type AgentMode = 'plan' | 'agent' | 'ask';

export interface AgentOpts {
  messages: ChatMessage[];
  mode: AgentMode;
  /** Reasoning effort the USER picked for this session; undefined = never chosen. The router
   *  resolves undefined per candidate (free reasoning lanes default low — see
   *  routerProvider.effortForCandidate), so no caller may paper over it with a literal here. */
  effort?: ReasoningEffort;
  abortSignal?: AbortSignal;
  pinnedModel?: string;
  /** Host auto-approve toggle for this session — forwarded to the toolApproval policy. */
  autoApprove?: boolean;
  /** Tool-result aging level for this turn — mirrors the tiermux.agent.toolCompaction
   *  setting ('off' | 'light' | 'aggressive'). Threaded from host settings. */
  toolCompaction?: 'off' | 'light' | 'aggressive';
  /** Hard cap on model round-trips in one turn — mirrors `tiermux.agent.maxStepsPerTurn`.
   *  Omitted ⇒ the engine's default. */
  maxStepsPerTurn?: number;
  /** Fix-and-recheck rounds after the end-of-turn verify command fails — mirrors
   *  `tiermux.agent.verifyFixRounds`, threaded from host settings. 0 reports the failure
   *  without retrying; it never disables the gate itself (that is `verifyCommand: 'off'`). */
  verifyFixRounds?: number;
  /** Check declared-complete todos against the workspace before the turn ends — mirrors
   *  `tiermux.agent.auditTodos`. */
  auditTodos?: boolean;
  /** Fix-and-recheck rounds after the end-of-turn lint command fails — mirrors
   *  `tiermux.agent.lintFixRounds`, threaded from host settings. 0 reports the findings
   *  without retrying; it never disables the gate itself (that is `lintCommand: 'off'`). */
  lintFixRounds?: number;
  /** The host's consent verdict for THIS workspace's `.tiermux/hooks.json` hash — project
   *  hooks fire only when true; user hooks (`tiermux.agent.hooks`) always may. Undefined is
   *  treated as not-approved: hooks are opt-in, never default-on for a cloned repo. */
  hooksApproved?: boolean;
  /** End-of-turn independent review of the diff — mirrors `tiermux.agent.reviewGate`.
   *  Undefined defaults to on. */
  reviewGate?: boolean;
  /** The task list this turn inherits (a Continue after a step-cap pause). Injected into the
   *  system prompt when anything is unfinished; the engine keeps it current from todoWrite. */
  todos?: TodoItem[];
  /** Lazily builds the `<session_files>` block (files changed earlier this session, with their
   *  on-disk state). Called once per turn; the host owns the IO so the engine stays mechanical. */
  sessionFiles?: () => Promise<string | undefined>;
  /** `platform::modelId` keys to skip during Auto selection for this call only. Ignored when
   *  `pinnedModel` is set. */
  excludeModels?: string[];
  taskKind?: string;
  /** TierMux chat session id. */
  sessionId?: string;
  /** Per-turn request id. */
  requestId?: string;
  /** How many `@mentions` in the latest user message resolved into supplied context — see
   *  routing.ts's classifyTaskCore, which uses this to route "work from what I gave you" turns
   *  (e.g. "reformat this @notes.md") to `chat` instead of an ambiguous default. */
  mentionCount?: number;
  /** Skills the model may load on its own through the `skill` tool. */
  skills?: import('../context/skills').Skill[];

  onChunk: (text: string) => void;
  /** Retract the live text draft: a tentative chat reply turned out to be tool-planning narration
   *  (a tool call arrived in the same step), so the draft bubble must be cleared — that text is
   *  re-routed to the Chain-of-Thought block via `onReasoning`. */
  onRetractDraft?: () => void;
  onTool: (e: ToolEvent) => void;
  /** Live runCommand output while the command runs — `detail` is the accumulated tail (both
   *  streams, ~8KB cap), posted throttled by the tool. The host renders it on the tool card;
   *  the settled 'done' ToolEvent still carries the full capped result. */
  onToolOutput?: (toolCallId: string, detail: string) => void;
  onReasoning: (text: string) => void;
  onModel: (platform: string, model: string, runtimeName?: string) => void;
  onFailover: (from: string, reason: string) => void;
  onSelectionRationale?: (info: SelectionRationaleInfo) => void;
  onKeyRotated?: (info: { platform: string; keyIndex: number; keyTotal: number }) => void;
  onStep: (phase: string, label: string) => void;
  /** Called once the turn's model loop is running, with a way to inject a message MID-turn:
   *  `steer(text)` adds it to the model's input at the NEXT step boundary (ai v7 steering) and
   *  resolves true once accepted. False when no loop is there to take it (the turn ended, or it
   *  is between passes) — the host then queues the message exactly as before.
   *  `cancelSteer(text)` withdraws a still-pending steer (dropped at the next prepareStep). */
  onSteerReady?: (steer: (text: string) => Promise<boolean>, cancelSteer?: (text: string) => void) => void;
  /** Live cumulative output tokens for the status line. */
  onTokens?: (outputTokens: number) => void;
  /** Cross-turn readFile cache (session-scoped, host-owned): identical reads in later turns are
   *  served without re-running, validated by path size+mtime. Cleared by any non-read tool. */
  readCache?: Map<string, { result: string; stamps: string }>;
  onTodos: (todos: TodoItem[]) => void;
  /** Checkpoint baseline — fired by the v3 write tools AFTER reading a file's pre-write
   *  content but BEFORE mutating it (null = about to be created). The host wires this to
   *  CheckpointManager.record(); type-only vscode reference (erased at runtime — this file
   *  stays vscode-free). */
  onBeforeWrite?: (uri: import('vscode').Uri, before: string | null) => void;
  onAskUser: (questions: AskQuestion[]) => Promise<AskResult>;
  /** A tool call is paused pending approval — resolved by src/permissions/policy.ts. */
  onPermissionAsk?: (info: { title: string; pattern?: string | string[]; command?: string; toolName?: string }) => Promise<'once' | 'always' | 'reject'>;
  onError: (message: string) => void;
  onWarning?: (message: string) => void;
  /** Turn telemetry sink — set by runTurn itself (not callers); every model call the turn
   *  makes (planner, executor, judges, recap) reports its provider-measured usage here so
   *  WorkReportData.telemetry reflects the WHOLE turn. See src/shared/workReport.ts. */
  usageSink?: (info: { inputTokens: number; outputTokens: number; contextTokens: number; contextWindow?: number; model: string; pass?: number }) => void;
}

// Lazy/dynamic on purpose: everything under `./core/` imports `vscode` (workspace.fs, the
// toolset, the policy's config reads). This file itself stays vscode-free so it can run
// headlessly under plain Node — a static import here would drag the whole vscode-dependent
// agent core into any headless test that only imports this module for its types.
let runTurn: typeof import('./core/engine').runTurn | undefined;
async function loadCore(): Promise<typeof import('./core/engine').runTurn> {
  if (!runTurn) ({ runTurn } = await import('./core/engine'));
  return runTurn;
}

/** Agent mode: full tool loop, via the AI SDK. The trailing `_tools` param is unused — the
 *  engine builds its own tool set. The leading `router` argument is gone as of 2026-09-05
 *  (plan §4.2): it had been ignored since v3, and the Router it referred to no longer exists.
 *  Model selection lives in router/picker.ts. */
export async function runAgentStream(opts: AgentOpts, _tools?: unknown): Promise<AgentResult> {
  return (await loadCore())(undefined, { ...opts, mode: 'agent' });
}

/** Plan mode: read-only toolset (readFile/listDir/glob/grep) — the policy still gates anything
 *  mutating, and the mode filter drops those tools from the model's view entirely. */
export async function runPlanStream(opts: AgentOpts, _tools?: unknown): Promise<AgentResult> {
  return (await loadCore())(undefined, { ...opts, mode: 'plan' });
}

/** Ask mode: read-only Q&A — same toolset as plan, different system-prompt framing. */
export async function runAskStream(opts: AgentOpts, _tools?: unknown): Promise<AgentResult> {
  return (await loadCore())(undefined, { ...opts, mode: 'ask' });
}
