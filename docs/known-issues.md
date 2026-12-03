# Known issues

Findings raised against masterplan during real runs, recorded rather than fixed
in place so the run that found them stayed on its own scope. Each entry names how
it was hit, so a fix can be verified against the same path.

## 1. The spec gate requires a review; the old "no review gate" citation is gone

**Hit during:** `hindsight-integration` run, spec gate, 2026-08-08.

`enforceGateReview` blocks the spec -> plan transition until a cross-vendor
adversarial review of the current spec artifacts is recorded. This entry used to
quote a 2026-08-07 ruling, "Spec — no review gate", as current fleet policy. That
sentence is not in current fleet policy. The spec gate's review requirement stands
on masterplan's own gate contract, and this entry no longer treats the missing
sentence as a conflict to resolve.

Note the review itself was not wasted in that run — 19 findings were accepted
into the frozen goals.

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

**Hit during:** review of a task-scoped review artifact, 2026-12-03. Not fixed here.

`declarationsOverlap` (`lib/declared-scope.mjs`) has no repository root. A relative
path and an absolute path for the same file do not overlap, so two tasks in one
wave can declare that file in the two spellings and pass the disjointness check.
Two implementers can then be dispatched onto one file. Recording a changed file
that is declared both ways, with one task approved and one blocked, is refused
separately; this dispatch hole remains.
