# Known issues

Findings raised against masterplan during real runs, recorded rather than fixed
in place so the run that found them stayed on its own scope. Each entry names how
it was hit, so a fix can be verified against the same path.

## 1. Spec gate review vs host risk-sizing policy

**Hit during:** `hindsight-integration` run, spec gate, 2026-08-08.

`enforceGateReview` blocks the spec -> plan transition until either a
cross-vendor adversarial review or, on a host with a configured dispatch map,
an audited risk-sizing record is written at the current spec hash.

**Resolved by the fleet-policy reconciliation:** on a host with a configured
dispatch map (`MP_DISPATCH_MAP` or `~/.pi/workflows/dispatch-map.json`), a spec
whose risk does not call for an independent review may record
`mp record-gate-review --gate=spec --status=not-needed --reason="<rationale>"`
(re-armed on artifact edits or schema-backed intent-identity drift, and never a
substitute for a broken reviewer). Unconfigured standalone hosts keep
masterplan's built-in spec review, and owner `spec_approval` remains mandatory
at every autonomy level.

Note the original review itself was not wasted in that run — 19 findings were
accepted into the frozen goals.

## 2. Harness-native review output carries no timestamp

**Hit during:** building a gate receipt from a review result, 2026-08-08.

The review result records `reviewers[].{provider,model,dispatch_id,output_tokens,duration_ms}`
but no completion time at any level. `record-gate-review --review-json` therefore
falls back to the result file's own mtime to decide whether a review predates the
artifacts it would certify (see the staleness guard in `bin/masterplan.mjs`).

That works, but it is a proxy: copying the file forward, or restoring it from a
backup, resets the mtime and would let a stale review certify current artifacts.
A `completed_at` field in the review output — or better, the artifact hashes the
review actually read — would make the check exact. **Resolved by the native
cutover:** masterplan no longer calls a review control plane; it records reviews
via `mp record-result --reviews-file` (per-task) and `mp record-gate-review`
(gates), both of which stamp the record with the review time at ingestion.

## 3. Same-wave path declarations do not equate relative and absolute spellings

**Hit during:** review of a task-scoped review artifact, 2026-12-03.

`declarationsOverlap` (`lib/declared-scope.mjs`) has no repository root. A relative
path and an absolute path for the same file do not overlap, so two tasks in one
wave can declare that file in the two spellings and pass the disjointness check.
Two implementers can then be dispatched onto one file. Recording a changed file
that is declared both ways, with one task approved and one blocked, is refused
separately.

**Resolved.** `declarationsOverlap` / `pathWithinDeclaredScope` stay purely
lexical (`test/declared-scope.test.mjs` unchanged). The overlap checks take
optional comparison loci (`resolveComparisonLoci` in
`lib/dispatch/multi-repo.mjs`: `{ loci }` or `{ repoRoot|mainRoot, worktree,
slug }`) and, when a repository root is known, canonicalize each task's files once
through `canonicalizeScopePaths` for the comparison only: `checkWaveDisjoint` /
`prepareWave` (and `buildWaveLaunchContext`, which now derives MAIN first) in
`lib/wave.mjs`; `validatePlanIndex`, `mergePlanFragments` and
`analyzePlanSerialization` in `lib/plan-merge.mjs` (canonicalized once per entry
point, so no `git rev-parse` per serialization sample); the `prepare-wave`,
`load-plan`, `merge-plan-fragments` and `validate-plan-index` verbs; and the
`plan-index-schema` doctor check. Messages and returned files keep the declarations
as written, so `tasks[].files`, `scope` and handoff keys do not change. Outside a
git checkout the comparison stays lexical. Resolution also maps a repository-root
directory (`/repo/`, `/repo/.worktrees/<slug>/`) to the relative root `./` instead
of `/`, normalizes relative paths (`\` to `/`, interior `.`/`..`) before
sibling-prefix detection, and recognizes MAIN reached through a symlink while
returned repositories stay logical.

Verified by `test/same-wave-loci.test.mjs` (20 tests): relative versus MAIN,
worktree and repo-root spellings are rejected by `checkWaveDisjoint`,
`prepareWave`, `buildWaveLaunchContext`, `validatePlanIndex`, and the CLI verbs
(`mp validate-plan-index`, `mp load-plan`, `mp prepare-wave`), layered into
separate waves by `mergePlanFragments` and `mp merge-plan-fragments`, and seen as
one shared file by `analyzePlanSerialization` (two git calls for two absolute
declarations); disjoint absolute/relative and sibling paths still pass; a `/repo/`
scope authorizes `src/a.txt` (`widenActiveScope` adds nothing). With the `./`
mapping reverted, the four repo-root tests fail.

## 4. The recorder does not check the inner shape of an embedded review

**Hit during:** review of the task-review recording change, 2026-12-03. v10.2.9
behaves the same.

`recordWaveResult` marks a task done on a review object that arrives embedded in a
result (`digest.review` or `item.review`) when a matching `review_input` binds it
to the current bytes. It checks that the value is an object and applies
`taskReviewBlocksWave` to it: `verdict` is `approve`, `reviewer_unavailable` is
not set, and none of the six harness flags is set. It checks nothing else in the
object, so each of these reads as an approval and the task is recorded:

- a `harness` that is not an object (`false`, `[]`, a string): its flags read as
  unset;
- `harness: {}`: no flag is set;
- an approval that also carries `blocking_findings`.

A submitted receipt (`--reviews-file`) is held to more: `projectReviewRecord`
refuses a `harness` that is not an object, and `canonicalizeSubmittedReview`
refuses an approval with blocking findings. A receipt with `harness: {}` is
accepted there as well and stored with every flag unset. Nowhere does masterplan
require a harness block to say that coverage was complete, only that it does not
say the opposite.

The two-phase command flow does not produce such an embedded object; a result
built by hand can. **To verify a fix:** add `{ ...approve, harness: false }`,
`{ ...approve, harness: {} }` and `{ verdict: 'approve', harness: {} }` to the
values of the test `review flow invariant: a task is recorded done only on an
approving review` (`test/dispatch-wave.native.test.mjs`), labelled `object, does
not approve`. Today each is recorded done in 10 of its 30 cases.

A blocking review embedded without a review event is recorded as a block and produces
an operator ask, as the operator was asked under v10.2.9. The block does not stand on
unchanged bytes: without a recorded receipt, the standing-block check cannot find it,
and an unchanged resubmission can receive a review descriptor again.

**Resolved** by requiring an embedded approval to carry every harness flag, at
the recorder only. `authorizeRecording` (`lib/wave-commit.mjs`) passes the
embedded review through `validateEmbeddedApproval`: an `approve` counts only with
`findings` an array, `blocking_findings` an empty array, and a `harness` object
whose `degraded`, `timed_out`, `stalled`, `deadline_exceeded` and
`extraction_degraded` are each `false` and whose `regions_unreviewed` is the
integer `0`. Any other embedded `approve` becomes an `error` review (summary
`malformed embedded approve review`, degraded harness) that `taskReviewBlocksWave`
blocks, so the task stays pending, nothing is committed, and the operator is asked.
Non-approving verdicts and an approval already marked `reviewer_unavailable` pass
unchanged. `projectReviewRecord`, `canonicalizeSubmittedReview`,
`taskReviewBlocksWave` and `normalizeStoredReview` are unchanged, so stored events
and review-off results read as before; every projected approval carries the full
harness and still records.

Verified in `test/dispatch-wave.native.test.mjs`: `review flow invariant: a task
is recorded done only on an approving review` relabels `APPROVE with blocking
findings` and adds `{ ...approve, harness: false }`, `{ ...approve, harness: {} }`,
`{ verdict: 'approve', harness: {} }`, `{ ...approve, harness: [] }` and
`{ ...approve, harness: 'ok' }` as `object, does not approve` (750 cells); the
recorder op matrix adds the same values (780 cells) and expects `ask` unless a
complete blocking receipt is selected. With the validator bypassed, each of the six
values is recorded done in 10 of its 30 cells and the invariant test fails.
