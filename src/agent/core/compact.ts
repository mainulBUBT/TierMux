// In-turn context control: the SDK's pruneMessages behind TierMux's budget, plus tool-output
// aging every step. Two prune tiers: tier 1 drops only re-derivable searches (early blanking
// destroyed tool evidence the model still needed — SIMPLE_CORE_RESET); tier 2 sheds file reads
// too, since a small-window model overflows the provider call otherwise.

import { pruneMessages, type ModelMessage } from 'ai';
import { estimateTokens as estimateTextTokens } from '../budget';

/** Message-level estimate — same 3.3 chars/token heuristic as budget.ts (code/JSON heavy),
 *  plus per-message framing overhead. Single estimator everywhere so step-level aging,
 *  prepareStep compaction, and between-turn condense all trigger off the same numbers. */
/** Chars charged for one inline image/file payload. Counting base64 as text made one screenshot
 *  look like ~25k tokens and fired pruning early; a vision model bills an image at roughly a
 *  thousand tokens. */
const INLINE_FILE_CHARS = 3_300;

export function estimateTokens(messages: ModelMessage[]): number {
  const text = JSON.stringify(messages, (key, value) =>
    key === 'data' && typeof value === 'string' && value.length > INLINE_FILE_CHARS ? 'x'.repeat(INLINE_FILE_CHARS) : value);
  return estimateTextTokens(text) + messages.length * 4;
}

/** Searches: large, noisy, and cheap for the model to re-run if it truly needs them again.
 *  These go first and are the only thing tier 1 touches. */
const REDERIVABLE_TOOLS = ['grep', 'glob', 'listDir', 'webSearch'];

/** Tier 1 — drop stale reasoning plus re-derivable search output, keeping file reads and
 *  edits (the evidence a later step actually reasons over) intact. */
function pruneGentle(messages: ModelMessage[]): ModelMessage[] {
  return pruneMessages({
    messages,
    reasoning: 'before-last-message',
    toolCalls: [{ type: 'before-last-6-messages', tools: REDERIVABLE_TOOLS }],
    emptyMessages: 'remove',
  });
}

/** Tools whose old results tier 2 may drop. The mutators (editFile/writeFile/deleteFile) and
 *  todoWrite/delegateTask/askUser are NOT here: pruneMessages with no `tools` filter removes the
 *  tool-call AND result parts of every tool, so the model forgot which files it had changed. */
const PRUNABLE_TOOLS = ['readFile', 'grep', 'glob', 'listDir', 'webSearch', 'fetchUrl', 'getDiagnostics', 'runCommand'];

/** Tier 2 — every read/search/shell result outside the last few messages goes, file reads
 *  included. Only reached when tier 1 left the transcript still over budget, where the
 *  alternative is not "keep the evidence" but "overflow the provider and lose the whole turn". */
function pruneAggressive(messages: ModelMessage[]): ModelMessage[] {
  return pruneMessages({
    messages,
    reasoning: 'all',
    toolCalls: [{ type: 'before-last-4-messages', tools: PRUNABLE_TOOLS }],
    emptyMessages: 'remove',
  });
}

/** Returns a `prepareStep` override — `{}` leaves the step untouched. The `messages` override
 *  is sticky (carries forward to later steps — verified at ai/dist/index.d.ts:1722-1726), so
 *  one compaction persists for the rest of the turn. */
export function compactIfNeeded(
  messages: ModelMessage[],
  budgetTokens: number,
): { messages?: ModelMessage[] } {
  if (budgetTokens <= 0) return {};
  if (estimateTokens(messages) < budgetTokens * 0.8) return {};

  const gentle = pruneGentle(messages);
  if (estimateTokens(gentle) < budgetTokens * 0.8) return { messages: gentle };

  return { messages: pruneAggressive(gentle) };
}

// ── Tool-output aging — every step, against a budget below compactIfNeeded's. Free gateways do
// not prompt-cache, so a big-window model re-sent every 30k readFile result on each of 15–25
// round trips (10–17s TTFT repros); a fixed keep-count instead made the model forget files it
// was still using (re-read loops, 2026-09-21 / 2026-09-29). Output stays verbatim while the
// transcript fits the budget; past it the OLDEST big results are stubbed first. Stubs name the
// tool + input and say to re-run it. Errors and short outputs stay verbatim.

const AGE_MIN_CHARS = 2_000;

/** Most recent tool messages kept verbatim whatever the budget. 1 → 3 (2026-09-05): with one,
 *  "read A, read B, edit A" had already stubbed A's content by the edit step while
 *  editFile.search must match it byte-for-byte. 3 → 8 (2026-12-12): at 3, exploration turns
 *  stubbed files minutes later and the model paid a re-read round-trip per file. */
const KEEP_RECENT_TOOL_MESSAGES = 8;

/** toolCallId → the ARGUMENTS that produced the result. The args live on the assistant
 *  message's `tool-call` part, not on the tool-result part (reading them there yielded stubs
 *  with no path, 2026-09-04). */
function toolCallInputs(messages: ModelMessage[]): Map<string, unknown> {
  const byId = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const part of m.content as Array<Record<string, unknown>>) {
      if (part.type === 'tool-call' && typeof part.toolCallId === 'string') {
        byId.set(part.toolCallId, part.input);
      }
    }
  }
  return byId;
}

/** One-line summary of a tool call for the stub header: "readFile src/x.ts offset=801 limit=400".
 *  The window matters: a paged read stubbed as a bare path sent the model back to page one. */
function ageInputSummary(toolName: string, input: unknown): string {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const val = [o.path, o.query, o.pattern, o.url, o.task, o.command]
    .map((v) => (Array.isArray(v) ? v.join(',') : typeof v === 'string' ? v : ''))
    .find(Boolean) || '';
  const clipped = val.replace(/\s+/g, ' ').slice(0, 60);
  const window = [
    typeof o.offset === 'number' ? `offset=${o.offset}` : '',
    typeof o.limit === 'number' ? `limit=${o.limit}` : '',
  ].filter(Boolean).join(' ');
  return [toolName, clipped, window].filter(Boolean).join(' ');
}

/** Text of a tool-result output when it is plain text (string return / {type:'text'}).
 *  `{type:'json'}` outputs are deliberately NOT aged: every v3 tool returns
 *  `string | { error }`, so a json output IS an error payload — the recovery path, which
 *  the module contract above keeps verbatim. */
function ageOutputText(output: unknown): string | undefined {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object'
    && (output as { type?: unknown }).type === 'text'
    && typeof (output as { value?: unknown }).value === 'string') {
    return (output as { value: string }).value;
  }
  return undefined;
}

export interface AgeToolOutputsResult {
  messages?: ModelMessage[];
  /** Chars of earlier tool output elided this pass — diag-visible so the saving is measurable. */
  stubbedChars: number;
}

/** delegateTask's report is the sub-agent's whole synthesis — stubbing it discards the only
 *  thing the delegation produced, and a re-run means paying for the whole investigation again. */
const AGE_EXEMPT_TOOLS = new Set(['delegateTask']);

/** `budgetTokens` 0 stubs every big result outside the recent window; above 0, only as many of
 *  the oldest as it takes to bring the transcript under the budget. */
export function ageToolOutputs(messages: ModelMessage[], minChars = AGE_MIN_CHARS, keepRecent = KEEP_RECENT_TOOL_MESSAGES, budgetTokens = 0): AgeToolOutputsResult {
  // The most recent `keepRecent` tool messages are the steps the model is still
  // working from — kept verbatim, parts and all. Everything before the oldest of them is fair
  // game. Walking backwards means the boundary is the OLDEST kept message's index.
  const recent: number[] = [];
  for (let i = messages.length - 1; i >= 0 && recent.length < keepRecent; i--) {
    if (messages[i].role === 'tool') recent.push(i);
  }
  const keepFrom = recent.length ? recent[recent.length - 1] : -1;
  if (keepFrom <= 0) return { stubbedChars: 0 };
  let over = budgetTokens > 0 ? estimateTokens(messages) - budgetTokens : Infinity;
  if (over <= 0) return { stubbedChars: 0 };

  const inputById = toolCallInputs(messages);
  let stubbedChars = 0;
  let changed = false;
  const out = messages.map((m, i) => {
    if (over <= 0 || i >= keepFrom || m.role !== 'tool' || !Array.isArray(m.content)) return m;
    let touched = false;
    const content = (m.content as Array<Record<string, unknown>>).map((part) => {
      if (over <= 0 || part.type !== 'tool-result' || AGE_EXEMPT_TOOLS.has(String(part.toolName))) return part;
      const text = ageOutputText(part.output);
      if (text == null || text.length < minChars) return part;
      changed = true;
      stubbedChars += text.length;
      touched = true;
      const input = inputById.get(String(part.toolCallId ?? ''));
      const stub = `[${ageInputSummary(String(part.toolName ?? 'tool'), input)} — ${(text.length).toLocaleString()} chars / ${text.split('\n').length} lines returned in an earlier step; output elided to keep the prompt small. Work from this summary if it suffices; re-run narrower only for exact bytes still needed — never the same whole read again.]`;
      over -= estimateTextTokens(text) - estimateTextTokens(stub);
      return { ...part, output: { type: 'text', value: stub } };
    });
    return touched ? ({ ...m, content } as ModelMessage) : m;
  });
  return changed ? { messages: out, stubbedChars } : { stubbedChars: 0 };
}
