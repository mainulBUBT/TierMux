// runCommand — the toolApproval policy decides IF a command runs; this tool only runs it and
// reports. Exit code is always reported so a failing test/build never looks like success.
// `background: true` hands the process to the task registry and returns immediately — same
// approval path (the policy reads the command from the input, the flag changes only WHERE the
// process lives), because a dev server should not cost the turn its whole timeout.

import { tool } from 'ai';
import { z } from 'zod';
import { capToolOutput } from '../capOutput';
import { resolveWorkspacePath } from '../resolvePath';
import { runShell } from '../shell';
import { effectiveRootUri } from '../workspaceRoot';
import { isReadOnlyCommand } from '../../../../edits/commandClassify';
import { taskRegistryFor } from '../taskRegistry';

const MAX_CHARS = 30_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const STREAM_CAP = 10 * 1024;
/** Rolling tail shown live on the tool card, and the minimum interval between card updates. */
const LIVE_TAIL_CHARS = 8 * 1024;
const LIVE_PUSH_MS = 250;

/** Default ceiling for one command — `tiermux.agent.commandTimeoutMs` (default 120 000, the value
 *  this used to hardcode). The setting was declared, rendered in the settings UI and read by
 *  nothing, i.e. raising or lowering it did nothing; found by `test:e2e:settings-defaults`'s
 *  "every declared setting is read" scan (2026-12-08). The tool's own `timeoutMs` argument still
 *  wins, capped at MAX_TIMEOUT_MS. Lazy require: `core/` must load without a VS Code host. */
function defaultTimeoutMs(): number {
  try {
    const vscode = require('vscode') as typeof import('vscode');
    const v = vscode?.workspace?.getConfiguration?.('tiermux.agent')?.get<number>('commandTimeoutMs', DEFAULT_TIMEOUT_MS);
    return typeof v === 'number' && v > 0 ? v : DEFAULT_TIMEOUT_MS;
  } catch {
    return DEFAULT_TIMEOUT_MS; // headless/library caller with no vscode shim
  }
}

export interface CommandBindings {
  abortSignal?: AbortSignal;
  sessionId?: string;
  requestId?: string;
  /** Accept only classifier-read-only commands (callers with no approval flow). */
  readOnly?: boolean;
  /** Offer `background: true` — agent mode only (plan/ask and sub-agents stay synchronous). */
  allowBackground?: boolean;
  /** Live output tap — the tool card streams the command's tail while it runs. `detail` is the
   *  accumulated tail (both streams merged, capped), not a delta. */
  onToolOutput?: (toolCallId: string, detail: string) => void;
}

export function createRunCommandTool(bindings: CommandBindings = {}) {
  return tool({
    description:
      'Run a shell command in the workspace and return its output (stdout+stderr+exit code). '
      + 'Commands are killed after the default timeout (~2 min) — for installs/builds/test '
      + 'suites pass `timeoutMs` up front (capped at 10 min). For a DEV SERVER, watcher or '
      + 'anything that must KEEP RUNNING while you work, pass `background: true` instead — it '
      + 'returns a task id at once and you read it later with the taskOutput tool. '
      + 'Use it to OBSERVE — run the failing test, query the data, read a log, check git history — '
      + 'not to read or edit files (readFile/editFile do that).',
    inputExamples: [
      { input: { command: 'git log --oneline -10' } },
      { input: { command: 'git diff --stat' } },
      { input: { command: 'npm run dev', background: true } },
    ],
    inputSchema: z.object({
      command: z.string().describe('The shell command to run.'),
      cwd: z.string().optional().describe('Workspace-relative working directory (optional).'),
      timeoutMs: z.number().optional().describe('Timeout for this command in milliseconds (capped at 600000).'),
      background: z.boolean().optional().describe('Run as a background task that outlives this call (dev servers, watchers). Returns a task id immediately; read/stop it with taskOutput.'),
    }),
    execute: async ({ command, cwd, timeoutMs, background }, options: { abortSignal?: AbortSignal; toolCallId?: string } = {}): Promise<string | { error: string }> => {
      try {
        if (!command) return { error: 'Missing required "command" argument.' };
        if (bindings.readOnly && !isReadOnlyCommand(command)) {
          return { error: 'Only read-only commands are allowed here (git log/show/diff/status, ls, cat, grep, version checks). Report what needs to run instead.' };
        }
        const root = effectiveRootUri().fsPath;
        // Same containment as every other path-taking tool: `cwd: "../"` must not leave the
        // workspace (review 2026-09-05 — grep and runCommand were the two tools without it).
        const workdir = cwd && cwd.trim() ? resolveWorkspacePath(cwd).fsPath : root;

        if (background) {
          if (!bindings.allowBackground) {
            return { error: 'Background tasks are available in agent mode only — run the command synchronously here.' };
          }
          const { task, error } = taskRegistryFor(bindings.sessionId)
            .start(command, { cwd: workdir, sessionId: bindings.sessionId });
          if (error || !task) return { error: error ?? 'Failed to start the background task.' };
          if (task.status === 'exited' && task.note?.startsWith('spawn failed')) return task.note;
          return `Background task ${task.id} started: ${command}\n`
            + `Read new output: taskOutput {"taskId":"${task.id}"} · stop: taskOutput {"taskId":"${task.id}","action":"stop"} · list all: taskOutput {"action":"list"}`;
        }

        const merged = bindings.abortSignal || options.abortSignal
          ? AbortSignal.any([bindings.abortSignal, options.abortSignal].filter((s): s is AbortSignal => !!s))
          : undefined;
        const timeout = Math.min(timeoutMs && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs(), MAX_TIMEOUT_MS);

        // Live tail for the tool card: keep the last LIVE_TAIL chars of combined output and
        // report it throttled — the card shows what a dev server/test is printing WHILE the
        // command runs instead of only after it settles. The final capped result is unchanged.
        let liveTail = '';
        let lastPush = 0;
        let pushTimer: ReturnType<typeof setTimeout> | undefined;
        const pushTail = (): void => {
          lastPush = Date.now();
          if (options.toolCallId) bindings.onToolOutput?.(options.toolCallId, liveTail);
        };
        const onData = bindings.onToolOutput && options.toolCallId
          ? (chunk: string): void => {
              liveTail = (liveTail + chunk).slice(-LIVE_TAIL_CHARS);
              const wait = LIVE_PUSH_MS - (Date.now() - lastPush);
              if (wait <= 0) pushTail();
              else if (!pushTimer) pushTimer = setTimeout(() => { pushTimer = undefined; pushTail(); }, wait);
            }
          : undefined;

        const res = await runShell(command, { cwd: workdir, timeoutMs: timeout, signal: merged, streamCap: STREAM_CAP, onData });
        if (pushTimer) { clearTimeout(pushTimer); pushTimer = undefined; }
        if (liveTail && options.toolCallId) bindings.onToolOutput?.(options.toolCallId, liveTail);
        if (res.error?.startsWith('spawn failed')) return res.error;
        const body = [res.stdout, res.stderr].filter(Boolean).join('\n---stderr---\n') || '(no output)';
        const notes: string[] = [];
        if (res.error) notes.push(res.error.replace(/\.$/, ''));
        else if (res.exitCode !== 0 && res.exitCode !== null) notes.push(`Exit code: ${res.exitCode} (command FAILED)`);
        else if (res.exitCode === 0) notes.push('Exit code: 0');
        const withNotes = body + (notes.length ? `\n\n[${notes.join(' | ')}]` : '');
        return capToolOutput(withNotes, MAX_CHARS, 'Re-run piping through head/grep/tail to narrow the output.');
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    },
  });
}
