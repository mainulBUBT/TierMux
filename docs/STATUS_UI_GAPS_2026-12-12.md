# Agent status UI — missing vs latest patterns (2026-12-12)

Checked TierMux's live status surface (rolling verb, elapsed timer, tool verb,
Thinking→Thought reasoning block) against Cursor / Claude Code / 2026 agent-UI
parity patterns. Matched items need nothing; gaps below are UI-layer only —
engine untouched (core rule: no narration/quality judging).

## Missing

1. **Live token count in status line** — latest working line = verb + elapsed +
   output tokens + running tool. TierMux shows verb + elapsed + tool only.
   Needs host to post cumulative output tokens during the turn.
2. **"Thought for Ns" duration** — collapsed reasoning block shows plain
   "Thought". Add duration (startedAt already tracked).
3. **Interrupt hint** — "Esc to stop" style hint in the status line (Claude
   Code pattern). TierMux has none.
4. **Shimmer on running label** — latest UIs shimmer the active text. TierMux
   types verbs but has no shimmer animation.

## Already matched (no action)

- Rolling whimsical verbs with typewriter effect (Claude Code style, ahead of CC)
- Elapsed timer ticking while working
- Running tool owns the label with its own verb
- Reasoning streams live ("Thinking"), collapses to "Thought" when done
- "Worked for Ns" finalize line
- Mid-turn steering: send while busy queues, engine folds it into the running
  step's input (ai v7 steering); queued badge confirms acceptance

## Steering delivery bug (live repro 2026-12-12)

- Symptom: mid-turn message shows "queued" and stays stuck; steering does not
  land right away.
- Root cause: host `await`s the SDK steer promise, which resolves only at the
  next step boundary (after current step + tool calls) — minutes during a tool
  run. No feedback until then; bubble sits in the webview queue.
- Requirement: steering must go immediately (interrupt a no-output model call),
  feedback must show steering at once, and the bubble/echo must land only when
  the agent verifiably received it (delivered outcome) — otherwise lossless
  queue fallback runs it as its own turn.

## Resolved (2026-12-12)

- Steering hole: engine captures delivered-but-unconsumed steers in onEnd; one mechanical
  delivery pass runs them; any residue folds into history. Host no longer awaits the steer —
  "Steering…" chip at once, echo only on confirmed delivery (`interrupt: true` for no-output calls).
- 1. Live token count: engine `onTokens` (cumulative output) → host `turnTokens` → status line.
- 2. "Thought for Ns": reasoning blocks record start time; the busy-settle path falls back to it.
- 3. Esc hint: "esc to stop" in the status line + Esc in the composer now cancels (autocomplete Esc still wins).
- 4. Shimmer: luminance-only opacity pulse on the status label (plain colour kept, 2026-09-04 direction).
- Verified: tsc clean, production build, steer + foundation 33/33 + close-loop pass.
