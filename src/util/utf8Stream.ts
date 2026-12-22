import { StringDecoder } from 'string_decoder';

/** A per-stream UTF-8 decoder.
 *
 *  `chunk.toString()` on a child process's output is LOSSY: Node splits stdout at arbitrary byte
 *  boundaries, so any multi-byte character that straddles two chunks is decoded as two broken
 *  halves and surfaces as U+FFFD. Prose and non-ASCII paths in tool output came out with black
 *  diamonds (audit 2026-12-22). StringDecoder holds the trailing partial bytes until the next
 *  chunk completes them. One instance per stream — it is stateful. */
export interface Utf8Stream {
  /** Decode one chunk (or pass through a chunk that is already text). */
  write(chunk: Uint8Array | string): string;
  /** Flush a trailing incomplete sequence (call when the stream closes). */
  end(): string;
}

export function utf8Stream(): Utf8Stream {
  const decoder = new StringDecoder('utf8');
  return {
    write(chunk: Uint8Array | string): string {
      return typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
    },
    end(): string {
      return decoder.end();
    },
  };
}

/** Whole-buffer convenience for tests and one-shot callers. */
export function decodeUtf8Chunks(chunks: ReadonlyArray<Uint8Array | string>): string {
  const stream = utf8Stream();
  let out = '';
  for (const chunk of chunks) out += stream.write(chunk);
  return out + stream.end();
}
