// v3 subagent — isolated research and investigation agent.
// Spawns a bounded child agent loop with clean context and read-only research tools.
// Gathers facts from the codebase/web and returns a synthesized summary to the parent agent.
//
// Token savings: the sub-agent's full tool history is discarded — only the final synthesized
// answer (typically 200–400 tokens) is returned to the main agent's context.

import { streamText, stepCountIs, type ModelMessage, type StopCondition, type ToolSet } from 'ai';
import type { LanguageModelV4 } from '@ai-sdk/provider';
import { createRouterProvider } from './routerProvider';
import { createReadFileTool } from './tools/v3/readFile';
import { createListDirTool, createGlobTool, createGrepTool } from './tools/v3/search';
import { createGetDiagnosticsTool } from './tools/v3/getDiagnostics';
import { createWebSearchTool } from './tools/network/webSearch';
import { createFetchUrlTool } from './tools/network/fetchUrl';
import { createRunCommandTool } from './tools/v3/runCommand';
import { createOutlineTool, createFindSymbolTool, createReferencesTool, createDefinitionTool, createHoverTool } from './tools/v3/codeIntel';
import { dedupeReads } from './dedupeReads';
import { LoopMonitor } from './loopMonitor';
import { ageToolOutputs, compactIfNeeded } from './compact';
import { resolveExecutionProfile } from '../executionProfile';
import { findCatalogModel } from '../../router/picker';
import { diagLog } from '../../util/diag';
import { METHOD, composeSubagentContext } from '../../context/system';
import type { PromptContext } from '../../context/promptContext';
import { loadAgents, type AgentDef } from '../agents';
import { effectiveRootUri } from './tools/workspaceRoot';

/** Same wire-level repeat limit as engine.ts: 4th identical read-only call stops the spin. */
const FALLBACK_SUBAGENT_PROFILE = resolveExecutionProfile(undefined);
const AGING_BUDGET_FRACTION = 0.7;

export interface SubagentOpts {
  task: string;
  context?: string;
  sessionId?: string;
  requestId?: string;
  abortSignal?: AbortSignal;
  /** Registry name of the agent to run (see agents.ts); defaults to `explore`. */
  agent?: string;
  /** Max sub-agent steps — default 30, capped at 30. */
  maxSteps?: number;
  /** Test seam: inject a model directly instead of routing through the live picker. */
  model?: LanguageModelV4;
  /** Parent turn's already-gathered project rules + file/symbol map (promptContext). */
  projectContext?: PromptContext;
}

export interface SubagentResult {
  summary: string;
  stepsCount: number;
  /** Which registry agent ran — the caller labels its report with it. */
  agent: string;
}



/** Tool factories a sub-agent may be given, by name. Nothing that mutates: a sub-agent has no
 *  approval flow (AI SDK caveat), so every tool here must be safe to run unattended. */
function subagentTools(opts: SubagentOpts, names: string[] | undefined, monitor: LoopMonitor): ToolSet {
  const all: ToolSet = {
    readFile: createReadFileTool(),
    listDir: createListDirTool(),
    glob: createGlobTool(),
    grep: createGrepTool(opts.abortSignal),
    getDiagnostics: createGetDiagnosticsTool(),
    webSearch: createWebSearchTool(),
    fetchUrl: createFetchUrlTool(),
    runCommand: createRunCommandTool({ abortSignal: opts.abortSignal, sessionId: opts.sessionId, requestId: opts.requestId, readOnly: true }),
    // Same navigation as the main agent (with its bounded LS wait + ripgrep fallback): a delegated
    // investigation that can only grep+read pays several round-trips per question (2026-12-13).
    outline: createOutlineTool(),
    findSymbol: createFindSymbolTool(),
    references: createReferencesTool(),
    definition: createDefinitionTool(),
    hover: createHoverTool(),
  } as ToolSet;
  // Identical reads are served from cache — AND counted: previously the repeat callback was a
  // no-op (`() => {}`), so a sub-agent repeating one read burned all 30 steps (minutes of model
  // calls) and then reported its own narration back to the parent.
  const deduped = dedupeReads(all, monitor);
  if (!names?.length) return deduped;
  const picked: ToolSet = {};
  for (const n of names) if (deduped[n]) picked[n] = deduped[n];
  // An agent file naming only unknown tools would otherwise run blind.
  return Object.keys(picked).length ? picked : deduped;
}

/** Test seam: the model every sub-agent run uses when the caller supplies none — lets an e2e
 *  exercise a HOST-invoked sub-agent (the todo audit) without a provider. Production never sets it. */
let subagentModelOverride: LanguageModelV4 | undefined;
export function __setSubagentModelForTests(m: LanguageModelV4 | undefined): void {
  subagentModelOverride = m;
}

/** The agent definition to run: the named one, else `explore`, else the first built-in. */
export function resolveAgent(name?: string): AgentDef {
  let root: string | undefined;
  try { root = effectiveRootUri().fsPath; } catch { /* headless */ }
  const agents = loadAgents(root);
  return agents.get((name ?? 'explore').toLowerCase()) ?? agents.get('explore') ?? [...agents.values()][0];
}

export async function runSubagent(opts: SubagentOpts): Promise<SubagentResult> {
  const def = resolveAgent(opts.agent);
  // Default and hard cap 30: the cap was raised from 15 on 2026-11-11, but explore/review never
  // set maxSteps, so the runner's fallback still gave them 8 — seven working steps before the
  // tool-less final report. The owner asked for the room other coding agents have (2026-12-21).
  // What the parent pays for is the subagent's isolated context, not its step count.
  const maxSteps = Math.min(Math.max(1, opts.maxSteps ?? def.maxSteps ?? 30), 30);
  diagLog('subagent.start', `agent=${def.name} task="${opts.task.slice(0, 80)}" maxSteps=${maxSteps}`);

  const loopMonitor = new LoopMonitor();
  const tools = subagentTools(opts, def.tools, loopMonitor);

  const served: { platform?: string; model?: string } = {};
  const model = opts.model ?? subagentModelOverride ?? createRouterProvider({
    taskKind: def.taskKind ?? 'debug',
    pinnedModel: def.model,
    sessionId: opts.sessionId,
    requireTools: true,
    onModelSelected: (p, m) => { served.platform = p; served.model = m; },
  });
  const currentProfile = () => {
    const meta = served.platform && served.model ? findCatalogModel(served.platform, served.model) : undefined;
    return meta ? resolveExecutionProfile(meta) : FALLBACK_SUBAGENT_PROFILE;
  };
  // Same per-step output aging + compaction as engine.ts: up to 30 un-aged 30KB reads used to
  // overflow 32k–128k free models mid-investigation (context-overflow failovers, lost evidence,
  // hallucinated findings) and made every later step re-prefill a massive prompt.
  const tidyMessages = (messages: ModelMessage[]): ModelMessage[] => {
    const profile = currentProfile();
    const aging = ageToolOutputs(messages, 2_000, 8, Math.floor(profile.pruneTarget * AGING_BUDGET_FRACTION));
    const base = aging.messages ?? messages;
    return compactIfNeeded(base, profile.pruneTarget).messages ?? base;
  };

  const subContext = composeSubagentContext(opts.projectContext);
  const instructions = `${def.prompt}\n\n${METHOD}${subContext ? `\n\n${subContext}` : ''}`;
  const promptContent = opts.context
    ? `Task: ${opts.task}\n\nAdditional Context / Focus:\n${opts.context}`
    : `Task: ${opts.task}`;

  // Last completed step's text kept outside `result.steps` so a mid-stream error (where
  // `result.steps` rejects) still salvages what finished instead of reporting steps=0.
  let completedSteps = 0;
  let lastSynthesis = '';
  let lastAnyText = '';
  let stuckLogged = false;
  const subagentStuck: StopCondition<ToolSet> = () => loopMonitor.stopped;
  try {
    const result = streamText({
      model,
      instructions,
      messages: [{ role: 'user', content: promptContent }],
      tools,
      temperature: 0.2,
      stopWhen: [stepCountIs(maxSteps), subagentStuck],
      // The LAST step is the only one whose text reaches the parent. A step budget spent entirely
      // on tool calls left it empty and the parent got narration or a generic line — so the final
      // step is tool-less and told to write the report.
      prepareStep: ({ stepNumber, messages }) => {
        const tidied = tidyMessages(messages);
        const agedChanged = tidied !== messages;
        if (maxSteps > 1 && stepNumber === maxSteps - 1) {
          return {
            toolChoice: 'none' as const,
            messages: [...tidied, { role: 'user' as const, content: 'Step budget used up. Write your final report now from what you found — no more tool calls.' }],
          };
        }
        return agedChanged ? { messages: tidied } : {};
      },
      abortSignal: opts.abortSignal,
      maxRetries: 1,
      onStepEnd: (step) => {
        completedSteps++;
        // Tool execution THROWS surface as 'tool-error' parts in step.content, not as toolResults
        // (same as engine.ts). Without reading them the sub-agent's failure streak missed thrown
        // errors entirely and a model re-throwing the same call kept going until maxSteps.
        const errorIds = new Set((step.content as Array<{ type?: string; toolCallId?: string }>)
          .filter((p) => p.type === 'tool-error' && p.toolCallId)
          .map((p) => p.toolCallId as string));
        loopMonitor.noteStep((step.toolResults ?? []).map((tr) => ({
          toolName: tr.toolName,
          input: tr.input,
          output: tr.output,
          sdkError: errorIds.has(tr.toolCallId),
        })));
        if (loopMonitor.stopped && !stuckLogged) {
          stuckLogged = true;
          diagLog('subagent.stuck', `${(loopMonitor.reason ?? 'stuck').slice(0, 120)} — stopping the repeat loop`);
        }
        if (step.text?.trim()) {
          lastAnyText = step.text.trim();
          if ((step.toolCalls?.length ?? 0) === 0) lastSynthesis = step.text.trim();
        }
      },
    });

    const steps = await result.steps;
    const stepsCount = steps.length;
    // Only a tool-less step's text is a synthesis; intermediate-step narration ("Let me grep…")
    // is never the report. Concatenating every step's narration (the old textAccumulator fallback)
    // shipped planning monologue to the parent as if it were verified findings.
    const synthesisSteps = steps.filter((s) => (s.toolCalls?.length ?? 0) === 0 && s.text?.trim());
    let finalAnswer = (synthesisSteps.at(-1)?.text ?? '').trim();

    // Repeat-loop guard cut the pass mid-investigation: ONE tool-less wrap-up (no tools offered
    // at all, so it cannot spin another call) asking for findings from what was already read.
    if (loopMonitor.stopped && !finalAnswer && !opts.abortSignal?.aborted) {
      try {
        const wrap = streamText({
          model,
          instructions,
          messages: [
            ...tidyMessages(steps.flatMap((s) => s.response.messages) as ModelMessage[]),
            { role: 'user', content: 'You repeated the same tool calls without finding anything new. Write your final report NOW from what you already found — cite path:line and say plainly what you could not confirm. No more tool calls.' },
          ],
          // No `tools` offered at all: nothing can execute, and a model that still emits a
          // tool-call token in text cannot trip ToolChoiceViolationError (which happens with
          // toolChoice:'none' even when no tools are registered).
          temperature: 0.2,
          abortSignal: opts.abortSignal,
          maxRetries: 1,
        });
        finalAnswer = (await wrap.text).trim();
      } catch { /* keep honest fallback below */ }
    }

    diagLog('subagent.finish', `steps=${stepsCount} summaryLen=${finalAnswer.length} stuck=${loopMonitor.stopped}`);
    return {
      // An empty answer is NOT a completed investigation. The old wording asserted success and the
      // parent acted on it as if the work had been done (audit 2026-12-22).
      summary: finalAnswer || 'The sub-agent returned no findings — treat its work as unverified and check the result yourself before relying on it.',
      stepsCount,
      agent: def.name,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    diagLog('subagent.error', `error=${msg}`);
    const partial = lastSynthesis || lastAnyText;
    return {
      summary: partial
        ? `Sub-agent stopped early (${msg}). Partial findings below — treat them as unverified and check before relying on them:\n\n${partial}`
        : `Sub-agent investigation stopped early: ${msg}`,
      stepsCount: completedSteps,
      agent: def.name,
    };
  }
}
