# Wave Dispatch — Internals

> **Audience:** Maintainers working on dispatch decisions (`lib/dispatch/` — routing, backend
> selection, host detection, op construction), wave preparation (`lib/wave.mjs`), or the
> fabric dispatch orchestrator (`lib/dispatch-wave.mjs`).
> **Source files:** `lib/dispatch/`, `lib/wave.mjs`, `lib/dispatch-wave.mjs`.

---

## One Wave Per Launch

`dispatchWaveViaFabric` in `lib/dispatch-wave.mjs` runs exactly one wave per launch and returns a **native spawn plan** (invoked as `mp dispatch-wave --state=<path>`) — per-task governed descriptors the orchestrating harness executes with its parallel subagent API. L1 (the shell) owns the wave
loop: `decide → dispatch_fabric → mp dispatch-wave → record → decide → next wave`. Limiting one
wave per launch keeps `active_run` unambiguous: a crash can only strand a single wave, and
recovery resets only that wave's declared scope before re-dispatching.

### Pipeline, Not a Barrier

Within a wave, tasks run via native spawn descriptors with `fail_mode:'isolated'` — each
descriptor is independent. The orchestrator dispatches all tasks in a bounded concurrent pool,
then collects results. This is not a two-stage barrier where all implements complete before any
reviews start; review (when enabled) runs after implement + local verify per task, still
failure-isolated. The only wave barrier is the orchestrator's completion of the native spawn pool,
which L1 awaits before acting on digests / blocking reviews and re-deciding.

---

## Per-Task Routing: `routeTask`

L1 pre-resolves routing before launch. `lib/wave.mjs:prepareWave` merges each pending task's
state fields (`id`, `wave`, `status`, `files`) with its `plan.index.json` fields
(`description`, `verify_commands`, `codex`, `sensitive`, `conversational`), runs
`routeTask(merged, config, env)`, and emits a lean routed payload that is consumed by
`dispatchWaveViaFabric` / descriptor construction. Native spawn descriptors carry only the task
class and payload — C1 discovery reads `MP_DISPATCH_MAP` when set, else `~/.pi/workflows/dispatch-map.json` (unconfigured non-Pi hosts carry phase and agent only and use host-native selection).
Before that payload is returned, `checkWaveDisjoint` refuses the wave when two tasks' resolved
declarations overlap as paths: a directory declaration (ending in `/` or `\`, or a bare `.`) covers
that directory and everything under it, `\` is a separator, and spellings that normalize to the
same path overlap. The current directory covers relative paths that do not climb out of it;
absolute and relative declarations do not cover each other. The conflict lists the declarations
as written.

All dispatch *decision* logic — `routeTask`, the qctl backend gate, host detection, and the
wave-dispatch op shapes — lives in the pure `lib/dispatch/` package (import via
`lib/dispatch/index.mjs`). `lib/wave.mjs` and `lib/continue.mjs` are consumers, not owners.

`routeTask` returns `{ target: 'codex'|'inline'|'ask', eligible, reason }`.

### Routing Precedence (highest to lowest)

1. **Host-suppression** — `env.codexHostSuppressed === true` → force `inline` (`reason: 'host-suppressed'`).
2. **Routing off** — `config.routing === 'off'` → force `inline` (`reason: 'routing-off'`).
3. **Linked worktree** — `env.linkedWorktree === true` → force `inline` (`reason: 'linked-worktree'`).
4. **Task annotation** — `task.codex === 'no'` → ineligible; `task.codex === 'ok'` → eligible. Both
   override the heuristic. The annotation is a string enum (`'ok'`/`'no'`/`null`), never a boolean.
5. **Heuristic** — evaluated when annotation is `null`.
6. **Routing mode** — `config.routing === 'manual'` → return `ask` (regardless of eligibility);
   `config.routing === 'auto'` (default) → eligible tasks go to `codex`, ineligible to `inline`.

### Heuristic Reject-to-Inline Conditions

All five conditions must pass for a task to be heuristically eligible:

| Condition | Rejects if... |
|---|---|
| File count | `task.files.length > 3` |
| Judgment language | Description matches `/\b(consider\|decide\|choose between\|design\|explore)\b/` |
| Verify commands | `task.verify_commands` is empty |
| Sensitive flag/description | `task.sensitive === true` or description matches the sensitive regex |
| Conversational flag | `task.conversational === true` |

---

## The Fabric Path (`dispatch_fabric` → `mp dispatch-wave`)

When the per-run strangler flag `state.dispatch.fabric` is `true` (default for **new** seeds via `mp seed`; opt out with `--fabric=off`), `mp continue` emits a single
`dispatch_fabric` op instead of the launch_workflow/dispatch_foreground fork, and the L1 op table's
consumer for that op is exactly `mp dispatch-wave --state=<path>` (`lib/dispatch-wave.mjs`) —
dispatch AND record complete inside the command:

1. **Same seams, no forked routing** — the wave is re-derived through `prepareWave` (configured
   descriptors carry model-free C1 intent — phase/use case, agent, requested effort, vocabulary,
   constraints — resolved from `MP_DISPATCH_MAP` or `~/.pi/workflows/dispatch-map.json`;
   unconfigured non-Pi hosts carry phase and agent only for host-native selection).
   **Routing-input parity:** the prepare inputs (routing mode, `codexHostSuppressed` — thread
   `--codex-suppressed` on a suppressed host — `linkedWorktree`) mirror `continue`'s own call
   and are frozen into the record as `routing_inputs` at attempt 1; retries reuse the frozen
   inputs (plus the persisted lean `payload` for audit), so descriptors can never drift from
   what the launch marker promised.
2. **One native spawn plan per wave** — `dispatchWaveViaFabric` builds one governed descriptor
   per routed task via `buildDescriptors`/`buildWorkItem`
   (`fail_mode:'isolated'`), never N ad-hoc per-task spawns; the orchestrating harness executes
the returned plan with its parallel subagent API.
   **Multi-repo locus (umbrella workspaces):** plan files may be declared as umbrella-relative
   paths that live in a *sibling* git checkout of MAIN (e.g. `yanos-os/kas/...` under
   `/srv/dev/yanos-project/`, where `yanos-os/` is gitignored by the umbrella). Umbrella
   worktrees do **not** materialize those siblings, so pinning every descriptor to
   `repo = worktree` fails skynet_edit with "file not found". Before fanout,
   `buildFabricLocus` (`lib/dispatch/multi-repo.mjs`) maps each task's files to a single edit
   locus: sibling prefix → `MAIN/<sib>/.worktrees/<slug>` (create-or-reuse via the same
   `planWorktreeCreate` path as the umbrella), strips the sibling prefix from `files`,
   rewrites matching verify path tokens, auto-opts `create_files: true` when any target is
   missing on disk, and stamps `branch: masterplan/<slug>`. Mixed-repo tasks throw loud —
   one task = one locus (gateway dispatch is single-repo per descriptor).
   Absolute files in repositories beside MAIN are **external loci**: their namespace is the
   absolute main-checkout root, their run worktree is `<repo>/.worktrees/<slug>` on
   `masterplan/<slug>`, and capture/scope/commit/reset round-trip through that namespace.
   Inputs inside that run worktree resolve to the same namespace; other linked worktrees
   are refused. Recovery skips missing run worktrees instead of resetting main checkouts.
   Review freezes each task's own edit-locus HEAD (`task.base_sha ?? review_context.base_sha`
   for old records). Finish-time integration of external loci is pending brief B.
3. **Wave-dispatch idempotency** — a stable key `(run_id, wave, 'dispatch_fabric')` over a
   per-wave record file inside the bundle (`wave-<N>.dispatch.json`), persisted **before** the
   launch with atomic create-or-return-existing (O_EXCL) semantics. A retry after an
   accepted-but-unobserved dispatch finds `status:'pending'` and returns the record instead of
   double-dispatching (`--takeover` supersedes a confirmed-dead attempt); a `'dispatched'`
   record re-drives record-result from the stored digests without re-launching; a
   `'recorded'` record with pending tasks remaining permits attempt N+1 (an observed retry).
   Attempt-N+1/takeover transitions are additionally serialized by an O_EXCL **attempt marker**
   (`wave-<N>.dispatch.attempt-<K>`): exactly one concurrent retry claims the attempt, the
   loser re-reads the record and returns without dispatching.
4. **Guard D before any dispatching transition** — run ownership is acquired and
   heartbeat-confirmed (same `owner-fs` helpers as `continue`/`record-result`; `owner_lock=off`
   honored) before the fresh create, an attempt-N+1 retry, a takeover, or a re-drive. A
   blocked/lost lock throws — nothing is written or dispatched under a foreign owner.
5. **Coord paired** — `openWaveCoord` attaches per-descriptor coord context and the job is
   closed in a `finally`, even on dispatch failure (on the fabric path `continue` does NOT
   open coord — `dispatch-wave` owns the whole lifecycle, fixing the leaked-open-jobs bug).
6. **Same record transaction** — per-descriptor results map through the digest projection
   (`lib/dispatch/dispatch-digest.mjs` — worker digests carry the optional `dispatch` provenance
   field; `worker` on success) and feed `recordWaveResult`, so degradations surface as
   `dispatch_degraded` events and D6/commit behavior is identical to the other vehicles.
   The post-transaction `'recorded'` finalize of the record file deliberately lands after
   the MAIN state commit (HEAD briefly retains `'dispatched'` until the next bundle commit
   sweeps it) — safe because the idempotency gate re-drives, never re-dispatches; see the
   commit-window note in `lib/dispatch-wave.mjs`.

`test/op-table-parity.test.mjs` enforces producer/consumer parity: every op
`lib/dispatch/ops.mjs` emits must have a §2 op-table row (and every row a producer) — the
dangling-op class that let `dispatch_fabric` ship consumer-less cannot recur.

---

## Module Structure (post-9.8.0 deepening)

The wave-dispatch hot spot was deepened across five architecture rounds. The current
module layout:

| Module | Role | Key exports |
|---|---|---|
| `lib/dispatch-wave.mjs` | Orchestrator pipeline | `gateAndValidate`, `resolveWaveContext`, `buildDescriptors`, `acquireAndWatch`, `buildNativePlan` |
| `lib/wave.mjs` | Launch context + scope | `prepareWave`, `buildWaveLaunchContext`, `verifyScope`, `declaredScope` |
| `lib/watch-integrity.mjs` | Watch substrate + git helpers | `runGit`, `gitLines`, `captureWatchBaseline`, `verifyWatchListDelta`, `precheckWatchList` |
| `lib/wave-commit.mjs` | Wave-completion transaction | `recordWaveResult`, `captureWtFiles`, `captureWorkspaceRoot` |
| `lib/task-review.mjs` | Review projection | `projectReviewRecord`, `taskReviewBlocksWave`, `reviewCompletedTasks` |

`dispatchWaveViaFabric` is a 73-line pipeline that calls the stage helpers in order.
Each stage returns an outcome object; the orchestrator short-circuits on early exits.

`buildWaveLaunchContext` is the single implementation of plan-index reading,
config/env construction, `prepareWave` invocation, and MAIN resolution — consumed by
both PREPARE (`continue.mjs`) and EXECUTE (`dispatch-wave.mjs`) with routing inputs
injected per-phase (retry-frozen on the EXECUTE side).

Review is a thin caller of the harness-native adversary review (adversary class — breaker role,
frontier lane; adversarial panel for cross-vendor coverage); masterplan no longer maintains a
parallel implementation.

---

## `target` Is Informational — Implementation Routes Through the Routing Policy

Every task is implemented via a native spawn descriptor whose task `class` routes to the
`masterplan-implementation` policy class, regardless of its routed `target`. The `target` field is logged and recorded in digests so a future
path could offload eligible tasks; it never gates which implementation lane runs.

---

## Harness-Native Per-Task Review (caller + recorder only)

Review is seeded **on** at `mp seed` (`state.review.adversary`, legacy `state.codex.review`
fallback). Before the first `mp dispatch-wave`, the orchestrator sizes each task from the
consequences and restoration path already stated in the plan/task, following
`/srv/workflows/policy/review.md` § "How much", then records its choice through
`mp dispatch-wave --state=<path> --reviews-file=<task-sizing.json>`:

```json
{
  "1": { "stakes": "routine", "reason": "Task 1 fixes a sample typo only; git revert restores it; no runtime/data/security effect." },
  "2": { "stakes": "consequential", "reason": "Task 2 changes service execution; revert the commit to restore it." },
  "3": { "stakes": "critical", "reason": "Task 3 rewrites customer data; recovery requires the pre-migration backup." }
}
```

The keys are this wave's task ids; values contain only the native C2 `stakes` vocabulary
(`none | routine | consequential | critical`) and a nonempty `reason` citing the task's consequences
and restoration path. This is orchestrator judgment, not a prose classifier, numeric score,
file-count heuristic or implementation-class inference. Changes to what runs, deletion/rewriting
of data, or security/credentials retain at least `consequential` (the native frontier-strength
default); use `critical` when a panel is warranted under the policy. `routine` is a quick
independent check, **not** a review bypass. Pass these stakes/constraints unchanged to the
harness, and check its served strength under the policy before accepting its receipt.

`stakes: "none"` is a whole-wave risk-sizing opt-out, allowed only when host dispatch-map
discovery is `configured` (an explicit policy object counts). Every task in the wave must be
sized `none` with a reason; a mixed wave is refused — use `routine` / `consequential` /
`critical` instead. A valid whole-wave `none` sets `review_context.enabled` false, stores
`review_context.risk_sizing`, and appends one `wave_adversary_review_not_needed` event on the
fresh create (a retry does not append another). An unconfigured host refuses `none` and keeps
built-in per-task review. `none` never reaches a review episode: if it does, dispatch fails
closed rather than downgrading to `consequential`. An already-launched reviewed wave cannot be
downgraded to `none` on retry.

Sizing is frozen in the existing `review_context.episodes[task_id]` before launch when review
stays on. Omitted choices preserve the run-wide defaults (unspecified stakes → `consequential`);
run-wide `routine` without a task rationale retains today's conservative `consequential` behavior.
The existing escalation/independence constraints remain floors. Retries and in-flight episodes
retain their frozen choices, not new file or config values. Explicit non-`none` sizing arms review
even when the legacy bundle toggle is off; an omitted/empty map keeps that toggle's existing behavior.
Finish-time whole-branch review is a separate `mp finish-step` decision (`--review-not-needed`
on a configured host); this file does not clear it. No plan schema or state-task field is added.

A task belongs to the newest dispatch attempt that included it: current record first, then
`history` newest-first, using `tasks[].task_id` (or `payload[].id` only when `tasks` is absent),
not episode presence. Recording and completion share this resolver and refuse a missing,
held, retired or invalid restarted episode in that owner; they never fall back past it.
Submitted/deferred tasks still require current-attempt evidence. Only state-done tasks owned
by an earlier `recorded` attempt whose `record_outcome.recorded` includes them and whose
durable, eligible, nonblocking task-review event matches the frozen base and episode are
exempt from the new recording transaction, provided their declared files match the owning
attempt's stored `record_outcome.commits.code_by_repo` baseline (absolute repository keys)
at every locus (a missing legacy baseline is admitted only in the owning review repository
when exactly one ancestor of HEAD is a direct child of the owning frozen base and its
object-only rebuild, tracked diff then sorted per-addition diffs, hashes to that task's durable
base-and-episode-bound review artifact; otherwise it refuses). A concrete path, including a
child of a directory declaration, is covered only by a current task undergoing artifact
authorization that declares it and whose frozen review repository is that same locus.
Covered paths must be unchanged from the recorded baseline to **each** covering review's
frozen base; only subsequent changes belong to those artifacts. Uncovered paths must match
the baseline through HEAD, index and working tree, except for unchanged dirt captured outside
the retry tasks at the new attempt's launch. The retry records those paths and fingerprints so
both ordinary `continue` and direct `dispatch-wave` leave them out of staging and cleanup;
changes to their staged bytes still count as drift. A dirty path shared with a completed task
at retry launch is refused rather than attributed to the retry. Retry staging intersects the
original (or controller-amended) wave allow-set with the completed tasks of the new attempt,
using their launched declarations and any subsequent audited task-file amendments. New
uncommitted in-scope changes outside all wave-task declarations still refuse recording with a
fresh-episode-review requirement. Scope-only changes committed before the current frozen base
remain part of that trusted boundary, not exempt-task bytes. Old receipts never authorize new
episodes. Normal recording stores the accepted code commit for every done-task declaration's
repository locus, including clean loci (HEAD captured only after authorization and successful
staging/commits); a crash re-drive revalidates its own transaction and never repairs historical
outcomes from today's HEAD. Committed recovery remains pinned and fail-closed, without this
clean-locus baseline backfill.

`--reviews-file` is command-local: at **dispatch-wave** it carries sizing intent, while at
**record-result** it still carries reviewer receipts keyed by task id. Keep those files separate.

Masterplan does **not** own the review engine. When review is on, for every `done` task it:

1. Captures the **full edit-locus working diff** (tracked vs the frozen task base, plus untracked;
   never scope-filtered). A descendant HEAD (including a bundle-only fast-forward) is reviewed
   against the same frozen base. An alternate history with a different tree is refused before
   requesting a review, naming both commits and how to preserve the work and recover.
2. Hashes the exact payload (`sha256(diff bytes)`). Both phases and recording authorization use
   the same capture; authorization rechecks the live bytes, not a prior snapshot.
3. The **native review seam** returns `{op:'run_native_reviews', pending_reviews:[...]}` in
   `mp record-result` phase A. `artifact_file` holds the exact bytes for `diff_sha` in private
   temporary storage outside the repositories. A changed hash gets a new path; Phase A never
   overwrites bytes at an issued path. Once no reviewer needs the files, the caller can remove
   them. For an ordinary attempt, `already_issued` means this hash matches the first issued
   hash for this task in this attempt: use a receipt already held for it. A reworked task can
   carry `prior_blocking_findings` from its earlier recorded attempt; brief the reviewer on
   the resolution of each finding.
   Phase B re-calls `mp record-result` with `--reviews-file=<task_id → review record JSON>`.
   Carry the `diff_sha` of the artifact actually reviewed into each record. Hosts that omit it
   remain compatible with the first hash issued for that task in the attempt; a later Phase A
   cannot silently rebind their receipts to new bytes. A one-shot receipt without either its
   reviewed hash or a Phase A pin is refused before writing. An eligible durable review can be
   reused for the same task, episode and artifact.
4. Projects the harness review record into a compact canonical shape
   (`approve | rework | reject | error` + findings + harness metadata). `recordWaveResult`
   authorizes the entire batch before opening a write-ahead recording (see below). Review
   evidence is written before task marks; the journal carries the whole accepted batch if the
   state, event log, or Git commits lag.
5. Before submitting the batch, retry a call that returned no usable receipt under the host's
   rules. Retry only that review call, not implementation or the reviews already held. Submit an
   `error` receipt only if a usable review cannot be obtained; it stops the run. Submit the whole
   batch before editing, including blockers. The recorder returns `rework_blocked_tasks` only
   when every blocking review is a completed `rework` or `reject` from an available reviewer with
   complete coverage and a receipt named in the recording's audit. `continue` redispatches
   unfinished tasks without resetting their files. Disjoint approved siblings keep their commits
   and review evidence. The recorder refuses partial recording without writes if any task in the
   wave depends on another task in it, or if a changed file belongs to accepted and blocked tasks.
   A status of `blocked` or `waived` is not unfinished for the dependency check. Without
   `onReviewEvents`, a fresh ordinary Phase B batch appends review events before the recorder decides
   (a standing block holds those events back, and a reused durable review appends nothing), so the
   recorder's “nothing was written” covers only its own writes. The command flow passes
   `onReviewEvents` and writes nothing on a partial-recording refusal.

   A block without a usable review, with incomplete coverage, or without a recorded receipt returns
   `ask:'blocking-reviews'`, as do refused partial recording, committed-recovery rework, and a
   standing block on unchanged bytes. In a wave without review, every blocking review lacks a
   receipt. A re-driven stored result follows the same rule and can select a durable receipt when
   review is enabled. The sequencer honours the ask immediately or when `mp continue` replays it.
   When any entry in an ordinary ask fails the applicable checks, every entry is labelled:
   `usable: false` means the reason names a missing requirement; `usable: true` means blocked by
   findings. The standing block already has a receipt; fresh reviews shown by the native
   standing-block response are labelled by verdict, reviewer availability and coverage alone.
   Only tasks submitted as done are checked for a standing blocker, and a prior completed wave
   recording must have named the eligible review in its audit; a current-batch event does not count.

All chunking, retries, reconciliation, findings extraction, and verdict semantics live in the
harness-native review engine (`/srv/workflows/policy/dispatch.md`, fed by model-free C1 intent from
`MP_DISPATCH_MAP` / `~/.pi/workflows/dispatch-map.json` on configured hosts, or host-native
selection on unconfigured Claude Code and Codex hosts). Masterplan
only orchestrates lifecycle, payload binding, invocation, and durable recording
(`lib/task-review.mjs`).

**Committed-recovery mode** (`lib/recovery-controller.mjs`, `lib/recovery-preflight.mjs`). A wave
whose work was committed to a recovered HEAD (clean tree, frozen `review_context.base_sha`) is
reviewed via an explicit selector (`record-result --recovery-repo --recovery-head`). The controller
validates the selector against the frozen context (single edit locus, exact HEAD, base ancestry,
clean tree, nonempty delta), captures the deterministic two-endpoint base→HEAD diff (format
`mp-recovery-diff-v1`, external diff/textconv disabled, HEAD+cleanliness read before and after),
and binds every Phase B receipt to the full recomputed identity. Review events are DEFERRED until
`recordWaveResult` appends them after the owner/epoch/scope guards pass; legacy SHA-only events and
caller-supplied `item.review` never satisfy recovery coverage. Recording runs the
scope/watch/baseline checks read-only and NEVER resets/cleans/reverts/commits the edit locus.
A blocking review leaves the task pending and keeps the frozen review base: ordinary
redispatch would rebase the review onto unapproved code. The explicit recovery path still
requires a bound receipt and the original preservation checks; in particular, a MAIN HEAD
change (including a recorder state commit) can prevent a follow-up from passing the watch check.

### Recording refusal and crash recovery

A recording refusal (owner/epoch, artifact, scope amendment, a recovery preservation
violation, or a deterministic Git preflight failure such as an in-progress merge) happens
before changing `events.jsonl`, `state.yml`, or the dispatch record. The ordinary watch-list
verdict is calculated before any write, too, but is an audit/cleanup outcome, not a refusal.
Ordinary cleanup and staging paths are resolved up front. Git commands still run with hooks
and can fail at execution time (for example from an index lock, a hook, or disk failure).
These are reported as **interrupted recordings**, not new authorization decisions. Fix the
underlying error and use `mp record-result --reconcile` or `mp continue`.

The local, atomic `.wave-recording.json` in the bundle directory is never staged. It pins the
validated batch, marks, planned Git paths, and the pre-write event offset and edit-locus
snapshots. `continue` discovers it **before** deciding whether to finalize or reset the wave;
this also works if no tasks have been marked or if the active marker is already gone. The same
result may be retried without reprojecting its reviews. Re-entry checks the state, dispatch
record, event prefix, and live loci against the permitted prefixes before resuming. A new
mutation outside those prefixes (including changed reviewed file bytes) blocks replay; do not
adopt new bytes or refresh a frozen watch/review base as part of recovery.

| Last durable step | Reconcile behavior |
| --- | --- |
| No journal published | Bundle unchanged; submit the original result normally. |
| Journal published; no or partial review append (even a short write) | Append only the missing, byte-checked suffix. The journal supplies every verdict and mark, even if tasks still show `pending`. |
| Review append complete, or task marks written with marker intact | Reuse the receipt bytes. Reapply only missing state writes and run the pinned cleanup/commit plan. |
| Tracked restore, untracked clean, workspace cleanup, or code staging | Replay scoped cleanup and staging idempotently; never authorize those paths from a newly captured diff. |
| One or more code commits | Recognize completed locus commits by parent, message, allowed paths, and retained accepted bytes; commit remaining loci and preserve clean-locus baselines. |
| Tail checkpoint (code SHAs and audit bytes), partial/complete audit append, or active marker clear | Skip completed Git effects; append any remaining audit bytes once, write final state, and commit MAIN. |
| MAIN staging or state commit | Finish the commit or recognize the completed commit, then write the dispatch outcome. |
| Dispatch record renamed; journal still present | Recognize the same outcome, then retire the journal. After retirement there is no recording left to replay. |

State, dispatch, and journal replacements are atomic renames. This covers interrupted
controller executions; it does not promise storage recovery after power loss, remove a stale
Git lock automatically, or reconstruct a pre-journal controller's lost worker result.

**Native path.** The wave's review requirement rides on the descriptors (`review: {adversary: true}`)
and `review_context` is frozen into the wave-dispatch record before
spawn. When host results arrive, `reviewNativeResult` uses `reviewCompletedTasks` to project the
batch without appending events; the CLI passes those in-process events to `recordWaveResult`.
Neither a refusal nor a caller-supplied `deferred_review_events` field can append to the log.

---

## Digests Only — L1 Is the Sole Writer (CD-7)

`dispatchWaveViaFabric` persists the wave-dispatch record via `writeWaveDispatchRecord`
(created in `acquireAndWatch` before launch; finalized to `'recorded'` after the
`recordWaveResult` transaction completes, with the `'dispatched'` state re-driven by
`redriveRecordTransaction` on recovery — see the module header status lifecycle). The wave dispatch path
is idempotent on the record `(run_id, wave, 'dispatch_fabric')`. Implementation workers edit only
declared scope; durable run-bundle state is written through the wave-commit / mark-task path, not
ad-hoc agent writes to `state.yml`.

The orchestrator returns a digests payload shaped like:

```
{ wave, baseline, tasks: [{ task_id, target, digest, review }], summary }
```

L1 / `recordWaveResult` consumes this: done tasks are marked, D6 scope checks run (comparing the
git-touched set before launch — `baseline` — against the set after), the shell commits, then
`decide` is re-called. This is the single-writer guarantee that makes crash re-dispatch idempotent.

---

## Scope Verification (D6)

The post-barrier scope check lives in `lib/wave.mjs:verifyScope`. The watch baseline is captured by
`captureWatchBaseline` in `lib/watch-integrity.mjs` before launch, and verified by
`verifyWatchListDelta` after completion. `verifyScope` computes `(after − before) ⊆ declared`.
Out-of-scope paths are reverted by the shell before the wave commit.

---

## API Error Handling

Transient API errors (429 rate-limit, 5xx, transport timeout) are distinct from task blockers. The
retry policy, backoff schedule, user-facing notices, and scope (Codex vs inline dispatch) are
documented in `docs/conventions/api-retry-policy.md`.

The key invariant: API retries happen *before* the blocker re-engagement ladder (CD-4). Only after
the retries are exhausted does the task promote to a blocker and enter CD-4.

---

## Blocker Re-Engagement (CD-4)

A task that returns `status: 'failed'` or `status: 'blocked'` is surfaced to the user. CD-4 governs
the re-engagement ladder: the shell works two rungs (narrowed scope / simpler approach) before
escalating to an `AskUserQuestion`. API-transient errors are retried (with exponential backoff)
before a task ever enters CD-4; only after retries are exhausted does a dispatch failure promote to a
blocker. Full CD-4 rule body: `docs/conventions/cd-rules.md §CD-4`.
