// Tool-approval policy for streamText's `toolApproval`. Priority, always in this order:
//   1. alwaysDeny (even full-auto cannot bypass)  2. alwaysAllow  3. READ_ONLY tools
//   4. mode — 'full-auto' approves the rest; 'auto' approves allowlisted shell commands;
//      `autoApproveWrites` approves file mutation  5. ask the user.
// policyFromSettings reads vscode config; resolvePolicy is pure so the e2e drives it directly.

import * as vscode from 'vscode';
import type { ToolApprovalStatus } from 'ai';
import { READ_ONLY_TOOLS } from '../agent/core/tools/v3';
import { effectiveRootUri } from '../agent/core/tools/workspaceRoot';
import { commandFromInput, isCatastrophic, isDangerous, isReadOnlyCommand, matchesAllowlist, writesFiles, DEFAULT_COMMAND_ALLOWLIST } from '../edits/commandClassify';

export type PermissionMode = 'ask' | 'auto' | 'full-auto';

/** The tools that write to disk — denied outright in plan and ask session modes. */
const MUTATING_FILE_TOOLS = new Set(['editFile', 'writeFile', 'deleteFile', 'editMatch', 'renderImage', 'generateImage']);

export interface PolicyConfig {
  mode: PermissionMode;
  /** 'plan' applies §12's profile: read/search auto-allow, shell ASKS, edit/delete/write
   *  hard-deny — approval of a plan is never a blanket approval to mutate. */
  sessionMode?: 'plan' | 'agent' | 'ask';
  alwaysAllow: Set<string>;
  alwaysDeny: Set<string>;
  /** Command PREFIXES `commandApproval: 'allowlist'` auto-runs (on top of the built-in safe
   *  defaults). Until 2026-09-05 this set was compared against TOOL NAMES, so 'allowlist'
   *  mode never auto-ran anything. */
  autoModeAllowlist: Set<string>;
  /** `commandApproval: 'never'` — the shell is OFF, not auto-approved. Kept separate from
   *  `mode` because 'never' means both "never ask" AND "never run", and folding it into
   *  full-auto lost the second half entirely (see resolvePolicy). */
  shellDisabled?: boolean;
  /** `agent.requireWriteConfirmation: false` — file writes in agent mode run without a prompt.
   *  Until 2026-09-05 the setting only reached inline chat's EditGate; the agent's own
   *  editFile/writeFile/deleteFile never read it, so its description was false. */
  autoApproveWrites?: boolean;
  /** Workspace root, so Auto-approve can tell `rm -rf <root>/dist` (routine) from a delete
   *  outside the project (still asks). */
  workspaceRoot?: string;
}

export const defaultPolicy: PolicyConfig = {
  mode: 'ask',
  alwaysAllow: new Set(),
  alwaysDeny: new Set(),
  autoModeAllowlist: new Set(),
};

export type ApprovalDecision = 'allow' | 'allow-always' | 'deny';

export interface PolicyCall {
  toolName: string;
  input?: unknown;
}

/** The pure decision core — no vscode, no I/O. e2e drives this directly. */
export function resolvePolicy(
  call: PolicyCall,
  config: PolicyConfig,
  requestApproval?: (req: { tool: string; input?: unknown }) => Promise<ApprovalDecision | undefined>,
): Promise<ToolApprovalStatus> {
  if (config.alwaysDeny.has(call.toolName)) {
    return Promise.resolve({ type: 'denied', reason: `tool "${call.toolName}" is in the alwaysDeny list` });
  }

  // `commandApproval: "never"` = "disable terminal command execution entirely". Hoisted ABOVE the
  // plan/ask/alwaysAllow shortcuts: those approved runCommand before this was read, so the one
  // setting that switches the shell OFF still ran commands — including read-only ones that echo
  // file contents into the transcript (audit 2026-12-22).
  if (config.shellDisabled === true && call.toolName === 'runCommand') {
    return Promise.resolve({
      type: 'denied',
      reason: 'terminal command execution is disabled (tiermux.agent.commandApproval = "never")',
    });
  }

  // §12 Plan-mode profile: read-only work is free, shell ASKS (git/ls are legitimately
  // useful while planning), every mutation is hard-denied — alwaysAllow does NOT unlock
  // mutation here, so an approved plan never doubles as a blanket edit approval.
  if (config.sessionMode === 'plan') {
    if (READ_ONLY_TOOLS.has(call.toolName)) return Promise.resolve({ type: 'approved' });
    if (call.toolName === 'runCommand') {
      if (!requestApproval) return Promise.resolve({ type: 'denied', reason: 'no approval channel configured' });
      const cmd = commandFromInput(call.input);
      // agentBench 2026-11-04, kilo::reflection/beam-free: 3 of 6 plan runs wrote the change with
      // `cat > file` (later, `python3 - <<EOF`) and asked approval each time; approving it bypassed
      // the plan entirely.
      if (cmd && writesFiles(cmd)) {
        return Promise.resolve({ type: 'denied', reason: 'plan mode is read-only and this command can write files. Do not make the change now: put it in the steps of exitPlanMode; it runs after the user approves the plan.' });
      }
      return requestApproval({ tool: call.toolName, input: call.input }).then((d) => {
        if (d === 'allow-always' && !(cmd && isDangerous(cmd))) config.alwaysAllow.add(call.toolName);
        return d === 'allow' || d === 'allow-always'
          ? { type: 'approved' as const }
          : { type: 'denied' as const, reason: 'user denied' };
      });
    }
    return Promise.resolve({ type: 'denied', reason: 'plan mode is read-only — edits are disabled until the plan is approved' });
  }

  // Ask mode: file mutators hard-denied; shell READ-ONLY — a confidently read-only command
  // (ls, git log/status/diff) auto-runs, a dangerous one is denied, anything ambiguous falls
  // through to the normal chain. alwaysAllow from an agent-mode turn is ignored for shell here.
  if (config.sessionMode === 'ask' && MUTATING_FILE_TOOLS.has(call.toolName)) {
    return Promise.resolve({ type: 'denied', reason: 'ask mode answers questions — file edits are disabled; switch to agent mode to change files' });
  }
  if (config.sessionMode === 'ask' && call.toolName === 'runCommand') {
    const cmd = commandFromInput(call.input);
    if (cmd && isDangerous(cmd)) {
      return Promise.resolve({ type: 'denied', reason: 'ask mode never runs destructive commands — switch to agent mode for that' });
    }
    if (cmd && isReadOnlyCommand(cmd)) return Promise.resolve({ type: 'approved' });
    if (!requestApproval) return Promise.resolve({ type: 'denied', reason: 'no approval channel configured' });
    return requestApproval({ tool: call.toolName, input: call.input }).then((d) => {
      // 'allow-always' IS an approval: this branch used to accept only 'allow' and report
      // 'user denied' on 'allow-always', so the model told the user they had refused a command
      // they had just approved and went off retrying alternatives (audit 2026-12-24).
      return d === 'allow' || d === 'allow-always'
        ? { type: 'approved' as const }
        : { type: 'denied' as const, reason: 'user denied' };
    });
  }

  // A dangerous command never rides an "Always" grant: the grant is per tool kind, so one
  // "Always" on a risky card would otherwise unlock every later runCommand for the session.
  const dangerousCmd = call.toolName === 'runCommand' && isDangerous(commandFromInput(call.input) ?? '');
  if (config.alwaysAllow.has(call.toolName) && !dangerousCmd) {
    // A session-scoped "Always" grant from an agent-mode turn must never unlock mutation
    // in ask mode — plan mode returned above before reaching here, and ask-mode mutating
    // tools were denied above, so this is defense-in-depth. Shell is exempt: ask mode
    // handles runCommand in its own branch above (read-only auto, dangerous deny).
    if (config.sessionMode === 'ask' && MUTATING_FILE_TOOLS.has(call.toolName)) {
      return Promise.resolve({ type: 'denied', reason: 'ask mode is read-only — a prior "Always" grant does not carry over' });
    }
    return Promise.resolve({ type: 'approved' });
  }
  if (READ_ONLY_TOOLS.has(call.toolName)) {
    return Promise.resolve({ type: 'approved' });
  }
  if (config.mode === 'full-auto') {
    // "Don't ask" stops short of a dangerous command — the host's rule since 2026-07-26, which this
    // branch bypassed by approving before the host was asked (rm -rf ~ ran unasked).
    const cmd = call.toolName === 'runCommand' ? commandFromInput(call.input) : undefined;
    // Full permission (2026-11-12): only the catastrophic tier still asks — not every
    // isDangerous match (`kill`, `chmod +x`, `rm -rf node_modules` are routine dev work).
    if (!(cmd && isCatastrophic(cmd, config.workspaceRoot))) return Promise.resolve({ type: 'approved' });
  }
  if (config.autoApproveWrites === true && MUTATING_FILE_TOOLS.has(call.toolName)) {
    return Promise.resolve({ type: 'approved' });
  }
  if (call.toolName === 'runCommand') {
    const cmd = commandFromInput(call.input);
    if (cmd && !isDangerous(cmd)) {
      // A confidently read-only command auto-runs in EVERY mode. Ask mode and allowlist mode
      // already did; agent mode with the default commandApproval: 'always' was the one place
      // `ls` or `git log` still cost a prompt, so the most permissive session mode was the
      // strictest about reading (2026-09-16). Plan and ask mode return in their own branches
      // above, so this changes agent mode only.
      if (isReadOnlyCommand(cmd)) return Promise.resolve({ type: 'approved' });
      // The broader allowlist (installs, builds, test suites) stays gated on allowlist mode.
      if (config.mode === 'auto'
        && (matchesAllowlist(cmd, DEFAULT_COMMAND_ALLOWLIST) || matchesAllowlist(cmd, config.autoModeAllowlist))) {
        return Promise.resolve({ type: 'approved' });
      }
    }
  }
  if (!requestApproval) {
    return Promise.resolve({ type: 'denied', reason: 'no approval channel configured' });
  }
  return requestApproval({ tool: call.toolName, input: call.input }).then((d) => {
    if (d === 'allow-always' && !dangerousCmd) config.alwaysAllow.add(call.toolName);
    return d === 'allow' || d === 'allow-always'
      ? { type: 'approved' as const }
      : { type: 'denied' as const, reason: 'user denied' };
  });
}

/** Live config snapshot from settings + the per-session grant store. The ALWAYS-ALLOW/DENY sets
 *  are the STORED REFERENCES, not copies — resolvePolicy's 'allow-always' path mutates them, so
 *  a grant survives across turns. Callers without a sessionId share the 'workspace' key. */
const sessionGrants = new Map<string, { allow: Set<string>; deny: Set<string> }>();
function grantsFor(sessionId?: string): { allow: Set<string>; deny: Set<string> } {
  const key = sessionId ?? 'workspace';
  let grants = sessionGrants.get(key);
  if (!grants) {
    grants = { allow: new Set(), deny: new Set() };
    sessionGrants.set(key, grants);
  }
  return grants;
}

/** Test/teardown hook — drops a session's accumulated always-allow/deny grants. */
export function clearSessionGrants(sessionId?: string): void {
  sessionGrants.delete(sessionId ?? 'workspace');
}

export function policyFromSettings(
  autoApproveSession = false,
  sessionMode: 'plan' | 'agent' | 'ask' = 'agent',
  sessionId?: string,
): PolicyConfig {
  const cfg = vscode.workspace.getConfiguration('tiermux.agent');
  const approval = cfg.get<string>('commandApproval', 'always'); // 'always' | 'allowlist' | 'never'
  const mode: PermissionMode = autoApproveSession || approval === 'never'
    ? 'full-auto'
    : approval === 'allowlist' ? 'auto' : 'ask';
  const grants = grantsFor(sessionId);
  return {
    mode,
    sessionMode,
    alwaysAllow: grants.allow,
    alwaysDeny: grants.deny,
    autoModeAllowlist: new Set(cfg.get<string[]>('commandAllowlist', [])),
    // 'never' disables the shell. The session auto-approve toggle does NOT re-enable it — that
    // toggle is about skipping prompts, and a user who switched the terminal off did not ask
    // for it back.
    shellDisabled: approval === 'never',
    autoApproveWrites: cfg.get<boolean>('requireWriteConfirmation', true) === false,
    workspaceRoot: (() => { try { return effectiveRootUri().fsPath; } catch { return undefined; } })(),
  };
}
