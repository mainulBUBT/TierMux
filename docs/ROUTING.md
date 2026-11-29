# Routing

How TierMux picks a model for each turn, what it does when one fails, and how to read the
"Why this model?" popover. For provider setup, see [PROVIDERS.md](PROVIDERS.md).

---

## How routing works

```
 message ─▶ CLASSIFY ─▶ BUILD CHAIN ─▶ SEND ─▶ FAIL-OVER ─▶ COOL DOWN
             │              │            │         │            │
        question? edit?  pinned →     stream    availability   per-model
        agent run? image task table →  to the   AND quality    30s → 2m
                       enabled tail   provider   failures      backoff
```

TierMux runs **two** selection paths, on purpose.

### A. Chat & agent turns — the v3 picker (`src/router/picker.ts`)

Deliberately readable: you can look at the table and know which model answers what.

1. **Classify** the message into one of eight task kinds — `trivial`, `chat`, `agent`,
   `coding`, `debug`, `plan`, `longContext`, `vision`. Regex-first (English **and**
   romanized Bengali), with an optional cheap-LLM double-check on low-confidence turns
   (`tiermux.classifierModel`).
2. **Build the candidate chain**, in this order:
   - your **pinned** model, if you picked one from the model dropdown;
   - the **task table** entries for that kind (curated best-first per kind) — rotated turn by
     turn among themselves (see "Equal-rank head rotation" below: the same rotation the tail
     uses also covers the table now, not just what comes after it), with a declared-quota
     nudge that lets a fresher sibling jump ahead of one running low;
   - **every other enabled, usable model**, sorted by the catalog's measured
     **intelligence rank** (best first) and remaining declared quota, unranked models keeping
     your settings order.

   The table **head is gated, layer-wise per task kind** (static catalog data — tiers and
   speed ranks, no learned signal): on tool turns, `small`/`unknown`-tier models never lead;
   real work (`agent`, `coding`, `debug`, `plan`) leads only with `frontier`/`strong`, and
   `chat`/`longContext` with `mid` and up. A below-floor tier can still lead when it is fast
   (`speedRank ≤ 2` — the groq/cerebras heads are mid-tier precisely because latency is the
   product there), and no interactive kind leads with a `speedRank ≥ 4` row at all. Skipped
   rows stay in the tail as failover, so the chain never empties.

   **Large windows lead** (2026-09-24): after those gates, a model with a declared window of
   128k+ goes ahead of a smaller or undeclared one — in the table and in the tail, ahead of
   tier and rank. A small window forces early compaction and the session forgets what it read.
   Rotation still spreads quota, but only among peers of the same window class.
3. **Filter** as the chain is built. A candidate is dropped — with the reason recorded for
   the popover — when it is: excluded for this retry, on a switched-off provider, missing
   a stored key, inside a failure cooldown, not enabled, or marked
   `supportsTools: false` on a turn that offers tools.
4. **Fit** the chain to the prompt: a candidate whose declared context window cannot hold the
   request (+25% for the reply) moves behind the rest — never out, so the chain never empties.
   Unknown windows keep their place. Auto's first step is also compacted against the window of
   the model the picker is about to try, not a flat 32k fallback.
5. **Send** to `chain[0]`. Everything after it is failover order.

**Two failover rules**, both reported back into the per-model cooldown:

- **Availability** — 429, 5xx, 401/402/403, 400, network error or timeout → next candidate.
  (401 first rotates keys *within* the provider — it may be one dead key, not a dead provider.)
- **Quality** — the model returned *nothing usable*: no text, no tool call, no foldable
  reasoning → also skipped in favour of the next candidate.

**Per-model cooldown** — the only resilience state the picker keeps: exponential backoff
from 30 s, capped at 10 min, reset on success. In-memory only; this is “don't hammer a
model that just 429'd”, not durability.

**Failover walks platforms round-robin**, not the flat chain order. Round 0 takes *every*
usable platform's best model; later rounds take each platform's second, third, and so on,
bounded at 20 candidates. Without this, a provider with twenty enabled models eats the
whole chain and dies in four seconds while two dozen keyed providers sit untried. Each
candidate gets 60 s to answer with headers (raised from 25 s after a live gateway needed 10 s
plus keepalives), and the whole chain stops STARTING new candidates after 120 s — a candidate
already streaming is never interrupted, TierMux just declines to open another one.

The failover time bounds are settings since 2026-09-22: `tiermux.agent.connectTimeoutMs`
(60 000, per-candidate time to headers), `tiermux.agent.firstContentTimeoutMs` (30 000, time
to the first real content chunk once a stream started) and `tiermux.agent.chainDeadlineMs`
(60 000 since 2026-11-11, was 120 000; stop starting candidates). A fourth was added
2026-11-24: `tiermux.agent.streamIdleTimeoutMs` (60 000, silence AFTER the first content
chunk). The first three only cover the START of a stream, so a connection that went silent
mid-answer hung until Node's own 5-minute body timeout and then failed the turn without
failover. Now the stalled stream is abandoned, the staller goes into cooldown, and the next
model continues behind the visible `*(connection to the model dropped — continuing with
another)*` seam. It is counted from the most recent chunk, so a slow but flowing reply is
never cut; 0 disables it.
Custom/local endpoints are exempt from all four. With `tiermux.agent.diagTrace` on, the
diag channel also logs per-candidate first-chunk times (`rp.ttft`), per-candidate settle
times (`rp.candidate`) and per-step wall-clock with its model-vs-tool split (`engine.step`) —
read-only observability; selection stays un-learned by design.

**Delayed hedging is ON by default** (2026-12-08): `tiermux.agent.hedgeAfterMs`, default 8 000,
`0` turns it off. A slow START is the one wait serial failover cannot hide — the head is silent and
the next candidate is not even dialled until a 30–60 s gate cuts it. With hedging on, a candidate
that has produced nothing `hedgeAfterMs` after its request opened starts the NEXT candidate as a
standby; whichever produces content first serves the step. The loser is aborted before it has shown
anything (no seam, no duplicate), the standby's already-received chunks are adopted by the normal
loop (it is never dialled twice), the silent head takes a cooldown and the swap is reported as a
failover. It costs one extra request on exactly the steps where the head was that slow. Exempt: a
pinned model, and a custom/local head — a cold local load is not a stall. Test:
`test:e2e:router-sticky` 34–40b.

**A cut stream is reported as cut.** ai ≥ 7.0.149 has the `interrupted` finish reason for a
stream that ended without its completion signal. `readSseStream` returns whether the provider's
`[DONE]` terminator arrived or the connection simply closed, so a reply that closed with neither a
`finish_reason` nor a `[DONE]` is `interrupted` (the engine pauses it with Continue) while a
provider that ends on `[DONE]` without a finish_reason is still a complete reply. Test:
`test:e2e:router-sticky` 30–33.

**A torn-down socket is a failover, and Stop is not a failure.** Both found by a live probe on
2026-11-25 (a real local socket destroyed mid-reply), never by a stub. When a socket dies
mid-reply, Node's fetch fails the body read with a bare `TypeError: terminated` and hides the
reason in `cause` (`SocketError: other side closed`, `UND_ERR_SOCKET`); none of the network
patterns matched it, so the turn did not fail over. `isConnectionDrop` now recognises that error
and `isFailoverWorthy` accepts it. A drop after the provider's own finish_reason is a complete
reply on a badly ended body and is kept. A pinned model runs alone, so its drop is its own failure
with no seam and no failover notice; the seam is posted only when the next candidate is actually
dialled. An abort (`options.abortSignal`) is the user's Stop and no longer records a failure
against the model that was answering. Test: `test:e2e:router-sticky` 41–46.

### B. Utility calls — `routeOnce` (`src/agent/core/routeOnce.ts`)

Chat titles, commit messages, inline completions, inline chat, conversation compaction, plan
structuring and grounding verification are one-shot, non-agentic calls. They go through
`routeOnce`, which is the picker's chain executed once: failover across candidates, per-key
rotation, and dropping a platform for the rest of the call when it answers at the account level
(401/402/403) are all the default — there are no options to turn them off.

> Until 2026-09-05 this path was a **second, separate router** (`src/router/router.ts`) carrying
> learned-metrics machinery the picker never had: Wilson lower-bound success scoring, dual-window
> EWMA latency tracking with drift detection, cached preflight health pings, delayed hedging, and
> a persisted metrics store. It was retired whole — two routers meant two failover behaviours, two
> cooldown stores and two sets of bugs for one product. `tiermux.agent.smartScoring` and
> `tiermux.hedgeDelayMs`, which configured it, are gone with it.

### Token budgeting

- Every prompt is **fitted to the target model's own context window** before sending — per
  model, not one global size. The **latest** user message (the task) and the **first** user
  message (the anchor, or the rolling summary once compaction has run) are reserved and can
  never be evicted.
- Long sessions **auto-compact** older turns into a summary once they pass
  `tiermux.agent.autoCompactThreshold` (default 80 % of the window).
- Bulky tool output is **compacted in two tiers**: tier 1 shrinks command output to
  head + tail; tier 2 (only if still over budget) reaches further, keeping file reads and
  edits — the evidence later steps reason over — intact as long as possible.
- Ambient open-editor context is sliced to a character budget.
- Sub-agents return **only their report**, so the main conversation stays small.

---

## “Why this model?”

Every assistant message footer carries a **routing icon**. Click it and a popover explains
the selection for that turn — the winner *and* why every other candidate lost.

```
Why groq::openai/gpt-oss-120b?
 ✓ groq::openai/gpt-oss-120b
   Score 1.00 · Capability 1.00 · Runtime ×1.00 · Confidence 0%
   task table (coding) — serves this turn
 · cerebras::gpt-oss-120b
   Score 1.00 · Capability 1.00 · Runtime ×1.00 · Confidence 0%
   task table (coding) — failover #1
 · google::gemini-2.5-flash
   Score 0.80 · Capability 0.80 · Runtime ×1.00 · Confidence 0%
   enabled tail · intelligence rank 2 — failover #2
 · openrouter::…
   Score 0.00 …
   no API key stored for this platform
```

**The four numbers**

| Field | Meaning |
|---|---|
| **Score** | Final ranking = Capability × Runtime × your preference. Highest wins. |
| **Capability** | Catalog fit — intelligence rank, speed, tool/vision support, context window. Static: it does not move with latency or health. On the picker path it is `(6 − intelligenceRank) / 5`. |
| **Runtime** | Live health multiplier learned from real requests — success rate, latency vs the model's *own* baseline, rate-limit/key availability, provider health. ~1.0 healthy, lower = degraded now. |
| **Confidence** | How much real data backs Runtime. Low % = little history, so Runtime leans toward a neutral default instead of over-reacting. |

Hovering any number shows that same explanation inline.

> **Reading the numbers honestly:** **Runtime is always a neutral 1.0 and Confidence always 0.**
> Nothing keeps a learned health multiplier any more — the scoring Router that produced real
> values for them was retired (see §B) — so ordering comes from the task table and intelligence
> rank, and the `reason` line is the only real signal. The two columns are kept in the payload
> (`src/router/picker.ts`) so the card's layout and the message contract stay stable.

**The reason line** is where the actual answer lives:

| Reason | What happened |
|---|---|
| `pinned by you — serves this turn` | you chose it in the model dropdown |
| `task table (coding) — serves this turn` | the curated first choice for this task kind |
| `enabled tail · intelligence rank 2 — failover #2` | reached by rank after the table |
| `not enabled in Manage Models & Keys` | its checkbox is off |
| `provider switched off in Manage Models & Keys` | the provider switch is off |
| `no API key stored for this platform` | keyed provider, no key |
| `in failure cooldown (recent errors)` | it failed recently and is backing off |
| `catalog says this model cannot call tools` | this turn offers tools; it can't call them |
| `mid tier, speedRank N — below the agent head floor; tail failover only` | below the task kind's minimum tier AND not fast enough to buy its way in — tail, never head |
| `speedRank N — too slow to lead a coding turn; tail last resort` | slow row on an interactive kind; sorted last in the tail |
| `tool-incompatible platform` | it advertised tools then rejected the payload — quarantined |
| `excluded for this retry` | already tried and failed on this turn |

So “it stopped using my model” always has a printed answer, one click away.

---

## Algorithms & techniques

All implemented natively — there is no external routing service in the path.

| Technique | Where it runs | Role |
|---|---|---|
| Regex-first task classification, bilingual (English + romanized Bengali) | every turn | picks the task kind without a model call; routing is language-invariant |
| Task table → intelligence-rank tail | picker | curated first choice per kind, then the whole enabled pool best-first — never a dead end |
| Availability + quality failover | picker | an empty-but-HTTP-200 answer fails over exactly like a 429 |
| Exponential per-model cooldown (30 s → 10 min) | picker | stops hammering a model that just failed; resets on success |
| Round-robin platform diversity in the failover scan | picker | one provider's twenty models can't consume every retry |
| Per-key rotation with per-key cooldown | secret store | a dead/limited key rotates inside the provider before the platform is written off |
| Equal-rank head rotation | picker | among models tied on intelligence rank — task table entries for the kind included — successive turns start at a different one, so quota spreads without the rationale naming a model that never ran |
| Declared-quota headroom nudge | picker / rate tracker | a candidate under ~25% of its declared rpm/rpd yields to a sibling with meaningfully more room, before `canSend`'s hard cliff would force a failover — deterministic, off the catalog's declared limits, not a learned/live signal |
| Time-boxed tool-incompatible / deprecated quarantine | secret store | models that advertise tools then reject them (or 404) self-heal after the window |
| Conservative rate-limit floors for unknown quotas | rate tracker | a catalog limit of `0` means “unknown”, not “unlimited” — guessing low is the safe direction |
| Window-fit candidate ordering | router provider | a long transcript goes to a model that can hold it instead of being pruned down to a small one |
| Per-model context fitting with reserved anchors | budget | the task and the conversation anchor can never be evicted by a fat tool result |
| Two-tier tool-output compaction (head + tail) | compact | command output shrinks first; file reads/edits stay verbatim as long as possible |
| Rolling-summary auto-condense | condense | older turns become a summary that carries the touched-file list forward |
| Local-server context-window probing | providers | asks LM Studio / Ollama / llama.cpp / KoboldCpp / vLLM what window is *actually* loaded |
| Streaming `<think>` stripping | router | reasoning tags that span chunks are folded, not dumped into the answer |
| Task-pattern sub-agents (`delegateTask`) | tools | isolated research workers; only their report reaches the main context (~85–95 % fewer tokens on research passes) |
| Explicit plan boundary as a tool call (`exitPlanMode`) | plan mode | the model *declares* the plan; the host never classifies prose to guess whether a reply “was a plan” |
| Cassette record/replay + scripted mock fixtures | tests | real agent loops exercised with zero API tokens |
