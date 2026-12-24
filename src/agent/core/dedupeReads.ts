// Read dedupe shared by the main engine and sub-agents: an identical read-only call returns the
// earlier result instead of re-running. Loop decisions (counts/limits/stop) live in ONE place —
// LoopMonitor — never in this cache wrapper or in engine.ts separately.

import { statSync } from 'fs';
import type { ToolSet } from 'ai';
import { READ_ONLY_TOOLS } from './tools/v3';
import { resolveReadablePath } from './tools/resolvePath';
import { isReadOnlyCommand } from '../../edits/commandClassify';
import type { LoopMonitor } from './loopMonitor';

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

function normRel(v: unknown): string {
  return typeof v === 'string' ? v.replace(/\\/g, '/').replace(/^\.\//, '').trim() || '.' : '';
}

/** Collapse whitespace runs in a shell command ONLY outside quotes. `echo "a  b"` and `echo "a b"`
 *  are different commands — collapsing inside the quotes made them share one cache entry and
 *  served the first one's output for the second (QA 2026-12-24). Single/double quotes and
 *  backslash escapes are tracked; nothing is re-quoted, only runs of unquoted whitespace become
 *  one space (and the ends are trimmed). */
function normalizeCommand(cmd: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  let i = 0;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) { out += cmd[i + 1]; i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; i++; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { out += ch + cmd[i + 1]; i += 2; continue; }
    if (/\s/.test(ch)) {
      let j = i;
      while (j < cmd.length && /\s/.test(cmd[j])) j++;
      out += ' ';
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

/** Tools that are in READ_ONLY_TOOLS (so the permission policy auto-approves them) but are NOT
 *  reads: they report progress, ask the user, hand back a plan, load a skill, observe a task, or
 *  spawn a sub-agent. Caching them is wrong (a `todoWrite` served from cache never reaches the
 *  host; a `delegateTask` served from cache reuses a stale sub-agent summary), and counting them
 *  as repeat reads marked a turn stuck for writing the same todo list four times (QA 2026-12-24).
 *  They pass straight through: no cache, no repeat-read count, and — because they cannot mutate a
 *  file — they do not reset the read counts either. */
const CONTROL_TOOLS = new Set([
  'todoWrite', 'showTodo', 'askUser', 'exitPlanMode', 'skill', 'taskOutput', 'browserVerify', 'delegateTask',
]);

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Canonical key for a read-only call so trivially different spellings of the SAME read share
 *  one entry: readFile defaults are offset=1, limit=800 (readFile.ts), path may be a string or a
 *  1-element array or './x', and grep ignores `context` when `filesOnly` is set. Without this a
 *  model alternating `{path}` and `{path, offset:1}` re-ran the same disk read forever and never
 *  even incremented its repeat counter (audit 2026-12-24). */
export function canonicalToolSig(name: string, input: unknown): string {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (name === 'readFile') {
    const raw = Array.isArray(o.path) ? o.path : [o.path];
    const paths = raw.map(normRel).filter(Boolean).sort();
    const offset = typeof o.offset === 'number' && o.offset > 0 ? Math.floor(o.offset) : 1;
    const limit = typeof o.limit === 'number' && o.limit > 0 ? Math.floor(o.limit) : 800;
    return `readFile:${stableJson({ paths, offset, limit })}`;
  }
  if (name === 'grep') {
    return `grep:${stableJson({
      pattern: o.pattern,
      path: o.path ? normRel(o.path) : undefined,
      glob: o.glob,
      context: o.filesOnly || !o.context ? undefined : o.context,
      filesOnly: o.filesOnly || undefined,
      ignoreCase: o.ignoreCase || undefined,
      fixedString: o.fixedString || undefined,
      includeIgnored: o.includeIgnored || undefined,
    })}`;
  }
  if (name === 'runCommand') {
    const cmd = typeof o.command === 'string' ? normalizeCommand(o.command) : o.command;
    return `runCommand:${stableJson({ command: cmd, cwd: o.cwd ? normRel(o.cwd) : undefined })}`;
  }
  const clean = { ...o };
  if ('path' in clean) clean.path = clean.path ? normRel(clean.path) : undefined;
  return `${name}:${stableJson(clean)}`;
}

/** Read-only tools wrapped so an identical call returns the earlier result instead of re-running,
 *  and every call reports to `monitor` (the single loop guard). A read is a repeat only while
 *  NOTHING has changed: any non-read tool clears the cache, because re-reading a file the turn
 *  just edited is the opposite of a loop. `persistent` (session-scoped, host-owned) carries
 *  readFile results across turns, served only while size+mtime prove the file untouched. */
export function dedupeReads(tools: ToolSet, monitor: LoopMonitor, persistent?: Map<string, { result: string; stamps: string }>): ToolSet {
  const seen = new Map<string, { result: unknown }>();
  /** Canonical signature → the in-flight execution of the FIRST caller. A step that issues the
   *  same read twice in parallel (two identical readFile calls in one tool block) used to run the
   *  underlying tool twice and count twice, with the second result NOT carrying the "Identical …
   *  call #N" note — the second caller missed `seen` because the first had not finished yet
   *  (QA 2026-12-24). The second caller awaits the same promise and gets the note. */
  const inflight = new Map<string, Promise<unknown>>();
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const exec = (t as { execute?: (input: unknown, o: unknown) => Promise<unknown> }).execute;
    if (!exec) { out[name] = t; continue; }
    // Control tools are never cached and never counted (see CONTROL_TOOLS).
    if (CONTROL_TOOLS.has(name)) { out[name] = t; continue; }
    if (!READ_ONLY_TOOLS.has(name)) {
      out[name] = {
        ...t,
        execute: async (input: unknown, o: unknown) => {
          const isReadOnlyCmd = name === 'runCommand' && !clearsCacheOnRun(name, input);
          if (isReadOnlyCmd) {
            const sig = canonicalToolSig(name, input);
            const count = monitor.noteReadCall(sig);
            const prior = seen.get(sig);
            if (prior) {
              const note = `[Identical ${name} call #${count} this turn — served from this turn's cache, not re-run.]`;
              return typeof prior.result === 'string' ? `${note}\n${prior.result}` : prior.result;
            }
            const pending = inflight.get(sig);
            if (pending) {
              const result = await pending;
              const note = `[Identical ${name} call #${count} this turn — served from this turn's cache, not re-run.]`;
              return typeof result === 'string' ? `${note}\n${result}` : result;
            }
            const p = (async () => {
              try { return await exec(input, o); } finally { inflight.delete(sig); }
            })();
            inflight.set(sig, p);
            const result = await p;
            seen.set(sig, { result });
            return result;
          }
          // Not provably read-only: never serve from cache (it may have mutated files), but still
          // report to the single monitor so repeats cannot hide behind `$` or cache clears.
          if (name === 'runCommand') monitor.noteUncachedCommand(canonicalToolSig(name, input));
          else monitor.noteNonCommandTool();
          try {
            return await exec(input, o);
          } finally {
            if (clearsCacheOnRun(name, input)) {
              seen.clear();
              persistent?.clear();
              if (name === 'runCommand') monitor.noteCacheCleared();
            }
          }
        },
      } as ToolSet[string];
      continue;
    }
    out[name] = {
      ...t,
      execute: async (input: unknown, o: unknown) => {
        const sig = canonicalToolSig(name, input);
        const count = monitor.noteReadCall(sig);
        const prior = seen.get(sig);
        if (prior) {
          // The content comes back EVERY time, not just on the second copy. ageToolOutputs elides
          // an older tool result with "Re-run the tool … to see it again", so withholding it here
          // told the model to re-run and then refused to answer — it went blind on a file it had
          // read and looped until the stuck guard cut the turn (live repro 2026-09-16).
          const note = `[Identical ${name} call #${count} this turn — served from this turn's cache, not re-run.]`;
          return typeof prior.result === 'string' ? `${note}\n${prior.result}` : prior.result;
        }
        // Cross-turn: same read in an earlier turn, file untouched since (size+mtime) — serve it.
        if (name === 'readFile' && persistent) {
          const hit = persistent.get(sig);
          if (hit) {
            if (readStamps(input) === hit.stamps) {
              seen.set(sig, { result: hit.result });
              return `[Served from this session's earlier readFile — file unchanged (size+mtime verified), not re-read.]\n${hit.result}`;
            }
            persistent.delete(sig);
          }
        }
        // Same-step duplicate: the first caller is still running — share its result.
        const pending = inflight.get(sig);
        if (pending) {
          const result = await pending;
          const note = `[Identical ${name} call #${count} this turn — served from this turn's cache, not re-run.]`;
          return typeof result === 'string' ? `${note}\n${result}` : result;
        }
        const p = (async () => {
          try { return await exec(input, o); } finally { inflight.delete(sig); }
        })();
        inflight.set(sig, p);
        const result = await p;
        seen.set(sig, { result });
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
