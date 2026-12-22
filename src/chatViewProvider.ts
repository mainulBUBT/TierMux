import * as vscode from 'vscode';
import * as fs from 'fs';
import { AsyncLocalStorage } from 'async_hooks';
import type { AskQuestion, AskResult, PlanDecision, ChatContent, ChatContentBlock, ChatMessage, Platform, TodoItem, CustomEndpoint, ReasoningEffort, PlanRunState } from './shared/types';
import type { SecretStore } from './config/secrets';
import type { SettingsStore } from './config/settingsStore';
import type { Catalog } from './catalog/catalog';
import type { UsageTracker } from './config/usage';
import type { UsageStore } from './config/usageStore';
import type { Mode } from './shared/types';
import { runAgentStream, runPlanStream, runAskStream, type AgentResult, type AgentOpts, type AgentMode, type ToolEvent, type SelectionRationaleInfo } from './agent/agent';
import { findTextInWorkspace } from './context/textSearch';
import { classifyTask, type TaskKind } from './agent/routing';

import { PRODUCT_NAME } from './shared/branding';
import { SETTINGS_META, defaultForSetting } from './settingsMeta';
import { AllModelsFailedError } from './router/errors';
import { routeOnceOrUndefined, utilityModelPreference } from './agent/core/routeOnce';
import { killSessionTasks, taskRegistryFor, formatTaskLine } from './agent/core/tools/taskRegistry';
import { peekTopModel, rationaleForServed, type SelectionRationale as PickerRationale } from './router/picker';
import type { McpManager } from './mcp/mcpManager';
import { CheckpointManager, type SerializedCheckpoint } from './edits/checkpoints';
import { isCatastrophic, isDangerous } from './edits/commandClassify';
import { effectiveRootUri } from './agent/core/tools/workspaceRoot';
import { statusLines } from './edits/gitSnapshot';
import type { ModelStatsStore, Vote } from './config/modelStats';
import { loadMcpRegistry, searchRemoteMcp } from './mcp/registry';
import type { McpRegistryItem, McpServerConfig } from './messages';
import type { AnnouncementItem, Attachment, ConfigPayload, InMessage, KeyStatusInfo, OutMessage, PlanDataPayload, SelectionRationale, AnsweredModel, SessionStatus, TranscriptMessage, TranscriptStep } from './messages';
import { renderLegacyMarkdown } from './shared/workReport';
import { fetchAnnouncements as fetchWorkerAnnouncements, markAnnouncementsSeen, unseenAnnouncementIds } from './catalog/announcements';
import { normalizeMcpServerConfig } from './mcp/mcpClient';
import { getNonce } from './util/nonce';
import { diagLog } from './util/diag';
import { SessionStore } from './sessionStore';
import { getPlatformInfo } from './providers';
import { parseSlash, resolveMentions, searchMentions } from './context/mentions';
import { shouldSteer } from './session/steer';
import { activeEditorRelPath, buildActiveEditorContext, buildDiagnosticsContext } from './context/activeContext';
import { contentToString } from './agent/content';
import { ATTACHMENT_FILE_FILTERS, IMAGE_BYTE_LIMIT, buildAttachmentFromUri, isSupportedAttachmentPath, kindForPath as kindFromName, lastPdfFailureReason, mimeForPath as mimeForName } from './util/extractAttachments';
import { estimateMessagesTokens } from './agent/budget';
import { TITLE_SYSTEM } from './agent/prompts';
import { addDecisions, formatDecisionsForPrompt } from './agent/planDecisions';
import { exploreQuestions, runExploreBatch, EXPLORE_PARALLEL } from './agent/exploreBatch';
import { runSubagent } from './agent/core/subagent';
import { loadProjectHooks, loadApprovedHooks, createHookRunner } from './hooks/hooks';
import { formatSessionFiles, readSessionFileStates } from './context/sessionFiles';
import { condenseHistory, shouldCondense, generateHandoff, capForHistory, condensableTokens } from './agent/condense';
import { appendLearned } from './context/userMemory';
import { invalidatePromptContext } from './context/promptContext';
import { resolveExecutionProfile } from './agent/executionProfile';
import { structurePlanSteps, formatStructuredSteps, formatPlanForCard, isCleanNumberedList, renderPlanMarkdown } from './agent/planStructurer';
import { continuePrompt, DEFAULT_AUTO_CONTINUE_ROUNDS, shouldAutoContinue, emptyLedger, recordRound } from './session/autoContinue';
import { deriveTitleFrom, looksLikeActionablePlan, sanitizeTitle, planStepsToTodos, titleDecision } from './session/titles';

import { loadSkills, invalidateSkillsCache, skillInstructions } from './context/skills';
import { fetchSkillCatalog, searchSkills } from './context/skillCatalog';
import { checkNpxAvailable, installSkillPackage } from './context/skillInstaller';
import { registerReadableRoot, isInsideRoot } from './agent/core/tools/resolvePath';
import { isLocalUrl } from './providers/localServers';

interface ChatDeps {
  secrets: SecretStore;
  settings: SettingsStore;
  catalog: Catalog;
  usage: UsageTracker;
  usageStore: UsageStore;
  mcp: McpManager;
  modelStats: ModelStatsStore;
  workspaceState: vscode.Memento;
  /** Directory for the per-session JSON files (see SessionStore). */
  sessionDir: string;
  /** Global (per-user) state — announcement seen/notified tracking lives here, alongside the catalog cache. */
  globalState: vscode.Memento;
  generateCommitMessage: () => Promise<void>;
  /** Plan-step structurer — injectable so the prose-fallback upgrade can be driven in tests. */
  structurePlanSteps?: (planText: string) => Promise<string[] | null>;
}

function tokenToAbortSignal(token: import('vscode').CancellationToken): AbortSignal {
  const ctrl = new AbortController();
  if (token.isCancellationRequested) ctrl.abort();
  else token.onCancellationRequested(() => ctrl.abort());
  return ctrl.signal;
}

const CURRENT_KEY = 'tiermux.currentSession';
const AUTO_APPROVE_KEY = 'tiermux.autoApprove';
/** workspaceState key for the .tiermux/hooks.json consent record { hash, decision } —
 *  per-workspace memento, so consent never leaks across folders. */
const HOOKS_CONSENT_KEY = 'tiermux.hooksConsent';
const MAX_SESSIONS = 50;
/** Tool calls that count as "Modifications" for a session's tab activity badge (see `Session.liveActivity`). */
const WRITE_TOOL_NAMES = new Set(['writeFile', 'createFile' /* legacy names */, 'editFile', 'deleteFile', 'runCommand']);

/** Build an AI Elements Plan payload from the agent's flat `TodoItem[]` list. The plan is a
 *  single section (the agent's todos are flat; sections exist for richer future sources) and
 *  mirrors the running/completed/pending state 1:1. */
function planDataFromTodos(title: string, todos: TodoItem[]): PlanDataPayload {
  const tasks = todos.map((t, i) => ({
    id: `task-${i + 1}`,
    title: t.content,
    completed: t.status === 'completed',
    running: t.status === 'in_progress',
    pending: t.status === 'pending',
  }));
  return {
    id: `plan-${Date.now()}`,
    title,
    createdAt: Date.now(),
    sections: [{ id: 'plan-steps', title: 'Steps', tasks }],
    totalTasks: tasks.length,
    completedTasks: tasks.filter((t) => t.completed).length,
  };
}

/** Deterministic end-of-turn footer built directly from todo state, not trusted to the model's
 *  self-report. Surfaces whenever the turn ends (stop-guardrail, round-cap, or plain completion)
 *  while the plan written THIS send still has unfinished items, so the user isn't left assuming
 *  the task actually finished. */
function incompleteTodosNote(allTodos: TodoItem[], remainingTodos: TodoItem[]): string {
  const doneCount = allTodos.length - remainingTodos.length;
  const list = remainingTodos
    .map((t) => `- ${t.content}${t.status === 'in_progress' ? ' (in progress)' : ''}`)
    .join('\n');
  return `\n\n---\n**Stopped with unfinished work — ${doneCount}/${allTodos.length} steps done.** Remaining:\n${list}`;
}

/** Why a turn stopped ITSELF (step cap or no-progress guard). Until 2026-09-05 both looked like
 *  completion; the host knows the reason from the wire, so the model is never asked to explain. */
function stopReasonNote(stopReason: NonNullable<AgentResult['stopReason']>, remaining: TodoItem[]): string {
  const list = remaining.length
    ? `\n\nRemaining:\n${remaining.map((t) => `- ${t.content}`).join('\n')}`
    : '';
  if (stopReason === 'budget') {
    return '\n\n---\n**Stopped at the step limit — this task is not finished.** Continue picks up from here '
      + 'with the full transcript, so nothing is repeated. For long unattended tasks, raise '
      + '`tiermux.agent.maxStepsPerTurn`.' + list;
  }
  if (stopReason === 'stuck') {
    return '\n\n---\n**Stopped: no progress — the model kept repeating the same tool call.** '
      + 'Continue to let it try again, say what to do differently, or pin a stronger model.' + list;
  }
  if (stopReason === 'provider') {
    return '\n\n---\n**Stopped: no model could answer right now (free limits or provider errors) — this task is not finished.** '
      + 'Continue picks up from here with the full transcript, so nothing is repeated.' + list;
  }
  return '';
}

/** Companion to {@link incompleteTodosNote}: a short deterministic brief for the success case,
 *  built the same way (from todo state, not the model's self-report) so a finished plan always
 *  ends with an explicit "here's what got done" recap instead of relying on the model to
 *  volunteer one. */
function completedTodosNote(allTodos: TodoItem[]): string {
  const list = allTodos.map((t) => `- ${t.content}`).join('\n');
  return `\n\n---\n**Completed all ${allTodos.length} steps:**\n${list}`;
}

/** A bare "keep going" message — NOT a fresh task. Weak models re-plan from scratch on these, so
 *  we splice in resume context (resumeContextBlock). Narrow on purpose: "continue but use
 *  TypeScript" must not match. */
const CONTINUATION_RE = /^(continue|keep going|go on|carry on|proceed|resume|go ahead|carry on then|finish it|finish|next|keep going please|continue please|yes continue)\b[\s!.]*$/i;
function isBareContinuation(text: string): boolean {
  const t = (text || '').trim();
  return t.length > 0 && t.split(/\s+/).length <= 4 && CONTINUATION_RE.test(t);
}

/** Resume context spliced into the MODEL-facing copy of a bare "continue" message (the displayed
 *  transcript still shows only what the user typed). Names the still-unfinished plan items so the
 *  model picks up exactly where it left off instead of restarting. */
function resumeContextBlock(remainingTodos: TodoItem[]): string {
  const list = remainingTodos
    .map((t) => `- ${t.content}${t.status === 'in_progress' ? ' (in progress)' : ''}`)
    .join('\n');
  return '[Resume context: the previous turn left the plan below unfinished. Continue from the work '
    + 'already done earlier in this conversation — do NOT restart or repeat completed steps. Update '
    + `the todo list as you finish each item.]\n\nRemaining items:\n${list}`;
}

/** Append a context block to a user message's content, preserving any attachment blocks. */
function withContextBlock(content: ChatContent, block: string): ChatContent {
  if (typeof content === 'string' || content == null) return `${content ?? ''}\n\n${block}`.trim();
  return [...content, { type: 'text', text: block }];
}

/** Append resume context to a user message's content, preserving any attachment blocks. */
function withResumeContext(content: ChatContent, remainingTodos: TodoItem[]): ChatContent {
  return withContextBlock(content, resumeContextBlock(remainingTodos));
}

/** Tag a user turn with the mode that governs it, only when the mode CHANGED. The transcript is
 *  one shared history: after Agent → Ask the model still sees its own editFile calls a few
 *  messages back and tries another. Only on change, so free-tier context isn't spent saying
 *  nothing new. */
function withModeTag(content: ChatContent, mode: AgentMode, previousMode: AgentMode | undefined): ChatContent {
  if (previousMode === undefined || previousMode === mode) return content;
  const can = mode === 'agent'
    ? 'You can edit files and run commands again.'
    : mode === 'plan'
      ? 'You can read and run read-only commands, but NOT edit files. Produce a plan, do not implement it.'
      : 'You can read and run read-only commands, but NOT edit files. Answer the question.';
  return withContextBlock(
    content,
    `[Mode changed: ${previousMode} → ${mode}. This mode governs from now on, whatever earlier `
    + `messages in this conversation did. ${can}]`,
  );
}

/** A short follow-up leaning on a pronoun or opening with a correction ("no fix it", "undo that")
 *  that weak models read as a contextless fresh request. Short messages only — a longer one
 *  usually names its own context. */
const AMBIGUOUS_FOLLOWUP_REF_RE = /\b(it|that|this|those|same|again|instead)\b/i;
const AMBIGUOUS_FOLLOWUP_START_RE = /^(no|nope|nah|don'?t|actually|wait|hm+|not (quite|really))\b/i;
function isAmbiguousFollowup(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  if (t.split(/\s+/).length > 10) return false;
  return AMBIGUOUS_FOLLOWUP_START_RE.test(t) || AMBIGUOUS_FOLLOWUP_REF_RE.test(t);
}

/** Find the most recent tool action(s) in history to anchor an ambiguous follow-up to. Prefers
 *  the last run of assistant tool_calls plus their tool results (what "it"/"that" almost always
 *  means right after a command); falls back to the last assistant text reply if no tool has run
 *  yet this session. */
function lastActionSummary(history: ChatMessage[]): string | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i] as any;
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const results = new Map<string, string>();
      for (let j = i + 1; j < history.length; j++) {
        const m2 = history[j] as any;
        if (m2?.role !== 'tool' || !m2.tool_call_id) break;
        results.set(m2.tool_call_id, typeof m2.content === 'string' ? m2.content : JSON.stringify(m2.content ?? ''));
      }
      const lines = msg.tool_calls.slice(0, 4).map((tc: any) => {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* leave empty */ }
        const argSummary = Object.entries(args).slice(0, 2).map(([k, v]) => `${k}=${String(v).slice(0, 80)}`).join(', ');
        const out = (results.get(tc.id) || '').slice(0, 400);
        return `- ${tc.function?.name}(${argSummary})${out ? ` → ${out}` : ''}`;
      });
      return lines.join('\n') || null;
    }
    if (msg?.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
      return msg.content.trim().slice(0, 400);
    }
  }
  return null;
}

/** Companion to {@link resumeContextBlock}: names the last action instead of the remaining plan,
 *  so a short pronoun-y follow-up resolves against what the agent just did rather than being read
 *  as a brand-new, unrelated request. */
function ambiguousFollowupBlock(summary: string): string {
  return '[Context note: the previous action in this conversation was:\n' + summary
    + '\n\nThe message below is a short follow-up and most likely refers to that action or its '
    + 'result — interpret it in that context rather than asking what "it"/"that" refers to, unless '
    + 'it is genuinely unrelated.]';
}

/** One chat session's full state: the persisted conversation plus the never-persisted runtime
 *  (in-flight run, approvals, checkpoints). Per-session ownership is what lets several agents run
 *  at once; the provider only tracks which one is viewed. */
interface Session {
  id: string;
  history: ChatMessage[];
  transcript: TranscriptMessage[];
  title?: string;
  titleGenerated: boolean;
  /** Messages sent while a turn was running: they wait for it instead of cancelling it, and run
   *  in order once it settles (drainQueued). Stop drops them. */
  queuedSends?: Array<Extract<InMessage, { type: 'sendMessage' }>>;
  /** The running turn's steering handle (AgentOpts.onSteerReady). Resolves false once no model loop
   *  is there to take a message, so a stale handle is harmless. See the sendMessage handler. */
  steer?: (text: string) => Promise<boolean>;
  steerCancel?: (text: string) => void;
  /** RequestIds whose steer is in flight — dequeue withdraws only those. */
  pendingSteer?: Set<string>;
  /** Failed title picks so far this run — see titleDecision. */
  titleAttempts?: number;
  /** Set when the user manually renamed this session — suppresses auto-title overrides
   *  from OC's `session.updated` so a user-chosen name sticks. */
  userRenamedTitle?: boolean;
  createdAt: number;
  updatedAt: number;

  activeRequestId?: string;
  cancel?: vscode.CancellationTokenSource;
  pendingApprovals: Map<string, (approved: boolean) => void>;
  pendingPermissions: Map<string, (response: 'once' | 'always' | 'reject') => void>;
  /** Tool kinds (e.g. `editFile`, `runCommand`) the user chose "Always" for this session — future
   *  calls to a listed tool auto-approve without re-asking. Session-scoped and in-memory (resets on
   *  reload). A dangerous command is NEVER added here, so it keeps prompting even after an "Always". */
  alwaysAllowTools: Set<string>;
  /** Mode the previous user turn in this session ran under, so a switch can be announced to the
   *  model in the transcript itself — see withModeTag. Undefined until the first turn. */
  lastMode?: AgentMode;
  /** Continues the host pressed itself since the user last sent a message. */
  autoContinues?: number;
  /** Cross-round progress ledger for auto-Continue: every path and completed todo this message
   *  has already moved, plus how many rounds in a row added nothing new (`stalled`). Reset by a
   *  user send. Plain arrays, because a session is persisted as JSON. */
  autoLedger?: { paths: string[]; todos: string[]; stalled: number };
  /** The mode a Continue should resume in — set wherever a turn ends paused. `lastMode` cannot serve:
   *  executePlanRun never updates it, so after Execute it still read 'plan'. */
  resumeMode?: AgentMode;
  approvalSeq: number;
  /** Ephemeral interactive cards (approvals / plan / askUser) awaiting a click, cached so
   *  they re-render when the user switches back to a session whose run is blocked on them. */
  cards: OutMessage[];
  voteCtx: Map<string, { taskKind: string; platform: string; model: string; last: Vote }>;
  pendingPlanUser?: ChatContent;
  /** The plan turn's own work (reads, greps, exitPlanMode) — the exploration behind the card.
   *  Committed to history with the request on approve/defer so the model keeps what it learned. */
  pendingPlanWork?: ChatMessage[];
  /** What the user answered to askUser during plan mode — shown on the plan card and carried into the
   *  saved file and the execution prompt. Kept across "discuss", cleared when the plan is decided. */
  planDecisions: PlanDecision[];
  /** URI of the plan MD file saved at proposal time — updated if the user edits steps before approving. */
  pendingPlanFile?: { uri: vscode.Uri; title: string; request?: string };
  /** In-flight `askUser` tool calls, keyed by OpenAI tool_call_id, awaiting a webview answer. */
  pendingAskUser: Map<string, (result: AskResult) => void>;
  /** True while an approved plan is being executed in Agent mode — drives the "Following the approved plan" header. */
  executingPlan?: boolean;
  /** Plan execution state — present while an approved plan is running or paused; persisted
   *  with the session so a reload can resume. */
  planRun?: PlanRunState;
  checkpoints: CheckpointManager;
  lastWindow: number;

  livePlatform?: string;
  liveModel?: string;
  liveRuntimeName?: string;
  lastStepLabel?: string;
  lastTodos?: TodoItem[];
  /** Cross-turn readFile cache (see AgentOpts.readCache). */
  readCache?: Map<string, { result: string; stamps: string }>;
  /** Coarse "what's it doing right now" label shown next to this session's title in the tab
   *  list — 'Text change' while the model is streaming an answer, 'Modifications' while it's
   *  writing/editing/deleting a file or running a command. Cleared (via setStatus) once the
   *  run leaves 'running'/'queued', so a finished/idle session shows no activity badge. */
  liveActivity?: string;
  /** Tool steps accumulated per active requestId, attached to the assistant transcript entry at
   *  turn completion so a re-rendered message (e.g. after "Revert to here") keeps its step list. */
  liveSteps: Map<string, TranscriptStep[]>;
  /** Last selection rationale reported for each in-flight requestId, so pushAssistantTurn can
   *  persist it on the transcript entry (the (?) popover must survive a reload). Same
   *  keyed-by-requestId lifecycle as liveSteps: set while running, drained at turn end. */
  liveRationale: Map<string, SelectionRationale>;
  /** The same, before display-name mapping — re-pointed at the served model when the turn ends. */
  liveRationaleRaw: Map<string, SelectionRationaleInfo>;
  /** Models that actually produced tokens for each in-flight requestId, aggregated per model in
   *  first-seen order (an agent turn fires one usage event per STEP, mostly the same model, so
   *  the events are summed rather than listed). Merged into liveRationale.answered on every
   *  change and drained with it at turn end. */
  liveAnswered: Map<string, AnsweredModel[]>;
  /** Provider-measured tokens for each in-flight requestId. The footer USED to read a
   *  before/after diff of the shared UsageTracker, so two chats running at once charged each
   *  other's tokens — and those numbers are persisted onto the transcript entry (audit
   *  2026-12-22). Same keyed-by-requestId lifecycle as liveSteps: filled by usageSink, drained
   *  by takeTurnUsage. */
  turnUsage: Map<string, { promptTokens: number; completionTokens: number; totalTokens: number }>;
  /** Task kind of the most recent selection — the re-posted rationale needs it on the wire. */
  liveTaskKind?: string;
  /** git-status snapshot (porcelain lines) captured just BEFORE each agent shell command runs,
   *  keyed by toolCallId — diffed against a just-after snapshot to attribute workspace edits to
   *  the agent's commands (see onTool in agentCallbacks). Edit-tool writes don't need this;
   *  they're attributed via CheckpointManager.record(). */
  commandBaselines: Map<string, Promise<Map<string, string>>>;
  /** Start time per toolCallId (first 'running'), diffed on settlement so toolStatus carries a
   *  real durationMs. Deleted on settlement — never grows past the calls in flight. */
  toolStartTimes: Map<string, number>;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  /** How many `@mentions` resolved into context on the most recent send — carried through to
   *  AgentOpts.mentionCount so routing (classifyTaskCore) can tell "content already supplied"
   *  turns apart from ambiguous ones without re-parsing the message text. Persists across a
   *  retry of the same turn (only overwritten by the next fresh send). */
  lastMentionCount?: number;
  /** Crash-recovery snapshot of the running turn's tool transcript, persisted after every tool
   *  completion and cleared once persistAgentTurn has committed the authoritative copy. */
  inProgressTurn?: { requestId: string; workMessages: ChatMessage[] };
}

interface StoredSession {
  id: string;
  /** Undefined until the one-shot title pick commits (see maybeGenerateTitle). Persisting the
   *  UNPICKED state matters: baking a derived stand-in in here used to make hydrateSession
   *  infer "a title was already generated", so a session persisted mid-generation never got
   *  its real title after a reload. */
  title?: string;
  /** Persisted explicitly rather than inferred from `title` — the inference could not tell a
   *  real generated title apart from a derived stand-in. */
  titleGenerated?: boolean;
  ts: number;
  transcript: TranscriptMessage[];
  model?: string;
  reasoningEffort?: string;
  /** The user renamed this session by hand — its title is locked against all auto-titling,
   *  persisted so the protection survives a reload (see maybeGenerateTitle/hydrateSession). */
  userRenamedTitle?: boolean;
  /** Full model-facing conversation history. Persisted (in addition to `transcript`, the UI
   *  display log) so the model's actual memory of the conversation survives a VSCode/extension
   *  restart — without this, every session reload wiped the LLM-facing history back to empty
   *  even though the user still saw their past messages onscreen. */
  history?: ChatMessage[];
  /** Present only if the last run for this session never finished (e.g. the extension host
   *  crashed mid-turn). Recovered into `history` on the next hydrate — see hydrateSession(). */
  inProgressTurn?: { requestId: string; workMessages: ChatMessage[] };
  /** The last todo list this session showed, persisted so a "continue" after a reload can still
   *  splice the remaining items into the resume message (see withResumeContext). */
  lastTodos?: TodoItem[];
  /** Mode of the last user turn, persisted so a mode change after a reload still gets the
   *  transcript's [Mode changed] note instead of silently changing tools. */
  lastMode?: AgentMode;
  /** Mode a paused turn must resume in. Persisted so a read-only Ask/Plan pause recovered after a
   *  reload cannot resume with Agent tools. */
  resumeMode?: AgentMode;
  /** Tool kinds the user chose "Always" for, persisted so the per-tool allowlist survives a reload
   *  instead of re-prompting. Stored as an array (Set isn't JSON-serializable). */
  alwaysAllowTools?: string[];
  /** Per-turn edit checkpoints, persisted so "Revert to here" / "Undo all" still restore real
   *  file content after an extension host restart. Without this, CheckpointManager was rebuilt
   *  empty on every hydrate — the revert button stayed visible and the confirm dialog still
   *  fired, but silently restored 0 files, quietly breaking a promise the UI kept making. */
  checkpoints?: SerializedCheckpoint[];
  /** Plan-execution state for the first-class plan runner — persisted so an interrupted plan
   *  survives a reload. A stored `running` state is demoted to `paused` on hydrate (the run
   *  itself died with the window) and the webview offers Resume. */
  planRun?: PlanRunState;
}

/**
 * Discover the model list for an OpenAI-compatible endpoint.
 */
async function fetchOpenAICompatModels(
  baseUrl: string,
  key: string | undefined,
  extraHeaders?: Record<string, string>,
  endpointType?: CustomEndpoint['type'],
): Promise<string[]> {
  const base = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = { Accept: 'application/json', ...(extraHeaders ?? {}) };
  // Anthropic's Messages API authenticates with x-api-key + a pinned version header, not a
  // Bearer token — using Bearer here gets a 401 even with a valid key.
  if (endpointType === 'anthropic-messages') {
    if (key) headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
  } else if (key) {
    headers.Authorization = `Bearer ${key}`;
  }

  const tryFetch = async (url: string): Promise<{ ok: boolean; status: number; body: unknown }> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
      const body = res.ok ? await res.json().catch(() => undefined) : undefined;
      return { ok: res.ok, status: res.status, body };
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await tryFetch(`${base}/models`);
  if (!res.ok && res.status === 404 && !/\/v1$/i.test(base)) {
    res = await tryFetch(`${base}/v1/models`);
  }
  if (!res.ok) {
    throw new Error(
      res.status === 401 || res.status === 403
        ? 'Unauthorized — check the API key for this endpoint.'
        : `Endpoint returned HTTP ${res.status} for /models.`,
    );
  }

  const raw = res.body as { data?: unknown; models?: unknown } | unknown[] | undefined;
  const list = Array.isArray(raw) ? raw
    : Array.isArray((raw as { data?: unknown })?.data) ? (raw as { data: unknown[] }).data
    : Array.isArray((raw as { models?: unknown })?.models) ? (raw as { models: unknown[] }).models
    : [];
  const ids = list
    .map((entry) => typeof entry === 'string' ? entry : String((entry as { id?: unknown })?.id ?? '').trim())
    .filter((id): id is string => !!id);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/** Helper to resolve the display name for a custom endpoint (or built-in platform). */
function displayNameForEntry(entry: { platform: string; modelId: string }, deps: ChatDeps): string {
  if (entry.platform === 'custom') {
    const epId = entry.modelId.split('::')[0];
    const endpoint = deps.settings.getCustomEndpoint(epId);
    return endpoint?.name ?? 'Custom';
  }
  // Display name ("OpenRouter", "Kilo Gateway"), not the raw platform id — the "Why this
  // model?" popover and failover notices are user-facing, and "kilo/nvidia/…" read like a
  // different provider than the one the picker names (2026-08-31).
  return getPlatformInfo(entry.platform as import('./shared/types').Platform)?.name ?? entry.platform;
}

/** Provider label for a turn's footer: the router-reported name, else the pinned model's
 *  platform, so an empty or errored turn never shows a blank `/modelId`. */
function turnPlatformLabel(pinnedModel: string | undefined, reported: { runtimeName?: string; platform?: string } | undefined, deps: ChatDeps): string {
  if (reported?.runtimeName) return reported.runtimeName;
  if (reported?.platform) {
    if (reported.platform === 'custom') return 'Custom';
    return getPlatformInfo(reported.platform as import('./shared/types').Platform)?.name ?? reported.platform;
  }
  // No run metadata — use the pinned platform (the model the user actually picked).
  const pinned = pinnedModel && pinnedModel !== 'auto' ? pinnedModel.split('::')[0] : undefined;
  if (!pinned) return '';
  if (pinned === 'custom') {
    const epId = (pinnedModel!.split('::')[1] || '').split('::')[0];
    return deps.settings.getCustomEndpoint(epId)?.name ?? 'Custom';
  }
  return getPlatformInfo(pinned as import('./shared/types').Platform)?.name ?? pinned;
}

/** Bare modelId for a turn's footer: the model that ACTUALLY served wins; the pin (prefix
 *  stripped) is only the fallback for turns with no run metadata. */
function turnModelLabel(pinnedModel: string | undefined, reportedModel: string | undefined): string | undefined {
  if (reportedModel) return reportedModel;
  return (pinnedModel && pinnedModel !== 'auto')
    ? pinnedModel.includes('::') ? pinnedModel.split('::').slice(1).join('::') : pinnedModel
    : undefined;
}

/** If the response ends with a question or an invitation for input ("?", "Let me know which",
 *  "Which one would you prefer"), extract the last paragraph as the prompt text. */

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'tiermux.chat';
  private view?: vscode.WebviewView;
  private sessions = new Map<string, Session>();
  /** The session currently displayed in the webview (runs in OTHER sessions keep going). */
  private viewedSessionId: string;
  /** Per-session tab status (idle/queued/running/needsApproval/finished). */
  private statusOf = new Map<string, SessionStatus>();
  private ready = false;
  private outQueue: OutMessage[] = [];
  /** Per-dispatch view context: which session the SENDING webview is looking at. Every
   *  `current()`/`viewedSessionId` read inside a message handler resolves through this.
   *  Outside dispatch (run callbacks, toasts) the store is empty and reads fall back to
   *  the sidebar's viewedSessionId. */
  private viewAls = new AsyncLocalStorage<{ sessionId: string }>();
  /** Sessions whose task registry already has a UI push subscription (realtime badge). */
  private taskWatch = new Set<string>();
  private mcpRegistry?: McpRegistryItem[];
  private mcpStartRequested = false;
  /** Concurrency cap state: sessions with a live agent run + the FIFO of waiting starts. */
  private runningSessions = new Set<string>();
  private runQueue: Array<{ sessionId: string; resolve: () => void }> = [];
  /** One background-approval notification per (sessionId, requestId). */
  private approvalNotified = new Set<string>();
  private approvalSeqGlobal = 0;
  /** Pending permissionAsk ids that Auto-approve would have run (not dangerous). */
  private autoApprovableAsks = new Set<string>();
  /** Workspace-level Auto-approve toggle (composer): when true the permission policy runs
   *  commands/edits without a prompt (dangerous commands still ask). Defaults to true. */
  autoApprove = true;

  constructor(private readonly extensionUri: vscode.Uri, private readonly deps: ChatDeps) {
    this.autoApprove = deps.workspaceState.get<boolean>(AUTO_APPROVE_KEY, true);
    this.store = new SessionStore<StoredSession>(deps.sessionDir, deps.workspaceState, MAX_SESSIONS);
    const stored = this.store.load();

    for (const s of stored) this.sessions.set(s.id, this.hydrateSession(s));
    this.viewedSessionId = this.createSession().id;
    deps.secrets.onDidChange(() => void this.sendConfig());
    deps.settings.onDidChange(() => void this.sendConfig());
  }

  /** Slash-command skills: bundled, global (`~/.claude/skills`, `~/.agents/skills`) and per-workspace.
   *  Cached in memory, invalidated via fs.watch. */
  private skills() {
    return loadSkills(this.extensionUri.fsPath, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
  }

  private newSessionId(): string {
    return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  /** Build a fresh, empty session (for New chat). */
  private createSession(): Session {
    const now = Date.now();
    const s: Session = {
      id: this.newSessionId(),
      history: [],
      transcript: [],
      title: undefined,
      titleGenerated: false,
      createdAt: now,
      updatedAt: now,
      pendingApprovals: new Map(),
      pendingPermissions: new Map(),
      alwaysAllowTools: new Set(),
      approvalSeq: 0,
      voteCtx: new Map(),
      cards: [],
      pendingAskUser: new Map(),
      planDecisions: [],
      checkpoints: new CheckpointManager(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath),
      lastWindow: 0,
      liveSteps: new Map(),
      turnUsage: new Map(),
      liveRationale: new Map(),
      liveRationaleRaw: new Map(),
      liveAnswered: new Map(),
      commandBaselines: new Map(),
      toolStartTimes: new Map(),
      model: undefined,
      reasoningEffort: undefined,
    };
    this.sessions.set(s.id, s);
    return s;
  }

  /** Rehydrate a persisted session with empty runtime state. If the last run never finished
   *  (an `inProgressTurn` was left behind — a crash mid-turn), its partial tool transcript is
   *  merged into `history` so the agent's memory of that work isn't silently lost, and a visible
   *  transcript note tells the user what happened. */
  private hydrateSession(s: StoredSession): Session {
    const recovered = s.inProgressTurn?.workMessages;
    const transcript = s.transcript ?? [];
    if (recovered?.length) {
      transcript.push({
        role: 'assistant',
        text: `⚠️ The previous run in this chat didn't finish (the extension likely restarted mid-task). Recovered ${recovered.length} tool step(s) from before the interruption — you can continue from here.`,
        ts: Date.now(),
      });
    }
    return {
      id: s.id,
      history: recovered?.length ? [...(s.history ?? []), ...recovered] : (s.history ?? []),
      transcript,
      title: s.title,
      // Explicit flag first; the `title`-based inference is the back-compat path for sessions
      // stored before it was persisted. 'Starting Conversation' was the old small-talk stand-in
      // and is still not treated as a generated title.
      titleGenerated: s.titleGenerated
        ?? (!!(s.title && s.title.trim() !== 'Starting Conversation') || !!s.userRenamedTitle),
      pendingApprovals: new Map(),
      pendingPermissions: new Map(),
      alwaysAllowTools: new Set(s.alwaysAllowTools ?? []),
      lastTodos: s.lastTodos,
      lastMode: s.lastMode,
      resumeMode: s.resumeMode,
      approvalSeq: 0,
      voteCtx: new Map(),
      cards: [],
      pendingAskUser: new Map(),
      planDecisions: [],
      checkpoints: new CheckpointManager(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, s.checkpoints),
      lastWindow: 0,
      liveSteps: new Map(),
      turnUsage: new Map(),
      liveRationale: new Map(),
      liveRationaleRaw: new Map(),
      liveAnswered: new Map(),
      commandBaselines: new Map(),
      toolStartTimes: new Map(),
      createdAt: s.ts ?? Date.now(),
      updatedAt: s.ts ?? Date.now(),
      model: s.model,
      reasoningEffort: s.reasoningEffort as ReasoningEffort | undefined,
      // A stored 'running' plan died with the window — demote to 'paused' so the webview can
      // offer Resume instead of showing a plan that claims to still be executing.
      planRun: s.planRun ? (s.planRun.status === 'running' ? { ...s.planRun, status: 'paused' } : s.planRun) : undefined,
    };
  }

  /** The session the CURRENT message sender is viewing — the ALS store inside a dispatch,
   *  the sidebar's viewedSessionId everywhere else (run callbacks, toasts, timers). */
  private viewedId(): string {
    return this.viewAls.getStore()?.sessionId ?? this.viewedSessionId;
  }

  /** True when the sidebar is looking at this session — the gate for "don't toast me
   *  about a session I'm watching". */
  private viewedAnywhere(sessionId: string): boolean {
    return sessionId === this.viewedSessionId;
  }

  /** The session currently displayed in the webview. User-action entry points operate on it. */
  private current(): Session {
    const s = this.sessions.get(this.viewedId());
    if (s) return s;

    return this.createSession();
  }

  private readonly store: SessionStore<StoredSession>;

  /** What the UI shows while a session is still untitled. Deliberately NOT derived from the
   *  first message: a derived stand-in looks like a real title, so replacing it later reads as
   *  the app changing its mind (see maybeGenerateTitle). The old `deriveTitle(session)` helper
   *  that produced that stand-in is gone with it. */
  private static readonly UNTITLED_SESSION = 'New chat';

  /** Push the current session's title into the webview header; the chrome shows just the brand. */
  private updateViewTitle(): void {
    if (this.view) this.view.title = PRODUCT_NAME;

    const s = this.sessions.get(this.viewedId());
    if (s) this.post({ type: 'sessionTitle', sessionId: s.id, title: s.title?.trim() || ChatViewProvider.UNTITLED_SESSION });
  }

  /** Save one session's conversation into the session list (most-recent first). */
  private persist(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    // An empty chat still carries a user-chosen title: `userRenamedTitle` is the user's own
    // decision to keep forever, and skipping the save meant a rename before the first message
    // reverted to "New chat" on the next reload (and blocked auto-title, since the flag never
    // reached disk) (audit 2026-12-22).
    if (s.transcript.length || s.userRenamedTitle) {
      this.store.save({
        id: s.id, title: s.title, titleGenerated: s.titleGenerated, ts: Date.now(), transcript: s.transcript,
        model: s.model, reasoningEffort: s.reasoningEffort, history: s.history, inProgressTurn: s.inProgressTurn,
        userRenamedTitle: s.userRenamedTitle,
        lastTodos: s.lastTodos, alwaysAllowTools: s.alwaysAllowTools.size ? [...s.alwaysAllowTools] : undefined,
        lastMode: s.lastMode, resumeMode: s.resumeMode,
        checkpoints: s.checkpoints.toJSON(),
        planRun: s.planRun,
      });
    }
    if (sessionId === this.viewedId()) void this.deps.workspaceState.update(CURRENT_KEY, sessionId);
    this.updateViewTitle();
    this.postSessionList();
  }

  /** Mark a run as in-progress right before invoking the agent runner, so a crash mid-turn can
   *  be recovered on next load (see hydrateSession()). Every call site pairs this with
   *  clearInProgressTurn() once the run settles normally. */
  private beginInProgressTurn(s: Session, requestId: string): void {
    s.inProgressTurn = { requestId, workMessages: [] };
  }

  /** Drop the crash-recovery snapshot once a run finishes normally — persistAgentTurn() has
   *  already committed the authoritative transcript into `history` by this point, so the
   *  snapshot would otherwise just be redundant (and stale on the NEXT run if left set). Keyed
   *  on requestId so a superseded/abandoned run's late finally can't clear a newer run's snapshot. */
  private clearInProgressTurn(s: Session, requestId: string): void {
    if (s.inProgressTurn?.requestId === requestId) s.inProgressTurn = undefined;
  }

  private setStatus(sessionId: string, status: SessionStatus): void {
    this.statusOf.set(sessionId, status);

    if (status !== 'running' && status !== 'queued') {
      const s = this.sessions.get(sessionId);
      if (s) s.liveActivity = undefined;
    }
    this.postSessionList();
  }

  private postSessionList(): void {
    const sessions = Array.from(this.sessions.values())
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map((s) => ({
        id: s.id,
        title: s.title?.trim() || ChatViewProvider.UNTITLED_SESSION,
        status: this.statusOf.get(s.id) ?? 'idle',
        activity: s.liveActivity,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      }));
    this.post({ type: 'sessionList', sessions });
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;

    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')],
    };
    view.webview.html = this.getHtml(view.webview);
    view.webview.onDidReceiveMessage((m: InMessage) => {
      this.onMessage(m).catch((e) => {
        // A throw anywhere in a handler (e.g. checkpoints.begin() shelling out to git and
        // failing) would otherwise become a silent unhandled rejection, leaving the webview's
        // busy/loading state stuck forever with no way for the user to recover but reloading.
        console.error('[tiermux] onMessage handler failed', m.type, e);
        const s = this.current();
        this.post({ type: 'busy', sessionId: s.id, busy: false });
        this.post({ type: 'error', sessionId: s.id, message: e instanceof Error ? e.message : String(e) });
      });
    });
    this.updateViewTitle();
  }

  /** Dismissible "new models added" banner above the composer, mirroring the
   *  native toast in extension.ts's notifyNewModels(). */
  postNewModels(message: string): void {
    this.post({ type: 'newModelsAvailable', message });
  }

  /** Dismissible "new providers available" banner above the composer, mirroring
   *  postNewModels — fires when a brand-new provider is registered from the catalog. */
  postNewProviders(message: string): void {
    this.post({ type: 'newProvidersAvailable', message });
  }

  /** Operator tips/announcements. Served by the catalog worker's `/announcements` endpoint
   *  (URL derived from `tiermux.catalog.url`), newest-first — see catalog/announcements.ts.
   *  Failures are swallowed — tips are non-critical and must never block the panel. */
  private lastAnnouncements: AnnouncementItem[] = [];
  private lastAnnouncementsUpdated: string | undefined;
  async fetchAnnouncements(): Promise<void> {
    const base = vscode.workspace.getConfiguration('tiermux').get<string>('catalog.url', '');
    const res = await fetchWorkerAnnouncements(base);
    if (res) this.postAnnouncements(res.items, res.lastUpdated);
  }

  /** Push an announcements snapshot (already newest-first) to the webview with the current
   *  unseen count. Public so the extension's background catalog tick can refresh the feed and
   *  the dot without waiting for the webview to become visible. */
  postAnnouncements(items: AnnouncementItem[], lastUpdated?: string): void {
    this.lastAnnouncements = items;
    this.lastAnnouncementsUpdated = lastUpdated;
    const unseenIds = unseenAnnouncementIds(this.deps.globalState, items);
    this.post({ type: 'announcements', items, lastUpdated, unseen: unseenIds.length, unseenIds });
  }

  private post(msg: OutMessage): void {
    if (!this.view || !this.ready) this.outQueue.push(msg);
    else void this.view.webview.postMessage(msg);
  }

  /** Post an ephemeral interactive card (approval/plan/askUser) AND cache it on the session,
   *  so it re-renders if the user switches away and back while it's still pending. */
  private postCard(s: Session, msg: OutMessage): void {
    s.cards.push(msg);
    // Broadcast, not viewed-gated: every view keeps per-session pane state, so whichever
    // window is watching this session renders the card live; the rest cache it for switch.
    this.post(msg);
  }

  /** Drop cached cards matching a predicate (e.g. once an approval is resolved). */
  private removeCards(s: Session, pred: (m: OutMessage) => boolean): void {
    s.cards = s.cards.filter((m) => !pred(m));
  }

  requestEditApproval(req: { path: string; title: string; kind: 'write' | 'delete' }): Promise<boolean | undefined>;
  requestEditApproval(sessionId: string, requestId: string, req: { path: string; title: string; kind: 'write' | 'delete' }): Promise<boolean | undefined>;
  requestEditApproval(sessionIdOrReq: string | { path: string; title: string; kind: 'write' | 'delete' }, requestId?: string, req?: { path: string; title: string; kind: 'write' | 'delete' }): Promise<boolean | undefined> {

    if (typeof sessionIdOrReq !== 'string') return Promise.resolve(undefined);
    const sessionId = sessionIdOrReq;
    const s = this.sessions.get(sessionId);
    if (!this.view || !s || !requestId || !req) return Promise.resolve(undefined);
    try { this.view.show?.(true); } catch { /* reveal is best-effort */ }
    const id = `edit-${++this.approvalSeqGlobal}`;
    return new Promise<boolean | undefined>((resolve) => {
      s.pendingApprovals.set(id, resolve);
      this.postCard(s, { type: 'editApproval', sessionId, requestId, id, path: req.path, title: req.title, kind: req.kind });
      this.maybeNotifyApproval(sessionId, requestId, s);
    });
  }

  /** Ask the user to approve/deny a tool call the permission policy paused, inline in the
   *  run's own session. Three-way response: once / always / reject. */
  requestPermissionAsk(sessionId: string, requestId: string, ask: { title: string; pattern?: string | string[]; command?: string; dangerous?: boolean }): Promise<'once' | 'always' | 'reject'> {
    const s = this.sessions.get(sessionId);
    if (!this.view || !s) return Promise.resolve('reject'); // nowhere to ask → deny rather than hang
    try { this.view.show?.(true); } catch { /* reveal is best-effort */ }
    const id = `perm-${++this.approvalSeqGlobal}`;
    return new Promise<'once' | 'always' | 'reject'>((resolve) => {
      s.pendingPermissions.set(id, (r) => { this.autoApprovableAsks.delete(id); resolve(r); });
      if (!ask.dangerous) this.autoApprovableAsks.add(id);
      this.postCard(s, { type: 'permissionAsk', sessionId, requestId, id, ...ask });
      this.maybeNotifyApproval(sessionId, requestId, s);
    });
  }

  private settlePermission(s: Session, id: string, response: 'once' | 'always' | 'reject'): void {
    const resolve = s.pendingPermissions.get(id);
    if (!resolve) return;
    s.pendingPermissions.delete(id);
    this.removeCards(s, (c) => c.type === 'permissionAsk' && c.id === id);
    resolve(response);
    this.approvalNotified.delete(`${s.id}:${s.activeRequestId ?? ''}`);
    if (s.activeRequestId) this.setStatus(s.id, 'running');
  }

  /** Turning Auto-approve on releases the cards it would have skipped; dangerous ones keep waiting. */
  private releaseAutoApprovableAsks(): void {
    for (const s of this.sessions.values()) {
      for (const id of [...s.pendingPermissions.keys()]) {
        if (!this.autoApprovableAsks.has(id)) continue;
        this.settlePermission(s, id, 'once');
        this.post({ type: 'approvalDismissed', sessionId: s.id, id, approved: true });
      }
    }
  }

  /** One background-approval notification per run, plus flipping the tab to "needs approval". */
  private maybeNotifyApproval(sessionId: string, requestId: string, s: Session): void {
    if (this.viewedAnywhere(sessionId)) return;
    const key = `${sessionId}:${requestId}`;
    if (this.approvalNotified.has(key)) return;
    this.approvalNotified.add(key);
    this.setStatus(sessionId, 'needsApproval');
    const name = s.title?.trim() || 'A session';
    void vscode.window.showInformationMessage(`${name} needs your approval to continue.`, 'Switch to it')
      .then((choice) => { if (choice === 'Switch to it') this.openSession(sessionId); });
  }

  /** A session the user is not looking at finished its run — say so once, like the approval
   *  notice. Not while queued messages remain: the session is about to run again. */
  private notifyFinishedInBackground(s: Session): void {
    if (this.viewedAnywhere(s.id) || s.queuedSends?.length) return;
    const name = s.title?.trim() || 'A session';
    void vscode.window.showInformationMessage(`${name} finished.`, 'Switch to it')
      .then((choice) => { if (choice === 'Switch to it') this.openSession(s.id); });
  }

  /** Resolve every outstanding approval in a session (cancel / stop) so the agent never hangs,
   *  and pull the cards off the webview so a stale click is visibly a no-op. */
  private settlePendingApprovals(s: Session, approved: boolean): void {
    const approvalIds = new Set(s.pendingApprovals.keys());
    for (const resolve of s.pendingApprovals.values()) resolve(approved);
    s.pendingApprovals.clear();

    const permissionIds = new Set(s.pendingPermissions.keys());
    for (const resolve of s.pendingPermissions.values()) resolve('reject');
    s.pendingPermissions.clear();
    if (approvalIds.size) {
      this.removeCards(s, (c) => c.type === 'editApproval' && approvalIds.has(c.id));
    }
    if (permissionIds.size) {
      this.removeCards(s, (c) => c.type === 'permissionAsk' && permissionIds.has(c.id));
    }
    for (const id of approvalIds) this.post({ type: 'approvalDismissed', sessionId: s.id, id });
    for (const id of permissionIds) this.post({ type: 'approvalDismissed', sessionId: s.id, id });
    // The one-notification-per-run guard is keyed `${sessionId}:${requestId}` and otherwise only
    // cleared by an ANSWERED card. A stopped/cancelled run left its key behind forever — one per
    // turn, for the life of the window (audit 2026-12-22).
    const prefix = `${s.id}:`;
    for (const key of this.approvalNotified) if (key.startsWith(prefix)) this.approvalNotified.delete(key);
  }

  /** Resolve every in-flight in-chat `askUser` prompt as 'cancelled' so the agent loop never hangs.
   *  Also posts a dismissed message per entry so the webview can disable the card (otherwise
   *  the card stays interactive even though the agent loop has already moved on). */
  private settlePendingAskUser(s: Session): void {
    if (s.pendingAskUser.size === 0) return;

    const callIds = Array.from(s.pendingAskUser.keys());
    const requestId = s.activeRequestId ?? '';
    for (const callId of callIds) {
      this.removeCards(s, (c) => c.type === 'askUserPrompt' && c.callId === callId);
      this.post({ type: 'askUserDismissed', sessionId: s.id, requestId, callId });
    }
    for (const resolve of s.pendingAskUser.values()) resolve({ status: 'cancelled', answers: [] });
    s.pendingAskUser.clear();
  }

  /** In-chat backing for the `askUser` tool: posts an askUserPrompt card and resolves with the
   *  result ('cancelled' when there is no UI). callId is the tool_call_id, so the answer lands on
   *  the right call. */
  private requestAskUser(s: Session, requestId: string, callId: string, questions: AskQuestion[]): Promise<AskResult> {
    if (!this.view) return Promise.resolve({ status: 'cancelled', answers: [] });
    try { this.view.show?.(true); } catch { /* reveal is best-effort */ }
    return new Promise<AskResult>((resolve) => {
      s.pendingAskUser.set(callId, resolve);
      this.postCard(s, { type: 'askUserPrompt', sessionId: s.id, requestId, callId, questions });
    });
  }

  private flushQueue(): void {
    const queued = this.outQueue.splice(0);
    for (const m of queued) void this.view?.webview.postMessage(m);
  }

  private maxConcurrent(): number {
    return Math.max(1, vscode.workspace.getConfiguration('tiermux.agent').get<number>('maxConcurrentRuns', 3));
  }

  /** Resolves once no agent run is live or waiting for a slot. */
  async whenIdle(): Promise<void> {
    while (this.runningSessions.size > 0 || this.runQueue.length > 0) await new Promise((r) => setTimeout(r, 2_000));
  }

  /** Acquire a concurrent-run slot, queueing (tab marked "queued") at the cap. The returned
   *  function releases it and starts the next queued run whose session still exists. */
  private async acquireRunSlot(sessionId: string): Promise<() => void> {
    if (!this.runningSessions.has(sessionId) && this.runningSessions.size >= this.maxConcurrent()) {
      this.setStatus(sessionId, 'queued');
      await new Promise<void>((resolve) => this.runQueue.push({ sessionId, resolve }));
    }
    this.runningSessions.add(sessionId);
    this.setStatus(sessionId, 'running');
    return () => {
      this.runningSessions.delete(sessionId);
      while (this.runQueue.length) {
        const next = this.runQueue.shift()!;
        if (this.sessions.has(next.sessionId)) { next.resolve(); break; }
      }
    };
  }

  /** Reveal the chat and submit a prompt programmatically (editor commands). */
  async submitExternal(text: string, mode: Mode): Promise<void> {
    await vscode.commands.executeCommand('tiermux.chat.focus');

    await new Promise((r) => setTimeout(r, 150));
    const requestId = `ext-${Date.now()}`;
    const s = this.current();
    // The command decides what the turn may do, so reflect that mode in the composer too;
    // otherwise the UI can show Agent while this run is Ask (or vice versa).
    this.post({ type: 'setMode', sessionId: s.id, mode });
    this.post({ type: 'userEcho', sessionId: s.id, requestId, text });
    // No reasoningEffort: editor commands use the same router default as the composer.
    // Forcing 'off' made every Fix/Refactor/Test action ignore a reasoning model.
    await this.handleSend({ type: 'sendMessage', requestId, text, mode, model: 'auto' });
  }

  /** A session with nothing in it yet — no messages, no in-flight run, nothing awaiting a click.
   *  activeRequestId is set at the very start of a send (before the run queue), so a
   *  queued/running session never reads as empty. */
  private static isEmptySession(s: Session): boolean {
    return s.transcript.length === 0
      && s.history.length === 0
      && !s.activeRequestId
      && !s.inProgressTurn
      && s.pendingApprovals.size === 0
      && s.pendingPermissions.size === 0
      && s.pendingAskUser.size === 0;
  }

  newChat(): void {
    // An untouched session IS the new chat: re-viewing it instead of creating another one
    // stops the + / New chat path from stacking an empty session per click.
    const cur = this.current();
    if (ChatViewProvider.isEmptySession(cur)) {
      this.postToView({ type: 'switchSession', sessionId: cur.id, messages: [] });
      this.post({ type: 'busy', sessionId: cur.id, busy: false });
      void this.sendConfig();
      return;
    }

    const s = this.createSession();
    this.viewedSessionId = s.id;
    void this.deps.workspaceState.update(CURRENT_KEY, s.id);
    // A real new session orphans every OTHER still-empty one — drop them so the in-memory
    // list never accumulates one empty chat per historic + press (empty sessions were never
    // persisted, so this loses nothing).
    for (const [id, other] of this.sessions) {
      if (id !== s.id && ChatViewProvider.isEmptySession(other)) {
        this.sessions.delete(id);
        this.statusOf.delete(id);
      }
    }
    this.postSessionList();
    this.postToView({ type: 'switchSession', sessionId: s.id, messages: [] });
    this.post({ type: 'busy', sessionId: s.id, busy: false }); // reset the composer if a run was in flight
    void this.sendConfig();
    this.updateViewTitle();
  }

  /** Post switchSession/newChat replies to the sidebar webview only (never queued behind
   *  `ready` — the transcript must land even if config is still coming). */
  private postToView(msg: OutMessage): void {
    if (this.view) void this.view.webview.postMessage(msg);
  }

  /** Re-push config to the webview (e.g. after an external settings change). */
  refresh(): void {
    void this.sendConfig();
  }

  /** Open the Models/settings panel (from the native title-bar gear). */
  async toggleSettingsPanel(): Promise<void> {
    await vscode.commands.executeCommand('tiermux.chat.focus');
    this.post({ type: 'toggleSettings' });
  }

  /** Open the Tips & Announcements page (from the new-announcement toast's View button). */
  async showAnnouncements(): Promise<void> {
    await vscode.commands.executeCommand('tiermux.chat.focus');
    this.post({ type: 'openAnnouncements' });
  }

  /** Compact the conversation (from the native title bar). */
  async compact(): Promise<void> {
    await vscode.commands.executeCommand('tiermux.chat.focus');
    await this.handleCompact(this.current());
  }

  /** Write a standalone handoff note for the current session and copy it to the clipboard
   *  (from the native title bar) — read-only, unlike compact(); the session is untouched. */
  async handoff(): Promise<void> {
    await vscode.commands.executeCommand('tiermux.chat.focus');
    await this.handleHandoff(this.current());
  }

  /** Browse past chats and reopen one (native QuickPick). */
  async showHistory(): Promise<void> {
    await vscode.commands.executeCommand('tiermux.chat.focus');
    this.persist(this.viewedId());
    this.postSessionList();
    this.post({ type: 'toggleHistory' });
  }

  /** Rename a stored session (also updates the live title if it's a live session). */
  private renameSession(id: string, title: string): void {
    const s = this.sessions.get(id);
    if (s) {
      s.title = title;
      s.userRenamedTitle = true; // user-chosen name sticks — don't let OC's title override it
      this.persist(id);
      return;
    }

    this.store.patch(id, (x) => { x.title = title; });
  }

  /** Inline rename of the current session from the webview header. */
  private handleRenameSession(title: string): void {
    const t = title.trim();
    const s = this.current();
    if (!t || t === s.title) return;
    s.title = t;
    s.userRenamedTitle = true; // user-chosen name sticks — auto-titling never overrides it
    this.persist(s.id); // saves + pushes the new title to chrome and webview header
  }

  /** Switch the viewed session. Does NOT cancel the session we're leaving — its run
   *  keeps going in the background. */
  openSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s || id === this.viewedSessionId) return;
    this.viewedSessionId = id;
    void this.deps.workspaceState.update(CURRENT_KEY, id);
    this.postSessionList();
    this.postToView({ type: 'switchSession', sessionId: id, messages: s.transcript });
    this.post({ type: 'busy', sessionId: id, busy: !!s.activeRequestId });

    this.postLiveRunState(s);
    this.postCheckpoints(s);
    void this.sendConfig();
    this.updateViewTitle();
  }

  /** Re-send the viewed session's live UI state (a running turn's start/step/todos, pending
   *  cards). Needed on both a tab switch and a webview-only reload (Cmd+R). */
  private postLiveRunState(s: Session): void {
    if (s.activeRequestId) {
      const rid = s.activeRequestId;
      this.post({ type: 'assistantStart', sessionId: s.id, requestId: rid, platform: s.livePlatform ?? '', model: s.liveModel ?? '' });
      if (s.lastStepLabel) this.post({ type: 'agentStep', sessionId: s.id, requestId: rid, phase: 'thinking', label: s.lastStepLabel });
      if (s.lastTodos && s.lastTodos.length) this.post({ type: 'todos', sessionId: s.id, requestId: rid, todos: s.lastTodos, followingPlan: !!s.executingPlan });
    }
    for (const card of s.cards) this.post(card);
  }

  /** Deleting a chat also discards code it changed that was never committed (a real commit
   *  clears every session's checkpoints, so this is a no-op then). Confirms first; a decline
   *  re-posts the session list because the webview already removed the row. */
  private async deleteSession(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (s) {
      const cps = s.checkpoints.list();
      if (cps.length) {
        const files = await s.checkpoints.changedFiles(cps[0].id);
        if (files.length) {
          const plural = files.length > 1;
          const choice = await vscode.window.showWarningMessage(
            `Delete this chat? ${files.length} uncommitted file change${plural ? 's' : ''} it made will also be reverted.`,
            { modal: true },
            'Delete && Revert',
          );
          if (choice !== 'Delete && Revert') { this.postSessionList(); return; }
          await s.checkpoints.restore(cps[0].id);
        }
      }
    }
    this.stopRun(id); // cancel only this session's run — it's about to be deleted
    killSessionTasks(id); // its background tasks must not orphan past the session (Stop alone ends a TURN, not the server)
    this.sessions.delete(id);
    this.statusOf.delete(id);
    this.store.remove(id);
    this.taskWatch.delete(id); // its registry died with killSessionTasks above
    // The sidebar must move off the deleted session.
    if (this.viewedSessionId === id) {
      const nextId = this.store.ids().find((x) => this.sessions.has(x));
      if (nextId) this.openSession(nextId);
      else {
        const s = this.createSession();
        this.viewedSessionId = s.id;
        void this.deps.workspaceState.update(CURRENT_KEY, s.id);
        this.postToView({ type: 'switchSession', sessionId: s.id, messages: [] });
        this.post({ type: 'busy', sessionId: s.id, busy: false });
        this.postSessionList();
        void this.sendConfig();
        this.updateViewTitle();
      }
    }
    this.postSessionList();
  }


  private async onMessage(m: InMessage): Promise<void> {
    // Snapshot the viewed session for this whole dispatch: every current()/viewedId()
    // read below resolves to it, so interleaved dispatches each keep their snapshot.
    return this.viewAls.run({ sessionId: this.viewedSessionId }, () => this.dispatch(m));
  }

  private async dispatch(m: InMessage): Promise<void> {
    switch (m.type) {
      case 'ready': {
        this.ready = true;
        this.flushQueue();
        // Transcript first — it is all in memory. The config (secret reads, MCP) follows; the
        // webview renders without it and repaints when it lands.
        const t0 = Date.now();
        this.postSessionList();
        const s = this.current();
        this.post({ type: 'switchSession', sessionId: s.id, messages: s.transcript });
        this.post({ type: 'busy', sessionId: s.id, busy: !!s.activeRequestId });
        this.postLiveRunState(s);
        this.postCheckpoints(s);
        await this.sendConfig();
        diagLog('view.ready', `transcript=${s.transcript.length} config=${Date.now() - t0}ms`);
        void this.fetchAnnouncements();
        break;
      }
      case 'switchSession':
        this.openSession(m.sessionId);
        break;
      case 'requestConfig':
        await this.sendConfig();
        break;
      case 'listBackgroundTasks':
        this.postBackgroundTasks(this.current().id);
        break;
      case 'stopBackgroundTask':
        taskRegistryFor(this.current().id).stop(m.taskId, 'the /tasks popover');
        this.postBackgroundTasks(this.current().id);
        break;
      case 'getAnnouncements':
        void this.fetchAnnouncements();
        break;
      case 'resumePlan': {
        // Resume a plan run that was paused by a window reload (or an aborted run): the
        // persisted planRun state carries the step statuses; executePlanRun continues from
        // currentStep with the session's persisted history as context.
        const s = this.current();
        if (s.planRun && s.planRun.status === 'paused') {
          const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          s.executingPlan = true;
          this.post({ type: 'planExecuting', sessionId: s.id, requestId, executing: true });
          await this.executePlanRun(s, requestId);
        }
        break;
      }
      case 'markAnnouncementsSeen': {
        // `ids` = the one tip card the user just expanded; no ids = "Mark all read".
        const ids = Array.isArray(m.ids) ? new Set(m.ids) : null;
        const target = ids ? this.lastAnnouncements.filter((a) => ids.has(a.id)) : this.lastAnnouncements;
        await markAnnouncementsSeen(this.deps.globalState, target);
        this.postAnnouncements(this.lastAnnouncements, this.lastAnnouncementsUpdated);
        break;
      }
      case 'sendMessage': {
        const target = this.current();
        // Steering (2026-11-24): a plain message that arrives while the turn is still running joins
        // the model's input at its NEXT step boundary, instead of waiting for the whole turn (an
        // agent turn can run for minutes). A slash command, an attachment or a mode change is a new
        // request and queues as before (session/steer.ts decides). So does anything the loop cannot
        // take — the handle resolves false once no model loop is running.
        // Never awaited: the steer promise resolves only at delivery (next step boundary, minutes
        // during a tool run), which left the bubble stuck "queued" (live repro 2026-12-12). Park it
        // in queuedSends at once (cancel/drain already handle those); the steered echo lands only on
        // confirmed delivery — agent verifiably received it — and not-delivered just stays queued.
        if (target.activeRequestId && shouldSteer({
          canSteer: !!target.steer, text: m.text, attachments: m.attachments?.length ?? 0,
          runningMode: target.lastMode, sentMode: m.mode,
        })) {
          (target.queuedSends ??= []).push(m);
          (target.pendingSteer ??= new Set()).add(m.requestId);
          this.post({ type: 'queuedMessage', sessionId: target.id, requestId: m.requestId, state: 'steering' });
          void target.steer!(m.text).then((delivered) => {
            target.pendingSteer?.delete(m.requestId);
            if (!this.sessions.has(target.id)) return;
            const i = (target.queuedSends ?? []).findIndex((q) => q.requestId === m.requestId);
            if (!delivered) {
              if (i >= 0) this.post({ type: 'queuedMessage', sessionId: target.id, requestId: m.requestId, state: 'queued' });
              return;
            }
            if (i < 0) return; // already drained as its own turn; handleSend echoed it
            target.queuedSends!.splice(i, 1);
            this.post({ type: 'userEcho', sessionId: target.id, requestId: m.requestId, text: m.text, steered: true });
            // Keep it in the visible transcript too (review 2026-11-25, finding 2): userEcho alone
            // loses the bubble on a session switch or reload while the reply that references it
            // stays. historyLen is left unset on purpose — the message lands in s.history via
            // workMessages at turn end, and reverting to this entry rebuilds history honestly.
            target.transcript.push({ role: 'user', text: m.text, requestId: m.requestId, ts: Date.now() });
            this.persist(target.id);
          }).catch(() => {
            target.pendingSteer?.delete(m.requestId);
            if (this.sessions.has(target.id) && (target.queuedSends ?? []).some((q) => q.requestId === m.requestId)) {
              this.post({ type: 'queuedMessage', sessionId: target.id, requestId: m.requestId, state: 'queued' });
            }
          });
          break;
        }
        if (target.activeRequestId || target.queuedSends?.length) {
          (target.queuedSends ??= []).push(m);
          this.post({ type: 'queuedMessage', sessionId: target.id, requestId: m.requestId, state: 'queued' });
          break;
        }
        // Sent as queued, but the turn ended before it arrived: it still needs its bubble.
        if (m.queued) this.post({ type: 'userEcho', sessionId: target.id, requestId: m.requestId, text: m.text });
        await this.handleSend(m);
        break;
      }
      case 'dequeue': {
        // Chip pull-back: drop the queued/steering send; withdraw a pending steer engine-side.
        const t = this.sessions.get(m.sessionId ?? this.viewedId());
        const i = (t?.queuedSends ?? []).findIndex((q) => q.requestId === m.requestId);
        if (t && i >= 0) {
          const item = t.queuedSends![i];
          t.queuedSends!.splice(i, 1);
          if (t.pendingSteer?.delete(m.requestId)) t.steerCancel?.(item.text);
        }
        break;
      }
      case 'approvePlan':
        await this.handleApprovePlan(m);
        break;
      case 'executePlan':
        await this.handleExecutePlan(m);
        break;
      case 'deferPlan':
        this.handleDeferPlan(m);
        break;
      case 'resume':
        await this.handleResume(m);
        break;
      case 'askUserResponse': {
        const s = this.sessions.get(m.sessionId ?? this.viewedId());
        const resolve = s?.pendingAskUser.get(m.callId);
        if (s && resolve) {
          s.pendingAskUser.delete(m.callId);
          this.removeCards(s, (c) => c.type === 'askUserPrompt' && c.callId === m.callId);
          resolve(m.cancelled ? { status: 'dismissed', answers: [] } : { status: 'answered', answers: m.answers ?? [] });
        }
        break;
      }
      case 'renameSession':
        this.handleRenameSession(m.title);
        break;
      case 'renameSessionById':
        if (m.sessionId && m.title) this.renameSession(m.sessionId, m.title);
        break;
      case 'deleteSessionById':
        if (m.sessionId) await this.deleteSession(m.sessionId);
        break;
      case 'cancel':
        this.stopRun(m.sessionId ?? this.viewedId());
        break;
      case 'editApprovalResponse': {
        const s = this.sessions.get(m.sessionId ?? this.viewedId());
        const resolve = s?.pendingApprovals.get(m.id);
        if (s && resolve) {
          s.pendingApprovals.delete(m.id);
          this.removeCards(s, (c) => c.type === 'editApproval' && c.id === m.id);
          resolve(m.approved);
          this.approvalNotified.delete(`${s.id}:${s.activeRequestId ?? ''}`);
          if (s.activeRequestId) this.setStatus(s.id, 'running');
        }
        break;
      }
      case 'permissionAskResponse': {
        const s = this.sessions.get(m.sessionId ?? this.viewedId());
        if (s) this.settlePermission(s, m.id, m.response);
        break;
      }
      case 'openPlanFile': {
        await vscode.window.showTextDocument(vscode.Uri.parse(m.uri));
        break;
      }
      case 'vote': {
        const s = this.current();
        const ctx = s.voteCtx.get(m.requestId);
        if (ctx) {
          this.deps.modelStats.recordVote(ctx.taskKind, ctx.platform, ctx.model, m.vote, ctx.last);
          ctx.last = m.vote;
        }
        break;
      }
      case 'setFallbackConfig':
        await this.deps.settings.setFallback(m.entries);
        break;
      case 'setEndpoint': {
        // The platform's stored key goes wherever this points: TLS, or a local server.
        let ok = false;
        try { const u = new URL(m.url.trim()); ok = u.protocol === 'https:' || (u.protocol === 'http:' && isLocalUrl(u.href)); } catch { /* not a URL */ }
        if (!ok) { void vscode.window.showErrorMessage(`TierMux: endpoint must be an https:// URL (or http:// on localhost/LAN): ${m.url}`); break; }
        await this.deps.settings.setEndpoint(m.platform, m.url);
        break;
      }
      case 'resetEndpoint':
        await this.deps.settings.resetEndpoint(m.platform);
        break;
      case 'setKey':
        await vscode.commands.executeCommand('tiermux.setApiKey', m.platform);
        break;
      case 'setProviderEnabled':
        await this.deps.settings.setProviderEnabled(m.platform, m.enabled);
        break;
      case 'addKey': {
        const info = getPlatformInfo(m.platform);
        const key = await vscode.window.showInputBox({
          prompt: `Add another API key for ${info?.name ?? m.platform} (it will be added to the rotation pool)`,
          password: true,
          ignoreFocusOut: true,
          placeHolder: 'Paste key here',
        });
        if (key?.trim()) {
          await this.deps.secrets.addKey(m.platform, key.trim());
          void this.sendConfig();
        }
        break;
      }
      case 'removeKeyAt': {
        const keys = await this.deps.secrets.getKeys(m.platform);
        const target = keys[m.index];
        if (target) {
          await this.deps.secrets.removeKey(m.platform, target);
          void this.sendConfig();
        }
        break;
      }
      case 'setModelKey': {
        const ok = await this.deps.secrets.setModelKey(m.platform, m.modelId, m.key);
        if (!ok) void vscode.window.showWarningMessage('TierMux: API key was empty — nothing saved.');
        void this.sendConfig();
        break;
      }
      case 'clearModelKey': {
        await this.deps.secrets.clearModelKey(m.platform, m.modelId);
        void this.sendConfig();
        break;
      }
      case 'setCloudflareAccountId': {
        await this.deps.secrets.setCloudflareAccountId(m.accountId);
        void this.sendConfig();
        break;
      }
      case 'clearCloudflareAccountId': {
        await this.deps.secrets.clearCloudflareAccountId();
        void this.sendConfig();
        break;
      }
      case 'attachFromWorkspace':
        await this.attachFromWorkspace();
        break;
      case 'attachFromDataUrl':
        await this.attachFromDataUrl(m);
        break;
      case 'addSelection':
        await this.addSelectionToChat();
        break;
      case 'mentionQuery':
        await this.handleMentionQuery(m);
        break;
      case 'grepQuery':
        await this.handleGrepQuery(m);
        break;
      case 'openGrepResult':
        await this.openGrepResult(m.path, m.line);
        break;
      case 'compact':
        await this.handleCompact(this.current());
        break;
      case 'editMcp':
        await vscode.commands.executeCommand('workbench.action.openSettingsJson');
        break;
      case 'reconnectMcp':
        await this.deps.mcp.reconnect();
        await this.sendConfig();
        break;
      case 'addMcpServer':
        await this.addMcpServer(m.item);
        break;
      case 'removeMcpServer':
        await this.removeMcpServer(m.name);
        break;
      case 'saveMcpServer':
        await this.saveMcpServer(m.name, m.config, m.originalName);
        break;
      case 'setMcpServerEnabled':
        await this.setMcpServerEnabled(m.name, m.enabled);
        break;
      case 'searchMcpRegistry':
        try {
          const items = await searchRemoteMcp(m.query);
          this.post({ type: 'mcpRegistryResults', queryId: m.queryId, items });
        } catch (e) {
          this.post({ type: 'mcpRegistryResults', queryId: m.queryId, items: [], error: e instanceof Error ? e.message : String(e) });
        }
        break;
      case 'loadSkillCatalog':
        this.post({ type: 'skillCatalog', items: await fetchSkillCatalog(this.extensionUri.fsPath) });
        break;
      case 'searchSkillRegistry':
        try {
          this.post({ type: 'skillSearchResults', queryId: m.queryId, items: await searchSkills(m.query) });
        } catch (e) {
          this.post({ type: 'skillSearchResults', queryId: m.queryId, items: [], error: e instanceof Error ? e.message : String(e) });
        }
        break;
      case 'installSkill': {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) { void vscode.window.showErrorMessage('TierMux: open a workspace folder first.'); break; }
        if (!(await checkNpxAvailable())) {
          void vscode.window.showErrorMessage(
            'TierMux: skill packages need Node.js (npx) on PATH. Install Node.js, then try again.',
            'Install Node.js',
          ).then((choice) => { if (choice === 'Install Node.js') void vscode.env.openExternal(vscode.Uri.parse('https://nodejs.org/')); });
          break;
        }
        const channel = vscode.window.createOutputChannel('TierMux Skills');
        channel.appendLine(`$ npx skills add ${m.item.source}${m.item.skill ? ` --skill ${m.item.skill}` : ''} -y`);
        const res = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `TierMux: installing ${m.item.name}…` },
          () => installSkillPackage(root, m.item.source, m.item.skill, (chunk) => channel.append(chunk)),
        );
        if (res.ok) {
          invalidateSkillsCache(this.extensionUri.fsPath, root);
          void this.sendConfig();
          this.post({ type: 'notice', sessionId: this.current().id, icon: 'check', text: `Skill "${m.item.name}" installed — run it with /${m.item.skill ?? m.item.id}.` });
        } else {
          channel.show(true);
          void vscode.window.showErrorMessage(`TierMux: could not install ${m.item.name} — see "TierMux Skills" output.`);
        }
        break;
      }
      case 'uninstallSkill': {
        const sk = this.skills().get(m.name);
        if (!sk?.removablePath) break;   // bundled, or already gone
        const choice = await vscode.window.showWarningMessage(
          `Remove the "${m.name}" skill?`, { modal: true, detail: sk.removablePath }, 'Remove',
        );
        if (choice !== 'Remove') break;
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(sk.removablePath), { recursive: true, useTrash: true });
          invalidateSkillsCache(this.extensionUri.fsPath, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
          void this.sendConfig();
          this.post({ type: 'notice', sessionId: this.current().id, icon: 'check', text: `Skill "${m.name}" removed.` });
        } catch (e) {
          void vscode.window.showErrorMessage(`TierMux: could not remove ${m.name} — ${e instanceof Error ? e.message : String(e)}`);
        }
        break;
      }
      case 'clearUsage': {

        const clearChoice = await vscode.window.showWarningMessage(
          'Clear all lifetime usage data? This resets the persistent token and est. $ saved counters. This cannot be undone.',
          { modal: true },
          'Clear',
        );

        this.post({ type: 'usageTotals', totals: this.currentUsageTotals(this.current()) });
        if (clearChoice !== 'Clear') break;
        await this.deps.usageStore.clear();
        this.deps.usage.reset();

        this.post({ type: 'usageTotals', totals: this.currentUsageTotals(this.current()) });
        void this.sendConfig();
        this.post({ type: 'notice', sessionId: this.viewedId(), text: 'Usage data cleared.', icon: 'trash' });
        break;
      }
      case 'restoreCheckpoint':
        await this.handleRestoreCheckpoint(this.current(), m.id);
        break;
      case 'diffCheckpointFile': {
        // WorkReportData.changedFiles carry tool-arg paths (workspace-relative), while
        // CheckpointManager snapshots are keyed by absolute uri.toString(). Resolve bare
        // relative paths against the workspace root; real URIs pass through untouched.
        const s = this.current();
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        const uriStr = m.uri.includes('://') || !root ? m.uri : vscode.Uri.joinPath(root, m.uri).toString();
        void Promise.resolve(s.checkpoints.openDiff(m.id, uriStr)).catch(() => {
          this.post({ type: 'notice', sessionId: s.id, text: 'Could not open the diff for that file.' });
        });
        break;
      }
      case 'revertTo':
        await this.handleRevertTo(this.current(), m.requestId);
        break;
      case 'copyText':
        await vscode.env.clipboard.writeText(m.text);
        break;
      case 'setUtilityModel':
        await vscode.workspace.getConfiguration('tiermux').update('utilityModel', m.model, vscode.ConfigurationTarget.Global);
        await this.sendConfig();
        break;
      case 'setCompletionsModel':
        await vscode.workspace.getConfiguration('tiermux').update('completions.model', m.model, vscode.ConfigurationTarget.Global);
        await this.sendConfig();
        break;
      case 'setExtensionSetting': {
        if (!SETTINGS_META.some((meta) => meta.key === m.key)) break;
        await vscode.workspace.getConfiguration('tiermux').update(m.key, m.value, vscode.ConfigurationTarget.Global);
        await this.sendConfig();
        break;
      }
      case 'openKeybinding':
        await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', m.command);
        break;
      case 'setAutoApprove':
        this.autoApprove = m.enabled;
        await this.deps.workspaceState.update(AUTO_APPROVE_KEY, m.enabled);
        if (m.enabled) this.releaseAutoApprovableAsks();
        break;
      case 'newChat':
        this.newChat();
        break;

      case 'addCustomEndpoint': {

        const name = m.name.trim();
        if (name.length < 1 || name.length > 40) {
          void vscode.window.showWarningMessage('Endpoint name must be 1-40 characters.');
          break;
        }
        const existing = this.deps.settings.getCustomEndpoints();
        if (existing.some((ep) => ep.name.toLowerCase() === name.toLowerCase())) {
          void vscode.window.showWarningMessage(`An endpoint named "${name}" already exists.`);
          break;
        }

        if (!/^https?:\/\/.+/i.test(m.baseUrl)) {
          void vscode.window.showWarningMessage('Base URL must start with http:// or https://');
          break;
        }

        const id = 'c_' + Math.random().toString(36).slice(2, 8);
        const endpoint: CustomEndpoint = {
          id,
          name,
          baseUrl: m.baseUrl.replace(/\/+$/, ''),
          type: m.endpointType,
          models: [],
          createdAt: Date.now(),
        };
        await this.deps.settings.upsertCustomEndpoint(endpoint);
        void this.sendConfig();
        break;
      }
      case 'updateCustomEndpoint': {
        const endpoint = this.deps.settings.getCustomEndpoint(m.id);
        if (!endpoint) {
          void vscode.window.showWarningMessage('Endpoint not found.');
          break;
        }
        const updated = { ...endpoint };
        if (m.name !== undefined) {
          const name = m.name.trim();
          if (name.length < 1 || name.length > 40) {
            void vscode.window.showWarningMessage('Endpoint name must be 1-40 characters.');
            break;
          }
          if (name.toLowerCase() !== endpoint.name.toLowerCase() && this.deps.settings.getCustomEndpoints().some((ep) => ep.id !== m.id && ep.name.toLowerCase() === name.toLowerCase())) {
            void vscode.window.showWarningMessage(`An endpoint named "${name}" already exists.`);
            break;
          }
          updated.name = name;
        }
        if (m.baseUrl !== undefined) {
          if (!/^https?:\/\/.+/i.test(m.baseUrl)) {
            void vscode.window.showWarningMessage('Base URL must start with http:// or https://');
            break;
          }
          updated.baseUrl = m.baseUrl.replace(/\/+$/, '');
        }
        if (m.extraHeaders !== undefined) updated.extraHeaders = m.extraHeaders;
        if (m.endpointType !== undefined) updated.type = m.endpointType;
        await this.deps.settings.upsertCustomEndpoint(updated);

        const { invalidateCustomProvider } = await import('./providers/index.js');
        invalidateCustomProvider(m.id);
        void this.sendConfig();
        break;
      }
      case 'removeCustomEndpoint': {

        const endpoint = this.deps.settings.getCustomEndpoint(m.id);
        await this.deps.settings.removeCustomEndpoint(m.id);

        await this.deps.secrets.clearCustomKey(m.id);
        if (endpoint) {
          for (const model of endpoint.models) {
            await this.deps.secrets.clearCustomModelKey(m.id, model.modelId);
          }
        }

        const fallback = this.deps.settings.getFallback().filter((e) => !e.modelId.startsWith(m.id + '::'));
        await this.deps.settings.setFallback(fallback);

        const { invalidateCustomProvider } = await import('./providers/index.js');
        invalidateCustomProvider(m.id);
        void this.sendConfig();
        break;
      }
      case 'setCustomEndpointKey': {
        if (m.key === null || m.key === '') {
          await this.deps.secrets.clearCustomKey(m.id);
        } else {
          await this.deps.secrets.setCustomKey(m.id, m.key);
        }
        void this.sendConfig();
        break;
      }
      case 'addCustomModel': {
        const endpoint = this.deps.settings.getCustomEndpoint(m.endpointId);
        if (!endpoint) {
          void vscode.window.showWarningMessage('Endpoint not found.');
          break;
        }

        const modelId = m.modelId.trim();
        if (modelId.length < 1 || modelId.length > 200) {
          void vscode.window.showWarningMessage('Model ID must be 1-200 characters.');
          break;
        }
        if (/\s|::/.test(modelId)) {
          void vscode.window.showWarningMessage('Model ID cannot contain whitespace or ::');
          break;
        }
        if (endpoint.models.some((em) => em.modelId === modelId)) {
          void vscode.window.showWarningMessage(`Model "${modelId}" already exists in this endpoint.`);
          break;
        }

        endpoint.models.push({
          modelId,
          displayName: m.displayName,
          supportsTools: m.supportsTools,
          supportsVision: m.supportsVision,
          supportsReasoning: m.supportsReasoning,
          tags: m.tags && m.tags.length ? m.tags : undefined,
        });
        await this.deps.settings.upsertCustomEndpoint(endpoint);

        const fallback = this.deps.settings.getFallback();
        const maxPriority = Math.max(0, ...fallback.map((e) => e.priority));
        fallback.push({
          platform: 'custom',
          modelId: `${m.endpointId}::${modelId}`,
          enabled: false,
          priority: maxPriority + 1,
        });
        await this.deps.settings.setFallback(fallback);
        void this.sendConfig();
        break;
      }
      case 'removeCustomModel': {
        const endpoint = this.deps.settings.getCustomEndpoint(m.endpointId);
        if (!endpoint) {
          void vscode.window.showWarningMessage('Endpoint not found.');
          break;
        }

        endpoint.models = endpoint.models.filter((em) => em.modelId !== m.modelId);
        await this.deps.settings.upsertCustomEndpoint(endpoint);

        const fallback = this.deps.settings.getFallback().filter((e) => !(e.platform === 'custom' && e.modelId === `${m.endpointId}::${m.modelId}`));
        await this.deps.settings.setFallback(fallback);

        await this.deps.secrets.clearCustomModelKey(m.endpointId, m.modelId);
        void this.sendConfig();
        break;
      }
      case 'setCustomModelCaps': {
        const endpoint = this.deps.settings.getCustomEndpoint(m.endpointId);
        if (!endpoint) { void vscode.window.showWarningMessage('Endpoint not found.'); break; }
        const model = endpoint.models.find((em) => em.modelId === m.modelId);
        if (!model) { void vscode.window.showWarningMessage(`Model "${m.modelId}" not found.`); break; }
        if (m.supportsTools !== undefined) model.supportsTools = m.supportsTools;
        if (m.supportsVision !== undefined) model.supportsVision = m.supportsVision;
        if (m.supportsReasoning !== undefined) model.supportsReasoning = m.supportsReasoning;
        await this.deps.settings.upsertCustomEndpoint(endpoint);
        void this.sendConfig();
        break;
      }
      case 'fetchCustomEndpointModels': {
        const endpoint = this.deps.settings.getCustomEndpoint(m.id);
        if (!endpoint) {
          this.post({ type: 'customEndpointModels', id: m.id, models: [], error: 'Endpoint not found.' });
          break;
        }
        try {
          const key = await this.deps.secrets.getCustomKey(m.id);
          const models = await fetchOpenAICompatModels(endpoint.baseUrl, key, endpoint.extraHeaders, endpoint.type);
          this.post({ type: 'customEndpointModels', id: m.id, models });
        } catch (e) {
          this.post({ type: 'customEndpointModels', id: m.id, models: [], error: e instanceof Error ? e.message : String(e) });
        }
        break;
      }
    }
  }

  private async attachFromWorkspace(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: 'Attach',
      filters: ATTACHMENT_FILE_FILTERS,
    });
    if (!picked) return;
    for (const uri of picked) {
      try {
        if (!isSupportedAttachmentPath(uri.fsPath)) {
          this.post({ type: 'notice', sessionId: this.viewedId(), text: `Skipped ${vscode.workspace.asRelativePath(uri)} — unsupported file type. Attach images, PDFs, or documents.` });
          continue;
        }
        const attachment = await buildAttachmentFromUri(uri, 'pick');
        this.post({ type: 'attachmentAdded', attachment });
        this.warnIfPdfTextExtractionFailed(attachment);
      } catch (e) {
        this.post({ type: 'error', sessionId: this.viewedId(), message: `Could not read ${uri.fsPath}: ${e instanceof Error ? e.message : e}` });
      }
    }
  }

  /** PDF text extraction fails silently (extractPdfText swallows parse errors) — surface it
   *  so the user isn't left guessing why the model later refuses or answers from nothing. */
  private warnIfPdfTextExtractionFailed(attachment: Attachment): void {
    if (attachment.kind === 'pdf' && !attachment.text) {
      // Only a real MALFUNCTION is an error here: a scan (no text layer) is handled by the webview
      // converting pages to images next, but a library that failed to load makes every PDF look
      // like a scan and must be named.
      const why = lastPdfFailureReason();
      if (!why || why.startsWith('getText returned no text')) return;
      this.post({
        type: 'notice',
        sessionId: this.viewedId(),
        text: `Couldn't read text from "${attachment.name}" — the PDF reader failed (${why.slice(0, 300)}). Falling back to sending the pages as images.`,
      });
    }
  }

  /** Add the active editor's selection (or whole file) as a context chip. */
  async addSelectionToChat(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { void vscode.window.showInformationMessage('Open a file and select some code first.'); return; }
    const sel = editor.selection;
    const useWhole = sel.isEmpty;
    const code = useWhole ? editor.document.getText() : editor.document.getText(sel);
    if (!code.trim()) { void vscode.window.showInformationMessage('Nothing selected.'); return; }
    const path = vscode.workspace.asRelativePath(editor.document.uri);
    // Insert as an `@path#start-end` mention (resolved from disk at send time by
    // resolveMentions), matching how a typed/picked @-mention behaves, instead of a
    // separate attachment chip.
    const mention = useWhole ? path : `${path}#${sel.start.line + 1}-${sel.end.line + 1}`;
    await vscode.commands.executeCommand('tiermux.chat.focus');
    this.post({ type: 'insertMention', text: mention });
  }

  /** A file the webview captured from paste/drop (bytes, no path). Images: the data URL
   *  directly; PDF/DOCX: saved under .tiermux/attach/ and run through the same extractor
   *  the workspace picker uses. */
  private async attachFromDataUrl(m: Extract<InMessage, { type: 'attachFromDataUrl' }>): Promise<void> {
    if (!m || !m.dataUrl || !m.name) return;
    const dataMatch = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(m.dataUrl);
    if (!dataMatch) { this.post({ type: 'error', sessionId: this.viewedId(), message: 'Invalid file data.' }); return; }
    const isBase64 = Boolean(dataMatch[2]);
    const payload = dataMatch[3] ?? '';
    const bytes = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf-8');
    const kind = (m.mime || '').toLowerCase().startsWith('image/') ? 'image' : kindFromName(m.name);

    try {
      if (kind === 'image') {
        if (bytes.byteLength > IMAGE_BYTE_LIMIT) {
          this.post({ type: 'error', sessionId: this.viewedId(), message: `Image is too large (${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; max ${IMAGE_BYTE_LIMIT / 1024 / 1024} MB).` });
          return;
        }
        const attachment: Attachment = {
          kind: 'image',
          name: m.name,
          mime: m.mime || mimeForName(m.name),
          // Forward the original data URL as-is — the webview downscales it on receipt,
          // so re-encoding the full-resolution bytes here is redundant synchronous work.
          dataUrl: m.dataUrl,
          source: m.source,
        };
        this.post({ type: 'attachmentAdded', attachment });
        return;
      }

      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) { this.post({ type: 'error', sessionId: this.viewedId(), message: 'Open a folder first — non-image attachments need a workspace to land in.' }); return; }
      const dir = vscode.Uri.joinPath(folder.uri, '.tiermux', 'attach');
      await vscode.workspace.fs.createDirectory(dir);
      const fileUri = vscode.Uri.joinPath(dir, m.name.replace(/^.*[\\/]/, '') || 'attachment');
      await vscode.workspace.fs.writeFile(fileUri, bytes);
      const attachment = await buildAttachmentFromUri(fileUri, m.source ?? 'drop');
      this.post({ type: 'attachmentAdded', attachment });
      this.warnIfPdfTextExtractionFailed(attachment);
    } catch (e) {
      this.post({ type: 'error', sessionId: this.viewedId(), message: `Could not attach ${m.name}: ${e instanceof Error ? e.message : e}` });
    }
  }

  /** Add a server (bundled / remote-registry, stdio or HTTP): prompt for inputs, write config, reconnect. */
  private async addMcpServer(item: McpRegistryItem): Promise<void> {
    if (!item) return;
    let entry: Record<string, unknown> | undefined;

    if (item.transport === 'http' && item.url) {
      const headers: Record<string, string> = {};
      for (const h of item.headers ?? []) {
        let value = h.value || '';
        const placeholders = [...value.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
        if (placeholders.length) {
          for (const ph of placeholders) {
            const input = await vscode.window.showInputBox({ prompt: `${item.name}: ${ph}`, password: !!h.secret, ignoreFocusOut: true });
            if (input === undefined) return; // cancelled
            value = value.replace(`{${ph}}`, input);
          }
        } else if (!value) {
          const input = await vscode.window.showInputBox({ prompt: `${item.name}: ${h.name}`, password: !!h.secret, ignoreFocusOut: true });
          if (input === undefined) return;
          value = input;
        }
        if (value) headers[h.name] = value;
      }
      entry = { type: 'remote', url: item.url, enabled: true, ...(Object.keys(headers).length ? { headers } : {}) };
    } else {
      const environment: Record<string, string> = {};
      for (const e of item.env ?? []) {

        const optional = !e.password;
        const val = await vscode.window.showInputBox({
          title: `Add ${item.name}`,
          prompt: `${e.label ?? e.key}${optional ? ' — optional, leave blank to skip' : ''}`,
          password: !!e.password,
          ignoreFocusOut: true,
        });
        if (val === undefined) return; // cancelled (Esc)
        if (val) environment[e.key] = val;
      }
      entry = { type: 'local', command: [item.command, ...(item.args ?? [])], enabled: true, ...(Object.keys(environment).length ? { environment } : {}) };
    }

    const cfg = vscode.workspace.getConfiguration('tiermux');
    const servers: Record<string, unknown> = { ...(cfg.get<Record<string, unknown>>('mcpServers') ?? {}) };
    servers[item.id] = entry;
    await cfg.update('mcpServers', servers, vscode.ConfigurationTarget.Global);
    await this.deps.mcp.reconnect();
    await this.sendConfig();
    void vscode.window.showInformationMessage(`Added MCP server "${item.name}". Edit details in settings.json if needed.`);
  }

  /** Remove a configured server (by its settings.json key) after confirmation. */
  private async removeMcpServer(name: string): Promise<void> {
    if (!name) return;
    const cfg = vscode.workspace.getConfiguration('tiermux');
    const servers: Record<string, unknown> = { ...(cfg.get<Record<string, unknown>>('mcpServers') ?? {}) };
    if (!(name in servers)) return;
    const pick = await vscode.window.showWarningMessage(`Remove MCP server "${name}"?`, { modal: true }, 'Remove');
    if (pick !== 'Remove') return;
    delete servers[name];
    await cfg.update('mcpServers', servers, vscode.ConfigurationTarget.Global);

    this.deps.mcp.disconnect(name);
    await this.sendConfig();
    void vscode.window.showInformationMessage(`Removed MCP server "${name}".`);
  }

  /** Unified Add/Edit save from the MCP form — writes OpenCode's native schema directly. */
  private async saveMcpServer(name: string, config: McpServerConfig, originalName?: string): Promise<void> {
    if (!name || !config) return;
    const cfg = vscode.workspace.getConfiguration('tiermux');
    const servers: Record<string, unknown> = { ...(cfg.get<Record<string, unknown>>('mcpServers') ?? {}) };
    if (originalName && originalName !== name) delete servers[originalName];
    servers[name] = config;
    await cfg.update('mcpServers', servers, vscode.ConfigurationTarget.Global);
    await this.deps.mcp.reconnect();
    await this.sendConfig();
  }

  /** Quick enable/disable toggle from a server card, without opening the full form. */
  private async setMcpServerEnabled(name: string, enabled: boolean): Promise<void> {
    if (!name) return;
    const cfg = vscode.workspace.getConfiguration('tiermux');
    const servers: Record<string, unknown> = { ...(cfg.get<Record<string, unknown>>('mcpServers') ?? {}) };
    const existing = normalizeMcpServerConfig(servers[name]);
    if (!existing) return;
    servers[name] = { ...existing, enabled };
    await cfg.update('mcpServers', servers, vscode.ConfigurationTarget.Global);
    await this.deps.mcp.reconnect();
    await this.sendConfig();
  }

  private async registry(): Promise<McpRegistryItem[]> {
    if (!this.mcpRegistry) this.mcpRegistry = await loadMcpRegistry(this.extensionUri.fsPath);
    return this.mcpRegistry;
  }

  private async handleMentionQuery(m: Extract<InMessage, { type: 'mentionQuery' }>): Promise<void> {
    try {
      const items = await searchMentions(m.query);
      this.post({ type: 'mentionResults', queryId: m.queryId, items });
    } catch {
      this.post({ type: 'mentionResults', queryId: m.queryId, items: [] });
    }
  }

  /** Live search-as-you-type for `/grep <pattern>` — mirrors handleMentionQuery. Capped
   *  smaller than the `/grep` command's own 20-match display since this renders inline
   *  in the autocomplete popup, not a full chat message. */
  private async handleGrepQuery(m: Extract<InMessage, { type: 'grepQuery' }>): Promise<void> {
    try {
      const items = m.query.trim() ? (await findTextInWorkspace(m.query.trim())).slice(0, 8) : [];
      this.post({ type: 'grepResults', queryId: m.queryId, items });
    } catch {
      this.post({ type: 'grepResults', queryId: m.queryId, items: [] });
    }
  }

  /** Open a `/grep` autocomplete result at its matched line. Best-effort — the file may
   *  have moved/been deleted since the search ran. */
  private async openGrepResult(path: string, line: number): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) return;
    try {
      const uri = vscode.Uri.joinPath(root, path);
      if (!isInsideRoot(uri, root)) return; // the path is model output; `..` must not open ~/.ssh
      const doc = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(doc);
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch { /* file may have moved — best-effort */ }
  }

  /** Per-session auto-condense cooldown — a failed or insufficient condense must not retry on
   *  every send (each attempt is a real LLM call against rate-limited free tiers). */
  private autoCondenseAt = new Map<string, number>();
  private static readonly AUTO_CONDENSE_COOLDOWN_MS = 10 * 60_000;
  /** No fixed ceiling by default (2026-09-24, user direction): the flat 32k cap (2026-09-04, a
   *  trivial turn shipped 65k tokens at 20-30s TTFT) summarized a 1M-window session after two or
   *  three file-heavy tasks, and the details were gone. Trade accepted: bigger payloads on
   *  gateways that don't cache. The window-scaled bound in maybeAutoCondense still applies;
   *  `tiermux.agent.autoCondenseTokenCap` > 0 restores a fixed ceiling. */
  private static readonly AUTO_CONDENSE_TOKEN_CAP_DEFAULT = 0;

  /** Implicit routing feedback from a finished turn — the verify exit code and the stuck stop.
   *  Pinned models are skipped (the user chose; nothing to learn for Auto). */
  private recordTurnSignal(s: Session, result: AgentResult): void {
    if (!result.taskKind || !result.platform || !result.model) return;
    if (s.model && s.model !== 'auto') return;
    const signal = result.stopReason === 'stuck' ? 'stuck'
      : result.verifyOutcome === 'passed' ? 'verifyPassed'
      : result.verifyOutcome === 'failed' ? 'verifyFailed'
      : undefined;
    if (!signal) return;
    this.deps.modelStats.recordSignal(result.taskKind, result.platform, result.model, signal);
    diagLog('routing.signal', `${signal} → ${result.platform}::${result.model} (${result.taskKind})`);
  }

  /** Carry a compaction's "Corrections & rejected approaches" into .tiermux/memory.md so the
   *  next session starts knowing them. No model call — the summary already wrote the section. */
  private async learnFromCompaction(corrections: string[]): Promise<void> {
    if (!corrections.length) return;
    const mode = vscode.workspace.getConfiguration('tiermux.agent').get<string>('learnFromCorrections', 'ask');
    if (mode === 'off') return;
    try {
      // Memory is durable and lives in the user's repo, so the default asks first and shows
      // exactly what would be written (pochi's rule: never write memory unconfirmed).
      if (mode !== 'always') {
        const preview = corrections.slice(0, 3).map((c) => `• ${c}`).join('\n');
        const more = corrections.length > 3 ? `\n…and ${corrections.length - 3} more` : '';
        const choice = await vscode.window.showInformationMessage(
          `Remember what you corrected, for later sessions?\n${preview}${more}`,
          { modal: false },
          'Save to memory', 'Always', 'Not now',
        );
        if (choice === 'Always') {
          await vscode.workspace.getConfiguration('tiermux.agent').update('learnFromCorrections', 'always', true);
        } else if (choice !== 'Save to memory') {
          return;
        }
      }
      const added = await appendLearned(corrections);
      if (added > 0) {
        invalidatePromptContext();
        diagLog('memory.learned', `${added} correction(s) added to .tiermux/memory.md`);
      }
    } catch { /* memory is best-effort */ }
  }

  /** THE automatic compaction path: when history exceeds the window ratio
   *  (`autoCompactThreshold`) OR the working-context cap, summarize older turns in place — the
   *  /compact mechanism, triggered by pressure. Called before a send and after a turn settles. */
  private async maybeAutoCondense(s: Session): Promise<void> {
    try {
      const cfg = vscode.workspace.getConfiguration('tiermux.agent');
      if (!cfg.get<boolean>('autoCondense', true)) return;
      // FAILURE cooldown, not an attempt cooldown. A SUCCESSFUL compaction needs no timer: it
      // shrinks history below the threshold, so the check below is self-limiting until the
      // session regrows. Timing every attempt meant a heavy turn that blew past the cap had to
      // wait out ten minutes before the cap could be enforced again — the cap's whole promise.
      const last = this.autoCondenseAt.get(s.id) ?? 0;
      if (Date.now() - last < ChatViewProvider.AUTO_CONDENSE_COOLDOWN_MS) return;
      if (!shouldCondense(s.history)) return;
      const profile = resolveExecutionProfile(await peekTopModel('chat'));
      const tokens = condensableTokens(s.history);
      const cap = cfg.get<number>('autoCondenseTokenCap', ChatViewProvider.AUTO_CONDENSE_TOKEN_CAP_DEFAULT);
      const ratio = cfg.get<number>('autoCompactThreshold', 0.8);
      const byWindow = profile.contextWindow * (ratio > 0 ? ratio : 0.8);
      // Summarize before the engine's step compaction (0.8 × pruneTarget, compact.ts) would
      // start dropping tool results mid-turn — a summary keeps what a prune throws away.
      const byBudget = profile.pruneTarget * 0.8;
      const threshold = Math.min(byWindow, byBudget, cap > 0 ? cap : Infinity);
      if (tokens <= threshold) return;
      const r = await condenseHistory(
        s.history,
        s.livePlatform && s.liveModel ? `${s.livePlatform}/${s.liveModel}` : undefined,
      );
      if (!r) {
        // Two models in a row returned nothing (condense.ts already retried). THIS is what the
        // cooldown is for — every attempt is a real call against a rate-limited free tier.
        this.autoCondenseAt.set(s.id, Date.now());
        return;
      }
      const after = condensableTokens(r.messages);
      s.history = r.messages;
      this.invalidateHistoryIndex(s);
      this.persist(s.id);
      void this.learnFromCompaction(r.corrections);
      // Name whichever bound ACTUALLY fired. The notice used to always blame the model's
      // window, so a 200k-window model produced "~33k → ~8k (was approaching the model's ~200k
      // window)" — 33k is nowhere near 200k, and the real trigger was the working-context cap.
      // A user reading that has no way to find the setting that caused it.
      const byCap = cap > 0 && cap <= Math.min(byWindow, byBudget);
      const why = byCap
        ? `(passed the ~${Math.round(cap / 1000)}k working-context cap — \`tiermux.agent.autoCondenseTokenCap\`)`
        : `(was approaching the ~${Math.round(threshold / 1000)}k working budget of the model's ~${Math.round(profile.contextWindow / 1000)}k window)`;
      this.post({
        type: 'notice', sessionId: s.id, icon: 'compress',
        text: `Context auto-compacted — ~${Math.round(tokens / 1000)}k → ~${Math.round(after / 1000)}k tokens `
          + `${why}. Earlier turns summarized; recent turns kept verbatim.`,
      });
    } catch {
      // Best-effort: a failed auto-condense must never block or fail the user's turn.
    }
  }

  /** Compaction REPLACES history (summary + verbatim tail), so every transcript entry's
   *  `historyLen` now points at an unrelated message. Left in place, "Revert to this point"
   *  sliced at a stale index and threw away the WRONG turns (audit 2026-12-22). Unset indices
   *  make revert fall back to rebuilding history from the transcript, which is what it does
   *  for a message that never landed in history (see line 1299). */
  private invalidateHistoryIndex(s: Session): void {
    for (const t of s.transcript) if (t.historyLen !== undefined) t.historyLen = undefined;
  }

  private async handleCompact(s: Session): Promise<void> {
    if (!shouldCondense(s.history)) {
      this.post({ type: 'notice', sessionId: s.id, text: 'Not enough conversation to compact yet.' });
      return;
    }
    this.post({ type: 'busy', sessionId: s.id, busy: true });
    try {
      // condenseHistory shrinks TierMux's own local `s.history` — the sole source of truth the
      // engine re-reads every turn (opts.messages + this run's workMessages), so client-side
      // condensing is the only compaction mechanism needed.
      const r = await condenseHistory(
        s.history,
        s.livePlatform && s.liveModel ? `${s.livePlatform}/${s.liveModel}` : undefined,
      );
      if (!r) {
        // condenseHistory already retried once with a different model before giving up (see
        // condense.ts) — reaching here means two models in a row returned an empty summary, which
        // usually means the enabled fallback chain is thin (few models, or several rate-limited).
        this.post({ type: 'notice', sessionId: s.id, text: 'Compaction produced no summary after retrying with a different model; context unchanged. Try again in a moment, or switch/enable another model.' });
        return;
      }
      // Report TOKEN counts, not message counts: dropping 12 → 7 messages while barely shrinking
      // in tokens reads as "compact did nothing", and the reverse is now common (condense.ts also
      // shrinks oversized tool results inside the kept tail).
      const priorMessages = s.history.length;
      const priorTokens = estimateMessagesTokens(s.history);
      s.history = r.messages;
      this.invalidateHistoryIndex(s);
      const afterTokens = estimateMessagesTokens(s.history);
      this.persist(s.id);
      void this.learnFromCompaction(r.corrections);
      this.post({ type: 'usageTotals', totals: this.currentUsageTotals(s) });
      this.post({ type: 'notice', sessionId: s.id, text: `Context compacted — ~${Math.round(priorTokens / 1000)}k → ~${Math.round(afterTokens / 1000)}k tokens (${priorMessages} → ${r.messages.length} messages). Earlier turns summarized; the last few kept verbatim.`, icon: 'compress' });
    } catch (e) {
      this.post({ type: 'error', sessionId: s.id, message: `Compact failed: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      this.post({ type: 'busy', sessionId: s.id, busy: false });
    }
  }

  private async handleHandoff(s: Session): Promise<void> {
    if (s.history.length < 2) {
      this.post({ type: 'notice', sessionId: s.id, text: 'Not enough conversation yet to write a handoff note.' });
      return;
    }
    this.post({ type: 'busy', sessionId: s.id, busy: true });
    try {
      const note = await generateHandoff(s.history);
      if (!note) {
        this.post({ type: 'notice', sessionId: s.id, text: 'Handoff note generation failed after retrying with a different model; try again in a moment.' });
        return;
      }
      await vscode.env.clipboard.writeText(note);
      this.post({ type: 'notice', sessionId: s.id, text: 'Handoff note copied to clipboard — paste it into a fresh session or share it with a teammate.', icon: 'clipboard' });
    } catch (e) {
      this.post({ type: 'error', sessionId: s.id, message: `Handoff failed: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      this.post({ type: 'busy', sessionId: s.id, busy: false });
    }
  }

  private buildUserContent(text: string, contextText: string, attachments: Attachment[] | undefined): ChatContent {
    const list = attachments ?? [];
    const fileBlocks = list
      .filter((a) => (a.kind === 'file' || a.kind === 'doc' || a.kind === 'pdf') && a.text)
      .map((a) => `Attached ${a.kind} \`${a.name}\`:\n\`\`\`\n${a.text}\n\`\`\``)
      .join('\n\n');
    const textParts = [text, contextText, fileBlocks].filter((s) => s && s.trim().length > 0).join('\n\n');

    const visualBlocks: ChatContentBlock[] = [];
    for (const a of list) {
      if (a.kind === 'image' && a.dataUrl) {
        visualBlocks.push({ type: 'image_url', image_url: { url: a.dataUrl, mime: a.mime, filename: a.name } });
      } else if (a.kind === 'pdf' && a.dataUrl && !a.text) {
        // Scanned PDF: prefer the page images the webview rendered — every vision model reads
        // `image_url`, whereas raw PDF bytes only Google forwards (carriesRawPdf). Fall back to the
        // raw file when rendering failed.
        if (a.pageImages?.length) {
          a.pageImages.forEach((url, i) => {
            // Read the mime off the data URL itself — the webview encodes JPEG, and an
            // explicit-but-wrong mime here would WIN over the URL's own header downstream
            // (see resolveMime in agent/content.ts), handing Gemini mislabelled bytes.
            const mime = /^data:([^;,]+)/.exec(url)?.[1] ?? 'image/jpeg';
            visualBlocks.push({ type: 'image_url', image_url: { url, mime, filename: `${a.name} (page ${i + 1})` } });
          });
        } else {
          visualBlocks.push({ type: 'file', file: { filename: a.name, file_data: a.dataUrl, mime: a.mime } });
        }
      }
    }
    diagLog('attach.build', `attachments=${list.length} kinds=${list.map((a) => `${a.kind}${a.dataUrl ? ':dataUrl' : ''}${a.text ? ':text' : ''}`).join(',') || '<none>'} visualBlocks=${visualBlocks.length}`);
    if (visualBlocks.length === 0) return textParts;

    return [
      { type: 'text', text: textParts },
      ...visualBlocks,
    ];
  }

  /** `/explore` — one read-only explore sub-agent per line, one at a time (exploreBatch.ts).
   *  The reports land in history, so the next turn works from them instead of the files. */
  private async runExplore(m: Extract<InMessage, { type: 'sendMessage' }>, rest: string, target?: Session): Promise<void> {
    const s = target ?? this.current();
    const questions = exploreQuestions(rest);
    if (!questions.length) {
      this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: 'Usage: `/explore` followed by one question per line — each runs in its own read-only explore agent, and only the reports come back.' });
      return;
    }
    s.history.push({ role: 'user', content: m.text });
    s.transcript.push({ role: 'user', text: m.text, requestId: m.requestId, ts: Date.now(), historyLen: s.history.length - 1 });
    s.cancel?.cancel();
    s.cancel?.dispose();
    s.cancel = new vscode.CancellationTokenSource();
    s.activeRequestId = m.requestId;
    const signal = tokenToAbortSignal(s.cancel.token);
    const release = await this.acquireRunSlot(s.id);
    // Same supersession guard as every other runner (handleSend / handleResume /
    // executePlanRun) — this one was missing (audit 2026-12-22). stopRun() RESOLVES a queued
    // entry instead of rejecting it, so acquire returns normally and without this the whole
    // batch ran to completion and appended its report to history after the user pressed Stop.
    if (s.activeRequestId !== m.requestId) { release(); if (this.sessions.has(s.id)) this.setStatus(s.id, 'idle'); return; }
    const sentAt = Date.now();
    this.post({ type: 'busy', sessionId: s.id, busy: true });
    try {
      this.post({ type: 'notice', sessionId: s.id, text: `Exploring ${questions.length} question${questions.length > 1 ? 's' : ''}${EXPLORE_PARALLEL > 1 ? `, up to ${EXPLORE_PARALLEL} at a time` : ', one at a time'}…` });
      const text = await runExploreBatch(questions, async (task) =>
        (await runSubagent({ task, agent: 'explore', sessionId: s.id, requestId: m.requestId, abortSignal: signal })).summary);
      s.history.push({ role: 'assistant', content: text });
      s.transcript.push({ role: 'assistant', text, requestId: m.requestId, ts: Date.now(), secs: Math.max(0, Math.round((Date.now() - sentAt) / 1000)) });
      this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text });
    } finally {
      release();
      if (s.activeRequestId === m.requestId) s.activeRequestId = undefined;
      this.post({ type: 'busy', sessionId: s.id, busy: false });
      if (this.sessions.has(s.id)) this.setStatus(s.id, 'idle');
      this.persist(s.id);
      this.drainQueued(s);
    }
  }

  /** The /tasks popover's data feed — same registry /tasks reads, structured for rows. */
  private postBackgroundTasks(sessionId: string): void {
    const tasks = taskRegistryFor(sessionId).list().map((t) => ({
      id: t.id, command: t.command, status: t.status, startedAt: t.startedAt,
      ...(t.note ? { note: t.note } : {}),
    }));
    this.post({ type: 'backgroundTasks', sessionId, tasks });
  }

  /** Push backgroundTasks to the webview whenever this session's registry mutates — spawn,
   *  exit, stop, idle-kill — so the toolbar badge/popover update mid-turn, not just at
   *  turn end. Subscribed once per session from makeAgentOpts (every run type funnels
   *  through it); the registry dies with the session so no unsubscribe is needed. */
  private watchTasks(sessionId: string): void {
    if (this.taskWatch.has(sessionId)) return;
    this.taskWatch.add(sessionId);
    taskRegistryFor(sessionId).onChange(() => this.postBackgroundTasks(sessionId));
  }

  /** `/tasks` — the user-side view of the background-task registry (taskRegistry.ts). The
   *  model already has taskOutput {list,read,stop}; this is the same surface without spending
   *  a model call: `/tasks` lists this session's tasks, `/tasks stop <id>` kills one,
   *  `/tasks stop-all` kills every running one. */
  private postTasks(sessionId: string, rest: string, requestId: string): void {
    const reply = (text: string): void => {
      this.post({ type: 'assistantMessage', sessionId, requestId, text });
    };
    const registry = taskRegistryFor(sessionId);
    const arg = rest.trim();
    const stopMatch = /^stop\s+(\S+)$/i.exec(arg);
    if (stopMatch) {
      const t = registry.stop(stopMatch[1], 'the user');
      reply(t ? `Stopped \`${t.id}\` — ${t.command}` : `No background task \`${stopMatch[1]}\` in this session.`);
      return;
    }
    if (/^stop-all$/i.test(arg)) {
      const running = registry.list().filter((t) => t.status === 'running');
      for (const t of running) registry.stop(t.id, 'the user');
      reply(running.length
        ? `Stopped ${running.length} background task${running.length === 1 ? '' : 's'}.`
        : 'No running background tasks.');
      return;
    }
    if (arg) {
      reply('Usage: `/tasks` lists background tasks · `/tasks stop <id>` kills one · `/tasks stop-all` kills all running.');
      return;
    }
    const tasks = registry.list();
    if (!tasks.length) {
      reply('No background tasks in this session. The agent starts them with `runCommand {"background":true}` (dev servers, watchers, long builds).');
      return;
    }
    const now = Date.now();
    const running = tasks.filter((t) => t.status === 'running').length;
    const lines = tasks.map((t) => `- ${formatTaskLine(t, now)}`);
    reply(`**Background tasks** — ${running} running, ${tasks.length} total:\n\n${lines.join('\n')}\n\nStop one: \`/tasks stop <id>\` · all: \`/tasks stop-all\``);
  }

  /** The next message sent while this session's turn was running, now that it has settled. */
  private drainQueued(s: Session): void {
    const next = s.queuedSends?.shift();
    if (!next || !this.sessions.has(s.id)) return;
    this.post({ type: 'userEcho', sessionId: s.id, requestId: next.requestId, text: next.text });
    void this.handleSend(next, s);
  }

  private async handleSend(m: Extract<InMessage, { type: 'sendMessage' }>, target?: Session): Promise<void> {
    const slash = parseSlash(m.text);
    if (slash?.name === 'commit') {
      const s = target ?? this.current();
      await this.deps.generateCommitMessage();
      this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: 'Generated a commit message in the Source Control input.' });
      return;
    }
    if (slash?.name === 'grep') {
      const s = target ?? this.current();
      if (!slash.rest.trim()) {
        this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: 'Usage: `/grep <pattern>`' });
        return;
      }
      const pattern = slash.rest.trim();
      const matches = await findTextInWorkspace(pattern);
      if (!matches.length) {
        this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: `No matches for \`${pattern}\`.` });
      } else {
        const CAP = 20;
        const shown = matches.slice(0, CAP);
        const byFile = new Map<string, typeof shown>();
        for (const hit of shown) {
          const list = byFile.get(hit.path);
          if (list) list.push(hit); else byFile.set(hit.path, [hit]);
        }
        const sections = Array.from(byFile.entries()).map(([file, hits]) => {
          const rows = hits.map((h) => `${h.lineNumber} | ${h.lineText.trim()}`).join('\n');
          return `**${file}**\n\`\`\`\n${rows}\n\`\`\``;
        });
        const omitted = matches.length - shown.length;
        const header = `Found ${matches.length} match${matches.length === 1 ? '' : 'es'} for \`${pattern}\`${omitted > 0 ? ` (showing first ${CAP})` : ''}:`;
        this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: [header, ...sections].join('\n\n') });
      }
      return;
    }
    if (slash?.name === 'explore') {
      await this.runExplore(m, slash.rest, target);
      return;
    }
    if (slash?.name === 'tasks') {
      const s = target ?? this.current();
      this.postTasks(s.id, slash.rest, m.requestId);
      return;
    }
    let prompt = m.text;
    const skill = slash && this.skills().get(slash.name);
    if (slash && skill) {
      // A skill that ships its own files may live outside the workspace (the bundled ones do),
      // where readFile's containment would refuse them — open that one directory for reading.
      registerReadableRoot(skill.dir);
      prompt = `${skillInstructions(skill)}\n\n${slash.rest}`;
    }
    const s = target ?? this.current();
    s.model = m.model;
    s.reasoningEffort = m.reasoningEffort;
    diagLog('sendMessage', `requestId=${m.requestId} mode=${m.mode} pinnedModel="${m.model ?? '<none>'}" reasoningEffort=${m.reasoningEffort ?? '<none>'}`);
    // Repo-shipped hooks are consent-gated: ask once per hooks.json content before the turn
    // that would fire them. Best-effort and cheap when no file exists.
    await this.maybePromptHooksConsent();
    // Mentions come from what the user typed, never from a skill body — a repo-shipped skill
    // could otherwise pull any `@~/file` into context.
    const mentionResult = await resolveMentions(slash && skill ? slash.rest : prompt).catch(() => ({ text: '', count: 0 }));
    const contextText = mentionResult.text;
    s.lastMentionCount = mentionResult.count;
    diagLog('send.gate', `requestId=${m.requestId} · resolveMentions done (count=${mentionResult.count})`);

    // Auto-enrich the MODEL-facing context (not the displayed transcript) with the active
    // editor's selection/ambient slice and diagnostics. Gated by `context.includeOpenEditors`;
    // skipped when the file is already @-mentioned, and on greetings — "Hello" with a SQL dump
    // open shipped 8KB of it and the model answered about the SQL.
    const ctxCfg = vscode.workspace.getConfiguration('tiermux.context');
    let ctx = contextText;
    if (ctxCfg.get<boolean>('includeOpenEditors', true) && classifyTask(prompt) !== 'trivial') {
      const activeRel = activeEditorRelPath();
      // Path-boundary match, not a raw substring check — a plain `ctx.includes(activeRel)` false-
      // positives whenever another @mentioned file's contents happen to contain the active path as
      // a substring (e.g. an import line), silently dropping the active-editor context block.
      const escapedActiveRel = activeRel ? activeRel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
      const alreadyMentioned = !!(activeRel && new RegExp(`(^|[\\s"'\`(/])${escapedActiveRel}($|[\\s"'\`):,])`).test(ctx));
      const radius = ctxCfg.get<number>('ambientSliceRadius', 15);
      const editorBlock = alreadyMentioned ? null : buildActiveEditorContext(radius);
      const diagBlock = buildDiagnosticsContext();
      const auto = [editorBlock, diagBlock].filter(Boolean).join('\n\n');
      if (auto) ctx = ctx ? `${ctx}\n\n${auto}` : auto;
    }

    const userContent = this.buildUserContent(prompt, ctx, m.attachments);
    // Deterministic resume: on a bare "continue" with open todos, splice them into the MODEL-facing
    // copy of the message so it picks up instead of re-planning (a weak-model failure, worse after
    // compaction). The displayed transcript still shows only what the user typed.
    const pendingTodos = (m.mode === 'agent' && isBareContinuation(prompt))
      ? (s.lastTodos ?? []).filter((t) => t.status !== 'completed')
      : [];
    // Same idea, wider net: a short pronoun-y or corrective follow-up ("no fix it", "make it
    // faster") that isn't the exact "continue" phrase above still needs anchoring to the last
    // thing the agent did, not a fresh read. Only kicks in when the user gave no other context
    // (no @mention, no attachment) — those already carry their own anchor.
    const lastAction = (!pendingTodos.length && m.mode === 'agent' && mentionResult.count === 0
      && !(m.attachments && m.attachments.length) && s.history.length > 0 && isAmbiguousFollowup(prompt))
      ? lastActionSummary(s.history)
      : null;
    const baseContent = pendingTodos.length
      ? withResumeContext(userContent, pendingTodos)
      : lastAction
        ? withContextBlock(userContent, ambiguousFollowupBlock(lastAction))
        : userContent;
    // Announce a mode switch in the transcript — the system prompt and tool set change silently,
    // so without this the model still sees its own edits from a previous Agent turn and assumes
    // it can keep editing. See withModeTag.
    const historyContent = withModeTag(baseContent, m.mode as AgentMode, s.lastMode);
    s.lastMode = m.mode as AgentMode;
    // A plan card waiting for a click holds the withheld request + exploration (pendingPlanUser /
    // pendingPlanWork) so approval can replay them. Typing a new message instead is an implicit
    // abandon: the approve path pushed that OLD exchange into history AFTER the new one whenever
    // the stale card was clicked later, leaving the model a transcript in the wrong order
    // (audit 2026-12-22). The card itself stays in its turn as a proposal.
    s.pendingPlanUser = undefined;
    s.pendingPlanWork = undefined;
    s.history.push({ role: 'user', content: historyContent });
    s.transcript.push({ role: 'user', text: prompt, requestId: m.requestId, ts: Date.now(), historyLen: s.history.length - 1, attachments: m.attachments });
    s.updatedAt = Date.now();
    void this.maybeGenerateTitle(s); // title from the user's message right away (e.g. "hi" -> "Greetings")

    // Cancel the previous run BEFORE replacing the token. CancellationTokenSource.dispose()
    // only drops listeners — it does NOT abort — so without cancel() a pre-empted in-flight
    // run keeps executing its model call in the background, wasting tokens and racing the
    // new run (a root cause of follow-up sends landing as silent "0 in / 0 out" turns).
    s.cancel?.cancel();
    s.cancel?.dispose();
    s.cancel = new vscode.CancellationTokenSource();
    diagLog('send.token', `requestId=${m.requestId} cancelledAtCreate=${s.cancel.token.isCancellationRequested}`);
    s.activeRequestId = m.requestId;

    this.settlePendingAskUser(s);
    s.executingPlan = false;
    // A fresh user send starts a new task — a paused/finished plan run from an earlier turn
    // must not linger (Resume is only offered while no new send has happened).
    if (s.planRun && s.planRun.status !== 'running') s.planRun = undefined;
    // Snapshot the todo-list reference at send start. onTodos() reassigns s.lastTodos to a NEW
    // array on every todowrite call, so `s.lastTodos !== todosAtSendStart` is a reliable "the
    // agent wrote a plan during THIS send" signal — the autonomous continuation loop below keys
    // off it so leftover completed/pending todos from a PRIOR turn can't trigger a false continue.
    const todosAtSendStart = s.lastTodos;
    s.autoContinues = 0;
    s.autoLedger = undefined;
    let autoNext = false;

    const release = await this.acquireRunSlot(s.id);
    diagLog('send.gate', `requestId=${m.requestId} · slot acquired`);

    if (s.activeRequestId !== m.requestId) { release(); diagLog('send.gate', `requestId=${m.requestId} · SUPERSEDED, aborting before runner`); if (this.sessions.has(s.id)) this.setStatus(s.id, 'idle'); return; }

    this.post({ type: 'busy', sessionId: s.id, busy: true });

    // §14 turnStart: the assistant bubble appears at ENTER (0ms skeleton — "Thinking…" +
    // elapsed timer), not after the first model call. ensureTarget is get-or-create, so the
    // later onModel `assistantStart` just updates the platform/model footer label.
    this.post({ type: 'assistantStart', sessionId: s.id, requestId: m.requestId, platform: '', model: '' });

    try {
      await s.checkpoints.begin(m.requestId, prompt.slice(0, 60));
      diagLog('send.gate', `requestId=${m.requestId} · checkpoint begun`);
      const sentAt = Date.now();

      // Pre-flight vision check: if the user attached an image/PDF, the selected model MUST be
      // vision-capable or the AI SDK throws a raw error mid-turn ("this model does not support
      // image input"). Catch it up front with a clear, actionable message instead.
      const hasVisual = (m.attachmentKinds ?? m.attachments ?? []).some((k) => k === 'image' || k === 'pdf');
      if (hasVisual && m.model && m.model !== 'auto') {
        // Resolve the pinned model to a catalog entry to check supportsVision. The model picker
        // value is "platform::modelId" (or just modelId for the default platform).
        const [pf, mid] = m.model.includes('::') ? m.model.split('::') : ['', m.model];
        const cat = this.deps.catalog.find(pf as any, mid) ?? this.deps.catalog.all().find((mm) => mm.modelId === mid);
        if (cat && !cat.supportsVision) {
          this.post({ type: 'error', sessionId: s.id, message: `${cat.displayName || mid} doesn't support image input. Switch to a vision-capable model (e.g. Gemini, GPT-4o, Claude) in the model picker, or remove the image attachment.` });
          s.history.pop(); // undo the user turn we pushed above — nothing ran
          s.transcript.pop();
          if (this.sessions.has(s.id)) this.setStatus(s.id, 'idle');
          this.post({ type: 'busy', sessionId: s.id, busy: false });
          // Release EXACTLY ONCE — the finally below owns it (audit 2026-12-22). Calling it here
          // too started a SECOND queued session from one freed slot, because release() shifts
          // AND resolves the next waiter; and activeRequestId still named this turn, so the
          // finally committed a checkpoint, flipped the status to 'finished' and toasted
          // "X finished." for a turn that never ran. Clearing it makes the finally skip that
          // whole post-run block.
          s.activeRequestId = undefined;
          return;
        }
      }
      this.beginInProgressTurn(s, m.requestId);
      // Auto-condense (the /compact trigger, automatic): when the session history already
      // crowds the routed model's context window, summarize BEFORE the turn so the model
      // starts with room instead of mid-turn pruning evicting evidence. Cooldown-bounded so
      // a failed condense never retries on every send. Manual /compact is unaffected.
      await this.maybeAutoCondense(s);
      if (!this.sessionStartFired.has(s.id)) {
        this.sessionStartFired.add(s.id);
        void this.fireSessionStartHooks(s);
      }
      const cbk = this.agentCallbacks(s, m.requestId, m.mode as Mode);
      const sdkMode = m.mode as AgentMode;
      const runner = sdkMode === 'plan' ? runPlanStream : sdkMode === 'ask' ? runAskStream : runAgentStream;
      diagLog('send.gate', `requestId=${m.requestId} · invoking ${sdkMode} runner`);
      let result = await runner(this.makeAgentOpts(s, m.requestId, sdkMode, m.reasoningEffort, cbk, m.model), {});
      diagLog('send.gate', `requestId=${m.requestId} · runner returned paused=${result.paused} textLen=${result.text?.length ?? 0}`);

      if (!this.isActiveRun(s, m.requestId)) return;

      let replyText = result.text;
      if (m.mode === 'plan') {
        const proposed = this.proposePlanCard(s, m.requestId, result, replyText, { request: prompt, requestContent: userContent });
        replyText = proposed.replyText;
        if (proposed.posted) return;
      }


      // The turn genuinely failed: show a real reply bubble with the reason (the thin onError
      // notice is easy to miss), no fake footer, and nothing persisted into model history.
      if (result.failed) {
        if (s.history[s.history.length - 1]?.role === 'user') s.history.pop();
        const errorText = result.errorMessage || 'I wasn\'t able to produce a response. Try again, or switch to a different model.';
        cbk.settleReasoning();
        this.pushAssistantTurn(s, m.requestId, { ...result, text: errorText }, sentAt);
        this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: errorText, platform: turnPlatformLabel(s.model, result, this.deps), model: turnModelLabel(s.model, result.model) });
        return;
      }

      const usage = this.takeTurnUsage(s, m.requestId);

      // Unfinished todos surface the Continue button (`resumable`). The host presses it itself only
      // within shouldAutoContinue's bounds: an unbounded auto-resume lived here for a day
      // (2026-09-04 → 05), tripled free-tier spend and double-wrote history. This one goes through
      // the button, so history is written exactly as a manual Continue writes it.

      // Final check, independent of WHY the turn ended (guardrail stop, round-cap exhaustion, or
      // plain completion): does the plan written this send still have unfinished items? Computed
      // straight from todo state rather than the model's own text, so it's always accurate.
      const wroteTodosThisSend = s.lastTodos !== todosAtSendStart;
      const finalTodos = wroteTodosThisSend ? (s.lastTodos ?? []) : [];
      const finalRemainingTodos = finalTodos.filter((t) => t.status !== 'completed');
      // A self-stop (step cap / no progress) OUTRANKS the todo notes: it explains the stop
      // itself, which the todo list cannot, and it carries the remaining items anyway. Without
      // this branch a capped turn fell into the `result.paused ? ''` case below and shipped no
      // footer at all — the turn ended silently, which is the whole failure being fixed here.
      const stopNote = result.stopReason ? stopReasonNote(result.stopReason, finalRemainingTodos) : '';
      const todoNote = stopNote || (finalRemainingTodos.length > 0
          ? (!result.paused ? incompleteTodosNote(finalTodos, finalRemainingTodos) : '')
          : finalTodos.length > 0 ? completedTodosNote(finalTodos)
          : '');

      const displayText = todoNote ? `${replyText}${todoNote}` : replyText;

      this.settleRationale(s, m.requestId, result);
      const persistedResult: AgentResult = displayText !== result.text ? { ...result, text: displayText } : result;
      this.persistAgentTurn(s, persistedResult);
      this.pushAssistantTurn(s, m.requestId, persistedResult, sentAt, usage);
      this.rememberWindow(s, result.platform, result.model);

      if (result.taskKind && result.platform && result.model) {
        s.voteCtx.set(m.requestId, { taskKind: result.taskKind, platform: result.platform, model: result.model, last: 'none' });
        this.recordTurnSignal(s, result);
      }
      const modelLabel = turnModelLabel(s.model, result.model);

      /** One-click Continue affordance: a turn that ended with unfinished plan items — or a
       *  step-cap pause — is resumable exactly like a paused turn (handleResume re-runs with
       *  the full transcript in memory, no work repeated). Surface the webview's existing
       *  Continue button for those stops instead of telling the user to type "continue". */
      const resumable = !result.failed && (result.paused
        || finalRemainingTodos.length > 0);
      autoNext = this.wantsAutoContinue(s, sdkMode, resumable, result, (todosAtSendStart ?? []).filter((t) => t.status === 'completed').length);

      cbk.settleReasoning();
      s.resumeMode = resumable ? sdkMode : undefined;
      this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: displayText, reasoning: result.reasoning, finishReason: result.finishReason, usage, platform: turnPlatformLabel(s.model, result, this.deps), model: modelLabel, paused: resumable });
      diagLog('send.postAssistant', `requestId=${m.requestId} · textLen=${(displayText ?? '').length} textHead="${(displayText ?? '').slice(0, 120).replace(/\n/g, '⏎')}" reasoningLen=${(result.reasoning ?? '').length} paused=${resumable}`);
      this.post({ type: 'usageTotals', totals: this.currentUsageTotals(s) });
    } catch (e) {
      if (!this.isActiveRun(s, m.requestId)) return; // abandoned run — don't surface its error
      this.post({ type: 'error', sessionId: s.id, requestId: m.requestId, message: e instanceof Error ? e.message : String(e) });
      void this.maybeRecommendModels(e);

      if (s.history[s.history.length - 1]?.role === 'user') s.history.pop();
    } finally {

      release();
      if (this.isActiveRun(s, m.requestId)) {
        this.clearInProgressTurn(s, m.requestId);
        this.settlePendingApprovals(s, false); // safety net: never leave a command waiting after the run ends
        this.settlePendingAskUser(s);
        await this.finishCheckpoint(s, m.requestId);
        this.persist(s.id);
        this.post({ type: 'busy', sessionId: s.id, busy: false });
        this.setStatus(s.id, 'finished');
        this.notifyFinishedInBackground(s);
        // The run stays "active" through condense so a send landing meanwhile is queued, not
        // started against a history that is being rewritten.
        await this.maybeAutoCondense(s);
        void this.maybeGenerateTitle(s);
        if (this.isActiveRun(s, m.requestId)) s.activeRequestId = undefined;
        this.drainQueued(s);
        if (autoNext) this.pressContinue(s);
      }
    }
  }

  private wantsAutoContinue(s: Session, mode: string, resumable: boolean, result: AgentResult, completedBefore: number): boolean {
    const completed = (s.lastTodos ?? []).filter((t) => t.status === 'completed');
    // Unlimited auto-Continue (the default) still needs a cross-round stall bound: "this round
    // changed a file" is satisfied for ever by a ping-pong between the same two files, which is
    // exactly the "it is going in circles — let me in" case. New = a path, or a completed todo,
    // this message has not moved before. Two stalled rounds in a row end the chain; the Continue
    // button stays, so the user takes over with the full transcript.
    const ledger = s.autoLedger ?? (s.autoLedger = emptyLedger());
    const stalled = recordRound(ledger, (result.changedFiles ?? []).map((f) => f.path), completed.map((t) => t.content));
    return shouldAutoContinue({
      mode,
      resumable,
      cancelled: !!s.cancel?.token.isCancellationRequested,
      stopReason: result.stopReason,
      changedFiles: result.changedFiles?.length ?? 0,
      completedBefore,
      completedAfter: completed.length,
      used: s.autoContinues ?? 0,
      max: vscode.workspace.getConfiguration('tiermux.agent').get<number>('autoContinueRounds', DEFAULT_AUTO_CONTINUE_ROUNDS),
      stalledRounds: stalled,
    });
  }

  /** Runs after the turn has fully settled; a queued message the user sent goes first. */
  private pressContinue(s: Session): void {
    if (s.activeRequestId) return;
    s.autoContinues = (s.autoContinues ?? 0) + 1;
    diagLog('send.autoContinue', `round ${s.autoContinues}`);
    this.post({ type: 'autoContinue', sessionId: s.id });
  }

  /** A real git commit landed: the tracked edits are history now, not something "Undo all" should
   *  touch. Drop every session's checkpoints and hide the bar. */
  async clearAllCheckpoints(): Promise<void> {
    for (const s of this.sessions.values()) {
      s.checkpoints.clear();
      this.persist(s.id);
      if (s.id === this.viewedId()) await this.postCheckpoints(s);
    }
  }

  /** Commit the turn's checkpoint, then refresh the restore bar on every command. */
  private async finishCheckpoint(s: Session, _requestId: string): Promise<void> {
    s.checkpoints.commit();
    await this.postCheckpoints(s);
  }

  /** Re-emit a checkpoint marker per turn that captured edits, each carrying the cumulative set
   *  restoring "to before this message" would revert (Cursor/Windsurf semantics). */
  private async postCheckpoints(s: Session): Promise<void> {
    for (const cp of s.checkpoints.list()) {
      const files = await s.checkpoints.changedFiles(cp.id);
      this.post({ type: 'checkpoint', sessionId: s.id, requestId: cp.requestId, id: cp.id, files });
    }
    await this.postChangedFilesBar(s);
  }

  /** Feed the pinned "changed files" bar: the earliest checkpoint aggregates every edit this
   *  session, filtered to what TierMux itself edited. Empty set hides the bar. */
  private async postChangedFilesBar(s: Session): Promise<void> {
    const cps = s.checkpoints.list();
    if (!cps.length) { this.post({ type: 'changedFiles', sessionId: s.id, id: '', files: [] }); return; }
    const id = cps[0].id;
    const files = await s.checkpoints.changedFilesWithStats(id);
    this.post({ type: 'changedFiles', sessionId: s.id, id, files });
  }

  /**
   * "Revert to here": roll the workspace back to before a command, drop that command
   * and every later turn, and put its text back in the composer (Cursor/Windsurf style).
   */
  private async handleRevertTo(s: Session, requestId: string): Promise<void> {
    const idx = s.transcript.findIndex((t) => t.role === 'user' && t.requestId === requestId);
    if (idx < 0) {
      // A silent return here turned every mismatched revert click into "nothing happens" with
      // zero diagnosable surface. Say something, and leave the ids in the console for the
      // mismatch report.
      console.error('[tiermux] revertTo: requestId not in the viewed session transcript', requestId,
        'known user requestIds:', s.transcript.filter((t) => t.role === 'user').map((t) => t.requestId));
      this.post({ type: 'notice', sessionId: s.id, text: 'Revert couldn\'t find that message in the current chat — the view may be stale. Reload the panel (↻) and try again.' });
      return;
    }
    const removedText = s.transcript[idx].text;
    const removedAttachments = s.transcript[idx].attachments;
    const removedIds = s.transcript.slice(idx).filter((t) => t.role === 'user' && t.requestId).map((t) => t.requestId!);

    let firstCpId: string | undefined;
    for (const rid of removedIds) { const cid = s.checkpoints.idForRequest(rid); if (cid) { firstCpId = cid; break; } }
    const fileCount = firstCpId ? (await s.checkpoints.changedFiles(firstCpId)).length : 0;

    const laterTurns = s.transcript.slice(idx).filter((t) => t.role === 'user').length;
    const detail = fileCount
      ? `${fileCount} changed file${fileCount > 1 ? 's' : ''} will be restored and ${laterTurns} message${laterTurns > 1 ? 's' : ''} removed.`
      : `${laterTurns} message${laterTurns > 1 ? 's' : ''} will be removed.`;
    const choice = await vscode.window.showWarningMessage(`Revert to this point? ${detail}`, { modal: true }, 'Revert');
    if (choice !== 'Revert') return;

    this.stopRun(s.id);

    if (firstCpId) await s.checkpoints.restore(firstCpId);
    s.checkpoints.dropByRequestIds(removedIds);

    const cut = s.transcript[idx]?.historyLen;
    s.transcript = s.transcript.slice(0, idx);
    s.history = (typeof cut === 'number' && cut <= s.history.length)
      ? s.history.slice(0, cut)
      : s.transcript.map((t) => ({ role: t.role, content: t.text }));

    // The removed turns owned this derived state, and nothing else clears it: a stale `lastTodos`
    // made the NEXT turn splice the deleted plan's remaining items into its todo list, and a
    // stale `resumeMode` resumed with a mode that no longer applied (audit 2026-12-22). Rebuild
    // what the transcript can still justify — a paused last turn keeps its Continue affordance.
    const lastTurn = s.transcript[s.transcript.length - 1];
    s.lastTodos = undefined;
    s.resumeMode = lastTurn?.role === 'assistant' && lastTurn.paused ? s.lastMode : undefined;
    s.planRun = undefined;
    s.executingPlan = false;
    // No `todos` post: the checklist is per-turn on the wire and switchSession rebuilds the
    // pane, which clears the bar (media/src/main.ts).
    this.post({ type: 'switchSession', sessionId: s.id, messages: s.transcript });
    this.post({ type: 'setInput', text: removedText, attachments: removedAttachments });
    if (fileCount) this.post({ type: 'notice', sessionId: s.id, text: `Reverted ${fileCount} file${fileCount !== 1 ? 's' : ''} to this point.`, icon: 'revert' });
    this.persist(s.id);

    await this.postCheckpoints(s);
  }

  private async handleRestoreCheckpoint(s: Session, id: string): Promise<void> {
    const files = await s.checkpoints.changedFiles(id);
    if (!files.length) {
      this.post({ type: 'notice', sessionId: s.id, text: 'Nothing to restore — the workspace already matches this point.' });
      return;
    }
    const plural = files.length > 1;
    const choice = await vscode.window.showWarningMessage(
      `Restore the workspace to before this message? ${files.length} file${plural ? 's' : ''} edited since then will be reverted.`,
      { modal: true },
      'Restore',
    );
    if (choice !== 'Restore') return;
    const n = await s.checkpoints.restore(id);
    this.post({ type: 'notice', sessionId: s.id, text: `Restored ${n} file${n !== 1 ? 's' : ''} to before this message.`, icon: 'revert' });
    await this.postCheckpoints(s);
  }

  /** Compute (but do NOT write) the file this plan will be saved to if approved. Stores the
   *  URI on the session so handleApprovePlan's writePlanFile call has a stable destination —
   *  nothing touches disk until the user actually approves and runs the plan. */
  private preparePlanFile(s: Session, title: string, request?: string): void {
    const cfg = vscode.workspace.getConfiguration('tiermux.plan');
    if (!cfg.get<boolean>('saveToFile', true)) return;
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws) return;
    const folder = (cfg.get<string>('folder', '.tiermux/plans') || '.tiermux/plans').replace(/^[\\/]+|[\\/]+$/g, '');
    const clean = (title || 'plan').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'plan';
    const d = new Date();
    const p2 = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
    const dir = vscode.Uri.joinPath(ws.uri, ...folder.split('/'));
    const fileUri = vscode.Uri.joinPath(dir, `${stamp}-${clean}.md`);
    s.pendingPlanFile = { uri: fileUri, title: title || 'Untitled', request };
  }

  /** Fire-and-forget: refine a prose-fallback plan card's steps via structurePlanSteps and
   *  re-post the same card. Skipped once the user has acted on the plan or moved on. */
  private upgradePlanSteps(s: Session, requestId: string, rawText: string): void {
    const pendingAtStart = s.pendingPlanUser;
    const structure = this.deps.structurePlanSteps ?? structurePlanSteps;
    void structure(rawText).then((steps) => {
      if (!steps || !steps.length) return;
      // NOT `isActiveRun`: the plan turn ENDS when the card is posted — the card is what waits for
      // a click — so the liveness check always lost the race and the refined steps were silently
      // dropped (audit 2026-12-22). The card's own presence is the real guard.
      if (!s.cards.some((c) => c.type === 'planProposed' && c.requestId === requestId)) return;
      if (s.pendingPlanUser !== pendingAtStart) return; // already approved/deferred/discarded
      this.postCard(s, { type: 'planProposed', sessionId: s.id, requestId, steps: formatStructuredSteps(steps), decisions: s.planDecisions.length ? [...s.planDecisions] : undefined });
    });
  }

  /** Write (or overwrite) the plan MD file for the session with the current steps. */
  private async writePlanFile(s: Session, steps: string, status: 'approved' | 'executing' = 'approved'): Promise<void> {
    if (!s.pendingPlanFile) return;
    const { uri, title, request } = s.pendingPlanFile;
    const body = renderPlanMarkdown(steps, {
      title,
      request,
      status,
      model: s.liveModel ? `${s.livePlatform ?? '?'}/${s.liveModel}` : undefined,
      sessionId: s.id,
      decisions: s.planDecisions,
    });
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(body));
      // Pass the URI directly on the notice (not looked up via s.pendingPlanFile at click
      // time) so the click still works after approval clears pendingPlanFile.
      this.post({ type: 'notice', sessionId: this.viewedId(), text: `Plan saved to ${vscode.workspace.asRelativePath(uri)}`, icon: 'save', action: { kind: 'openPlanFile', uri: uri.toString() } });
    } catch (e) {
      this.post({ type: 'notice', sessionId: this.viewedId(), text: `Could not save plan file: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  /** "Keep discussing": release the plan gate without executing or discarding. Nothing is
   *  written to disk — the plan only touches the filesystem once approved. */
  private handleDeferPlan(m: Extract<InMessage, { type: 'deferPlan' }>): void {
    const s = this.current();
    let proposed: string | undefined = m.steps;
    for (const c of s.cards) {
      if (c.type === 'planProposed' && c.requestId === m.requestId) {
        if (m.steps) (c as { steps?: string }).steps = m.steps;
        proposed ??= (c as { steps?: string }).steps;
        (c as { deferred?: boolean }).deferred = true;
      }
    }
    // The plan turn was withheld from history at proposal time; "keep discussing" without it left
    // the model with no request, no exploration and no plan to discuss.
    if (s.pendingPlanUser) s.history.push({ role: 'user', content: s.pendingPlanUser });
    if (s.pendingPlanWork) s.history.push(...s.pendingPlanWork);
    if (proposed) s.history.push({ role: 'assistant', content: `Proposed plan (not approved — the user wants to discuss it first):\n\n${proposed}` });
    s.pendingPlanUser = undefined;
    s.pendingPlanWork = undefined;
    this.persist(s.id);
  }

  private async handleApprovePlan(m: Extract<InMessage, { type: 'approvePlan' }>): Promise<void> {
    const s = this.current();
    if (!m.approved) {
      s.pendingPlanUser = undefined;
      s.pendingPlanWork = undefined;
      s.pendingPlanFile = undefined;
      s.planDecisions = [];
      // The webview used to send a FRESH id here, so this matched no card and the
      // planDiscarded note (matched by the TURN's requestId) rendered nowhere — while the card
      // stayed in s.cards and postLiveRunState re-posted it after every reload, leaving a
      // discarded plan executable (audit 2026-12-22). The webview now sends the turn's id;
      // removeCards keeps it from coming back.
      this.removeCards(s, (c) => c.type === 'planProposed' && c.requestId === m.requestId);
      this.post({ type: 'planDiscarded', sessionId: s.id, requestId: m.requestId });
      return;
    }

    // Build Plan commits the plan to disk — it does NOT execute it (that is the explicit Execute
    // click). No checkpoint of its own: this click has no transcript entry, so the file falls
    // under the still-open Plan turn's checkpoint, whose "Revert to here" undoes it.
    if (m.steps) await this.writePlanFile(s, m.steps);
    s.pendingPlanFile = undefined;
    this.removeCards(s, (c) => c.type === 'planProposed');
    const original = s.pendingPlanUser;
    s.pendingPlanUser = undefined;
    if (original) s.history.push({ role: 'user', content: original });
    if (s.pendingPlanWork) s.history.push(...s.pendingPlanWork);
    s.pendingPlanWork = undefined;
    if (m.steps) s.history.push({ role: 'assistant', content: `Approved plan:\n\n${m.steps}` });
    this.persist(s.id);
    s.planDecisions = [];
    this.post({ type: 'notice', sessionId: s.id, text: 'Plan approved — switch to Agent mode and send a message to start executing it.', icon: 'check' });
    if (this.sessions.has(s.id)) this.setStatus(s.id, 'idle');
  }

  /** Execute an approved plan: write it to a file, switch to Agent mode, and launch an agent
   *  turn seeded with the plan. Only fires on a direct Execute click. */
  private async handleExecutePlan(m: Extract<InMessage, { type: 'executePlan' }>): Promise<void> {
    const s = this.current();
    if (!m.steps?.trim()) return;

    // 1. Persist the plan exactly like Save does (file + history), so an executed plan is also
    //    saved to disk and remembered in conversation history.
    if (m.steps) await this.writePlanFile(s, m.steps, 'executing');
    s.pendingPlanFile = undefined;
    this.removeCards(s, (c) => c.type === 'planProposed');
    const original = s.pendingPlanUser;
    s.pendingPlanUser = undefined;
    if (original) s.history.push({ role: 'user', content: original });
    if (s.pendingPlanWork) s.history.push(...s.pendingPlanWork);
    s.pendingPlanWork = undefined;
    s.history.push({ role: 'assistant', content: `Approved plan:\n\n${m.steps}` });
    // Record the mode before persisting: executePlanRun pushes synthetic agent turns without
    // going through handleSend's withModeTag.
    s.lastMode = 'agent';
    this.persist(s.id);

    // 2. Switch the user's mode to Agent (their next message also lands in Agent) and show the
    //    executing ⚡ indicator for the about-to-launch run.
    this.post({ type: 'setMode', sessionId: s.id, mode: 'agent' });

    // 3. Structure the approved plan into steps and run them as one tracked agent turn (steps
    //    seeded as todos; executePlanRun derives each step's status from the run). Degrades to the
    //    legacy single-send path when no ≥2-step structure can be extracted (weak free models).
    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // A plan that came from the `exitPlanMode` tool (or that the user hand-edited on the card,
    // which re-serializes to the same shape) is ALREADY one clean step per numbered line — the
    // regex parser reads it exactly right, so the structurer model call is skipped. It still
    // runs for a ragged prose plan, which is what it was written for.
    const regexSteps = planStepsToTodos(m.steps).map((t) => t.content);
    const structuredSteps = isCleanNumberedList(m.steps)
      ? regexSteps
      : (await structurePlanSteps(m.steps) ?? regexSteps);
    if (structuredSteps.length >= 2) {
      const originalTask = (original ? contentToString(original) : 'the approved plan').replace(/\n\{\s*"type":\s*"(image_url|file)"/g, '').trim().slice(0, 200);
      s.executingPlan = true;
      s.planRun = {
        id: `plan-${Date.now()}`,
        originalTask,
        steps: structuredSteps.slice(0, 20).map((text) => ({ text, status: 'pending', attempts: 0 })),
        currentStep: 0,
        status: 'running',
        repairs: 0,
        startedAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.post({ type: 'planExecuting', sessionId: s.id, requestId, executing: true });
      this.persist(s.id);
      await this.executePlanRun(s, requestId);
      return;
    }

    // Legacy fallback: unstructurable plan text runs as ONE agent turn, exactly like before.
    this.post({ type: 'planExecuting', sessionId: s.id, requestId, executing: true });
    await this.handleSend({
      type: 'sendMessage',
      requestId,
      text: `Carry out this approved plan now, step by step:\n\n${m.steps}${(() => { const d = formatDecisionsForPrompt(s.planDecisions); s.planDecisions = []; return d ? `\n\n${d}` : ''; })()}`,
      mode: 'agent',
      model: s.model ?? 'auto',
      reasoningEffort: s.reasoningEffort,
    });
  }

  /** Execute an approved plan as ONE agent turn with the steps enumerated in the prompt. Owns
   *  the same UI lifecycle as handleSend (run slot, busy, checkpoints, persistence). Called from
   *  handleExecutePlan and from the webview's Resume button after a reload. */
  private async executePlanRun(s: Session, requestId: string): Promise<void> {
    if (!s.planRun) return;
    s.cancel?.cancel();
    s.cancel?.dispose();
    s.cancel = new vscode.CancellationTokenSource();
    s.activeRequestId = requestId;
    this.settlePendingAskUser(s);

    const release = await this.acquireRunSlot(s.id);
    if (s.activeRequestId !== requestId) { release(); return; }
    this.post({ type: 'busy', sessionId: s.id, busy: true });

    try {
      await s.checkpoints.begin(requestId, 'plan execution');
      this.beginInProgressTurn(s, requestId);
      const cbk = this.agentCallbacks(s, requestId, 'agent');
      const planState = s.planRun;
      planState.status = 'running';
      this.post({ type: 'planProgress', sessionId: s.id, requestId, state: planState });

      // An approved plan executes as ONE agent turn with the steps enumerated in the prompt and
      // seeded as todos, so the model's todoWrite progress (and the todo audit gate) is what
      // decides which steps are done — not an unconditional "all done" after the turn returns.
      const stepsText = planState.steps.map((st, i) => `${i + 1}. ${st.status === 'done' ? '[done] ' : ''}${st.text}`).join('\n');
      const decided = formatDecisionsForPrompt(s.planDecisions);
      s.planDecisions = [];
      const planPrompt = `Execute this approved plan completely, step by step, using your tools. Steps marked [done] are already finished — skip them. When finished, reply with a short summary of what changed.\n\n${stepsText}${decided ? `\n\n${decided}` : ''}`;
      const seeded: TodoItem[] = planState.steps.map((st, i) => ({
        content: st.text,
        status: st.status === 'done' ? 'completed' : i === planState.steps.findIndex((x) => x.status !== 'done') ? 'in_progress' : 'pending',
      }));
      s.lastTodos = seeded;
      this.post({ type: 'todos', sessionId: s.id, requestId, todos: seeded, followingPlan: true });
      s.history.push({ role: 'user', content: planPrompt });
      s.transcript.push({ role: 'user', text: planPrompt, requestId, ts: Date.now(), historyLen: s.history.length - 1 });
      this.post({ type: 'userEcho', sessionId: s.id, requestId, text: planPrompt });
      const sentAt = Date.now();
      const result = await runAgentStream({ ...this.makeAgentOpts(s, requestId, 'agent', s.reasoningEffort, cbk, s.model), todos: seeded }, {});

      if (!this.isActiveRun(s, requestId)) return;
      cbk.settleReasoning();

      // Step statuses come from what the run reported. todoWrite replaces the whole list, so map by
      // position when the length still matches; with no todo signal a clean finish counts as done.
      const todos = s.lastTodos ?? [];
      const stopped = !!result.failed || !!result.paused;
      planState.steps.forEach((st, i) => {
        if (st.status === 'done') return;
        if (todos.length === planState.steps.length) {
          st.status = todos[i].status === 'completed' ? 'done' : todos[i].status === 'in_progress' ? 'in_progress' : 'pending';
        } else if (!stopped && todos.every((t) => t.status === 'completed')) {
          st.status = 'done';
        }
      });
      planState.currentStep = Math.max(0, planState.steps.findIndex((x) => x.status !== 'done'));
      const allDone = planState.steps.every((x) => x.status === 'done');
      planState.status = result.failed ? 'failed' : allDone ? 'done' : 'paused';
      planState.updatedAt = Date.now();
      s.executingPlan = planState.status === 'paused' && !!result.paused;
      this.post({ type: 'planProgress', sessionId: s.id, requestId, state: planState });
      this.post({ type: 'planExecuting', sessionId: s.id, requestId, executing: s.executingPlan });

      if (result.failed) {
        const errorText = result.errorMessage || 'Plan execution failed. Try again, or switch to a different model.';
        this.pushAssistantTurn(s, requestId, { ...result, text: errorText }, sentAt);
        this.post({ type: 'assistantMessage', sessionId: s.id, requestId, text: errorText, platform: turnPlatformLabel(s.model, result, this.deps), model: turnModelLabel(s.model, result.model) });
        return;
      }
      const usage = this.takeTurnUsage(s, requestId);
      this.persistAgentTurn(s, result);
      this.pushAssistantTurn(s, requestId, result, sentAt, usage);
      this.rememberWindow(s, result.platform, result.model);
      const summary = result.text || (allDone ? 'Plan execution finished.' : 'Plan execution paused — some steps are not finished yet.');
      s.resumeMode = allDone ? undefined : 'agent';
      this.post({ type: 'assistantMessage', sessionId: s.id, requestId, text: summary, reasoning: result.reasoning, finishReason: result.finishReason, usage, platform: turnPlatformLabel(s.model, result, this.deps), model: turnModelLabel(s.model, result.model), paused: !allDone });
      this.post({ type: 'usageTotals', totals: this.currentUsageTotals(s) });
    } catch (e) {
      if (!this.isActiveRun(s, requestId)) return;
      this.post({ type: 'error', sessionId: s.id, requestId, message: e instanceof Error ? e.message : String(e) });
    } finally {
      release();
      if (this.isActiveRun(s, requestId)) {
        this.clearInProgressTurn(s, requestId);
        this.settlePendingApprovals(s, false);
        this.settlePendingAskUser(s);
        await this.finishCheckpoint(s, requestId);
        this.persist(s.id);
        this.post({ type: 'busy', sessionId: s.id, busy: false });
        this.setStatus(s.id, 'finished');
        this.notifyFinishedInBackground(s);
        await this.maybeAutoCondense(s);
        if (this.isActiveRun(s, requestId)) s.activeRequestId = undefined;
        this.drainQueued(s);
      }
    }
  }

  /** Append a run's outcome to history. Agent runs return their full working transcript as
   *  workMessages — persisting it is what lets a paused/failed run resume with memory. Tool-less
   *  runs fall back to the final text. */
  private persistAgentTurn(s: Session, result: AgentResult): void {
    // An aborted run's working transcript must not bleed into the next turn's history — the
    // model treated an abandoned tool call as a real request ("the next hola answered against
    // the previous project"). Stop leaves a final-reply bubble, not inherited messages.
    if (s.cancel?.token.isCancellationRequested) {
      s.history.push({ role: 'assistant', content: result.text });
      return;
    }
    if (result.workMessages && result.workMessages.length) s.history.push(...capForHistory(result.workMessages));
    else s.history.push({ role: 'assistant', content: result.text });
  }

  /** Record a finished turn WITH what the live view showed (reasoning, steps, usage, duration) so
   *  a re-render can rebuild the disclosures. Drains the per-requestId step accumulator. */
  /** Display-name form of a picker rationale. `entries` is the LAST chain (who was in line),
   *  `answered` every model that has written tokens so far (who actually ran). */
  private displayModelName(key: string): string {
    const sep = key.indexOf('::');
    const platformId = sep >= 0 ? key.slice(0, sep) : key;
    const modelId = sep >= 0 ? key.slice(sep + 2) : '';
    return `${displayNameForEntry({ platform: platformId, modelId }, this.deps)}/${modelId}`;
  }

  private displayRationale(s: Session, requestId: string, info: SelectionRationaleInfo): SelectionRationale {
    return {
      picked: info.picked ? this.displayModelName(info.picked) : undefined,
      entries: info.entries.map((e) => ({ ...e, model: this.displayModelName(e.model) })),
      answered: s.liveAnswered.get(requestId),
    };
  }

  /** The footer names `result.model`, so the popover's ✓ must name it too. They drifted when the
   *  serving model changed mid-turn without a fresh chain (2026-09-14: footer OrcaRouter, popover
   *  ✓ Vyce) — settle both from the one fact the engine reports before anything is persisted. */
  private settleRationale(s: Session, requestId: string, result: AgentResult): void {
    const raw = s.liveRationaleRaw.get(requestId);
    if (!raw || !result.platform || !result.model) return;
    const pickerShape: PickerRationale = { ...raw, taskKind: raw.taskKind as TaskKind };
    const display = this.displayRationale(s, requestId, rationaleForServed(pickerShape, result.platform, result.model));
    s.liveRationale.set(requestId, display);
    this.post({ type: 'selectionRationale', sessionId: s.id, requestId, taskKind: s.liveTaskKind ?? raw.taskKind, ...display });
  }

  /** The tokens THIS turn's provider calls reported — read from the per-requestId accumulator
   *  (usageSink) instead of diffing the shared UsageTracker, which mixed concurrent chats'
   *  tokens into one turn's footer and persisted the wrong numbers (audit 2026-12-22).
   *  reasoningTokens stays 0: no provider path reports it to the engine's usage hook. */
  private takeTurnUsage(s: Session, requestId: string): { promptTokens: number; completionTokens: number; reasoningTokens: number; totalTokens: number } {
    const u = s.turnUsage.get(requestId);
    s.turnUsage.delete(requestId);
    return {
      promptTokens: u?.promptTokens ?? 0,
      completionTokens: u?.completionTokens ?? 0,
      reasoningTokens: 0,
      totalTokens: u?.totalTokens ?? 0,
    };
  }

  private pushAssistantTurn(s: Session, requestId: string, result: AgentResult, sentAt: number, usage?: { promptTokens: number; completionTokens: number; reasoningTokens?: number; totalTokens: number }): void {
    const steps = s.liveSteps.get(requestId);
    s.liveSteps.delete(requestId);
    const rationale = s.liveRationale.get(requestId);
    s.liveRationale.delete(requestId);
    s.liveRationaleRaw.delete(requestId);
    // `answered` already points at the live list; drop the accumulator now that the entry owns it.
    s.liveAnswered.delete(requestId);
    // WorkReportData is persisted ON the entry (canonical) and posted live; `.text` also carries
    // the legacy markdown so older transcripts keep rendering — it is never parsed back.
    let text = result.text;
    // The agent loop leaves `checkpointId` unset (it has no requestId); the HOST owns the turn
    // identity, so it is stamped here — before the report is posted OR persisted, so the live
    // ResultCard and its replay resolve the same immutable baseline. Without it every
    // changed-file row renders unclickable and `diffCheckpointFile` is unreachable.
    const report = result.workReport
      ? { ...result.workReport, checkpointId: s.checkpoints.idForTurn(requestId) }
      : undefined;
    if (report) {
      text += renderLegacyMarkdown(report); // LEGACY TRANSCRIPT SERIALIZATION — remove after the minimum supported transcript migration window.
      this.post({ type: 'workReport', sessionId: s.id, requestId, report });
    }
    s.transcript.push({
      role: 'assistant',
      text,
      // Carried so a replayed footer can vote (voteCtx is keyed by it). "Revert to here" only
      // ever matches role==='user' entries, so this can't be mistaken for a revert anchor.
      requestId,
      model: result.model ? `${result.runtimeName ?? result.platform}/${result.model}` : undefined,
      ts: Date.now(),
      secs: Math.max(0, Math.round((Date.now() - sentAt) / 1000)),
      reasoning: result.reasoning || undefined,
      usage: usage ? { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, reasoningTokens: usage.reasoningTokens } : undefined,
      steps: steps && steps.length ? steps : undefined,
      rationale: rationale && rationale.entries.length ? rationale : undefined,
      paused: result.paused || undefined,
      workReport: report,
    });
  }

  /** True while `requestId` is still the active run in `session` (Stop or supersession clears
   *  it, dropping the abandoned run's output). About liveness, not visibility — background
   *  runs keep streaming into their hidden pane. */
  private isActiveRun(s: Session, requestId: string): boolean {
    return s.activeRequestId === requestId;
  }

  /** Cancel a session's in-flight run and detach it. Does NOT touch the webview DOM: what
   *  already rendered stays (a `switchSession` rebuild here replayed a transcript missing the
   *  turn just abandoned, so all partial progress vanished). */
  private stopRun(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (!s) return;

    const qi = this.runQueue.findIndex((q) => q.sessionId === sessionId);
    if (qi >= 0) { this.runQueue.splice(qi, 1)[0].resolve(); }
    // Capture before clearing: handleApprovePlan's finally only posts planExecuting:false while
    // isActiveRun holds, which Stop breaks below — the mode pill stayed stuck on "Agent ⚡".
    const wasExecutingPlan = s.executingPlan;
    const executingRequestId = s.activeRequestId;
    for (const q of s.queuedSends ?? []) this.post({ type: 'queuedMessage', sessionId: s.id, requestId: q.requestId, state: 'dropped' });
    s.queuedSends = [];
    s.pendingSteer?.clear();
    s.cancel?.cancel();
    s.activeRequestId = undefined; // invalidates the run's liveness guard (isActiveRun)
    // The run's own finally is skipped by that guard, so a stopped turn must not be left
    // looking like a crash for the next reload to "recover".
    if (executingRequestId) this.clearInProgressTurn(s, executingRequestId);
    // These four maps are keyed by requestId and otherwise drained ONLY by pushAssistantTurn, so
    // every stopped / superseded / early-failed turn leaked its live steps (detail strings
    // included) for the life of the window (audit 2026-12-22).
    if (executingRequestId) {
      s.liveSteps.delete(executingRequestId);
      s.liveRationale.delete(executingRequestId);
      s.liveRationaleRaw.delete(executingRequestId);
      s.liveAnswered.delete(executingRequestId);
      s.turnUsage.delete(executingRequestId);
    }
    this.settlePendingApprovals(s, false); // unblock any command/edit awaiting a click
    this.settlePendingAskUser(s); // unblock any in-chat askUser card
    s.pendingPlanUser = undefined;
    s.pendingPlanWork = undefined;
    s.executingPlan = false;
    s.cards = [];
    this.setStatus(sessionId, 'idle');

    if (wasExecutingPlan && executingRequestId) {
      this.post({ type: 'planExecuting', sessionId, requestId: executingRequestId, executing: false });
    }

    this.post({ type: 'busy', sessionId, busy: false });
  }

  /** Consent record for THIS workspace's `.tiermux/hooks.json`, keyed by content hash in
   *  workspaceState (already per-workspace) — editing the file changes the hash and re-asks.
   *  Project hooks stay inert until approved; `tiermux.agent.hooks` user hooks never need it. */
  private hooksConsent(): { approved: boolean } {
    try {
      const { hooks, hash } = loadProjectHooks(effectiveRootUri().fsPath);
      if (!hooks.length || !hash) return { approved: false };
      const stored = this.deps.workspaceState.get<{ hash: string; decision: 'approved' | 'denied' }>(HOOKS_CONSENT_KEY);
      return { approved: stored?.hash === hash && stored.decision === 'approved' };
    } catch { return { approved: false }; }
  }

  private hooksPrompted = new Set<string>();
  private sessionStartFired = new Set<string>();

  /** One modal per hooks.json content per window: approve stores the hash, anything else
   *  stores 'denied' for that hash (re-ask only when the file changes). Best-effort — a
   *  consent failure leaves project hooks inert, never blocks the send. */
  private async maybePromptHooksConsent(): Promise<void> {
    try {
      const { hooks, hash } = loadProjectHooks(effectiveRootUri().fsPath);
      if (!hooks.length || !hash || this.hooksPrompted.has(hash)) return;
      const stored = this.deps.workspaceState.get<{ hash: string }>(HOOKS_CONSENT_KEY);
      if (stored?.hash === hash) return;
      this.hooksPrompted.add(hash);
      const list = hooks.map((h) => `• ${h.event}${h.matcher ? ` [${h.matcher}]` : ''} — \`${h.command}\``).join('\n');
      const pick = await vscode.window.showWarningMessage(
        `This workspace's \`.tiermux/hooks.json\` declares ${hooks.length} hook(s) that run shell commands automatically on agent events:\n\n${list}\n\nApprove them for this exact file? Editing the file will ask again.`,
        { modal: true }, 'Approve', 'Not now');
      await this.deps.workspaceState.update(HOOKS_CONSENT_KEY,
        { hash, decision: pick === 'Approve' ? 'approved' : 'denied' });
    } catch { /* consent is best-effort */ }
  }

  /** SessionStart hooks fire once per session, before the first agent run — output lands as
   *  transcript notices. Fire-and-forget: a hook can delay the notice, never the turn. */
  private async fireSessionStartHooks(s: Session): Promise<void> {
    try {
      const runner = createHookRunner({
        hooks: loadApprovedHooks({ projectApproved: this.hooksConsent().approved }),
        sessionId: s.id,
      });
      if (!runner) return;
      for (const text of await runner.sessionStart()) {
        this.post({ type: 'notice', sessionId: s.id, text });
      }
    } catch { /* a hook must never cost the turn */ }
  }

  private makeAgentOpts(
    s: Session,
    requestId: string,
    mode: AgentMode,
    effort: ReasoningEffort | undefined,
    callbacks: ReturnType<typeof this.agentCallbacks>,
    pinnedModel?: string,
    excludeModels?: string[],
  ): AgentOpts {
    this.watchTasks(s.id); // realtime badge: registry mutations push backgroundTasks live
    return {
      messages: s.history,
      mode,
      effort,
      pinnedModel,
      excludeModels,
      sessionId: s.id,
      requestId,
      mentionCount: s.lastMentionCount,
      skills: [...this.skills().values()],
      sessionFiles: async () => formatSessionFiles(await readSessionFileStates(s.checkpoints.touchedFiles())),
      abortSignal: s.cancel ? tokenToAbortSignal(s.cancel.token) : undefined,
      // Read by the engine's toolApproval policy (policyFromSettings).
      autoApprove: this.autoApprove,
      toolCompaction: (() => {
        const v = vscode.workspace.getConfiguration('tiermux.agent').get<string>('toolCompaction', 'light');
        return v === 'off' || v === 'aggressive' ? v : 'light';
      })(),
      // Declared and documented since v3, read by nothing until 2026-09-05 — the engine
      // hardcoded the same 50, so raising it in settings silently did nothing.
      // Only a value the USER set: unset lets the engine apply its 200-step runaway backstop.
      maxStepsPerTurn: (() => {
        const i = vscode.workspace.getConfiguration('tiermux.agent').inspect<number>('maxStepsPerTurn');
        return i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue;
      })(),
      verifyFixRounds: vscode.workspace.getConfiguration('tiermux.agent').get<number>('verifyFixRounds', 1),
      lintFixRounds: vscode.workspace.getConfiguration('tiermux.agent').get<number>('lintFixRounds', 1),
      hooksApproved: this.hooksConsent().approved,
      auditTodos: vscode.workspace.getConfiguration('tiermux.agent').get<boolean>('auditTodos', true),
      reviewGate: vscode.workspace.getConfiguration('tiermux.agent').get<boolean>('reviewGate', true),
      ...callbacks,
    };
  }

  /** Build the streaming callbacks for a run, each gated on the run still being active IN ITS
   *  SESSION (a cancelled run goes quiet; background runs keep streaming). */
  private agentCallbacks(s: Session, requestId: string, mode: Mode): Omit<AgentOpts, 'messages' | 'mode' | 'effort' | 'abortSignal' | 'pinnedModel' | 'taskKind'> & { settleReasoning(): void } {
    // A thin map of engine events onto the webview protocol: onChunk → `chunk`, onReasoning →
    // reasoning toolStatus cards, onTool → toolStatus running/done/error, onError → `error`;
    // assistantStart is posted at ENTER and assistantMessage + busy:false at finish.
    const live = (): boolean => this.isActiveRun(s, requestId);
    /** "platform::modelId" → the "Provider/model-id" display string the popover and footer use. */
    const displayModelName = (key: string): string => this.displayModelName(key);

    // Live command output: runCommand reports its rolling tail mid-execution; the card needs the
    // call's name/args to re-render its header, cached from the 'running' ToolEvent.
    const toolMeta = new Map<string, { name: string; args: unknown }>();
    const pendingToolOutputs = new Map<string, string>();
    let lastToolOutputAt = 0;
    let toolOutputTimer: ReturnType<typeof setTimeout> | undefined;
    const flushToolOutput = (): void => {
      toolOutputTimer = undefined;
      if (!pendingToolOutputs.size || !live()) { pendingToolOutputs.clear(); return; }
      lastToolOutputAt = Date.now();
      for (const [toolCallId, detail] of pendingToolOutputs) {
        const meta = toolMeta.get(toolCallId);
        if (meta) this.post({ type: 'toolStatus', sessionId: s.id, requestId, toolCallId, name: meta.name, args: meta.args, state: 'running', detail });
      }
      pendingToolOutputs.clear();
    };

    // Reasoning stream: ONE block per thinking burst (think→tool→think timeline). A tool call
    // settles the current burst with its duration and advances the segment id so the next delta
    // opens a fresh block below the tool card.
    let reasoningSeg = 0;
    const reasoningId = () => `reason-${requestId}-${reasoningSeg}`;
    let reasoningText = '';
    let reasoningStart = 0;
    const flushReasoningDone = () => {
      // `reasoningStart` set ⇒ a 'running' block was already posted, so settle it regardless of
      // the buffer: requiring text left a block spinning forever when the burst trimmed to nothing.
      if (!reasoningStart) return;
      const durationMs = Date.now() - reasoningStart;
      this.post({ type: 'toolStatus', sessionId: s.id, requestId, toolCallId: reasoningId(), name: 'reasoning', args: undefined, state: 'done', detail: reasoningText, durationMs });
      reasoningStart = 0;
      // Advance the segment HERE too: whichever flush path runs first must hand the next burst a
      // fresh id, or the next step's reasoning re-opened the settled block and re-appended the
      // whole thing at the end of the flow (the "reasoning suddenly appears" bug).
      reasoningSeg++;
      reasoningText = '';
    };
    // A tool call interrupted reasoning: settle the current burst (flush now also advances the
    // segment) so reasoning that resumes AFTER the tool renders as its own block.
    const endReasoningSegment = () => {
      flushReasoningDone();
    };

    return {
      // Not an AgentOpts field — a host-side settle hook the finish paths call right before the
      // final assistantMessage: a turn that ENDED on reasoning (no trailing text) must post the
      // 'done' toolStatus or the block stays "Thinking…" forever (and the settle-time whole-CoT
      // insert in the webview never fires because a stale running block exists).
      settleReasoning: flushReasoningDone,
      // Turn usage sink — the v3 engine reports provider-measured tokens here (the old
      // loop set this itself; v3 expects the host to provide it). Without it the footer
      // shows "0 in · 0 out" even on successful turns. Feeds the UsageTracker whose
      // before/after diff handleSend reads.
      usageSink: (info) => {
        const u = s.turnUsage.get(requestId) ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
        u.promptTokens += info.inputTokens || 0;
        u.completionTokens += info.outputTokens || 0;
        u.totalTokens += (info.inputTokens || 0) + (info.outputTokens || 0);
        s.turnUsage.set(requestId, u);
        this.deps.usage.add({
          prompt_tokens: info.inputTokens,
          completion_tokens: info.outputTokens,
          total_tokens: info.inputTokens + info.outputTokens,
        });
        // Attribute this call to the model that actually made it (info.model is
        // "platform::modelId", the same shape reportServed uses) — addRequest is the only
        // writer of the lifetime byModel store the "Est. saved" tile reads, and until now
        // nothing ever called it, so that stat was stuck at 0 (or a frozen v1 migration).
        const sep = info.model.indexOf('::');
        if (sep > 0) {
          this.deps.usageStore.addRequest(info.model.slice(0, sep), info.model.slice(sep + 2), info.inputTokens, info.outputTokens);
        }
        // "Answered this turn": sum this call into its model's row (one event per STEP, so a
        // 15-step turn on one model is one row, not fifteen) and re-post the rationale so the
        // footer's (?) sees every model that wrote tokens — not just the last one selected.
        if (live() && sep > 0) {
          const name = displayModelName(info.model);
          const list = s.liveAnswered.get(requestId) ?? [];
          const row = list.find((a) => a.model === name);
          if (row) { row.inputTokens += info.inputTokens; row.outputTokens += info.outputTokens; }
          else list.push({ model: name, inputTokens: info.inputTokens, outputTokens: info.outputTokens, pass: info.pass ?? 1 });
          s.liveAnswered.set(requestId, list);
          const rationale = s.liveRationale.get(requestId);
          if (rationale) {
            rationale.answered = list;
            this.post({ type: 'selectionRationale', sessionId: s.id, requestId, taskKind: s.liveTaskKind ?? 'chat', ...rationale });
          }
        }
      },
      // Checkpoint baseline: the write tools call this AFTER reading the pre-write content and
      // BEFORE mutating — the accurate capture point (the old onTool hook below ran from the
      // engine's onStepEnd, i.e. after the write landed, so "before" snapshots stored the
      // post-edit content and undo restored files to their already-edited state).
      onBeforeWrite: (uri, before) => s.checkpoints.record(uri, before),
      onModel: (platform, model, runtimeName) => {        if (!live()) return;
        // The engine reports the model that ACTUALLY serves (reportServed). Overriding it with
        // the pin's modelId here is what paired "Kilo Gateway" with an OpenRouter model id in
        // the footer when the turn failed over (2026-08-31 repro) — show what really ran.
        s.livePlatform = platform;
        s.liveModel = model;
        s.liveRuntimeName = runtimeName;
        this.post({ type: 'assistantStart', sessionId: s.id, requestId, platform: turnPlatformLabel(s.model, { runtimeName, platform }, this.deps), model });
      },
      onTool: (e: ToolEvent) => {
        if (!live()) return;
        endReasoningSegment(); // reasoning gave way to a tool call — settle this burst, start a new segment

        // Per-call timing: start on the first 'running', diff on settlement. A long-pending
        // approval counts — that wait is how long the call took from the model's perspective.
        const mappedState = e.state === 'queued' ? 'running' : e.state as 'running' | 'done' | 'error';
        if (mappedState === 'running') {
          if (!s.toolStartTimes.has(e.toolCallId)) s.toolStartTimes.set(e.toolCallId, Date.now());
          toolMeta.set(e.toolCallId, { name: e.name, args: e.args });
        } else {
          toolMeta.delete(e.toolCallId);
        }
        let durationMs: number | undefined;
        if (mappedState === 'done' || mappedState === 'error') {
          const start = s.toolStartTimes.get(e.toolCallId);
          if (start != null) {
            durationMs = Date.now() - start;
            s.toolStartTimes.delete(e.toolCallId);
          }
        }

        const steps = s.liveSteps.get(requestId) ?? [];
        const i = steps.findIndex((st) => st.toolCallId === e.toolCallId);
        const entry: TranscriptStep = { toolCallId: e.toolCallId, name: e.name, args: e.args, state: mappedState, detail: e.detail, durationMs };
        // Checkpoint baselines are captured by the tools (onBeforeWrite → CheckpointManager.record),
        // not here: v3 fires tool events from onStepEnd, after the write, so a snapshot taken here
        // held post-edit content and undo restored nothing.
        if (i >= 0) steps[i] = entry; else steps.push(entry);
        s.liveSteps.set(requestId, steps);

        // Attribute shell-command edits to the agent: diff git's dirty set before/after the
        // command and mark changed files TierMux-touched. A user editing exactly while a command
        // runs would misattribute — rare, acceptable.
        if (e.name === 'runCommand') {
          const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (cwd) {
            if (mappedState === 'running' && !s.commandBaselines.has(e.toolCallId)) {
              s.commandBaselines.set(e.toolCallId, statusLines(cwd));
            } else if (mappedState === 'done' || mappedState === 'error') {
              const before = s.commandBaselines.get(e.toolCallId);
              s.commandBaselines.delete(e.toolCallId);
              if (before) {
                void before.then(async (pre) => {
                  const post = await statusLines(cwd);
                  const changed: string[] = [];
                  for (const [p, line] of post) if (pre.get(p) !== line) changed.push(p);
                  if (changed.length) s.checkpoints.recordTouched(changed);
                });
              }
            }
          }
        }

        if (WRITE_TOOL_NAMES.has(e.name) && s.liveActivity !== 'Modifications') {
          s.liveActivity = 'Modifications';
          this.postSessionList();
        }
        this.post({ type: 'toolStatus', sessionId: s.id, requestId, toolCallId: e.toolCallId, name: e.name, args: e.args, state: mappedState, detail: e.detail, durationMs });

        // Crash-recovery snapshot: append this completed/errored tool call to the in-progress
        // transcript and persist immediately, so a mid-turn extension-host crash loses at most
        // the tool call currently running, not the whole turn's work so far.
        if ((mappedState === 'done' || mappedState === 'error') && s.inProgressTurn?.requestId === requestId) {
          s.inProgressTurn.workMessages.push(
            { role: 'assistant', content: null, tool_calls: [{ id: e.toolCallId, type: 'function', function: { name: e.name, arguments: JSON.stringify(e.args ?? {}) } }] },
            { role: 'tool', content: e.detail ?? '', tool_call_id: e.toolCallId },
          );
          this.persist(s.id);
        }
      },
      onToolOutput: (toolCallId, detail) => {
        if (!live() || !toolMeta.has(toolCallId)) return;
        pendingToolOutputs.set(toolCallId, detail);
        const wait = 250 - (Date.now() - lastToolOutputAt);
        if (wait <= 0) flushToolOutput();
        else if (!toolOutputTimer) toolOutputTimer = setTimeout(flushToolOutput, wait);
      },
      onReasoning: (text) => {
        if (!live()) return;
        if (!text) return;
        if (!reasoningStart) reasoningStart = Date.now();
        // Append the raw delta — joining trimmed fragments with '\n' rendered each one as its own
        // line (breaks:true) and produced huge gaps. trimStart only so a leading newline doesn't
        // render as a blank first line.
        reasoningText = (reasoningText + text).replace(/^\s+/, '');
        // Always 'running' while the reasoning stream is live; the webview auto-opens the block
        // and shows "Thinking…". Settled to 'done' (with duration) at turn finalize below.
        this.post({ type: 'toolStatus', sessionId: s.id, requestId, toolCallId: reasoningId(), name: 'reasoning', args: undefined, state: 'running', detail: reasoningText });
      },
      onStep: (phase, label) => { if (!live()) return; s.lastStepLabel = label; this.post({ type: 'agentStep', sessionId: s.id, requestId, phase: phase as 'thinking' | 'synthesizing' | 'done', label }); },
      onSteerReady: (steer, cancelSteer) => { s.steer = live() ? steer : undefined; s.steerCancel = live() ? cancelSteer : undefined; },
      onTokens: (tokens) => { if (live()) this.post({ type: 'turnTokens', sessionId: s.id, tokens }); },
      readCache: s.readCache ?? (s.readCache = new Map()),
      onTodos: (todos) => {
        if (!live()) return;
        s.lastTodos = todos;
        this.post({ type: 'todos', sessionId: s.id, requestId, todos, followingPlan: !!s.executingPlan });
        // Keep the AI Elements Plan card in lockstep with todo progress while a plan executes.
        if (s.executingPlan && todos.length) this.post({ type: 'planData', sessionId: s.id, requestId, data: planDataFromTodos('Approved plan', todos) });
      },
      onChunk: (text) => {
        if (!live()) return;
        flushReasoningDone(); // reasoning gave way to the final answer — settle the "Thought for Ns" block
        if (s.liveActivity !== 'Text change') { s.liveActivity = 'Text change'; this.postSessionList(); }
        this.post({ type: 'assistantChunk', sessionId: s.id, requestId, text });
      },
      onRetractDraft: () => {
        if (!live()) return;
        // Hand the webview the reasoning segment this draft is about to become; the reasoning post
        // that follows carries the same toolCallId, so it updates the block in place.
        if (!reasoningStart) reasoningStart = Date.now();
        this.post({ type: 'clearDraft', sessionId: s.id, requestId, reasoningId: reasoningId() });
      },
      onAskUser: async (questions) => {
        if (!live()) return { status: 'cancelled', answers: [] };

        const callId = `ask-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const result = await this.requestAskUser(s, requestId, callId, questions);
        if (mode === 'plan') s.planDecisions = addDecisions(s.planDecisions, questions, result);
        return result;
      },
      onPermissionAsk: async (info) => {
        if (!live()) return 'reject';

        const dangerous = !!(info.command && isDangerous(info.command));
        // Global Auto-approve toggle = full permission: only the catastrophic tier still asks
        // (outside-the-project deletes, sudo, lost uncommitted work, force-push, publish…).
        if (this.autoApprove && !(info.command && isCatastrophic(info.command, (() => { try { return effectiveRootUri().fsPath; } catch { return undefined; } })()))) return 'once';
        // Per-tool session allowlist: the user already clicked "Always" for this tool kind this
        // session — auto-approve matching calls, but NEVER a dangerous command (those keep asking).
        if (info.toolName && !dangerous && s.alwaysAllowTools.has(info.toolName)) return 'once';

        const resp = await this.requestPermissionAsk(s.id, requestId, {
          title: info.title,
          ...(info.pattern ? { pattern: info.pattern } : {}),
          ...(info.command ? { command: info.command } : {}),
          ...(dangerous ? { dangerous } : {}),
        });
        // "Always" = remember this tool kind for the rest of the session so we stop asking for it.
        // Skip dangerous commands so a one-off "Always" on a risky command can't disable its gate.
        if (resp === 'always' && info.toolName && !dangerous) s.alwaysAllowTools.add(info.toolName);
        return resp;
      },
      onFailover: (from, reason) => {
        if (!live()) return;
        const sep = from.indexOf('::');
        const platformId = sep >= 0 ? from.slice(0, sep) : from;
        const modelId = sep >= 0 ? from.slice(sep + 2) : '';
        this.post({ type: 'failoverNotice', sessionId: s.id, requestId, from: `${displayNameForEntry({ platform: platformId, modelId }, this.deps)}/${modelId}`, reason });
      },
      onSelectionRationale: (info) => {
        if (!live()) { diagLog('chat.rationale', `requestId=${requestId} DROPPED — run no longer active`); return; }
        const rationale = this.displayRationale(s, requestId, info);
        s.liveTaskKind = info.taskKind;
        s.liveRationaleRaw.set(requestId, info);
        s.liveRationale.set(requestId, rationale);
        diagLog('chat.rationale', `requestId=${requestId} entries=${rationale.entries.length} picked=${rationale.picked ?? '<none>'} → posted`);
        this.post({ type: 'selectionRationale', sessionId: s.id, requestId, taskKind: info.taskKind, ...rationale });
      },
      onKeyRotated: (info) => {
        if (!live()) return;
        const name = getPlatformInfo(info.platform as Platform)?.name ?? info.platform;
        this.post({ type: 'keyRotated', sessionId: s.id, requestId, platform: info.platform, platformName: name, keyIndex: info.keyIndex, keyTotal: info.keyTotal });
      },
      onError: (message) => {
        if (!live()) return;
        this.post({ type: 'error', sessionId: s.id, requestId, message });
      },
      onWarning: (message) => {

        if (!live()) return;
        this.post({ type: 'notice', sessionId: s.id, text: message });
      },
    };
  }

  /** When every configured model was exhausted, show a plain notice and offer to manage models.
   *  No-op for any other error kind. */
  private async maybeRecommendModels(e: unknown): Promise<void> {
    if (!(e instanceof AllModelsFailedError)) return;
    const enabledCount = this.deps.settings.enabledByPriority().length;
    const failedLine = enabledCount <= 1
      ? 'Your enabled model could not handle this request.'
      : `${enabledCount} enabled models failed to handle this request.`;
    const choice = await vscode.window.showInformationMessage(
      failedLine,
      'Manage Models',
    );
    if (choice === 'Manage Models') void vscode.commands.executeCommand('tiermux.openModelSettings');
  }

  /** Plan mode's card. The model declares a plan by calling `exitPlanMode` (result.plan); the regex
   *  gate is only a fallback for models too weak to call the tool, and never runs on a PAUSED turn
   *  (a cut-off draft is not a plan). Outcome 'no-change' is a FINDING, not a plan — a card would ask
   *  the user to approve executing nothing (2026-09-01) — so it falls through to the answer bubble.
   *  On a card the turn is NOT committed to history (the last entry — this turn's user message, or a
   *  Continue nudge — is popped); approve/defer re-add it together with the exploration.
   *  `requestContent` is the request to re-add on approval; omit it on a resume, where the original
   *  request and the first pass's work were already committed at the pause. */
  private proposePlanCard(
    s: Session,
    requestId: string,
    result: AgentResult,
    replyText: string,
    ctx: { request: string; requestContent?: ChatContent },
  ): { posted: boolean; replyText: string } {
    const noChange = result.plan?.outcome === 'no-change' ? result.plan : undefined;
    let text = replyText;
    if (noChange && !text.trim() && noChange.finding?.trim()) text = noChange.finding.trim();
    const steps: string | null = noChange
      ? null
      : result.plan
        ? formatPlanForCard(result.plan)
        : !result.paused && looksLikeActionablePlan(text) ? text : null;
    if (!steps) return { posted: false, replyText: text };
    s.history.length -= 1;
    s.pendingPlanUser = ctx.requestContent;
    s.pendingPlanWork = result.workMessages?.length ? capForHistory(result.workMessages) : undefined;
    this.postCard(s, { type: 'planProposed', sessionId: s.id, requestId, steps, decisions: s.planDecisions.length ? [...s.planDecisions] : undefined });
    this.preparePlanFile(s, result.plan?.title || ctx.request, ctx.request);
    // Fire-and-forget re-refine ONLY on the fallback path: a tool-declared plan is already one clean
    // step per line, so re-asking a model to restructure it is pure waste.
    if (!result.plan) this.upgradePlanSteps(s, requestId, text);
    return { posted: true, replyText: text };
  }

  /** The user's own request behind a Continue: the newest user message that is not a Continue nudge. */
  private lastRequestText(s: Session): string {
    for (let i = s.history.length - 1; i >= 0; i--) {
      const m = s.history[i];
      if (m.role !== 'user') continue;
      const t = contentToString(m.content);
      if (!t.startsWith('Continue from where you left off')) return t;
    }
    return '';
  }

  /** Resume a paused run (step cap or a free model dropping out). The working transcript is
   *  already in history, so the agent picks up rather than re-planning. It resumes in the mode
   *  that paused (`resumeMode`): Ask stays read-only, Plan stays edit-free and can still end on
   *  the plan card — Continue must never hand a read-only mode edit tools. */
  private async handleResume(m: Extract<InMessage, { type: 'resume' }>): Promise<void> {
    const s = this.current();
    const resumeMode: AgentMode = s.resumeMode ?? 'agent';
    this.settlePendingAskUser(s);
    // Always reflect the mode the resume actually runs in. The old `!== 'agent'` guard left the
    // composer showing Ask after the user switched away and pressed Continue on an Agent pause —
    // an agent turn with full tools while the UI said read-only.
    s.lastMode = resumeMode;
    this.post({ type: 'setMode', sessionId: s.id, mode: resumeMode });

    const carried = (s.lastTodos ?? []).filter((t) => t.status !== 'completed');
    const completedBefore = (s.lastTodos ?? []).filter((t) => t.status === 'completed').length;
    let autoNext = false;
    s.history.push({
      role: 'user',
      content: resumeMode === 'plan'
        ? 'Continue from where you left off. Finish investigating — do not re-read what you already read — then close this turn with exitPlanMode (or askUser if a question is still open).'
          + (carried.length ? `\n\nStill open:\n${carried.map((t) => `- ${t.content}`).join('\n')}` : '')
        : continuePrompt(carried.map((t) => t.content)),
    });
    // Cancel the previous run BEFORE replacing the token. CancellationTokenSource.dispose()
    // only drops listeners — it does NOT abort — so without cancel() a pre-empted in-flight
    // run keeps executing its model call in the background, wasting tokens and racing the
    // new run (a root cause of follow-up sends landing as silent "0 in / 0 out" turns).
    s.cancel?.cancel();
    s.cancel?.dispose();
    s.cancel = new vscode.CancellationTokenSource();
    s.activeRequestId = m.requestId;
    const release = await this.acquireRunSlot(s.id);
    if (s.activeRequestId !== m.requestId) { release(); if (this.sessions.has(s.id)) this.setStatus(s.id, 'idle'); return; }
    this.post({ type: 'busy', sessionId: s.id, busy: true });
    try {
      await s.checkpoints.begin(m.requestId, 'Continue');
      const sentAt = Date.now();
      this.beginInProgressTurn(s, m.requestId);
      const cbk4 = this.agentCallbacks(s, m.requestId, resumeMode);
      // The list belongs to the TASK, not the turn: re-render it under this requestId (each
      // turn builds its own card) and hand it to the engine, whose transcript may have pruned
      // the todoWrite result away.
      if (s.lastTodos?.length) {
        this.post({ type: 'todos', sessionId: s.id, requestId: m.requestId, todos: s.lastTodos, followingPlan: !!s.executingPlan });
      }
      // runAgentStream hard-codes mode:'agent' — Ask and Plan resumes must use their own runners.
      const run = resumeMode === 'ask' ? runAskStream : resumeMode === 'plan' ? runPlanStream : runAgentStream;
      const result = await run({ ...this.makeAgentOpts(s, m.requestId, resumeMode, s.reasoningEffort, cbk4, s.model), todos: s.lastTodos }, {});
      if (!this.isActiveRun(s, m.requestId)) return; // abandoned mid-run by a cancel
      // See the `result.failed` guard in the main send handler — show a real reply bubble with
      // the failure reason instead of a phantom blank "successful" turn.
      if (result.failed) {
        if (s.history[s.history.length - 1]?.role === 'user') s.history.pop();
        const errorText = result.errorMessage || 'I wasn\'t able to produce a response. Try again, or switch to a different model.';
        cbk4.settleReasoning();
        this.pushAssistantTurn(s, m.requestId, { ...result, text: errorText }, sentAt);
        this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: errorText, platform: turnPlatformLabel(s.model, result, this.deps), model: turnModelLabel(s.model, result.model) });
        return;
      }
      // A Plan-mode Continue can finish the plan: same card as the first pass, but the request and
      // first-pass exploration are already in history, so only this pass's work is held for approval.
      let shown = result;
      if (resumeMode === 'plan') {
        const proposed = this.proposePlanCard(s, m.requestId, result, result.text, { request: this.lastRequestText(s) });
        if (proposed.posted) { s.resumeMode = undefined; return; }
        shown = { ...result, text: proposed.replyText };
      }
      cbk4.settleReasoning();
      const usage = this.takeTurnUsage(s, m.requestId);
      this.persistAgentTurn(s, shown);
      this.pushAssistantTurn(s, m.requestId, shown, sentAt, usage);
      this.rememberWindow(s, result.platform, result.model);
      if (result.taskKind && result.platform && result.model) {
        s.voteCtx.set(m.requestId, { taskKind: result.taskKind, platform: result.platform, model: result.model, last: 'none' });
        this.recordTurnSignal(s, result);
      }
      // Same rule as a first send: unfinished todos keep Continue, or a resume that stopped early left no way on.
      const resumable = !!result.paused || (s.lastTodos ?? []).some((t) => t.status !== 'completed');
      autoNext = this.wantsAutoContinue(s, resumeMode, resumable, result, completedBefore);
      s.resumeMode = resumable ? resumeMode : undefined;
      this.post({ type: 'assistantMessage', sessionId: s.id, requestId: m.requestId, text: shown.text, reasoning: result.reasoning, finishReason: result.finishReason, usage, platform: turnPlatformLabel(s.model, result, this.deps), model: result.model, paused: resumable });
      this.post({ type: 'usageTotals', totals: this.currentUsageTotals(s) });
    } catch (e) {
      if (!this.isActiveRun(s, m.requestId)) return;
      this.post({ type: 'error', sessionId: s.id, requestId: m.requestId, message: e instanceof Error ? e.message : String(e) });
      void this.maybeRecommendModels(e);

      if (s.history[s.history.length - 1]?.role === 'user') s.history.pop();
    } finally {
      release();
      if (this.isActiveRun(s, m.requestId)) {
        this.clearInProgressTurn(s, m.requestId);
        this.settlePendingApprovals(s, false);
        this.settlePendingAskUser(s);
        await this.finishCheckpoint(s, m.requestId);
        this.persist(s.id);
        this.post({ type: 'busy', sessionId: s.id, busy: false });
        this.setStatus(s.id, 'finished');
        this.notifyFinishedInBackground(s);
        await this.maybeAutoCondense(s);
        if (this.isActiveRun(s, m.requestId)) s.activeRequestId = undefined;
        this.drainQueued(s);
        if (autoNext) this.pressContinue(s);
      }
    }
  }

  /** Reads `tiermux.mcpServers`, upgrading any legacy (pre-native-schema) entries on the fly. */
  private readMcpServersConfig(): Record<string, McpServerConfig> {
    const raw = vscode.workspace.getConfiguration('tiermux').get<Record<string, unknown>>('mcpServers', {}) ?? {};
    const out: Record<string, McpServerConfig> = {};
    for (const [name, entry] of Object.entries(raw)) {
      const normalized = normalizeMcpServerConfig(entry);
      if (normalized) out[name] = normalized;
    }
    return out;
  }

  private async sendConfig(): Promise<void> {
    if (!this.view) return;
    const catalog = this.deps.catalog.all();
    const [snap, modelKeys] = await Promise.all([this.deps.secrets.snapshot(), this.deps.secrets.modelKeySnapshot(catalog)]);
    const endpoints = this.deps.settings.getEndpoints();
    const platforms: KeyStatusInfo[] = snap.map((s) => {
      const info = getPlatformInfo(s.platform);
      const hasModelKey = modelKeys.some((k) => k.startsWith(`${s.platform}::`));
      return {
        platform: s.platform,
        name: info?.name ?? s.platform,
        configured: s.configured || hasModelKey,
        keyless: s.keyless,
        keyOptional: s.keyOptional,
        status: s.status,
        keyUrl: info?.keyUrl,
        defaultBaseUrl: info?.defaultBaseUrl ?? '',
        endpoint: endpoints[s.platform],
        keyCount: s.keyCount,
        keyHints: s.keyHints,
        cloudflareAccountId: s.cloudflareAccountId,
      };
    });
    // MCP servers connect off this path (an `npx` server can take seconds to spawn); the
    // config is re-sent once they are up so the panel opens with the transcript, not a blank.
    if (this.deps.mcp.hasServers() && !this.mcpStartRequested) {
      this.mcpStartRequested = true;
      void this.deps.mcp.ensureStarted().catch(() => { /* MCP optional */ }).then(() => this.sendConfig());
    }
    const config: ConfigPayload = {
      catalog,
      fallback: this.deps.settings.getFallback(),
      platforms,
      mcp: this.deps.mcp.servers(),
      mcpServers: this.readMcpServersConfig(),
      mcpRegistry: await this.registry(),
      deprecated: this.deps.secrets.deprecatedKeys(),
      modelKeys,
      utilityModel: vscode.workspace.getConfiguration('tiermux').get<string>('utilityModel', 'auto'),
      completionsModel: vscode.workspace.getConfiguration('tiermux').get<string>('completions.model', 'auto'),
      settingsMeta: SETTINGS_META,
      settings: Object.fromEntries(
        SETTINGS_META.map((meta) => [meta.key, vscode.workspace.getConfiguration('tiermux').get(meta.key, defaultForSetting(meta))]),
      ),
      autoApprove: this.autoApprove,
      skills: Array.from(this.skills().values(), (sk) => ({
        name: sk.name, detail: sk.description,
        // Bundled skills live under the extension folder and cannot be uninstalled.
        removable: !!sk.removablePath,
      })),
      disabledProviders: this.deps.settings.getDisabledProviders(),
      remoteDisabledProviders: this.deps.catalog.getRemoteDisabledPlatforms(),
      customEndpoints: (await Promise.all(this.deps.settings.getCustomEndpoints().map(async (ep) => ({
        id: ep.id,
        name: ep.name,
        baseUrl: ep.baseUrl,
        keyless: false,
        configured: !!(await this.deps.secrets.getCustomKey(ep.id)),
        modelCount: ep.models.length,
        type: ep.type,
        models: ep.models,
      })))),
    };
    this.post({ type: 'config', config, usageTotals: this.currentUsageTotals(this.current()) });
  }

  /** Estimated current conversation size vs the active model's context window. */
  private computeContext(s: Session): { tokens: number; window: number } {
    const tokens = condensableTokens(s.history);
    let window = s.lastWindow;
    if (!window) {
      const top = this.deps.settings.enabledByPriority()[0];
      const m = top ? this.deps.catalog.find(top.platform, top.modelId) : undefined;
      window = m?.contextWindow ?? 32768;
    }
    return { tokens, window };
  }

  /** Session-scoped totals + persistent lifetime totals + context. Single source
   *  of truth for the footer's `usageTotals` post so the session and lifetime
   *  numbers can never drift between call sites. */
  private currentUsageTotals(s: Session) {
    const sessionTotals = this.deps.usage.get();
    const lifetime = this.deps.usageStore.getLifetime(this.deps.catalog);
    return {
      ...sessionTotals,
      context: this.computeContext(s),
      lifetime: {
        totalTokens: lifetime.totalTokens,
        totalRequests: lifetime.totalRequests,
        estimatedSavingsUsd: lifetime.estimatedSavingsUsd,
        firstRecordedAt: lifetime.firstRecordedAt,
        totalReasoningTokens: lifetime.totalReasoningTokens,
        byModel: lifetime.byModel.map((m) => ({
          model: `${displayNameForEntry({ platform: m.platform, modelId: m.modelId }, this.deps)}/${m.modelId}`,
          totalTokens: m.totalTokens,
          requests: m.requests,
          estimatedSavingsUsd: m.estimatedSavingsUsd,
        })),
      },
    };
  }

  private rememberWindow(s: Session, platform?: string, model?: string): void {
    if (!platform || !model) return;
    const w = this.deps.catalog.find(platform, model)?.contextWindow;
    if (w && w > 0) s.lastWindow = w;
  }

  /** Pick this session's title ONCE: `s.title` is written one time by {@link commitTitle}. Until
   *  then the UI shows the neutral UNTITLED_SESSION label, not a regex placeholder that the LLM
   *  title then visibly replaces. */
  private async maybeGenerateTitle(s: Session): Promise<void> {
    if (s.titleGenerated || s.userRenamedTitle) return;
    const users = s.transcript.filter((t) => t.role === 'user');
    if (!users.length) return;

    // Small talk alone earns no title — stay untitled (and titleGenerated stays false) so the
    // one-shot pick still happens when a real message finally arrives.
    const firstReal = users.find((u) => classifyTask(u.text ?? '') !== 'trivial');
    if (!firstReal) return;

    await this.generateTitleViaLlm(s, firstReal.text ?? '');
  }

  /** The ONLY writer of a generated `s.title`. Idempotent by construction: `titleGenerated` is
   *  already true when this runs, so nothing can call it twice for one session. */
  private commitTitle(s: Session, title: string): void {
    // A rename that landed while the title call was in flight WINS — `userRenamedTitle` is
    // documented as "user-chosen name sticks", but this write was unconditional (audit
    // 2026-12-22: rename in the header right after the first send, title call returns 1-5s
    // later on a free tier and silently replaces it).
    if (s.userRenamedTitle) return;
    s.title = title;
    this.persist(s.id);
    this.updateViewTitle();
    this.postSessionList();
  }

  /** Ask a free LLM for a short, meaningful title from the user's message and write it
   *  to the session (falling back to the derived placeholder on any failure). */
  private async generateTitleViaLlm(s: Session, messageText: string): Promise<void> {
    if (s.titleGenerated || s.userRenamedTitle) return;
    s.titleGenerated = true; // guard before the call to avoid duplicate runs

    const snippet = messageText.slice(0, 800);
    // ONE model (was three, 2026-09-06): routeOnce's `trivial` chain already fails over on
    // provider errors, so the loop only ever re-asked for a USELESS title — and on free tiers
    // those extra calls ran alongside the user's turn and competed with it for the same quota.
    // The derived placeholder is a fine title; two more slow calls to beat it are not.
    let title = '';
    const tried: string[] = [];
    for (let attempt = 0; attempt < 1 && !title; attempt++) {
      const r = await routeOnceOrUndefined(
        [
          { role: 'system', content: TITLE_SYSTEM },
          { role: 'user', content: `User's message: ${snippet}` },
        ],
        {
          taskKind: 'trivial', temperature: 0.3, maxTokens: 48, effort: 'off',
          ...(attempt === 0 ? { model: utilityModelPreference() } : {}),
          exclude: tried, label: 'sessionTitle',
        },
      );
      if (!r) break;
      tried.push(r.key);
      const cleaned = sanitizeTitle(r.text);
      if (cleaned && !/^(starting conversation|new chat|untitled|chat)$/i.test(cleaned)) title = cleaned;
    }

    // A failed pick leaves the session untitled for the next message to try; only the last
    // attempt commits the derived fallback. Either way the user sees exactly one title.
    s.titleAttempts = (s.titleAttempts ?? 0) + 1;
    const decision = titleDecision(title, s.titleAttempts, messageText);
    if (decision.retry) { s.titleGenerated = false; return; }
    this.commitTitle(s, decision.title ?? deriveTitleFrom(messageText));
  }

   private getHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    // Chromium's on-disk cache survives Extension Development Host restarts and can serve stale
    // bytes for an unchanged asWebviewUri() URL; the file's mtime as a query string busts it.
    const uri = (f: string) => {
      const fileUri = vscode.Uri.joinPath(this.extensionUri, 'media', f);
      let v = 0;
      try { v = Math.round(fs.statSync(fileUri.fsPath).mtimeMs); } catch { /* fall through with v=0 */ }
      return `${webview.asWebviewUri(fileUri).toString()}?v=${v}`;
    };
    const csp = [
      `default-src 'none'`,
      // No remote images: a model-written `![](https://x/?d=secret)` would fetch on render.
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource} 'nonce-${nonce}'`,
      // `${webview.cspSource}` is needed alongside the nonce for pdf.js: it is an ES module,
      // and a module's own `import` is matched against the source list, NOT the nonce (a nonce
      // only authorizes the <script> element itself). Without it the lazy pdf.js load is
      // blocked and scanned-PDF rendering silently never starts.
      `script-src ${webview.cspSource} 'nonce-${nonce}'`,
      // pdf.js runs its parser in a Web Worker loaded from our own vendor directory.
      `worker-src ${webview.cspSource} blob:`,
      // `data:` is needed for fonts.css's inlined IBM Plex @font-face rules (base64 woff2) —
      // there's no relative-path resolution risk that way, but font-src must explicitly admit it.
      `font-src ${webview.cspSource} data:`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${uri('vendor/highlight.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('vendor/diff2html.min.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/fonts.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/tokens.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/components/plan.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/components/tool-card.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/components/reasoning.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/components/approval-card.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/components/result-card.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/components/terminal.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('styles/components/composer.css')}" rel="stylesheet" nonce="${nonce}" />
  <link href="${uri('main.css')}" rel="stylesheet" nonce="${nonce}" />
  <title>${PRODUCT_NAME}</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}">window.__PRODUCT_NAME__ = ${JSON.stringify(PRODUCT_NAME)}; window.__LOGO_URI__ = ${JSON.stringify(uri('logo-mono.png').toString())};
  // Mermaid is ~3.5 MB, so it is not loaded up front like the vendors below. markdown.ts
  // injects it on demand the first time a mermaid fence renders, using __NONCE__ to
  // satisfy the script-src/style-src CSP (which is nonce-only, so no 'unsafe-inline').
  window.__NONCE__ = ${JSON.stringify(nonce)}; window.__MERMAID_URI__ = ${JSON.stringify(uri('vendor/mermaid.min.js').toString())};
  // pdf.js, lazy-injected by pdfPages.ts the first time a scanned PDF is attached — see the
  // vendor copy in esbuild.js for why this has to render here in the webview, not host-side.
  window.__PDFJS_URI__ = ${JSON.stringify(uri('vendor/pdf.min.mjs').toString())}; window.__PDFJS_WORKER_URI__ = ${JSON.stringify(uri('vendor/pdf.worker.min.mjs').toString())};</script>
  <script nonce="${nonce}" src="${uri('vendor/marked.min.js')}"></script>
  <script nonce="${nonce}" src="${uri('vendor/highlight.min.js')}"></script>
  <script nonce="${nonce}" src="${uri('vendor/diff2html.min.js')}"></script>
  <script nonce="${nonce}" src="${uri('main.js')}"></script>
</body>
</html>`;
  }
}
