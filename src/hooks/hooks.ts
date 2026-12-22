// Lifecycle hooks — deterministic user/project automation fired on tool events
// (docs/HOOKS_DESIGN_2026-12-02.md). MVP surface: PreToolUse (may deny — the reason becomes the
// tool result the model reads, same channel a permission denial uses), PostToolUse (observe
// only), SessionStart. Config: `.tiermux/hooks.json` (project, consent-gated) + the
// `tiermux.agent.hooks` setting (user, always trusted). Commands run through runShell at the
// workspace root with the event payload as JSON on stdin; exit 0 = ok, exit 2 = block
// (PreToolUse only), anything else = a non-blocking warning. A hook can delay a turn by its
// timeout, never lose it — same best-effort rule as the audit gate.
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import type { ToolSet } from 'ai';
import { runShell } from '../agent/core/tools/shell';
import { effectiveRootUri } from '../agent/core/tools/workspaceRoot';
import { diagLog } from '../util/diag';

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'SessionStart';

export interface HookSpec {
  event: HookEvent;
  /** Tool-name glob (`Write`, `runCommand`, `mcp__*`, `*`); absent = every tool. Tool events only. */
  matcher?: string;
  command: string;
  /** Per-hook cap, default 10s, hard ceiling 60s. */
  timeoutMs?: number;
}

const EVENTS = new Set<HookEvent>(['PreToolUse', 'PostToolUse', 'SessionStart']);
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
/** stdin payload cap — a writeFile input can carry a whole file; the hook needs the shape, not the body. */
const PAYLOAD_CHARS = 8_000;

function parseHookList(raw: unknown): HookSpec[] {
  const list = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return undefined; } })() : raw;
  if (!Array.isArray(list)) return [];
  const out: HookSpec[] = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const o = e as Record<string, unknown>;
    if (typeof o.command !== 'string' || !o.command.trim()) continue;
    if (typeof o.event !== 'string' || !EVENTS.has(o.event as HookEvent)) continue;
    out.push({
      event: o.event as HookEvent,
      command: o.command.trim(),
      ...(typeof o.matcher === 'string' && o.matcher.trim() ? { matcher: o.matcher.trim() } : {}),
      ...(typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? { timeoutMs: Math.min(o.timeoutMs, MAX_TIMEOUT_MS) } : {}),
    });
  }
  return out;
}

/** `.tiermux/hooks.json` — tolerant parse; a malformed file yields no hooks, never a throw. */
export function loadProjectHooks(root: string): { hooks: HookSpec[]; hash?: string } {
  const file = path.join(root, '.tiermux', 'hooks.json');
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { hooks: [] }; }
  return { hooks: parseHookList(raw), hash: crypto.createHash('sha1').update(raw).digest('hex') };
}

/** `tiermux.agent.hooks` — same entry shape, user scope (always trusted, no consent). */
export function loadUserHooks(): HookSpec[] {
  const v = vscode.workspace.getConfiguration('tiermux.agent').get<unknown>('hooks');
  return parseHookList(v);
}

/** Everything that may fire this turn: user hooks always; project hooks only when the host's
 *  consent check has approved THIS file's hash (workspaceState, per-workspace). */
export function loadApprovedHooks(opts: { projectApproved?: boolean } = {}): HookSpec[] {
  const root = (() => { try { return effectiveRootUri().fsPath; } catch { return undefined; } })();
  const user = loadUserHooks();
  if (!root || !opts.projectApproved) return user;
  return [...loadProjectHooks(root).hooks, ...user];
}

/** sha1 of the project's hooks.json for the consent comparison — undefined when absent. */
export function projectHooksHash(root: string): string | undefined {
  return loadProjectHooks(root).hash;
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${esc}$`);
}

export function hookMatches(spec: HookSpec, toolName: string): boolean {
  if (spec.event === 'SessionStart') return true;
  if (!spec.matcher) return true;
  try { return globToRegExp(spec.matcher).test(toolName); } catch { return false; }
}

interface HookPayload {
  event: HookEvent;
  tool?: string;
  input?: unknown;
  /** PostToolUse only: the tool's result, JSON-capped. */
  output?: unknown;
  sessionId?: string;
  cwd?: string;
}

interface HookRun {
  ok: boolean;
  /** exit 2 on PreToolUse = the block reason (stderr preferred, stdout fallback). */
  block?: string;
  output: string;
}

async function runHook(spec: HookSpec, payload: HookPayload, signal?: AbortSignal): Promise<HookRun> {
  const cwd = (() => { try { return effectiveRootUri().fsPath; } catch { return process.cwd(); } })();
  let input = JSON.stringify(payload);
  if (input.length > PAYLOAD_CHARS) {
    // Slicing the serialized payload mid-structure would hand the hook INVALID JSON on stdin —
    // drop the bulky field instead so `jq`/JSON.parse always works.
    input = JSON.stringify({ ...payload, input: '[truncated]' });
  }
  const res = await runShell(spec.command, {
    cwd, timeoutMs: spec.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal, input,
  });
  const body = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  if (res.error || res.exitCode === null) return { ok: false, output: res.error ?? body };
  if (res.exitCode === 2) {
    return { ok: false, block: (res.stderr || res.stdout || 'blocked by hook').trim().slice(0, 2_000), output: body };
  }
  return { ok: res.exitCode === 0, output: body };
}

export interface HookRunner {
  /** Deny reason when a PreToolUse hook blocks, else undefined. */
  preToolUse: (toolName: string, input: unknown) => Promise<string | undefined>;
  /** Observe-only: non-zero exits surface as warnings, never block or alter the result. */
  postToolUse: (toolName: string, input: unknown, result: unknown) => Promise<void>;
  /** SessionStart hooks — returns notice lines for the host to surface. */
  sessionStart: () => Promise<string[]>;
}

/** Build the runner for one turn, or undefined when hooks are off/empty/unapproved.
 *  `commandApproval: 'never'` disables the whole surface — hooks ARE shell commands. */
export function createHookRunner(opts: {
  hooks: HookSpec[];
  sessionId?: string;
  signal?: AbortSignal;
  onWarning?: (message: string) => void;
}): HookRunner | undefined {
  if (!opts.hooks.length) return undefined;
  if (vscode.workspace.getConfiguration('tiermux.agent').get<string>('commandApproval', 'always') === 'never') {
    diagLog('hooks.disabled', 'commandApproval = "never" — hooks off');
    return undefined;
  }
  const cwd = (() => { try { return effectiveRootUri().fsPath; } catch { return process.cwd(); } })();
  const payload = (event: HookEvent, extra: Partial<HookPayload> = {}): HookPayload => ({
    event, sessionId: opts.sessionId, cwd, ...extra,
  });
  const fire = async (spec: HookSpec, p: HookPayload): Promise<HookRun> => {
    try {
      const r = await runHook(spec, p, opts.signal);
      diagLog(`hooks.${spec.event.toLowerCase()}`,
        `${spec.command.slice(0, 60)} → ${r.ok ? 'ok' : r.block ? 'BLOCK' : 'error'}${r.output ? ` (${r.output.slice(0, 80)})` : ''}`);
      return r;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      diagLog(`hooks.${spec.event.toLowerCase()}`, `threw: ${msg}`);
      return { ok: false, output: msg };
    }
  };
  const forEvent = (event: HookEvent, toolName?: string) =>
    opts.hooks.filter((h) => h.event === event && (!toolName || hookMatches(h, toolName)));
  // A stopped turn must not keep spawning hook shells, and each aborted one used to surface as a
  // "Hook failed" warning — one per hook per tool call during the abort (audit 2026-12-22).
  const aborted = (): boolean => opts.signal?.aborted === true;

  return {
    async preToolUse(toolName, input) {
      if (aborted()) return undefined;
      for (const spec of forEvent('PreToolUse', toolName)) {
        const r = await fire(spec, payload('PreToolUse', { tool: toolName, input }));
        if (aborted()) return undefined; // the turn stopped while the hook ran — nothing to report
        if (r.block !== undefined) return `Blocked by hook \`${spec.command}\`: ${r.block}`;
        if (!r.ok) opts.onWarning?.(`Hook failed (${spec.command.slice(0, 60)}): ${r.output.slice(0, 200)}`);
      }
      return undefined;
    },
    async postToolUse(toolName, input, result) {
      // The payload carries the tool's output shape, capped — a hook auditing results needs
      // them, but a 100KB readFile dump is not a hook's business.
      let out: unknown = result;
      try {
        const s = JSON.stringify(result);
        if (s && s.length > PAYLOAD_CHARS) out = `${s.slice(0, PAYLOAD_CHARS)}…[truncated]`;
      } catch { /* unserializable — send nothing */ out = undefined; }
      if (aborted()) return;
      for (const spec of forEvent('PostToolUse', toolName)) {
        const r = await fire(spec, payload('PostToolUse', { tool: toolName, input, output: out }));
        if (!r.ok) opts.onWarning?.(`PostToolUse hook failed (${spec.command.slice(0, 60)}): ${r.output.slice(0, 200)}`);
      }
    },
    async sessionStart() {
      const notices: string[] = [];
      if (aborted()) return notices;
      for (const spec of forEvent('SessionStart')) {
        const r = await fire(spec, payload('SessionStart'));
        const line = r.output.trim();
        if (line) notices.push(`SessionStart hook \`${spec.command}\`: ${line.slice(0, 500)}`);
        else if (!r.ok) notices.push(`SessionStart hook \`${spec.command}\` failed: ${(r.output || 'no output').slice(0, 200)}`);
      }
      return notices;
    },
  };
}

/** Wrap a built ToolSet so every execute passes through the runner: PreToolUse may return a
 *  deny (an `{ error }` tool result — the same channel permission denials use), PostToolUse
 *  observes after success. Wraps OUTSIDE dedupeReads at the call site so a hook-denied call is
 *  never served from the read cache. */
export function withToolHooks(tools: ToolSet, runner: HookRunner): ToolSet {
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const exec = (t as { execute?: (input: unknown, o: unknown) => Promise<unknown> }).execute;
    if (!exec) { out[name] = t; continue; }
    out[name] = {
      ...t,
      execute: async (input: unknown, o: unknown) => {
        const deny = await runner.preToolUse(name, input);
        if (deny) {
          diagLog('hooks.preToolUse', `${name} DENIED — ${deny.slice(0, 120)}`);
          return { error: deny };
        }
        const result = await exec(input, o);
        await runner.postToolUse(name, input, result).catch(() => {});
        return result;
      },
    } as ToolSet[string];
  }
  return out;
}
