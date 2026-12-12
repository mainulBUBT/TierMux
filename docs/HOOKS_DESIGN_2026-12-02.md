# Hooks — design pass (2026-12-02)

> Status: **design only — no implementation yet.** `OPEN_SOURCE_AGENTS_2026-11.md` deferred
> hooks "until there is a design pass of the same rigor as the permission policy." This is
> that pass. Nothing here is built; the doc exists so the build, when approved, starts from
> decisions instead of improvisation.

## Why hooks, and why now

Every serious peer has lifecycle automation: Claude Code's hooks, OpenCode's, Cline's
workflows. TierMux's agent can only act when the model calls a tool — there is no way for
the *user or the project* to attach deterministic behavior to events ("format before every
edit", "block `rm -rf`", "notify when a turn ends"). That is the last structural gap in the
comparison table that isn't a deliberate rejection.

## Reference model (verified 2026-12-02)

Claude Code's hooks (`code.claude.com/docs/en/hooks`):

- **Events in three cadences** — per session (`SessionStart`/`SessionEnd`/`Setup`), per turn
  (`UserPromptSubmit`/`Stop`/`StopFailure`), per tool call (`PreToolUse`/`PostToolUse`/
  `PostToolUseFailure`/`PostToolBatch`/`PermissionRequest`/`PermissionDenied`), plus subagent
  and task-lifecycle events.
- **Typed input per event** — JSON on stdin (command hooks) or POST body (HTTP hooks); a
  handler matches on fields, never scrapes text.
- **Matching handlers run in parallel**, see only their own event, and have **no ordering
  guarantees** — order-dependent hooks are a design smell.
- **Decision rights differ per event** — `PreToolUse` may allow/deny/ask; `PostToolUse` can
  only observe and inject context; `Stop` may block with a reason that re-prompts the model.
  The schema must say which events can block, or users expect `PostToolUse` to undo what it
  cannot.
- **Exit-code contract (command hooks)** — exit 0 = success; exit 2 = block, stderr becomes
  the reason fed back; any other non-zero = non-blocking error surfaced to the user.

Lessons to steal verbatim: typed input, parallel independent handlers, per-event decision
rights, the exit-2 block contract.

## TierMux hook model — proposal

### Events (MVP set, deliberately small)

| Event | Fires | Can block? | MVP? |
|---|---|---|---|
| `PreToolUse` | before any tool executes | **yes** — deny feeds stderr to the model as the tool result | ✅ |
| `PostToolUse` | after a tool succeeds | no — observe; optional stdout→context | ✅ |
| `SessionStart` | session begins/resumes | no | ✅ |
| `UserPromptSubmit` | user message accepted, before the turn | yes — reject feeds reason back | phase 2 |
| `Stop` | turn finished | yes — reason re-prompts (verify-gate-like) | phase 2 |
| `PostToolUseFailure`, `SessionEnd`, `SubagentStart/Stop`, task events | — | — | later |

MVP is three events. `UserPromptSubmit` and `Stop` are phase 2 because each interacts with a
deliberate invariant (prompt routing, the mechanical-core "nobody judges the answer" rule —
a Stop hook is *user-configured* automation, not harness judgment, but it needs its own
boundary argument written down first).

### Matcher

Tool-name glob only in v1: `writeFile`, `runCommand`, `mcp__*`, `*`. No regex, no
input-field matching (v2 candidate). A hook entry is `{ event, matcher?, command }` —
matcher absent = all tools. **Names are TierMux's camelCase tool names and matching is
case-sensitive** — `Write` (the Claude Code spelling) silently matches nothing; the
payload's `tool` field always carries the real name.

### Config surface

Two tiers, mirroring how the rest of TierMux separates project from user:

- **Project**: `.tiermux/hooks.json` — array of `{ event, matcher?, command }`. Same trust
  class as `.tiermux/agents/*.md`: it ships with the repo.
- **User**: `tiermux.agent.hooks` setting — same JSON shape, applies everywhere.

Project and user hooks both run (parallel, unordered — same as the reference). No merge
semantics, no precedence: if ordering ever matters, the design was wrong.

### Command contract

- Runs through `runShell` at the workspace root (same spawn/kill/timeout discipline as
  `runCommand` and the verify gate; default timeout ~10s, per-hook `timeoutMs` override).
- **stdin**: one JSON object — `{ event, tool?, input?, sessionId?, cwd }`. `tool`/`input`
  present on tool events only.
- **stdout**: on `PostToolUse` with `"context": true` in the hook entry, capped output is
  appended to the tool result (the model sees it next step). Otherwise stdout is
  transcript-visible diagnostics only.
- **stderr**: the block reason on `PreToolUse` (exit 2); diagnostic text otherwise.
- **Exit codes**: `0` ok · `2` block (PreToolUse only; other events treat 2 as a plain
  error) · other non-zero = non-blocking error surfaced via `onWarning`, never fails the turn.
- A hook that times out, fails to spawn, or is killed = non-blocking error. **Hooks can
  delay a turn, never lose it** — same rule as the audit gate being best-effort.

### Where it plugs in

- `PreToolUse`/`PostToolUse`: wrap each tool's `execute` in `buildV3ToolSet` — one choke
  point covering engine, plan, ask, and fix/audit passes. A `PreToolUse` deny returns a
  tool *error result* ("blocked by hook: <stderr, capped>"), which lands in the transcript
  exactly like a permission denial — the model sees it and can respond. **Sub-agents get no
  hooks in v1**: their toolset is assembled separately in `subagent.ts`, and a read-only
  child firing user shell commands unattended is a bigger blast radius than the feature is
  worth.
- `SessionStart`: fires once per session from the host (`chatViewProvider`), output →
  transcript-visible diagnostics.
- Every firing is `diagLog('hook.*')`'d AND surfaced — a hook that silently blocks a tool
  call is undebuggable. A blocked call also renders as the tool's error state in the UI, no
  new widget needed.

### Security model — the reason this was deferred, answered head-on

A `.tiermux/hooks.json` in a cloned repo is **arbitrary shell on tool events**, including
events the user never sees coming (`PostToolUse` fires after every edit). Mitigations, all
required before ship:

1. **Consent gate**: project hooks are inert until the user approves that specific
   `hooks.json` (content-hash pinned in `globalState`, re-prompted on change — the same
   shape as workspace trust). User-settings hooks need no consent (the user wrote them).
2. **`commandApproval: 'never'` disables all hooks** — one switch kills the whole surface,
   same as it kills the shell.
3. **`isDangerous` does NOT apply** — a hook *is* an arbitrary command by definition; the
   consent gate is the control, not command classification. (verifyCommand needed
   classification because its command comes from a manifest; hooks are explicit opt-in.)
4. **No secrets in env**: hooks inherit the extension host env only; no API keys are added.
5. **Timeout + output caps** everywhere; a hook can stall a turn by ≤ its timeout, nothing more.

### Explicit non-goals (v1)

- HTTP hooks, prompt/LLM-evaluated hooks, async fire-and-forget hooks.
- Matcher on tool *input* (e.g. "only writeFile under src/") — glob on tool name only.
- Hook ordering, hook-to-hook data passing, hook disable-lists per event.
- Sub-agent and MCP-internal events.

## Open questions for the build phase

1. Does `PreToolUse` denial reuse the existing "Tool execution denied" transcript shape, or
   a distinct "blocked by hook" marker? (Leaning: same shape + hook name in the text — the
   model already knows how to read it.)
2. Should `PostToolUse` context injection exist at all in v1, or observe-only until the
   consent UX proves out?
3. Per-hook timeout default: 10s feels right; worth a setting?
4. Session-scoped vs workspace-scoped consent for `hooks.json` (workspace trust precedent?).

## Implementation notes (MVP shipped 2026-12-02 — `src/hooks/hooks.ts`)

Resolutions taken at build time:

1. **Denial shape**: `{ error: 'Blocked by hook `<cmd>`: <stderr>' }` — the same channel a
   permission denial uses; the model already knows how to read it. No new transcript shape.
2. **PostToolUse is observe-only** in v1 — non-zero exits surface via `onWarning`, the tool
   result is never altered. Context injection deferred until the consent UX proves out.
3. **Timeout**: per-hook `timeoutMs` in the spec, default 10s, hard cap 60s — no global
   setting for v1.
4. **Consent scope**: per-workspace (`workspaceState` memento), keyed by sha1 of the
   hooks.json bytes — editing the file re-asks. One modal per content per window; approve
   stores `{hash, 'approved'}`, anything else stores `'denied'` for that hash.

Deliberate deviations / simplifications vs the design above:

- **Sequential, not parallel** hook execution — matches the project's existing stance
  (EXPLORE_PARALLEL=1 for the same rate-limit reason); hooks are shell commands, order is
  deterministic and debuggable.
- Payload cap 8KB on stdin (tool inputs can carry whole files); PostToolUse payload adds
  a capped `output` field.
- Hooks wrap the ToolSet **outside** `dedupeReads` — a denied call is never served from
  the read cache.
- `SessionStart` fires once per session from the host before the first agent run; output
  lands as transcript `notice`s. `SessionEnd`/`UserPromptSubmit`/`Stop` remain phase 2.
- Sub-agent tool calls are NOT hooked (separate toolset, no approval flow — same boundary
  as everything else read-only there).

## Verification plan (when built)

- `hooks.e2e.ts`: fixture `.tiermux/hooks.json` — PreToolUse deny on `writeFile` produces a
  tool error the model sees; PostToolUse observe logs; exit-2 stderr reaches the model;
  non-zero exit is a warning, not a failure; consent gate blocks unapproved project hooks.
- Foundation + close-loop stay green (hook wrapping must not perturb the transcript
  invariants — a denied call is already a handled shape).
- `npx tsc --noEmit -p .` clean.
