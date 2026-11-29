/* The host presses Continue itself — unlimited by default, bounded only by WORK.
 * Two layers: the gate itself, and a whole-message simulation that drives the gate + the progress
 * ledger exactly the way chatViewProvider.wantsAutoContinue does.
 * Run: npm run test:e2e:auto-continue */
import {
  AUTO_CONTINUE_UNLIMITED, DEFAULT_AUTO_CONTINUE_ROUNDS, MAX_STALLED_ROUNDS,
  emptyLedger, recordRound, shouldAutoContinue, type AutoContinueInput,
} from '../src/session/autoContinue';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

// ── The gate ────────────────────────────────────────────────────────────────────────────────
console.log('— the gate —');
const base: AutoContinueInput = { mode: 'agent', resumable: true, cancelled: false, changedFiles: 1, completedBefore: 0, completedAfter: 0, used: 0, max: AUTO_CONTINUE_UNLIMITED };
const on = (over: Partial<AutoContinueInput>) => shouldAutoContinue({ ...base, ...over });

ok('unlimited is the default', DEFAULT_AUTO_CONTINUE_ROUNDS === AUTO_CONTINUE_UNLIMITED);
ok('files changed and work left: continue', on({}));
ok('no round budget: round 40 still continues', on({ used: 40 }));
ok('no round budget: round 4 000 still continues', on({ used: 4_000 }));
ok('a todo completed with no file change: continue', on({ changedFiles: 0, completedBefore: 1, completedAfter: 2 }));
ok('a provider stop after progress: continue', on({ stopReason: 'provider' }));
ok('the step limit after progress: continue', on({ stopReason: 'budget' }));
ok('no progress: the button stays', !on({ changedFiles: 0 }));
ok('todos unchanged and no files: the button stays', !on({ changedFiles: 0, completedBefore: 2, completedAfter: 2 }));
ok('a stuck stop never continues', !on({ stopReason: 'stuck' }));
ok('Stop is respected', !on({ cancelled: true }));
ok('a finished turn does nothing', !on({ resumable: false }));
ok('plan mode never continues', !on({ mode: 'plan' }));
ok('ask mode never continues', !on({ mode: 'ask' }));
ok('an explicit cap still holds', !on({ max: 2, used: 2 }));
ok('under an explicit cap it continues', on({ max: 2, used: 1 }));
ok('0 rounds turns it off', !on({ max: 0 }));
ok('one round that only re-touched known files is still work', on({ stalledRounds: 1 }));
ok('two such rounds in a row hand the turn back', !on({ stalledRounds: MAX_STALLED_ROUNDS }));
ok('a stale count above the bound also hands back', !on({ stalledRounds: 9 }));

// ── The ledger ──────────────────────────────────────────────────────────────────────────────
console.log('— the cross-round ledger —');
{
  const l = emptyLedger();
  ok('a first fresh path is progress', recordRound(l, ['a.ts'], []) === 0);
  ok('the same path again is a stall', recordRound(l, ['a.ts'], []) === 1);
  ok('and again: two in a row', recordRound(l, ['a.ts'], []) === 2);
  ok('a NEW path clears the stall count', recordRound(l, ['a.ts', 'b.ts'], []) === 0);
  ok('a path it has never seen counts even when others repeat', recordRound(l, ['a.ts', 'c.ts'], []) === 0);
  ok('a completed todo it has not seen counts as progress', recordRound(l, ['a.ts'], ['write the test']) === 0);
  ok('the same todo twice does not', recordRound(l, ['a.ts'], ['write the test']) === 1);
  ok('a different todo does', recordRound(l, [], ['run the suite']) === 0);
  ok('the ledger remembers everything it has seen', l.paths.join(',') === 'a.ts,b.ts,c.ts' && l.todos.join(',') === 'write the test,run the suite', `${l.paths} | ${l.todos}`);
  ok('nothing new at all is a stall from clean', recordRound(emptyLedger(), [], []) === 1);
}

// ── Whole-message simulation (gate + ledger, exactly like the host) ─────────────────────────
console.log('— whole messages —');
interface Round { paths?: string[]; completed?: string[]; stopReason?: string; cancelled?: boolean; resumable?: boolean }

/** Plays rounds through the same pair the host uses. Returns how many rounds the host would run
 *  and which one ended the chain. */
function runChain(rounds: Round[]): { played: number; stoppedAt?: number; stalledAt?: number } {
  const ledger = emptyLedger();
  let completedTotal = 0;
  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    const completed = r.completed ?? [];
    const stalled = recordRound(ledger, r.paths ?? [], completed);
    const go = shouldAutoContinue({
      mode: 'agent',
      resumable: r.resumable !== false,
      cancelled: !!r.cancelled,
      stopReason: r.stopReason,
      changedFiles: (r.paths ?? []).length,
      completedBefore: completedTotal,
      completedAfter: completedTotal + completed.length,
      used: i,
      max: AUTO_CONTINUE_UNLIMITED,
      stalledRounds: stalled,
    });
    completedTotal += completed.length;
    if (!go) return { played: i + 1, stoppedAt: i + 1, stalledAt: stalled };
  }
  return { played: rounds.length };
}

{
  // A long, genuinely progressing task is never interrupted: 200 rounds, a new file each.
  const long = runChain(Array.from({ length: 200 }, (_, i) => ({ paths: [`src/m${i}.ts`] })));
  ok('200 rounds of new work all continue — no round budget', long.played === 200 && long.stoppedAt === undefined, JSON.stringify(long));

  // A ping-pong between two files that never completes anything: two stale rounds and out.
  const pingPong = runChain([
    { paths: ['a.ts'] }, { paths: ['a.ts'] },
    { paths: ['b.ts'] }, { paths: ['b.ts'] }, { paths: ['b.ts'] },
    { paths: ['b.ts'] }, { paths: ['b.ts'] },
  ]);
  ok('a two-file ping-pong is stopped after two stale rounds (not 7, not never)',
    pingPong.stoppedAt === 5 && pingPong.played === 5, JSON.stringify(pingPong));

  // A todo list that keeps completing things keeps the turn alive over the same file.
  const todos = runChain([
    { paths: ['a.ts'], completed: ['t1'] }, { paths: ['a.ts'], completed: ['t2'] },
    { paths: ['a.ts'], completed: ['t3'] }, { paths: ['a.ts'], completed: ['t3'] },
    { paths: ['a.ts'], completed: ['t3'] }, { paths: ['a.ts'], completed: ['t3'] },
  ]);
  ok('completed todos keep it alive; the same todo twice does not', todos.stoppedAt === 5, JSON.stringify(todos));

  ok('Stop ends the chain on the round it arrives', runChain([{ paths: ['a.ts'] }, { paths: ['b.ts'], cancelled: true }, { paths: ['c.ts'] }]).stoppedAt === 2);
  ok('a stuck stop ends it too, whatever the progress', runChain([{ paths: ['a.ts'] }, { paths: ['b.ts'], stopReason: 'stuck' }, { paths: ['c.ts'] }]).stoppedAt === 2);
  ok('a round with no work at all ends it immediately', runChain([{ paths: ['a.ts'] }, {}]).stoppedAt === 2);

  // Everything is per-message: a fresh user send starts a clean ledger, so the same ping-pong is
  // allowed to run again rather than being permanently poisoned by the last message.
  const second = runChain([{ paths: ['b.ts'] }, { paths: ['b.ts'] }, { paths: ['b.ts'] }]);
  ok('a new message starts from an empty ledger', second.stoppedAt === 3, JSON.stringify(second));
}

console.log(bad === 0 ? '\nAuto-Continue bounds hold.' : `\n${bad} FAILED`);
process.exit(bad === 0 ? 0 : 1);
