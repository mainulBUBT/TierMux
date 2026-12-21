// Read dedupe shared by the main engine and sub-agents: an identical read-only call returns the
// earlier result instead of re-running. Wire-level (same name, same input bytes) — never a
// judgment about what the model should do. Extracted from engine.ts so runSubagent (which the
// engine imports) can wrap its toolset the same way without a circular import.

import { statSync } from 'fs';
import type { ToolSet } from 'ai';
import { READ_ONLY_TOOLS } from './tools/v3';
import { resolveReadablePath } from './tools/resolvePath';
import { isReadOnlyCommand } from '../../edits/commandClassify';

/** size+mtime per input path, or undefined when any stat fails (never serve unverified).
 *  Resolved through resolveReadablePath (the same containment readFile uses) — the earlier
 *  version statted `peekWorkspaceRoot() ?? ''`, which outside the e2e ALS override resolved
 *  against the extension host's cwd, so the cross-turn cache silently never hit in production. */
function readStamps(input: unknown): string | undefined {
  const p = (input as { path?: unknown } | null)?.path;
  const paths = typeof p === 'string' ? [p] : Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : [];
  if (!paths.length) return undefined;
  const parts: string[] = [];
  for (const rel of paths) {
    try {
      const st = statSync(resolveReadablePath(rel).fsPath);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch { return undefined; }
  }
  return parts.join('|');
}

/** A mutating call between two identical reads means the second read is not a repeat — it is the
 *  point. A classifier-read-only command (`git log`, `npm test` shape) cannot have changed a
 *  file, so it must not bust the cache and force a re-read round-trip (user report 2026-12-13:
 *  "bar bar ney", loops re-reading after harmless commands). Anything the classifier cannot prove
 *  read-only still clears, exactly as before. */
function clearsCacheOnRun(name: string, input: unknown): boolean {
  if (name !== 'runCommand') return true;
  const command = (input as { command?: unknown } | null)?.command;
  return !(typeof command === 'string' && isReadOnlyCommand(command));
}

/** Read-only tools wrapped so an identical call returns the earlier result instead of re-running.
 *  A read is a repeat only while NOTHING has changed: any non-read tool clears the cache, because
 *  re-reading a file the turn just edited is the opposite of a loop. Without that, a read after an
 *  edit was answered with the model's own pre-edit content plus "the result is unchanged" — so the
 *  edit looked reverted and the model redid it (live repro 2026-09-16: a blade fix that "undid"
 *  itself for 24 minutes). `persistent` (session-scoped, host-owned) carries readFile results
 *  across turns, served only while size+mtime prove the file untouched. */
export function dedupeReads(tools: ToolSet, onRepeat: (signature: string, count: number) => void, persistent?: Map<string, { result: string; stamps: string }>): ToolSet {
  const seen = new Map<string, { result: unknown; count: number }>();
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const exec = (t as { execute?: (input: unknown, o: unknown) => Promise<unknown> }).execute;
    if (!exec) { out[name] = t; continue; }
    if (!READ_ONLY_TOOLS.has(name)) {
      out[name] = {
        ...t,
        execute: async (input: unknown, o: unknown) => {
          const isReadOnlyCmd = name === 'runCommand' && !clearsCacheOnRun(name, input);
          if (isReadOnlyCmd) {
            const sig = `${name}:${JSON.stringify(input ?? null)}`;
            const prior = seen.get(sig);
            if (prior) {
              prior.count++;
              onRepeat(sig, prior.count);
              const note = `[Identical ${name} call #${prior.count} this turn — served from this turn's cache, not re-run.]`;
              return typeof prior.result === 'string' ? `${note}\n${prior.result}` : prior.result;
            }
            const result = await exec(input, o);
            seen.set(sig, { result, count: 1 });
            return result;
          }
          try { return await exec(input, o); } finally {
            if (clearsCacheOnRun(name, input)) { seen.clear(); persistent?.clear(); }
          }
        },
      } as ToolSet[string];
      continue;
    }
    out[name] = {
      ...t,
      execute: async (input: unknown, o: unknown) => {
        const sig = `${name}:${JSON.stringify(input ?? null)}`;
        const prior = seen.get(sig);
        if (prior) {
          prior.count++;
          onRepeat(sig, prior.count);
          // The content comes back EVERY time, not just on the second copy. ageToolOutputs elides
          // an older tool result with "Re-run the tool … to see it again", so withholding it here
          // told the model to re-run and then refused to answer — it went blind on a file it had
          // read and looped until the stuck guard cut the turn (live repro 2026-09-16).
          const note = `[Identical ${name} call #${prior.count} this turn — served from this turn's cache, not re-run.]`;
          return typeof prior.result === 'string' ? `${note}\n${prior.result}` : prior.result;
        }
        // Cross-turn: same read in an earlier turn, file untouched since (size+mtime) — serve it.
        if (name === 'readFile' && persistent) {
          const hit = persistent.get(sig);
          if (hit) {
            if (readStamps(input) === hit.stamps) {
              seen.set(sig, { result: hit.result, count: 1 });
              return `[Served from this session's earlier readFile — file unchanged (size+mtime verified), not re-read.]\n${hit.result}`;
            }
            persistent.delete(sig);
          }
        }
        const result = await exec(input, o);
        seen.set(sig, { result, count: 1 });
        if (name === 'readFile' && persistent && typeof result === 'string' && result.length <= 100_000) {
          const stamps = readStamps(input);
          if (stamps) {
            persistent.set(sig, { result, stamps });
            while (persistent.size > 128) persistent.delete(persistent.keys().next().value as string);
          }
        }
        return result;
      },
    } as ToolSet[string];
  }
  return out;
}
