/* Provider wire fixes from the 2026-12-22 audit, exercised at the ADAPTER level with a stubbed
 * fetch so each one is pinned where it broke:
 *  - Anthropic must not synthesize a finish_reason for a truncated stream (cut detection);
 *  - Anthropic prompt tokens must include the cache reads, or the context meter under-reports ~10x;
 *  - Anthropic must not force thinking on inside a tool loop (unsigned block cannot be replayed → 400);
 *  - Gemini must give every functionCall its own index/id (they were merging into one bogus call);
 *  - an unterminated final SSE frame is still a frame.
 * Run: npm run test:e2e:provider-wire */
import { AnthropicMessagesProvider } from '../src/providers/anthropic-messages';
import { GoogleProvider } from '../src/providers/google';
import { OpenAICompatProvider } from '../src/providers/openai-compat';
import type { ChatMessage, ChatCompletionChunk } from '../src/providers/base';

let bad = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? `   (${d.slice(0, 220)})` : ''}`); if (!c) bad++; };

const enc = new TextEncoder();
const bodies: string[] = [];
/** Serves one SSE body per call; records each request body. */
function stubFetch(sse: string): void {
  (globalThis as unknown as { fetch: unknown }).fetch = async (_url: string, init?: { body?: string }) => {
    bodies.push(String(init?.body ?? ''));
    return new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(enc.encode(sse)); c.close(); },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

const sseFrame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;
const user: ChatMessage[] = [{ role: 'user', content: 'go' }];

async function collect(iter: AsyncIterator<ChatCompletionChunk>): Promise<{ text: string; frames: ChatCompletionChunk[]; finish: string | null }> {
  let text = '';
  const frames: ChatCompletionChunk[] = [];
  let finish: string | null = null;
  for (;;) {
    const { done, value } = await iter.next();
    if (done) break;
    frames.push(value);
    for (const ch of value.choices ?? []) {
      if (typeof ch.delta?.content === 'string') text += ch.delta.content;
      if (ch.finish_reason) finish = ch.finish_reason;
    }
  }
  return { text, frames, finish };
}

async function main(): Promise<void> {
  const anthropic = new AnthropicMessagesProvider({
    platform: 'custom', name: 'custom', baseUrl: 'http://stub/v1', extraHeaders: {}, timeoutMs: 5000,
  } as never);

  console.log('— a truncated Anthropic stream is not "complete" —');
  {
    stubFetch(sseFrame({ type: 'message_start', message: { usage: { input_tokens: 10 } } })
      + sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half an answer' } }));
    const r = await collect(anthropic.streamChatCompletion('k', user, 'claude-x', {})[Symbol.asyncIterator]());
    ok('the text still streams', r.text === 'half an answer', r.text);
    ok('but NO finish_reason is synthesized (router will report it interrupted)', r.finish === null, String(r.finish));

    stubFetch(sseFrame({ type: 'message_start', message: { usage: { input_tokens: 10 } } })
      + sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } })
      + sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }));
    const ok2 = await collect(anthropic.streamChatCompletion('k', user, 'claude-x', {})[Symbol.asyncIterator]());
    ok('a stream that DOES finish still reports its stop_reason', ok2.finish === 'stop', String(ok2.finish));
  }

  console.log('— Anthropic prompt tokens include the prompt cache —');
  {
    stubFetch(sseFrame({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0 } } })
      + sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } })
      + sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }));
    const r = await collect(anthropic.streamChatCompletion('k', user, 'claude-x', {})[Symbol.asyncIterator]());
    const usage = r.frames.find((f) => f.usage)?.usage;
    ok('cache reads count toward prompt_tokens', usage?.prompt_tokens === 90_010, JSON.stringify(usage));
  }

  console.log('— thinking is not forced where its signature cannot be replayed —');
  {
    const withTools: ChatMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'readFile', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ];
    stubFetch(sseFrame({ type: 'message_start', message: { usage: { input_tokens: 1 } } }) + sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }));
    await collect(anthropic.streamChatCompletion('k', withTools, 'claude-x', { reasoningEffort: 'medium' })[Symbol.asyncIterator]());
    const body = JSON.parse(bodies[bodies.length - 1] ?? '{}') as { thinking?: unknown };
    ok('a tool-loop request sends NO thinking block', body.thinking === undefined, JSON.stringify(body.thinking));

    stubFetch(sseFrame({ type: 'message_start', message: { usage: { input_tokens: 1 } } }) + sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }));
    await collect(anthropic.streamChatCompletion('k', user, 'claude-x', { reasoningEffort: 'medium' })[Symbol.asyncIterator]());
    const first = JSON.parse(bodies[bodies.length - 1] ?? '{}') as { thinking?: { type?: string } };
    ok('the first step of a turn still gets thinking', first.thinking?.type === 'enabled', JSON.stringify(first.thinking));
  }

  console.log('— two Gemini functionCalls are two tool calls, not one mashed call —');
  {
    const google = new GoogleProvider();
    stubFetch(sseFrame({ candidates: [{ content: { parts: [{ functionCall: { name: 'readFile', args: { path: 'a.ts' } } }] } }] })
      + sseFrame({ candidates: [{ content: { parts: [{ functionCall: { name: 'readFile', args: { path: 'b.ts' } } }] } }] })
      + sseFrame({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }));
    const r = await collect(google.streamChatCompletion('k', user, 'gemini-2.0-flash', {})[Symbol.asyncIterator]());
    const calls = r.frames.flatMap((f) => (f.choices ?? []).flatMap((c) => c.delta?.tool_calls ?? []));
    ok('both calls are emitted', calls.length === 2, JSON.stringify(calls.map((c) => c.function?.name)));
    ok('with distinct indices', new Set(calls.map((c) => c.index)).size === 2, JSON.stringify(calls.map((c) => c.index)));
    ok('and distinct ids', new Set(calls.map((c) => c.id)).size === 2, JSON.stringify(calls.map((c) => c.id)));
    ok('arguments stay separate', calls.every((c, i) => String(c.function?.arguments ?? '').includes(i === 0 ? 'a.ts' : 'b.ts')), JSON.stringify(calls.map((c) => c.function?.arguments)));
  }

  console.log('— an unterminated final SSE frame is still parsed —');
  {
    const compat = new OpenAICompatProvider({ platform: 'custom', name: 'custom', baseUrl: 'http://stub/v1' } as never);
    // No trailing newline on the LAST frame: some proxies close the body mid-line.
    stubFetch(sseFrame({ choices: [{ index: 0, delta: { content: 'hi' } }] })
      + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } })}`);
    const r = await collect(compat.streamChatCompletion('k', user, 'm', {})[Symbol.asyncIterator]());
    ok('the tail frame lands a finish_reason', r.finish === 'stop', String(r.finish));
    ok('and its usage survives', r.frames.some((f) => f.usage?.prompt_tokens === 7), JSON.stringify(r.frames.filter((f) => f.usage)));
  }

  console.log('\n' + (bad === 0 ? 'PROVIDER WIRE HOLDS' : `${bad} FAILED`));
  process.exit(bad === 0 ? 0 : 1);
}

void main();
