# Next features — 2026-12-02

Candidate work for the next updates, grounded in `OPEN_SOURCE_AGENTS_2026-11.md`'s verified
gap list and the 2026-12-02 review of what TierMux already has. Ordered by value-per-risk.

## Already covered (do not rebuild)

- **Test suite verify + fix loop** — `verifyCommand.ts` + the engine's verify gate already do
  aider's `--auto-test` equivalent: detect the project's real suite (16 stack detectors), run it
  after a mutating turn, feed failures back for `agent.verifyFixRounds` rounds, scope to changed
  test files when only tests changed. Aider's loop is *not* a gap.
- **Read-only subagents** — `delegateTask` + `runSubagent`, agent registry, `/explore` batch,
  host-run todo audit. Matches or beats the field for safe delegation.
- **Background commands** — `runCommand {background}` + `taskOutput` shipped in 3.0.6.

## Feature 1 — per-edit lint pass (aider-style) — ✅ IMPLEMENTED 2026-12-02

Shipped as `lintCommand.ts` + the engine's lint gate (after the audit gate, so it sees
verify-fix and audit-fix edits too). Differences from the sketch below: phpstan was left out
on purpose — the verify gate already covers it as a 'check'-strength candidate, so lint stays
the style/fast layer (eslint, biome `lint` — never `check`, pint `--test`, ruff `check`,
rubocop). `lintFixRounds` mirrors `verifyFixRounds` (0–5, default 1) rather than max 2.

**Gap:** the verify gate proves the *project*; nothing lints the *files just edited* before the
turn ends. LSP diagnostics surface parse-level issues, but a project's real linter
(`eslint`, `phpstan`, `pint`, `ruff`) never runs on the diff. Aider lints every edited file by
default and reflects errors back, capped at 3 rounds.

**Design (mechanical, same contract as the verify gate):**

- New detector module beside `verifyCommand.ts` (e.g. `lintCommand.ts`): per-stack lint
  command that accepts **file arguments** — the aider contract. Candidates:
  - Node: `eslint`/`biome`/`prettier --check` via `node_modules/.bin`, only when installed
  - PHP: `vendor/bin/pint --test` / `phpstan analyse <files>` when configured
  - Python: `ruff check` when configured
  - Fallback: none — no guessing; a missing linter means no pass, quietly.
- Engine: after the verify gate (or folded into the same "mutated files" block), run the lint
  command scoped to `changedFiles`. Non-zero exit → one bounded fix round
  (`agent.lintFixRounds`, default 1, max 2) feeding `capMiddle(output, 6_000)` back, same
  TRY-FIRST-EXPLAIN-LAST prompt shape as verify-fix. `ok: null` = no signal, never failure.
- **Formatter trap (from aider's docs):** a formatter that exits non-zero after reformatting
  would loop forever. Rule: lint commands must be *check-only* (`--check`, `--test`, `lint`
  not `format --write`); detection refuses fix-mode flags.
- Result surfaces in the work report card alongside `verifyOutcome` (e.g. `lintOutcome`),
  and in `diagLog` as `engine.lint` / `engine.lintFix`.
- Config: `tiermux.agent.lintCommand` ('auto'/command/'off'), mirroring `verifyCommand`.
- **Deliberately out:** auto-fixing lint without a model round (formatters stay the user's
  or the model's job via tools), linting files the turn didn't touch.

**Verify:** unit tests for the detector + scoping; e2e fixture project with a failing lint.

## Feature 2 — hooks — ✅ MVP IMPLEMENTED 2026-12-02

Full design pass: **`docs/HOOKS_DESIGN_2026-12-02.md`** (open questions resolved at build
time — see its "Implementation notes" section). Shipped: `src/hooks/hooks.ts` —
`PreToolUse` (exit 2 denies, stderr becomes the tool error), `PostToolUse` (observe-only),
`SessionStart`; `.tiermux/hooks.json` + `tiermux.agent.hooks`; consent-gated project hooks
(sha1-of-file hash in workspaceState, modal approve, editing re-asks);
`commandApproval: 'never'` kills the surface. Payload = JSON on stdin; hooks wrap the
ToolSet OUTSIDE `dedupeReads` so a denied call is never cache-served. Host fires
SessionStart once per session; consent prompt once per file content in `handleSend`.
Test: `test:e2e:hooks` (22 assertions).

**Gap:** the largest remaining one vs Claude Code/OpenCode — deterministic lifecycle
automation. Deferred until a design pass "of the same rigor as the permission policy."

**Latest reference (verified 2026-12-02, code.claude.com/docs/en/hooks):** events fall into
three cadences — per session (`SessionStart`/`SessionEnd`/`Setup`), per turn
(`UserPromptSubmit`/`Stop`/`StopFailure`), per tool call (`PreToolUse`/`PostToolUse`/
`PostToolUseFailure`/`PostToolBatch`/`PermissionRequest`/`PermissionDenied`), plus subagent
and task events. Matching hooks run **in parallel**, each handler sees only its own event's
JSON input (stdin for command hooks, POST body for HTTP hooks), and events differ in what
decisions they may return — `PreToolUse` can block, `PostToolUse` can only observe/report.
Key design lessons to steal:

- **Event input is typed per event** — a handler matches on tool name/fields, never scrapes
  terminal text.
- **Handlers are independent** — parallel, unordered, no shared state; order-dependent hooks
  are a design smell.
- **Not every event can block** — the schema must say which events support deny/approve vs
  observe-only, or users will expect `PostToolUse` to undo things it cannot.

**TierMux-shaped proposal (to be fleshed out in the design doc):**

- Config surface: `.tiermux/hooks.json` (project) + `tiermux.agent.hooks` settings (user),
  mirroring the skills/agents markdown+frontmatter convention where practical.
- MVP event set (smallest useful slice): `PreToolUse` (matcher on tool name, can deny with a
  reason fed back to the model), `PostToolUse` (observe; stderr → model context),
  `SessionStart`, `Stop`. Skip notification/message-display/task events until MVP proves out.
- Matcher syntax: tool-name glob (`Write`, `runCommand`, `mcp__*`) — no regex v1.
- Security: hooks are shell commands fired by config — project hooks need the same scrutiny
  as `verifyCommand` (`isDangerous` gate, `commandApproval: 'never'` disables). Document the
  threat model before shipping; this is why it was deferred.
- Every hook execution is diag-logged and visible in the UI (a hook that silently blocks a
  tool call is undebuggable).

## Feature 3 — background task management — ✅ IMPLEMENTED 2026-12-02 (v1)

The agent side already existed (`taskOutput {list,read,stop}` + the session-keyed registry).
Shipped the missing user side: `/tasks` lists the session's tasks with status/age/command,
`/tasks stop <id>` kills one, `/tasks stop-all` kills all running — plain `assistantMessage`
replies, no model call, registered in the slash autocomplete (`media/src/main.ts`).

Deferred from the original sketch: a status-bar count and tree view — revisit if `/tasks`
proves too buried. Kill goes through `registry.stop()` → `killTree`, the same path
`taskOutput {action:"stop"}` uses.

## Feature 4 — independent review gate (L3) — ✅ IMPLEMENTED 2026-12-02

Research basis: arXiv 2610.34577, *"Rethinking Verification in Agent Harnesses"* (17
designs × 7 frontier models, SWE-bench + Terminal-Bench). Verification has four layers —
L0 prompt instruction, L1 mid-turn reminder, L2 completion gate, L3 independent review.
L3 gave the best accuracy-per-cost (+3.9–6.6pp SWE-bench Verified, +5.9–9.5pp
Terminal-Bench, at ~1.0–1.04× baseline cost): a fresh-context critic catches what the
doing agent cannot see in itself. The failure taxonomy it targets — insufficient
validation (12.8%) and wrong/incomplete fixes (32.9%) — is exactly what a verify/lint
exit code cannot see: those prove the project still works, not that the change is right.
The same study found agent-written tests *hurt* (ExecCritic, −3.9pp) — rejected.

TierMux already had L0 (`system.ts` verify instruction) and a strong L2 (verify gate +
lint gate + todo audit). The built-in `review` agent existed but only fired when the
model chose `delegateTask`. Shipped: the host now runs it as a gate.

**Shipped shape** (same bounded contract as the audit gate): agent mode only, turns that
changed ≥2 files (`REVIEW_MIN_FILES` — a one-file edit is usually small enough for the
mechanical gates), skipped on abort/stuck/dismissed/provider-cut. The turn's changed-file
list goes to the `review` sub-agent with a verdict contract (`VERDICT: CLEAN|FINDINGS`);
FINDINGS triggers ONE fix pass (TRY FIRST shape, report capped at 6k chars) — the review
is not re-run. Best-effort: a dead reviewer returns an error string, no verdict, gate
skipped, turn unaffected. Runs BEFORE the lint gate so review-fix edits are linted too —
the lint verdict always describes the final state.

- Opt-out: `tiermux.agent.reviewGate` (default on); `AgentOpts.reviewGate`.
- Outcome: `AgentResult.reviewOutcome` ('clean'|'findings') + `workReport.reviewOutcome`,
  persisted for the record; the ResultCard stays silent (same philosophy as the other
  gates — findings are the agent's closing sentence).
- Cost bound: one read-only sub-agent call per qualifying turn, step-capped by the agent
  definition; the fix pass is a single `runPass`.

**Also checked, already covered:** test-command auto-detect — `verifyCommand.ts` already
detects per-stack test suites (`npm test`, `php artisan test`, `pytest`, `cargo test`, …)
with test > check > build strength ranking and `scopeToChangedTests`; `runVerifyCommand`
feeds it post-edit. No work needed.

**Verify:** foundation scenario 32 (8 assertions — findings→fix pass, clean→no pass,
gate off, single-file skip, dead-reviewer survival).

## Explicitly NOT planned

- **Write-capable / parallel subagents** — free-lane rate limits punish parallel calls
  (`/explore` serialized for exactly this) and unsupervised writers under weak free models
  mulch codebases. Revisit only if paid lanes become the norm.
- **Bundled browsers** — rejected 2026-11-11; user's own Chrome via CDP stays.
- **LSP write-side tools** — edits stay checkpointed through the write tools.
