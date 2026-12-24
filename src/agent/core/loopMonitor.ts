// Single source of truth for "the agent loop is not making progress".
// Shared by the main turn (engine.ts) and sub-agents (subagent.ts): both feed the same monitor
// from their tool wrapper and onStepEnd, and both read `stopped` from their StopCondition.
// Pure wire-level facts only — canonical call bytes, error/outcome counts, identical result bytes.
// Never an LLM judgment about answer quality (CLAUDE.md / SIMPLE_CORE_RESET invariant).

import { READ_ONLY_TOOLS } from './tools/v3';

/** Identical read-only call this many times in a turn (between mutations) ⇒ loop. */
export const REPEAT_CALL_LIMIT = 4;
/** Identical failing tool call this many times IN A ROW ⇒ loop. One legitimate retry after a
 *  re-read is still a decision; a third identical failure is not. */
export const REPEAT_FAILURE_LIMIT = 3;
/** Consecutive steps returning byte-identical `runCommand` output with no file edit in between. */
export const SAME_OUTPUT_STEP_LIMIT = 4;

/** True when a tool RESULT is a failure — the SDK's tool-error state, the v3 contract's
 *  `{ error }` return (which the SDK reports as an ordinary json result), or an approval-policy
 *  denial (`execution-denied`). A denial is the strongest possible "this call will not run":
 *  without counting it a model that re-issues a denied call spun until the step cap (QA 2026-12-24:
 *  5 denials → 6 model calls, 5 approval prompts, no stop). */
export function isToolFailureOutput(output: unknown): boolean {
  if (typeof output !== 'object' || output === null) return false;
  const o = output as { type?: unknown; value?: unknown };
  if (o.type === 'error-text' || o.type === 'error-json' || o.type === 'execution-denied') return true;
  const v = o.type === 'json' || o.type === 'text' ? o.value : output;
  return typeof v === 'object' && v !== null && 'error' in (v as Record<string, unknown>);
}

/** Fingerprint of a step's non-trivial, non-error `runCommand` outputs (sorted multiset), or
 *  undefined when the step produced none. Scoped to runCommand on purpose: N different grep
 *  patterns all returning the same "no matches" string is ordinary exploration (pinned by readLoop
 *  tests 3), whereas re-running different shell queries that print the SAME data table over and
 *  over is a loop. Pure byte comparison — no judgment of content. */
export function commandOutputFingerprint(results: Array<{ toolName?: string; output?: unknown }>): string | undefined {
  const parts: string[] = [];
  for (const r of results ?? []) {
    if (r?.toolName !== 'runCommand') continue;
    const raw = r?.output;
    if (raw && typeof raw === 'object') {
      const o = raw as { type?: unknown };
      if (o.type === 'error-text' || o.type === 'error-json') continue;
    }
    if (isToolFailureOutput(raw)) continue;
    const text = typeof raw === 'string'
      ? raw
      : raw && typeof raw === 'object' && typeof (raw as { value?: unknown }).value === 'string'
        ? (raw as { value: string }).value
        : raw === undefined ? '' : JSON.stringify(raw);
    if (text.trim().length >= 40) parts.push(text);
  }
  // JSON.stringify (not join(' ')) so distinct output multisets can never collide on a separator.
  return parts.length ? JSON.stringify(parts.sort()) : undefined;
}

export interface LoopStepToolResult {
  toolName: string;
  input?: unknown;
  output: unknown;
  /** True when the SDK itself reported a tool-error part for this call. */
  sdkError?: boolean;
}

export class LoopMonitor {
  private stoppedFlag = false;
  private reasonText: string | undefined;

  /** Canonical call signature → calls since last cache-busting mutation. */
  private readonly callCounts = new Map<string, number>();
  /** `toolName + raw input` → consecutive failures; ANY success clears the whole table (27b). */
  private readonly failureCounts = new Map<string, number>();
  /** `toolName + raw input` → consecutive approval-policy denials. Kept apart from
   *  `failureCounts` so a step that both succeeds and gets denied clears the failure streak (27b
   *  semantics: progress happened) without resetting the denial streak — the denial loop is its
   *  own wire-level fact. */
  private readonly deniedCounts = new Map<string, number>();
  /** Consecutive identical non-read-only `runCommand` input (results never cached, but 4 identical
   *  executions in a row are still a loop). Reset by any intervening non-runCommand tool call. */
  private lastUncachedCmdSig: string | undefined;
  private lastUncachedCmdCount = 0;
  private lastOutputFp: string | undefined;
  private sameOutputSteps = 0;

  get stopped(): boolean { return this.stoppedFlag; }
  get reason(): string | undefined { return this.reasonText; }

  private markStop(reason: string): void {
    if (this.stoppedFlag) return;
    this.stoppedFlag = true;
    this.reasonText = reason;
  }

  /** Every read-only tool call or confidently read-only `runCommand` call (cache hit OR miss).
   *  Returns the cumulative count for this canonical signature so the cache can label its note. */
  noteReadCall(sig: string): number {
    this.lastUncachedCmdSig = undefined;
    this.lastUncachedCmdCount = 0;
    const n = (this.callCounts.get(sig) ?? 0) + 1;
    this.callCounts.set(sig, n);
    if (n >= REPEAT_CALL_LIMIT) this.markStop(`${sig} repeated ${n}× (repeat-read guard)`);
    return n;
  }

  /** A `runCommand` that is not provably read-only and therefore executes fresh (never cached).
   *  Call `noteCacheCleared()` after it runs so pre-command read counts still reset. */
  noteUncachedCommand(sig: string): number {
    this.lastUncachedCmdCount = sig === this.lastUncachedCmdSig ? this.lastUncachedCmdCount + 1 : 1;
    this.lastUncachedCmdSig = sig;
    if (this.lastUncachedCmdCount >= REPEAT_CALL_LIMIT) {
      this.markStop(`${sig} executed ${this.lastUncachedCmdCount}× in a row (repeat-command guard)`);
    }
    return this.lastUncachedCmdCount;
  }

  /** A non-runCommand non-read-only tool call ran (edit/write/other mutating tool). */
  noteNonCommandTool(): void {
    this.lastUncachedCmdSig = undefined;
    this.lastUncachedCmdCount = 0;
    this.callCounts.clear();
  }

  /** Cache-busting command ran: earlier read counts no longer prove the file state. */
  noteCacheCleared(): void {
    this.callCounts.clear();
  }

  /** An approval-policy DENIED call. Denied calls are `tool-approval-response` parts with
   *  `approved: false` — never `toolResults` — so `noteStep` cannot see them; the engine reports
   *  them here instead. Same limit as a failing call: three identical denials in a row is a loop
   *  (the model is asking for the same forbidden thing over and over, burning approval prompts). */
  noteDenied(toolName: string, input: unknown): number {
    const sig = `${toolName}:${JSON.stringify(input ?? null)}`;
    const n = (this.deniedCounts.get(sig) ?? 0) + 1;
    this.deniedCounts.set(sig, n);
    if (n >= REPEAT_FAILURE_LIMIT) {
      this.markStop(`${toolName} denied ${n}× with identical input (approval loop)`);
    }
    return n;
  }

  /** End-of-step bookkeeping: consecutive identical failures and consecutive identical outputs. */
  noteStep(results: LoopStepToolResult[]): void {
    for (const r of results) {
      const failed = r.sdkError === true || isToolFailureOutput(r.output);
      if (!failed) {
        this.failureCounts.clear();
        continue;
      }
      const sig = `${r.toolName}:${JSON.stringify(r.input ?? null)}`;
      const n = (this.failureCounts.get(sig) ?? 0) + 1;
      this.failureCounts.set(sig, n);
      if (n >= REPEAT_FAILURE_LIMIT) this.markStop(`${r.toolName} failed ${n}× with identical input`);
    }

    const mutatedFile = results.some((r) => !READ_ONLY_TOOLS.has(r.toolName) && r.toolName !== 'runCommand');
    const fp = commandOutputFingerprint(results);
    if (mutatedFile) {
      this.lastOutputFp = undefined;
      this.sameOutputSteps = 0;
    } else {
      this.sameOutputSteps = fp && fp === this.lastOutputFp ? this.sameOutputSteps + 1 : (fp ? 1 : 0);
      this.lastOutputFp = fp;
      if (this.sameOutputSteps >= SAME_OUTPUT_STEP_LIMIT) {
        this.markStop(`identical command output ${this.sameOutputSteps} steps in a row`);
      }
    }
  }
}
