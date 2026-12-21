# The Simple Core Reset (2026-08-24)

> **Audience:** any agent (or human) working on this repo after 2026-08-24. Read this before
> touching `src/agent/core/engine.ts`, adding a "quality" retry, or reviving a detector. It
> documents what the reset removed, what it kept, the invariants that must survive, and how to
> verify all of it.
## TL;DR — before / after

| | Before (`pre-simple-core` tag) | After |
|---|---|---|
| Turn engine | ~3,080-line loop: classify (LLM fallback) → mixture planner → attempt → narration/action/pasted/permission detectors → force-action nudges → same-model retries → Auto failover ladder → answer judge → escalation → forced synthesis → verify-fix rounds → plan repair | ~1,050-line file (turn logic ~350): ONE `streamText()` call; SDK owns the model loop |
| System prompt | ~6KB scaffolding tower (behavior.md 130 lines + research.md + skills + findings + terse tail) | `buildSimpleSystemPrompt()`: identity + ~10-line mode tail + today + project profile + memory + rules (~1.5KB) |
| Who judges the answer | The harness (detectors, judges, escalation) | **Nobody.** The model's answer ships. |
| Failure recovery | Behavioral retry ladder (A→B→C…) | Exactly ONE mechanical continuation on provider failure, transcript carried over |
| History | Competing semantic views (planner/judge/synthesis contexts) | ONE neutral `CoreMessage[]` transcript — source of truth |

Net: **−5,300 lines**. Rollback at any time: `git reset --hard pre-simple-core`.

## The architectural rule (enforce it in review)

**`src/agent/core/engine.ts` is a MECHANICAL EXECUTION ENGINE. It never judges.**
(Named `loop.ts` before the v3 rewrite; every reference to that filename below means
`engine.ts`. Corrected 2026-09-05 — the old name had outlived the file and was sending
readers to a path that does not exist.)

The loop MAY:
- execute tools and models
- preserve / prune / condense / fit context
- rotate providers (via the Router)
- recover from provider failures (exactly ONE continuation)
- enforce approvals and tool safety
- stop at hard execution limits (`stepCountIs(maxSteps)`, `planAccepted`, `notMakingProgress`)
- collect results

The loop MUST NOT:
- judge whether an answer is "good enough"
- detect "narration" and force action
- retry because output looks weak or incomplete
- synthesize a second answer because the first seems bad
- force a particular tool call
- escalate based on answer quality
- decide the model "failed" semantically
- manufacture additional task steps

**Mechanical execution recovery is allowed. Semantic answer judgment is never.**

If a real failure shape recurs, the rule is: add ONE small, evidence-driven guard — cite the
live repro in its comment — never rebuild a tower. If you find yourself adding a second
detector, stop and re-read this file.

## Invariants (each is test-locked — don't break them)

1. **Transcript is the source of truth.** ONE neutral `CoreMessage[]` history. Every model
   sees the actual execution history (SDK normalizes dialects). No per-model, planner, judge,
   or synthesis histories may be introduced.
2. **Cross-model continuity.** On a provider failure mid-task, the replacement model receives
   `[...messages, ...workMessages]` fitted via `fitMessages()` — user request, prior assistant
   output, tool calls, tool results. Proven by `simpleTurn.e2e.ts` Test D (a secret that exists
   ONLY in the failed model's tool result must appear in the replacement's request).
3. **Exactly ONE continuation.** Initial execution → one continuation → stop. No ladder, no
   behavioral retries, no answer-quality retries. Wire-level triggers can ask for that pass —
   provider failure, the Agent/Ask act/report gap, a Plan gap (a non-question plan turn that did
   not call `exitPlanMode`), a `finish_reason: length` cut, and a mode's stuck wrap-up
   (Ask, added 2026-09-21; Plan/Agent,
   added 2026-09-29) — but a turn gets AT MOST ONE, whichever fires first (`continued` in
   `engine.ts`; note that `onEnd` overwrites `outcome.finishReason` with the CONTINUATION's
   reason, so the triggers do not exclude each other on their own). A continuation that is
   itself length-cut ships truncated with finish `length`, which is what the UI's Continue
   affordance is for. `lengthContinue.e2e.ts` locks the no-chaining case.
4. **An abort is not a failure.** `isAbortError` + aborted signal ⇒ clean stop; it must never
   trigger the mechanical continuation (Test B).
5. **`askQuestions` is a legitimate terminal state.** The questions ARE the response; the turn
   ends; no auto-continuation, no forced answer (Test C).
6. **The incremental stream transcript must survive stream errors.** `onEnd` never fires when
   the stream errors, so a failed turn would lose its tool results. `unsettledWork` (filled in
   `onStepEnd`) is the fallback; keep it. (`streamWork`, named here before 2026-11-04, was no longer
   in the code, and agentBench showed `tools=24 steps=0`. `test:e2e:read-loop` 3c now pins this.)
   Continuation passes too: each folds its leftover `unsettledWork` back via `settleUnsettled`
   (2026-11-12 — a fix round that died on the wire lost its edit from the transcript; foundation 28d).
7. **A step-cap hit is a resumable pause, not a terminal stop.** `finishReason === 'max-steps'`
   ⇒ `paused: true` ⇒ the UI's Continue/Resume affordance.
8. **Verify runs once, then bounded mechanical fix rounds.** After a mutating turn, the
   project's verify command runs; a non-zero exit feeds the failure output back for up to
   `tiermux.agent.verifyFixRounds` (default 1 since 2026-09-06, was 2; 0 = off) same-routing fix rounds, re-verifying
   after each. The AGENT owns the recheck — the user is never handed a manual re-run. This is
   mechanical recovery, not judgment: the trigger is the command's exit code (the same signal
   planRunner's step retry keys on), never answer quality, and the routing constraints never
   change between rounds. (Reinstated 2026-08-25 with a live repro: a Laravel turn ended on
   "Shall I proceed…?" while `php artisan test` failed and the UI offered the user a
   "Re-run checks" button — the exact user-recheck burden this reset's rules say needs an
   evidence-driven guard.)

9. **A declared-complete todo is checked, not believed.** After an agent turn that used
   `todoWrite` marks todos complete, a read-only sub-agent (`audit`, agents.ts) looks for
   evidence of each in the workspace; a verdict of INCOMPLETE feeds back for at most ONE pass.
   Same family as invariant 8 and bounded the same way: the trigger is absent evidence in the
   FILES, never how the answer reads, and the gate is off outside agent mode, on abort, on a
   stuck stop, or when no todos were written. `tiermux.agent.auditTodos` disables it.
   (Added 2026-09-07 after repeated turns closed on "check X yourself" — pochi's completion
   audit, in this repo's bounded shape.) `foundation.e2e.ts` scenario 27d locks it.

## What was kept (do not "clean these up")

- **Sub-agents & multi-file:** `delegateTask`, the `explore` agent, `editFile`/`writeFile`, full
  `buildV3ToolSet`. (Corrected 2026-09-21: `implementPipeline`/parallel worktrees and a `createFile`
  tool are not in `src/` — `createFile` survives only as a legacy alias in `toolArgs.ts`.)
- **Router:** rotation, 429 handling, cooldowns, scoring, Auto mode (`createRouterProvider`)
- **Memory/context:** memory.md, project rules, session persistence, between-turn auto-condense
  (`condense.ts`), active-editor + diagnostics injection, @mentions, continue/resume context
  (a "deterministic project profile" is listed in older revisions of this doc but no such code
  exists in `src/` — verified 2026-09-21)
- **Token saving:** per-result output caps, `prepareStep` aging + prune (`ageToolOutputs`,
  `compactIfNeeded` in `core/compact.ts` — there is no `AnchorStore`/`blankStaleToolResults`;
  corrected 2026-09-21), `fitMessages`, cache-ordered prompt assembly (stable → volatile). Since
  2025-08-25 the adaptive prune budget (and the continuation fitter) subtract the MEASURED
  system+tools overhead from the window-fraction target, and the 12k floor no longer exceeds
  small windows — before that, every model below a ~45k window overflowed BEFORE pruning fired
  (the "loses context mid-turn" repro). A user-pinned `tiermux.agent.pruneAtTokens` keeps its
  literal meaning. At or below a 16k window (`SMALL_WINDOW_MAX`, engine.ts) the two coordination tools
  (`todoWrite`, `delegateTask`) are withdrawn from the offer via `activeTools`; every
  capability tool survives. `npm run test:e2e:tool-offer` pins it.
- **SDK-native mechanics:** `stopWhen` `[stepCountIs(maxSteps), planAccepted, notMakingProgress]`,
  `toolApproval` (permissions/policy.ts), `repairToolCall` (one model self-repair, budgeted)
- **UI contract:** `AgentResult` unchanged; `workReport` (ResultCard), `changedFiles`, todos

## What was deleted (do not resurrect without a live repro)

LLM classify fallback (regex `classifyTaskCore` remains) · mixture planner + todo seeding ·
`narrationWall` + all action/pasted/permission/decline detectors · force-action nudges ·
behavioral same-model retry + Auto failover ladder · answer judge (`fulfillment.ts` — file
deleted) · escalation · forced synthesis + SYNTH suffixes + `shrinkForSynthesis` ·
stuck/budget/exploration stops · repeat reminders · script-salad detector · in-loop plan
repair · LLM change recap · terse-replies tail · chatViewProvider's autonomous continuation
ladder, budget-stop compaction recovery, narration-stop resumable flow. (The pre-reset
verify-fix LADDER was deleted with the rest; the bounded exit-code-driven fix rounds of
2026-08-25 — see invariant 8 — are a different, single-purpose guard, not its resurrection.)

`behavior.md` / `research.md` / skills index / findings remain ON DISK as infrastructure
(the legacy `buildSystemPrompt` path still compiles and some suites use it) — they are simply
not in the live prompt.

## How to verify (run these after any loop change)

```bash
npx tsc --noEmit -p .
npm run test:e2e:foundation       # THE contract: tool→answer · abort · askQuestions · failover continuity
npm run test:e2e:close-loop       # act-gap / report-gap nudge — and the cases that must NOT be nudged
npm run test:e2e:length-continue  # finish 'length' → ONE continuation; no chaining with the nudge
npm run test:e2e:tool-offer       # mode-filtered toolset + the small-window coordination drop
npm run test:e2e:auto-continue    # unlimited auto-Continue gate + the cross-round stall ledger
npm run test:e2e:settings-defaults # shipped defaults are pinned; no declared setting is unread
npm run test:e2e:command-timeout  # commandTimeoutMs actually reaches the shell tool
npm run test:e2e:exit-plan-mode   # plan mode's tool boundary (docs/PLAN_MODE_TOOL_BOUNDARY_2026-08-31.md)
npm run test:e2e:compact-budget   # per-window prune target (executionProfile), not a flat constant
npm run test:e2e:router-sticky    # Auto keeps step 1's model for the turn; rotation is per turn, failover intact
npm run test:e2e:memory-learned   # corrections → .tiermux/memory.md, implicit routing signals
npm run test:e2e:weak-model-plumbing # null-strip repair, inputExamples on the wire, temperature guards, follow-up routing
npm run test:e2e:agent-registry   # built-in + .tiermux/agents/*.md sub-agents, tool narrowing, roster in delegateTask
npm run test:e2e:mcp-wire         # MCP tool-name cap/hash, per-request timeout, server instructions block
# infra: condense-split, fit-messages, routing-gates, rate-limit-zero, quota-persist,
#        edit-match, edit-gate, resolve-path, read-paging, checkpoint-persist, …
```
(The pre-2026-08-30 list here named `simple-turn`, `core`, `plan-runner`, `step-executor`,
`prompt-contract`, `prompt-diet` and `toolset-budget` — none of those scripts exist in
`package.json` any more. `npm run` is the authority; this list is a pointer, not a registry.)

All 63 suites green as of `a49eb5b`.

## Commit map

```
pre-simple-core (tag) ─ rollback point
dd8be42  simple-core              core rewrite + slim prompt + dead chatView branches
1a18cf3  simple-core-e2e          the 17-assertion execution-contract harness
7049b99  cleanup-judgment-machinery   14 suites retired, 12 dead settings removed
a49eb5b  plan-runner align + dead fulfillment judge removed
```

## Accepted trade-off (this is intentional, not a bug)

A weak model may answer "Sure, you should inspect X and Y…" instead of editing, and that
narration SHIPS as the answer. The harness does not decide "this model should have acted,
therefore retry." If users report a recurring failure shape, gather a live repro first, then
add ONE targeted guard citing it. The tower is gone; keep it gone.

## 2026-11-24 changes (AI SDK 7.0.107 → 7.0.181; all mechanical)

- **`ai` bumped to 7.0.181** (`@ai-sdk/provider` 4.0.39, `provider-utils` 5.0.83 — now also a direct
  dependency, because `ToolResultOutput` was imported from it while it was only transitive). Free
  wins, no code: the SDK no longer validates the whole transcript against the message schema on
  every step (7.0.155), and a cancelled generation stops pending tool-call repairs (7.0.108).
- **`instructions` replaces the deprecated `system` option** at the three call sites (engine.ts,
  subagent.ts, planStructurer.ts). Same prompt position; only the name changed.
- **A stream that ended without its completion signal is a provider pause.** ai ≥ 7.0.149 reports
  `finishReason: 'interrupted'` when a provider stream closes before its finish frame. It is handled
  like a mid-turn failure: `stopReason: 'provider'`, Continue shown, and no continuation, verify,
  audit or reasoning fold on top of a prefix. Two things that case alone produces, both structural:
  - The cut step's tool calls streamed but never executed. Each now gets a terminal `error` tool
    event (otherwise its `running` event spins forever — the 2026-09-19 tool-error shape) and is
    dropped from the transcript (an assistant tool call with no result is rejected by providers on
    Continue, and must not count as work).
  - The cut pass contributes only its own last step's text; an earlier step's planning narration is
    not the reply to a turn that never finished.

  Test: `test:e2e:read-loop` 3d. `routerProvider` reports it when a stream closes with NEITHER a
  `finish_reason` NOR a `[DONE]` terminator (`readSseStream` returns which of the two ended the
  stream; a provider that ends on `[DONE]` without a finish_reason is complete, not cut). A cut
  tool step reports `interrupted` rather than `tool-calls`, so its calls are never executed.
  Test: `test:e2e:router-sticky` 30–33.
- **A message sent mid-turn can join the running turn (ai v7 steering).** The engine hands the host
  `AgentOpts.onSteerReady(steer)`; `steer(text)` adds the text to the model's input at the NEXT step
  boundary, so the user corrects course without waiting for a whole turn (minutes on a 200-step run)
  or pressing Stop. The host steers only a plain message in the running turn's mode — a slash
  command, an attachment or a mode change queues for its own turn as before (`session/steer.ts`).
  The steered message is kept in the transcript exactly once, before the reply it shaped. It is
  input, never a judgment: the loop does not read it. Tests: close-loop (engine), `test:e2e:steer`
  (which messages steer).
- **Not done, on purpose:** forwarding `toolChoice` to the wire (`tool_choice`). Every request error
  runs `recordOutcome(false)` + `noteModelFailure`, so a provider that rejects
  `tool_choice: 'required'` would be cooled down for our own unsupported parameter.

## 2026-11-12 changes (mechanical; source study of five open-source agents)

- **Step cap restored as a runaway backstop: default 200** (`DEFAULT_MAX_STEPS`). The 2026-11-11
  "no cap" default removed the only bound on a fail/succeed/fail alternation, which
  `notMakingProgress` cannot see (any success clears its table). Invariant 7 applies to a hit;
  `maxStepsPerTurn: 0` still removes the cap. Plan's separate reading budget was removed 2026-12-21
  (see below).
- **Focus pulse deleted** — it was a periodic in-loop reminder with no live repro, i.e. the deleted
  "repeat reminders" family.
- Tool-level only (no loop change): head+tail command output, schema coercion in repair's no-model
  pass, no model repair for output-limit-truncated calls, editFile/readFile hints. See CHANGELOG.

## 2026-11-04 additions (all mechanical; repro: agentBench, keyless free tiers)

- **Auto waits for capacity.** When every model is cooling down, one step waits for the first due
  back, up to `CAPACITY_WAIT_MAX_MS` (routerProvider.ts). It never waits after text or reasoning has
  streamed, for a pinned model, or past Stop. Test: `test:e2e:capacity-wait`.
- **One retry on a network drop.** When every candidate of a step dropped with no HTTP status, the
  step retries once after 2s (routerProvider.ts), pinned models included.
- **Bounded auto-Continue (host, not the engine).** `shouldAutoContinue` presses the existing
  Continue button at most `tiermux.agent.autoContinueRounds` times per message (default 2), in agent
  mode, after files changed or a todo completed, never after Stop or a `stuck` stop. It replaces
  the "never auto-resume" rule at the owner's request: the Continue button itself was the complaint.
  Test: `test:e2e:auto-continue`.
- **A fallback does not keep the turn.** A model that took over by failover stays sticky only while
  the models preferred over it cool down; the next step after one is back re-resolves the chain
  (`displaced`, routerProvider.ts). A model that served first choice stays sticky as before. Test:
  `test:e2e:router-sticky`.
- **The todo list stays one list.** `mergeTodos` (todoWrite.ts) keeps an item's wording and position,
  keeps a finished item finished and appends only new work, for the rest of a turn and across a
  Continue. A fresh user message still starts its own list. Test: `test:e2e:todo-merge`.
- **A provider stop is a resumable pause.** A later-step failure reports `stopReason: 'provider'`
  with Continue, skips the verify and audit gates, and no longer promotes reasoning to the reply.

## 2026-09-21 additions (all mechanical; live repro: "the agent deletes existing code")

Root cause: `writeFile` replaced whole files from a model whose earlier `readFile` had been elided
by `ageToolOutputs` / tier-2 prune / condense. Fixes, none of which judge answer quality:

- `writeFile` refuses an existing non-empty file unless the step transcript (`options.messages`,
  post-`prepareStep`) holds a verbatim, complete, still-current copy of it — or the model's own last
  write. Text comparison only (`tools/v3/visibleRead.ts`); no transcript → no guard. Test:
  `npm run test:e2e:write-stale`.
- Tier-2 prune only drops read/search/shell results (`PRUNABLE_TOOLS`); edit records survive. Aged
  stubs name `offset`/`limit`; `delegateTask` reports are never aged; a stubbed read re-run does not
  count toward `REPEAT_READ_LIMIT`. Test: `test:e2e:compact-keep`.
- `<session_files>` block (host-supplied via `AgentOpts.sessionFiles`): files changed this session with
  their on-disk line count. Test: `test:e2e:session-files`.
- `exitPlanMode` rejects a plan naming paths/lines that do not exist (`planPathCheck.ts`). Test:
  `test:e2e:plan-paths`. Plan turns keep their exploration in history on approve/defer.
- Sub-agents get a tool-less final step that asks for the report. Ask-turn Continue resumes in Ask.
- Read-only tools `outline` / `findSymbol` / `references` / `definition` (language servers, with a
  regex fallback for `outline`); `readFile` leads a big file's first page with a symbol map. Test:
  `test:e2e:code-intel`.
- Deliberately NOT changed: plan mode still asks before EVERY shell command (foundation scenario
  19d pins it); small-window tool trimming still keeps every capability tool.
- **Ask mode ends with an answer.** Live repro 2026-09-21 (ask, ~6 min, 70+ tool calls, the same four
  files re-read 7-9× each, no answer). Two causes, both fixed: (1) an earlier attempt to evict the
  dedupe cache when a read was stubbed reset the repeat count and removed the backstop entirely —
  reverted, pinned by `test:e2e:read-loop`; (2) tool output is no longer aged by a fixed count
  (Ask/Plan kept 10, Agent 3 — the same loop recurred live on a read-only agent question,
  2026-09-29). Since 2026-09-29 every mode keeps it verbatim until the transcript passes
  `AGING_BUDGET_FRACTION` × pruneTarget (~60% of the window), then stubs the OLDEST big results first;
  the last 3 tool messages are always kept. Between turns, results persist whole up to the per-tool
  maximum (30k, `capForHistory`) instead of 2,000 chars, so a follow-up turn sees what the last one
  read; auto-condense and the context meter judge `condensableTokens` (tool bodies counted to 2,000
  chars) so big file content is stubbed at step time rather than triggering a summary. Pinned by
  `test:e2e:tool-output-aging` (9) and `test:e2e:condense-split`.
  When the repeat guard still stops an ask turn with no answer it gets ONE tool-less continuation
  (`STUCK_WRAPUP`). The turn still reports `stopReason: 'stuck'`/paused, so Continue stays. Plan gets
  the same single
  continuation since 2026-09-29, forced onto `PLAN_CLOSERS` (`STUCK_PLAN_WRAPUP`): a mock probe showed
  a stuck plan turn ending with no plan, no text and no continuation, because the plan-gap nudge is
  gated on finish `'stop'` and a guard stop finishes `'tool-calls'`. Agent gets it too (2026-09-29,
  live: a read-only agent question looped ~2 min and ended on "Stopped: no progress" alone), tool-less
  (`STUCK_AGENT_WRAPUP`: what changed, what is left with path:line) — the guard would cut a tool pass
  after one step and the verify gate skips stuck turns, so an edit there would ship unverified.
- **Code intelligence, no extra rounds (2026-09-21).** Five read-only language-server tools —
  `outline`, `findSymbol`, `references` (with `kind`: references | implementations | incomingCalls |
  outgoingCalls), `definition`, `hover` — plus one METHOD line telling the model to prefer them when it
  knows a name. A server that returns nothing produces an IMMEDIATE "use grep or glob" message: no wait,
  no retry, no `openTextDocument` (zero added latency), and a `codeIntel.empty` diag line so the
  frequency can be measured before any retry is justified. `grep` keeps its default scope; an EMPTY
  result now notes that .gitignore'd/hidden files were not searched, and `includeIgnored:true` opts in
  (still excluding node_modules/.git). Expected effect (fewer exploratory calls) is a hypothesis, NOT
  measured: compare `engine.turnEnd … steps= tools=` for the same questions before/after (needs
  `tiermux.agent.diagTrace` on). Deliberately NOT added: verification chips/buttons, a verifier agent,
  extra model rounds, new step caps. Tests: `test:e2e:code-intel`, `test:e2e:grep-options`.



## 2026-12-08 — auto-Continue is unlimited, bounded by WORK (owner request)

Live complaint: "after a few rounds Continue appears — I don't want that; it should keep working,
and only hand back to me when it is going in circles." The 2026-11-04 rule (at most
`tiermux.agent.autoContinueRounds` = 2 host-pressed continues per message) was the cause. What
changed, all in the host (`session/autoContinue.ts` + `chatViewProvider.wantsAutoContinue`) —
**the engine was not touched**, and no new judgment was added:

- **`AUTO_CONTINUE_UNLIMITED = -1` is the default.** `max < 0` means "no round budget"; `0` still
  means "always wait for me"; a positive number is still a hard cap. `package.json` and the
  settings UI now declare -1 as the default, minimum -1.
- **The per-round progress gate is unchanged:** a round continues only if it changed a file or
  completed a todo, never after Stop, never on a `stuck` stop, never in ask/plan mode.
- **ONE new mechanical bound — the stall ledger.** "This round changed a file" alone is satisfied
  for ever by a ping-pong between the same two files. The host now keeps, per message, the paths
  and completed todos it has already moved (`Session.autoLedger`, reset by a user send). A round
  that adds no NEW path and no NEW todo is stalled; `MAX_STALLED_ROUNDS` (2) in a row ends the
  chain and the Continue button takes over with the full transcript. Two, not one: a fix round
  that re-touches a known file (edit → verify fails → edit) is normal work. The trigger is the
  work ledger, never how the answer reads.

`test:e2e:auto-continue` pins every case, including "round 40 still continues" and "two stalled
rounds hand the turn back". `scripts/agentBench.ts` keeps the same ledger so the bench measures
what the host does.

## 2026-12-21 — natural loops, quality defaults, mode continuity

- **Per-mode reading budgets removed.** Ask and Plan had wrapped after a fixed 15 reading steps,
  which cut off legitimate investigation and added synthetic wrap-up turns; the user asked for
  the natural loop other coding agents use. Removed `READING_STEP_BUDGET`, `readingBudgetFor`,
  `BUDGET_WRAPUP` and `PLAN_BUDGET_WRAPUP`. All three modes now run to the shared 200-step
  runaway backstop and pause there (resumable in Ask/Plan too), with `maxStepsPerTurn` as the
  only step control. The repeat/stuck guard and its one continuation remain; Plan's stuck
  continuation still forces `PLAN_CLOSERS` so a guard-stopped plan cannot vanish. Pinned by
  `test:e2e:read-loop` (16 reads succeed in Ask/Plan; an explicit 4-step cap pauses all modes).
- **Unset reasoning defaults to medium on every lane.** Free reasoning lanes had been set to
  `low` on 2026-12-13 for latency; the user prioritized reasoning, thinking and coding quality.
  Explicit user choices still win. Pinned by `test:e2e:router-sticky` (51/52).
- **Agent prompt states the quality bar.** For a non-trivial edit the model thinks through the
  design and affected call sites, writes complete code (no stubs/TODOs), handles edge cases,
  verifies APIs in the repo and keeps the diff scoped. No new controller or judge was added.
- **Ask's silent close gets ONE mechanical continuation.** This applies the existing Agent
  act/report-gap trigger to Ask: no tools + empty text (`actGap`) or tools + empty text
  (`reportGap`) on a `stop` gets one tool-less pass asking for the answer. Non-empty Ask prose is
  never nudged (the earlier close-loop contract). The continuation is still bounded by the single
  `continued` flag; plans keep their no-nudge-for-questions behavior.
- **Sub-agents now use their 30-step cap by default.** Explore and review set no `maxSteps`, so the
  runner fallback gave them 8 — seven working steps before the tool-less report step — while the
  changelog and the hard cap both said 30. The fallback matches the cap; audit keeps its explicit
  6. A sub-agent's isolated context, not its step count, is the cost the parent pays. Pinned by
  `test:e2e:delegate-task` (4g).
- **Mode continuity outside the loop.** `lastMode` and `resumeMode` are now persisted with the
  session, so a mode switch after a reload still tags the transcript and a paused Ask/Plan turn
  cannot resume with Agent tools. Continue always reflects the mode it actually runs in (the old
  Agent-only `setMode` guard left Ask showing while Agent ran). Approving a plan records Agent as
  the last mode. Editor commands now post their mode to the composer, Explain uses Ask (it used
  Plan only because Ask did not exist), and editor actions no longer force reasoning `off`.
  In the webview, an explicit reasoning choice survives mode switches; only an automatic/unset
  choice resets to `routerProvider.effortForCandidate()`'s medium default. Likewise, the
  automatic `Off` forced by a non-reasoning pinned model clears when the user picks a model that
  can reason — it was never a user choice. A clicked `Off` still wins.
