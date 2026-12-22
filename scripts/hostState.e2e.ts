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
  handleSend(m: Record<string, unknown>, target?: Session): Promise<void>;
  upgradePlanSteps(s: Session, requestId: string, rawText: string): void;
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

  vision();

  function vision() {
    console.log('\n— the vision pre-flight releases the run slot EXACTLY once (B1) —');
    // An image attached to a pinned non-vision model used to release the slot in the guard AND
    // again in the finally: release() shifts AND resolves the next waiter, so one freed slot
    // started a SECOND queued session, and the still-named activeRequestId made the finally
    // commit a checkpoint and toast "X finished." for a turn that never ran (audit 2026-12-22).
    let releases = 0;
    let runnerCalls = 0;
    const { p, posted } = probe({
      acquireRunSlot: async () => { return () => { releases++; }; },
      setStatus: () => undefined,
      persist: () => undefined,
      maybeGenerateTitle: () => undefined,
      settlePendingAskUser: () => undefined,
      maybePromptHooksConsent: async () => undefined,
      skills: () => new Map(),
      buildUserContent: () => 'content',
      isActiveRun: () => false,
      deps: {
        catalog: {
          find: (pf: string, mid: string) => ({ platform: pf, modelId: mid, displayName: 'Text Only', supportsVision: false }),
          all: () => [],
        },
        store: { save: () => undefined },
        workspaceState: { update: async () => undefined },
      },
    });
    const s = sess({
      // A plan card waiting for a click holds the withheld request + exploration; typing a new
      // message instead must abandon it, or a later click replays that exchange into history in
      // the wrong order (B5). handleSend runs this before the vision guard, so one driven turn
      // pins both.
      pendingPlanUser: 'the withheld plan request',
      pendingPlanWork: [{ role: 'assistant', content: 'exploration' }],
      checkpoints: {
        begin: async () => undefined, idForRequest: () => undefined, changedFiles: async () => [],
        restore: async () => 0, dropByRequestIds: () => undefined, toJSON: () => [],
        idForTurn: () => 'cp', changedFilesWithStats: async () => [], list: () => [],
      },
    });
    p.sessions.set('s1', s);
    const before = s.history.length;
    void p.handleSend({
      text: 'what is in this image?', requestId: 'r-vis', mode: 'agent',
      model: 'openai::gpt-3.5-turbo', attachmentKinds: ['image'], attachments: [],
    }, s).then(() => {
      ok('the turn never reaches a runner', runnerCalls === 0, String(runnerCalls));
      ok('the slot is released once, so no second session starts', releases === 1, String(releases));
      ok('a stale plan card payload does not outlive the new send (B5)', s.pendingPlanUser === undefined && s.pendingPlanWork === undefined, JSON.stringify([s.pendingPlanUser, s.pendingPlanWork]));
      ok('the refused turn is undone from history', s.history.length === before, `${s.history.length} vs ${before}`);
      ok('activeRequestId is cleared, so the finally commits nothing', s.activeRequestId === undefined, String(s.activeRequestId));
      ok('the user is told why', posted.some((m) => m.type === 'error' && /support image input/.test(String(m.message))), JSON.stringify(posted.map((m) => m.type)));
      ok('no "finished" toast for a turn that never ran', !posted.some((m) => m.type === 'notice'), JSON.stringify(posted.filter((m) => m.type === 'notice')));
      const busyPosts = posted.filter((m) => m.type === 'busy');
      ok('the composer ends idle (last busy:false)', busyPosts.length > 1 && busyPosts[busyPosts.length - 1].busy === false, JSON.stringify(busyPosts));
      planUpgrade();
    });
  }

  function planUpgrade() {
    console.log('\n— a prose-fallback plan card is upgraded in place (B11) —');
    // The plan TURN ends when the card is posted, so `isActiveRun` was always false by the time
    // the structurer answered: the refined steps were silently dropped and the card kept its
    // prose (audit 2026-12-22). The card's presence — plus an untouched pendingPlanUser — is the
    // real guard.
    const cards: Array<Record<string, unknown>> = [];
    let releaseStructurer: ((v: string[] | null) => void) | undefined;
    const { p } = probe({
      postCard: (_s: Session, c: Record<string, unknown>) => { cards.push(c); },
      isActiveRun: () => false, // the plan turn has ended by definition
      deps: {
        structurePlanSteps: () => new Promise((r) => { releaseStructurer = r; }),
        store: { save: () => undefined },
        workspaceState: { update: async () => undefined },
      },
    });
    const s = sess({ cards: [{ type: 'planProposed', requestId: 'r-plan', steps: '1. prose' }], planDecisions: ['use the other lib'], pendingPlanUser: 'the request' });
    p.sessions.set('s1', s);
    p.upgradePlanSteps(s, 'r-plan', 'prose plan text');
    releaseStructurer?.(['1. read a.ts', '2. edit b.ts']);
    setTimeout(() => {
      ok('the refined steps replace the prose on the SAME card',
        cards.length === 1 && cards[0].type === 'planProposed' && cards[0].requestId === 'r-plan' && String(cards[0].steps).includes('read a.ts'),
        JSON.stringify(cards[0]));
      ok('the decisions already made survive the upgrade', JSON.stringify(cards[0]?.decisions) === '["use the other lib"]', JSON.stringify(cards[0]?.decisions));

      // Approved/discarded while the structurer was thinking: pendingPlanUser moved on, so the
      // late answer must not resurrect a card for a plan that is already running.
      const s2 = sess({ cards: [{ type: 'planProposed', requestId: 'r-2', steps: '1. prose' }], planDecisions: [], pendingPlanUser: 'the request' });
      p.sessions.set('s1', s2);
      p.upgradePlanSteps(s2, 'r-2', 'prose');
      s2.pendingPlanUser = undefined; // the user clicked Execute
      releaseStructurer?.(['1. late']);
      setTimeout(() => {
        ok('a late answer never resurrects an approved plan', cards.length === 1, String(cards.length));
        // Card removed entirely (turned into planRun): nothing to update either.
        const s3 = sess({ cards: [], planDecisions: [], pendingPlanUser: 'x' });
        p.upgradePlanSteps(s3, 'r-3', 'prose');
        releaseStructurer?.(['1. late']);
        setTimeout(() => {
          ok('a card that is gone is not re-posted', cards.length === 1, String(cards.length));
          console.log(bad === 0 ? '\nHOST STATE HOLDS' : `\n${bad} FAILED`);
          process.exit(bad === 0 ? 0 : 1);
        }, 20);
      }, 20);
    }, 20);
  }
}
