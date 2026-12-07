# Adversarial Review Failure Policy

**Applies to:** adversary review paths masterplan owns — per-task execution review (the native
review seam from `mp dispatch-wave` / `reviewNativeResult` when `state.review.adversary` is
enabled) and whole-branch finish review (`run_adversary_review`, §2c). A fleet risk-sizing
record (`record-gate-review --status=not-needed`, whole-wave `stakes: "none"`, or
`finish-step --review-not-needed`) is an explicit audited decision that the review is not
required, allowed only when host dispatch-map discovery is `configured`, and bound to the
artifact hash or commit tip. It is not an outage skip and is refused on an unconfigured host.
On configured hosts, review
intent is discovered from C1 (`MP_DISPATCH_MAP`, else `~/.pi/workflows/dispatch-map.json`; phase
`challenge`) and executed by the Pi governed boundary; unconfigured Claude Code and Codex hosts use
host-native selection. No model is named in masterplan.
**Scope:** review-lane outcomes after masterplan has handed the exact review payload to the
harness-native reviewer. Transport-level 429 / 5xx / TCP timeout retries remain in
`docs/conventions/api-retry-policy.md`.

---

## Ownership split

| Concern | Owner |
|---|---|
| Chunk sizes, retries, reconciliation, findings extraction, verdict semantics, harness metadata | harness-native adversary review / governed boundary — see `/srv/workflows/policy/dispatch.md` and C1 discovery (`MP_DISPATCH_MAP` / `~/.pi/workflows/dispatch-map.json`) |
| Capture full edit-locus diff, hash it, run the native review, project + persist, populate `blocking_reviews[]`, re-entry guard | **masterplan** (`lib/task-review.mjs`, `lib/dispatch-wave.mjs`, `lib/wave-commit.mjs`) |
| D6 undeclared-write revert | **masterplan** — independent of review outcome |

Do **not** restate the harness's review-engine rules here. Masterplan is the caller and durable
recorder; the harness executes the review.

---

## Canonical execution-review contract (masterplan side)

Per-task execution review is **mandatory when armed** (`state.review.adversary` / review on). For
every `done` task:

1. Capture the full edit-locus working diff (tracked + untracked; never scope-filtered).
2. Bind identity as `run + task + sha256(exact payload)`.
3. Run the harness-native adversary review through `run_native_reviews` (or reuse a completed
   structured event for the same key). If a call returns no usable receipt, retry that review call
   under the host's rules before submitting the batch; do not retry implementation or reviews
   already held. Submit an `error` receipt only when a usable review cannot be obtained; it stops
   the run.
4. Project the harness review record into the compact canonical shape:
   `verdict ∈ { approve, rework, reject, error }` plus findings and harness metadata.
   On a newly submitted receipt, `approve` with blocking findings and `rework` with
   none are malformed and block; `reject` with none stays valid. A pure fleet reviewer
   receipt (`disposition`, `blockers[]`, `advisories[]`, non-negative integer
   `regions_unreviewed`) is accepted here and mapped onto the canonical verdict
   (`accept` → `approve`, `revise` → `rework`, `reject` → `reject`,
   `inconclusive` → `error`). A receipt that mixes fleet keys with `final_verdict`,
   `findings`, or `blocking_findings` fails closed. Stored reviews are read as they were before.
5. Persist before `recordWaveResult`.

A submitted `review` that is not an object counts as no review.

Wave-completion mapping (`recordWaveResult`):

- `approve` with healthy, complete harness coverage → no `blocking_reviews[]` entry.
- `rework` / `reject` → task + structured findings in `blocking_reviews[]`.
- `error` → task + failure reason in `blocking_reviews[]`.
- Incomplete harness coverage (degraded, timed out, stalled, deadline exceeded, unreviewed
  regions, extraction degradation) → block even if a contradictory `approve` appears.

**A mandatory execution-review failure blocks its task.** In ordinary recording, `mp` returns
`rework_blocked_tasks` only when every blocking review is a completed `rework` or `reject` from
an available reviewer with complete coverage and a receipt named in the recording's audit.
Rework the named tasks and redispatch only those. Surface a finding that persists after an attempted
fix, along with that fix, instead of starting another rework. `mp` returns `ask:'blocking-reviews'`
when a block has no usable review, has incomplete coverage, or lacks a recorded receipt. Every
blocking review in a wave without review lacks a receipt. A re-driven stored result follows the
same rule; it can select a durable receipt if review is enabled. The ask also covers refused
partial recording, a standing block on unchanged bytes, and committed-recovery rework. Honour the
ask whether the recorder returns it immediately or `mp continue` replays it. Do not advance past
it. Skipped reviews never satisfy re-entry.

When any entry in an ordinary ask fails the applicable checks, all entries carry `usable`:
`false` names a missing requirement in the reason; `true` means blocked by findings. The label
checks verdict, reviewer availability, coverage, and receipt in a submitted recording. A standing
review already has a receipt, and a fresh review shown alongside it by the native review seam is
labelled without requiring a receipt, since that response does not record it.

Review remains read-only: it never implements a task and never commits. Implementation stays
inline. D6 still reverts undeclared writes after review, independent of review approval.

Every ingestion path shares the same orchestration helper so projections and
blockers match.

---

## Native two-phase review seam

The `mp record-result` seam is two-phase, harness-native:

- **Phase A** — `mp record-result --result-file=...` without reviews runs `reviewNativeResult`,
  which freezes each done task's `review_input` (edit-locus diff + sha), and returns
  `{op:'run_native_reviews', pending_reviews:[...]}` — one adversary-class descriptor per
  unreviewed task (breaker role, adversarial panel for cross-vendor coverage). `artifact_file`
  contains the exact bytes for `diff_sha`. For ordinary attempts, `already_issued` identifies
  the first issued hash, and `prior_blocking_findings` supplies earlier recorded blockers.
  At this point **no result is recorded yet**.
- **Phase B** — the orchestrator runs those descriptors with its harness-native subagent API and
  re-calls `mp record-result --result-file=... --reviews-file=<task_id → review record JSON>`.
  The provided review records ingest through the same centralized projection
  (`reviewCompletedTasks`), producing identical `verdict`/`blocking_reviews[]` behavior.

Re-entry: a `run + task + sha` review event reuses the completed record. **Skipped events never
satisfy re-entry.** An owed-but-absent provided review fails closed as verdict `error` — never a
silent approve.

---

## Finish-path review (whole-branch)

The whole-branch finish path (`run_adversary_review`, §2c) is separate from per-task execution
review. It runs the harness-native adversary class/panel over the branch diff.

Pi dispatches the returned model-free challenge intent through the governed boundary, which owns recovery and records C3. Other hosts review on their own model. The persisted project-qualified finish-review subject survives repairs and process restart. Existing active episodes without a subject need an active-episode migration receipt; no fresh budget is allocated automatically.

Only newly seeded bundles carry `finish_review_new:true`, consumed atomically when the subject is persisted before emission. Missing review events do not establish newness: the legacy producer emitted without logging a request. Subjectless, unmarked episodes therefore remain migration-required; reading an old bundle never adds the marker.

`mp finish-step --review-not-needed --review-reason="<risk rationale>"` records `adversary_review_not_needed` at the current HEAD when discovery is configured, stakes are not critical, and no non-approving review (`revise`, `rework`, `reject`, `inconclusive`) already exists at that HEAD. The summary is hyphenated (`adversary-review not needed`) so it is not an invocation of review. A later HEAD does not reuse the record. `--review-skipped` stays refused: a routing failure is not this deferral.

An armed `branch_finish` gate persists its reviewed head. After worktree teardown, validation uses the surviving branch tip or durable retirement/gate tip, plus MAIN-side landing evidence (or recorded discard intent). Completed review at that tip is still required; worktree absence and outage-only receipts never exempt the guard.

`adversary_review_fallback: off` means `noSubstitute:true`. Model arrays are retired; migrate choices to inference routing. There is no override loop or alternate reviewer identity outside circuit-breaker admission. Denial, exhaustion, empty reports, and incomplete critical panels are inconclusive: no success evidence, no automatic skip, no cleared finish gate. Independently recorded owner opt-outs remain valid.

The shell writes reviewer-authored digest bytes to a file and passes its path, never the bytes as shell words. Historical receipt readers remain read-only; an old routing skip is not newly completed governed review.

## Discovery health

Doctor reports C1 discovery source and schema and validates phase/usecase/agent references. Unconfigured non-Pi is supported host-native execution. Pi/explicit missing, unreadable or invalid C1 is ERROR. It neither inspects models nor claims lineage diversity or compares a packaged snapshot.

---

## Scope boundary with `api-retry-policy.md`

| Failure | Covered by |
|---|---|
| 429 rate-limit, 5xx server error, TCP timeout | `api-retry-policy.md` |
| Empty response (transport-level) | `api-retry-policy.md` |
| Execution-review RPC / process failure / empty or incomplete structured result | This doc → block via `blocking_reviews[]` |
| Adversary lane unhealthy (policy unresolvable / no route / host-artifact drift) | Doctor ERROR + fail-closed gate |
| Engine-internal chunking, retries, findings schema | harness-native policy (do not duplicate) |
