// File bytes ↔ text for the editing tools. Every mutating tool rewrites the WHOLE file from an
// in-memory string, so the decode must be lossless or the edit silently corrupts every byte it
// did not touch. `new TextDecoder()` (fatal: false) turned each invalid byte into U+FFFD and the
// write then persisted EF BF BD for the entire file — a cp1252/latin-1/UTF-16 file edited on one
// ASCII line came back mojibake everywhere, reported as `Edited <path>.` (audit 2026-12-22).
// The BOM was dropped the same way (a BOM'd .php/.cs file lost it on the first edit).

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

/** Decodes a file the editing tools may rewrite. Returns `{ error }` when re-encoding the text
 *  as UTF-8 would not reproduce the original bytes — the caller must refuse instead of writing. */
export function decodeTextFile(bytes: Uint8Array): { text: string; bom: boolean } | { error: string } {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return { error: 'it is UTF-16 encoded' };
  }
  const bom = bytes.length >= 3 && bytes[0] === UTF8_BOM[0] && bytes[1] === UTF8_BOM[1] && bytes[2] === UTF8_BOM[2];
  const body = bom ? bytes.subarray(3) : bytes;
  try {
    // fatal: true is the whole point — a byte that does not decode is a byte we cannot write back.
    // ignoreBOM: true keeps the decoder from swallowing a BOM we already accounted for.
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body), bom };
  } catch {
    return { error: 'it is not valid UTF-8 (binary, or another encoding)' };
  }
}

/** Re-encodes text for disk, restoring the file's original BOM when it had one. */
export function encodeTextFile(text: string, bom: boolean): Uint8Array {
  const body = new TextEncoder().encode(text);
  if (!bom) return body;
  const out = new Uint8Array(body.length + 3);
  out.set(UTF8_BOM);
  out.set(body, 3);
  return out;
}
