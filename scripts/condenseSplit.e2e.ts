/* condenseHistory must be able to compact a tool-heavy session (2026-08-13 audit): the tail
 * boundary scanned FORWARD for a `user` message, walked off the end of a long assistant/tool
 * run, and returned null — so the largest sessions could never compact and fitMessages began
 * evicting the task. Scanning BACKWARD finds a boundary while keeping the verbatim tail on a
 * `user` turn, so nothing is orphaned. Run: npm run test:e2e:condense-split */
import { condenseHistory, shouldCondense, capForHistory, condensableTokens } from '../src/agent/condense';
import { estimateMessagesTokens } from '../src/agent/budget';
import { __setRouteOnceForTests } from '../src/agent/core/routeOnce';
import type { ChatMessage } from '../src/shared/types';

let bad = 0;
const ok = (n: string, c: boolean) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}`); if (!c) bad++; };

/** condenseHistory routes through routeOnce (v3) instead of taking a Router — the seam is the
 *  module override, so the test scripts the ANSWER rather than a whole router. */
function scriptSummary(summary: string): void {
  __setRouteOnceForTests(async () => ({ text: summary, platform: 'custom' as const, model: 'utility', key: 'custom::utility' }));
}

/** Same, plus a capture of every request the summarizer actually sent. */
function captureRequests(summary: string): ChatMessage[][] {
  const seen: ChatMessage[][] = [];
  __setRouteOnceForTests(async (messages) => {
    seen.push(messages);
    return { text: summary, platform: 'custom' as const, model: 'utility', key: 'custom::utility' };
  });
  return seen;
}

/** The shape that regressed: a real multi-turn conversation whose LATEST turn is tool-heavy. */
const toolHeavy: ChatMessage[] = [];
for (let i = 0; i < 3; i++) {
  toolHeavy.push({ role: 'user', content: `question ${i}` });
  toolHeavy.push({ role: 'assistant', content: `answer ${i}` });
}
toolHeavy.push({ role: 'user', content: 'now refactor the affiliate controller' });
for (let i = 0; i < 20; i++) {
  toolHeavy.push(i % 2 === 0
    ? { role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'readFile', arguments: '{}' } }] }
    : { role: 'tool', tool_call_id: `c${i - 1}`, content: 'X'.repeat(20_000) });
}

/** A plain alternating chat — must behave exactly as before (no regression). */
const plainChat: ChatMessage[] = [];
for (let i = 0; i < 40; i++) plainChat.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` });

async function main(): Promise<void> {
  ok('tool-heavy session is long enough to warrant condensing', shouldCondense(toolHeavy));

  const heavy = (scriptSummary('SUMMARY OF EARLIER WORK'), await condenseHistory(toolHeavy));
  ok('tool-heavy session now compacts at all (was null before the fix)', heavy !== null);
  if (heavy) {
    ok('result leads with the summary', String(heavy.messages[0]?.content).includes('SUMMARY OF EARLIER WORK'));
    ok('verbatim tail starts on a user turn (no orphaned tool result)',
      heavy.messages[1]?.role === 'user');
    ok('compaction actually shrinks the context',
      JSON.stringify(heavy.messages).length < JSON.stringify(toolHeavy).length);
    ok('the active task survives into the tail',
      heavy.messages.some((m) => String(m.content).includes('refactor the affiliate controller')));
  }

  const chat = (scriptSummary('CHAT SUMMARY'), await condenseHistory(plainChat));
  ok('plain chat still compacts (no regression)', chat !== null);
  if (chat) {
    ok('plain chat tail also starts on a user turn', chat.messages[1]?.role === 'user');
  }

  // Pre-send condensation: the host pushes the user's new turn, then condenses. The oversized
  // tail fold used to keep `history[tailStart]` — the PREVIOUS turn's ask — so the request the
  // user had just typed survived only inside the summary and the model answered the wrong turn
  // (audit 2026-12-22).
  // The tail has to be OVER the fold threshold (8k tokens) for the fold path to run at all — the
  // live repro was a pasted 40k-char log in the user's own message.
  const newestRequest = `THE NEWEST REQUEST: rename getCwd to currentDir everywhere\n${'P'.repeat(40_000)}`;
  const preSend: ChatMessage[] = [];
  for (let i = 0; i < 9; i++) {
    preSend.push({ role: 'user', content: `earlier question ${i}` });
    preSend.push({ role: 'assistant', content: `earlier answer ${i}` });
  }
  preSend.push({ role: 'user', content: newestRequest });
  const pre = (scriptSummary('PRESEND SUMMARY'), await condenseHistory(preSend));
  ok('a pre-send condense happens at all', pre !== null);
  if (pre) {
    ok('the request the user just typed is kept VERBATIM in the tail',
      pre.messages.some((m) => m.role === 'user' && String(m.content).includes(newestRequest)),
      JSON.stringify(pre.messages.map((m) => `${m.role}:${String(m.content).slice(0, 24)}`)));
    ok('and it ends the message list verbatim, not only inside the summary',
      String(pre.messages[pre.messages.length - 1]?.content ?? '').includes(newestRequest),
      String(pre.messages[pre.messages.length - 1]?.content ?? '').slice(0, 60));
    ok('an older ask is never the message that closes the tail',
      !/earlier question 8/.test(String(pre.messages[pre.messages.length - 1]?.content ?? '')));
  }

  const tooShort = (scriptSummary('X'), await condenseHistory(plainChat.slice(0, 4)));
  ok('a short session is left alone', tooShort === null);

  /* The file list is the load-bearing part of a summary on a multi-file task: it is what stops the
   * agent forgetting which files it already touched. SUMMARY_SYSTEM mandates the section, but a
   * prompt is a request, not a guarantee — and free models drop mandated sections under load. So
   * it is enforced in code, and merged FORWARD so a file touched before an earlier compaction is
   * not silently dropped once its messages age out. */
  console.log('\n— Files section: enforced in code, not trusted to the model —');
  {
    const call = (name: string, path: string, id: string): ChatMessage => ({
      role: 'assistant', content: '',
      tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify({ path }) } }],
    });
    const withFiles: ChatMessage[] = [
      { role: 'user', content: 'refactor the checkout flow' },
      call('readFile', 'src/checkout/cart.ts', 't1'),
      { role: 'tool', tool_call_id: 't1', content: 'contents' },
      call('editFile', 'src/checkout/pay.ts', 't2'),
      { role: 'tool', tool_call_id: 't2', content: 'edited' },
      { role: 'assistant', content: 'done with those two' },
    ];
    for (let i = 0; i < 20; i++) withFiles.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `follow-up ${i}` });

    // The failure mode this exists to catch: a model that ignores the mandated section entirely.
    scriptSummary('## Goal\nrefactor\n\n## Done\nsome work');
    const omitted = await condenseHistory(withFiles);
    ok('a summary with NO files section gets one appended', !!omitted?.summary.includes('## Files & symbols touched'));
    ok('the appended section names a file that was read', !!omitted?.summary.includes('src/checkout/cart.ts'));
    ok('the appended section names a file that was edited', !!omitted?.summary.includes('src/checkout/pay.ts'));

    // A model that wrote the section, but incompletely — the union must keep BOTH.
    scriptSummary('## Goal\nrefactor\n\n## Files & symbols touched\n- src/checkout/cart.ts — the Cart type\n\n## Next steps\nfinish');
    const partial = await condenseHistory(withFiles);
    ok('the model\'s own annotated entry is preserved', !!partial?.summary.includes('cart.ts — the Cart type'));
    ok('a file the model omitted is merged in', !!partial?.summary.includes('src/checkout/pay.ts'));
    ok('the annotated entry is not duplicated as a bare path', (partial?.summary.match(/src\/checkout\/cart\.ts/g) ?? []).length === 1);
    ok('other sections survive the rewrite', !!partial?.summary.includes('## Next steps') && !!partial?.summary.includes('## Goal'));

    // Merge-forward: a SECOND compaction whose prefix contains the first summary must carry that
    // summary's paths onward, even though the tool calls that produced them are long gone.
    const secondRound: ChatMessage[] = [
      { role: 'user', content: 'start' },
      { role: 'user', content: 'Summary of the earlier conversation:\n## Goal\nrefactor\n\n## Files & symbols touched\n- src/legacy/old.ts — the thing from before\n\n## Next steps\ngo' },
      { role: 'assistant', content: 'continuing' },
      call('readFile', 'src/brand/new.ts', 't9'),
      { role: 'tool', tool_call_id: 't9', content: 'contents' },
    ];
    for (let i = 0; i < 20; i++) secondRound.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `later ${i}` });
    const merged = (scriptSummary('## Goal\nrefactor\n\n## Done\nmore work'), await condenseHistory(secondRound));
    ok('a path from the PREVIOUS summary survives the next compaction', !!merged?.summary.includes('src/legacy/old.ts'));
    ok('the newly touched file is there too', !!merged?.summary.includes('src/brand/new.ts'));
  }

  /* 2026-08-25 live repro: a degenerate model loop left dozens of identical grep round-trips
   * in the prefix, and the wall of repetition blanked every summarizer attempt — "Compaction
   * produced no summary after retrying with a different model". The prefix must be mechanically
   * collapsed BEFORE it reaches the summarizer. */
  console.log('\n— Degenerate-loop prefix: collapsed before the summarizer sees it —');
  {
    const looped: ChatMessage[] = [
      { role: 'user', content: 'find why +971 is prepended to phone numbers' },
      { role: 'assistant', content: 'looking' },
      { role: 'user', content: 'the registration flow specifically' },
    ];
    const ARGS = JSON.stringify({ pattern: 'country' });
    for (let i = 0; i < 12; i++) {
      looped.push({ role: 'assistant', content: '', tool_calls: [{ id: `g${i}`, type: 'function', function: { name: 'grep', arguments: ARGS } }] });
      looped.push({ role: 'tool', tool_call_id: `g${i}`, content: 'X'.repeat(3_000) });
    }
    looped.push({ role: 'assistant', content: 'findings so far' });
    // 8 full user/assistant pairs keep the KEEP_TAIL boundary INSIDE these turns, so the
    // degenerate loop lands in the prefix (what gets summarized), not the verbatim tail.
    for (let i = 0; i < 8; i++) {
      looped.push({ role: 'user', content: `later ${i}` });
      looped.push({ role: 'assistant', content: `reply ${i}` });
    }

    const seen = captureRequests('LOOP SUMMARY');
    const loopCondensed = await condenseHistory(looped);
    ok('degenerate-loop session still compacts', loopCondensed !== null);
    const sent = seen[0] ?? [];
    // The summarizer sees the raw prefix — there is no pre-collapse of repeated steps.
    ok('summarizer received the full prefix (no pre-collapse)', sent.filter((m) => m.role === 'tool').length === 12);
    ok('the original question is still in what the summarizer sees',
      sent.some((m) => String(m.content).includes('+971')));
  }

  console.log('\n— One 50-step turn (2026-09-06): the summarizer is fitted, the tail is folded —');
  {
    // A session that STARTS with a mega-turn: 50 tool round-trips of 30k-char results, then a
    // closing reply. Old code: tailStart 0 ⇒ never compacts; the summarizer got the raw prefix.
    const mega: ChatMessage[] = [{ role: 'user', content: 'migrate every controller to the new auth guard' }];
    for (let i = 0; i < 50; i++) {
      mega.push({ role: 'assistant', content: '', tool_calls: [{ id: `m${i}`, type: 'function', function: { name: 'readFile', arguments: JSON.stringify({ path: `src/c${i}.ts` }) } }] });
      mega.push({ role: 'tool', tool_call_id: `m${i}`, content: 'Y'.repeat(30_000) });
    }
    mega.push({ role: 'assistant', content: 'Done: 50 controllers migrated; c7 and c12 still need the legacy shim removed.' });

    const seen = captureRequests('MEGA SUMMARY\n## Files & symbols touched\n- src/c0.ts');
    const r = await condenseHistory(mega);
    ok('a session that starts with one mega-turn now compacts', r !== null);
    if (r) {
      ok('tail is the user ask + the closing reply, nothing else', r.messages.length === 3 && r.messages[1].role === 'user' && r.messages[2].role === 'assistant');
      ok('the closing reply survives verbatim', String(r.messages[2].content).includes('c7 and c12'));
      const sent = seen[0] ?? [];
      const sentChars = JSON.stringify(sent).length;
      ok('summarizer input was shrunk + fitted (not 1.5M chars)', sentChars < 200_000, `${sentChars}`);
      ok('the goal is the first thing after the system prompt', sent[1]?.role === 'user' && String(sent[1].content).includes('migrate every controller'));
      ok('tool results reach the summarizer capped, not raw', sent.filter((m) => m.role === 'tool').every((m) => String(m.content).length < 1_000));
    }
  }

  console.log('\n— Persisting a turn keeps what it read for the next turn; condense ignores tool bulk —');
  {
    const work: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'p1', type: 'function', function: { name: 'readFile', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'p1', content: 'Z'.repeat(20_000) },
      { role: 'tool', tool_call_id: 'p2', content: 'short' },
      { role: 'assistant', content: 'the reply' },
      { role: 'tool', tool_call_id: 'p3', content: 'Q'.repeat(90_000) },
    ];
    const capped = capForHistory(work);
    ok('a 20k read survives into history whole', capped[1].content === work[1].content);
    ok('only past the per-tool maximum is it capped', String(capped[4].content).length < 31_000 && String(capped[4].content).includes('truncated'));
    ok('short tool result untouched', capped[2].content === 'short');
    ok('call and reply untouched', capped[0] === work[0] && capped[3] === work[3]);
    const convo: ChatMessage[] = [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }];
    ok('condense judges the conversation, not 20k of file content it can re-read',
      condensableTokens([...convo, work[1]]) < condensableTokens(convo) + 1_000, `${condensableTokens([...convo, work[1]])} vs ${condensableTokens(convo)}`);
  }

  console.log('\n— A short history that is huge in TOKENS still compacts —');
  {
    // Six messages, three pasted logs: nowhere near KEEP_TAIL+MIN_PREFIX, but far past any
    // working budget. The count gate refused, so the sessions with the least room left could not
    // be compacted at all (audit 2026-12-22).
    const pastes: ChatMessage[] = [
      { role: 'user', content: 'look at these logs' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'P'.repeat(60_000) },
      { role: 'assistant', content: 'noted' },
      { role: 'user', content: 'what broke?' },
      { role: 'assistant', content: 'the gateway timed out' },
    ];
    ok('shouldCondense accepts a short but oversized history', shouldCondense(pastes), `${estimateMessagesTokens(pastes)} tokens`);
    ok('a small chat is still left alone', !shouldCondense([
      { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' },
    ]));
    scriptSummary('## Goal\nsurvive the pastes');
    const r = await condenseHistory(pastes);
    ok('and it really condenses (no null from the tail split)', !!r && r.messages.length < pastes.length,
      r ? `${r.messages.length} messages` : 'null');
    ok('the newest user message survives verbatim', !!r && r.messages.some((m) => m.role === 'user' && m.content === 'what broke?'),
      r ? JSON.stringify(r.messages.map((m) => m.role)) : 'null');
  }

  console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILED`);
  process.exit(bad === 0 ? 0 : 1);
}

void main();
