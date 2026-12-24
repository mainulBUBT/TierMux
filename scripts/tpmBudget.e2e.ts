/* TPM-budget 413s (e.g. Groq "on tokens per minute (TPM): Limit 8000, Requested 24000") are a
 * per-MINUTE token budget, not context-window overflow and not tool incompatibility. These tests
 * pin the classification, learned per-slot caps, baseline-derived prompt fitting, and the wire
 * behaviour of doGenerate/doStream (shrink-and-retry once, clean failover without cooldown,
 * tool-quarantine or dropUnfit, and pre-flight fitting on later requests).
 * Run: npm run test:e2e:tpm-budget */
import { setModelSources, recordOutcome, isInCooldown, noteModelFailure, __resetTaskRoundCounters } from '../src/router/picker';
import { createRouterProvider, isContextOverflow } from '../src/agent/core/routerProvider';
import {
  isTpmBudgetError, isTpmBudgetMessage, parseTpmLimit, rememberTpmCap, tpmCapFor,
  fitPromptForTpm, planTpmRetry, resetTpmCapsForTests,
} from '../src/router/tpmBudget';
import { ProviderHttpError } from '../src/providers/base';
import { estimateMessagesTokens, estimateTokens } from '../src/agent/budget';
import type { ChatMessage, FallbackEntry } from '../src/shared/types';
import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d})` : ''}`); if (!c) bad++; };

const entry = (platform: string, modelId: string, priority: number): FallbackEntry =>
  ({ platform, modelId, enabled: true, priority } as unknown as FallbackEntry);

const quarantined: string[] = [];

function makeSources(fallback: FallbackEntry[], ranks?: Record<string, number>, windows?: Record<string, number>) {
  return {
    catalog: {
      find: (_p: string, m: string) => ({
        intelligenceRank: ranks?.[m] ?? 1,
        speedRank: 1,
        supportsTools: true,
        contextWindow: windows?.[m] ?? 131_072,
      }),
    },
    settings: {
      getFallback: () => fallback,
      getDisabledProviders: () => [],
      enabledByPriority: () => fallback.filter((e) => e.enabled).sort((a, b) => a.priority - b.priority),
      getCustomEndpoints: () => [],
    },
    secrets: {
      getKeys: async () => ['sk-test'],
      getCloudflareAccountId: async () => undefined,
      isToolIncompatible: (_p: string, m: string) => quarantined.includes(`groq::${m}`),
      markToolIncompatible: (p: string, m: string) => { quarantined.push(`${p}::${m}`); },
      markDeprecated: () => undefined,
    },
  } as unknown as Parameters<typeof setModelSources>[0];
}

const TPM_BODY = (limit: number, requested: number): string => JSON.stringify({
  error: {
    message: `Rate limit reached for model in organization org_test service tier on_demand on tokens per minute (TPM): Limit ${limit}, Used 120, Requested ${requested}. Please reduce your message size or try again later.`,
    type: 'tokens',
    code: 'rate_limit_exceeded',
  },
});

const tpm413Response = (limit: number, requested: number): Response =>
  new Response(TPM_BODY(limit, requested), { status: 413, headers: { 'content-type': 'application/json' } });

const jsonOk = (model: string, text: string): Response =>
  new Response(JSON.stringify({
    id: 'x', object: 'chat.completion', model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

const sseOk = (model: string, text: string): Response => {
  const enc = new TextEncoder();
  const frame = (delta: Record<string, unknown>, finish: string | null) =>
    enc.encode(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  return new Response(new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(frame({ content: text }, null));
      c.enqueue(frame({}, 'stop'));
      c.enqueue(enc.encode('data: [DONE]\n\n'));
      c.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

interface WireReq { model: string; messages: ChatMessage[]; tools?: unknown[]; tokens: number }

function parseReq(init?: { body?: string }): WireReq {
  const body = JSON.parse(init?.body ?? '{}') as { model?: string; messages?: ChatMessage[]; tools?: unknown[] };
  const messages = body.messages ?? [];
  const toolTokens = body.tools ? estimateTokens(JSON.stringify(body.tools)) : 0;
  return { model: body.model ?? '?', messages, tools: body.tools, tokens: estimateMessagesTokens(messages) + toolTokens };
}

/** Many small turns so fitMessages can drop middle history and still fit the learned cap. */
function multiTurnMessages(pairs: number, charsEach: number): Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> } | { role: 'assistant'; content: Array<{ type: 'text'; text: string }> }> {
  const out: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> } | { role: 'assistant'; content: Array<{ type: 'text'; text: string }> }> = [];
  for (let i = 0; i < pairs; i++) {
    out.push({ role: 'user', content: [{ type: 'text', text: `question ${i}: ${'u'.repeat(charsEach)}` }] });
    out.push({ role: 'assistant', content: [{ type: 'text', text: `answer ${i}: ${'a'.repeat(charsEach)}` }] });
  }
  out.push({ role: 'user', content: [{ type: 'text', text: 'Now give the final summary.' }] });
  return out;
}

const toolsOpt = (descChars = 600) => [{
  type: 'function' as const,
  name: 'read_file',
  description: `Read a file from disk. ${'d'.repeat(descChars)}`,
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
}];

const genCall = (prompt: unknown, tools?: unknown): LanguageModelV4CallOptions =>
  ({ prompt, tools } as unknown as LanguageModelV4CallOptions);

async function collectStream(options: LanguageModelV4CallOptions, pinned?: string) {
  const turn = createRouterProvider({ taskKind: 'chat', ...(pinned ? { pinnedModel: pinned } : {}) });
  const { stream } = await turn.doStream(options);
  const parts: Array<{ type: string; delta?: string; finishReason?: { unified?: string } }> = [];
  let error: unknown;
  try {
    for await (const p of stream as AsyncIterable<typeof parts[number]>) parts.push(p);
  } catch (e) { error = e; }
  return {
    error,
    text: parts.filter((p) => p.type === 'text-delta').map((p) => p.delta ?? '').join(''),
    finish: parts.filter((p) => p.type === 'finish').map((p) => p.finishReason?.unified).join(','),
  };
}

async function main() {
  const realFetch = globalThis.fetch;
  try {
    console.log('— TPM 413 classification vs context overflow and tool quarantine —');
    {
      resetTpmCapsForTests();
      quarantined.length = 0;
      const groqMsg = `Groq API error 413: ${JSON.parse(TPM_BODY(8000, 24000)).error.message}`;
      const tpmErr = new ProviderHttpError(groqMsg, 413);
      ok('1. Groq TPM 413 is a TPM budget error, never context overflow',
        isTpmBudgetError(tpmErr) && !isContextOverflow(tpmErr));
      ok('2. bare 413 and context-length 400 remain context overflow',
        isContextOverflow(new ProviderHttpError('X API error 413: Request Entity Too Large', 413))
        && isContextOverflow(new ProviderHttpError("X API error 400: This model's maximum context length is 8192 tokens", 400))
        && !isTpmBudgetError(new ProviderHttpError('X API error 413: Request Entity Too Large', 413)));
      ok('3. 400 needs request-too-large wording as well as TPM words',
        isTpmBudgetMessage('HTTP 400: Request too large for tokens per minute limit', 400)
        && !isTpmBudgetMessage('HTTP 400: invalid temperature; tpm mentioned in passing', 400));
      ok('4. parseTpmLimit reads Limit (not Requested/Used), commas and k suffix',
        parseTpmLimit(tpmErr) === 8000
        && parseTpmLimit(new Error('tokens per minute: Limit 12,000, Used 500, Requested 9000')) === 12000
        && parseTpmLimit(new Error('tpm limit: 6k')) === 6000
        && parseTpmLimit(new Error('Requested 24000 tokens per minute')) === undefined);

      setModelSources(makeSources([entry('groq', 'tool-tpm', 0), entry('groq', 'tool-bare', 1)]));
      noteModelFailure('groq', 'tool-tpm', 413, true, groqMsg);
      noteModelFailure('groq', 'tool-bare', 413, true, 'Groq API error 413: Request Entity Too Large');
      ok('5. TPM 413 with tools does not quarantine tool calling; bare 413 still does',
        quarantined.join(',') === 'groq::tool-bare', quarantined.join(','));
    }

    console.log('— per-slot learned caps, baseline-derived retry, TTL —');
    {
      resetTpmCapsForTests();
      rememberTpmCap('groq', 'm-slot', 0, 10_000, 1_000);
      ok('6. caps are per (platform, model, key slot) and expire after TTL',
        tpmCapFor('groq', 'm-slot', 0, 1_500) === 10_000
        && tpmCapFor('groq', 'm-slot', 1, 1_500) === undefined
        && tpmCapFor('groq', 'm-slot', 0, 1_000 + 11 * 60_000) === undefined);

      const baseline: ChatMessage[] = [
        { role: 'system', content: 'You are concise.' },
        ...Array.from({ length: 40 }, (_, i): ChatMessage => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'x'.repeat(1200)}` })),
        { role: 'user', content: 'Summarize everything above.' },
      ];
      const beforeLen = baseline.length;
      const first = planTpmRetry({
        platform: 'groq', modelId: 'm-fit', keyIndex: 0,
        error: new ProviderHttpError('API error 413: on tokens per minute (TPM): Limit 8000, Requested 30000', 413),
        attemptMessages: baseline, baselineMessages: baseline, toolTokens: 400,
      });
      const tighter = planTpmRetry({
        platform: 'groq', modelId: 'm-fit', keyIndex: 0,
        error: new ProviderHttpError('API error 413: on tokens per minute (TPM): Limit 6000, Requested 30000', 413),
        attemptMessages: first.retryMessages ?? baseline, baselineMessages: baseline, toolTokens: 400,
      });
      const looser = planTpmRetry({
        platform: 'groq', modelId: 'm-fit', keyIndex: 0,
        error: new ProviderHttpError('API error 413: on tokens per minute (TPM): Limit 12000, Requested 30000', 413),
        attemptMessages: baseline, baselineMessages: baseline, toolTokens: 400,
      });
      ok('7. retry prompts fit and always derive from baseline (no cumulative-trim leak)',
        !!first.retryMessages && !!tighter.retryMessages && !!looser.retryMessages
        && (tighter.tokensAfter ?? 0) < (first.tokensAfter ?? 0)
        && (looser.tokensAfter ?? 0) > (first.tokensAfter ?? 0)
        && baseline.length === beforeLen && baseline[5].content === `turn 4 ${'x'.repeat(1200)}`,
        JSON.stringify({ first: first.tokensAfter, tighter: tighter.tokensAfter, looser: looser.tokensAfter }));

      const heavyTools = estimateTokens('z'.repeat(20_000)); // ~6k tool tokens
      ok('8. fitPromptForTpm reports unfit when tool schemas alone exceed the cap',
        !fitPromptForTpm(baseline, 5_000, heavyTools).fits);
    }

    console.log('— doGenerate: TPM 413 shrinks and retries the SAME model once, then pre-fits —');
    {
      resetTpmCapsForTests();
      quarantined.length = 0;
      __resetTaskRoundCounters();
      const A = 'tpm-gen-shrink', B = 'tpm-gen-backup';
      setModelSources(makeSources([entry('groq', A, 0), entry('groq', B, 1)], { [A]: 1, [B]: 5 }));
      for (const m of [A, B]) recordOutcome('groq', m, true);

      const reqs: WireReq[] = [];
      globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
        const r = parseReq(init);
        reqs.push(r);
        if (r.model === A && r.tokens > 8000) return tpm413Response(8000, r.tokens);
        return jsonOk(r.model, `served by ${r.model} at ~${r.tokens} tokens`);
      }) as typeof fetch;

      const bigPrompt = multiTurnMessages(20, 900);
      const turn = createRouterProvider({ taskKind: 'chat' });
      const r1 = await turn.doGenerate(genCall(bigPrompt, toolsOpt()));
      const text1 = r1.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      const aReqs = reqs.filter((r) => r.model === A);
      const bReqs = reqs.filter((r) => r.model === B);
      ok('9. oversized request 413s then succeeds on the SAME model without touching B',
        text1.includes(`served by ${A}`) && aReqs.length === 2 && bReqs.length === 0,
        JSON.stringify({ dialed: reqs.map((r) => `${r.model}:${r.tokens}`), text1 }));
      ok('10. retry prompt fits under the learned 8k cap and keeps tool schemas',
        aReqs.length === 2 && aReqs[0].tokens > 8000 && aReqs[1].tokens <= 7600 && (aReqs[1].tools?.length ?? 0) === 1,
        JSON.stringify(aReqs.map((r) => r.tokens)));
      ok('11. a retried/served TPM model is neither cooled down nor tool-quarantined',
        !isInCooldown('groq', A) && !quarantined.includes(`groq::${A}`));

      reqs.length = 0;
      const r2 = await turn.doGenerate(genCall(multiTurnMessages(20, 900), toolsOpt()));
      const text2 = r2.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      const step2A = reqs.filter((r) => r.model === A);
      ok('12. next step pre-fits to the learned cap before dialing (one wire call, no 413)',
        text2.includes(`served by ${A}`) && step2A.length === 1 && step2A[0].tokens <= 7600,
        JSON.stringify(reqs.map((r) => `${r.model}:${r.tokens}`)));
    }

    console.log('— doGenerate: unshrinkable TPM 413 fails over without dropUnfit or cooldown —');
    {
      resetTpmCapsForTests();
      quarantined.length = 0;
      __resetTaskRoundCounters();
      const A = 'tpm-unsh-a', B = 'tpm-unsh-b';
      // B's 32k window is < 1.25× a ~40k-token prompt: a context-overflow 413 would dropUnfit B.
      setModelSources(makeSources([entry('groq', A, 0), entry('groq', B, 1)], { [A]: 1, [B]: 2 }, { [A]: 1_000_000, [B]: 32_768 }));
      for (const m of [A, B]) recordOutcome('groq', m, true);
      const reqs: WireReq[] = [];
      globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
        const r = parseReq(init);
        reqs.push(r);
        if (r.model === A) return tpm413Response(8000, r.tokens); // always too big for its 8k TPM
        return jsonOk(r.model, `served by ${r.model}`);
      }) as typeof fetch;

      const bigSystem = { role: 'system', content: [{ type: 'text', text: 'S'.repeat(132_000) }] };
      const prompt = [bigSystem, { role: 'user', content: [{ type: 'text', text: 'hi' }] }];
      const turn = createRouterProvider({ taskKind: 'chat' });
      let out = '';
      let err: unknown;
      try {
        const r = await turn.doGenerate(genCall(prompt, toolsOpt(200)));
        out = r.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      } catch (e) { err = e; }
      ok('13. unshrinkable TPM 413 dials A once (no futile retry) and keeps B eligible despite its 32k window',
        !err && out.includes(`served by ${B}`)
        && reqs.filter((r) => r.model === A).length === 1 && reqs.filter((r) => r.model === B).length === 1,
        JSON.stringify({ err: err instanceof Error ? err.message : err, dialed: reqs.map((r) => r.model), out }));
      ok('14. failed-over TPM model has no health cooldown and no tool quarantine',
        !isInCooldown('groq', A) && !quarantined.includes(`groq::${A}`));
    }

    console.log('— pre-flight skip when learned TPM cap cannot hold tool schemas —');
    {
      resetTpmCapsForTests();
      quarantined.length = 0;
      __resetTaskRoundCounters();
      const A = 'tpm-tiny-pre', B = 'tpm-tiny-other';
      setModelSources(makeSources([entry('groq', A, 0), entry('groq', B, 1)], { [A]: 1, [B]: 5 }));
      for (const m of [A, B]) recordOutcome('groq', m, true);
      rememberTpmCap('groq', A, 0, 1_000); // 950-token hard budget; the tool schema alone is larger
      const reqs: WireReq[] = [];
      globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
        const r = parseReq(init);
        reqs.push(r);
        return jsonOk(r.model, `served by ${r.model}`);
      }) as typeof fetch;
      const turn = createRouterProvider({ taskKind: 'chat' });
      const r = await turn.doGenerate(genCall([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], toolsOpt(12_000)));
      const text = r.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
      ok('15. pre-flight skips a model whose fixed tool tokens exceed its learned cap',
        text.includes(`served by ${B}`) && !reqs.some((x) => x.model === A) && reqs.some((x) => x.model === B)
        && !isInCooldown('groq', A) && quarantined.length === 0,
        JSON.stringify(reqs.map((x) => x.model)));
    }

    console.log('— doStream: TPM 413 before content retries in place, once —');
    {
      resetTpmCapsForTests();
      quarantined.length = 0;
      __resetTaskRoundCounters();
      const A = 'tpm-stream-a', B = 'tpm-stream-b';
      setModelSources(makeSources([entry('groq', A, 0), entry('groq', B, 1)], { [A]: 1, [B]: 5 }));
      for (const m of [A, B]) recordOutcome('groq', m, true);
      const reqs: WireReq[] = [];
      globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
        const r = parseReq(init);
        reqs.push(r);
        if (r.model === A && r.tokens > 8000) return tpm413Response(8000, r.tokens);
        return sseOk(r.model, `streamed by ${r.model}`);
      }) as typeof fetch;

      const out = await collectStream(genCall(multiTurnMessages(20, 900), toolsOpt()));
      ok('16. stream TPM 413 is retried once on the same model with a fitted prompt and finishes cleanly',
        !out.error && out.finish === 'stop' && out.text === `streamed by ${A}`
        && reqs.length === 2 && reqs.every((r) => r.model === A)
        && reqs[0].tokens > 8000 && reqs[1].tokens <= 7600 && out.text === `streamed by ${A}`,
        JSON.stringify({ ...out, dialed: reqs.map((r) => `${r.model}:${r.tokens}`) }));
      ok('17. streamed TPM retry leaves model health and tool compatibility untouched',
        !isInCooldown('groq', A) && !quarantined.includes(`groq::${A}`));
    }

    console.log('— doStream: unshrinkable TPM 413 fails over with no text seam —');
    {
      resetTpmCapsForTests();
      quarantined.length = 0;
      __resetTaskRoundCounters();
      const A = 'tpm-stream-unsh', B = 'tpm-stream-good';
      setModelSources(makeSources([entry('groq', A, 0), entry('groq', B, 1)], { [A]: 1, [B]: 2 }, { [A]: 131_072, [B]: 131_072 }));
      for (const m of [A, B]) recordOutcome('groq', m, true);
      const reqs: WireReq[] = [];
      globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => {
        const r = parseReq(init);
        reqs.push(r);
        if (r.model === A) return tpm413Response(6000, r.tokens);
        return sseOk(r.model, 'clean answer from B');
      }) as typeof fetch;

      const prompt = [
        { role: 'system', content: [{ type: 'text', text: 'S'.repeat(100_000) }] },
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ];
      const out = await collectStream(genCall(prompt, toolsOpt()));
      ok('18. unshrinkable stream TPM 413 fails over to B once, with no seam text and no cooldown',
        !out.error && out.finish === 'stop' && out.text === 'clean answer from B'
        && reqs.length === 2 && reqs[0].model === A && reqs[1].model === B
        && !isInCooldown('groq', A) && quarantined.length === 0,
        JSON.stringify({ ...out, dialed: reqs.map((r) => r.model) }));
    }
  } finally {
    globalThis.fetch = realFetch;
    resetTpmCapsForTests();
  }
  console.log(bad === 0 ? '\nALL PASS' : `\n${bad} FAILED`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
