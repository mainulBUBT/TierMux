import type { SettingMeta } from './messages';

/** Fallback for a key `vscode.workspace.getConfiguration` has no value for (never happens once
 *  `package.json` declares a default, but keeps the read side total). */
export function defaultForSetting(meta: SettingMeta): boolean | number | string {
  if (meta.type === 'boolean') return false;
  if (meta.type === 'number') return 0;
  if (meta.type === 'enum') return meta.enum?.[0] ?? '';
  return '';
}

/** Row definitions for the "Others" settings tab. Single source of truth for both
 *  the read side (`sendConfig` snapshotting current values) and the write side
 *  (`setExtensionSetting` validating/persisting them) — the webview renders
 *  whatever this list says and never keeps its own copy. `utilityModel` is
 *  handled by its own dedicated `setUtilityModel` flow, not this generic one. */
export const SETTINGS_META: SettingMeta[] = [
  // -- Agent --
  { key: 'agent.requireWriteConfirmation', label: 'Require write confirmation', type: 'boolean',
    desc: 'Ask before the agent writes, creates or deletes a file (and before inline chat applies an edit). Off: file changes run without a prompt; shell commands still follow "Command approval mode".' },
  { key: 'agent.diagTrace', label: 'Diagnostic trace', type: 'boolean',
    desc: 'Log per-turn timing (model selection, first token) and engine events to the "TierMux Diag" output channel — for diagnosing slow turns.' },
  { key: 'agent.commandApproval', label: 'Command approval mode', type: 'enum', enum: ['always', 'allowlist', 'never'],
    desc: 'How the agent\'s runCommand tool is gated before running shell commands.' },
  // -1, not 0: unlimited is the DEFAULT since 2026-12-08 (the Continue button after two rounds was
  // the complaint). The stall bound lives in session/autoContinue.ts, not in this number.
  { key: 'agent.autoContinueRounds', label: 'Auto-Continue rounds', type: 'number', min: -1, max: 50,
    desc: 'How many times per message TierMux presses Continue itself when an agent turn stops unfinished after real progress (files changed or a todo completed). -1 (default) = no round budget: it keeps working while each round does new work, and hands the turn back to you when two rounds in a row add nothing new, when it stops for no progress, or on Stop. 0 = always wait for you. A positive number is a hard cap. Each round is more model requests.' },
  { key: 'agent.maxStepsPerTurn', label: 'Max steps per turn', type: 'number', min: 0, max: 500,
    desc: 'Cap on model round-trips in one agent turn. The default 200 is a runaway backstop — real turns end long before it. A turn stopped by the cap is marked resumable and Continue picks it up with the full transcript. Lower it for quota-constrained unattended runs; 0 removes the cap entirely.' },
  { key: 'agent.maxConcurrentRuns', label: 'Max concurrent runs', type: 'number', min: 1, max: 10,
    desc: 'Maximum number of chat sessions that run their agent at the same time.' },
  { key: 'agent.commandTimeoutMs', label: 'Command timeout (ms)', type: 'number', min: 1000, max: 300000,
    desc: 'Maximum time (ms) a single agent command may run before it is killed.' },
  { key: 'agent.connectTimeoutMs', label: 'Failover connect timeout (ms)', type: 'number', min: 1000, max: 300000,
    desc: 'Per-model ceiling on time to response headers while auto mode fails over between models. Lower it (e.g. 20000) when a dead gateway regularly holds turns; custom/local endpoints are exempt.' },
  { key: 'agent.firstContentTimeoutMs', label: 'First-content timeout (ms)', type: 'number', min: 1000, max: 300000,
    desc: 'Ceiling on time to the first real content chunk once a stream has started; a live-but-silent stream is abandoned after this and the next model takes over.' },
  { key: 'agent.streamIdleTimeoutMs', label: 'Mid-reply stall timeout (ms)', type: 'number', min: 0, max: 600000,
    desc: 'Ceiling on silence after a reply has started. No data for this long mid-reply means the connection stalled: the stream is abandoned and the next model continues behind a visible seam. 0 turns it off; custom/local endpoints and pinned models are exempt.' },
  { key: 'agent.hedgeAfterMs', label: 'Hedge after (ms)', type: 'number', min: 0, max: 120000,
    desc: 'Delayed hedging, on by default (8000). When a model has produced nothing this long after its request opened, the next model is started alongside it and whichever answers first serves the step. Costs one extra request, and only on the steps where the first model was that slow. 0 turns it off. A pinned model never hedges, and neither does a custom/local endpoint (a cold local load is not a stall).' },
  { key: 'agent.chainDeadlineMs', label: 'Failover chain deadline (ms)', type: 'number', min: 5000, max: 600000,
    desc: 'Auto mode stops STARTING new failover candidates once the chain has spent this long on one request (a model already streaming is never interrupted).' },
  { key: 'agent.autoCompactThreshold', label: 'Auto-compact threshold', type: 'number', min: 0, max: 1, step: 0.05,
    desc: 'Fraction of the routed model\'s context window at which the conversation is compacted — older turns summarized, recent ones kept verbatim. Checked before a send and after a turn settles. The token cap below can lower the trigger further; "Auto-compact context" turns the whole thing off.' },
  // -- Completions --
  { key: 'completions.enabled', label: 'Inline completions', type: 'boolean',
    desc: 'Enable Copilot-style inline (ghost-text) completions.' },
  // 'completions.model' is a dedicated dropdown row in renderOthersSection(), not a generic
  // string field — see the Utility model row for why.
  { key: 'completions.debounceMs', label: 'Completions debounce (ms)', type: 'number', min: 0, max: 5000,
    desc: 'Debounce delay before requesting an inline completion.' },
  // -- Plan --
  { key: 'plan.saveToFile', label: 'Save plans to file', type: 'boolean',
    desc: 'Save actionable plans as markdown checklist files.' },
  { key: 'plan.folder', label: 'Plans folder', type: 'string',
    desc: 'Workspace-relative folder where plan files are written.' },
  // -- Providers --
  { key: 'opencode.bunInstall', label: 'Offer to install bun (OpenCode free lane)', type: 'enum', enum: ['prompt', 'never'],
    desc: 'OpenCode Zen\'s anonymous gate admits only the official client\'s network family, so TierMux routes its keyless lane through a local bun. "prompt" offers once to download bun (~40 MB, kept in this extension\'s storage, nothing system-wide) when a free OpenCode model is used; "never" stops the offer. The "TierMux: Install bun" command always works.' },
  // -- Other --
  { key: 'agent.toolCompaction', label: 'Tool-result compaction', type: 'enum', enum: ['off', 'light', 'aggressive'],
    desc: 'Replace EARLIER steps\' bulky tool outputs with a one-line stub naming the tool and its arguments, so each step re-sends a small prompt; light stubs over ~2,000 characters, aggressive over ~800. The most recent step\'s results, short outputs and error payloads stay verbatim. File reads are included — they are the largest outputs and the reason this exists.' },
  { key: 'agent.verifyFixRounds', label: 'Verify fix rounds', type: 'number', min: 0, max: 5,
    desc: 'After a turn edits files, the project\'s verify command runs. If it fails, the failure output goes back to the agent for up to this many fix-and-recheck rounds before the turn reports failure — you are never asked to re-run it. 0 reports the failure without retrying.' },
  { key: 'agent.lintFixRounds', label: 'Lint fix rounds', type: 'number', min: 0, max: 5,
    desc: 'After a turn edits files, the project\'s linter runs on just those files. If it reports problems, they go back to the agent for up to this many fix-and-recheck rounds. 0 reports them without retrying.' },
  { key: 'agent.reviewGate', label: 'Independent review gate', type: 'boolean',
    desc: 'After a turn changes two or more files, a read-only review sub-agent reads the diff for defects and findings trigger one fix pass. Catches what verify/lint cannot — whether the change is right, not just whether the project still works. Costs about one extra sub-agent call per multi-file turn.' },
  { key: 'agent.autoCondense', label: 'Auto-compact context', type: 'boolean',
    desc: 'Automatically summarize older turns when the conversation approaches ~80% of the model\'s context window, before a turn starts.' },
  // min 0, not 8000: 0 is the documented "no cap, window-only" value (package.json declares
  // minimum 0 too), and an 8k floor made the settings UI unable to express it at all.
  { key: 'agent.autoCondenseTokenCap', label: 'Auto-compact context cap (tokens)', type: 'number', min: 0, max: 200000,
    desc: 'Optional fixed working-context ceiling for auto-compact, below the served model\'s own budget — bounds per-turn payload (and first-token latency) on gateways that don\'t cache. 0 (default) sizes compaction from the model\'s window alone.' },
];
