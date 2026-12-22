/* Host-side state that used to outlive the turn it belonged to (audit 2026-12-22): per-turn token
 * usage that was read as a diff of the SHARED tracker (two chats charged each other), a rename on
 * an empty chat that never reached disk, "Revert to here" leaving lastTodos/resumeMode/planRun
 * behind, and the background-approval notification keys that were never pruned.
 * Probes the real methods on ChatViewProvider.prototype with just the host surface stubbed —
 * the same pattern as planResume.e2e.ts. Run: npm run test:e2e:host-state */
import * as vscode from 'vscode';
import { ChatViewProvider } from '../src/chatViewProvider';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Session = Record<string, any>;
interface Probe {
  takeTurnUsage(s: Session, requestId: string): { promptTokens: number; completionTokens: number; reasoningTokens: number; totalTokens: number };
  persist(sessionId: string): void;
  handleRevertTo(s: Session, requestId: string): Promise<void>;
  settlePendingApprovals(s: Session, approved: boolean): void;
  runExplore(m: { requestId: string; text: string }, rest: string, target?: Session): Promise<void>;
}

/** A probe with only the host surface these methods touch. */
function probe(over: Record<string, unknown> = {}) {
  const posted: Array<Record<string, unknown>> = [];
  const saved: Array<Record<string, unknown>> = [];
  const p = Object.create(ChatViewProvider.prototype) as Probe & Record<string, any>;
  p.post = (m: Record<string, unknown>) => { posted.push(m); };
  p.removeCards = () => undefined;
  p.setStatus = () => undefined;
  p.updateViewTitle = () => undefined;
  p.postSessionList = () => undefined;
  p.current = () => undefined;
  p.viewedId = () => 's1';
  p.sessions = new Map();
  p.approvalNotified = new Set<string>();
  p.deps = { store: { save: (row: Record<string, unknown>) => { saved.push(row); } }, workspaceState: { update: async () => undefined } };
  p.store = p.deps.store;
  Object.assign(p, over);
  return { p, posted, saved };
}

const sess = (over: Session = {}): Session => ({
  id: 's1', title: 'T', transcript: [], history: [], cards: [], alwaysAllowTools: new Set<string>(),
  checkpoints: {
    idForRequest: () => undefined, changedFiles: async () => [], restore: async () => 0, dropByRequestIds: () => undefined,
    toJSON: () => [], idForTurn: () => 'cp', changedFilesWithStats: async () => [], list: () => [],
  }, ...over,
});

console.log('— per-turn usage belongs to ITS turn (B7) —');
{
  const { p } = probe();
  // Two turns in the same session, and a second session in flight: the old code read a diff of
  // the SHARED UsageTracker, so whichever turn finished while the other was running was charged
  // both turns' tokens — and that number was persisted onto the transcript entry.
  const s = sess({ turnUsage: new Map<string, Usage>([['r1', { promptTokens: 100, completionTokens: 40, totalTokens: 140 }], ['r2', { promptTokens: 7, completionTokens: 3, totalTokens: 10 }]]) });
  const u1 = p.takeTurnUsage(s, 'r1');
  ok('a turn reports only its own tokens', u1.promptTokens === 100 && u1.completionTokens === 40 && u1.totalTokens === 140, JSON.stringify(u1));
  ok('the other in-flight turn keeps its own accumulator', s.turnUsage.get('r2')?.totalTokens === 10);
  ok('the entry is drained once read (no leak, no double count)', !s.turnUsage.has('r1'));
  const again = p.takeTurnUsage(s, 'r1');
  ok('a second read of the same turn yields zeros, not stale numbers', again.totalTokens === 0 && again.promptTokens === 0);
}

console.log('\n— a renamed EMPTY chat still reaches disk (B9) —');
{
  const { p, saved } = probe();
  const s = sess({ userRenamedTitle: true, title: 'Deploy checklist' });
  p.sessions.set('s1', s);
  p.persist('s1');
  ok('the rename is saved before the first message', saved.length === 1 && saved[0].title === 'Deploy checklist' && saved[0].userRenamedTitle === true, JSON.stringify(saved[0]?.title));
  const { p: p2, saved: saved2 } = probe();
  p2.sessions.set('s1', sess());
  p2.persist('s1');
  ok('an untouched empty chat is still not saved (no phantom history rows)', saved2.length === 0);
}

console.log('\n— "Revert to here" leaves no per-turn state behind (B6) —');
{
  (vscode.window as unknown as { showWarningMessage: () => Promise<string> }).showWarningMessage = async () => 'Revert';
  const { p } = probe({ stopRun: () => undefined, postCheckpoints: async () => undefined, persist: () => undefined });
  const s = sess({
    lastTodos: [{ content: 'step 2 of a deleted plan', status: 'pending' }, { content: 'step 3', status: 'pending' }],
    resumeMode: 'agent',
    planRun: { steps: [{ text: 'x', status: 'done' }] },
    executingPlan: true,
    lastMode: 'agent',
    // The PAUSED turn is the one that is LEFT — reverting drops the later question and its answer.
    transcript: [
      { role: 'user', text: 'first', requestId: 'r0', historyLen: 0 },
      { role: 'assistant', text: 'paused', requestId: 'r0', paused: true },
      { role: 'user', text: 'second', requestId: 'r2', historyLen: 1 },
      { role: 'assistant', text: 'answer about second', requestId: 'r2' },
    ],
    history: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'paused' }, { role: 'user', content: 'second' }, { role: 'assistant', content: 'answer about second' }],
  });
  p.sessions.set('s1', s);
  void p.handleRevertTo(s, 'r2').then(() => {
    ok('the truncated turn\'s todo list is dropped', s.lastTodos === undefined);
    ok('its plan run is dropped', s.planRun === undefined && s.executingPlan === false);
    ok('the remaining PAUSED turn keeps its Continue affordance', s.resumeMode === 'agent', String(s.resumeMode));

    const s2 = sess({
      lastTodos: [{ content: 'x', status: 'pending' }], resumeMode: 'plan', lastMode: 'plan',
      transcript: [
        { role: 'user', text: 'first', requestId: 'r1', historyLen: 0 },
        { role: 'assistant', text: 'done', requestId: 'r1' },
        { role: 'user', text: 'second', requestId: 'r2' },
      ],
      history: [{ role: 'user', content: 'first' }, { role: 'assistant', content: 'done' }, { role: 'user', content: 'second' }],
    });
    p.sessions.set('s1', s2);
    void p.handleRevertTo(s2, 'r2').then(() => {
      ok('a resume mode nothing in the transcript justifies is cleared', s2.resumeMode === undefined, String(s2.resumeMode));
      ok('and its todo list goes with it', s2.lastTodos === undefined);

      // Compaction REPLACES history, so every stored historyLen points at an unrelated message.
      // Left behind, "Revert to here" sliced at a stale index and removed the wrong turns
      // (audit 2026-12-22).
      const s3 = sess({
        transcript: [
          { role: 'user', text: 'first', requestId: 'r0', historyLen: 0 },
          { role: 'assistant', text: 'done', requestId: 'r0' },
          { role: 'user', text: 'second', requestId: 'r2', historyLen: 2 },
        ],
        // Post-condense shape: a summary + one real message. `2` is now meaningless.
        history: [{ role: 'user', content: 'SUMMARY of earlier turns' }, { role: 'user', content: 'second' }],
      });
      p.sessions.set('s1', s3);
      p.invalidateHistoryIndex(s3);
      ok('compaction clears every stored history index', s3.transcript.every((t) => t.historyLen === undefined),
        JSON.stringify(s3.transcript.map((t) => t.historyLen)));
      void p.handleRevertTo(s3, 'r2').then(() => {
        ok('a revert after compaction keeps the real turns, not the summary slice',
          s3.history.some((m) => String(m.content).includes('first')) && !s3.history.some((m) => String(m.content).includes('SUMMARY')),
          JSON.stringify(s3.history));
        explore(); // its own assertions chain into approvals()
      });
    });
  });
}

function explore() {
  console.log('\n— Stop reaches a QUEUED /explore batch (B2) —');
  // stopRun RESOLVES a queued entry instead of rejecting it, so acquireRunSlot returns normally.
  // /explore was the only runner without the supersession re-check, so the whole batch ran to
  // completion and appended its report after the user pressed Stop.
  const { p, posted } = probe();
  const s = sess({ activeRequestId: 'r-old' });
  p.sessions.set('s1', s);
  const statuses: Array<[string, string]> = [];
  p.setStatus = (id: string, st: string) => { statuses.push([id, st]); };
  let released = 0;
  p.acquireRunSlot = async () => {
    s.activeRequestId = undefined; // exactly what stopRun() does while the batch waits in the queue
    return () => { released++; };
  };
  void p.runExplore({ requestId: 'r-old', text: '/explore Q1?\nQ2?' }, 'Q1?\nQ2?', s).then(() => {
    ok('the freed slot is released exactly once', released === 1, String(released));
    ok('the stopped batch never starts (no busy, no report)', !posted.some((m) => m.type === 'busy') && !posted.some((m) => m.type === 'assistantMessage'), JSON.stringify(posted.map((m) => m.type)));
    ok('the session is left idle', statuses.some(([id, st]) => id === 's1' && st === 'idle'), JSON.stringify(statuses));
    approvals();
  });
}

function approvals() {
  console.log('\n— approval notification keys do not outlive the run (B10) —');
  const { p } = probe({ settlePendingAskUser: () => undefined });
  const s = sess({ activeRequestId: undefined });
  let resolved = 0;
  s.pendingApprovals = new Map([['a1', () => { resolved++; }]]);
  s.pendingPermissions = new Map([['p1', () => { resolved++; }]]);
  p.approvalNotified = new Set(['s1:r-old', 's1:r-new', 's2:r-other']);
  p.settlePendingApprovals(s, false);
  ok('every outstanding card is settled', resolved === 2);
  ok('this session\'s notification keys are pruned', !p.approvalNotified.has('s1:r-old') && !p.approvalNotified.has('s1:r-new'), JSON.stringify([...p.approvalNotified]));
  ok('another session\'s keys are untouched', p.approvalNotified.has('s2:r-other'));

  console.log(bad === 0 ? '\nHOST STATE HOLDS' : `\n${bad} FAILED`);
  process.exit(bad === 0 ? 0 : 1);
}
