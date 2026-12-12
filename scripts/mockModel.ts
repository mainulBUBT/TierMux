// Scripted LanguageModelV4 for the e2e suites (moved here from the deleted POC, 2026-09-05). The
// script is a FIFO: each doStream/doGenerate pops the next response — plain text, native tool
// calls (args as an object), a raw/malformed input string (InvalidToolInputError), an unknown tool
// name (NoSuchToolError), or `hang` to emulate a stalled provider for abort tests.

import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';

/** One scripted model response. Exactly one shape applies. */
export interface MockResponse {
  /** Final-answer prose (finish_reason "stop"). */
  text?: string;
  /** Reasoning emitted BEFORE any text/tool calls (reasoning-start/delta/end parts). */
  reasoning?: string;
  /** Reasoning emitted as MULTIPLE deltas (reasoning-start, N× reasoning-delta, reasoning-end) —
   *  lets a scenario assert INCREMENTAL delivery (onReasoning called >1 time). */
  reasoningDeltas?: string[];
  /** Native tool calls. `input` is an object (serialized) or a raw string passed through
   *  verbatim — a deliberately malformed string exercises the repair path. */
  toolCalls?: Array<{ toolCallId?: string; toolName: string; input: unknown }>;
  /** Fail the call outright (provider error). */
  error?: Error;
  /** Emit `text` (if any), then stall until the abort signal fires. */
  hang?: boolean;
  /** Emit stream-start, then park before any output chunk until aborted (TTFT window). */
  hold?: boolean;
  /** Override the text-only finish reason (default 'stop'). 'length' scripts an output-budget
   *  cut mid-generation — drives the engine's length-continuation guard (engine.ts).
   *  'interrupted' scripts a stream that ended WITHOUT a completion signal (ai >= 7.0.149): the
   *  text or tool calls arrive, then the connection closes before the finish frame. */
  finish?: 'stop' | 'length' | 'interrupted';
}

function toV4Usage(inTok = 10, outTok = 5): LanguageModelV4Usage {
  return {
    inputTokens: { total: inTok, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: outTok, text: undefined, reasoning: undefined },
  };
}

/** Wire-format input: objects are serialized, strings pass through (malformed stays malformed). */
function wireInput(input: unknown): string {
  return typeof input === 'string' ? input : JSON.stringify(input);
}

export interface ScriptedModel extends LanguageModelV4 {
  /** Every call's full prompt (for assertions about what the model SAW), the tool names it was
   *  offered, and the toolChoice it was sent — the last one lets a scenario assert that the
   *  engine FORCED a specific tool for that call (plan-gap continuation, engine.ts). */
  readonly calls: Array<{ messages: unknown[]; tools: string[]; toolChoice?: unknown }>;
  /** True while a `hold` response is parked before its first output chunk. */
  readonly held: boolean;
}

export function createMockModel(script: MockResponse[], label = 'mock'): ScriptedModel {
  let cursor = 0;
  let heldFlag = false;
  const calls: ScriptedModel['calls'] = [];
  const next = (): MockResponse => {
    if (cursor >= script.length) throw new Error(`[${label}] script exhausted after ${script.length} responses`);
    return script[cursor++];
  };

  const textParts = (id: string, text: string): LanguageModelV4StreamPart[] => [
    { type: 'text-start', id },
    { type: 'text-delta', id, delta: text },
    { type: 'text-end', id },
  ];

  const toolCallParts = (tcs: NonNullable<MockResponse['toolCalls']>): LanguageModelV4StreamPart[] => {
    const out: LanguageModelV4StreamPart[] = [];
    for (let i = 0; i < tcs.length; i++) {
      const tc = tcs[i];
      const id = tc.toolCallId ?? `call-${cursor}-${i}`;
      const input = wireInput(tc.input);
      out.push({ type: 'tool-input-start', id, toolName: tc.toolName });
      out.push({ type: 'tool-input-delta', id, delta: input });
      out.push({ type: 'tool-input-end', id });
      out.push({ type: 'tool-call', toolCallId: id, toolName: tc.toolName, input });
    }
    return out;
  };

  return {
    specificationVersion: 'v4',
    provider: 'tiermux-poc',
    modelId: label,
    supportedUrls: {},
    calls,
    get held() { return heldFlag; },

    async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
      calls.push({ messages: options.prompt, tools: (options.tools ?? []).map((t) => t.name), toolChoice: options.toolChoice });
      const step = next();
      if (step.error) throw step.error;
      const content: LanguageModelV4GenerateResult['content'] = [];
      if (step.text !== undefined) content.push({ type: 'text', text: step.text });
      for (const tc of step.toolCalls ?? []) {
        content.push({ type: 'tool-call', toolCallId: tc.toolCallId ?? `call-${cursor}`, toolName: tc.toolName, input: wireInput(tc.input), providerExecuted: false });
      }
      const hasCalls = (step.toolCalls ?? []).length > 0;
      const unified = hasCalls ? 'tool-calls' : (step.finish ?? 'stop');
      return {
        content,
        finishReason: { unified, raw: hasCalls ? 'tool_calls' : unified },
        usage: toV4Usage(),
        warnings: [],
      };
    },

    async doStream(options: LanguageModelV4CallOptions): Promise<{ stream: ReadableStream<LanguageModelV4StreamPart> }> {
      calls.push({ messages: options.prompt, tools: (options.tools ?? []).map((t) => t.name), toolChoice: options.toolChoice });
      const step = next();

      let controller!: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
      const stream = new ReadableStream<LanguageModelV4StreamPart>({ start(c) { controller = c; } });

      const finish = (unified: 'stop' | 'tool-calls' | 'error' | 'length' | 'interrupted' = 'stop') => {
        controller.enqueue({
          type: 'finish',
          finishReason: { unified, raw: unified },
          usage: toV4Usage(),
        });
        controller.close();
      };

      if (step.error) {
        controller.error(step.error);
        return { stream };
      }

      controller.enqueue({ type: 'stream-start', warnings: [] });
      if (step.hold) {
        heldFlag = true;
        const signal = options.abortSignal;
        await new Promise<void>((resolve) => {
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        heldFlag = false;
        if (signal?.aborted) {
          controller.error(new DOMException('Aborted', 'AbortError'));
          return { stream };
        }
      }
      const textId = 'text-0';
      const tcs = step.toolCalls ?? [];

      // Reasoning (if scripted) always precedes text/tool calls — the provider-side order
      // reasoning models actually produce, so downstream ordering assertions are meaningful.
      if (step.reasoning) {
        const rid = 'reasoning-0';
        controller.enqueue({ type: 'reasoning-start', id: rid });
        controller.enqueue({ type: 'reasoning-delta', id: rid, delta: step.reasoning });
        controller.enqueue({ type: 'reasoning-end', id: rid });
      }

      // Multi-delta reasoning — same shape, N deltas, so scenarios can assert INCREMENTAL
      // reasoning delivery (onReasoning fired once per delta, not once per turn).
      if (step.reasoningDeltas?.length) {
        const rid = 'reasoning-deltas';
        controller.enqueue({ type: 'reasoning-start', id: rid });
        for (const delta of step.reasoningDeltas) controller.enqueue({ type: 'reasoning-delta', id: rid, delta });
        controller.enqueue({ type: 'reasoning-end', id: rid });
      }

      if (tcs.length > 0) {
        // Text (if any) closes before the tool calls; tool calls end the response.
        if (step.text) for (const p of textParts(textId, step.text)) controller.enqueue(p);
        for (const p of toolCallParts(tcs)) controller.enqueue(p);
        // An interrupted tool step: the calls streamed, the completion signal never did.
        finish(step.finish === 'interrupted' ? 'interrupted' : 'tool-calls');
        return { stream };
      }

      if (step.hang) {
        if (step.text) for (const p of textParts(textId, step.text)) controller.enqueue(p);
        const signal = options.abortSignal;
        if (signal?.aborted) {
          controller.error(new DOMException('Aborted', 'AbortError'));
          return { stream };
        }
        const onAbort = () => controller.error(new DOMException('Aborted', 'AbortError'));
        signal?.addEventListener('abort', onAbort, { once: true });
        // No finish — the stream stays open until aborted.
        return { stream };
      }

      if (step.text) for (const p of textParts(textId, step.text)) controller.enqueue(p);
      finish(step.finish === 'length' ? 'length' : step.finish === 'interrupted' ? 'interrupted' : 'stop');
      return { stream };
    },
  };
}
