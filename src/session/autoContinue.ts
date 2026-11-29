// Whether the host presses Continue itself after a turn — unlimited by default since 2026-12-08
// (owner request: "a turn should keep working; the Continue button after a couple of rounds is
// the complaint"), but still progress-gated, because an unguarded auto-resume (2026-09-04 → 05)
// tripled free-tier spend and double-wrote history. Two mechanical bounds remain, both about the
// WORK and never about how the answer reads: a round that changed nothing ends the chain (the
// gate below), and so do MAX_STALLED_ROUNDS rounds in a row that added no NEW file and no NEW
// todo — the "it is going in circles" case, which belongs to the user.

/** `tiermux.agent.autoContinueRounds` value meaning "keep going while each round does new work". */
export const AUTO_CONTINUE_UNLIMITED = -1;
export const DEFAULT_AUTO_CONTINUE_ROUNDS = AUTO_CONTINUE_UNLIMITED;

/** Consecutive rounds that added no new file and completed no new todo before the host hands the
 *  turn back to the user. Two, not one: a fix round that re-touches a file already in the ledger
 *  (edit → verify fails → edit again) is normal work, and one round is not a loop. */
export const MAX_STALLED_ROUNDS = 2;

/** What a Continue tells an agent turn. One text, so the button and the bench send the same thing. */
export function continuePrompt(open: string[]): string {
  return 'Continue from where you left off. Keep going with the remaining steps using the work already done above — do not restart or repeat completed steps.'
    + (open.length ? `\n\nStill open:\n${open.map((t) => `- ${t}`).join('\n')}` : '');
}

export interface AutoContinueInput {
  mode: string;
  resumable: boolean;
  cancelled: boolean;
  stopReason?: string;
  changedFiles: number;
  completedBefore: number;
  completedAfter: number;
  used: number;
  /** Round budget: a negative value (`AUTO_CONTINUE_UNLIMITED`) means no budget; 0 means never. */
  max: number;
  /** Consecutive rounds up to and including this one that added no new file and no new todo. */
  stalledRounds?: number;
}

export function shouldAutoContinue(i: AutoContinueInput): boolean {
  if (!i.resumable || i.cancelled || i.mode !== 'agent' || i.stopReason === 'stuck') return false;
  if (i.max >= 0 && i.used >= i.max) return false;
  if ((i.stalledRounds ?? 0) >= MAX_STALLED_ROUNDS) return false;
  return i.changedFiles > 0 || i.completedAfter > i.completedBefore;
}

/** What this message has already moved, across auto-Continue rounds. Plain arrays: a session is
 *  persisted as JSON, and a Set would not survive the round trip. */
export interface ProgressLedger {
  paths: string[];
  todos: string[];
  /** Rounds in a row (ending with the most recent one) that added nothing new. */
  stalled: number;
}

export function emptyLedger(): ProgressLedger {
  return { paths: [], todos: [], stalled: 0 };
}

/** Records one round's work and returns the stalled count INCLUDING it — which is the value
 *  `shouldAutoContinue` wants as `stalledRounds`. "New" is a path or a completed todo this
 *  message has not moved before; re-touching known work is not progress. */
export function recordRound(ledger: ProgressLedger, paths: string[], completedTodos: string[]): number {
  let fresh = 0;
  for (const p of paths) if (!ledger.paths.includes(p)) { ledger.paths.push(p); fresh++; }
  for (const t of completedTodos) if (!ledger.todos.includes(t)) { ledger.todos.push(t); fresh++; }
  ledger.stalled = fresh > 0 ? 0 : ledger.stalled + 1;
  return ledger.stalled;
}
