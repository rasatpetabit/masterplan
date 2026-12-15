#!/usr/bin/env node
// bin/masterplan.mjs — the L1 deterministic adapter (build step 2).
//
// The thin markdown shell (commands/masterplan.md) invokes this CLI for every deterministic,
// zero-LLM-token operation: the version banner, host detection, the resume DECISION, and the
// CD-7 single-writer state mutations. All real logic lives in lib/*.mjs (pure, unit-tested);
// each subcommand here is parse -> call lib -> print. Two hard boundaries (advisor-set):
//   - bin is FILESYSTEM-ONLY. git (commit, and the recover-path `git checkout -- <resetPaths>`)
//     stays in the markdown shell. This is what keeps the write/commit split recoverable
//     (state.yml leads git; a crash between them re-commits idempotently) and bin git-fixture-free.
//   - Results go to STDOUT (action JSON / op result); diagnostics + errors go to STDERR with a
//     non-zero exit, so the shell's stdout parse is always clean.
//
// CD-7: this is a thin front to lib/bundle.mjs (the sole state writer). Wave members never call it.
//
// Subcommands:
//   version [--args=STR] [--cwd=DIR]            -> the CC-2 banner line (the lone CC-2/CC-3 survivor)
//   detect-host [--agent-is-pi] [--agent-is-codex] [--native-tools] [--agents-md]
//                                               -> {isCodex, reasons}
//   decide --state=PATH [--alive]               -> the decideNextAction result (migrates in-memory)
//   seed --state=PATH --slug=S --topic=STR [--phase=P] [--status=S] [--schema-version=N]
//        [--created-at=T] [--complexity=C] [--complexity-source=SRC] [--autonomy=A]
//        [--planning-mode=serial|parallel|auto] [--predecessor-transcript=PATH]
//        [--spec-path=P] [--plan-path=P] [--plan-index-path=P] [--force]
//                                               -> CD-7 write: create a fresh v8 brainstorm bundle (refuse if exists)
//   seed-tasks --state=PATH --plan-index=PATH [--force]
//                                               -> CD-7 write: populate state.tasks {id,status,wave,files} from plan.index.json
//                                                  (the fresh-plan path; refuse clobber of a non-empty task list w/o --force)
//   event --state=PATH --type=T [--phase=P] [--note=STR | --note-file=PATH] [--summary=STR] [--data=JSON] [--ts=T]
//                                               -> append one JSON line to the bundle's events.jsonl
//                                                  (--summary is the audit-scanned signal channel vs the
//                                                  free-text --note; --note-file is the shell-safe transport
//                                                  for untrusted note text — reads PATH's bytes verbatim,
//                                                  mutually exclusive with --note; see the case body)
//   migrate-bundle --state=PATH                 -> back up + persist a legacy bundle as v8 (no-op if v8)
//   backfill-waves --state=PATH --plan-index=PATH -> set each task's {wave,files} from plan.index.json
//   amend-tasks --state=PATH --plan-index=PATH [--prune] [--prune-non-pending]
//                                               -> status-preserving upsert (D4): append NEW ids as
//                                                  pending, refresh {wave,files} for EXISTING ids while
//                                                  PRESERVING status/reasons, and (--prune) drop ids
//                                                  absent from the index (bare pending only; accumulated
//                                                  state needs --prune-non-pending). Re-renders plan.html.
//                                                  The status-preserving sibling of load-plan/backfill-waves.
//   load-plan --state=PATH --plan-index=PATH    -> CD-7 write: materialize state.tasks from a fresh
//                                                  plan.index.json AND advance phase→execute, ATOMICALLY
//                                                  (the plan→execute seam; refuses a bundle with tasks;
//                                                  also best-effort auto-emits the rendered plan.html artifact)
//   reindex-plan --plan-index=PATH [--plan=PATH] -> restamp plan.index.json plan_hash from the
//                                                  current plan.md sha256 (the one derived field
//                                                  doctor's index-staleness check compares; load-plan
//                                                  stamps it once at load time). Surgical: only the
//                                                  hash line changes; idempotent; appends a
//                                                  plan_reindexed event when a sibling state.yml exists.
//   render-plan --state=PATH [--plan-index=PATH] [--plan-html=PATH]
//                                               -> re-render plan.html with LIVE status from state.tasks
//                                                  (READ-ONLY: no state write); backs the `render` verb
//   prepare-wave --state=PATH --plan-index=PATH --wave=N [--routing=M] [--codex-suppressed]
//                [--linked-worktree] [--review=on|off]
//                                               -> {wave, tasks:[lean routed payload], review} for the L2 `args`
//                                                  (--review overrides state.codex.review; else read from state)
//   verify-scope --state=PATH --wave=N --before=JSON --after=JSON -> {ok, touched, outOfScope} (D6 post-barrier;
//                                                  allow-set = the immutable active_run.scope launch snapshot,
//                                                  else state-only declaredScope fallback — never re-reads plan.index)
//   mark-task --state=PATH --id=N --status=S    -> CD-7 write: set a task's status
//   set-phase --state=PATH --phase=P [--force]  -> CD-7 write: advance the lifecycle phase (brainstorm|plan|execute)
//                                                  (refuse entering execute with 0 tasks — run seed-tasks first — w/o --force)
//   set-status --state=PATH --status=S          -> CD-7 write: set the run status (in-progress|archived)
//   set-worktree-disposition --state=PATH --disposition=D
//                                               -> CD-7 write: record the worktree's disposition
//                                                  (active|removed_after_merge|kept_by_user); the
//                                                  doctor's worktree-integrity check SKIPs on retirement
//   set-review-config --state=PATH [--review=B] [--routing=R]  (alias: set-codex-config)
//                                               -> CD-7 write: arm state.review.adversary (review:
//                                                  true|false); --routing is the legacy per-task
//                                                  dispatch default (state.codex.routing: auto|on|off)
//   open-gate --state=PATH --id=X [--opened-at=T] -> CD-7 write: open the durable approval gate
//   clear-gate --state=PATH                     -> CD-7 write: clear the gate
//   set-active-run --state=PATH --wave=N [--scope=JSON] [--baseline=JSON] [--ws-baseline=JSON]
//                                                  -> CD-7 write: phase-1 marker {wave, phase:'launching'
//                                                  [, scope, baseline, wsBaseline]}; --ws-baseline captures
//                                                  workspace root entries at launch for post-wave drift detection
//   set-active-run --state=PATH --kind=plan     -> CD-7 write: planning marker {kind:'plan', phase:'launching'}
//   promote-run --state=PATH --run-id=X --task-id=Y -> phase-2: attach the launch handles
//   clear-active-run --state=PATH               -> CD-7 write: clear the run marker
//   merge-plan-fragments --fragments=PATH --out=PATH [--plan-md=PATH] [--meta=JSON] [--generated-at=T]
//                                               -> ARTIFACT write: deterministic plan.index.json + plan.md
//                                                  from subsystem fragments (assigns ids/waves, normalises
//                                                  codex, validates before writing; NOT CD-7 state)
//   validate-plan-index --plan-index=PATH       -> strict structural validation (exit!=0 on any error)
//   finish-status --state=PATH [--head=SHA] [--porcelain=STR] [--branches=STR]
//                                               -> the §2 finish-flow snapshot {task_scope_dirty,
//                                                  unrelated_dirty, base, retro_present, head_sha,
//                                                  verified_sha, verified, verify_commands,
//                                                  worktree_disposition, adversary_review, dispositions}.
//                                                  adversary_review mirrors the dispatch predicate (state.
//                                                  review.adversary ?? legacy state.codex.review) — arms §2c.
//                                                  git facts are PASSED IN (bin is fs-only); all git
//                                                  flags optional (a fs-only call still reports
//                                                  retro/verified/commands). verify_commands is read
//                                                  from plan.index.json (the exec projection state drops)
//   record-verification --state=PATH --sha=SHA  -> CD-7 write: record verified_sha (the verified-at-SHA
//                                                  skip — re-entry at unchanged HEAD won't re-run the suite)
//   adversary-review-status --state=PATH --sha=SHA  -> READ-ONLY: is there a durable whole-branch review
//                                                  (alias: codex-review-status)
//                                                  record at SHA? { present, digest, count, base } — matches
//                                                  both adversary_review and legacy codex_review events. The §2c
//                                                  step-7 guard reads this on (re-)entry: present at HEAD ⇒
//                                                  skip the network-bound re-run AND rehydrate the findings
//                                                  digest into the re-rendered gate AUQ (closes the P2 re-run-
//                                                  on-death + digest-loss-on-compaction window). Absent
//                                                  events.jsonl == no review yet.
//   gh-issue-body --task=JSON [--run-slug=S] [--contract-ref=R] [--integration-branch=B]
//                 [--base-sha=SHA] [--plan-hash=H] [--wave=N]
//                                               -> raw markdown string: the GitHub issue body for a plan task
//                                                  (A1/A2 serialization; the shell calls `gh issue create`)
//   parse-issue                                 -> parse metadata block from GitHub issue body on stdin
//                                                  (A2 deserialization; body is multiline, passed via stdin)
//   validate-claim --issue=JSON --actor=STRING [--prs=JSON]
//                                               -> { result: 'won' | 'lost' } (A3 settle rule)
//   select-claimable --issues=JSON [--merged=JSON] [--plan-deps=JSON]
//                                               -> { claimable: [issue, ...] } (A4 dep-satisfaction filter)
//   reconcile-integration --state=PATH          -> { actions: [...] } (A6 pure-state reconcile; gh JSON on stdin)
//   set-coord --state=PATH [--wave=N] [--base-sha=SHA] [--contract-ref=R] [--integration-branch=B]
//             [--local-run-branch=L] [--mode=M] [--mark-published] [--bootstrap]
//                                               -> CD-7 write: per-key merge of coordination fields;
//                                                  --base-sha/--mark-published require --wave; emits {coordination}.
//                                                  --bootstrap derives {contract_ref, integration_branch}
//                                                  from slug + plan_hash (idempotent, all-or-nothing).
//   update-issue-map --state=PATH --task-id=N [--issue=N] [--pr=N] [--merge-sha=SHA]
//                    [--status=S] [--wave=N]
//                                               -> CD-7 write: create/shallow-merge issue_map[task_id];
//                                                  requires at least one mutating flag; emits {task_id,entry}
//   coord-status --state=PATH [--fail-if-unconfigured] [--fail-if-unpublishable]
//                                               -> { coordination: {...} | null } (READ-ONLY snapshot;
//                                                  non-zero exit on guard flag violations)
//
// ---- qctl async-loop subcommands (§6 — drive the async qctl backend) ----
//   record-qctl-job --state=PATH --task-id=N --job-id=S --key=S
//                                               -> CD-7 write: persist {job_id, key} into state.qctl_jobs[task_id]
//                                                  (the durable job_id path — CD-7 single-writer)
//   enqueue-key --state=PATH --run-slug=S --wave=N --task-id=N --base=SHA [--scope=JSON]
//                                               -> { action:'reuse'|'upsert', key, job } (idempotency check;
//                                                  action:'upsert' -> shell must enqueue + record-qctl-job)
//   artifact-verify --declared-sha256=S --bytes-file=PATH
//                   OR --result=JSON            -> verifyArtifact or parseQctlDigest result
//   status-map --producer-status=S [--apply-ok=B] [--d6-ok=B]
//                                               -> { task_status, flags, producer_status } (§6.2 mapping)
//   base-drift --recorded-base=SHA --current-head=SHA [--scope=JSON]
//                                               -> { action:'apply'|'requeue', requeueBase } (base-drift check)
//   dispatch-wave --state=PATH [--wave=N] [--takeover] [--codex-suppressed]
//                                               -> the `dispatch_fabric` op consumer (lib/dispatch-wave.mjs):
//                                                  NATIVE SPAWN PLAN for the active wave — one governed
//                                                  descriptor per routed task (routing resolved from
//                                                  the host dispatch map), returned for the orchestrating
//                                                  harness to execute with its parallel subagent API, then
//                                                  the SAME record-result transaction. Idempotent on the
//                                                  per-wave dispatch record (run_id, wave, 'dispatch_fabric')
//                                                  persisted BEFORE launch — a retry after an
//                                                  accepted-but-unobserved launch returns the existing
//                                                  record (--takeover supersedes a confirmed-dead attempt);
//                                                  attempt-N+1 retries are serialized by an O_EXCL attempt
//                                                  marker. Guard D ownership is acquired + confirmed before
//                                                  any dispatching transition (blocked owner → loud non-zero
//                                                  exit, nothing dispatched; owner_lock=off skips).
//   dispatch-plan --state=PATH --subsystems=JSON|--subsystems-file=PATH [--spec-path=P]
//                                               -> the dispatch_plan op consumer (lib/continue.mjs
//                                                  dispatchPlanFanout): the NATIVE planning fan-out —
//                                                  one READ-ONLY spawn descriptor per subsystem (class
//                                                  planned-execution, a writes:false role; enumerated
//                                                  roots = repo + spec, no write-scope fields), plus the
//                                                  pre-fan-out `git status --porcelain` snapshot. Prints the
//                                                  spawn plan; the orchestrator re-snapshots the roots after
//                                                  the fan-out (refuse staging on drift) and stages the
//                                                  returned fragments as .plan-fragments.json exactly as
//                                                  before (merge/validate/review gate unchanged). SYNC.
//   acquire-owner  --state=PATH [--session=ID] [--host=H] [--now=MS] [--ttl-ms=N] [--force]
//   heartbeat-owner --state=PATH [--session=ID] [--host=H] [--now=MS]
//   release-owner  --state=PATH [--session=ID] [--host=H] [--now=MS] [--ttl-ms=N] [--force]
//                                               -> Guard D NFS-safe owner sentinel (lib/owner-fs.mjs).
//                                                  Identity is the LLM SESSION (CLAUDE_CODE_SESSION_ID or PI_SESSION_ID),
//                                                  NOT the ephemeral mp process; lock dir = dirname(state).
//                                                  acquire → {outcome: acquire|held-by-self|steal|force|
//                                                  blocked}; heartbeat → held-by-self|lost-to-other;
//                                                  release → released|not-owner|stale-not-released (the
//                                                  freshness gate: a stale owned lock is left for reclaim).
//                                                  fs-only (link/stat/
//                                                  rename/unlink); the .owner.lock is NOT CD-7 state.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readState, parseState, writeState, openGate, clearGate, setActiveRun, clearActiveRun, markTask, setPhase, setStatus, setWorktree, setWorktreeDisposition, setVerifiedSha, setCodexConfig, setReviewConfig, setRenderConfig, loadPlanTasks, buildSeedState, buildTasksFromPlanIndex, appendEvent, setCoordination, applyPlanIndex, upsertTasks, rebasePaths, inferGoalsCapability, completionClass, CURRENT_SCHEMA_VERSION, resolveFormatPin, repairFormatPin } from '../lib/bundle.mjs';
import { buildOwnerIdentity } from '../lib/owner.mjs';
import { acquireOwner, heartbeatOwner, releaseOwner } from '../lib/owner-fs.mjs';
import { snapshotBeforeMigration } from '../lib/migration-snapshot.mjs';
import { detectHost } from '../lib/dispatch/index.mjs';
import { runGit } from '../lib/watch-integrity.mjs';
import { resolveConfigDir } from '../lib/paths.mjs';
import { readEnv, childEnv, resolveRunConfig, resolveProbingMinimum, PLANNING_MODES } from '../lib/config.mjs';
import { createHash } from 'node:crypto';
import { hasWaveRecording, recordingKey } from '../lib/wave-recording.mjs';
import { acquireSeedLock, releaseSeedLock } from '../lib/seed-lock.mjs';
import { canonicalRepoIdentity } from '../lib/recovery-controller.mjs';

// Heavy lib modules load on the verb that needs them. version / detect-host stay
// on the static core; other lightweight verbs load only their own modules.
const lazyImports = new Map();
function importLazy(spec) {
  let pending = lazyImports.get(spec);
  if (!pending) {
    pending = import(spec);
    lazyImports.set(spec, pending);
  }
  return pending;
}

let taskEpisodeEligibleForCompletion;
let parseGoals, validateGoals, goalsHash, validateGoalCheckReceipt, validateGoalsLoadGate;
let planWorktreeCreate, parseWorktreeList, classifyWorktrees, normalizeDisposition, dispositionAfterTeardown, worktreePathFor, worktreeBranchFor, VALID_WORKTREE_DISPOSITION;
let collectDiskDirs, collectBundleRecords;
let planRefsAdd, applyRefsAdd, removeRef, listRefs, ensureRefs, resolveTargetBundlePath, deriveDefaultTargetRepo, canonicalizeRepoRoot, validateTargetSlug, buildEntry, reciprocalDirection, assertDirection;
let issueBodyForTask, parseIssueBody, validateClaimSettle, selectClaimableUnits, reconcileIntegration, isTerminalIssueStatus, isValidIssueStatus, ISSUE_MAP_STATUSES, computeCoordDefaults;
let migrate, detectSchemaVersion, MigrationError;
let decideNextAction;
let prepareWave, declaredScope, verifyScope;
let selectReentry, reentryEventTypes, validateGateReceipt, REVIEW_SUMMARY_AUDIT_RE, sanitizeNotNeededSummary;
let resolveReconciliationTarget, buildReconciliationRows, recordReconciliation, reconciliationPath, RECONCILIATION_FILENAME;
let projectObligations, resolveResumeBrief, renderResumeBrief;
let contextStatus;
let replayInterview, interviewStatus, askQuestion, answerQuestion, withdrawQuestion, recordDraft;
let recordCritic, recordCriticUnavailable, acknowledgeCriticUnavailable, endInterview;
let waiveInterview, reopenInterview, replayLedger;
let captureSchema, amendSkillIdentity, registerSchemaSnapshotModule, replaySchemaCapture;
let mergePlanFragments, validatePlanIndex, analyzePlanSerialization, renderPlanMd, renderPlanHtml;
let amendPlan;
let readScopeEvents, scopeContext, taskFilesEvidence, widenActiveScope, reauthorizeScope;
let buildIntentIdentity, verifyCheckpointEvidence, compareIntentIdentity;
let assertConfiguredDispatchMap;
let computeEnqueueKey, decideEnqueue;
let verifyArtifact, parseQctlDigest;
let mapQctlStatus;
let decideBaseDrift;
let recordWaveResult, preflightNativeRecording, promoteAmendment;
let pinnedGoalsEvidenceHash;
let dispatchWaveViaFabric, reviewNativeResult, disposeReviewEpisode;
let continueRun, dispatchPlanFanout, resolvePlanMdPath;
let finishStep, branchBindingSource, resolveFinishHead, bindingVerifyOutputHash;
let classifyDirt, detectBase, collectVerifyCommands, isVerified, dispositionForChoice, summarizePr, liveCheckDigest, finishCheckpointIdentity;
let finishLocusFacts;
let sweepWorktrees;
let discoverRuns, readDiscoveryConfig, serializeDiscoveryConfig, addDiscoveryRoot, removeDiscoveryRoot, discoveryConfigPath;

async function loadReviewEpisode() {
  if (taskEpisodeEligibleForCompletion) return;
  ({ taskEpisodeEligibleForCompletion } = await importLazy('../lib/review-episode.mjs'));
}
async function loadGoals() {
  if (parseGoals) return;
  ({ parseGoals, validateGoals, goalsHash, validateGoalCheckReceipt, validateGoalsLoadGate } = await importLazy('../lib/goals.mjs'));
}
async function loadWorktree() {
  if (planWorktreeCreate) return;
  ({ planWorktreeCreate, parseWorktreeList, classifyWorktrees, normalizeDisposition, dispositionAfterTeardown, worktreePathFor, worktreeBranchFor, VALID_DISPOSITIONS: VALID_WORKTREE_DISPOSITION } = await importLazy('../lib/worktree.mjs'));
}
async function loadWorktreeFs() {
  if (collectDiskDirs) return;
  ({ collectDiskDirs, collectBundleRecords } = await importLazy('../lib/worktree-fs.mjs'));
}
async function loadRefs() {
  if (listRefs) return;
  ({ planRefsAdd, applyRefsAdd, removeRef, listRefs, ensureRefs, resolveTargetBundlePath, deriveDefaultTargetRepo, canonicalizeRepoRoot, validateTargetSlug, buildEntry, reciprocalDirection, assertDirection } = await importLazy('../lib/refs.mjs'));
}
async function loadGithubCoord() {
  if (issueBodyForTask) return;
  ({ issueBodyForTask, parseIssueBody, validateClaimSettle, selectClaimableUnits, reconcileIntegration, isTerminalIssueStatus, isValidIssueStatus, ISSUE_MAP_STATUSES, computeCoordDefaults } = await importLazy('../lib/github-coord.mjs'));
}
async function loadMigrate() {
  if (migrate) return;
  ({ migrate, detectSchemaVersion, MigrationError } = await importLazy('../lib/migrate.mjs'));
}
async function loadResume() {
  if (decideNextAction) return;
  ({ decideNextAction } = await importLazy('../lib/resume.mjs'));
}
async function loadWave() {
  if (prepareWave) return;
  ({ prepareWave, declaredScope, verifyScope } = await importLazy('../lib/wave.mjs'));
}
async function loadReentryGuard() {
  if (selectReentry) return;
  ({ selectReentry, reentryEventTypes, validateGateReceipt, REVIEW_SUMMARY_AUDIT_RE, sanitizeNotNeededSummary } = await importLazy('../lib/reentry-guard.mjs'));
}
async function loadReconcileIntent() {
  if (resolveReconciliationTarget) return;
  ({ resolveReconciliationTarget, buildReconciliationRows, recordReconciliation, reconciliationPath, RECONCILIATION_FILENAME } = await importLazy('../lib/reconcile-intent.mjs'));
}
async function loadResumeBrief() {
  if (projectObligations) return;
  ({ projectObligations, resolveResumeBrief, renderResumeBrief } = await importLazy('../lib/resume-brief.mjs'));
}
async function loadContextStatus() {
  if (contextStatus) return;
  ({ contextStatus } = await importLazy('../lib/context-status.mjs'));
}
async function loadInterview() {
  if (replayInterview) return;
  ({
    replayInterview, interviewStatus, askQuestion, answerQuestion, withdrawQuestion, recordDraft,
    recordCritic, recordCriticUnavailable, acknowledgeCriticUnavailable, endInterview,
    waiveInterview, reopenInterview, replayLedger,
    captureSchema, amendSkillIdentity, registerSchemaSnapshotModule, replaySchemaCapture,
  } = await importLazy('../lib/interview.mjs'));
}
async function loadPlanMerge() {
  if (mergePlanFragments) return;
  ({ mergePlanFragments, validatePlanIndex, analyzePlanSerialization, renderPlanMd, renderPlanHtml } = await importLazy('../lib/plan-merge.mjs'));
}
async function loadAmend() {
  if (amendPlan) return;
  ({ amendPlan } = await importLazy('../lib/amend.mjs'));
}
async function loadScopeAuthorization() {
  if (readScopeEvents) return;
  ({ readScopeEvents, scopeContext, taskFilesEvidence, widenActiveScope, reauthorizeScope } = await importLazy('../lib/scope-authorization.mjs'));
}
async function loadCheckpointEvidence() {
  if (buildIntentIdentity) return;
  ({ buildIntentIdentity, verifyCheckpointEvidence, compareIntentIdentity } = await importLazy('../lib/checkpoint-evidence.mjs'));
}
async function loadRoutingPolicy() {
  if (assertConfiguredDispatchMap) return;
  ({ assertConfiguredDispatchMap } = await importLazy('../lib/dispatch/routing-policy.mjs'));
}
async function loadQctlEnqueue() {
  if (computeEnqueueKey) return;
  ({ computeEnqueueKey, decideEnqueue } = await importLazy('../lib/qctl-enqueue.mjs'));
}
async function loadQctlArtifact() {
  if (verifyArtifact) return;
  ({ verifyArtifact, parseQctlDigest } = await importLazy('../lib/qctl-artifact.mjs'));
}
async function loadQctlStatus() {
  if (mapQctlStatus) return;
  ({ mapQctlStatus } = await importLazy('../lib/qctl-status.mjs'));
}
async function loadQctlRequeue() {
  if (decideBaseDrift) return;
  ({ decideBaseDrift } = await importLazy('../lib/qctl-requeue.mjs'));
}
async function loadWaveCommit() {
  if (recordWaveResult) return;
  ({ recordWaveResult, preflightNativeRecording, promoteAmendment } = await importLazy('../lib/wave-commit.mjs'));
}
async function loadPromote() {
  if (pinnedGoalsEvidenceHash) return;
  ({ pinnedGoalsEvidenceHash } = await importLazy('../lib/promote.mjs'));
}
async function loadDispatchWave() {
  if (dispatchWaveViaFabric) return;
  ({ dispatchWaveViaFabric, reviewNativeResult, disposeReviewEpisode } = await importLazy('../lib/dispatch-wave.mjs'));
}
async function loadContinue() {
  if (continueRun) return;
  ({ continueRun, dispatchPlanFanout, resolvePlanMdPath } = await importLazy('../lib/continue.mjs'));
}
async function loadFinishStep() {
  if (finishStep) return;
  ({ finishStep, branchBindingSource, resolveFinishHead, bindingVerifyOutputHash } = await importLazy('../lib/finish-step.mjs'));
}
async function loadFinish() {
  if (classifyDirt) return;
  ({ classifyDirt, detectBase, collectVerifyCommands, isVerified, dispositionForChoice, summarizePr, liveCheckDigest, finishCheckpointIdentity } = await importLazy('../lib/finish.mjs'));
}
async function loadFinishLoci() {
  if (finishLocusFacts) return;
  ({ finishLocusFacts } = await importLazy('../lib/finish-loci.mjs'));
}
async function loadSweep() {
  if (sweepWorktrees) return;
  ({ sweepWorktrees } = await importLazy('../lib/sweep.mjs'));
}
async function loadRuns() {
  if (discoverRuns) return;
  ({ discoverRuns, readDiscoveryConfig, serializeDiscoveryConfig, addDiscoveryRoot, removeDiscoveryRoot, discoveryConfigPath } = await importLazy('../lib/runs.mjs'));
}

async function loadAllLazy() {
  await Promise.all([
    loadReviewEpisode(), loadGoals(), loadWorktree(), loadWorktreeFs(), loadRefs(), loadGithubCoord(),
    loadMigrate(), loadResume(), loadWave(), loadReentryGuard(), loadReconcileIntent(), loadResumeBrief(),
    loadContextStatus(), loadInterview(), loadPlanMerge(), loadAmend(), loadScopeAuthorization(),
    loadCheckpointEvidence(), loadRoutingPolicy(), loadQctlEnqueue(), loadQctlArtifact(), loadQctlStatus(), loadQctlRequeue(),
    loadWaveCommit(), loadPromote(), loadDispatchWave(), loadContinue(), loadFinishStep(), loadFinish(), loadFinishLoci(), loadSweep(), loadRuns(),
  ]);
}

// Interview verbs and checkpoint consumers recompute skill identity through the
// schema-snapshot seam. Every non-lightweight verb loads it: an allowlist missed
// `continue` and the guard then failed closed as schema_snapshot_module_not_implemented.
// A missing module leaves the guard fail-closed and does not take down the rest of dispatch.
let schemaSnapshotLoad = null;
async function ensureSchemaSnapshot() {
  await loadInterview();
  if (!schemaSnapshotLoad) {
    schemaSnapshotLoad = (async () => {
      try {
        const mod = await import('../lib/schema-snapshot.mjs');
        registerSchemaSnapshotModule(mod);
      } catch (e) {
        if (e && e.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes('schema-snapshot.mjs')) {
          registerSchemaSnapshotModule(null);
        }
      }
    })();
  }
  await schemaSnapshotLoad;
}

async function preloadCommand(cmd) {
  if (cmd === 'decide') {
    await Promise.all([loadMigrate(), loadResume()]);
    return;
  }
  if (cmd === 'status') {
    await Promise.all([loadReviewEpisode(), loadRefs(), loadRuns(), loadResumeBrief()]);
    return;
  }
  if (cmd === 'runs') {
    await Promise.all([loadRuns(), loadResumeBrief()]);
    return;
  }
  if (cmd === 'set-discovery') {
    await loadRuns();
    return;
  }
  if (cmd == null || cmd === 'version' || cmd === 'detect-host' || cmd === 'config'
    || cmd === 'acquire-owner' || cmd === 'heartbeat-owner' || cmd === 'release-owner') {
    return;
  }
  await loadAllLazy();
  await ensureSchemaSnapshot();
}


// ---- spec/plan gate-review enforcement (the two PRE-EXECUTE adversary gates) ----
// The bin fs boundary for lib/reentry-guard.mjs (the pure scanner). These two functions recompute a
// content hash over the CURRENT bytes of a gate's reviewed artifacts so editing any input RE-ARMS the
// gate (H1: never trust a hash stamped inside a mutable artifact). The plan gate NORMALIZES
// plan.index.json — load-plan itself stamps plan_hash/generated_at DURING the load, so stripping those
// fields keeps the gate key stable across that stamping (no spurious re-review on resume).
// Resolve a gate's reviewed artifacts to CONFINED, role-tagged descriptors — the SINGLE source of truth
// for enforce / record / gate-hash so a record and its guard can never hash different bytes. Every
// candidate is realpathSync'd (existence is fail-closed; symlinks are resolved) then CONFINED to the
// bundle dir: a path that escapes (../, or absolute after realpath — e.g. a symlink spec.md → /tmp/ok)
// is refused on ALL ops, regardless of --force. set-phase NEVER honors path flags (canonical bundle
// paths only), so a caller can't pass --plan-index=/tmp/reviewed to dodge the gate; load-plan / record /
// gate-hash honor --plan-index/--plan-md because there the flag IS the operation target (still confined).
function gateConfine(candidateAbs, bundleDirReal, label) {
  let real;
  try {
    real = fs.realpathSync(candidateAbs);
  } catch (e) {
    die(`gate-review: ${label} unreadable (${candidateAbs}): ${e.message} — refusing (fail-closed: cannot gate a missing/unresolvable artifact).`, 1);
  }
  const rel = path.relative(bundleDirReal, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    die(`gate-review: ${label} resolves outside the bundle (${real} not under ${bundleDirReal}) — refusing (path/symlink escape).`, 1);
  }
  return { absPath: real, relName: rel };
}
function resolveGateArtifacts({ gate, statePath, state, flags, op }) {
  let bundleDirReal;
  try {
    bundleDirReal = fs.realpathSync(path.dirname(statePath));
  } catch (e) {
    die(`gate-review: bundle directory unreadable: ${e.message}`, 1);
  }
  const honorFlags = op === 'load-plan' || op === 'record' || op === 'gate-hash';
  const specRaw =
    state && typeof state.spec_path === 'string' && state.spec_path
      ? state.spec_path
      : path.join(bundleDirReal, 'spec.md');
  const spec = gateConfine(path.resolve(bundleDirReal, specRaw), bundleDirReal, 'spec.md');
  if (gate === 'spec') {
    const descriptors = [{ role: 'spec', ...spec }];
    // Run-Intent tracking (plan-review finding 1 / spec §4): on a goals_enabled bundle the spec gate
    // covers goals.md too, so the gate hash spans spec.md + goals.md — a later sanctioned amendment
    // (the promotion transaction, which rewrites goals.md) re-arms the spec gate exactly like a spec
    // edit. Pre-feature bundles (no goals_enabled marker, no capability/goal events) keep the
    // spec-only hash (back-compat). Appended AFTER spec so a non-goals bundle's hash is byte-identical
    // to before.
    const goalsEvents = readBundleEventsForGoals(statePath, 'gate-review');
    if (bundleGoalsEnabled(state, goalsEvents)) {
      const goals = gateConfine(path.resolve(bundleDirReal, 'goals.md'), bundleDirReal, 'goals.md');
      descriptors.push({ role: 'goals', ...goals });
    }
    return descriptors;
  }
  if (gate === 'plan') {
    const idxRaw = honorFlags && flags['plan-index'] ? flags['plan-index'] : path.join(bundleDirReal, 'plan.index.json');
    const planIndex = gateConfine(path.resolve(bundleDirReal, idxRaw), bundleDirReal, 'plan.index.json');
    const mdRaw = honorFlags && flags['plan-md'] ? flags['plan-md'] : path.join(path.dirname(planIndex.absPath), 'plan.md');
    const planMd = gateConfine(path.resolve(bundleDirReal, mdRaw), bundleDirReal, 'plan.md');
    // FIXED order — the hash is order-sensitive: spec, plan.md, plan.index.json.
    return [{ role: 'spec', ...spec }, { role: 'planMd', ...planMd }, { role: 'planIndex', ...planIndex }];
  }
  throw new Error(`gate-review: unknown gate '${gate}' — expected 'spec' or 'plan'`);
}
// Strip the two SELF-STAMPED, mutable fields (load-plan writes plan_hash + generated_at DURING the load)
// and re-serialize with sorted TOP-LEVEL keys, so the gate key is stable across that stamping and across
// any top-level reordering. Nested order (the task list) is preserved — it is semantic.
function normalizeIndexBytes(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return Buffer.from(JSON.stringify(obj));
  const copy = { ...obj };
  delete copy.plan_hash;
  delete copy.generated_at;
  const sorted = {};
  for (const k of Object.keys(copy).sort()) sorted[k] = copy[k];
  return Buffer.from(JSON.stringify(sorted));
}
// Read a descriptor's gate-relevant bytes by ROLE (not basename — a --plan-index not literally named
// plan.index.json must still be normalized). planIndex: JSON.parse (unparseable → fail-closed die on
// EVERY path, never an empty-buffer pass) then normalize; spec/planMd: raw bytes. `preread` (load-plan's
// already-parsed index) closes the read→hash TOCTOU: we hash the exact object we validate + materialize.
function readGateArtifactBytes(descriptor, preread) {
  if (descriptor.role === 'planIndex') {
    let obj = preread;
    if (obj === undefined) {
      let text;
      try {
        text = fs.readFileSync(descriptor.absPath, 'utf8');
      } catch (e) {
        die(`gate-review: ${descriptor.relName} unreadable: ${e.message} — refusing (fail-closed).`, 1);
      }
      try {
        obj = JSON.parse(text);
      } catch (e) {
        die(`gate-review: ${descriptor.relName} is not valid JSON (${e.message}) — refusing to gate an unparseable plan index.`, 1);
      }
    }
    return normalizeIndexBytes(obj);
  }
  try {
    return fs.readFileSync(descriptor.absPath);
  } catch (e) {
    die(`gate-review: ${descriptor.relName} unreadable: ${e.message} — refusing (fail-closed).`, 1);
  }
}
function computeGateHash(descriptors, prereadIndex) {
  const h = createHash('sha256');
  for (const d of descriptors) {
    h.update(d.relName);
    h.update('\0');
    h.update(readGateArtifactBytes(d, d.role === 'planIndex' ? prereadIndex : undefined));
    h.update('\0');
  }
  return `sha256:${h.digest('hex')}`;
}
// The guard. UNCONDITIONAL: it never reads state.review.adversary — a missing/off flag must NOT be able
// to silently disable enforcement (H5 fail-closed). A recorded done OR skipped event at the CURRENT hash
// satisfies it (a degraded lane records an evidenced skip and the flow advances; that is
// masterplan's own gate contract, and the lane never hard-blocks). --force is the explicit escape hatch: it appends a `<gate>_gate_bypassed`
// audit event and returns (no resolve/hash, so recovery works even with missing/escaping artifacts).
// Otherwise it writes the actionable run_gate_review op to fd 1 with a SYNCHRONOUS write (never out()+exit
// — process.exit can truncate a buffered large write) and EXITS NONZERO (3): a dumb caller fails loudly,
// while the masterplan shell parses the op and satisfies it.
function enforceGateReview(gate, statePath, flags, state, opts = {}) {
  reentryEventTypes('artifact-hash', gate); // validate the gate name up front (throws on caller bug, even under --force)
  if (flags.force) {
    try {
      appendEvent(statePath, {
        type: `${gate}_gate_bypassed`,
        ts: new Date().toISOString(),
        data: { reason: 'force' },
        summary: `${gate} gate bypassed via --force`,
      });
    } catch {
      /* audit is best-effort — never block a --force recovery on an events.jsonl write */
    }
    return;
  }
  const op = opts.op || (gate === 'spec' ? 'set-phase' : 'load-plan');
  const descriptors = resolveGateArtifacts({ gate, statePath, state, flags, op });
  const hash = computeGateHash(descriptors, opts.prereadIndex);
  const eventsPath = path.join(path.dirname(statePath), 'events.jsonl');
  let text = '';
  try {
    text = fs.readFileSync(eventsPath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') die(`gate-review: events.jsonl unreadable: ${e.message}`, 1);
  }
  const hit = selectReentry(text, { kind: 'artifact-hash', gate, key: hash });
  if (hit.present) {
    // The spec-review checkpoint's identity re-verification (§5.5, task 56): on a
    // SCHEMA-BACKED bundle a recorded review satisfies the gate only when the
    // identity it was recorded under still matches the CURRENT tuple — evidence
    // cannot cross an identity boundary, and a receipt recorded before an amended
    // goal set / drifted reconciliation / replaced skill is unavailable here, never
    // a pass. The recorded event's OWN binding is re-verified (never re-derived from
    // the gate hash, which covers only the artifact bytes); a failed re-verification
    // re-arms the gate exactly like an absent review. A LEGACY bundle (or a
    // pre-binding recorded event on one) keeps its historical behavior: the absence
    // is explicit, and the legacy family never satisfies as a schema-backed pass.
    if (gate === 'spec') {
      const specIdentity = buildIntentIdentity({ statePath, skillRoot: resolveInstalledSkillRoot(flags, statePath) });
      if (!specIdentity.ok) {
        die(`gate-review: the spec-review checkpoint cannot establish the run's intent identity — ${specIdentity.reason}`, 1);
      }
      if (specIdentity.family === 'schema_backed') {
        // The newest spec event at THIS hash — the same record selectReentry found.
        let newest = null;
        for (const raw of text.split('\n')) {
          const line = raw.trim();
          if (line === '') continue;
          let rec;
          try { rec = JSON.parse(line); } catch { continue; }
          if (rec?.type !== 'spec_adversary_review' && rec?.type !== 'spec_adversary_review_skipped' && rec?.type !== 'spec_adversary_review_not_needed') continue;
          if (rec.data?.hash !== hash) continue;
          newest = rec;
        }
        if (newest && newest.type === 'spec_adversary_review_not_needed') {
          // Risk-sizing carries no reviewer or section coverage. Re-check only the
          // identity tuple so a goals/reconciliation/skill edit re-arms the gate.
          const bound = newest.data?.intent_identity ?? newest.data?.identity;
          const receiptIdentity = bound && typeof bound === 'object' && !Array.isArray(bound) ? bound : null;
          const recheck = compareIntentIdentity(receiptIdentity, specIdentity);
          if (!recheck.ok) {
            const staleReason = `the recorded review no longer verifies against the current intent identity — [${recheck.status}] ${recheck.reason}`;
            const reviewReason = priorGateReviewReason(text, gate, hash, staleReason);
            fs.writeSync(1, JSON.stringify({
              op: 'run_gate_review',
              gate,
              subject: gateReviewSubject(statePath, gate),
              hash,
              artifacts: descriptors.map((d) => d.relName),
              ...(reviewReason ? { reviewReason } : {}),
              reason: staleReason,
              message: `spec gate: the recorded review is stale at the checkpoint: [${recheck.status}] ${recheck.reason} — re-run the adversary review over the CURRENT run state and record it again.`,
            }) + '\n');
            process.exit(3);
          }
        }
        if (newest && newest.type === 'spec_adversary_review') {
          // The receipt handed to the checkpoint verifier is the recorded event's OWN
          // shape — its identity binding, its coverage, its gate hash, and its lane
          // provenance (the event stores provenance under data.receipt; the verifier's
          // candidates cover provenance/reviewer_identity/flat members).
          const recData = newest.data ?? {};
          const recheck = verifyCheckpointEvidence({
            checkpoint: 'spec_review',
            receipt: {
              ...recData,
              hash,
              ...(recData.receipt && typeof recData.receipt === 'object'
                ? {
                    reviewer_identity: {
                      dispatch_id: recData.receipt.dispatch_id,
                      model: recData.receipt.model,
                      output_tokens: recData.receipt.output_tokens,
                    },
                  }
                : {}),
            },
            current: specIdentity,
          });
          if (!recheck.ok) {
            const staleReason = `the recorded review no longer verifies against the current intent identity — [${recheck.status}] ${recheck.reason}`;
            const reviewReason = priorGateReviewReason(text, gate, hash, staleReason);
            fs.writeSync(1, JSON.stringify({
              op: 'run_gate_review',
              gate,
              subject: gateReviewSubject(statePath, gate),
              hash,
              artifacts: descriptors.map((d) => d.relName),
              ...(reviewReason ? { reviewReason } : {}),
              reason: staleReason,
              message: `spec gate: the recorded review is stale at the checkpoint: [${recheck.status}] ${recheck.reason} — re-run the adversary review over the CURRENT run state and record it again.`,
            }) + '\n');
            process.exit(3);
          }
        }
      }
    }
    return;
  }
  const reviewReason = priorGateReviewReason(text, gate, hash, null);
  const opObj = {
    op: 'run_gate_review',
    gate,
    subject: gateReviewSubject(statePath, gate),
    hash,
    artifacts: descriptors.map((d) => d.relName),
    ...(reviewReason ? { reviewReason } : {}),
    message:
      `${gate} gate: no cross-vendor adversarial review is recorded for the CURRENT ${gate} artifacts. ` +
      `Run the harness-native adversary review (adversary class: breaker role on its governed lane, ` +
      `or the adversarial panel for cross-vendor coverage) over them, then record it: ` +
      `\`mp record-gate-review --state=${statePath} --gate=${gate} --status=done --review-json=<review.json> --digest-file=<notes>\` ` +
      `(which pulls provider/model/dispatch_id/output_tokens out of the review's reviewers[] for you; ` +
      `--receipt=<receipt.json> still accepts a hand-built receipt, and --status=skipped --reason=<why> ` +
      `--digest-file=<notes> records a degraded lane), then retry this ` +
      `transition. (--force bypasses for recovery/scripting and is audited.)`,
  };
  fs.writeSync(1, JSON.stringify(opObj) + '\n');
  process.exit(3);
}

// ---- run-Intent transition guards: spec→plan capture + split-brain hash guard --------------
//
// A goals_enabled bundle captures its run Intent (goals.md: topic anchor + ## Intent) when it
// enters the plan phase — mechanically, no separate operator approval (the spec gate is where
// the operator already approves the Intent: its hash spans spec.md + goals.md and its prompt
// step presents the Intent). Its on-disk goals.md must never silently diverge from the committed
// hash. Both guards read the EVENT LOG (authority order: events > state) and are fs-only.
// Pre-feature bundles (no goals_enabled marker AND no capability/goal events) are exempt — the
// guards no-op.
function readBundleEventsForGoals(statePath, label) {
  const eventsPath = path.join(path.dirname(statePath), 'events.jsonl');
  let text = '';
  try {
    text = fs.readFileSync(eventsPath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') die(`${label}: events.jsonl unreadable: ${e.message}`, 1);
  }
  return text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
// The committed goals hash from the event log: the LAST goals_frozen/goal_amended event's hash (both
// carry data.goals_hash; goal_amended's equals its new_goals_hash). null when neither event exists.
function committedGoalsHash(events) {
  const lineage = events.filter((e) => e.type === 'goals_frozen' || e.type === 'goal_amended');
  if (!lineage.length) return null;
  return lineage[lineage.length - 1]?.data?.goals_hash ?? null;
}
// Is this bundle goals-capable? Authority order events > state: any capability/goal event, OR the
// state.yml goals_enabled marker (covers a freshly-seeded bundle whose events.jsonl isn't written yet).
function bundleGoalsEnabled(state, events) {
  if (inferGoalsCapability(events).enabled) return true;
  return state != null && typeof state === 'object' && state.goals_enabled === true;
}
// §6.1 helper: the goals hash under the bundle's DURABLE format pin — the pin selects
// the canonicalizer, and the goals gates compare against event hashes written by
// goals-load (historically) and every goal amendment under the SAME pin. A pin-less bundle (the legacy shape) keeps
// the unpinned hash, which IS its canonical one. The repair is §6.1's sanctioned one.
function pinnedGoalsHash(statePath, goalsMd) {
  // One pin, every writer and guard: the same helper promote.mjs uses for lineage.
  try {
    return pinnedGoalsEvidenceHash(statePath, goalsMd);
  } catch (e) {
    die(`goals hash: ${e.message}`, 1);
  }
}

// Part 1 — the spec→plan INTENT CAPTURE seam (set-phase --phase=plan), split in two (L1):
// VALIDATE (below) runs on EVERY attempt regardless of an existing freeze, and the APPEND
// (Part 1b) runs only after every plan-entry check — (a) this document + interview
// validation, (b) the split-brain guard, (c) the spec-review gate — has passed on THIS
// attempt. (a) validates goals.md — the topic anchor and the ## Intent block must be present and the
// Intent fields well-formed (the historical G blocks are neither required nor validated; a
// document that still carries them hashes identically); (b) the interview-exit +
// Assumptions-coverage gate (validateGoalsLoadGate — the same checks goals-load enforced,
// with exactly its exemptions: a bundle whose interview never ran — a pre-interview legacy
// bundle — proceeds with a stated skip, and a waived exit needs its durable
// interview_waived event). A bundle already frozen at the same hash gets no second event
// (the split-brain guard owns hash consistency from there). No operator approval receipt is
// required at this step: the spec gate, whose hash covers goals.md, is where the operator
// approves the Intent. `--force` does NOT bypass validation (it bypasses only the
// spec-review gate): capture is mechanical document and ledger validation, not ceremony —
// a missing Intent or an open interview is a data problem no force flag can fix.
function validateRunIntentAtPlanEntry(statePath, state) {
  const events = readBundleEventsForGoals(statePath, 'intent-capture');
  if (!bundleGoalsEnabled(state, events)) return null; // pre-feature: exempt
  const dir = path.dirname(statePath);
  const goalsMdPath = path.join(dir, 'goals.md');
  let goalsMd;
  try {
    goalsMd = fs.readFileSync(goalsMdPath, 'utf8');
  } catch (e) {
    die(
      `set-phase: goals.md unreadable (${e.message}) — the run Intent (topic anchor + ## Intent block) ` +
        'is captured when the run enters plan. Write goals.md first; the brainstorm steps produce it.',
      1
    );
  }
  const parsed = parseGoals(goalsMd);
  if (typeof parsed.topicSeed !== 'string' || parsed.topicSeed.trim() === '') {
    die(
      'set-phase: goals.md carries no `topic:` anchor — the run Intent begins with the verbatim ' +
        'original request; a document without it cannot be captured. Restore the anchor.',
      1
    );
  }
  if (!parsed.intent) {
    die(
      'set-phase: goals.md carries no `## Intent` block — the run Intent is what the delivered work ' +
        'is judged against, and the spec gate approves it. Write the Intent block (why / outcome / ' +
        'anti_goals / done_means) before entering plan.',
      1
    );
  }
  const val = validateGoals(parsed);
  if (!val.ok) die(`set-phase: invalid goals.md — ${val.error}`, 1);
  // The interview-exit + Assumptions-coverage gate, keyed on the INTERVIEW LEDGER exactly as
  // goals-load keyed it: an interview that was STARTED must exit properly (§5.4); a bundle
  // where none ran (a pre-interview legacy bundle) proceeds with a stated skip. The spec text
  // comes from the bundle's own spec.md (set-phase honors no path flags); an exhausted exit
  // with no readable spec fails closed inside validateGoalsLoadGate.
  {
    let replay;
    try {
      replay = replayInterview(statePath);
    } catch (e) {
      die(`set-phase: cannot replay the interview ledger: ${e.message}`, 1);
    }
    const evs = replay.events ?? [];
    const hasInterview = evs.some((e) => String(e?.type ?? '').startsWith('interview_'));
    if (hasInterview) {
      let specText = null;
      const specPath = state && typeof state.spec_path === 'string' && state.spec_path
        ? state.spec_path
        : path.join(dir, 'spec.md');
      try {
        specText = fs.readFileSync(path.resolve(dir, specPath), 'utf8');
      } catch {
        specText = null; // validateGoalsLoadGate fails closed on an exhausted exit without a spec
      }
      const gate = validateGoalsLoadGate({ replay, specText });
      if (!gate.ok) die(`set-phase: ${gate.code}: ${gate.error}`, 1);
    } else {
      // A bundle with NO interview ledger predates the interview (a v1 bundle); it has no
      // exit to gate on. The skip is stated rather than silent, so it can never be mistaken
      // for a gate that passed.
      process.stderr.write('masterplan: set-phase: no interview ledger on this bundle — the §5.4 exit gate has no exit to judge; a deliberate skip is recorded with `mp interview waive --reason`\n');
    }
  }
  // §6.1: the canonical hash under the bundle's DURABLE format pin — a schema_backed bundle
  // whose versioned representation was stripped dies here (rejected downgrade), never hashed.
  return pinnedGoalsHash(statePath, goalsMd);
}

// Part 1b — the freeze APPEND (L1): the ONLY idempotent step of the capture seam. It runs
// after every plan-entry check has passed on THIS attempt (document + interview validation
// above, then the split-brain guard and the spec-review gate in the set-phase caller), so a
// failed attempt never leaves a freeze that masks the checks — and a bundle already frozen
// gets no second event (the split-brain guard owns hash consistency from there).
function appendRunIntentFreeze(statePath, hash) {
  const events = readBundleEventsForGoals(statePath, 'intent-capture');
  if (!hash || events.some((e) => e.type === 'goals_frozen')) return;
  appendEvent(statePath, {
    type: 'goals_frozen',
    ts: new Date().toISOString(),
    data: { goals_hash: hash, goals: [] },
    summary: `run intent frozen at ${hash} (no goal blocks — new documents carry topic + Intent only)`,
  });
}
// Part 2 — the SPLIT-BRAIN hash guard (set-phase + load-plan). Recompute goals.md's hash via lib/goals.mjs
// and compare it to the committed hash from the event log; a mismatch means goals.md drifted out-of-band
// from the last goals_frozen/goal_amended commit (a hand-edit / split brain). Exit non-zero with a
// reconcile message. NO-OP when the bundle is pre-feature OR no goals_frozen/goal_amended event exists yet
// (that window belongs to the capture seam — PLAN-GATE FINDING). --force is deliberately NOT honored: a
// split brain is a data-integrity error the operator must reconcile, not bypass.
function enforceGoalsSplitBrainGuard(statePath, state, transition) {
  const events = readBundleEventsForGoals(statePath, 'goals-split-brain');
  if (!bundleGoalsEnabled(state, events)) return; // pre-feature: exempt
  const committed = committedGoalsHash(events);
  if (committed === null) return; // pre-capture: capture gate owns this window
  const goalsMdPath = path.join(path.dirname(statePath), 'goals.md');
  let goalsMd;
  try {
    goalsMd = fs.readFileSync(goalsMdPath, 'utf8');
  } catch (e) {
    die(
      `${transition}: goals.md unreadable (${e.message}) but the event log records a frozen goal set at ` +
        `${committed} — reconcile the bundle (restore goals.md, or record the change through an ` +
        `approved promotion transaction) before advancing.`,
      1
    );
  }
  const actual = pinnedGoalsHash(statePath, goalsMd);
  if (actual !== committed) {
    die(
      `${transition}: goals.md hash ${actual} does not match the committed Intent hash ${committed} from the ` +
        `last goals_frozen/goal_amended event — goals.md drifted out-of-band (split brain). Reconcile before ` +
        `advancing: record the change through an approved promotion transaction (sanctioned), or restore ` +
        `goals.md to the committed content.`,
      1
    );
  }
}

// ---- tiny arg parser: positional[], flags{} (--k=v, or --k as boolean true) ----
// R9-36: these flags take a VALUE, so the space form `--k <value>` is accepted alongside
// `--k=<value>`. The next token is consumed only when it exists and is not itself an option
// (does not start with `--`). R9-47: a value flag left without a non-empty string — bare, or
// followed by another `--option`, or given as `--k=` — is a usage error, checked once after
// parsing for every name in VALUE_FLAGS. Every other flag keeps today's boolean behaviour.
const VALUE_FLAGS = new Set([
  'repo-root',
  'state',
  'phase',
  'plan-index',
  'fragments',
  'out',
  'slug',
  'wave',
]);
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const name = a.slice(2);
        const next = argv[i + 1];
        if (VALUE_FLAGS.has(name) && next !== undefined && !next.startsWith('--')) {
          flags[name] = next;
          i++;
        } else {
          flags[name] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

// A7 (2026-08-30): fail-closed flag parsing — the doctor convention. Every `--flag` the
// parsed CLI passes must be one bin actually reads (the union across all verbs below, from
// `flags['x']` / `flags.x` / `need(flags, 'x')` sites in this file). An unknown flag was
// silently ignored before A7 (a typo'd mutating flag — set-phase, mark-task,
// record-result, finish-step — could be dropped without any signal); now it exits 2 like
// doctor does. This is a global allowlist: no documented invocation breaks, because every
// flag some verb reads is in the set. A flag typo that collides with another verb's valid
// name is the one residual gap (mitigated by the positive cli-surface cross-check test).
const KNOWN_FLAGS = new Set(
  ('actor add-root adversary-review after agent-is-pi agent-is-codex agents-md alive all apply apply-ok ' +
    'approval args autonomy base base-sha baseline before bootstrap branch branch-exists branches ' +
    'bytes-file choice codex-base codex-count codex-digest-file codex-done codex-reason codex-review ' +
    'codex-skipped codex-suppressed complexity complexity-source contract-ref count created-at ' +
    'current-head cwd d6-ok data date dead declared-sha256 detail digest-file direction ' +
    'disposition docs-count docs-normalized docs-reason docs-skipped docs-suppressed existing ' +
    'fabric fail-if-unconfigured fail-if-unpublishable force fragments from gate generated-at gh-json ' +
    'head host id images integration-branch issue issues job-id ' +
    'key kind label linked-worktree local-run-branch mark-published merge-sha merged meta mode ' +
    'native-tools no-workflow note note-file now opened-at out owner-lock phase plan plan-deps plan-hash ' +
    'plan-html plan-index plan-index-path plan-md plan-path planning-mode porcelain pr predecessor ' +
    'predecessor-transcript producer-status prs prune prune-non-pending pushed publication-approved publication-head reason receipt reconcile ' +
    'recorded-base removal-confirmed removal-force remove-root render-images repo repo-git-dir repo-root ' +
    'repos-allowlist result result-file retro-only review review-base review-count review-digest-file ' +
    'review-done review-fallback-reason review-json review-not-needed review-reason review-reviewer review-skipped review-verdict reviews-file recovery-head recovery-repo roots routing run-id run-slug ' +
    'schema-version scope session sha slug spec-path state status subsystems ' +
    'subsystems-file summary takeover target task task-id to topic ts ttl-ms type verify-failed ' +
    'verify-output verify-passed wave worktree worktree-list worktree-registered ' +
    'ws-baseline ' +
    // §5.3 interview ledger + §7.5 rejection + the deploy/final-check flags
    'class corrected critic-unavailable-ack deploy-abort deploy-attest deploy-authorize deploy-rerun '  +
    'deploy-retry deploy-skip deploy-step-done done-adhoc-file error file intent-choice intent-confirmed intent-rejected '  + 'archive-pushed archive-push-skipped '  +
    'deploy-chain-hash exit focus interview-waived model overlap-review payload-file resolves '  +
    'approval-file diff-file result-goals-file result-spec-file self transaction-id '  +
    'review-file round supersedes '  +
    'successor text unavailable '  +
    // §5.5/§6.1 schema capture + skill-identity amendment (task 58): the capture/amendment
    // subcommand flags. --skill-root is the installed skill to capture; --identity-file is the
    // task-52 snapshot/identity result the recorder consumes; --approval is the operator's
    // approval receipt JSON for the amendment.
    'identity-file skill-root '  +
    // §5.3 schema-backed convergence (task 53): --coverage-file is the section-coverage
    // record a schema-backed terminal evaluation requires (one row per checked section,
    // validated against the frozen schema snapshot).
    'coverage-file '  +
    // §6.3 intent reconciliation: --repository/--remote/--ref override the target derived
    // from the bundle's own git context; --verdict is a comma-separated section=verdict
    // judgment list; --accepted is the operator's acknowledgement of a drift/retarget.
    // (`--ref` is the git ref to reconcile against; it is NOT `--contract-ref`, which is the
    // coordination contract ref and means something else.)
    'repository remote ref verdict accepted '  +
    'version-fix window').split(' ')
);

// `bootstrap` is scripts/bootstrap-v10.mjs's own CLI, never an `mp` verb. Accepting it here —
// even to print an error later — would imply masterplan drives the irreversible stage.
const REFUSED_VERBS = new Set(['bootstrap', 'bootstrap-arm', 'bootstrap-record', 'bootstrap-status']);

function rejectUnknownFlags(flags) {
  for (const name of Object.keys(flags)) {
    if (!KNOWN_FLAGS.has(name)) {
      die(`unknown flag --${name} (exit 2, doctor-style — a typo'd flag is a hard error, never silently dropped)`);
    }
  }
}

// Exported for the A7 positive cross-check test: every documented --flag must be a
// recognized flag name, and the complete recognized set is this set.
export function isKnownFlag(name) {
  return KNOWN_FLAGS.has(name);
}
export { KNOWN_FLAGS };
export { parseArgs };

// §5.5 (pre-publish review fix round — finding 1): the installed /intent skill's root the
// RUNTIME identity guard resolves. The resolution order is:
//   1. the explicit --skill-root flag (the operator names the installed skill),
//   2. the bundle's OWN recorded capture root — the schema_captured event's skill_root
//      field (the absolute path the capture resolved, read back through the same replay
//      path every ledger consumer uses),
//   3. null — and every caller FAILS CLOSED through the guard's named skill_absent refusal.
// The repo-side pin (policy/design-intent-skill.json) is the IDENTITY CONTRACT — commit,
// digest and provenance, verified by test/design-intent-host-contract.test.mjs — and is
// NEVER read for a runtime root: a runtime read of the dev checkout it names would both
// recompute the wrong skill (a dev edit silently passes or fails the guard) and route the
// production guard through the development tree (a production-boundary violation). The
// root the CAPTURE used is the root the guard recomputes — that is the whole point of the
// §5.5 equality: the identity recorded at capture is the identity of the skill at that root.
// Existing bundles whose capture predates the field carry no skill_root: they resolve null
// and fail closed, exactly like any other unresolved root.
function resolveInstalledSkillRoot(flags, statePath) {
  if (flags?.['skill-root'] !== undefined && String(flags['skill-root']).trim() !== '') {
    return String(flags['skill-root']);
  }
  if (typeof statePath === 'string' && statePath.trim() !== '') {
    try {
      const ledger = replaySchemaCapture(statePath);
      const recorded = ledger.captured && typeof ledger.captured.skill_root === 'string'
        ? ledger.captured.skill_root.trim()
        : '';
      if (recorded !== '') return recorded;
    } catch {
      // An unreadable ledger is a fail-closed outcome, not a fallback to another source:
      // the guard's consumers surface their own named unreadable failures.
    }
  }
  return null;
}


// The environment is read through ONE seam so tests can inject it and the audit has a single
// site to check (task 21's readEnv/childEnv contract). Several callees take a whole env OBJECT
// rather than a name, so `readEnvAll` hands them a view whose every property read still goes
// through `readEnv` — returning `process.env` directly would route around the seam it claims
// to be, which is how an audit passes while the reads escape it.
function readEnvAll() {
  return new Proxy(Object.create(null), {
    get: (_t, name) => (typeof name === 'string' ? readEnv(name) : undefined),
    has: (_t, name) => typeof name === 'string' && readEnv(name) !== undefined,
    // Enumeration goes through the seam as well: taking the key set from process.env would
    // hide a key an injected environment supplies and the real one lacks.
    ownKeys: () => Object.keys(childEnv({})),
    getOwnPropertyDescriptor: (_t, name) => {
      const value = typeof name === 'string' ? readEnv(name) : undefined;
      return value === undefined ? undefined : { value, enumerable: true, configurable: true };
    },
  });
}

// The deploy-stage answer flags. Every one of them names its step explicitly as
// `<group>[<index>]`, so a flag intended for one step can never land on another.
function parseStepRef(value, flagName) {
  const m = /^([A-Za-z_]+)\[(\d+)\]$/.exec(String(value ?? '').trim());
  if (!m) die(`${flagName} expects <group>[<index>], e.g. release[0] — got ${JSON.stringify(value)}`, 2);
  return { group: m[1], index: Number(m[2]) };
}

function deployFlags(flags) {
  const out = {};
  if (flags['deploy-authorize']) out.deployAuthorize = parseStepRef(flags['deploy-authorize'], '--deploy-authorize');
  // retry answers a FAILED step; rerun answers an INDETERMINATE one. They are distinct verbs
  // because the states they answer are distinct: a retry re-runs work known to have failed, a
  // rerun replays work whose outcome was never observed.
  if (flags['deploy-retry']) out.deployRetry = parseStepRef(flags['deploy-retry'], '--deploy-retry');
  if (flags['deploy-rerun']) out.deployRerun = parseStepRef(flags['deploy-rerun'], '--deploy-rerun');
  if (flags['deploy-skip']) out.deploySkip = parseStepRef(flags['deploy-skip'], '--deploy-skip');
  if (flags['deploy-attest']) out.deployAttest = parseStepRef(flags['deploy-attest'], '--deploy-attest');
  if (flags['deploy-abort']) out.deployAbort = true;
  if (flags['deploy-step-done']) {
    const ref = parseStepRef(flags['deploy-step-done'], '--deploy-step-done');
    // The exit status IS the report. Defaulting a missing or malformed one to 0 would record an
    // unobserved result as a success — the exact thing §7.1 exists to prevent.
    if (flags.exit === undefined) die('--deploy-step-done requires --exit=<status> — the step\'s observed exit code', 2);
    const exit = Number(flags.exit);
    if (!Number.isInteger(exit) || exit < 0 || exit > 255) {
      die(`--exit must be an integer 0-255 (the observed exit code), got ${JSON.stringify(flags.exit)}`, 2);
    }
    out.deployStepDone = {
      ...ref,
      exit,
      ...(typeof flags['digest-file'] === 'string' ? { digestFile: flags['digest-file'] } : {}),
    };
  }
  return out;
}

// §7.2 post-archive push answers. --archive-pushed --sha=<head> records the archive push;
// --archive-push-skipped [--reason=...] records the decline. Both parse-then-forward like
// intentRejection; the lib refuses an answer without an open push_archive gate, and
// rejectUnknownFlags means the flags are registered in KNOWN_FLAGS.
function pushArchiveAnswer(flags) {
  const out = {};
  if (flags['archive-pushed']) {
    const sha = typeof flags.sha === 'string' ? flags.sha.trim() : '';
    if (!sha) die('--archive-pushed requires --sha=<sha> (the pushed archive head)', 2);
    out.archivePushed = { sha };
  }
  if (flags['archive-push-skipped']) {
    out.archivePushSkipped = {
      reason: typeof flags.reason === 'string' && flags.reason.trim()
        ? flags.reason.trim()
        : 'the operator declined to push the archive',
    };
  }
  if (out.archivePushed && out.archivePushSkipped) {
    die('--archive-pushed and --archive-push-skipped were supplied together — the push_archive gate takes exactly one answer', 2);
  }
  return out;
}

// §7.5: a rejection names its class AND the successor that discharges it. --successor is
// required because an obligation with no named successor is one nobody can close.
function intentRejection(flags) {
  const cls = String(flags.class ?? '');
  if (cls !== 'implementation' && cls !== 'intent') {
    die('--intent-rejected requires --class=implementation|intent', 2);
  }
  const successor = typeof flags.successor === 'string' ? flags.successor.trim() : '';
  if (!successor) {
    die('--intent-rejected requires --successor=<slug> — the successor bundle that discharges the obligation', 2);
  }
  return { class: cls, reason: need(flags, 'reason'), successor };
}

// A plan verb defaults to the plan index the bundle recorded at seed: the state file already
// names it, so requiring the caller to repeat it invites the two disagreeing.
function storedPlanIndexPath(flags) {
  const statePath = flags.state;
  if (typeof statePath !== 'string' || !statePath) die('missing required --plan-index (and no --state to read plan_index_path from)', 2);
  let st = null;
  try { st = parseState(fs.readFileSync(statePath, 'utf8')); } catch { st = null; }
  const stored = st && typeof st.plan_index_path === 'string' ? st.plan_index_path : null;
  if (stored) return stored;
  const fallback = path.join(path.dirname(statePath), 'plan.index.json');
  if (fs.existsSync(fallback)) return fallback;
  die('missing required --plan-index (the bundle records no plan_index_path and no plan.index.json sits beside state.yml)', 2);
  return null;
}

// Comparison loci for the same-wave overlap checks (prepareWave / validatePlanIndex /
// mergePlanFragments / analyzePlanSerialization): MAIN from `dir`'s git common dir, the run
// worktree from state (else derived from its slug). `state` may be null: the sibling state.yml
// is read when present. Returns {} outside a git repository, which keeps the comparison lexical.
function comparisonLociOpts(dir, state = undefined) {
  let mainRoot;
  try {
    mainRoot = path.dirname(runGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  } catch {
    return {};
  }
  let st = state;
  if (st === undefined) {
    try { st = parseState(fs.readFileSync(path.join(dir, 'state.yml'), 'utf8')); } catch { st = null; }
  }
  const slug = typeof st?.slug === 'string' ? st.slug : '';
  const recorded = typeof st?.worktree === 'string' ? st.worktree
    : typeof st?.worktree?.path === 'string' ? st.worktree.path : null;
  return { loci: { mainRoot, slug, ...(recorded ? { worktree: recorded } : {}) } };
}

// §7.5: read the predecessor's intent-rejection, if it has one. Only an `intent`-class
// rejection carries a correction for the successor's interview — an `implementation` rejection
// says the build was wrong, not that the goal was misunderstood, so it projects the class alone.
function projectPredecessorRejection(statePath, predecessorSlug) {
  try {
    const repoRoot = deriveDefaultTargetRepo(statePath);
    const bundleDir = path.join(repoRoot, 'docs', 'masterplan', predecessorSlug);
    const rejection = [...readEventsSafe(bundleDir)].reverse()
      .find((e) => e && e.type === 'incomplete_authorized' && String(e.reason ?? '').startsWith('intent_rejected'));
    if (!rejection) return null;
    return {
      class: rejection.class ?? null,
      ...(rejection.class === 'intent' && rejection.correction ? { correction: rejection.correction } : {}),
      ...(rejection.correction && !rejection.class ? { correction: rejection.correction } : {}),
    };
  } catch {
    return null;
  }
}

// The planning mode `mp continue` routes on: resolved from the config chain (CLI > repo > user
// > default) at the run's own repo root. Null means the chain RESOLVED and had nothing to say,
// in which case the value the bundle recorded at seed stands.
//
// A resolution FAILURE is not null. "The hierarchy said nothing" and "the hierarchy could not
// be read" are different facts, and collapsing them is how a malformed config silently routes
// a run on a stale persisted mode — the substitution the fail-closed rule forbids. The error
// propagates to the caller's own try, which turns it into a loud stop.
function continuePlanningMode(flags, statePath) {
  // A PRESENT flag with a non-string value is `--planning-mode` written bare, which the parser
  // reads as a boolean. Dropping it would discard an explicit control and resume on the mode
  // recorded at seed — the stale-value substitution this whole path exists to prevent — so
  // presence is checked independently of type.
  const cli = {};
  if (Object.prototype.hasOwnProperty.call(flags, 'planning-mode')) {
    const raw = flags['planning-mode'];
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new Error(`continue: --planning-mode needs a value (one of ${PLANNING_MODES.join('|')})`);
    }
    cli.planning_mode = raw;
  }
  let resolved;
  try {
    resolved = resolveRunConfig({ cli, repoRoot: deriveDefaultTargetRepo(statePath), env: readEnvAll() });
  } catch (e) {
    // "The hierarchy could not be evaluated" is not "the hierarchy said nothing". An invalid
    // configured value throws out of validateEnum and lands here; so does an underivable repo
    // root. Either way the persisted mode must not quietly take over.
    throw new Error(`continue: the planning mode could not be resolved (${e.message}) — fix the configuration rather than resuming on the mode recorded at seed`);
  }
  const mode = resolved?.values?.planning_mode ?? null;
  // Validated against the enum HERE as well. The resolver is the authority, but a value that
  // slipped through would otherwise surface much later as a decide-error ask, which the CLI
  // reports as a successful op rather than a failure.
  if (mode !== null && !PLANNING_MODES.includes(mode)) {
    throw new Error(`continue: resolved planning mode ${JSON.stringify(mode)} is not one of ${PLANNING_MODES.join('|')}`);
  }
  return mode;
}

// §8: the digest of the run inventory a review judged. `runs list` prints it, the review file
// carries it, and both recorders recompute it and refuse a mismatch (`overlap_review_stale`).
// It is STALENESS DETECTION, not a lock — concurrency is handled by the seed lock's ordering.
function inventoryDigest(runs) {
  const canonical = (runs ?? []).map((r) => ({
    repo: r.repo ?? null, slug: r.slug ?? null, status: r.status ?? null,
    phase: r.phase ?? null, planned_paths: Array.isArray(r.planned_paths) ? [...r.planned_paths].sort() : [],
  })).sort((a, b) => `${a.repo}\u0000${a.slug}`.localeCompare(`${b.repo}\u0000${b.slug}`));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

// The overlap review a seed (or a resumed run) records. Its digest must match the inventory as
// it stands NOW; anything else is a review of a repository that has since moved.
// THROWS rather than die()s: it runs inside the repo seed lock, and `die` calls process.exit(),
// which skips `finally` and would leak the lock on every refusal.
function loadOverlapReview(reviewPath, repoRoot, label) {
  let review;
  try {
    review = JSON.parse(fs.readFileSync(String(reviewPath), 'utf8'));
  } catch (e) {
    throw new Error(`${label}: --overlap-review unreadable or not JSON: ${e.message}`);
  }
  if (!review || typeof review !== 'object' || Array.isArray(review)) {
    throw new Error(`${label}: the overlap review must be a JSON object`);
  }
  if (typeof review.inventory_sha256 !== 'string' || !review.inventory_sha256) {
    throw new Error(`${label}: the overlap review must carry the inventory_sha256 it judged`);
  }
  if (!Array.isArray(review.candidates)) {
    throw new Error(`${label}: the overlap review must carry a candidates array (an empty inventory still yields a review with zero candidates)`);
  }
  const action = review.action ?? review.outcome;
  if (typeof action !== 'string' || !action) {
    throw new Error(`${label}: the overlap review must carry an action`);
  }
  let current;
  try {
    current = inventoryDigest(discoverRuns({ repoRoot }).runs);
  } catch (e) {
    throw new Error(`${label}: cannot recompute the run inventory: ${e.message}`);
  }
  if (current !== review.inventory_sha256) {
    throw new Error(`${label}: overlap_review_stale — the review judged inventory ${review.inventory_sha256.slice(0, 12)} but the repository now reads ${current.slice(0, 12)}; re-run \`mp runs list\` and review again`);
  }
  return { review, action, digest: current };
}

// A bundle's events, or an empty list: a surface that merely REPORTS must never fail because
// a foreign or half-written bundle could not be read.
function readEventsSafe(bundleDir) {
  try {
    return fs.readFileSync(path.join(bundleDir, 'events.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// `pushed: no` until an archive_pushed event lands: a local `complete` is not visible to another
// host or to GitHub's doctor, and reporting it as pushed would claim a visibility it lacks (§7.4).
function archivePushedOf(events) {
  return (events ?? []).some((e) => e && e.type === 'archive_pushed') ? 'yes' : 'no';
}

// Open required_successor obligations, with the exact seed command that discharges each one.
// Both surfaces print these through lib/resume-brief.mjs's projection so a run cannot be read
// as finished while it still owes a successor.
function openObligations(repoRoot) {
  try {
    return projectObligations({ repoRoot }).map((o) => ({
      ...o,
      // The EXACT command, not a sketch: seed requires a state path, a topic and the overlap
      // review, so a string missing them is not something the operator can run.
      seed_command: seedCommandFor(repoRoot, o),
    }));
  } catch {
    return [];
  }
}

// The full `mp seed` invocation that discharges an obligation. Every argument seed requires is
// present, so the printed line is runnable rather than illustrative.
function seedCommandFor(repoRoot, obligation) {
  const statePath = path.join(repoRoot, 'docs', 'masterplan', obligation.slug, 'state.yml');
  const topic = obligation.reason ? String(obligation.reason) : `successor to ${obligation.source}`;
  // A concrete path, not a placeholder: `<review.json ...>` contains shell redirection
  // characters and spaces, so a command carrying it cannot be pasted and run.
  const reviewPath = path.join(repoRoot, 'docs', 'masterplan', `.overlap-review-${obligation.slug}.json`);
  return [
    'mp', 'seed',
    `--state=${statePath}`,
    `--slug=${obligation.slug}`,
    `--topic=${topic}`,
    `--repo-root=${repoRoot}`,
    `--predecessor=${obligation.source}`,
    `--overlap-review=${reviewPath}`,
  ].map(shellQuote).join(' ');
}

// POSIX single-quoting: every argument survives spaces, $, backticks and quotes intact. A path
// like `/tmp/my repo` or a topic carrying `$(...)` must not change meaning when pasted.
function shellQuote(arg) {
  const str = String(arg);
  return /^[A-Za-z0-9_./:=-]+$/.test(str) ? str : `'${str.replace(/'/g, `'\\''`)}'`;
}

// The harness's auto-compact window, read from the harness's OWN settings file. This is a
// read: masterplan never writes harness settings, so an unreadable file is reported as such
// rather than created or defaulted silently.
function readHarnessAutoCompactWindow() {
  const dir = resolveConfigDir(readEnvAll());
  const file = path.join(dir, 'settings.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const value = data?.autoCompactWindow ?? data?.env?.autoCompactWindow ?? null;
    return {
      value: Number.isFinite(Number(value)) ? Number(value) : null,
      source: file,
      readable: true,
    };
  } catch {
    return { value: null, source: file, readable: false };
  }
}

function out(obj) {
  process.stdout.write(typeof obj === 'string' ? obj + '\n' : JSON.stringify(obj) + '\n');
}
// Exit codes: 2 = usage/unknown flag (A7 contract), 3 = gate op, 4 = uncaught error.
const EXIT_UNCAUGHT = 4;
function die(msg, code = 2) {
  process.stderr.write(`masterplan: ${msg}\n`);
  process.exit(code);
}
function need(flags, key) {
  if (flags[key] === undefined) die(`missing required --${key}`);
  return flags[key];
}

// Guard D owner identity, resolved once for every verb that touches the sentinel
// (acquire/heartbeat/release-owner + record-result). Identity is the LLM SESSION
// (CLAUDE_CODE_SESSION_ID or PI_SESSION_ID), not the ephemeral mp process; slug is best-effort lock metadata.
function resolveOwnerSelf(flags, statePath) {
  const bundleDir = path.dirname(statePath);
  const host =
    typeof flags.host === 'string' && flags.host.trim() ? flags.host.trim() : os.hostname();
  const session = resolveSessionId(flags);
  if (!session) {
    die('owner: no session id — pass --session or set CLAUDE_CODE_SESSION_ID or PI_SESSION_ID', 1);
  }
  let slug = typeof flags.slug === 'string' ? flags.slug : undefined;
  if (slug == null) {
    try {
      slug = readState(statePath).slug;
    } catch {
      /* bundle not yet readable — leave slug undefined */
    }
  }
  const now = Number.isFinite(Number(flags.now)) ? Number(flags.now) : Date.now();
  const ttlMs = Number.isFinite(Number(flags['ttl-ms'])) ? Number(flags['ttl-ms']) : undefined;
  let self;
  try {
    self = buildOwnerIdentity({ host, session, slug, now });
  } catch (e) {
    die(`owner: ${e.message}`, 1);
  }
  return { bundleDir, self, now, ttlMs };
}

// ---- F1 cross-bundle refs helpers (used by `refs add|remove` and `seed --predecessor`) ----
// Acquire Guard-D owner locks on a SET of bundles in deterministic (canonical-repo, then slug) order so
// two concurrent `refs` invocations on the same pair can never AB/BA-deadlock. A LIVE foreign owner on
// ANY bundle -> die non-zero (naming the owner) after releasing whatever we already hold; nothing is
// written. Returns a release() the caller MUST invoke on every exit path (success, throw, or die).
function acquireRefsLocks(bundles, flags, subLabel) {
  const ordered = [...bundles].sort((a, b) =>
    a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const held = [];
  const release = () => {
    while (held.length) {
      const h = held.pop();
      try { releaseOwner(h.bundleDir, h.self, { now: h.now, ttlMs: h.ttlMs }); } catch { /* best-effort */ }
    }
  };
  for (const b of ordered) {
    const { bundleDir, self, now, ttlMs } = resolveOwnerSelf(flags, b.statePath);
    try { fs.mkdirSync(bundleDir, { recursive: true }); } catch { /* exists/unwritable — acquire surfaces it */ }
    const res = acquireOwner(bundleDir, self, { now, force: !!flags.force, ttlMs });
    if (res.outcome === 'blocked') {
      release();
      const inc = res.incumbent || {};
      die(`refs ${subLabel}: ${b.role} bundle ${b.statePath} is owned by ${inc.host ?? '?'}/${inc.session ?? '?'} — nothing written`, 1);
    }
    held.push({ bundleDir, self, now, ttlMs });
  }
  return release;
}

// Re-render a bundle's EXISTING plan.html inline after a refs mutation (F1 render-freshness). No-op when
// plan.html is absent (nothing to refresh). NEVER throws: on failure it WARNs (naming the stale bundle)
// and returns false so the caller can exit non-zero while the mutation stands durable.
function rerenderRefsHtml(statePath, subLabel) {
  const dir = path.dirname(statePath);
  const planHtmlPath = path.join(dir, 'plan.html');
  if (!fs.existsSync(planHtmlPath)) return true;
  try {
    const index = JSON.parse(fs.readFileSync(path.join(dir, 'plan.index.json'), 'utf8'));
    const st = readState(statePath);
    const taskStatus = {};
    const taskReason = {};
    for (const t of st.tasks ?? []) {
      taskStatus[Number(t.id)] = t.status;
      const reason = t.block_reason ?? t.waive_reason; // D7: badge tooltip for blocked/waived
      if (typeof reason === 'string' && reason.trim()) taskReason[Number(t.id)] = reason;
    }
    // refs threaded for forward-compat with the render subsystem's header (unknown opts ignored today).
    fs.writeFileSync(planHtmlPath, renderPlanHtml(index, { title: st.slug ?? 'Plan', taskStatus, taskReason, refs: ensureRefs(st) }));
    return true;
  } catch (e) {
    process.stderr.write(`refs ${subLabel}: plan.html is now STALE for ${dir} — re-render failed (${e.message})\n`);
    return false;
  }
}

// The full `refs add` transaction — shared by the `refs add` subcommand and `seed --predecessor`.
// Resolves the (repo,slug) target, requires the target bundle to exist (add is strict), holds Guard-D
// locks on BOTH bundles across the write, writes reciprocal target-then-source (atomic per file),
// appends refs_added to both events.jsonl (skipping a side that didn't change), then re-renders both
// existing plan.html. dies non-zero on any pre-write failure; on success prints one JSON line and, if a
// post-commit render failed, exits non-zero (the mutation still stands).
function performRefsAdd(flags, { sourcePath, direction, targetSlug, subLabel }) {
  let dir, tslug;
  try {
    dir = assertDirection(direction);
    tslug = validateTargetSlug(targetSlug);
  } catch (e) {
    die(`refs ${subLabel}: ${e.message}`, 1);
  }
  let sourceRepoRoot;
  try {
    sourceRepoRoot = deriveDefaultTargetRepo(sourcePath);
  } catch (e) {
    die(`refs ${subLabel}: ${e.message}`, 1);
  }
  let sourceState;
  try {
    sourceState = readState(sourcePath);
  } catch {
    die(`refs ${subLabel}: cannot read source bundle ${sourcePath}`, 1);
  }
  const sourceSlug = sourceState.slug;
  const sourceTopic = sourceState.topic ?? null;
  // Target repo root: STRICT canonicalization when --repo is supplied (realpath + must be a repo root),
  // else default to the SOURCE bundle's own repo root — NEVER the session MAIN.
  let targetRepoRoot;
  if (flags.repo !== undefined) {
    try {
      targetRepoRoot = canonicalizeRepoRoot(String(flags.repo));
    } catch (e) {
      die(`refs ${subLabel}: ${e.message}`, 1);
    }
  } else {
    targetRepoRoot = sourceRepoRoot;
  }
  const targetBundlePath = resolveTargetBundlePath(targetRepoRoot, tslug);
  if (!fs.existsSync(targetBundlePath)) {
    die(`refs ${subLabel}: target bundle ${targetBundlePath} does not exist — nothing written`, 1);
  }
  const selfRef = (targetRepoRoot === sourceRepoRoot && tslug === sourceSlug);
  const bundles = [{ statePath: sourcePath, repo: sourceRepoRoot, slug: sourceSlug, role: 'source' }];
  if (!selfRef) bundles.push({ statePath: targetBundlePath, repo: targetRepoRoot, slug: tslug, role: 'target' });
  const release = acquireRefsLocks(bundles, flags, subLabel);
  let renderOk = true;
  let applied;
  let refsEventSkipped = null;
  try {
    const plan = planRefsAdd({
      direction: dir, sourceRepoRoot, sourceSlug, sourceTopic,
      targetRepoRoot, targetSlug: tslug, label: flags.label ?? null,
    });
    const targetState = readState(targetBundlePath);
    applied = applyRefsAdd(sourceState, targetState, plan);
    // Reciprocal write, target-then-source; each writeState is atomic (tmp+rename). Skip the event on
    // an idempotent no-op (a side that didn't change).
    if (applied.targetChanged) writeState(targetBundlePath, applied.targetState);
    if (applied.sourceChanged) writeState(sourcePath, applied.sourceState);
    const ts = new Date().toISOString();
    // An ARCHIVED target accepts no further events (only archive_pushed). That is the normal
    // shape for `seed --predecessor`: the predecessor archived, and the successor exists to
    // discharge its obligation. The target's state.refs is still updated — the link is real —
    // but its ledger stays closed, and the skip is reported rather than passed off as written.
    let targetEventSkipped = null;
    if (applied.targetChanged) {
      if (applied.targetState?.status === 'archived') {
        targetEventSkipped = 'archived';
      } else {
        appendEvent(targetBundlePath, { type: 'refs_added', ts, direction: plan.target.direction, slug: sourceSlug });
      }
    }
    if (applied.sourceChanged) appendEvent(sourcePath, { type: 'refs_added', ts, direction: dir, target: tslug });
    refsEventSkipped = targetEventSkipped;
    // Inline render-freshness AFTER the state/event commit — only the sides that changed.
    if (applied.sourceChanged && !rerenderRefsHtml(sourcePath, subLabel)) renderOk = false;
    if (applied.targetChanged && !rerenderRefsHtml(targetBundlePath, subLabel)) renderOk = false;
  } finally {
    release();
  }
  out({ refs: 'add', direction: dir, target: tslug, source_changed: applied.sourceChanged, target_changed: applied.targetChanged, ...(refsEventSkipped ? { target_event_skipped: refsEventSkipped } : {}) });
  if (!renderOk) process.exit(1);
}

// Valid task statuses the v8 shell may WRITE via mark-task. Minimal + decide-consistent:
// decideNextAction treats anything !== 'done' as "still needs work", so pending/in_progress map
// correctly and a typo ('doen', 'complete') is rejected rather than silently mis-recorded. (Legacy
// v7 statuses like 'skipped'/'in-progress' live only in pre-migration bundles — migrate's concern.)
const VALID_TASK_STATUS = ['pending', 'in_progress', 'done', 'blocked', 'waived'];

// Valid bundle phases (the brainstorm→plan→execute lifecycle) and run statuses the shell may WRITE
// via set-phase/set-status. Enum-validated at the bin boundary (mirror of VALID_TASK_STATUS):
// validateCoreState only PRESENCE-checks phase/status, so a typo'd 'archive'/'plann' would pass the
// schema yet break the §2 discover filter (keys on status==='archived') or the resume.mjs pre-execute
// guard (keys on phase ∈ {brainstorm,plan}). Reject at the source. Value-enum only — NO transition
// ordering (recovery/restart legitimately moves phase backward; a re-opened run goes archived→in-progress).
const VALID_PHASE = ['brainstorm', 'plan', 'execute'];
const VALID_STATUS = ['in-progress', 'archived'];
const VALID_PLANNING_MODE = ['serial', 'parallel', 'auto'];

// Worktree dispositions the shell may WRITE via set-worktree-disposition come from
// lib/worktree.mjs VALID_DISPOSITIONS (imported above as VALID_WORKTREE_DISPOSITION —
// single source; a premature retirement is reverted via the SAME verb, no CD-7 hand-edit).

// Valid codex routing values the shell may WRITE via set-codex-config. The codex routing annotation is
// informational-only in v8 (no Codex implementer; see docs/conventions/plan-annotations.md). 'off'
// disengages it, 'auto'/'on' keep it engaged. Writes the NESTED state.codex.routing (the shape the
// dispatch path reads) — NOT the flat codex_routing key the old fix text named. Value-enum only — no
// transition ordering (a bundle may re-engage codex later).
const VALID_CODEX_ROUTING = ['auto', 'on', 'off'];

// The four resolved choices the §2 finish-flow's durable `branch_finish` gate offers (merge to base /
// push+PR / keep as-is / discard). finish-status maps each to its worktree disposition via
// lib/finish.mjs dispositionForChoice, so the shell reads the value data-driven from the emitted
// `dispositions` map rather than hardcoding the {removed_after_merge|kept_by_user} enum in prose.
const BRANCH_CHOICES = ['merge', 'pr', 'keep', 'discard'];

// ---- read helpers: decide migrates in-memory; write ops require an already-v8 bundle ----
function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    die(`cannot read state file: ${p}`);
  }
}
// Writes must never silently overwrite an un-migrated legacy bundle (that would lose the original
// before it was backed up). Refuse and point at migrate-bundle, which backs up first.
// Scope writers follow amend-plan's acquire/hold/release convention. Validation
// is read-only and precedes acquisition; explicit owner_lock=off stays supported.
function withScopeOwner(p, state, flags, mutate) {
  if (state.concurrency?.owner_lock === 'off') return mutate(state);
  const { bundleDir, self, now, ttlMs } = resolveOwnerSelf(flags, p);
  const acq = acquireOwner(bundleDir, self, { now, force: !!flags.force, ttlMs });
  if (acq.outcome === 'blocked') {
    const inc = acq.incumbent || {};
    throw new Error(`scope amendment: bundle is owned by ${inc.host ?? '?'}/${inc.session ?? '?'} — nothing written`);
  }
  // Release only a lock this call took. held-by-self belongs to the live session and
  // must not be dropped mid-wave. force is a one-shot takeover, released like acquire/steal.
  // owner-fs spells these 'acquire' and 'steal', not 'acquired'/'stolen'.
  const tookLock = acq.outcome === 'acquire' || acq.outcome === 'steal' || acq.outcome === 'force';
  try {
    const hb = heartbeatOwner(bundleDir, self, { now });
    if (hb.outcome !== 'held-by-self') {
      throw new Error(`scope amendment: owner lock not confirmed (${hb.outcome}${hb.reason ? `: ${hb.reason}` : ''}) — nothing written`);
    }
    return mutate(readState(p));
  } finally {
    if (tookLock) {
      try {
        const rel = releaseOwner(bundleDir, self, { now, ttlMs });
        if (rel?.outcome && rel.outcome !== 'released') {
          process.stderr.write(`scope amendment: owner lock release returned ${rel.outcome}${rel.reason ? ` (${rel.reason})` : ''}\n`);
        }
      } catch (e) {
        process.stderr.write(`scope amendment: owner lock release failed: ${e?.message ?? e}\n`);
      }
    }
  }
}

function loadForWrite(p) {
  const text = readText(p);
  const v = detectSchemaVersion(text);
  const major = v ? Number(v.split('.')[0]) : 0;
  if (major < 6) {
    die(`bundle ${p} is schema ${v ?? 'pre-5.0/unknown'}, not v8 — run \`masterplan migrate-bundle --state=${p}\` first (it backs up the original).`);
  }
  return readState(p);
}

// ---- the CC-2 version banner. plugin.json candidate paths (Read-tool order from v7). ----
export function readPluginVersion(cwd, env) {
  const cfg = resolveConfigDir(env, os.homedir());
  const candidates = [
    // candidate #0: the actually-loaded plugin root (Claude Code sets CLAUDE_PLUGIN_ROOT when the
    // shell runs `mp`). Authoritative + marketplace-name-agnostic, so a registry swap under a
    // non-canonical marketplace name (e.g. the masterplan-v8 scoped deploy) still reports the
    // running version instead of falling back to a stale same-named clone.
    env.CLAUDE_PLUGIN_ROOT && path.join(env.CLAUDE_PLUGIN_ROOT, '.claude-plugin/plugin.json'),
    path.join(cfg, 'plugins/marketplaces/rasatpetabit-masterplan/.claude-plugin/plugin.json'),
    path.join(cwd, '.claude-plugin/plugin.json'),
  ].filter(Boolean);
  // Best-effort cache path: …/cache/rasatpetabit-masterplan/masterplan/<latest-semver>/.claude-plugin/plugin.json
  const cacheRoot = path.join(cfg, 'plugins/cache/rasatpetabit-masterplan/masterplan');
  try {
    const vers = fs.readdirSync(cacheRoot).filter((d) => /^\d+\.\d+\.\d+/.test(d)).sort(cmpSemver);
    if (vers.length) candidates.push(path.join(cacheRoot, vers[vers.length - 1], '.claude-plugin/plugin.json'));
  } catch { /* no cache dir — fine */ }
  for (const c of candidates) {
    try {
      const v = JSON.parse(fs.readFileSync(c, 'utf8'))?.version;
      if (v) return String(v);
    } catch { /* try next */ }
  }
  return null;
}
function cmpSemver(a, b) {
  const pa = a.split(/[.-]/).map((n) => (/^\d+$/.test(n) ? Number(n) : n));
  const pb = b.split(/[.-]/).map((n) => (/^\d+$/.test(n) ? Number(n) : n));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === pb[i]) continue;
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}
export function formatBanner(version, args, cwd) {
  const v = version ? `v${version}` : 'vUNKNOWN';
  const a = args && args.length ? args : '(empty)';
  return `→ /masterplan ${v} args: '${a}' cwd: ${cwd}`;
}

export function shouldSuppressWorkflow(flags = {}, env = process.env) {
  // `codexSuppressed` is the historical internal name for the no-Workflow path:
  // the host runs wave tasks foreground-sequential and records the standard result.
  // Pi exposes subagents and tools, but not Claude Code's Workflow handle,
  // so a dispatch_fabric launch there strands a phase-1 wave marker
  // (phase 'launching') at the /masterplan next boundary. Treat Pi as no-Workflow by
  // default; callers can still pass the explicit flag on any host.
  return !!flags['codex-suppressed'] || !!flags['no-workflow'] || env.PI_CODING_AGENT === 'true';
}

// Guard D session identity. Flag, then Claude Code, then Pi. context-status does
// not use this: it only reads Claude Code transcripts.
export function resolveSessionId(flags = {}) {
  const flagged = typeof flags.session === 'string' ? flags.session.trim() : '';
  if (flagged) return flagged;
  const claude = String(readEnv('CLAUDE_CODE_SESSION_ID') ?? '').trim();
  if (claude) return claude;
  return String(readEnv('PI_SESSION_ID') ?? '').trim();
}

// Same subject spelling as episodeSubject: realpath of the repo that owns the
// bundle, then the bundle path inside it. Unit fixtures that are not a git
// repo keep a stable path-derived subject instead of throwing.
function gateReviewSubject(statePath, gate) {
  const bundleDir = path.resolve(path.dirname(statePath));
  let main = bundleDir;
  let rel = path.basename(bundleDir);
  try {
    const identity = canonicalRepoIdentity(bundleDir);
    main = fs.realpathSync(path.dirname(identity.commonDir));
    const realBundle = fs.realpathSync(bundleDir);
    const relative = path.relative(main, realBundle);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) rel = relative;
  } catch {
    // non-repo fixture
  }
  return `${main}::${rel}/gate-${gate}`;
}

function priorGateReviewReason(eventsText, gate, currentHash, staleReason) {
  let prior = null;
  const type = `${gate}_adversary_review`;
  for (const raw of String(eventsText ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.type === type) prior = rec;
  }
  if (!prior) return null;
  const hash = typeof prior.data?.hash === 'string' ? prior.data.hash : 'unknown';
  const why = staleReason
    || (hash !== currentHash ? `prior hash does not cover the current ${gate} artifacts` : 'prior review no longer satisfies the gate');
  return `Re-review ${gate} gate: prior ${type} at ${hash} (${why})`;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function lastServedResponse(provenance) {
  const responses = provenance && typeof provenance === 'object' && !Array.isArray(provenance)
    ? provenance.responses : null;
  if (!Array.isArray(responses)) return null;
  for (let i = responses.length - 1; i >= 0; i--) {
    const resp = responses[i];
    if (!resp || typeof resp !== 'object' || Array.isArray(resp)) continue;
    const filled = ['model', 'source', 'provider', 'deploymentMap'].some((key) => {
      const value = resp[key];
      return typeof value === 'string' ? value.trim() !== '' : value != null;
    });
    if (filled) return resp;
  }
  return null;
}

// Observed serving identity only. Requested agent.model and decision.resolved.selected_head
// are never a fallback. source 'unknown' is unattributed and fails closed.
function observedServingIdentity(provenance) {
  const resp = lastServedResponse(provenance);
  if (!resp || typeof resp.model !== 'string' || !resp.model.trim() || resp.source === 'unknown') return null;
  const model = resp.model.trim();
  if (typeof resp.provider === 'string' && resp.provider.trim()) return { provider: resp.provider.trim(), model };
  if (typeof resp.deploymentMap === 'string' && resp.deploymentMap.trim()) {
    try {
      const parsed = JSON.parse(resp.deploymentMap);
      const provider = Array.isArray(parsed) && Array.isArray(parsed[0]) ? parsed[0][1] : null;
      if (typeof provider === 'string' && provider.trim()) return { provider: provider.trim(), model };
    } catch { /* not a deployment map */ }
  }
  if (resp.source === 'litellm' || (typeof resp.source === 'string' && resp.source.startsWith('x-litellm-'))) {
    return { provider: 'litellm', model };
  }
  return null;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function coverageProblem(payload, { requireDone = false } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'missing structured review payload';
  const disposition = hasOwn(payload, 'disposition');
  const verdict = hasOwn(payload, 'final_verdict');
  if (disposition && verdict) return 'mixed disposition and final_verdict fields';
  if (disposition) {
    if (payload.disposition === 'inconclusive') return 'disposition inconclusive';
    if (!['accept', 'revise', 'reject'].includes(payload.disposition)) {
      return `invalid disposition ${JSON.stringify(payload.disposition)}`;
    }
    if (payload.disposition === 'accept' && Array.isArray(payload.blockers) && payload.blockers.length > 0) {
      return 'disposition accept with blockers';
    }
    if (payload.disposition === 'revise' && (!Array.isArray(payload.blockers) || payload.blockers.length === 0)) {
      return 'disposition revise without blockers';
    }
  } else if (verdict) {
    if (payload.final_verdict === 'inconclusive') return 'final_verdict inconclusive';
    if (!['approve', 'rework', 'reject'].includes(payload.final_verdict)) {
      return `invalid final_verdict ${JSON.stringify(payload.final_verdict)}`;
    }
    if (payload.final_verdict === 'approve' && Array.isArray(payload.blocking_findings) && payload.blocking_findings.length > 0) {
      return 'final_verdict approve with blocking_findings';
    }
    if (payload.final_verdict === 'rework' && (!Array.isArray(payload.blocking_findings) || payload.blocking_findings.length === 0)) {
      return 'final_verdict rework without blocking_findings';
    }
  } else {
    return 'missing review disposition';
  }
  if (hasOwn(payload, 'harness') && (!payload.harness || typeof payload.harness !== 'object' || Array.isArray(payload.harness))) {
    return 'harness must be an object';
  }
  const hasHarness = hasOwn(payload, 'harness');
  const hasTopRegions = hasOwn(payload, 'regions_unreviewed');
  const hasHarnessRegions = hasHarness && hasOwn(payload.harness, 'regions_unreviewed');
  if (hasTopRegions && hasHarnessRegions && payload.regions_unreviewed !== payload.harness.regions_unreviewed) {
    return 'conflicting regions_unreviewed between top-level and harness';
  }
  const hasGaps = disposition && hasOwn(payload, 'gaps');
  if (hasGaps && (!Array.isArray(payload.gaps) || Array.from(payload.gaps).some((g) => typeof g !== 'string' || g.trim().length === 0))) {
    return 'gaps must be an array of non-empty strings';
  }
  let regions = hasTopRegions ? payload.regions_unreviewed : (hasHarnessRegions ? payload.harness.regions_unreviewed : undefined);
  if (regions === undefined && hasGaps) {
    regions = payload.gaps.length;
  } else if (hasGaps && typeof regions === 'number' && Number.isInteger(regions) && payload.gaps.length > regions) {
    return 'gaps array is longer than regions_unreviewed';
  }
  if (!(typeof regions === 'number' && Number.isInteger(regions) && regions >= 0)) {
    return 'regions_unreviewed must be a finite non-negative integer';
  }
  if (regions > 0) return 'regions_unreviewed > 0';
  if (requireDone) {
    const status = hasOwn(payload, 'status') ? payload.status : undefined;
    if (status !== undefined && status !== 'done') return 'status is not done';
  }
  return null;
}

function legacyReviewer(review) {
  const reviewers = Array.isArray(review?.reviewers) ? review.reviewers : [];
  const found = reviewers.find((x) => x && x.dispatch_id && x.provider && x.model);
  return found ? { reviewer: found, reviewers: reviewers.length } : null;
}

function workflowReviewer(review) {
  if (!Array.isArray(review?.agents)) return null;
  const agents = review.agents.filter((agent) => agent && typeof agent === 'object' && !Array.isArray(agent));
  if (agents.length === 0) return { error: 'pi workflow review has no completed agent' };
  const verifiers = agents.filter((agent) => agent.verifier_evidence || agent.structuredOutput
    || /breaker|judge|adversar|verif/.test(String(agent.agentType ?? agent.role ?? '')));
  const pool = verifiers.length ? verifiers : agents;
  const agent = [...pool].reverse().find((item) => item.servedModelProvenance) ?? null;
  if (!agent) {
    return { error: 'pi workflow review has no servedModelProvenance (a requested model is not observed serving identity)' };
  }
  if (agent.status != null && agent.status !== 'done') return { error: 'pi workflow reviewer status is not done' };
  const payload = agent.verifier_evidence?.payload ?? agent.structuredOutput;
  const identity = observedServingIdentity(agent.servedModelProvenance);
  if (!identity) return { error: 'pi workflow review serving identity is unattributed or source unknown' };
  const problem = coverageProblem(payload, { requireDone: true });
  if (problem) return { error: `pi workflow review refused: ${problem}` };
  if (payload && typeof payload === 'object' && !Array.isArray(payload)
    && !hasOwn(payload, 'status') && agent.status !== 'done') {
    return { error: 'pi workflow review refused: status is not done' };
  }
  const tokens = agent.tokenUsage?.output ?? review.tokenUsage?.output;
  if (!finitePositive(tokens)) return { error: 'pi workflow review output_tokens must be a finite number > 0' };
  const dispatchId = nonEmptyString(agent.callId)
    || nonEmptyString(agent.decision?.decision_id)
    || nonEmptyString(agent.runId)
    || nonEmptyString(review.runId);
  if (!dispatchId) return { error: 'pi workflow review has no dispatch id' };
  return {
    reviewer: {
      dispatch_id: dispatchId,
      provider: identity.provider,
      model: identity.model,
      output_tokens: tokens,
      ts: agent.endedAt ?? review.completedAt,
    },
  };
}

function subagentReviewer(review) {
  const execution = review?.execution;
  const executionId = execution && typeof execution === 'object' && !Array.isArray(execution)
    ? nonEmptyString(execution.executionId) : '';
  const provenance = review?.servedModelProvenance;
  const hasProvenance = provenance && typeof provenance === 'object' && !Array.isArray(provenance);
  if (!executionId && !hasProvenance) return null;
  if (!executionId) return { error: 'pi subagent review has no execution.executionId' };
  if (!hasProvenance) return { error: 'pi subagent review has no servedModelProvenance (a requested model is not observed serving identity)' };
  const payload = review.verifier_evidence?.payload ?? review.structuredOutput;
  const identity = observedServingIdentity(provenance);
  if (!identity) return { error: 'pi subagent review serving identity is unattributed or source unknown' };
  const problem = coverageProblem(payload);
  if (problem) return { error: `pi subagent review refused: ${problem}` };
  const tokens = review.tokenUsage?.output ?? review.usage?.output ?? review.usage?.completion_tokens ?? review.output_tokens;
  if (!finitePositive(tokens)) return { error: 'pi subagent review output_tokens must be a finite number > 0' };
  return {
    reviewer: {
      dispatch_id: executionId,
      provider: identity.provider,
      model: identity.model,
      output_tokens: tokens,
      ts: review.endedAt ?? review.ts,
    },
  };
}

// Legacy reviewers[] first. Otherwise a Pi workflow run or a Pi subagent result.
// A Pi shape that is present but unattributed fails closed; it does not fall
// through to a requested model.
function extractReviewJsonProvenance(review) {
  const legacy = legacyReviewer(review);
  if (legacy) return legacy;
  const workflow = workflowReviewer(review);
  if (workflow) return workflow;
  const subagent = subagentReviewer(review);
  if (subagent) return subagent;
  const reviewers = Array.isArray(review?.reviewers) ? review.reviewers.length : 0;
  return {
    error:
      'record-gate-review: --review-json carries no reviewer with dispatch_id + provider + model. ' +
      `Looked in reviewers[] (${reviewers} element(s)). A degraded or errored review has no ` +
      'provenance to bind — record --status=skipped with a --reason and --digest-file instead.',
  };
}

// applyPlanIndex (backfill-waves) moved to lib/bundle.mjs for T2.3 so lib/continue.mjs can
// backfill without importing the CLI; re-exported here to keep bin's public import surface.
export { applyPlanIndex };

// Host identity and workflow suppression are independent facts: a Pi run can
// suppress Workflow yet still require its configured C1 map.
function cliDispatchHost(flags) {
  return detectHost({
    agentIsPi: !!flags['agent-is-pi'] || readEnv('PI_CODING_AGENT') === 'true',
    agentIsCodex: !!flags['agent-is-codex'],
    codexNativeTools: !!flags['native-tools'],
    agentsMdPresent: !!flags['agents-md'],
  }).kind;
}

// ---- subcommand dispatch ----
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  // R9-47: every VALUE_FLAGS name needs a non-empty string. A bare flag, one followed by
  // another option, or `--k=` used to stay boolean true (or "") and fail later — a type
  // error in resume-brief, a quiet "unsupported" exit 0 in context-status.
  for (const name of VALUE_FLAGS) {
    if (!Object.prototype.hasOwnProperty.call(flags, name)) continue;
    const value = flags[name];
    if (typeof value !== 'string' || value.length === 0) {
      die(`--${name} needs a value: --${name} <dir> or --${name}=<dir>`, 2);
    }
  }
  // A7 (2026-08-30): fail closed on unknown flags before dispatch — a typo'd/misspelled
  // flag is a hard exit 2, never a silent drop.
  rejectUnknownFlags(flags);
  // A bootstrap verb is refused by NAME, with the reason: the irreversible stage is driven by
  // scripts/bootstrap-v10.mjs, and accepting the verb here would imply otherwise.
  if (REFUSED_VERBS.has(String(cmd))) {
    die(`'${cmd}' is not an mp verb — the bootstrap stage is driven by scripts/bootstrap-v10.mjs (arm/record), never by mp`, 2);
  }

  await preloadCommand(cmd);

  switch (cmd) {
    case 'version': {
      const cwd = flags.cwd || process.cwd();
      out(formatBanner(readPluginVersion(cwd, readEnvAll()), flags.args || '', cwd));
      break;
    }
    case 'detect-host': {
      const host = detectHost({
        agentIsPi: !!flags['agent-is-pi'] || readEnv('PI_CODING_AGENT') === 'true',
        agentIsCodex: !!flags['agent-is-codex'],
        codexNativeTools: !!flags['native-tools'],
        agentsMdPresent: !!flags['agents-md'],
      });
      out(host);
      break;
    }
    case 'decide': {
      const text = readText(need(flags, 'state'));
      let state;
      try {
        state = migrate(text); // passthrough for v8, transform for legacy
      } catch (e) {
        if (e instanceof MigrationError) die(e.message);
        throw e;
      }
      try {
        out(decideNextAction(state, { alive: !!flags.alive }));
      } catch (e) {
        die(e.message); // e.g. the non-integer-wave guard: shell must backfill-waves first
      }
      break;
    }
    case 'seed': {
      // Create a fresh v8 brainstorm bundle. The shell's "seed the bundle" step (§3) routes HERE
      // instead of raw-Writing state.yml — keeps bin the sole writer (CD-7) and emits no screen-
      // flooding diff (anti-flood). Refuse an existing bundle unless --force (seed is for NEW runs;
      // the resume controller only calls it when no active bundle was found).
      const p = need(flags, 'state');
      if (fs.existsSync(p) && !flags.force) {
        die(`seed: ${p} already exists — pass --force to overwrite (this replaces the bundle's core state).`, 1);
      }
      if (flags['planning-mode'] !== undefined && !VALID_PLANNING_MODE.includes(flags['planning-mode'])) {
        die(`invalid --planning-mode '${flags['planning-mode']}' — expected one of: ${VALID_PLANNING_MODE.join(', ')}`);
      }
      // The configuration hierarchy is resolved before the state is built, so repository and
      // user defaults reach the seeded run; its warnings are persisted after the review. A
      // resolver failure is fatal — a silently unconfigured seed is worse than a refused one.
      // It runs AFTER the bin-level enum checks so a bad CLI flag keeps the CLI's own message.
      let seedConfig = null;
      {
        const cliLayer = {};
        for (const [flag, key] of [['complexity', 'complexity'], ['autonomy', 'autonomy'], ['planning-mode', 'planning_mode']]) {
          if (flags[flag] !== undefined) cliLayer[key] = flags[flag];
        }
        const root = flags['repo-root'] ?? (() => {
          try { return deriveDefaultTargetRepo(p); } catch { return null; }
        })();
        if (root) {
          try {
            seedConfig = resolveRunConfig({ cli: cliLayer, repoRoot: root, env: readEnvAll() });
          } catch (e) {
            die(`seed: cannot resolve the run configuration: ${e.message}`, 1);
          }
        }
      }
      if (flags['owner-lock'] !== undefined && !['on', 'off'].includes(flags['owner-lock'])) {
        die(`invalid --owner-lock '${flags['owner-lock']}' — expected on or off`);
      }
      // --render-images=on|off seeds state.render.images (buildSeedState defaults 'off'). Enum-validated
      // here at the bin boundary; undefined leaves buildSeedState's default in force.
      if (flags['render-images'] !== undefined && !['on', 'off'].includes(flags['render-images'])) {
        die(`invalid --render-images '${flags['render-images']}' — expected on or off`);
      }
      // --adversary-review: opt-out for the default-on finish-time review (--codex-review is a hidden
      // back-compat alias). Accepts on|off (the set-review-config subcommand accepts the same
      // vocabulary). Undefined → buildSeedState's default-true applies (spec §4.1).
      const reviewFlag = flags['adversary-review'] ?? flags['codex-review'];
      if (reviewFlag !== undefined && !['on', 'off'].includes(reviewFlag)) {
        die(`invalid --adversary-review '${reviewFlag}' — expected on or off`);
      }
      // --fabric=on|off: default-on strangler for the dispatch_fabric wave path. Undefined →
      // buildSeedState fabricDispatch true. off omits state.dispatch (legacy dispatch_fabric path).
      if (flags.fabric !== undefined && !['on', 'off'].includes(flags.fabric)) {
        die(`invalid --fabric '${flags.fabric}' — expected on or off`);
      }
      const dir = path.dirname(p);
      let state;
      try {
        state = buildSeedState({
          slug: need(flags, 'slug'),
          topic: need(flags, 'topic'),
          // The resolved hierarchy (CLI > repo > user > default) and where each value came
          // from — resolved BEFORE the state is built, so repository and user defaults
          // actually reach the seeded run instead of being computed and discarded.
          ...(seedConfig ? {
            complexity: seedConfig.values.complexity,
            complexitySource: flags['complexity-source'] ?? seedConfig.sources.complexity,
            autonomy: seedConfig.values.autonomy,
            planningMode: seedConfig.values.planning_mode,
          } : {}),
          createdAt: flags['created-at'] ?? new Date().toISOString(),
          phase: flags.phase ?? 'brainstorm',
          status: flags.status ?? 'in-progress',
          // Must track CURRENT_SCHEMA_VERSION, not a literal. A hardcoded 8 here
          // silently overrode buildSeedState's CURRENT_SCHEMA_VERSION default, so
          // every freshly-seeded bundle stamped a version BELOW the floor that
          // version-scoped doctor checks gate on — `spec-assumptions` skipped 100%
          // of bundles, degrading to SKIP rather than failing, which is why it went
          // unnoticed. Keep this symbolic so the constant stays single-source.
          schemaVersion: flags['schema-version'] !== undefined ? Number(flags['schema-version']) : CURRENT_SCHEMA_VERSION,
          ...(flags.complexity !== undefined ? { complexity: flags.complexity } : {}),
          ...(flags['complexity-source'] !== undefined ? { complexitySource: flags['complexity-source'] } : {}),
          ...(flags.autonomy !== undefined ? { autonomy: flags.autonomy } : {}),
          ...(flags['planning-mode'] !== undefined ? { planningMode: flags['planning-mode'] } : {}),
          predecessorTranscript: flags['predecessor-transcript'],
          // Path fields default to siblings of the BUNDLE DIR (its authoritative location), so a
          // non-canonical seed path stays self-consistent; explicit flags override. RELATIVE flags
          // are absolutized against cwd here: gate resolution joins spec_path against the bundle
          // dir, so a stored repo-relative value double-paths and dies unreadable at set-phase.
          specPath: path.resolve(flags['spec-path'] ?? path.join(dir, 'spec.md')),
          planPath: path.resolve(flags['plan-path'] ?? path.join(dir, 'plan.md')),
          planIndexPath: path.resolve(flags['plan-index-path'] ?? path.join(dir, 'plan.index.json')),
          ownerLock: flags['owner-lock'],
          codexReview: reviewFlag === undefined ? true : reviewFlag === 'on',
          renderImages: flags['render-images'],
          fabricDispatch: flags.fabric === undefined ? true : flags.fabric === 'on',
        });
      } catch (e) {
        die(e.message, 1);
      }
      // §8: the seed is a validate-then-create transaction under a repo-wide lock. The lock is
      // held across BOTH halves so two seeds can never pass the same inventory, and the bundle
      // directory is created last — a refused seed leaves nothing on disk.
      const seedRepoRoot = flags['repo-root'] ?? (() => {
        try { return deriveDefaultTargetRepo(p); } catch { return null; }
      })();
      if (!seedRepoRoot) die('seed: cannot derive the repository root (pass --repo-root)', 1);
      // A seed without a review is refused: otherwise the "first event is the review" property
      // holds vacuously, which is the same as not having the property at all.
      if (flags['overlap-review'] === undefined) {
        die('seed: --overlap-review=<json file> is required — record the overlap decision before creating a bundle (an empty inventory still yields a review with zero candidates)', 2);
      }
      const seedLock = acquireSeedLock(seedRepoRoot, {
        pid: process.pid,
        host: os.hostname(),
        session: resolveSessionId(flags) || 'cli',
      });
      if (!seedLock.ok) {
        die(`seed: another seed holds the repo seed lock (${seedLock.reason}) — serialize, or clear a dead lock with \`mp sweep --apply\``, 1);
      }
      let seedReview;
      try {
        // Validated BEFORE anything is created, and re-checked under the lock: existence read
        // outside it could have changed between the check and the create.
        if (fs.existsSync(p) && !flags.force) {
          throw new Error(`seed: ${p} already exists — pass --force to overwrite (this replaces the bundle's core state).`);
        }
        seedReview = loadOverlapReview(flags['overlap-review'], seedRepoRoot, 'seed');
        // --predecessor is validated BEFORE the bundle is created: a link that cannot be made
        // must not leave a fresh bundle behind, which is what "validate then create" means.
        if (flags.predecessor !== undefined) {
          const target = resolveTargetBundlePath(seedRepoRoot, validateTargetSlug(String(flags.predecessor)));
          if (!fs.existsSync(target)) {
            throw new Error(`seed: predecessor bundle ${target} does not exist — nothing was created`);
          }
        }
        writeState(p, state);
        // --force replaces the bundle, and that includes its LEDGER: appending to the old one
        // would leave overlap_review somewhere past second, breaking the property the review's
        // position is supposed to guarantee.
        fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
        const seedTs = flags.ts ?? new Date().toISOString();
        // The capability event first, the review second: a freshly seeded bundle's array begins
        // [capability, overlap_review].
        appendEvent(p, {
          type: 'bundle_created', ts: seedTs,
          data: { goals_enabled: state.goals_enabled === true, slug: state.slug },
          ...(flags.predecessor !== undefined ? { predecessor: String(flags.predecessor) } : {}),
        });
        appendEvent(p, {
          type: 'overlap_review', ts: seedTs,
          inventory_sha256: seedReview.digest,
          outcome: seedReview.action,
          candidates: seedReview.review.candidates,
        });
        // Resolution warnings are persisted AFTER the review, so the review keeps second place.
        if (seedConfig && Array.isArray(seedConfig.warnings) && seedConfig.warnings.length) {
          appendEvent(p, { type: 'config_warning', ts: seedTs, warnings: seedConfig.warnings });
        }
      } catch (e) {
        // Release BEFORE exiting: die() calls process.exit(), which never reaches `finally`.
        releaseSeedLock(seedRepoRoot, seedLock.owner ?? seedLock);
        die(e.message, 1);
      }
      releaseSeedLock(seedRepoRoot, seedLock.owner ?? seedLock);
      // --predecessor=<slug>: seed a back ref to the named prior run (+ its reciprocal forward ref in
      // that bundle) now that state.yml exists. Reuses the F1 add transaction (same-repo target derived
      // from THIS bundle's repo root); a missing predecessor fails loud (add is strict) after the seed
      // has already committed — the fresh bundle stands, the link did not.
      let projected = null;
      if (flags.predecessor !== undefined) {
        performRefsAdd(flags, { sourcePath: p, direction: 'back', targetSlug: String(flags.predecessor), subLabel: 'seed --predecessor' });
        // §7.5: a successor seeded from a run that was rejected on INTENT starts from that
        // rejection — its class and the operator's correction text are projected into this
        // bundle's seed record so the new interview opens holding what went wrong, rather than
        // asking the operator to remember it.
        projected = projectPredecessorRejection(p, String(flags.predecessor));
        if (projected) {
          appendEvent(p, { type: 'predecessor_rejection', ts: flags.ts ?? new Date().toISOString(), predecessor: String(flags.predecessor), ...projected });
        }
      }
      out({ seeded: state.slug, phase: state.phase, status: state.status, path: p, ...(projected ? { predecessor_rejection: projected } : {}) }); // terse: no full-state echo (anti-flood)
      break;
    }
    case 'seed-tasks': {
      // Populate state.tasks from plan.index.json — the fresh-plan path's missing CD-7 writer. After
      // the planner writes plan.index.json (§3), this loads those tasks into the bundle so the execute
      // loop has a wave/task list. Without it the shell had to hand-rewrite state.yml (CD-7 violation +
      // screen-flooding diff), and — worse — a `decide` at phase=execute over tasks:[] FINALIZES an
      // empty run (resume.mjs's zero-task diversion only covers brainstorm|plan). So §3 MUST run this
      // BEFORE `set-phase --phase=execute`. Refuse to clobber a non-empty task list unless --force
      // (mid-run safety, mirror of `seed`). Reuse backfill-waves' integer-wave stuck-guard so a
      // string/missing wave fails loud HERE, before writing, not on the next `decide`.
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      const existing = state.tasks ?? [];
      if (existing.length && !flags.force) {
        die(`seed-tasks: ${p} already has ${existing.length} task(s) — pass --force to replace them ` +
            `(discards their statuses). seed-tasks is the initial plan→state population, not a re-sync.`, 1);
      }
      let tasks;
      try {
        tasks = buildTasksFromPlanIndex(JSON.parse(readText(need(flags, 'plan-index'))));
      } catch (e) {
        die(e.message, 1);
      }
      const stuck = tasks.filter((task) => task.status !== 'done' && !Number.isInteger(task.wave));
      if (stuck.length) {
        die(`seed-tasks: ${stuck.length} task(s) have no integer wave (ids: ${stuck.map((t) => t.id).join(', ')}) ` +
            `— missing wave/parallel_group or a non-integer value (e.g. "2" instead of 2) in plan.index.json.`, 1);
      }
      writeState(p, { ...state, tasks });
      out({ seeded_tasks: tasks.length, waves: [...new Set(tasks.map((t) => t.wave))].sort((a, b) => a - b) }); // terse (anti-flood)
      break;
    }
    case 'event': {
      // Append one activity line to the bundle's events.jsonl. Sole writer of that file alongside
      // seed; the shell records lifecycle milestones HERE, never via raw Write/Edit (CD-7 + anti-flood).
      const p = need(flags, 'state');
      const record = { type: need(flags, 'type'), ts: flags.ts ?? new Date().toISOString() };
      // Reserved event types: `verify_passed` and `goal_check` carry machine-computed bindings
      // (git facts, diff hashes, the current Intent hash) that the generic writer cannot compute.
      // Their only producers are the finish machinery that validates those bindings against git
      // and the run's records — accepting a hand-built one here would let a fabricated event stand
      // in for the evidence it claims to be. Refused like an unknown flag (exit 2).
      if (record.type === 'verify_passed' || record.type === 'goal_check') {
        die(
          `event: type '${record.type}' is reserved — it is appended only by the masterplan finish machinery ` +
            `that computes and validates its bindings (branch facts, verify output, the current Intent ` +
            `hash), never by the generic event writer.`,
          2
        );
      }
      if (flags.phase !== undefined) record.phase = flags.phase;
      if (flags.note !== undefined) record.note = flags.note;
      // --note-file is the SHELL-SAFE transport for free-text the caller can't trust on a command line.
      // The §2c finish-gate's codex-review digest is review-derived text — a stray quote/backtick/$()/
      // newline interpolated into `mp event --note="<digest>"` would break the bash word (dropping the
      // event → re-introducing the P2) or inject. So the shell `Write`s the digest to a file (Write is
      // not shell-evaluated) and passes the PATH; bin reads the bytes verbatim into record.note. The
      // path itself is caller-controlled (safe). Mutually exclusive with --note.
      if (flags['note-file'] !== undefined) {
        if (flags.note !== undefined) die('event: --note and --note-file are mutually exclusive', 1);
        try {
          record.note = fs.readFileSync(String(flags['note-file']), 'utf8');
        } catch (e) {
          die(`event: --note-file unreadable: ${e.message}`, 1);
        }
      }
      // --summary is the SIGNAL channel (vs free-text --note): the session audit's _event_text scans
      // type/kind/event/message/detail/summary/notes/status — NOT note. So a milestone whose phrasing
      // a policy-watcher must COUNT (e.g. the §2c whole-branch "codex review" gate, which trips
      // codex_review_configured_but_zero_invocations when uncounted) puts that phrasing here.
      if (flags.summary !== undefined) record.summary = flags.summary;
      if (flags.data !== undefined) {
        try {
          record.data = JSON.parse(flags.data);
        } catch {
          die(`event: --data must be valid JSON (got ${JSON.stringify(flags.data)})`, 1);
        }
      }
      let eventsPath;
      try {
        eventsPath = appendEvent(p, record);
      } catch (e) {
        die(e.message, 1);
      }
      out({ event: record.type, ts: record.ts, path: eventsPath }); // terse confirmation
      break;
    }
    case 'record-intent-check': {
      // CD-7 write (events.jsonl): record the FINAL Intent assessment — the post-deploy
      // verdict on the run Intent (`goals.md`: topic anchor + ## Intent). Renamed from
      // `record-goal-check --final` when the enumerated goal blocks were removed; the
      // appended event keeps its historical wire name `goal_check` with `final: true`.
      // Final mode ONLY: the implementation-mode goal assessment is gone.
      //
      // Anti-fabrication: the branch facts (HEAD, base..HEAD diff hash, verify output hash)
      // are never accepted from the caller. They are read from the ledger's INDEPENDENTLY
      // RECORDED binding source — the latest `verify_passed` (appended by finish-step with
      // git facts computed from the worktree) or, on an in-flight legacy bundle, the latest
      // non-final `goal_check` — and the receipt must echo THOSE. The Intent hash is
      // recomputed from the bundle's goals.md under the durable format pin; the deploy tuple
      // comes from the recorder's own flags and the digest of the --digest-file evidence.
      // Provenance is EXACTLY ONE of assessor (dispatch_id/model/output_tokens) or
      // user-attested (attested_by:'user' + approval_receipt) — a manual receipt is
      // explicitly marked and can NEVER masquerade as assessor provenance (the validator
      // owns that split). Re-entry at the unchanged tuple is idempotent (skip, no
      // double-append); any Intent amendment moves the tuple and re-arms.
      const p = need(flags, 'state');
      const dir = path.dirname(p);
      const state = loadForWrite(p);
      // The run-Intent artifact from the bundle (same source the split-brain guard uses).
      const goalsMdPath = path.join(dir, 'goals.md');
      let goalsMd;
      try {
        goalsMd = fs.readFileSync(goalsMdPath, 'utf8');
      } catch (e) {
        die(`record-intent-check: goals.md (the run-Intent artifact) unreadable (${e.message}) — there is no Intent to assess`, 1);
      }
      // §6.1: goals.md hashes under the bundle's DURABLE format pin — a schema-backed
      // bundle's canonical goals_hash is the pinned one, and hashing unpinned here
      // would demand the assessor echo a hash no other checkpoint computes (the
      // finish identity, the task-review tuple, and the split-brain guard all hash
      // under the pin; the recorder is the same seam, not an exception).
      const gcPin = resolveFormatPin(p);
      if (!gcPin.pin) {
        die(`record-intent-check: ${gcPin.repairable ? 'the durable format pin is missing and could not be repaired from the capture history' : gcPin.error}`, 1);
      }
      if (gcPin.pin === 'schema_backed') {
        try {
          repairFormatPin(p); // idempotent §6.1 repair: a capture event with no recorded pin refuses to parse as legacy
        } catch (e) {
          die(`record-intent-check: the durable format pin could not be repaired from the capture history (${e.message})`, 1);
        }
      }
      const gcHash = goalsHash(goalsMd, { formatPin: gcPin.pin });
      // Read the event log (absent == none; a non-ENOENT read error fails loud, never masquerades as empty).
      const gcEventsPath = path.join(dir, 'events.jsonl');
      let gcEventsText = '';
      try {
        gcEventsText = fs.readFileSync(gcEventsPath, 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') die(`record-intent-check: events.jsonl unreadable: ${e.message}`, 1);
      }
      const gcEvents = gcEventsText
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      // The binding source: the independently recorded branch facts the receipt must echo,
      // selected FOR THE FINISH HEAD (resolveFinishHead: the retired branch_tip once a
      // branch_finish/branch_finish_intent record exists — which it always does by the time
      // the final assessment runs, the deploy stage following retirement — else the current
      // worktree/branch HEAD). Never "latest regardless of HEAD": a run that verified at A,
      // moved to B and returned to A retires at A, and its receipt must bind to A's event.
      // With neither a verify_passed nor a legacy implementation goal_check for that HEAD
      // there is nothing independent to bind against, and accepting caller-supplied facts in
      // their place would let the receipt validate its own branch bindings.
      const finishHead = resolveFinishHead(gcEvents, () => {
        try {
          const mainRoot = path.dirname(runGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
          const wtBranch = worktreeBranchFor(typeof state.slug === 'string' && state.slug ? state.slug : 'run');
          return runGit(mainRoot, ['rev-parse', '--verify', `refs/heads/${wtBranch}`]);
        } catch (e) {
          die(`record-intent-check: the finish HEAD could not be resolved (no branch_finish/branch_finish_intent record carries a branch_tip, and the bundle's worktree branch ref is unreadable: ${e.message})`, 1);
        }
      });
      if (!finishHead) {
        die('record-intent-check: the finish HEAD could not be resolved (no branch_finish/branch_finish_intent record carries a branch_tip, and no worktree HEAD was available)', 1);
      }
      const binding = branchBindingSource(gcEvents, finishHead);
      if (!binding) {
        die(
          `record-intent-check: refusing — the ledger has no verify_passed (or legacy implementation goal_check) bound to the finish head ${finishHead} (the retired branch_tip) to bind the final assessment against; run the finish verification first (\`mp finish-step --state=… --verify-passed --verify-output=<file>\`)`,
          1
        );
      }
      const gcHead = String(binding.data.head_sha);
      const gcBase = typeof binding.data.base === 'string' ? binding.data.base : null;
      // A binding source with no base (an undetectable base branch) carries no diff hash — the
      // receipt then owes only a non-empty string, never an echo of `null`.
      const gcDiffRaw = binding.data.base_diff_hash ?? binding.data.diff_hash;
      const gcDiffHash = typeof gcDiffRaw === 'string' ? gcDiffRaw : undefined;
      // finish-bindings-2: the receipt's verify_output_hash must EQUAL the selected binding's —
      // never an unconstrained receipt-supplied value. A verify_passed binding always carries a
      // CLI-computed hash (an event without one is an incomplete binding, refused here); a
      // legacy implementation goal_check keeps the hash it recorded (absent there, the receipt
      // owes only a non-empty string, exactly as before).
      const gcVoh = bindingVerifyOutputHash(binding);
      if (!gcVoh.ok) {
        die(`record-intent-check: ${gcVoh.error}`, 1);
      }
      const gcVerifyHash = gcVoh.hash;
      // Helper: read a --receipt value that is either inline JSON (starts with '{') or a path.
      const readReceiptArg = (raw, label) => {
        let text;
        if (String(raw).trimStart().startsWith('{')) {
          text = String(raw);
        } else {
          try {
            text = fs.readFileSync(String(raw), 'utf8');
          } catch (e) {
            die(`record-intent-check: ${label} file unreadable: ${e.message}`, 1);
          }
        }
        try {
          return JSON.parse(text);
        } catch (e) {
          die(`record-intent-check: ${label} is not valid JSON (${e.message})`, 1);
        }
      };
      const receipt = readReceiptArg(need(flags, 'receipt'), '--receipt');
      const v = validateGoalCheckReceipt(receipt, {
        goalsHash: gcHash,
        headSha: gcHead,
        baseDiffHash: gcDiffHash,
        verifyOutputHash: gcVerifyHash,
        clean: true,
        final: true,
        deployBaseSha: need(flags, 'base-sha'),
        deployChainHash: need(flags, 'deploy-chain-hash'),
        liveCheckDigest: liveCheckDigest(String(need(flags, 'digest-file'))),
      });
      if (!v.ok) die(`record-intent-check: receipt rejected — ${v.error}`, 1);
      // The finish checkpoint's identity binding (§5.5, task 56): a FINAL assessment is
      // evidence about the run state it judged under, and the receipt must name that
      // state itself — `intent_identity` echoed verbatim from the brief, plus resolvable
      // assessor provenance. The binding is judged HERE, at record time, against the
      // bundle's CURRENT identity: a receipt naming a foreign tuple (an amended Intent,
      // a drifted reconciliation, a replaced skill) is refused before it ever reaches the
      // ledger, and a replayed receipt is re-validated by the same rule at selection.
      const finishIdentity = finishCheckpointIdentity({ statePath: p, skillRoot: resolveInstalledSkillRoot(flags, p) });
      if (!finishIdentity.ok) {
        die(`record-intent-check: the finish checkpoint's intent identity could not be established — ${finishIdentity.reason}`, 1);
      }
      // The FULL finish tuple, composed from the recorder's OWN deploy members (the
      // same flags the sibling validator demanded the receipt echo): the checkpoint
      // judges the receipt against the whole binding it will write, never a
      // half-composed one.
      const gcLiveDigest = liveCheckDigest(String(need(flags, 'digest-file')));
      const iv = verifyCheckpointEvidence({
        checkpoint: 'finish',
        receipt,
        current: { ok: true, family: finishIdentity.family, identity: finishIdentity.intent_identity },
        finishTuple: { ok: true, tuple: {
          deploy_base_sha: String(need(flags, 'base-sha')),
          deploy_chain_hash: String(need(flags, 'deploy-chain-hash')),
          live_check_digest: gcLiveDigest,
        } },
        goalsArtifactDigest: finishIdentity.goals_artifact_digest,
      });
      if (!iv.ok) {
        die(`record-intent-check: final receipt refused at the finish checkpoint — [${iv.status}] ${iv.reason}`, 1);
      }
      // The verified identity binding is WRITTEN beside the deploy members, so a later
      // replay surface (finalReceiptFor) re-validates the same binding it judged.
      v.normalized.intent_identity = iv.normalized?.intent_identity
        ?? (finishIdentity.family === 'legacy'
          ? { legacy: true, goals_hash: gcHash }
          : finishIdentity.intent_identity);
      const gcDeployBase = String(need(flags, 'base-sha'));
      const gcChainHash = String(need(flags, 'deploy-chain-hash'));
      const checkedAlready = gcEvents.some(
        (e) =>
          e.type === 'goal_check' &&
          e.data?.final === true &&
          e.data?.goals_hash === gcHash &&
          e.data?.head_sha === gcHead &&
          e.data?.deploy_base_sha === gcDeployBase &&
          e.data?.deploy_chain_hash === gcChainHash &&
          e.data?.live_check_digest === gcLiveDigest
      );
      if (checkedAlready) {
        out({ record_intent_check: 'idempotent', mode: 'final', goals_hash: gcHash, head_sha: gcHead });
        break;
      }
      // Provenance is recorded explicitly by kind — a manual (user-attested) receipt is NEVER stored as
      // assessor provenance (validateGoalCheckReceipt already refused a manual receipt that lacked a
      // valid approval_receipt, and an assessor receipt that lacked dispatch_id/model/tokens).
      const provenance =
        v.provenance_kind === 'user'
          ? { attested_by: 'user', approval_receipt: receipt.approval_receipt }
          : {
              dispatch_id: receipt.dispatch_id,
              model: receipt.model,
              output_tokens: receipt.output_tokens ?? receipt.completion_tokens ?? receipt.tokens,
            };
      const checkRecord = {
        type: 'goal_check',
        ts: flags.ts ?? new Date().toISOString(),
        data: {
          final: true,
          goals_hash: gcHash,
          head_sha: gcHead,
          base: gcBase,
          diff_hash: gcDiffHash,
          base_diff_hash: gcDiffHash,
          verify_output_hash: v.normalized.verify_output_hash,
          clean: true,
          provenance_kind: v.provenance_kind,
          provenance,
          // §6.2 FINAL-assessment bindings: the validator normalized them (and demanded the
          // receipt echo them), and they are WRITTEN so the machine's finalReceiptFor can find
          // a valid final assessment bound to this deployment.
          deploy_base_sha: v.normalized.deploy_base_sha,
          deploy_chain_hash: v.normalized.deploy_chain_hash,
          live_check_digest: v.normalized.live_check_digest,
          intent_verdict: v.normalized.intent_verdict,
          // The §5.5 identity binding, as verified at record time: the tuple the
          // assessment judged under, written so the replay surfaces re-validate the
          // same binding (a receipt the recorder refused never reaches the ledger).
          ...(v.normalized.intent_identity !== undefined
            ? { intent_identity: v.normalized.intent_identity }
            : {}),
        },
        summary: `final intent check recorded (${v.provenance_kind}) at ${gcHash}`,
      };
      try {
        appendEvent(p, checkRecord);
      } catch (e) {
        die(e.message, 1);
      }
      out({
        recorded: 'goal_check',
        mode: 'final',
        provenance_kind: v.provenance_kind,
        goals_hash: gcHash,
        head_sha: gcHead,
        ts: checkRecord.ts,
      });
      break;
    }
    case 'reconcile-intent': {
      // §6.3 — record the bundle's reconciliation with its integration target's INTENT.md.
      //
      // The durable record is what the spec gate compares against (lib/checkpoint-evidence.mjs
      // buildIntentIdentity): a schema-backed bundle with NO recorded reconciliation cannot
      // earn a reconciliation_digest, so the gate refuses and the run cannot leave brainstorm.
      // lib/reconcile-intent.mjs has implemented and tested this since the intent work landed,
      // but nothing in bin reached it — the feature was unreachable from the CLI, which is the
      // gap this verb closes.
      //
      // Deliberately NOT named `reconcile` (that is the worktree orphan sweep) or
      // `reconcile-integration` (GitHub issue reconciliation).
      //
      // git stays in lib: every helper below takes an `exec` seam and falls back to local
      // -C-qualified git itself, exactly as verifyCheckpointEvidence does when the gate calls
      // it. bin shells out to nothing.
      const p = need(flags, 'state');
      readState(p); // validate the bundle is readable (read-only; result intentionally unused)

      // Target derivation. The default repository is the bundle's own repo root (never the
      // session's MAIN — a parent operating a sub-repo bundle would otherwise mis-target).
      // `remote` defaults to origin and `ref` to the repo's current branch; both are
      // overridable because the integration target is an IDENTITY the operator names, and a
      // bundle may legitimately reconcile against a ref other than its checkout's HEAD.
      let repository = typeof flags.repository === 'string' && flags.repository.trim() ? flags.repository.trim() : null;
      if (!repository) {
        try {
          repository = deriveDefaultTargetRepo(p);
        } catch (e) {
          die(`reconcile-intent: the bundle's repository could not be derived — ${e.message} (pass --repository to name the target explicitly)`, 1);
        }
      }
      const remote = typeof flags.remote === 'string' && flags.remote.trim() ? flags.remote.trim() : 'origin';

      // `--verdict=<section>=<verdict>` is REPEATABLE, but the shared arg parser overwrites a
      // repeated flag, so it accepts a comma-separated list instead: section names may contain
      // spaces ("Top invariant"), so the separator between pairs is a comma and the first '='
      // in each pair splits name from verdict. Every section of the target's INTENT.md must be
      // covered — buildReconciliationRows refuses a section with no verdict, because a silent
      // default would be a judgment nobody made.
      const verdictBySection = {};
      if (typeof flags.verdict === 'string' && flags.verdict.trim()) {
        for (const pair of flags.verdict.split(',')) {
          const chunk = pair.trim();
          if (!chunk) continue;
          const eq = chunk.indexOf('=');
          if (eq === -1) {
            die(`reconcile-intent: --verdict entry ${JSON.stringify(chunk)} is not <section>=<verdict>`, 1);
          }
          const name = chunk.slice(0, eq).trim();
          const verdict = chunk.slice(eq + 1).trim();
          if (!name || !verdict) {
            die(`reconcile-intent: --verdict entry ${JSON.stringify(chunk)} has an empty section or verdict`, 1);
          }
          verdictBySection[name] = verdict;
        }
      }

      // A ref is required: a target with no ref selected cannot be established, and §6.3 makes
      // that unknown/unavailable rather than a verified absence. Default to the checkout's
      // current branch by reading HEAD through lib's own git seam — no bin-level git call.
      let ref = typeof flags.ref === 'string' && flags.ref.trim() ? flags.ref.trim() : null;
      if (!ref) {
        // Read HEAD through lib's exported git seam — bin imports no child_process at all, so
        // git stays in lib exactly as the boundary requires.
        try {
          ref = runGit(repository, ['symbolic-ref', '--short', 'HEAD']) || null;
        } catch {
          ref = null;
        }
        if (!ref) {
          die(`reconcile-intent: the target repository ${repository} has no current branch (detached HEAD) — pass --ref to name the ref to reconcile against`, 1);
        }
      }

      const resolved = resolveReconciliationTarget({ repository, remote, ref });
      if (!resolved.ok) {
        die(`reconcile-intent: the integration target could not be resolved — ${resolved.reason}`, 1);
      }

      const built = buildReconciliationRows({ identity: resolved.identity, statePath: p, verdictBySection });
      if (!built.ok) {
        // Surface lib's own reason verbatim: it distinguishes "no verdict vocabulary in the
        // pinned snapshot" from "a section carries no verdict" from "a verdict outside the
        // vocabulary", and each needs a different operator action.
        die(`reconcile-intent: the reconciliation could not be built — ${built.reason}`, 1);
      }

      let recorded;
      try {
        recorded = recordReconciliation({ statePath: p, record: built.record, accepted: flags.accepted === true });
      } catch (e) {
        // The drift/retarget refusal is a real decision for the owner, never an error to work
        // around: lib refuses to overwrite a prior record without `accepted`, so surface its
        // reason verbatim AND name the flag that resolves it — lib's own message explains why
        // it refused but not how to proceed, and an operator staring at a refusal with no
        // stated next step is the failure this line exists to prevent. `--accepted` is never
        // defaulted.
        const msg = String(e.message ?? e);
        const actionable = /\b(drift|retarget)\b/.test(msg) && /without accepting|accepted/.test(msg)
          ? `\n  To proceed, re-run with --accepted to record the operator's decision (this is a real choice: the prior reconciliation is invalidated and every receipt binding its digest goes with it).`
          : '';
        die(`reconcile-intent: ${msg}${actionable}`, 1);
      }

      out({
        verb: 'reconcile-intent',
        path: recorded.path,
        file: RECONCILIATION_FILENAME,
        status: built.record.status,
        identity: {
          repository: resolved.identity.repository,
          remote: resolved.identity.remote,
          ref: resolved.identity.ref,
          resolved_commit: resolved.identity.resolved_commit,
        },
        artifact_digest: built.record.artifact_digest,
        rows: built.record.rows.map((r) => ({ section: r.section, verdict: r.verdict })),
        comparison: recorded.comparison,
      });
      break;
    }

    case 'migrate-bundle': {
      const p = need(flags, 'state');
      const text = readText(p);
      const v = detectSchemaVersion(text);
      const major = v ? Number(v.split('.')[0]) : 0;
      if (major >= 6) {
        out({ migrated: false, reason: 'already-v8', schema_version: v });
        break;
      }
      let migrated;
      try {
        migrated = migrate(text); // throws (no overwrite, original intact) for pre-5.0 / fail-loud
      } catch (e) {
        if (e instanceof MigrationError) die(e.message);
        throw e;
      }
      const backup = snapshotBeforeMigration(p, v);
      writeState(p, migrated);
      out({ migrated: true, from: v, backup });
      break;
    }
    case 'backfill-waves': {
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      const planIndex = JSON.parse(readText(need(flags, 'plan-index')));
      const next = applyPlanIndex(state, planIndex);
      const tasks = next.tasks ?? [];
      // Don't report success while pending tasks remain wave-less — decide would throw on the next
      // resume. Fail loud (before writing) with the offending ids so the user can fix plan.index.
      const stuck = tasks.filter((task) => task.status !== 'done' && !Number.isInteger(task.wave));
      if (stuck.length) {
        die(`backfill-waves: ${stuck.length} pending task(s) still have no integer wave after applying ` +
            `plan-index (ids: ${stuck.map((t) => t.id).join(', ')}) — id mismatch, missing wave/parallel_group, ` +
            `or a non-integer wave value (e.g. "2" instead of 2) in plan.index.json.`, 1);
      }
      writeState(p, next);
      out({ updated: tasks.filter((task) => Number.isInteger(task.wave)).length, total: tasks.length });
      break;
    }
    case 'amend-tasks': {
      // D4 wave-2 task 5: status-preserving task injection — the sibling of load-plan (initial-only,
      // refuses a populated bundle) and backfill-waves (existing-only). amend-tasks APPENDS new ids as
      // `pending`, REFRESHES {wave,files} for existing ids while PRESERVING status/block_reason/
      // waive_reason, and (with --prune) drops ids absent from the index. Default --prune only drops
      // bare `pending`; dropping accumulated state needs --prune-non-pending (the seed-tasks --force
      // hazard, gated). Mirrors backfill-waves' wave-less stuck-guard and amend-plan's render-after-
      // mutation. lib/bundle.mjs upsertTasks is pure (no fs/clock); this case owns fs/clock/render.
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      if (state.status === 'archived') die('amend-tasks: bundle is archived');
      const planIndex = JSON.parse(readText(need(flags, 'plan-index')));
      const prune = flags.prune === true;
      const pruneNonPending = flags['prune-non-pending'] === true;
      const stuckMessage = (tasks) => {
        const stuck = tasks.filter((task) => task.status !== 'done' && !Number.isInteger(task.wave));
        if (!stuck.length) return null;
        return `amend-tasks: ${stuck.length} task(s) still have no integer wave after upsert ` +
          `(ids: ${stuck.map((t) => t.id).join(', ')}) — id mismatch, missing wave/parallel_group, ` +
          `or a non-integer wave value in plan.index.json.`;
      };
      // Validate before the lock so a refusal holds nothing. Recompute inside the lock
      // against the post-acquire state; the preview is not what gets written.
      let preview;
      try {
        preview = upsertTasks(state, planIndex, { prune, pruneNonPending });
      } catch (e) {
        die(`amend-tasks: ${e.message}`, 1); // duplicate-id reject / prune-non-pending refusal
      }
      const previewStuck = stuckMessage(preview.state.tasks ?? []);
      if (previewStuck) die(previewStuck, 1);
      let up;
      try {
        up = withScopeOwner(p, state, flags, (fresh) => {
          if (fresh.status === 'archived') throw new Error('amend-tasks: bundle is archived');
          const freshUp = upsertTasks(fresh, planIndex, { prune, pruneNonPending });
          const freshStuck = stuckMessage(freshUp.state.tasks ?? []);
          if (freshStuck) throw new Error(freshStuck);
          const ts = flags.ts ?? new Date().toISOString();
          const widened = freshUp.state.active_run?.scope
            ? widenActiveScope(freshUp.state, scopeContext(p, freshUp.state), 'amend-tasks') : null;
          const event = { type: 'tasks_amended', ts, task_files: taskFilesEvidence(freshUp.state),
            ...(widened ? { scope_reauthorization: { ...widened.audit, amendment: { type: 'tasks_amended', ts } } } : {}) };
          // Audit first: an interrupted state write may leave a recoverable stale
          // scope, but must never leave a widened allow-set with no amendment proof.
          appendEvent(p, event);
          writeState(p, widened?.state ?? freshUp.state);
          return freshUp;
        });
      } catch (e) {
        die(e.message, 1);
      }
      // Inline render-freshness AFTER the commit (mirror amend-plan): no-op when plan.html is absent,
      // never throws (WARNs + returns false on failure so the mutation stands durable).
      let renderOk = true;
      if (!rerenderRefsHtml(p, 'amend-tasks')) renderOk = false;
      out({ amend_tasks: 'upserted', appended: up.appended, refreshed: up.refreshed, pruned: up.pruned });
      if (!renderOk) process.exit(1);
      break;
    }
    case 'amend-promote': {
      // §5.6 (task 55): the promotion entry path — the durable transaction that REPLACES the
      // by-hand promotion the amendment flow itself required. Thin parse-and-forward: the
      // verb owns fs reads of the four artifacts (diff, result spec/goals, approval receipt)
      // and forwards to lib/wave-commit.mjs's promoteAmendment, which owns the lock (Guard D
      // across begin + both writes + the record), the expected-revision check, the
      // reproduction proof, and exactly-once recording. An existing transaction_id routes
      // through recovery INSIDE the library (never a second begin) — the verb never decides.
      const p = need(flags, 'state');
      const txid = need(flags, 'transaction-id');
      const diff = readText(need(flags, 'diff-file'));
      const resultSpec = readText(need(flags, 'result-spec-file'));
      const resultGoals = readText(need(flags, 'result-goals-file'));
      const approval = JSON.parse(readText(need(flags, 'approval-file')));
      // --self is the owner identity OBJECT (buildOwnerIdentity's shape) as JSON — Guard D
      // needs the real identity, not a bare string.
      const self = JSON.parse(need(flags, 'self'));
      let res;
      try {
        res = promoteAmendment({ statePath: p, transactionId: txid, diff, resultSpec, resultGoals, approval, reason: flags.reason, self });
      } catch (e) {
        die(`amend-promote: ${e.message}`, 1);
      }
      out({ amend_promote: res.outcome ?? 'promoted', transaction_id: txid, ...(res.replay !== undefined ? { replay: res.replay } : {}), writes: res.writes ?? undefined, ...(res.converged_goals_cache !== undefined ? { converged_goals_cache: res.converged_goals_cache } : {}), ...(res.note ? { note: res.note } : {}), ...(res.reason ? { refusal_reason: res.reason } : {}) });
      // Recovered is a SUCCESS: the transaction converged through the decision table
      // exactly as approved (its writes and record landed; recovery completed them).
      // Every refusal (lock_refused, base_drifted, diff_mismatch, refused, …) keeps
      // exiting 1 — the operator decides, the verb never blesses a failure.
      const AMEND_PROMOTE_SUCCESS = ['promoted', 'recorded', 'recovered'];
      if (res.outcome && !AMEND_PROMOTE_SUCCESS.includes(res.outcome)) process.exit(1);
      break;
    }
    case 'load-plan': {
      // The plan→execute seam. Materialize state.tasks from a freshly-built plan.index.json AND advance
      // phase→execute in ONE writeState. This is the single crash-safe ordering: decideNextAction
      // dispatches off the task list (not the phase label), so a `set-phase execute` that left tasks:[]
      // would make the next `decide` return `complete` → ARCHIVE the just-planned bundle (data loss).
      // loadPlanTasks bundles tasks + phase into one state object; the atomic tmp+rename lands both or
      // neither. Validate the index FIRST — the serial path's mp-planner Writes plan.index.json directly
      // (unguarded by merge-plan-fragments' pre-write validation), so this is the compensating gate.
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      // Clobber guard FIRST (P3a): a bundle that already has tasks (a double-load / crash-recovery re-run
      // on a populated bundle) is a cheap STRUCTURAL rejection — refuse it BEFORE reading/parsing/
      // validating/gating an index we would never apply, so the operator sees the real "already populated"
      // message rather than a confusing downstream parse/validate error. loadPlanTasks keeps its own
      // identical guard (defense in depth for its other callers); this is the bin-layer hoist so the
      // refusal precedes both index validation and the gate (mirrors set-phase's 0-task guard ordering).
      if (state.tasks?.length) {
        die(
          `load-plan: ${p} already has ${state.tasks.length} task(s) — refusing to overwrite execution ` +
            `state. (To re-derive waves on an existing task list, use backfill-waves.)`,
          1
        );
      }
      const planIndexPath = need(flags, 'plan-index');
      // Read + parse the index ONCE; reuse this object for validate + gate + stamp + materialize (closes
      // the read→hash TOCTOU — the gate hashes the exact bytes we validated and will materialize).
      let index;
      try {
        index = JSON.parse(readText(planIndexPath));
      } catch (e) {
        die(`load-plan: ${planIndexPath} is not valid JSON (${e.message})`, 1);
      }
      // Schema floor: refuse to materialize a pre-v8 index. Mirrors the doctor's plan-index-schema
      // gate (lib/doctor/plan-index-schema.mjs) and loadForWrite's `major < 6` guard — parse the
      // major the same way so both '6.0' (string, from merge-plan-fragments) and 6 (number) pass.
      const major = Number(String(index?.schema_version ?? '').split('.')[0]);
      if (!Number.isInteger(major) || major < 6) {
        die(
          `load-plan: ${planIndexPath} has schema_version ${JSON.stringify(index?.schema_version)} — ` +
            `expected the v8 floor (>= 6, canonical '6.0'). Rebuild with merge-plan-fragments, or ` +
            `migrate a legacy index, before materializing.`,
          1
        );
      }
      const errors = validatePlanIndex(index, comparisonLociOpts(path.dirname(path.resolve(p)), state));
      if (errors.length) {
        for (const e of errors) process.stderr.write(`  - ${e}\n`);
        die(`load-plan: ${errors.length} error(s) in ${planIndexPath} — refusing to materialize an invalid plan.`, 1);
      }
      // §plan gate: the plan→execute seam requires a recorded cross-vendor adversarial review of the
      // CURRENT plan artifacts (spec.md + plan.md + normalized plan.index.json). AFTER the clobber guard
      // (hoisted above) and index validation (don't gate a malformed plan), BEFORE the plan_hash stamping
      // below (the gate hash normalizes that stamp out). Pass the already-parsed index as prereadIndex so
      // the gate hashes exactly the bytes we validated and will materialize. Exits nonzero unless --force.
      enforceGoalsSplitBrainGuard(p, state, 'load-plan'); // goals.md must match the committed hash (no-op pre-capture)
      enforceGateReview('plan', p, flags, state, { op: 'load-plan', prereadIndex: index });
      // A3: plan_hash parity — if the loaded index lacks plan_hash, compute sha256:<hex of plan.md>
      // in the exact merge-plan-fragments form and stamp it + generated_at into the index file.
      // Graceful: skip silently if plan_hash already present OR plan.md is not readable (the test
      // fixtures don't create plan.md, so a hard die would break existing tests). Idempotent: a
      // second load-plan at unchanged plan.md leaves the index byte-for-byte the same.
      if (!index.plan_hash) {
        const planMdPath = flags['plan-md'] ?? path.join(path.dirname(planIndexPath), 'plan.md');
        let planMdText;
        try {
          planMdText = fs.readFileSync(planMdPath, 'utf8');
        } catch {
          planMdText = null; // plan.md absent or unreadable — skip stamping
        }
        if (planMdText !== null) {
          index.plan_hash = `sha256:${createHash('sha256').update(planMdText).digest('hex')}`;
          if (!index.generated_at) index.generated_at = new Date().toISOString();
          fs.writeFileSync(planIndexPath, JSON.stringify(index, null, 2) + '\n');
        }
      }
      let next;
      try {
        next = loadPlanTasks(state, index); // throws: bundle already has tasks / empty index / non-integer wave
      } catch (e) {
        die(e.message, 1);
      }
      // Auto-emit the rendered plan.html artifact (additive; plan.md stays canonical). BEST-EFFORT
      // and BEFORE the state write: a render/write failure logs a warning and is swallowed — it must
      // never fail load-plan or perturb the single atomic writeState below. Freshly materialized tasks
      // are all 'pending', so the static emit has no live status map. Artifact write (fs), not CD-7 state.
      try {
        const planHtmlPath = flags['plan-html'] ?? path.join(path.dirname(planIndexPath), 'plan.html');
        fs.writeFileSync(planHtmlPath, renderPlanHtml(index, { title: state.slug ?? 'Plan' }));
      } catch (e) {
        process.stderr.write(`load-plan: plan.html not emitted (${e.message})\n`);
      }
      writeState(p, next);
      out({ loaded: next.tasks.length, waves: new Set(next.tasks.map((t) => t.wave)).size, phase: next.phase });
      break;
    }
    case 'amend-plan': {
      // F2: append a `## Amendments` entry to plan.md — the sanctioned mid-run plan mutation. lib/amend.mjs
      // owns the PURE section writer (no fs/clock); this case owns the fs/clock/event/render I/O:
      //   (a) BASE — parse --summary/--detail, inject the ISO date (purity: no clock in the writer), call
      //       amendPlan, write plan.md (tmp+rename), append the plan_amended {summary} event LAST (commit).
      //   (b) GUARD-D — withScopeOwner acquires BEFORE the mutation. A live foreign owner exits
      //       non-zero writing nothing. A lock this call took is released; an existing held-by-self
      //       session lock is left in place. owner_lock=off skips the lock. --force stays a one-shot takeover.
      //   (c) RENDER — after the plan.md/event commit, re-render an EXISTING plan.html inline; a render
      //       failure WARNs (naming the stale bundle) and exits non-zero while the mutation stands durable.
      const p = need(flags, 'state');
      const dir = path.dirname(p);
      const state = loadForWrite(p);
      const summary = String(need(flags, 'summary'));
      const detail = flags.detail !== undefined ? String(flags.detail) : '';
      const amendDate =
        typeof flags.date === 'string' && flags.date.trim() ? flags.date.trim() : new Date().toISOString().slice(0, 10);
      const planMdPath = flags['plan-md'] ?? path.join(dir, 'plan.md');
      // Read the current plan.md (absent -> null so the pure writer refuses cleanly; a non-ENOENT read
      // error fails loud rather than masquerading as an absent plan).
      let planText = null;
      try {
        planText = fs.readFileSync(planMdPath, 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') die(`amend-plan: ${planMdPath} unreadable: ${e.message}`, 1);
      }
      // Validate the mutation BEFORE taking the lock — a refusal holds no lock and writes nothing.
      const amended = amendPlan({ planText, summary, detail, date: amendDate, archived: state.status === 'archived' });
      if (!amended.ok) die(`amend-plan: ${amended.error}`, 1);
      // Validate the index before the lock so a refusal holds nothing. The write below
      // recomputes task files and scope from the post-lock state.
      const indexPath = flags['plan-index'] ?? state.plan_index_path ?? path.join(dir, 'plan.index.json');
      if (Number.isInteger(state.active_run?.wave) && fs.existsSync(indexPath)) {
        upsertTasks(state, JSON.parse(readText(indexPath)));
      }
      const ts = flags.ts ?? new Date().toISOString();
      let renderOk = true;
      try {
        renderOk = withScopeOwner(p, state, flags, (fresh) => {
          if (fresh.status === 'archived') {
            throw new Error('refusing to amend: the bundle is archived (the run is closed)');
          }
          // A controller amendment attests the current indexed files of active-wave tasks.
          // Do not silently refresh other task state (amend-tasks owns that wider upsert).
          let nextState = fresh;
          if (Number.isInteger(fresh.active_run?.wave) && fs.existsSync(indexPath)) {
            const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
            const up = upsertTasks(fresh, index).state;
            nextState = { ...fresh, tasks: (fresh.tasks ?? []).map(t => t.wave === fresh.active_run.wave
              ? { ...t, files: up.tasks.find(u => String(u.id) === String(t.id))?.files ?? t.files } : t) };
          }
          const widened = nextState.active_run?.scope
            ? widenActiveScope(nextState, scopeContext(p, nextState), summary) : null;
          const event = { ...amended.event, ts, task_files: taskFilesEvidence(nextState),
            ...(widened ? { scope_reauthorization: { ...widened.audit, amendment: { type: 'plan_amended', ts } } } : {}) };
          // Plan artifact first, then amendment audit, then atomic state replacement.
          // A crash cannot install a widened scope without its authorization event.
          const planMdTmp = planMdPath + '.tmp';
          fs.writeFileSync(planMdTmp, amended.planText, 'utf8');
          fs.renameSync(planMdTmp, planMdPath);
          appendEvent(p, event);
          if (nextState !== fresh || widened) writeState(p, widened?.state ?? nextState);
          // Inline render-freshness AFTER the commit — reuses the shared plan.html re-render helper, which is
          // a no-op when plan.html is absent and NEVER throws (WARNs + returns false on failure).
          return rerenderRefsHtml(p, 'amend-plan');
        });
      } catch (e) {
        die(`amend-plan: ${e.message}`, 1);
      }
      out({ amend_plan: 'amended', summary: amended.event.summary });
      if (!renderOk) process.exit(1);
      break;
    }
    case 'render-plan': {
      // The `render` verb's engine. Re-render plan.html with LIVE status from state.tasks. READ-ONLY
      // w.r.t. state — no writeState, no owner-lock mutation; state.yml bytes stay untouched. fs-only:
      // no network, no secrets, deterministic. (Auto-emit at load-plan covers the static plan-finalize
      // artifact; this regenerates it on demand with execution status.)
      const p = need(flags, 'state');
      const state = readState(p);
      const planIndexPath = flags['plan-index'] ?? path.join(path.dirname(p), 'plan.index.json');
      let index;
      try {
        index = JSON.parse(readText(planIndexPath));
      } catch (e) {
        die(`render-plan: ${planIndexPath} is not valid JSON (${e.message})`, 1);
      }
      const taskStatus = {};
      const taskReason = {};
      for (const t of state.tasks ?? []) {
        taskStatus[Number(t.id)] = t.status;
        const reason = t.block_reason ?? t.waive_reason; // D7: badge tooltip for blocked/waived
        if (typeof reason === 'string' && reason.trim()) taskReason[Number(t.id)] = reason;
      }
      // The bundle dir roots by-presence asset embedding (assets/{hero,wave-<n>}.png) and the amendments
      // read below. render-plan stays READ-ONLY and idempotently re-runnable: it only (over)writes
      // plan.html, so F1/F2 callers can retry the render after a post-commit render failure — the state
      // mutation stands and the staleness is resolved by re-running this verb.
      const bundleDir = path.dirname(planIndexPath);
      const planHtmlPath = flags['plan-html'] ?? path.join(bundleDir, 'plan.html');
      // Render-freshness context: the ## Amendments timeline is parsed from plan.md (best-effort; an
      // absent/unreadable plan.md yields no timeline, never a throw). refs come from state (F1 header
      // links); narrative meta comes from index.meta (Purpose/Problem/Solution sections).
      let planMdText = '';
      try { planMdText = fs.readFileSync(path.join(bundleDir, 'plan.md'), 'utf8'); } catch { /* no plan.md -> no amendments timeline */ }
      fs.writeFileSync(planHtmlPath, renderPlanHtml(index, {
        title: state.slug ?? 'Plan',
        taskStatus,
        taskReason,
        refs: ensureRefs(state),
        narrative: index.meta,
        bundleDir,
        amendmentsMd: planMdText,
      }));
      out({ rendered: planHtmlPath, tasks: (state.tasks ?? []).length });
      break;
    }
    case 'prepare-wave': {
      // Pre-resolve everything the L2 workflow needs for one wave, since a Workflow script has
      // NO module/fs access — "L2 consumes lib/dispatch/" can only mean L1 resolves routing here and
      // hands lean payloads down via `args`. loadForWrite is the strict-v8 guard (this is a read,
      // but mid-run the bundle is already v8; a legacy one reaching here should fail loud, not route).
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      const planIndex = JSON.parse(readText(need(flags, 'plan-index')));
      const wave = coerceId(need(flags, 'wave'));
      // routing config: persisted `codex.routing` wins; --routing overrides; default 'auto'. env facts
      // (host-suppression, linked-worktree) are git/host-probed by the shell and passed as flags.
      const config = {
        routing: state.codex?.routing ?? flags.routing ?? 'auto',
        // Pluggable implementer backend (contract-first; default OFF). Always {} today since
        // buildSeedState never emits `implementer` -> resolveImplementerBackend returns
        // {kind:'agent'} -> byte-identical to shipping. Flipping the live qctl binding is a
        // binding-time concern (design spec §5).
        implementer: state.implementer ?? {},
      };
      const env = {
        codexHostSuppressed: !!flags['codex-suppressed'],
        linkedWorktree: !!flags['linked-worktree'],
      };
      // Flag-flip precondition #5: the production repos.yml loader. Optional --repos-allowlist carries
      // the parsed repos.yml (the shell does `python3 -c 'yaml->json' < repos.yml`); it is threaded as
      // prepareWave's 6th arg so the qctlEligible gate can pass. Absent → undefined → the gate
      // fail-closes (every qctl route downgrades to {kind:agent}), so omitting it is byte-identical to
      // the pre-wiring build. Parsed leniently (any JSON-decodable value Object.values can walk).
      let reposAllowlist;
      if (flags['repos-allowlist'] !== undefined) {
        try {
          reposAllowlist = JSON.parse(flags['repos-allowlist']);
        } catch (e) {
          die(`prepare-wave: --repos-allowlist must be valid JSON (${e.message})`, 1);
        }
        if (reposAllowlist === null || typeof reposAllowlist !== 'object') {
          die('prepare-wave: --repos-allowlist must be a JSON object (parsed repos.yml)', 1);
        }
      }
      let result;
      try {
        result = prepareWave(state, planIndex, wave, config, env, reposAllowlist, undefined,
          comparisonLociOpts(path.dirname(path.resolve(p)), state)); // throws: non-integer wave / drift / overlap
      } catch (e) {
        die(e.message);
      }
      // Surface the review mode from the SAME read so the shell needn't parse state.yml itself; the
      // workflow gates review on `=== 'on'`. Normalize leniently (config schema is finalized in step 7).
      const rawReview = state.review?.adversary ?? state.codex?.review ?? flags.review;
      const review = rawReview === true || rawReview === 'on' || rawReview === 'true' ? 'on' : 'off';
      out({ ...result, review });
      break;
    }
    case 'verify-scope': {
      // The D6/F-SCOPE post-barrier check. The allow-set is the IMMUTABLE launch-time scope snapshot
      // (active_run.scope), captured by `set-active-run --scope` from prepareWave's resolved file union
      // BEFORE any agent ran. We deliberately do NOT re-derive scope from plan.index.json/state.yml here:
      // re-reading a mutable artifact post-barrier lets a rogue agent widen its own allow-set mid-wave
      // (edit plan.index to add rogue.js, then edit rogue.js) — the Codex tamper MAJOR. before/after are
      // the git-touched path sets the SHELL captures (git stays in the shell; bin is fs-only) and passes
      // as JSON arrays; verifyScope does the (after - before) ⊆ declared math. Fallback: a run with no
      // snapshot (predates this field) uses the state-only declaredScope — best-effort, frozen-at-seed.
      const p = need(flags, 'state');
      const wave = coerceId(need(flags, 'wave'));
      const state = loadForWrite(p);
      const snapshot = Array.isArray(state.active_run?.scope) ? state.active_run.scope : null;
      const declared = snapshot ?? declaredScope(state, wave);
      let before;
      let after;
      try {
        // --before fallback: on the normal completion path the shell passes the workflow's echoed
        // `before`; on a finalize_run RESUME after a crash (the workflow result is gone) it is omitted, so
        // fall back to the baseline persisted in the marker (set-active-run --baseline) — the Codex P1 fix
        // that makes verify-scope re-runnable on resume rather than silently skipped.
        const persistedBaseline = Array.isArray(state.active_run?.baseline) ? state.active_run.baseline : null;
        before =
          flags.before !== undefined ? JSON.parse(flags.before) : persistedBaseline ?? [];
        after = JSON.parse(flags.after ?? '[]');
      } catch (e) {
        die(`verify-scope: --before/--after must be JSON arrays of paths (${e.message})`);
      }
      out(verifyScope(declared, before, after));
      break;
    }
    case 'mark-task': {
      const p = need(flags, 'state');
      const id = coerceId(need(flags, 'id'));
      const status = need(flags, 'status');
      if (!VALID_TASK_STATUS.includes(status)) {
        die(`invalid --status '${status}' — expected one of: ${VALID_TASK_STATUS.join(', ')}`);
      }
      // D5: block_reason is required when blocking (so an operator always knows WHY a wave is gated).
      if (status === 'blocked' && (flags.reason === undefined || String(flags.reason).trim() === '')) {
        die(`mark-task: --reason is required for --status=blocked (so the block is diagnosable later).`);
      }
      const state = loadForWrite(p);
      // D5 in-flight guard: blocking a task that is CURRENTLY running under a live active_run would
      // drop it from the recovery `incomplete` filter (resume.mjs:132) and clear the run marker while
      // the dispatched process may still report back (a stale record-result). Require --force, which
      // implies the operator has already reaped the run (or accepts the stale-report risk).
      // Un-gating (status=pending) is always allowed — it can't desync a dead run.
      const force = flags.force === true;
      if (
        status === 'blocked' &&
        state.active_run &&
        state.active_run.task_id != null &&
        String(state.active_run.task_id) === String(id) &&
        !force
      ) {
        die(
          `mark-task: task ${id} is covered by a live active_run (task_id=${state.active_run.task_id}). ` +
            `Blocking it would clear the run marker while the dispatched process may still report back. ` +
            `Reap the run first, or pass --force to proceed (emits a task_blocked_under_active_run audit event).`
        );
      }
      let next;
      try {
        next = markTask(state, id, status, { reason: flags.reason }); // throws on waived / unknown id
      } catch (e) {
        if (status === 'waived') {
          die(`mark-task: cannot set status to 'waived' — use \`mp waive-task\` (waived is waive-task-only, ` +
            `which enforces blocked-only + reason + the active_run guard).`);
        }
        die(e.message);
      }
      writeState(p, next);
      if (status === 'blocked' && force) {
        // Best-effort audit trail — never block the mark on an events write.
        try {
          appendEvent(p, {
            type: 'task_blocked_under_active_run',
            ts: new Date().toISOString(),
            data: { id },
            summary: `task ${id} marked blocked under a live active_run (--force)`,
          });
        } catch { /* audit-only */ }
      }
      out({ id, status });
      break;
    }
    case 'waive-task': {
      // D5 wave-1 task 4: the ONLY writer of status:'waived'. mark-task refuses waived (it's this
      // verb's job, which enforces blocked-only + reason + the active_run guard). Waiving is terminal
      // for dispatch+finalize but operator-reversible via `mp mark-task --status=pending` (markTask
      // clears waive_reason on any non-waived transition). Without --all: waive ONE task by --id; with
      // --all: waive EVERY currently-blocked task (the common 'whole tail is HIL-gated' case).
      const p = need(flags, 'state');
      const reasonRaw = flags.reason;
      if (reasonRaw === undefined || String(reasonRaw).trim() === '') {
        die('waive-task: --reason is required (non-empty) — explicit operator consent + auditable rationale.', 1);
      }
      const reason = String(reasonRaw).trim();
      const all = flags.all === true;
      const force = flags.force === true;
      const state = loadForWrite(p);
      const tasks = Array.isArray(state.tasks) ? state.tasks : [];
      const blockedTasks = tasks.filter((t) => t.status === 'blocked');
      const isCoveredByActiveRun = (id) =>
        state.active_run && state.active_run.task_id != null &&
        String(state.active_run.task_id) === String(id);

      let targets;
      if (all) {
        targets = blockedTasks.map((t) => t.id);
      } else {
        const id = coerceId(need(flags, 'id'));
        const idx = tasks.findIndex((t) => String(t.id) === String(id));
        if (idx === -1) die(`waive-task: no task with id ${id}`, 1);
        const task = tasks[idx];
        if (task.status !== 'blocked') {
          die(
            `waive-task: task ${id} has status '${task.status}' — waive-task operates ONLY on blocked tasks. ` +
              `Use \`mp mark-task\` for other status transitions.`,
            1
          );
        }
        targets = [id];
      }

      if (targets.length === 0) {
        out({ waived: [] });
        break;
      }

      // D5 in-flight guard: refuse a task covered by a live active_run without --force.
      for (const id of targets) {
        if (isCoveredByActiveRun(id) && !force) {
          die(
            `waive-task: task ${id} is covered by a live active_run (task_id=${state.active_run.task_id}). ` +
              `Reap the run first, or pass --force to proceed (emits a task_blocked_under_active_run audit event).`,
            1
          );
        }
      }

      // Mutate state.tasks directly (markTask throws on waived). Delete block_reason since it's now waived.
      const targetSet = new Set(targets.map(String));
      const nextTasks = tasks.map((t) => {
        if (!targetSet.has(String(t.id))) return t;
        const next = { ...t, status: 'waived', waive_reason: reason };
        delete next.block_reason;
        return next;
      });

      writeState(p, { ...state, tasks: nextTasks });

      for (const id of targets) {
        if (isCoveredByActiveRun(id) && force) {
          // Best-effort audit trail — never block the waive on an events write.
          try {
            appendEvent(p, {
              type: 'task_blocked_under_active_run',
              ts: new Date().toISOString(),
              data: { id },
              summary: `task ${id} waived under a live active_run (--force)`,
            });
          } catch { /* audit-only */ }
        }
        try {
          appendEvent(p, {
            type: 'task_waived',
            ts: new Date().toISOString(),
            data: { id, reason },
            summary: `task ${id} waived: ${reason}`,
          });
        } catch (e) {
          die(e.message, 1);
        }
      }

      out({ waived: targets });
      break;
    }
    case 'open-gate': {
      const p = need(flags, 'state');
      const gate = { id: need(flags, 'id'), opened_at: flags['opened-at'] ?? null };
      writeState(p, openGate(loadForWrite(p), gate));
      out({ pending_gate: gate });
      break;
    }
    case 'clear-gate': {
      const p = need(flags, 'state');
      writeState(p, clearGate(loadForWrite(p)));
      out({ pending_gate: null });
      break;
    }
    case 'reauthorize-scope': {
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      if (state.status === 'archived') die('reauthorize-scope: bundle is archived');
      const wave = coerceId(need(flags, 'wave'));
      const reason = String(need(flags, 'reason'));
      // Refusal holds no lock. The write is recomputed from the post-lock state.
      reauthorizeScope({ statePath: p, state, wave, reason });
      let widened;
      try {
        widened = withScopeOwner(p, state, flags, (fresh) => {
          if (fresh.status === 'archived') throw new Error('reauthorize-scope: bundle is archived');
          const next = reauthorizeScope({ statePath: p, state: fresh, wave, reason });
          appendEvent(p, { ...next.event, ts: flags.ts ?? new Date().toISOString() });
          writeState(p, next.state);
          return next;
        });
      } catch (e) {
        die(e.message, 1);
      }
      out({ outcome: 'scope-reauthorized', ...widened.audit });
      break;
    }
    case 'set-active-run': {
      const p = need(flags, 'state');
      if (flags.kind !== undefined) {
        if (flags.kind !== 'plan') {
          die(`invalid --kind '${flags.kind}' — expected: plan`);
        }
        const run = { kind: 'plan', phase: 'launching' };
        writeState(p, setActiveRun(loadForWrite(p), run));
        out({ active_run: run });
        break;
      }
      const wave = coerceId(need(flags, 'wave'));
      // set-active-run is the SOLE ORIGIN of the active_run wave; enforce the integer-wave invariant
      // HERE at the source (mirror of promote's guard below). Without it a `--wave=2.0`/`--wave=foo`/
      // bare `--wave` persists a phase-1 marker that decideNextAction then throws on at the next
      // `decide`, wedging the loop until a manual clear-active-run. Fail loud on bad input instead.
      if (!Number.isInteger(wave)) {
        die(`set-active-run: --wave must be an integer (got ${JSON.stringify(flags.wave)}) — it is the ` +
            `phase-1 launching marker's wave that decideNextAction resumes on.`);
      }
      // Optional --scope (JSON array): the IMMUTABLE F-SCOPE allow-set snapshot, captured at LAUNCH from
      // prepareWave's resolved file union and frozen into the phase-1 marker. verify-scope reads it
      // post-barrier instead of re-deriving scope from mutable plan.index/state — closing the tamper hole
      // where a rogue agent widens its own allow-set mid-wave. Absent → no snapshot (verify-scope falls
      // back to state-only declaredScope, the back-compat path).
      const run = { wave, phase: 'launching' };
      if (flags.scope !== undefined) {
        let scope;
        try {
          scope = JSON.parse(flags.scope);
        } catch (e) {
          die(`set-active-run: --scope must be a JSON array of paths (${e.message})`);
        }
        if (!Array.isArray(scope)) {
          die('set-active-run: --scope must be a JSON array of paths');
        }
        run.scope = scope;
        run.scope_event_cursor = readScopeEvents(p).length;
      }
      // Optional --baseline (JSON array): the D6 `before` touched-set captured at LAUNCH (before any
      // agent ran). Persisted so that if the session dies AFTER `mp mark-task` but BEFORE the wave's
      // verify-scope/code-commit, the resume `finalize_run` can RE-RUN verify-scope (the workflow result
      // carrying `before` is gone, but the marker still has it) — closing the Codex P1 crash-trace gap
      // where verify-scope was silently skipped. verify-scope falls back to this when --before is omitted.
      if (flags.baseline !== undefined) {
        let baseline;
        try {
          baseline = JSON.parse(flags.baseline);
        } catch (e) {
          die(`set-active-run: --baseline must be a JSON array of paths (${e.message})`);
        }
        if (!Array.isArray(baseline)) {
          die('set-active-run: --baseline must be a JSON array of paths');
        }
        run.baseline = baseline;
      }
      // Optional --ws-baseline (JSON array): workspace root entries captured at LAUNCH.
      // Post-wave, any new non-hidden entries in the workspace root (vs this baseline)
      // are removed — agents must never create loose files in the workspace root.
      if (flags['ws-baseline'] !== undefined) {
        let wsBaseline;
        try {
          wsBaseline = JSON.parse(flags['ws-baseline']);
        } catch (e) {
          die(`set-active-run: --ws-baseline must be a JSON array of entries (${e.message})`);
        }
        if (!Array.isArray(wsBaseline)) {
          die('set-active-run: --ws-baseline must be a JSON array of entries');
        }
        run.wsBaseline = wsBaseline;
      }
      writeState(p, setActiveRun(loadForWrite(p), run));
      out({ active_run: run });
      break;
    }
    case 'promote-run': {
      // L2-era promote of background Workflow handles. Fabric path never promotes
      // (dispatch_fabric uses next:record-result); kept for mid-flight recovery only.
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      const prev = state.active_run ?? {};
      if (prev.kind === 'plan') {
        const run = { kind: 'plan', run_id: need(flags, 'run-id'), task_id: need(flags, 'task-id') };
        writeState(p, setActiveRun(state, run));
        out({ active_run: run });
        break;
      }
      // Phase-2 promotion MUST follow a phase-1 launching marker carrying an integer wave
      // (set-active-run --wave=N). Promoting without it writes a wave-less active_run that
      // decideNextAction then mis-finalizes while tasks pend (orphan / double-dispatch). Fail loud.
      if (!Number.isInteger(prev.wave)) {
        die(`promote-run: no phase-1 launching marker with an integer wave ` +
            `(active_run=${JSON.stringify(state.active_run ?? null)}) — call \`set-active-run --wave=N\` first.`);
      }
      // Carry the launch-time F-SCOPE snapshot forward: promotion replaces active_run wholesale, so
      // without this the phase-2 marker would drop active_run.scope and verify-scope would silently fall
      // back to the mutable state-only path. Preserve the frozen array set at phase-1.
      const run = { wave: prev.wave, run_id: need(flags, 'run-id'), task_id: need(flags, 'task-id') };
      if (Array.isArray(prev.scope)) run.scope = prev.scope;
      if (Number.isInteger(prev.scope_event_cursor)) run.scope_event_cursor = prev.scope_event_cursor;
      // Carry the launch-time D6 baseline forward too (mirror of scope): the phase-2 marker is what a
      // post-completion-crash resume reads, so without this the finalize_run reconciliation would lose the
      // `before` set it needs to re-run verify-scope.
      if (Array.isArray(prev.baseline)) run.baseline = prev.baseline;
      if (Array.isArray(prev.wsBaseline)) run.wsBaseline = prev.wsBaseline;
      writeState(p, setActiveRun(state, run));
      out({ active_run: run });
      break;
    }
    case 'clear-active-run': {
      const p = need(flags, 'state');
      writeState(p, clearActiveRun(loadForWrite(p)));
      out({ active_run: null });
      break;
    }
    case 'set-phase': {
      const p = need(flags, 'state');
      const phase = need(flags, 'phase');
      if (!VALID_PHASE.includes(phase)) {
        die(`invalid --phase '${phase}' — expected one of: ${VALID_PHASE.join(', ')}`);
      }
      const state = loadForWrite(p);
      // §3 ordering invariant + data-loss guard: decideNextAction dispatches off the TASK LIST, not the
      // phase label, so entering execute with 0 tasks is the degenerate state decide refuses to finalize
      // (it would mis-archive a planned-but-unseeded run — data loss). Refuse HERE, at the violation point,
      // so the operator materializes tasks first: `mp seed-tasks` (populate state.tasks only) or `mp load-plan`
      // (populate AND advance phase atomically). --force still moves the phase pointer (recovery / scripting)
      // but does NOT suppress the decide-layer backstop: an unseeded execute run is never "complete".
      if (phase === 'execute' && !(state.tasks?.length) && !flags.force) {
        die(`set-phase: refusing to enter 'execute' with 0 tasks — run \`mp seed-tasks --state=${p} ` +
            `--plan-index=<bundle>/plan.index.json\` (or \`mp load-plan\`, which advances phase atomically) ` +
            `first to load the plan into state.tasks (§3 ordering). Pass --force to advance the phase anyway.`, 1);
      }
      // §spec/plan gate enforcement: --phase=plan is the brainstorm→plan (SPEC) advance; --phase=execute
      // is the alt plan→execute (PLAN) path (load-plan is the normal one, gated identically below — H3
      // closes this bypass). Emits run_gate_review + exits nonzero when unsatisfied; --force bypasses
      // the gate review ONLY. L1 ordering on --phase=plan: the run-Intent VALIDATION (Intent
      // validity, interview exit, Assumptions coverage — every attempt, an existing freeze never
      // masks it), then the split-brain guard, then the spec-review gate, and only then the
      // goals_frozen APPEND — so a failed attempt (gate refused, interview reopened, drifted or
      // invalid document) never leaves a freeze behind, and --force bypasses none of the checks
      // except the gate review itself.
      if (phase === 'plan') {
        const intentHash = validateRunIntentAtPlanEntry(p, state); // L1: every attempt, freeze or not
        enforceGoalsSplitBrainGuard(p, state, 'set-phase'); // dies on goals.md drift from the committed hash
        enforceGateReview('spec', p, flags, state, { op: 'set-phase' }); // --force bypasses ONLY this
        appendRunIntentFreeze(p, intentHash); // idempotent at the same hash — after every check passed
      }
      if (phase === 'execute') {
        enforceGoalsSplitBrainGuard(p, state, 'set-phase');
        enforceGateReview('plan', p, flags, state, { op: 'set-phase' });
      }
      writeState(p, setPhase(state, phase));
      out({ phase });
      break;
    }
    case 'set-status': {
      const p = need(flags, 'state');
      const status = need(flags, 'status');
      if (!VALID_STATUS.includes(status)) {
        die(`invalid --status '${status}' — expected one of: ${VALID_STATUS.join(', ')}`);
      }
      writeState(p, setStatus(loadForWrite(p), status));
      out({ status });
      break;
    }
    // Parallel-planning: assemble subsystem fragments → canonical plan.index.json + plan.md.
    // The LLM drafters return fragments only; deterministic JS (lib/plan-merge.mjs) owns ids,
    // waves, and codex normalisation. This is an ARTIFACT write (plain fs), NOT a CD-7 state
    // mutation — plan.index.json/plan.md are products, not bundle state. We validate BEFORE
    // writing, so an invalid merge never lands on disk.
    case 'merge-plan-fragments': {
      const fragsPath = need(flags, 'fragments');
      const outIndex = need(flags, 'out');
      // The SAME selection rule the planning fan-out advertised to the drafters (§2b): an
      // explicit --plan-md wins, else the bundle's own state.plan_path, else the conventional
      // sibling. Defaulting straight to plan.md here would write a different file from the one
      // the fan-out named, leaving the run's real plan stale forever.
      const mergeBundleDir = path.dirname(path.resolve(outIndex));
      const mergeStatePath = path.join(mergeBundleDir, 'state.yml');
      let mergeState = {};
      // An ABSENT state file is a bundle-less merge (fixtures, ad-hoc), which keeps the
      // conventional default. An entry that EXISTS but cannot be understood is a bundle whose
      // recorded plan_path we cannot see, and defaulting to plan.md there writes a different
      // file from the one the fan-out advertised — the exact divergence the shared resolver
      // exists to prevent. So it fails instead.
      //
      // lstat, not existsSync: existsSync follows symlinks and swallows errors, so a DANGLING
      // state.yml symlink — an entry that plainly exists and plainly cannot be read — would
      // report false and be treated as "no bundle at all".
      let mergeStateEntry = null;
      try {
        mergeStateEntry = fs.lstatSync(mergeStatePath);
      } catch (e) {
        if (e.code !== 'ENOENT') {
          die(`merge-plan-fragments: ${mergeStatePath} could not be examined (${e.message}) — refusing to fall back to plan.md, which may not be the plan this run owns`, 1);
        }
      }
      if (mergeStateEntry) {
        try {
          mergeState = parseState(fs.readFileSync(mergeStatePath, 'utf8'));
        } catch (e) {
          die(`merge-plan-fragments: ${mergeStatePath} exists but could not be read (${e.message}) — refusing to fall back to plan.md, which may not be the plan this run owns`, 1);
        }
        // parseState is deliberately lenient, so "it parsed" is not "it is a bundle state". An
        // empty or truncated file yields an object with no plan_path, which is indistinguishable
        // from a bundle that deliberately omitted one — and one of those two should write
        // plan.md while the other must not.
        if (!mergeState || typeof mergeState !== 'object' || Array.isArray(mergeState) || !mergeState.slug) {
          die(`merge-plan-fragments: ${mergeStatePath} is not a readable bundle state (no slug) — refusing to fall back to plan.md, which may not be the plan this run owns`, 1);
        }
        if (mergeState.plan_path !== undefined && (typeof mergeState.plan_path !== 'string' || mergeState.plan_path.trim() === '')) {
          die(`merge-plan-fragments: ${mergeStatePath} records a plan_path that is not a path (${JSON.stringify(mergeState.plan_path)})`, 1);
        }
      }
      let planMdPath;
      try {
        planMdPath = resolvePlanMdPath({ explicit: flags['plan-md'] ?? null, state: mergeState, bundleDir: mergeBundleDir });
      } catch (e) {
        die(`merge-plan-fragments: ${e.message}`, 2);
      }
      const meta = flags.meta ? JSON.parse(flags.meta) : {};
      let fragments;
      try {
        fragments = JSON.parse(readText(fragsPath));
      } catch (e) {
        die(`merge-plan-fragments: --fragments must be valid JSON (${e.message})`, 1);
      }
      const mergeLoci = comparisonLociOpts(mergeBundleDir, mergeStateEntry ? mergeState : null);
      let index;
      try {
        // schemaVersion left to mergePlanFragments' own SCHEMA_VERSION default (single source of truth).
        // Forward the parsed --meta so mergePlanFragments distils narrative {purpose,problem,solution}
        // into index.meta on the PARALLEL path (mirrors the serial renderPlanMd(index, meta) below).
        index = mergePlanFragments(fragments, { schemaVersion: meta.schemaVersion, meta, ...mergeLoci });
      } catch (e) {
        die(`merge-plan-fragments: ${e.message}`, 1);
      }
      const errors = validatePlanIndex(index, mergeLoci);
      if (errors.length) {
        die(`merge-plan-fragments: produced an invalid index:\n  - ${errors.join('\n  - ')}`, 1);
      }
      const warnings = analyzePlanSerialization(index.tasks, mergeLoci);
      for (const w of warnings) {
        process.stderr.write(`WARN: ${w.message}\n`);
      }
      const planMd = renderPlanMd(index, meta);
      // Stamp plan_hash = sha256 of plan.md (mirrors the index-staleness doctor check's source).
      index.plan_hash = `sha256:${createHash('sha256').update(planMd).digest('hex')}`;
      index.generated_at = flags['generated-at'] ?? new Date().toISOString();
      fs.writeFileSync(planMdPath, planMd);
      fs.writeFileSync(outIndex, JSON.stringify(index, null, 2) + '\n');
      out({
        tasks: index.tasks.length,
        waves: new Set(index.tasks.map((t) => t.wave)).size,
        plan_index: outIndex,
        plan_md: planMdPath,
        plan_hash: index.plan_hash,
        ...(warnings.length ? { warnings } : {}),
      });
      break;
    }
    // Standalone strict validator for an existing plan.index.json (CI / manual / pre-execute gate).
    case 'validate-plan-index': {
      const p = need(flags, 'plan-index');
      let index;
      try {
        index = JSON.parse(readText(p));
      } catch (e) {
        die(`validate-plan-index: ${p} is not valid JSON (${e.message})`, 1);
      }
      const validateLoci = comparisonLociOpts(path.dirname(path.resolve(p)));
      const errors = validatePlanIndex(index, validateLoci);
      if (errors.length) {
        for (const e of errors) process.stderr.write(`  - ${e}\n`);
        die(`validate-plan-index: ${errors.length} error(s) in ${p}`, 1);
      }
      const warnings = analyzePlanSerialization(index.tasks, validateLoci);
      for (const w of warnings) {
        process.stderr.write(`WARN: ${w.message}\n`);
      }
      out({
        valid: true,
        tasks: Array.isArray(index.tasks) ? index.tasks.length : 0,
        path: p,
        ...(warnings.length ? { warnings } : {}),
      });
      break;
    }
    case 'reindex-plan': {
      // Restamp plan.index.json plan_hash from the current plan.md sha256 — the one
      // derived field the doctor's index-staleness check compares. mp load-plan stamps
      // it once at load time; a plan.md amended afterwards (e.g. planning-time task
      // amendments) leaves it stale. Surgical: the hash line is replaced in the raw
      // bytes so the rest of the file keeps its original formatting; nothing else in
      // the index is touched. Bundles with a sibling state.yml also get a
      // plan_reindexed audit event (old -> new hash).
      const idxPath = flags['plan-index'] ?? storedPlanIndexPath(flags);
      let raw;
      try {
        raw = readText(idxPath);
      } catch (e) {
        die(`reindex-plan: cannot read ${idxPath} (${e.message})`, 1);
      }
      let index;
      try {
        index = JSON.parse(raw);
      } catch (e) {
        die(`reindex-plan: ${idxPath} is not valid JSON (${e.message})`, 1);
      }
      if (typeof index.plan_hash !== 'string' || !index.plan_hash) {
        die(`reindex-plan: ${idxPath} carries no plan_hash field — this verb restamps an existing stamp, it does not create one (re-run mp load-plan to build a fresh index)`, 1);
      }
      const planPath = flags.plan ?? path.join(path.dirname(idxPath), 'plan.md');
      let planBytes;
      try {
        planBytes = fs.readFileSync(planPath);
      } catch (e) {
        die(`reindex-plan: cannot read plan ${planPath} (${e.message})`, 1);
      }
      const newHash = 'sha256:' + createHash('sha256').update(planBytes).digest('hex');
      const oldHash = index.plan_hash;
      if (oldHash === newHash) {
        out({ reindex_plan: 'idempotent', plan_hash: newHash, path: idxPath });
        break;
      }
      if (!/"plan_hash"\s*:\s*"sha256:[0-9a-f]+"/.test(raw)) {
        die(`reindex-plan: ${idxPath} plan_hash line not found in raw text — refusing a blind rewrite`, 1);
      }
      const updated = raw.replace(/("plan_hash"\s*:\s*")sha256:[0-9a-f]+(")/, `$1${newHash}$2`);
      try {
        JSON.parse(updated); // structural sanity before the write
      } catch (e) {
        die(`reindex-plan: restamp produced invalid JSON (${e.message})`, 1);
      }
      fs.writeFileSync(idxPath, updated);
      const statePath = path.join(path.dirname(idxPath), 'state.yml');
      if (fs.existsSync(statePath)) {
        appendEvent(statePath, {
          type: 'plan_reindexed',
          ts: flags.ts ?? new Date().toISOString(),
          data: { old_plan_hash: oldHash, new_plan_hash: newHash, plan: path.basename(planPath) },
          summary: `plan.index.json plan_hash restamped from ${path.basename(planPath)}`,
        });
      }
      out({ reindex_plan: 'restamped', old_plan_hash: oldHash, new_plan_hash: newHash, path: idxPath });
      break;
    }
    case 'set-worktree-disposition': {
      const p = need(flags, 'state');
      const disposition = need(flags, 'disposition');
      if (!VALID_WORKTREE_DISPOSITION.includes(disposition)) {
        die(`invalid --disposition '${disposition}' — expected one of: ${VALID_WORKTREE_DISPOSITION.join(', ')}`);
      }
      writeState(p, setWorktreeDisposition(loadForWrite(p), disposition));
      out({ worktree_disposition: disposition });
      break;
    }
    case 'rebase-paths': {
      // CD-7-compliant writer for the bundle's absolute path fields (spec_path / plan_path /
      // plan_index_path / worktree) after a repo relocation. The ONLY writer for these fields besides
      // `seed`; the hand-edit the 2026-06-22 user-owned workstream used was a CD-7 violation. Pure
      // transform lives in lib/bundle.mjs `rebasePaths`; bin does the load/validate/write + reports
      // the per-field count so the operator can confirm the rebased fields. Re-runnable: a second
      // rebase against the already-rebased state is a no-op (the `from` prefix no longer matches).
      const p = need(flags, 'state');
      const fromRoot = flags.from ?? null;
      const toRoot = flags.to ?? null;
      const base = flags.base ?? null;
      if (!base && (fromRoot == null || toRoot == null)) {
        die('rebase-paths: pass --from=<root> --to=<root> (repo relocation) or --base=<root> (absolutize relative path fields)');
      }
      let st;
      try {
        st = rebasePaths(loadForWrite(p), fromRoot, toRoot, { base });
      } catch (e) {
        die(e.message, 1);
      }
      writeState(p, st);
      out({ rebased: st._rebased ?? 0, from: fromRoot, to: toRoot, base });
      break;
    }
    case 'worktree': {
      // The worktree-lifecycle subcommands (Phase 1). All decidable logic is the PURE lib/worktree.mjs
      // core; bin only does fs (readdir/read) + state writes. git (`worktree add|repair|remove|prune`)
      // stays in the SHELL (CD-7): `plan`/`reconcile` EMIT a plan the shell executes; `record` persists
      // the confirmed outcome. Sub-dispatch on the first positional.
      const sub = positional[0];
      switch (sub) {
        case 'plan': {
          // Create-or-reuse decision at kickoff (READ-ONLY: the shell runs the emitted gitArgs, then
          // records via `worktree record`). slug/existing come from --state when given, else flags.
          const repoRoot = need(flags, 'repo-root');
          let slug = flags.slug;
          let existing = flags.existing ?? null;
          if (flags.state) {
            const st = loadForWrite(flags.state);
            slug = slug ?? st.slug;
            if (existing == null) existing = st.worktree ?? null;
          }
          if (!slug) die('worktree plan: --slug (or --state carrying a slug) is required', 1);
          let plan;
          try {
            plan = planWorktreeCreate({
              slug,
              repoRoot,
              branch: typeof flags.branch === 'string' ? flags.branch : undefined,
              existing,
              branchExists: !!flags['branch-exists'],
              // The crash-window idempotency signal (Codex P1): the shell sets --worktree-registered when
              // the canonical WT path already appears in `git worktree list` (a crash between `worktree
              // add` and `worktree record` left a live worktree with no state.worktree). Then plan = reuse,
              // not a doomed second `worktree add` on the already-present dir.
              registered: !!flags['worktree-registered'],
            });
          } catch (e) {
            die(e.message, 1);
          }
          out(plan);
          break;
        }
        case 'record': {
          // Persist the confirmed outcome (WRITE). Three (composable) modes:
          //   --worktree=PATH                         record the owned worktree path.
          //   --disposition=D                         record an EXPLICIT lifecycle value, NORMALIZED
          //                                           (legacy 'missing' → removed_after_merge; unknown dies).
          //   --choice=C [--removal-confirmed]        record the CRASH-SAFE teardown disposition computed by
          //                                           lib/worktree.dispositionAfterTeardown(choice, confirmed)
          //                                           — merge/discard flip to removed_after_merge ONLY when the
          //                                           shell confirmed the git removal; an unconfirmed teardown
          //                                           stays `active` (reaped on the next reconcile), never the
          //                                           phantom `missing`. This is the §2c teardown's writer:
          //                                           the decision stays in lib (CD-7), invoked through mp, not
          //                                           reconstructed in orchestrator prose.
          // --disposition and --choice both write the disposition field, so they are mutually exclusive.
          const p = need(flags, 'state');
          const hasWt = flags.worktree !== undefined;
          const hasDisp = flags.disposition !== undefined;
          const hasChoice = flags.choice !== undefined;
          if (!hasWt && !hasDisp && !hasChoice) {
            die('worktree record: provide at least one of --worktree, --disposition, or --choice', 1);
          }
          if (hasDisp && hasChoice) {
            die('worktree record: --disposition and --choice are mutually exclusive (both set the disposition)', 1);
          }
          let st = loadForWrite(p);
          if (hasWt) st = setWorktree(st, flags.worktree);
          if (hasDisp) {
            const norm = normalizeDisposition(flags.disposition);
            if (norm === null) {
              die(
                `worktree record: invalid --disposition '${flags.disposition}' — expected one of: ${VALID_WORKTREE_DISPOSITION.join(', ')} (legacy 'missing' is accepted and normalized)`,
                1
              );
            }
            st = setWorktreeDisposition(st, norm);
          }
          if (hasChoice) {
            const disp = dispositionAfterTeardown(flags.choice, !!flags['removal-confirmed']);
            if (disp === null) {
              die(
                `worktree record: unknown --choice '${flags.choice}' — expected one of: ${BRANCH_CHOICES.join(', ')}`,
                1
              );
            }
            st = setWorktreeDisposition(st, disp);
          }
          writeState(p, st);
          out({ worktree: st.worktree ?? null, worktree_disposition: st.worktree_disposition ?? null });
          break;
        }
        case 'reconcile': {
          // The global orphan sweep (READ-ONLY: emits {actions, findings}). bin fs-collects the disk
          // dirs + bundle records; the shell passes git's `worktree list --porcelain` and the absolute
          // common git dir in (git stays in the shell). The shell then runs git repair/remove/prune for
          // each action and `worktree record` for normalize. Re-runnable (no side effects).
          const repoRoot = need(flags, 'repo-root');
          const repoGitDir = typeof flags['repo-git-dir'] === 'string' && flags['repo-git-dir'].trim()
            ? flags['repo-git-dir'].trim()
            : path.join(repoRoot, '.git');
          // Canonicalize the admin dir so classifyWorktrees can match an OUR-repo worktree reached
          // through a symlink / NFS alias (realpath is an fs read — bin's boundary, not git). MUST stay
          // NULL when it can't resolve — NOT a lexical fallback — so a canonical mismatch we couldn't fully
          // prove can never trigger a foreign `remove` (the Codex Round-2 BLOCKER); classifyWorktrees
          // downgrades such a stray to `manual`.
          let repoGitDirCanonical = null;
          try {
            repoGitDirCanonical = fs.realpathSync.native(repoGitDir);
          } catch {
            /* unresolvable — leave NULL so remove can never fire on a canonical mismatch */
          }
          const gitList = parseWorktreeList(typeof flags['worktree-list'] === 'string' ? flags['worktree-list'] : '');
          out(
            classifyWorktrees({
              repoGitDir,
              repoGitDirCanonical,
              gitList,
              diskDirs: collectDiskDirs(repoRoot),
              bundleRecords: collectBundleRecords(repoRoot),
            })
          );
          break;
        }
        default:
          die(`unknown worktree subcommand '${sub ?? ''}' — expected: plan | record | reconcile`, 1);
      }
      break;
    }
    case 'set-review-config':
    case 'set-codex-config': { // hidden back-compat alias for the pre-rename command name
      const p = need(flags, 'state');
      // --review arms/disarms the adversary review → state.review.adversary (the key BOTH the
      // per-wave dispatch path and the finish-step gate read). --routing is the LEGACY per-task dispatch default (state.codex.routing,
      // still read by prepare-wave for in-flight bundles); new bundles never write it.
      const hasRouting = flags.routing !== undefined;
      const hasReview = flags.review !== undefined;
      if (!hasRouting && !hasReview) {
        die('set-review-config: provide at least one of --routing or --review', 1);
      }
      if (hasRouting && !VALID_CODEX_ROUTING.includes(flags.routing)) {
        die(`invalid --routing '${flags.routing}' — expected one of: ${VALID_CODEX_ROUTING.join(', ')}`);
      }
      let state = loadForWrite(p);
      const result = {};
      if (hasRouting) {
        state = setCodexConfig(state, { routing: flags.routing });
        result.routing = flags.routing;
      }
      if (hasReview) {
        // --review=true|on enables; --review=false|off disables; bare --review (=== true) enables.
        // Normalize to the BOOLEAN the dispatch path compares against (adversary === true).
        if (!['true', 'on', 'false', 'off'].includes(String(flags.review))) {
          die(`invalid --review '${flags.review}' — expected one of: true, false, on, off`);
        }
        const armed = flags.review === true || flags.review === 'true' || flags.review === 'on';
        state = setReviewConfig(state, { adversary: armed });
        result.adversary = armed;
      }
      writeState(p, state);
      out({ review: result });
      break;
    }
    case 'set-render-config': {
      // Per-bundle render toggle mirroring set-review-config: --images=on|off arms/disarms image/diagram
      // render artifacts via state.render.images (the key the shell's plan->execute image step reads).
      // Enum-validated at the bin boundary; merge-updated through setRenderConfig so other render facets
      // survive; reversible via the SAME verb (no CD-7 hand-edit).
      const p = need(flags, 'state');
      if (flags.images === undefined) {
        die('set-render-config: provide --images=on|off', 1);
      }
      if (!['on', 'off'].includes(String(flags.images))) {
        die(`invalid --images '${flags.images}' — expected on or off`);
      }
      let state = loadForWrite(p);
      state = setRenderConfig(state, { images: String(flags.images) });
      writeState(p, state);
      out({ render: { images: String(flags.images) } });
      break;
    }
    case 'finish-status': {
      // The §2 finish-flow snapshot (READ-ONLY): the `complete` handler sequences on this. bin stays
      // fs/compute-only — the SHELL runs git and passes its output as flags (the verify-scope pattern):
      //   --head=<git rev-parse HEAD>           current commit, for the verified-at-SHA skip
      //   --porcelain=<git status --porcelain>  raw, for task-scope-vs-unrelated dirt classification
      //   --branches=<git branch ...>           raw (one name/line), for base detection (main|master)
      // Run-repository git flags are OPTIONAL. Other repository facts are read through the
      // same helper as branch_finish; unavailable facts are explicit, not a false all-clear.
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      const dir = path.dirname(p);
      const head = typeof flags.head === 'string' && flags.head.trim() ? flags.head.trim() : null;
      const taskFiles = (Array.isArray(state.tasks) ? state.tasks : []).flatMap((t) =>
        Array.isArray(t.files) ? t.files : []
      );
      const dirt = classifyDirt(typeof flags.porcelain === 'string' ? flags.porcelain : '', taskFiles);
      const base = detectBase(typeof flags.branches === 'string' ? flags.branches : '');
      let loci = [], lociError = null;
      try {
        const MAIN = path.resolve(dir, '../../..');
        const slug = state.slug ?? path.basename(dir);
        const WT = state.worktree ?? worktreePathFor(MAIN, slug);
        loci = finishLocusFacts(state, { MAIN, WT, slug }, readEventsSafe(dir));
      } catch (e) { loci = null; lociError = e.message; }
      const retroPresent = fs.existsSync(path.join(dir, 'retro.md'));
      const verifiedSha = state.verified_sha ?? null;
      // The branch_finish RE-ENTRY shortcut: a retirement disposition means the gate already resolved
      // AND executed in a prior turn (a compaction landed between resolve and the archive-LAST step), so
      // the §2c handler jumps straight to archive instead of re-opening the gate (the double-prompt gap).
      const worktreeDisposition = state.worktree_disposition ?? null;
      // verify_commands lives in plan.index.json (the exec projection bundle.mjs drops from state.tasks).
      // Prefer the bundle's recorded plan_index_path, else the conventional sibling. SOFT read: an
      // absent/invalid index → [] (the shell falls back to verification-before-completion's IDENTIFY
      // step), never a hard die — finish-status must stay queryable on a partially-built bundle.
      const planIndexPath =
        typeof state.plan_index_path === 'string' && state.plan_index_path
          ? state.plan_index_path
          : path.join(dir, 'plan.index.json');
      let verifyCommands = [];
      try {
        verifyCommands = collectVerifyCommands(JSON.parse(fs.readFileSync(planIndexPath, 'utf8')));
      } catch {
        /* no/invalid plan.index.json — fall back to the skill's IDENTIFY step */
      }
      // adversary_review: whether the §2c whole-branch finish-gate review is ARMED. Reads the new
      // state.review.adversary key, falling back to the legacy state.codex.review for in-flight
      // bundles, with the EXACT dispatch/prepare-wave predicate (raw === true|'on'|'true') so the gate
      // and the wave workflow agree on what "review is on" means from one config field.
      const rawReview = state.review?.adversary ?? state.codex?.review;
      const adversaryReview = rawReview === true || rawReview === 'on' || rawReview === 'true';
      out({
        loci,
        ...(lociError ? { loci_error: lociError } : {}),
        task_scope_dirty: dirt.taskScopeDirty,
        unrelated_dirty: dirt.unrelatedDirty,
        task_scope_paths: dirt.taskScopePaths,
        unrelated_paths: dirt.unrelatedPaths,
        base,
        retro_present: retroPresent,
        head_sha: head,
        verified_sha: verifiedSha,
        verified: isVerified(verifiedSha, head),
        verify_commands: verifyCommands,
        worktree_disposition: worktreeDisposition,
        adversary_review: adversaryReview,
        dispositions: Object.fromEntries(BRANCH_CHOICES.map((c) => [c, dispositionForChoice(c)])),
      });
      break;
    }
    case 'pr-summary': {
      // Open-PR awareness for the report verbs (status / next / clean) + the branch_finish gate label.
      // bin stays fs/compute-only: the SHELL runs `gh pr list --head <branch> --state open --json
      // number,title,mergeable,url` (best-effort, `2>/dev/null`) and passes the JSON in via --gh-json.
      // An absent/unauthed gh, no remote, or a non-GitHub origin → '' → { hasPr:false }. Pure transform,
      // REPORT-ONLY (never triggers a merge), no state write.
      out(summarizePr(typeof flags['gh-json'] === 'string' ? flags['gh-json'] : ''));
      break;
    }
    case 'adversary-review-status':
    case 'codex-review-status': { // hidden back-compat alias for the pre-rename command name
      // READ-ONLY: does a durable whole-branch review record exist at a given HEAD? The §2c
      // finish-gate's step-7 guard calls this on (re-)entry — a present record for the current HEAD
      // means the review already ran at this exact tree, so skip the network-bound re-run AND rehydrate
      // the findings digest into the re-rendered gate AUQ. The `adversary_review` event is written BEFORE
      // `open-gate`, so a death in between still skips on resume (closes the P2 durability window). bin
      // owns the fs read; lib/reentry-guard.mjs scans the text purely (matching both the new and
      // legacy event families). Absent events.jsonl == no review yet → { present:false }.
      const p = need(flags, 'state');
      const sha = String(need(flags, 'sha'));
      const eventsPath = path.join(path.dirname(p), 'events.jsonl');
      let text = '';
      try {
        text = fs.readFileSync(eventsPath, 'utf8');
      } catch (e) {
        // ENOENT == no events yet → the pure helper returns { present:false } for ''. Any OTHER
        // error (EACCES, EISDIR, I/O) must fail loud, not silently masquerade as "no review yet" —
        // a swallowed read error would falsely re-run the network gate (or worse, look "skipped").
        if (e.code !== 'ENOENT') die(`adversary-review-status: events.jsonl unreadable: ${e.message}`, 1);
      }
      const { present, digest, count, base } = selectReentry(text, { kind: 'head-sha', key: sha });
      out({ present, digest, count, base });
      break;
    }
    case 'record-verification': {
      // Persist the verified-at-SHA marker after the finish-flow verification suite passes (the shell
      // passes the HEAD it just verified + cited). A re-entry of the complete handler at unchanged HEAD
      // then skips re-running it (isVerified). CD-7 write via the bundle.mjs setter; bin enum-free
      // (a sha is free-form — serializeState round-trips any key/value).
      const p = need(flags, 'state');
      const sha = String(need(flags, 'sha'));
      writeState(p, setVerifiedSha(loadForWrite(p), sha));
      out({ verified_sha: sha });
      break;
    }
    case 'record-gate-review': {
      // CD-7 write (events.jsonl): record the cross-vendor adversarial review of a spec/plan gate's
      // CURRENT artifacts so the guard (enforceGateReview) lets the transition proceed. Artifacts + hash
      // come from the SAME resolver the guard uses — bin owns them; the shell never passes a hash, so a
      // record and its guard can never disagree about what was reviewed. --status=done REQUIRES a
      // structured --receipt that echoes THIS hash + artifact set and carries real lane provenance
      // (validateGateReceipt); --status=skipped (degraded lane, fail-soft) REQUIRES a non-empty --reason
      // AND a readable, non-empty --digest-file — evidence the operator looked, not a bare bypass.
      const p = need(flags, 'state');
      const gate = String(need(flags, 'gate'));
      if (gate !== 'spec' && gate !== 'plan') {
        die(`record-gate-review: --gate must be 'spec' or 'plan' (got ${JSON.stringify(gate)})`, 1);
      }
      const status = flags.status === undefined ? 'done' : String(flags.status);
      if (status !== 'done' && status !== 'skipped' && status !== 'not-needed') {
        die(`record-gate-review: --status must be 'done', 'skipped', or 'not-needed' (got ${JSON.stringify(status)})`, 1);
      }
      const state = loadForWrite(p);
      const descriptors = resolveGateArtifacts({ gate, statePath: p, state, flags, op: 'record' });
      const hash = computeGateHash(descriptors);
      const artifacts = descriptors.map((d) => d.relName);
      const { done: [doneType], skipped: [skipType], notNeeded: [notNeededType] } = reentryEventTypes('artifact-hash', gate);
      if (status === 'not-needed') {
        // Fleet risk-sizing. No receipt, digest, or reviewer — and never a substitute
        // for a broken reviewer (that remains --status=skipped with evidence).
        let discovery;
        try {
          discovery = assertConfiguredDispatchMap({ host: cliDispatchHost(flags) });
        } catch (e) {
          die(`record-gate-review: ${e.message}`, 1);
        }
        const reason = flags.reason === undefined ? '' : String(flags.reason);
        if (!reason.trim()) die('record-gate-review: --reason must be non-empty for --status=not-needed', 1);
        let specIdentity = null;
        if (gate === 'spec') {
          specIdentity = buildIntentIdentity({ statePath: p, skillRoot: resolveInstalledSkillRoot(flags, p) });
          if (!specIdentity.ok) {
            die(`record-gate-review: the spec-review checkpoint cannot establish the run's intent identity — ${specIdentity.reason}`, 1);
          }
        }
        const data = {
          gate,
          hash,
          artifacts,
          reason: reason.trim(),
          policy_source: discovery.path ?? 'configured',
          ...(specIdentity?.family === 'schema_backed' ? { identity: specIdentity.identity } : {}),
        };
        let summary;
        if (flags.summary !== undefined) {
          summary = String(flags.summary);
          if (REVIEW_SUMMARY_AUDIT_RE.test(summary)) {
            die('record-gate-review: --summary on --status=not-needed must not claim an adversary/codex review (use hyphenated wording)', 1);
          }
        } else {
          summary = sanitizeNotNeededSummary(`${gate} adversary-review not needed (risk-sized) — ${reason.trim()}`);
        }
        const record = {
          type: notNeededType,
          ts: flags.ts ?? new Date().toISOString(),
          data,
          summary,
        };
        let eventsPath;
        try {
          eventsPath = appendEvent(p, record);
        } catch (e) {
          die(e.message, 1);
        }
        out({ recorded: record.type, gate, status, hash, path: eventsPath });
        break;
      }
      const data = { hash };
      // --count: findings tally — when given it must be a non-negative integer.
      if (flags.count !== undefined) {
        const n = Number(flags.count);
        if (!Number.isInteger(n) || n < 0) {
          die(`record-gate-review: --count must be a non-negative integer (got ${JSON.stringify(flags.count)})`, 1);
        }
        data.count = n;
      }
      let note;
      if (status === 'done') {
        // --review-json: assemble the receipt directly from a native review result file so
        // the caller does not hand-transcribe review provenance. The fields live per-reviewer inside
        // reviewers[] — NOT at the top level — which is exactly the shape that has been mis-inspected
        // into a false "this lane emits no provenance" conclusion and an unnecessary --status=skipped.
        // The digest still comes from the operator (--digest-file): the receipt records that a human
        // adjudicated the findings, which no amount of reviewer output can attest to on its own.
        if (flags.receipt === undefined && flags['review-json'] !== undefined) {
          const reviewPath = String(flags['review-json']);
          let reviewText;
          try {
            reviewText = fs.readFileSync(reviewPath, 'utf8');
          } catch (e) {
            die(`record-gate-review: --review-json file unreadable: ${e.message}`, 1);
          }
          // Review output may carry a non-JSON preamble line; start at the first brace.
          const brace = reviewText.indexOf('{');
          let review;
          try {
            review = JSON.parse(brace >= 0 ? reviewText.slice(brace) : reviewText);
          } catch (e) {
            die(`record-gate-review: --review-json is not valid JSON (${e.message})`, 1);
          }
          const extracted = extractReviewJsonProvenance(review);
          if (extracted.error) die(extracted.error, 1);
          const r = extracted.reviewer;
          // Staleness guard. The review result records WHICH files it read but not what they hashed to,
          // so nothing in it proves the review saw the content we are about to bind it to. Without this
          // check --review-json would cheerfully certify a review of the PREVIOUS artifacts against the
          // CURRENT hash — defeating the hash binding it is supposed to satisfy. mtime is not a content
          // hash, but it fails closed on the failure mode that actually occurs: artifacts amended in
          // response to the review's own findings, after the review ran.
          // native review output carries no timestamp field of its own (top level or per-reviewer),
          // so the result file's own mtime — written when the review completed — is the review time. Fail
          // closed if even that is unavailable rather than skipping the check: a guard that silently
          // no-ops when it cannot evaluate is worse than no guard, because it reads as having passed.
          let reviewTs = Date.parse(r.ts ?? review.ts ?? '');
          if (!Number.isFinite(reviewTs)) {
            try {
              reviewTs = fs.statSync(reviewPath).mtimeMs;
            } catch (e) {
              die(`record-gate-review: cannot determine when --review-json was produced (${e.message})`, 1);
            }
          }
          for (const d of descriptors) {
            let st;
            try {
              st = fs.statSync(d.absPath);
            } catch (e) {
              die(`record-gate-review: cannot stat gate artifact ${d.relName} (${e.message})`, 1);
            }
            if (st.mtimeMs > reviewTs) {
              die(
                `record-gate-review: --review-json is stale — ${d.relName} was modified after the review ran ` +
                  `(artifact mtime ${new Date(st.mtimeMs).toISOString()} > review ${new Date(reviewTs).toISOString()}). ` +
                  'The review did not see the content this receipt would bind. Re-run the adversary lane over ' +
                  'the current artifacts, or record --status=skipped with a --reason explaining the override.',
                1,
              );
            }
          }
          const digestPath = String(need(flags, 'digest-file'));
          let digestText;
          try {
            digestText = fs.readFileSync(digestPath, 'utf8');
          } catch (e) {
            die(`record-gate-review: --digest-file unreadable: ${e.message}`, 1);
          }
          if (!digestText.trim()) die('record-gate-review: --digest-file must be non-empty', 1);
          flags.receipt = JSON.stringify({
            status: 'done',
            gate,
            hash,
            artifacts,
            dispatch_id: r.dispatch_id,
            provider: r.provider,
            model: r.model,
            output_tokens: r.output_tokens ?? r.completion_tokens,
            ts: r.ts ?? review.ts ?? new Date().toISOString(),
            digest: digestText.trim(),
          });
        }
        // Structured receipt binding. --receipt is inline JSON (value starts with '{') or a path to a
        // JSON file (shell-safe, like --digest-file). It must validate against the hash + artifacts above.
        const receiptRaw = String(need(flags, 'receipt'));
        let receiptText;
        if (receiptRaw.trimStart().startsWith('{')) {
          receiptText = receiptRaw;
        } else {
          try {
            receiptText = fs.readFileSync(receiptRaw, 'utf8');
          } catch (e) {
            die(`record-gate-review: --receipt file unreadable: ${e.message}`, 1);
          }
        }
        let receipt;
        try {
          receipt = JSON.parse(receiptText);
        } catch (e) {
          die(`record-gate-review: --receipt is not valid JSON (${e.message})`, 1);
        }
        const v = validateGateReceipt(receipt, { gate, hash, artifacts });
        if (!v.ok) die(`record-gate-review: receipt rejected — ${v.error}`, 1);
        data.receipt = {
          dispatch_id: v.normalized.dispatch_id,
          provider: v.normalized.provider,
          model: v.normalized.model,
          output_tokens: v.normalized.output_tokens,
          ts: v.normalized.ts,
        };
        if (v.normalized.base) data.base = v.normalized.base;
        else if (flags.base !== undefined) data.base = String(flags.base);
        // The spec-review checkpoint's identity binding (§5.5, task 56): on a
        // SCHEMA-BACKED bundle the recorded review is evidence about the run state it
        // judged under, and the receipt must name that state itself — the identity
        // tuple echoed verbatim from the brief, per-section coverage over the frozen
        // snapshot's checked set, and the artifact binding is the hash this very verb
        // already demanded the receipt echo. Validated HERE at record time against the
        // bundle's own derivations (never caller-asserted), then WRITTEN on the event
        // so the guard re-verifies the same binding at the transition. A LEGACY bundle
        // reports its absence explicitly and keeps its historical shape.
        if (gate === 'spec') {
          const specIdentity = buildIntentIdentity({ statePath: p, skillRoot: resolveInstalledSkillRoot(flags, p) });
          if (!specIdentity.ok) {
            die(`record-gate-review: the spec-review checkpoint cannot establish the run's intent identity — ${specIdentity.reason}`, 1);
          }
          if (specIdentity.family === 'schema_backed') {
            const coverage = receipt.sections !== undefined ? receipt.sections : {};
            const specCheck = verifyCheckpointEvidence({
              checkpoint: 'spec_review',
              receipt: { ...receipt, hash },
              current: specIdentity,
              checkedSections: undefined,
            });
            if (!specCheck.ok) {
              die(`record-gate-review: receipt refused at the spec-review checkpoint — [${specCheck.status}] ${specCheck.reason}`, 1);
            }
            data.intent_identity = specCheck.normalized?.intent_identity ?? specIdentity.identity;
            data.sections = specCheck.normalized?.sections ?? coverage;
          }
        }
        note = v.normalized.digest; // selectReentry surfaces note as the findings digest
      } else {
        // skipped — degraded lane. Evidence required: non-empty reason AND a readable, non-empty digest.
        const reason = String(need(flags, 'reason'));
        if (!reason.trim()) die('record-gate-review: --reason must be non-empty for --status=skipped', 1);
        const digestPath = String(need(flags, 'digest-file'));
        let digestText;
        try {
          digestText = fs.readFileSync(digestPath, 'utf8');
        } catch (e) {
          die(`record-gate-review: --digest-file unreadable: ${e.message}`, 1);
        }
        if (!digestText.trim()) {
          die(`record-gate-review: --digest-file is empty (${digestPath}) — record the degraded-lane evidence`, 1);
        }
        data.reason = reason;
        if (flags.base !== undefined) data.base = String(flags.base);
        note = digestText;
      }
      // --summary is the audit-scanned signal channel (the session audit counts \b(codex|adversary)\s+
      // review\b) — default to that literal phrasing for parity with the finish-gate summary.
      const record = {
        type: status === 'done' ? doneType : skipType,
        ts: flags.ts ?? new Date().toISOString(),
        data,
        note,
        summary:
          flags.summary !== undefined
            ? String(flags.summary)
            : status === 'done'
              ? `${gate} adversary review complete${data.count !== undefined ? ` — ${data.count} findings` : ''}`
              : `${gate} adversary review skipped (degraded) — ${data.reason}`,
      };
      let eventsPath;
      try {
        eventsPath = appendEvent(p, record);
      } catch (e) {
        die(e.message, 1);
      }
      out({ recorded: record.type, gate, status, hash, path: eventsPath });
      break;
    }
    case 'gate-review-status': {
      // READ-ONLY: is a spec/plan gate review recorded for the CURRENT artifacts? The shell calls this
      // to decide whether it must run the review before a transition; enforceGateReview enforces it
      // independently at the transition itself. Absent events.jsonl == no review yet → { present:false }.
      const p = need(flags, 'state');
      const gate = String(need(flags, 'gate'));
      if (gate !== 'spec' && gate !== 'plan') {
        die(`gate-review-status: --gate must be 'spec' or 'plan' (got ${JSON.stringify(gate)})`, 1);
      }
      const state = loadForWrite(p);
      const descriptors = resolveGateArtifacts({ gate, statePath: p, state, flags, op: 'gate-hash' });
      const hash = computeGateHash(descriptors);
      const eventsPath = path.join(path.dirname(p), 'events.jsonl');
      let text = '';
      try {
        text = fs.readFileSync(eventsPath, 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') die(`gate-review-status: events.jsonl unreadable: ${e.message}`, 1);
      }
      out({ gate, hash, artifacts: descriptors.map((d) => d.relName), ...selectReentry(text, { kind: 'artifact-hash', gate, key: hash }) });
      break;
    }
    case 'gate-hash': {
      // READ-ONLY: compute the gate hash + the relative artifact names for the CURRENT artifacts. The
      // caller (the masterplan shell, or a test) runs this to learn the exact { hash, artifacts } to echo
      // back into a --receipt for record-gate-review. Same resolver as enforce/record, so the values
      // match what the guard will demand.
      const p = need(flags, 'state');
      const gate = String(need(flags, 'gate'));
      if (gate !== 'spec' && gate !== 'plan') {
        die(`gate-hash: --gate must be 'spec' or 'plan' (got ${JSON.stringify(gate)})`, 1);
      }
      const state = loadForWrite(p);
      const descriptors = resolveGateArtifacts({ gate, statePath: p, state, flags, op: 'gate-hash' });
      const hash = computeGateHash(descriptors);
      out({ gate, hash, artifacts: descriptors.map((d) => d.relName) });
      break;
    }

    // ---- GitHub coordination subcommands (§7.3) ----
    // These subcommands wrap lib/github-coord.mjs logic and coordination state writes. ALL are fs-only:
    // no git, no gh. The shell supplies gh JSON on stdin (exactly like pr-summary). State reads/writes
    // go through loadForWrite/writeState; set-coord and update-issue-map are the CD-7 writers for
    // coordination state (via setCoordination → writeState). Read-only subcommands never write state.

    case 'set-coord': {
      // CD-7 write: per-key merge of coordination fields onto state.coordination.
      // --base-sha and --mark-published both require --wave (they address a per-wave slot).
      // Scalar fields (contract-ref, integration-branch, local-run-branch, mode) are applied
      // without --wave. base_sha_by_wave and published_waves are merged against existing values
      // (not overwritten wholesale) so idempotent re-runs are safe.
      const p = need(flags, 'state');
      const state = loadForWrite(p);

      // Guard: --base-sha / --mark-published require --wave
      const hasBaseSha = flags['base-sha'] !== undefined;
      const hasMarkPublished = flags['mark-published'] !== undefined && flags['mark-published'] !== false;
      const hasWave = flags.wave !== undefined;
      if ((hasBaseSha || hasMarkPublished) && !hasWave) {
        die('set-coord: --base-sha and --mark-published require --wave', 1);
      }

      const wave = hasWave ? coerceId(flags.wave) : undefined;
      const existing = state.coordination && typeof state.coordination === 'object' ? state.coordination : {};

      const patch = {};
      if (flags.mode !== undefined) patch.mode = flags.mode;
      if (flags['contract-ref'] !== undefined) patch.contract_ref = flags['contract-ref'];
      if (flags['integration-branch'] !== undefined) patch.integration_branch = flags['integration-branch'];
      if (flags['local-run-branch'] !== undefined) patch.local_run_branch = flags['local-run-branch'];

      // --bootstrap: derive {contract_ref, integration_branch} from state.slug + the bundle's
      // plan_hash (§7.1 publish default-enable). Idempotent + all-or-nothing:
      //   - no-op if BOTH refs are already set (explicit flags or a prior bootstrap),
      //   - refuse a partial provision when plan_hash is absent (computeCoordDefaults → contract_ref
      //     null): a contract ref needs a plan hash to be resumable, so we pin NEITHER ref and let the
      //     publish preflight's `coord-status --fail-if-unconfigured` fail loud instead.
      // Explicit --contract-ref / --integration-branch still win (they're applied above; bootstrap
      // only fills a key the caller didn't set and the state doesn't already carry).
      if (flags.bootstrap !== undefined && flags.bootstrap !== false) {
        const bothSet = existing.contract_ref && existing.integration_branch;
        if (!bothSet) {
          // Soft-read plan_hash from the bundle's plan.index.json (sibling of state.yml, or the
          // recorded plan_index_path). Absent/invalid index → planHash null → no contract_ref.
          const planIndexPath =
            typeof state.plan_index_path === 'string' && state.plan_index_path
              ? state.plan_index_path
              : path.join(path.dirname(p), 'plan.index.json');
          let planHash = null;
          try {
            planHash = JSON.parse(fs.readFileSync(planIndexPath, 'utf8'))?.plan_hash ?? null;
          } catch {
            planHash = null; // index absent/unreadable — not bootstrappable yet
          }
          const defaults = computeCoordDefaults(state.slug, planHash);
          // All-or-nothing: only provision when BOTH derived refs are non-null (plan_hash present).
          if (defaults.contract_ref && defaults.integration_branch) {
            if (patch.contract_ref === undefined && !existing.contract_ref) {
              patch.contract_ref = defaults.contract_ref;
            }
            if (patch.integration_branch === undefined && !existing.integration_branch) {
              patch.integration_branch = defaults.integration_branch;
            }
          }
        }
      }

      // base_sha_by_wave: merge the per-wave entry rather than overwriting the whole object
      if (hasBaseSha) {
        patch.base_sha_by_wave = { ...(existing.base_sha_by_wave ?? {}), [wave]: flags['base-sha'] };
      }

      // published_waves: dedup-union of existing + wave
      if (hasMarkPublished) {
        const prev = Array.isArray(existing.published_waves) ? existing.published_waves : [];
        patch.published_waves = [...new Set([...prev, wave])];
      }

      // No effective change — e.g. `--bootstrap` on a not-bootstrappable bundle (no plan_hash), or no
      // mutating flags at all. Do NOT materialize an empty coordination object: decideNextAction treats
      // ANY non-null coordination as a coordinated run (resume.mjs §4 — empty issue_map ⇒ all wave tasks
      // "unpublished"), so writing {} onto an uncoordinated bundle would hijack later resumes into
      // publish_needed/coordinate while `coord-status --fail-if-unconfigured` still fails — stranding
      // normal local dispatch behind the publish flow. Emit the current coordination, write nothing.
      if (Object.keys(patch).length === 0) {
        out({ coordination: state.coordination ?? null });
        break;
      }

      const next = setCoordination(state, patch);
      writeState(p, next);
      out({ coordination: next.coordination ?? null });
      break;
    }
    case 'update-issue-map': {
      // CD-7 write: create or shallow-merge an issue_map entry for task_id.
      // Requires at least one mutating field beyond --task-id; no mutation → die.
      // Numeric ids (--issue / --pr) are coerced; other fields are stored as provided.
      const p = need(flags, 'state');
      const taskId = String(coerceId(need(flags, 'task-id')));
      const state = loadForWrite(p);

      // Collect provided mutating fields
      const hasIssue = flags.issue !== undefined;
      const hasPr = flags.pr !== undefined;
      const hasMergeSha = flags['merge-sha'] !== undefined;
      const hasStatus = flags.status !== undefined;
      const hasWave = flags.wave !== undefined;

      if (!hasIssue && !hasPr && !hasMergeSha && !hasStatus && !hasWave) {
        die('update-issue-map: provide at least one of --issue, --pr, --merge-sha, --status, --wave', 1);
      }
      // Typo-guard: a misspelled --status would otherwise silently write an off-vocabulary value
      // that no consumer (coord-status terminal check, coord-drift doctor) recognizes.
      if (hasStatus && !isValidIssueStatus(flags.status)) {
        die(`update-issue-map: invalid --status '${flags.status}' (expected one of: ${ISSUE_MAP_STATUSES.join(', ')})`, 1);
      }

      const existing = state.coordination && typeof state.coordination === 'object' ? state.coordination : {};
      const issueMap = existing.issue_map && typeof existing.issue_map === 'object' ? existing.issue_map : {};
      const prev = issueMap[taskId] && typeof issueMap[taskId] === 'object' ? issueMap[taskId] : {};

      // Build the updated entry — shallow merge, only assign provided fields
      const entry = { ...prev };
      if (hasIssue) entry.issue = coerceId(flags.issue);
      if (hasPr) entry.pr = coerceId(flags.pr);
      if (hasMergeSha) entry.merge_sha = flags['merge-sha'];
      if (hasStatus) entry.status = flags.status;
      if (hasWave) entry.wave = coerceId(flags.wave);

      const nextIssueMap = { ...issueMap, [taskId]: entry };
      const next = setCoordination(state, { issue_map: nextIssueMap });
      writeState(p, next);
      out({ task_id: taskId, entry });
      break;
    }
    case 'gh-issue-body': {
      // Build a GitHub issue body for a single plan task (A1/A2).
      // Input: task JSON via --task=JSON, opts as flags.
      // Output: the raw markdown string (stdout), not a JSON wrapper — the body is multiline markdown.
      // bin stays fs-only: no git calls, no gh calls.
      let task;
      try {
        task = JSON.parse(need(flags, 'task'));
      } catch (e) {
        die(`gh-issue-body: --task must be valid JSON (${e.message})`, 1);
      }
      const opts = {};
      if (flags['run-slug'] !== undefined) opts.runSlug = flags['run-slug'];
      if (flags['contract-ref'] !== undefined) opts.contractRef = flags['contract-ref'];
      if (flags['integration-branch'] !== undefined) opts.integrationBranch = flags['integration-branch'];
      if (flags['base-sha'] !== undefined) opts.baseSha = flags['base-sha'];
      if (flags['plan-hash'] !== undefined) opts.planHash = flags['plan-hash'];
      if (flags.wave !== undefined) opts.wave = coerceId(flags.wave);
      let body;
      try {
        body = issueBodyForTask(task, opts);
      } catch (e) {
        die(`gh-issue-body: ${e.message}`, 1);
      }
      process.stdout.write(body + '\n');
      break;
    }
    case 'parse-issue': {
      // Parse the metadata block from a GitHub issue body (A2).
      // Input: issue body on stdin (multiline markdown — not suitable as a flag value).
      // Output: the parsed metadata JSON object.
      // bin stays fs-only: no git calls, no gh calls.
      // Use fd 0 (not /dev/stdin) so the read works both with shell pipes and execFileSync's { input }.
      let body;
      try {
        body = fs.readFileSync(0, 'utf8');
      } catch (e) {
        die(`parse-issue: failed to read stdin (${e.message})`, 1);
      }
      let meta;
      try {
        meta = parseIssueBody(body);
      } catch (e) {
        die(`parse-issue: ${e.message}`, 1);
      }
      out(meta);
      break;
    }
    case 'validate-claim': {
      // Settle a claim attempt: won | lost (A3).
      // Input: issue JSON via --issue=JSON (the re-read issue after the claim attempt),
      //        --actor=STRING (the claimant's GitHub login),
      //        --prs=JSON (array of open PRs already filed for this task — defaults to []).
      // Output: { result: 'won' | 'lost' }
      let issue;
      try {
        issue = JSON.parse(need(flags, 'issue'));
      } catch (e) {
        die(`validate-claim: --issue must be valid JSON (${e.message})`, 1);
      }
      const actor = need(flags, 'actor');
      let prs = [];
      if (flags.prs !== undefined) {
        try {
          prs = JSON.parse(flags.prs);
        } catch (e) {
          die(`validate-claim: --prs must be valid JSON (${e.message})`, 1);
        }
      }
      const result = validateClaimSettle(issue, actor, prs);
      out({ result });
      break;
    }
    case 'select-claimable': {
      // Return the subset of issues that are currently claimable (A4).
      // Input: --issues=JSON (array of issue objects with body + labels),
      //        --merged=JSON (array of already-merged task IDs — defaults to []),
      //        --plan-deps=JSON (optional: object mapping task_id->dep_ids[], for override).
      // Output: { claimable: [issue, ...] }
      let issues;
      try {
        issues = JSON.parse(need(flags, 'issues'));
      } catch (e) {
        die(`select-claimable: --issues must be valid JSON (${e.message})`, 1);
      }
      let mergedTaskIds = [];
      if (flags.merged !== undefined) {
        try {
          mergedTaskIds = JSON.parse(flags.merged);
        } catch (e) {
          die(`select-claimable: --merged must be valid JSON (${e.message})`, 1);
        }
      }
      let planIndexDeps = null;
      if (flags['plan-deps'] !== undefined) {
        try {
          const depsObj = JSON.parse(flags['plan-deps']);
          planIndexDeps = new Map(Object.entries(depsObj));
        } catch (e) {
          die(`select-claimable: --plan-deps must be valid JSON object (${e.message})`, 1);
        }
      }
      const claimable = selectClaimableUnits(issues, mergedTaskIds, planIndexDeps);
      out({ claimable });
      break;
    }
    case 'reconcile-integration': {
      // Compare lead's local state vs GitHub issue state and return ordered write-back actions (A6).
      // Input: --state=PATH (the bundle's state.yml), gh issues JSON on stdin.
      // Output: { actions: [...] }
      // Read-only: never writes state (mark_done actions are applied by the shell via mark-task).
      // bin stays fs-only: the shell runs gh and pipes the JSON here.
      // Use fd 0 (not /dev/stdin) so the read works both with shell pipes and execFileSync's { input }.
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      let ghJson;
      try {
        ghJson = fs.readFileSync(0, 'utf8');
      } catch (e) {
        die(`reconcile-integration: failed to read stdin (${e.message})`, 1);
      }
      let ghIssues;
      try {
        ghIssues = JSON.parse(ghJson);
      } catch (e) {
        die(`reconcile-integration: stdin must be a JSON array of gh issues (${e.message})`, 1);
      }
      const actions = reconcileIntegration(state, ghIssues);
      out({ actions });
      break;
    }
    case 'coord-status': {
      // Report the coordination object from the bundle (READ-ONLY snapshot).
      // Output: the state.coordination object (or null if the run is not GitHub-coordinated).
      // --fail-if-unconfigured: exit non-zero if coordination is absent OR missing contract_ref/integration_branch.
      // --fail-if-unpublishable: exit non-zero if phase!=='execute' OR tasks empty OR the most-recently-published
      //   wave still has a non-terminal (neither 'merged' nor 'closed') issue_map entry.
      // Both flags absent → emit {coordination} exit 0 unchanged.
      const p = need(flags, 'state');
      const state = loadForWrite(p);
      const coord = state.coordination && typeof state.coordination === 'object' ? state.coordination : null;

      if (flags['fail-if-unconfigured']) {
        if (!coord || !coord.contract_ref || !coord.integration_branch) {
          process.stderr.write('masterplan: coord-status: coordination not configured (missing contract_ref or integration_branch)\n');
          process.exit(1);
        }
      }

      if (flags['fail-if-unpublishable']) {
        // Guard 1: must be in execute phase with tasks
        if (state.phase !== 'execute') {
          process.stderr.write(`masterplan: coord-status: not publishable — phase is '${state.phase}' (expected 'execute')\n`);
          process.exit(1);
        }
        const tasks = Array.isArray(state.tasks) ? state.tasks : [];
        if (tasks.length === 0) {
          process.stderr.write('masterplan: coord-status: not publishable — no tasks\n');
          process.exit(1);
        }
        // Guard 2: if any waves have been published, the most-recently-published wave must have all
        // issue_map entries in a terminal state ('merged' or 'closed') before we can re-publish (advance).
        // The G9 reconcile write-back sets entries to 'merged', so 'merged' MUST count as terminal —
        // otherwise a fully-followed prior wave would wrongly block the next publish (the publish↔follow
        // hand-off this path exists to repair).
        const publishedWaves = Array.isArray(coord?.published_waves) ? coord.published_waves : [];
        if (publishedWaves.length > 0) {
          const mostRecentWave = Math.max(...publishedWaves);
          const issueMap = coord?.issue_map && typeof coord.issue_map === 'object' ? coord.issue_map : {};
          // Find issue_map entries belonging to the most recent published wave
          const waveEntries = Object.values(issueMap).filter(
            (entry) => entry && typeof entry === 'object' && coerceId(entry.wave) === mostRecentWave
          );
          // Terminal set is the single source of truth in lib/github-coord.mjs (isTerminalIssueStatus).
          const nonTerminal = waveEntries.filter((entry) => !isTerminalIssueStatus(entry.status));
          if (nonTerminal.length > 0) {
            process.stderr.write(
              `masterplan: coord-status: not publishable — wave ${mostRecentWave} has ${nonTerminal.length} non-terminal issue_map entry(ies)\n`
            );
            process.exit(1);
          }
        }
      }

      out({ coordination: coord });
      break;
    }

    // ---- qctl async-loop subcommands (§6 — drive the async qctl backend) ----
    // ALL are fs-only: no git, no qctl subprocess. The shell owns UUIDs, git, and subprocess calls;
    // these subcommands compute + persist only. The CD-7 single-writer invariant applies: state writes
    // go via loadForWrite/writeState, never via raw file manipulation.

    case 'record-qctl-job': {
      // CD-7 write: persist {job_id, key} into state.qctl_jobs[task_id].
      // This is the durable job_id path — the shell calls it immediately after `qctl enqueue` returns
      // the new job_id (and after computing the key via the `enqueue-key` subcommand). Idempotent:
      // re-running with the same (task_id, job_id, key) overwrites with identical data.
      const p = need(flags, 'state');
      const taskId = String(coerceId(need(flags, 'task-id')));
      const jobId = String(need(flags, 'job-id'));
      const key = String(need(flags, 'key'));

      const state = loadForWrite(p);
      const existing = state.qctl_jobs && typeof state.qctl_jobs === 'object' ? state.qctl_jobs : {};
      const entry = { job_id: jobId, key };
      const next = { ...state, qctl_jobs: { ...existing, [taskId]: entry } };
      writeState(p, next);
      out({ task_id: taskId, job_id: jobId, key });
      break;
    }
    case 'enqueue-key': {
      // Compute the enqueue key and decide reuse vs upsert for the qctl async-loop (§6.1).
      // Reads the stored qctl_jobs[task_id] from the bundle and runs decideEnqueue.
      // action:'reuse' → job is already in flight, shell waits on it.
      // action:'upsert' → shell must call `qctl enqueue`, then `mp record-qctl-job`.
      // --scope is optional; pass as a JSON array of file paths.
      const p = need(flags, 'state');
      const runSlug = need(flags, 'run-slug');
      const wave = coerceId(need(flags, 'wave'));
      const taskId = coerceId(need(flags, 'task-id'));
      const base = need(flags, 'base');
      let scope = [];
      if (flags.scope !== undefined) {
        try {
          scope = JSON.parse(flags.scope);
        } catch (e) {
          die(`enqueue-key: --scope must be a JSON array (${e.message})`, 1);
        }
        if (!Array.isArray(scope)) die('enqueue-key: --scope must be a JSON array', 1);
      }

      const state = loadForWrite(p);
      const jobs = state.qctl_jobs && typeof state.qctl_jobs === 'object' ? state.qctl_jobs : {};
      const existingJob = jobs[String(taskId)] ?? null;
      const key = computeEnqueueKey({ run_slug: runSlug, wave, task_id: taskId, base, scope });
      const { action, job } = decideEnqueue(existingJob, key);
      out({ action, key, job });
      break;
    }
    case 'artifact-verify': {
      // Two modes:
      //   --declared-sha256=S --bytes-file=PATH  → verifyArtifact (integrity check; shell passes file path)
      //   --result=JSON                          → parseQctlDigest (extract IMPL_DIGEST projection)
      // bin is fs-only: bytes are read from a file the shell passes in (not from qctl directly).
      if (flags['result'] !== undefined) {
        // parseQctlDigest mode
        const digest = parseQctlDigest(flags['result']);
        out(digest);
      } else {
        // verifyArtifact mode
        const declaredSha256 = need(flags, 'declared-sha256');
        const bytesFile = need(flags, 'bytes-file');
        let bytes;
        try {
          bytes = fs.readFileSync(bytesFile);
        } catch (e) {
          die(`artifact-verify: cannot read --bytes-file ${bytesFile} (${e.message})`, 1);
        }
        out(verifyArtifact({ declaredSha256, bytes }));
      }
      break;
    }
    case 'status-map': {
      // Map a qctl producer status to the masterplan task_status (§6.2 lossless mapping).
      // --producer-status is required; --apply-ok and --d6-ok are booleans (tri-state: absent=not tested).
      const producerStatus = need(flags, 'producer-status');
      const applyResult = flags['apply-ok'] !== undefined ? { ok: flags['apply-ok'] === 'true' || flags['apply-ok'] === true } : undefined;
      const d6Result = flags['d6-ok'] !== undefined ? { ok: flags['d6-ok'] === 'true' || flags['d6-ok'] === true } : undefined;
      out(mapQctlStatus({ producerStatus, applyResult, d6Result }));
      break;
    }
    case 'base-drift': {
      // Decide whether a qctl patch's recorded base still matches the current HEAD (§6.3 requeue).
      // action:'apply' → safe to git-apply; action:'requeue' → shell must re-enqueue against currentHead.
      // git facts are passed in by the shell (bin is fs-only — git stays in the markdown shell).
      // --scope is optional and carried through for consumer context; does not affect the decision.
      const recordedBase = need(flags, 'recorded-base');
      const currentHead = need(flags, 'current-head');
      let declaredScope$1 = undefined;
      if (flags.scope !== undefined) {
        try {
          declaredScope$1 = JSON.parse(flags.scope);
        } catch (e) {
          die(`base-drift: --scope must be a JSON array (${e.message})`, 1);
        }
      }
      out(decideBaseDrift({ recordedBase, currentHead, declaredScope: declaredScope$1 }));
      break;
    }

    case 'record-result': {
      // T2.2: the §2a wave-completion transaction in code — owner heartbeat → mark digests →
      // verify-scope → out-of-scope revert → split commit (code in WT, state in MAIN) → decide.
      // The ONE deliberate v9 relaxation of "bin is fs-only": record-result runs LOCAL git,
      // -C-qualified to loci lib/wave-commit.mjs derives itself (MAIN from the bundle's
      // --git-common-dir, WT from state/--worktree). Network git (push/gh) stays shell-side.
      const statePath = need(flags, 'state');
      // Committed-recovery selector (explicit opt-in): --recovery-repo + --recovery-head
      // (full 40-hex OID) select the committed-recovery review path. Both-or-neither;
      // a bare half is an operator error, never a silent default. Validated up-front,
      // before result parsing, so a typo'd half never half-runs the transaction.
      const recRepo = flags['recovery-repo'];
      const recHead = flags['recovery-head'];
      if ((recRepo !== undefined) !== (recHead !== undefined)) {
        die('record-result: --recovery-repo and --recovery-head must be supplied together for committed recovery');
      }
      let recoverySelector = null;
      if (recRepo !== undefined) {
        recoverySelector = { repo: String(recRepo), head: String(recHead) };
      }
      // The L2 workflow's WHOLE result object ({wave, baseline, tasks:[{task_id, digest,
      // review}]}) via --result-file (preferred — no shell-quoting hazards) or --result inline.
      // --reconcile runs the finalize_run crash-reconciliation with NO result: no marks, the
      // verify → revert → commit → clear tail only (a clean WT degrades to pure no-ops).
      let result = null;
      if (flags['result-file'] !== undefined || flags.result !== undefined) {
        try {
          const raw =
            flags['result-file'] !== undefined
              ? fs.readFileSync(String(flags['result-file']), 'utf8')
              : String(flags.result);
          result = JSON.parse(raw);
        } catch (e) {
          die(`record-result: could not parse workflow result (${e.message})`);
        }
        if (result === null || typeof result !== 'object') {
          die('record-result: workflow result must be a JSON object');
        }
      } else if (!flags.reconcile) {
        die('record-result: pass --result-file/--result, or --reconcile for the crash-reconcile path');
      }
      // Guard D identity is resolved ONLY when the bundle hasn't opted out (mirror of the
      // `continue` case below) — resolveOwnerSelf dies without a session id, and an
      // owner_lock=off bundle legitimately has none (Codex P2, 2026-06-10).
      let lockOff = false;
      try {
        lockOff = readState(statePath)?.concurrency?.owner_lock === 'off';
      } catch {
        /* unreadable — recordWaveResult fails loudly itself; assume lock on */
      }
      let self = null;
      let now = Number.isFinite(Number(flags.now)) ? Number(flags.now) : Date.now();
      if (!lockOff) {
        ({ self, now } = resolveOwnerSelf(flags, statePath));
      }
      // Replay a durable recording before touching the review seam. Otherwise a
      // result goes through Phase A/B; --reconcile retains the legacy tail.
      if (result != null) delete result.deferred_review_events;
      const requestKey = result == null ? null : recordingKey({ result, recoverySelector });
      if (result == null || hasWaveRecording(statePath)) {
        let res;
        try {
          res = recordWaveResult({
            statePath,
            result,
            requestKey,
            self,
            now,
            skillRoot: resolveInstalledSkillRoot(flags, statePath),
            worktree: typeof flags.worktree === 'string' ? flags.worktree : undefined,
          });
        } catch (e) {
          die(e.message);
        }
        out(res);
        break;
      }
      let providedReviews = null;
      if (flags['reviews-file'] !== undefined) {
        try {
          providedReviews = JSON.parse(fs.readFileSync(String(flags['reviews-file']), 'utf8'));
        } catch (e) {
          die(`record-result: could not parse --reviews-file (${e.message})`);
        }
        if (providedReviews == null || typeof providedReviews !== 'object' || Array.isArray(providedReviews)) {
          die('record-result: --reviews-file must be a JSON object keyed by task_id');
        }
      }
      const worktree = typeof flags.worktree === 'string' ? flags.worktree : undefined;
      try {
        const refused = preflightNativeRecording({ statePath, result, worktree, recovery: recoverySelector != null });
        if (refused) { out(refused); break; }
      } catch (e) {
        die(e.message);
      }
      // Only take events emitted in-process by the review projector.
      let nativeReviewEvents = [];
      reviewNativeResult({
        host: cliDispatchHost(flags),
        worktree,
        onReviewEvents: (events) => { nativeReviewEvents = events; },
        statePath, self,
        result,
        providedReviews,
        recoverySelector,
        now,
        // §5.5 (pre-publish fix round — finding 1): the installed skill root the task-review
        // checkpoint's identity guard recomputes under (the --skill-root flag, else the
        // bundle's recorded capture root; never the developer checkout).
        skillRoot: resolveInstalledSkillRoot(flags, statePath),
      })
        .then((reviewedResult) => {
          if (reviewedResult?.review_outcome === 'native-review-blocked') {
            out(reviewedResult.review_block);
            return;
          }
          // Phase A: reviews are still owed — hand the orchestrator the native review
          // descriptors instead of recording. NOTHING is marked until reviews land.
          if (reviewedResult?.review_outcome === 'native-review-pending'
            || reviewedResult?.review_outcome === 'recovery-review-pending') {
            out({
              op: 'run_native_reviews',
              wave: reviewedResult.wave ?? result?.wave ?? null,
              pending_reviews: reviewedResult.pending_reviews,
              recovery: reviewedResult.review_outcome === 'recovery-review-pending',
              reason: reviewedResult.reason ?? 'run these adversary descriptors with the harness-native subagent API, then re-call record-result with --result-file AND --reviews-file=<task_id -> review record JSON>',
            });
            return;
          }
          const recRes = recordWaveResult({
            statePath,
            result: reviewedResult,
            requestKey,
            finalizeDispatch: true,
            skillRoot: resolveInstalledSkillRoot(flags, statePath),
            self,
            now,
            worktree,
            deferredEvents: recoverySelector != null && Array.isArray(reviewedResult?.deferred_review_events)
              ? reviewedResult.deferred_review_events
              : nativeReviewEvents,
            recovery: recoverySelector != null,
            recoverySelector,
          });
          out(recRes);
        })
        .catch((e) => die(e.message));
      break;
    }

    case 'episode-disposition': {
      const statePath = need(flags, 'state');
      loadForWrite(statePath);
      const state = readState(statePath);
      const now = Number.isFinite(Number(flags.now)) ? Number(flags.now) : Date.now();
      const self = state.concurrency?.owner_lock === 'off' ? null : resolveOwnerSelf(flags, statePath).self;
      const wave = Number(flags.wave), taskId = Number(flags['task-id']);
      try {
        out(disposeReviewEpisode({ statePath, wave, taskId, self, now,
          disposition: need(flags, 'disposition'), reason: flags.reason }));
      } catch (error) { die(error.message); }
      break;
    }

    case 'dispatch-wave': {
      // The `dispatch_fabric` op consumer: dispatchWaveViaFabric re-derives the routed wave
      // (prepareWave, fabric payloads), builds one governed descriptor per task (buildWorkItem
      // + routing-policy class resolution), and returns the NATIVE SPAWN PLAN the orchestrating
      // harness executes with its parallel subagent API; results record via the SAME
      // record-result transaction. Idempotent on the per-wave dispatch record
      // (run_id, wave, 'dispatch_fabric') persisted BEFORE launch.
      const statePath = need(flags, 'state');
      loadForWrite(statePath); // strict-v8 guard: a mid-run bundle is v8; fail loud, never dispatch a legacy one
      let lockOff = false;
      try {
        lockOff = readState(statePath)?.concurrency?.owner_lock === 'off';
      } catch {
        /* unreadable — dispatchWaveViaFabric fails loudly itself; assume lock on */
      }
      let self = null;
      let now = Number.isFinite(Number(flags.now)) ? Number(flags.now) : Date.now();
      let ttlMs = Number.isFinite(Number(flags['ttl-ms'])) ? Number(flags['ttl-ms']) : undefined;
      if (!lockOff) {
        ({ self, now, ttlMs } = resolveOwnerSelf(flags, statePath));
      }
      let waveFlag = null;
      if (flags.wave !== undefined) {
        waveFlag = coerceId(flags.wave);
        if (!Number.isInteger(waveFlag)) die('dispatch-wave: --wave must be an integer');
      }
      // Same JSON-file transport as record-result; here values are sizing intent,
      // not reviewer receipts. Validation happens before the launch record is written.
      let taskReviews = null;
      if (flags['reviews-file'] !== undefined) {
        try { taskReviews = JSON.parse(fs.readFileSync(String(flags['reviews-file']), 'utf8')); }
        catch (e) { die(`dispatch-wave: task review sizing file unreadable or invalid JSON (${e.message})`); }
        if (taskReviews === null) die('dispatch-wave: task review sizing must be an object keyed by task id');
      }
      dispatchWaveViaFabric({
        taskReviews,
        host: cliDispatchHost(flags),
        statePath,
        self,
        now,
        ttlMs,
        wave: waveFlag,
        takeover: !!flags.takeover,
        // Routing-input parity with `mp continue`: the SAME host-suppression fact
        // (--codex-suppressed / --no-workflow / PI_CODING_AGENT), persisted into
        // the record's routing_inputs so retries re-prepare from identical inputs.
        codexSuppressed: shouldSuppressWorkflow(flags, readEnvAll()),
      })
        .then(out)
        .catch((e) => die(e.message));
      break;
    }

    case 'dispatch-plan': {
      // The dispatch_plan op consumer: the NATIVE planning fan-out. One READ-ONLY spawn
      // descriptor per subsystem (class planned-execution — a writes:false role, enumerated
      // roots = repo + spec path, NO write-scope fields) plus the pre-fan-out porcelain
      // snapshot. Prints the spawn plan; the orchestrator executes the descriptors natively,
      // re-snapshots the roots (refusing staging on drift), and stages the returned fragments
      // as .plan-fragments.json; the merge/validate/review gate sequence is unchanged.
      const statePath = need(flags, 'state');
      loadForWrite(statePath); // strict-v8 guard: fail loud, never fan out over a legacy bundle
      const rawSubs = typeof flags.subsystems === 'string'
        ? flags.subsystems
        : (typeof flags['subsystems-file'] === 'string' ? readText(flags['subsystems-file']) : undefined);
      if (rawSubs === undefined) {
        die('dispatch-plan: --subsystems=JSON or --subsystems-file=PATH is required (the §3a decomposition from mp-spec-decomposer)');
      }
      let subsystems;
      try {
        subsystems = JSON.parse(rawSubs);
      } catch (e) {
        die(`dispatch-plan: --subsystems must be valid JSON (${e.message})`);
      }
      let plan;
      try {
        plan = dispatchPlanFanout({
          host: cliDispatchHost(flags),
          statePath,
          subsystems,
          specPath: typeof flags['spec-path'] === 'string' ? path.resolve(flags['spec-path']) : null,
        });
      } catch (e) {
        die(e.message);
      }
      out(plan);
      break;
    }

    case 'continue': {
      // T2.3: the trampoline — migrate-on-load → Guard D acquire/confirm → wave backfill →
      // the bounded decide loop, returning ONE typed op per call
      // ({op: dispatch_fabric|dispatch_plan|run_skill|record_result|ask|shell|stop|…}).
      // The shell stops sequencing §2 by prose: it calls `mp continue`, executes the op, repeats.
      // Hosts without Claude Code Workflow handles (PI_CODING_AGENT or --no-workflow) are routed
      // to dispatch_fabric so a phase-1 launch marker is consumed instead of user-stranded.
      // Same git-in-bin seam as record-result: LOCAL git only, network ops stay shell-side.
      const statePath = need(flags, 'state');
      // Guard D identity is resolved ONLY when the bundle hasn't opted out — resolveOwnerSelf
      // dies without a session id, and an owner_lock=off bundle legitimately has none.
      let lockOff = false;
      try {
        lockOff = readState(statePath)?.concurrency?.owner_lock === 'off';
      } catch {
        /* unreadable/legacy — continueRun's migrate-on-load handles it; assume lock on */
      }
      let self = null;
      let now = Number.isFinite(Number(flags.now)) ? Number(flags.now) : Date.now();
      let ttlMs = Number.isFinite(Number(flags['ttl-ms'])) ? Number(flags['ttl-ms']) : undefined;
      if (!lockOff) {
        ({ self, now, ttlMs } = resolveOwnerSelf(flags, statePath));
      }
      // --alive/--dead: the shell's answer to a legacy liveness handshake; absent = unknown.
      const alive = flags.alive ? true : flags.dead ? false : null;
      let reposAllowlist;
      if (flags['repos-allowlist'] !== undefined) {
        try {
          reposAllowlist = JSON.parse(flags['repos-allowlist']);
        } catch (e) {
          die(`continue: --repos-allowlist must be JSON (${e.message})`, 1);
        }
      }
      let op;
      try {
        op = continueRun({
          statePath,
          skillRoot: resolveInstalledSkillRoot(flags, statePath),
          self,
          now,
          ttlMs,
          alive,
          force: !!flags.force,
          codexSuppressed: shouldSuppressWorkflow(flags, readEnvAll()),
          routing: typeof flags.routing === 'string' ? flags.routing : undefined,
          review: flags.review,
          reposAllowlist,
          // Resolved here, where the config chain lives, and passed in — the same shape as
          // `routing` above. A resume must route on what config says NOW, not on whatever was
          // stamped into state at seed.
          planningMode: continuePlanningMode(flags, statePath),
        });
      } catch (e) {
        die(e.message);
      }
      out(op);
      break;
    }

    case 'finish-step': {
      if (flags['review-not-needed'] && (flags['review-done'] || flags['codex-done'] || flags['review-skipped'] || flags['codex-skipped'])) {
        die('finish-step: --review-not-needed cannot be combined with --review-done, --codex-done, --review-skipped, or --codex-skipped', 2);
      }
      // T2.4: the §2c finalization flow as a re-entrant state machine — re-entry shortcuts,
      // WT snapshot + dirty-commit, verified-at-SHA check, retro write-if-absent, the codex
      // durable guard + event, the branch_finish gate, the chosen disposition (local merge +
      // worktree teardown), archive-LAST + owner release. ONE typed op per call; the shell's
      // answers thread back as --verify/--codex/--docs/--choice. Same git-in-bin seam as record-result
      // and continue: LOCAL git only; network ops (push/gh) and review execution stay shell-side.
      const statePath = need(flags, 'state');
      let lockOff = false;
      try {
        lockOff = readState(statePath)?.concurrency?.owner_lock === 'off';
      } catch {
        /* unreadable — finishStep fails loudly itself; assume lock on */
      }
      let self = null;
      let now = Number.isFinite(Number(flags.now)) ? Number(flags.now) : Date.now();
      let ttlMs = Number.isFinite(Number(flags['ttl-ms'])) ? Number(flags['ttl-ms']) : undefined;
      if (!lockOff) {
        ({ self, now, ttlMs } = resolveOwnerSelf(flags, statePath));
      }
      const verify = flags['verify-passed'] ? 'pass' : flags['verify-failed'] ? 'fail' : null;
      // --review-done/--review-skipped are the model-generic flags; --codex-done/--codex-skipped are
      // hidden back-compat aliases for in-flight orchestrator prose that still emits the old names.
      const reviewAns = flags['review-not-needed'] ? 'not-needed'
                      : (flags['review-done'] || flags['codex-done']) ? 'done'
                      : (flags['review-skipped'] || flags['codex-skipped']) ? 'skipped' : null;
      const docsAns = flags['docs-normalized'] ? 'normalized' : flags['docs-skipped'] ? 'skipped' : null;
      const reviewCountFlag = flags['review-count'] ?? flags['codex-count'];
      const reviewBaseFlag = flags['review-base'] ?? flags['codex-base'];
      const reviewDigestFlag = flags['review-digest-file'] ?? flags['codex-digest-file'];
      const reviewReasonFlag = flags['review-reason'] ?? flags['codex-reason'];
      // The review's machine-readable verdict (the v10 recovery contract): a validated enum that
      // lands on the adversary_review event's data, so a blocking review is machine-readable as
      // one. Traveled exactly like reviewCount/reviewBase above; absent = no verdict field.
      const reviewVerdictFlag = flags['review-verdict'];
      if (reviewVerdictFlag !== undefined && reviewVerdictFlag !== null && typeof reviewVerdictFlag !== 'string') {
        die(`--review-verdict must be a string (approve|revise|rework|reject), got ${JSON.stringify(reviewVerdictFlag)}`);
      }
      // review-fallback: --review-reviewer names the reviewer that produced the review (model
      // ref or class) and --review-fallback-reason why the primary adversary reviewer was
      // replaced by a fallback. Both optional (old callers unchanged); both land on the durable
      // adversary_review event's data. The engine refuses a fallback reason without --review-done.
      const reviewReviewerFlag = flags['review-reviewer'];
      if (reviewReviewerFlag !== undefined && reviewReviewerFlag !== null && typeof reviewReviewerFlag !== 'string') {
        die(`--review-reviewer must be a string (a model ref or the adversary class), got ${JSON.stringify(reviewReviewerFlag)}`);
      }
      const reviewFallbackReasonFlag = flags['review-fallback-reason'];
      if (reviewFallbackReasonFlag !== undefined && reviewFallbackReasonFlag !== null && typeof reviewFallbackReasonFlag !== 'string') {
        die(`--review-fallback-reason must be a string, got ${JSON.stringify(reviewFallbackReasonFlag)}`);
      }
      // The final-gate answer flags — the finish-step engine's documented vocabulary.
      // --intent-choice=<waiver|abort> answers the intent_unmet gate AUQ (the final Intent
      // assessment returned partial|missed on a live deployment); it threads into finishStep's
      // ctx (intentChoice), where the engine validates it against INTENT_CHOICES.
      // --verify-output=<file> is the run_verify answer's output transport: the CLI-side file
      // whose hash lands on the mechanical verify_passed event (git facts are computed by the
      // engine from the worktree, never accepted from flags).
      const intentChoiceFlag = typeof flags['intent-choice'] === 'string' ? flags['intent-choice'] : null;
      const verifyOutputFlag = typeof flags['verify-output'] === 'string' && flags['verify-output'].trim()
        ? flags['verify-output'].trim() : null;
      // finish-bindings-2: EVERY pass answer — the normal run_verify pass AND each reviewed
      // override on verification_failed / no_verification_command — carries its evidence
      // file. The CLI hashes the file into the binding's verify_output_hash, so a pass answer
      // without one is refused before the engine runs (exit 2): there is no pass without
      // output evidence to hash.
      if (verify === 'pass' && verifyOutputFlag === null) {
        die('--verify-passed requires --verify-output=<file> — write the verification output (or, for a reviewed override, the failing output / the operator\'s recorded override answer) to a file and pass its path; its hash lands on the durable verify_passed binding');
      }
      let op;
      try {
        op = finishStep({
          host: cliDispatchHost(flags),
          statePath,
          self,
          now,
          ttlMs,
          force: !!flags.force,
          verify,
          review: reviewAns,
          reviewCount: reviewCountFlag,
          reviewBase: typeof reviewBaseFlag === 'string' ? reviewBaseFlag : null,
          reviewDigestFile: typeof reviewDigestFlag === 'string' ? reviewDigestFlag : null,
          reviewReason: typeof reviewReasonFlag === 'string' ? reviewReasonFlag : null,
          reviewVerdict: typeof reviewVerdictFlag === 'string' ? reviewVerdictFlag : null,
          reviewReviewer: typeof reviewReviewerFlag === 'string' ? reviewReviewerFlag : null,
          reviewFallbackReason: typeof reviewFallbackReasonFlag === 'string' ? reviewFallbackReasonFlag : null,
          docsSuppressed: !!flags['docs-suppressed'],
          docs: docsAns,
          docsCount: flags['docs-count'],
          docsReason: typeof flags['docs-reason'] === 'string' ? flags['docs-reason'] : null,
          choice: typeof flags.choice === 'string' ? flags.choice : null,
          pushed: !!flags.pushed,
          publicationApproved: !!flags['publication-approved'],
          publicationHead: typeof flags['publication-head'] === 'string' ? flags['publication-head'] : null,
          removalForce: !!flags['removal-force'],
          retroOnly: !!flags['retro-only'],
          intentChoice: intentChoiceFlag,
          verifyOutputFile: verifyOutputFlag,
          // §7.3 the no_definition_of_done gate's `adhoc` answer: --done-adhoc-file=<path> supplies
          // a JSON ad-hoc done definition (the engine's doneAdhocFile parameter — it deploys, so it
          // is bound by the release/identity contract like any other definition). rejectUnknownFlags
          // means the flag is registered in KNOWN_FLAGS above.
          doneAdhocFile: typeof flags['done-adhoc-file'] === 'string' && flags['done-adhoc-file'].trim()
            ? flags['done-adhoc-file'].trim() : null,
          // §7.2 deploy-stage answers. Each names a step as group[index] so a flag can never be
          // applied to whichever step happens to be current.
          ...deployFlags(flags),
          // §7.3/§7.5 dispositions. --intent-confirmed archives complete; --intent-rejected
          // archives INCOMPLETE and names the successor that must discharge it.
          intentConfirmed: !!flags['intent-confirmed'],
          ...(flags['intent-rejected'] ? { intentRejected: intentRejection(flags) } : {}),
          versionFix: !!flags['version-fix'],
          merged: !!flags.merged,
          mergeSha: typeof flags['merge-sha'] === 'string' ? flags['merge-sha'] : null,
          // §7.2 post-archive push answers: --archive-pushed --sha=<head> records the pushed
          // archive; --archive-push-skipped [--reason=...] records the decline. Both only on an
          // archived bundle with an open push_archive gate. Mirrors intentRejection's parse-then-
          // forward shape; rejectUnknownFlags means the flags are registered in KNOWN_FLAGS above.
          ...pushArchiveAnswer(flags),
          // §5.5 (pre-publish fix round — finding 1): the installed skill root the finish
          // checkpoint's identity guard recomputes under — the --skill-root flag, else the
          // bundle's recorded capture root; a captured bundle without one fails closed inside
          // the guard (skill_absent), never through the developer checkout.
          skillRoot: resolveInstalledSkillRoot(flags, statePath),
        });
      } catch (e) {
        die(e.message, EXIT_UNCAUGHT);
      }
      out(op);
      break;
    }

    case 'sweep': {
      // T2.3: the §2e orphan sweep with the safety inversion the user ruled on — DRY-RUN
      // by default (reports {actions, findings} only); --apply executes repair/remove/prune/
      // normalize. `manual` actions are never executed in either mode.
      const repoRoot = need(flags, 'repo-root');
      let res;
      try {
        res = sweepWorktrees({ repoRoot, apply: !!flags.apply });
      } catch (e) {
        die(e.message);
      }
      out(res);
      break;
    }

    case 'acquire-owner':
    case 'heartbeat-owner':
    case 'release-owner': {
      // Guard D: NFS-safe cross-session owner sentinel (lib/owner.mjs decision + lib/owner-fs.mjs fs).
      // The bundle dir (where .owner.lock lives) is dirname(--state). All ops are filesystem
      // (link/stat/rename/unlink) — squarely inside bin's fs-only mandate; no git, no CD-7 conflict.
      const statePath = need(flags, 'state');
      const { bundleDir, self, now, ttlMs } = resolveOwnerSelf(flags, statePath);
      if (cmd === 'acquire-owner') {
        // The bundle dir must exist to hold the lock; a kickoff acquire may run just before/at seed.
        try {
          fs.mkdirSync(bundleDir, { recursive: true });
        } catch {
          /* exists or unwritable — acquire will surface a real error if it can't write */
        }
        out(acquireOwner(bundleDir, self, { now, force: !!flags.force, ttlMs }));
      } else if (cmd === 'heartbeat-owner') {
        out(heartbeatOwner(bundleDir, self, { now }));
      } else {
        // Thread now+ttlMs so releaseOwner's freshness gate engages: a path-unlink is safe only when our
        // lock is still within TTL (a successor can only steal a STALE lock).
        out(releaseOwner(bundleDir, self, { force: !!flags.force, now, ttlMs }));
      }
      break;
    }
    case 'record-overlap-review': {
      // §8 resume path: the run continues rather than a new one being seeded, so the same review
      // is appended at the CURRENT tail of the resumed bundle (same schema, same staleness rule).
      const p = need(flags, 'state');
      const repoRoot = flags['repo-root'] ?? deriveDefaultTargetRepo(p);
      // The digest check and the append are ONE transaction under the repo seed lock. Without
      // it a seed committing between the two would leave a stale review recorded as fresh —
      // the digest is staleness detection, and the lock is what makes it decisive.
      const reviewLock = acquireSeedLock(repoRoot, {
        pid: process.pid, host: os.hostname(), session: resolveSessionId(flags) || 'cli',
      });
      if (!reviewLock.ok) {
        die(`record-overlap-review: another seed holds the repo seed lock (${reviewLock.reason}) — serialize, or clear a dead lock with \`mp sweep --apply\``, 1);
      }
      let recorded;
      try {
        const { review, action, digest } = loadOverlapReview(need(flags, 'review-file'), repoRoot, 'record-overlap-review');
        appendEvent(p, {
          type: 'overlap_review', ts: flags.ts ?? new Date().toISOString(),
          inventory_sha256: digest, outcome: action, candidates: review.candidates,
        });
        recorded = { recorded: 'overlap_review', outcome: action, inventory_sha256: digest };
      } catch (e) {
        releaseSeedLock(repoRoot, reviewLock.owner ?? reviewLock);
        die(e.message, 1);
      }
      releaseSeedLock(repoRoot, reviewLock.owner ?? reviewLock);
      out(recorded);
      break;
    }
    case 'context-status': {
      // READ-ONLY measurement of the session transcript against the harness's context window.
      // It reports one of the documented states — current / post-compaction / malformed /
      // unsupported / not-found — and never guesses a number it could not measure.
      const mainRoot = need(flags, 'repo-root');
      let activeRuns = [];
      try {
        activeRuns = discoverRuns({ repoRoot: mainRoot }).runs.filter((r) => r.status === 'in-progress');
      } catch { activeRuns = []; }
      let threshold = 70;
      try {
        const cfg = resolveRunConfig({ cli: {}, repoRoot: mainRoot, env: readEnvAll() });
        threshold = cfg.values?.context_watch?.threshold ?? 70;
      } catch { /* the default stands */ }
      out(contextStatus({
        sessionId: typeof flags.session === 'string' ? flags.session : (readEnv('CLAUDE_CODE_SESSION_ID') ?? null),
        mainRoot,
        home: os.homedir(),
        explicitWindow: flags.window === undefined ? undefined : Number(flags.window),
        harnessModel: typeof flags.model === 'string' ? flags.model : undefined,
        threshold,
        focus: typeof flags.focus === 'string' ? flags.focus : undefined,
        activeRuns,
        env: readEnvAll(),
      }));
      break;
    }
    case 'resume-brief': {
      // READ-ONLY: the active runs across the discovery roots and every open successor
      // obligation, so a resumed session learns what is in flight without opening bundles.
      const repoRoot = need(flags, 'repo-root');
      let brief;
      try {
        brief = resolveResumeBrief({ repoRoot });
      } catch (e) {
        die(`resume-brief: ${e.message}`, 1);
      }
      if (flags.porcelain) {
        out({
          active: brief.active,
          obligations: brief.obligations.map((o) => ({ ...o, seed_command: seedCommandFor(repoRoot, o) })),
          warnings: brief.warnings,
        });
      } else {
        out(renderResumeBrief(brief));
      }
      break;
    }
    case 'config': {
      // READ-ONLY view of the resolved run configuration and of the harness setting the
      // context watch depends on. It never writes: harness settings files are the operator's,
      // and a tool that edits them cannot be trusted to report them.
      const sub = positional[0];
      if (sub !== 'show') {
        die(`unknown config subcommand '${sub ?? ''}' — expected: show`, 1);
      }
      const repoRoot = need(flags, 'repo-root');
      let resolved;
      try {
        resolved = resolveRunConfig({ cli: {}, repoRoot, env: readEnvAll() });
      } catch (e) {
        die(`config show: ${e.message}`, 1);
      }
      // The harness's auto-compact window is NOT masterplan config — it lives in the harness's
      // own settings file. Report it when it is readable, say so plainly when it is not, and
      // recommend a value no lower than this run's context-watch threshold: a window below the
      // threshold compacts before the run ever gets to warn.
      const threshold = resolved.values?.context_watch?.threshold
        ?? resolved.values?.['context_watch.threshold'] ?? null;
      const harness = readHarnessAutoCompactWindow();
      const recommended = threshold === null ? null : Math.max(threshold, harness.value ?? 0) || threshold;
      out({
        values: resolved.values,
        sources: resolved.sources,
        warnings: resolved.warnings,
        harness: {
          autoCompactWindow: harness.value,
          source: harness.source,
          readable: harness.readable,
          recommended_min: recommended,
          ...(harness.readable && threshold !== null && harness.value !== null && harness.value < threshold
            ? { recommendation: `raise autoCompactWindow to at least ${threshold} to match context_watch.threshold` }
            : {}),
        },
      });
      break;
    }
    case 'interview': {
      // The §5.3 ledger verbs. Every one of them is an events.jsonl append through
      // lib/interview.mjs's single writer — this case only parses flags and forwards.
      const sub = positional[0];
      const p = need(flags, 'state');
      const num = (name) => (flags[name] === undefined ? undefined : Number(flags[name]));
      // The two §5.5 amendment operations route through the task-52 seam BEFORE the sync
      // dispatch: lib/schema-snapshot.mjs is resolved with an async import (the rest of the
      // verbs are sync), registered with lib/interview.mjs, and only then do the sync recorder
      // verbs run. Absent module — task 52 not landed — surfaces as the named
      // schema_snapshot_module_not_implemented failure inside the verb, never as fake success.
      if (sub === 'capture-schema' || sub === 'amend-skill-identity') {
        const readJsonFile = (flagName) => {
          try {
            return JSON.parse(fs.readFileSync(String(need(flags, flagName)), 'utf8'));
          } catch (e) {
            die(`interview ${sub}: --${flagName} unreadable or not JSON: ${e.message}`, 1);
          }
        };
        const args = { statePath: p, skillRoot: flags['skill-root'] };
        if (sub === 'capture-schema') {
          if (flags['identity-file'] !== undefined) {
            die('interview capture-schema: --identity-file is the amend-skill-identity flag (the identity is COMPUTED at capture, not supplied)', 1);
          }
        } else {
          if (flags['identity-file'] !== undefined) {
            // The identity FILE carries the operator-facing declaration: an object naming the
            // skill_identity (a bare string is accepted for one-liner use). The verb still
            // refuses an asserted identity that the changed skill does not recompute to.
            const identityDoc = readJsonFile('identity-file');
            args.newSkillIdentity = typeof identityDoc === 'string'
              ? identityDoc
              : identityDoc && identityDoc.skill_identity;
            if (typeof args.newSkillIdentity !== 'string' || args.newSkillIdentity === '') {
              die('interview amend-skill-identity: --identity-file must carry a skill_identity string (the declared identity of the changed skill)', 1);
            }
          }
          if (flags['approval'] !== undefined) {
            args.approval = readJsonFile('approval');
          }
        }
        import('../lib/schema-snapshot.mjs')
          .then((mod) => registerSchemaSnapshotModule(mod))
          .catch((e) => {
            // Absent module is task 52 not landed: register NOTHING so the verb reports the
            // named not-implemented failure. Any OTHER import error (a module that exists but
            // fails to load) must not be swallowed — rethrow it.
            if (e && e.code === 'ERR_MODULE_NOT_FOUND' && /schema-snapshot\.mjs/.test(String(e.message))) {
              return registerSchemaSnapshotModule(null);
            }
            throw e;
          })
          .then(() => {
            const event = sub === 'capture-schema'
              ? captureSchema(args)
              : amendSkillIdentity(args);
            out({ ok: true, interview: sub, event_type: event.type, ...(event.type === 'schema_captured'
              ? { skill_identity: event.skill_identity, schema_sha256: event.schema_sha256, format_pin: event.format_pin }
              : { old_skill_identity: event.old_skill_identity, new_skill_identity: event.new_skill_identity }) });
          })
          .catch((e) => {
            die(`interview ${sub}: ${e.message}`, 1);
          });
        break; // async path prints and exits on its own; never fall through
      }
      try {
        // §5.5 (pre-publish fix round — finding 1): the schema-backed recorder verbs guard
        // the installed skill's identity at every operation, resolving the root through the
        // SAME function as every other guard consumer — the --skill-root flag, else the
        // bundle's recorded capture root, else null (skill_absent, fail closed). Never the
        // developer checkout: the guard recomputes the skill the CAPTURE resolved.
        const guardedSkillRoot = resolveInstalledSkillRoot(flags, p);
        switch (sub) {
          case 'ask':
            askQuestion({
              statePath: p, id: need(flags, 'id'), round: num('round'),
              kind: need(flags, 'kind'), text: need(flags, 'text'),
              supersedes: flags.supersedes ?? undefined,
              skillRoot: guardedSkillRoot,
            });
            break;
          case 'answer':
            answerQuestion({
              statePath: p, id: need(flags, 'id'), text: need(flags, 'text'),
              corrected: flags.corrected === true || flags.corrected === 'true',
              supersedes: flags.supersedes ?? undefined,
              resolves: flags.resolves ?? undefined,
              skillRoot: guardedSkillRoot,
            });
            break;
          case 'withdraw':
            withdrawQuestion({
              statePath: p, id: need(flags, 'id'), reason: need(flags, 'reason'),
              resolves: flags.resolves ?? undefined,
              skillRoot: guardedSkillRoot,
            });
            break;
          case 'draft': {
            let intent;
            try {
              intent = JSON.parse(fs.readFileSync(String(need(flags, 'file')), 'utf8'));
            } catch (e) {
              die(`interview draft: --file unreadable or not JSON: ${e.message}`, 1);
            }
            recordDraft({ statePath: p, intent, skillRoot: guardedSkillRoot });
            break;
          }
          case 'critic': {
            // `--unavailable` on the critic verb is the same event as the dedicated verb: the
            // dispatch failed, so there is no receipt to validate.
            if (flags.unavailable === true || flags.unavailable === 'true') {
              recordCriticUnavailable({ statePath: p, error: need(flags, 'error') });
              break;
            }
            let receipt;
            try {
              receipt = JSON.parse(fs.readFileSync(String(need(flags, 'receipt')), 'utf8'));
            } catch (e) {
              die(`interview critic: --receipt unreadable or not JSON: ${e.message}`, 1);
            }
            recordCritic({ statePath: p, receipt, payloadPath: need(flags, 'payload-file'), skillRoot: guardedSkillRoot });
            break;
          }
          case 'critic-unavailable':
            recordCriticUnavailable({ statePath: p, error: need(flags, 'error') });
            break;
          case 'critic-unavailable-ack':
            acknowledgeCriticUnavailable({ statePath: p, answer: need(flags, 'reason') });
            break;
          case 'end': {
            // §5.3: the probing minimum resolves from the complexity through the §4 config
            // hierarchy (fail-closed validation lives in lib/config.mjs) and the coverage
            // record rides --coverage-file for schema-backed interviews.
            const ivCfg = resolveRunConfig({ cli: {}, repoRoot: deriveDefaultTargetRepo(p), env: readEnvAll() });
            endInterview({
              statePath: p, reason: need(flags, 'reason'),
              criticUnavailableAck: flags['critic-unavailable-ack'] ?? undefined,
              coverageFile: flags['coverage-file'] ?? undefined,
              probingMinimum: resolveProbingMinimum(ivCfg, readState(p)?.complexity),
              skillRoot: guardedSkillRoot,
            });
            break;
          }
          case 'waive': {
            const ivCfg = resolveRunConfig({ cli: {}, repoRoot: deriveDefaultTargetRepo(p), env: readEnvAll() });
            waiveInterview({
              statePath: p, reason: need(flags, 'reason'),
              probingMinimum: resolveProbingMinimum(ivCfg, readState(p)?.complexity),
              skillRoot: guardedSkillRoot,
            });
            break;
          }
          case 'reopen':
            reopenInterview({ statePath: p, reason: need(flags, 'reason'), skillRoot: guardedSkillRoot });
            break;
          case 'status':
            out(interviewStatus(p));
            break;
          case 'replay':
            // The verbatim ledger: what was asked, answered, drafted and judged, in order.
            out({ ledger: replayLedger(p) });
            break;
          default:
            die(`unknown interview subcommand '${sub ?? ''}' — expected: ask|answer|withdraw|draft|critic|critic-unavailable|critic-unavailable-ack|end|waive|reopen|capture-schema|amend-skill-identity|status|replay`, 1);
        }
      } catch (e) {
        die(`interview ${sub}: ${e.message}`, 1);
      }
      if (sub !== 'status' && sub !== 'replay') out({ ok: true, interview: sub });
      break;
    }
    case 'runs': {
      // F5: read-only cross-repo run inventory via the shared lib/runs.mjs discovery engine. NEVER writes
      // state.yml (no lock, no event, no CD-7 concern). Sub-dispatch on the first positional; only `list`
      // exists today. Discovery roots = MAIN (--repo-root) + nested/enclosing git repos + `--roots=a,b` +
      // the persistent <MAIN>/docs/masterplan/.discovery.yml config. Per-bundle/per-root failures are
      // isolated to the `warnings` array and never abort the scan.
      const sub = positional[0];
      if (sub !== 'list') {
        die(`unknown runs subcommand '${sub ?? ''}' — expected: list`, 1);
      }
      const repoRoot = need(flags, 'repo-root');
      let result;
      try {
        result = discoverRuns({ repoRoot, rootsArg: flags.roots ?? null });
      } catch (e) {
        die(`runs list: ${e.message}`, 1);
      }
      // Porcelain shape mirrors the engine's per-bundle record verbatim under `runs`, plus the isolated
      // per-bundle/per-root `warnings` the scan collected.
      // The same completion/visibility projection every surface uses, per discovered run.
      const runs = result.runs.map((r) => {
        const evs = readEventsSafe(r.bundleDir);
        let st = null;
        try { st = parseState(fs.readFileSync(r.statePath, 'utf8')); } catch { st = null; }
        return {
          ...r,
          completion_class: st?.status === 'archived' ? completionClass(st) : null,
          pushed: archivePushedOf(evs),
        };
      });
      out({
        runs,
        inventory_sha256: inventoryDigest(result.runs),
        warnings: result.warnings,
        obligations: openObligations(repoRoot),
      });
      break;
    }
    case 'set-discovery': {
      // F5: the WRITE side of the <MAIN>/docs/masterplan/.discovery.yml ARTIFACT-class roots config (NOT run
      // state — no CD-7 concern, no lock, no event). Add or remove ONE persistent discovery root, round-tripping
      // through the tolerant lib/runs.mjs parser/serializer. Exactly one of --add-root/--remove-root is required.
      const repoRoot = need(flags, 'repo-root');
      const addRoot = typeof flags['add-root'] === 'string' ? flags['add-root'] : undefined;
      const removeRoot = typeof flags['remove-root'] === 'string' ? flags['remove-root'] : undefined;
      if ((addRoot === undefined) === (removeRoot === undefined)) {
        die('set-discovery: pass exactly one of --add-root=<path> or --remove-root=<path>', 1);
      }
      const rawRoot = addRoot !== undefined ? addRoot : removeRoot;
      let root = String(rawRoot).trim();
      if (!root) die('set-discovery: root path must be non-empty', 1);
      // Canonicalize the root when it exists so add/remove round-trip and symlink aliases collapse; keep the
      // raw text when it does not resolve (a moved/deleted root must stay removable).
      try { if (fs.existsSync(root)) root = fs.realpathSync(root); } catch { /* keep textual */ }
      const cfgPath = discoveryConfigPath(repoRoot);
      const { roots: current } = readDiscoveryConfig(repoRoot);
      const action = addRoot !== undefined ? 'add' : 'remove';
      const updated = action === 'add' ? addDiscoveryRoot(current, root) : removeDiscoveryRoot(current, root);
      const changed = updated.length !== current.length || updated.some((r, i) => r !== current[i]);
      try {
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(cfgPath, serializeDiscoveryConfig(updated));
      } catch (e) {
        die(`set-discovery: cannot write ${cfgPath}: ${e.message}`, 1);
      }
      out({ config: cfgPath, action, root, roots: updated, changed });
      break;
    }
    case 'status': {
      // Base one-bundle state summary + plan-graph refs block. READ-ONLY: no lock, no event,
      // no CD-7 write. This is the base surface the discovery subsystem later EXTENDS with an
      // other-runs block — keep it self-contained so that extension is additive.
      const p = need(flags, 'state');
      // A9 (2026-08-30): read via the die-convention readText so a missing state file exits 2 with
      // 'cannot read state file: <p>' instead of an uncaught ENOENT stack trace.
      const state = parseState(readText(p));
      const tasks = state.tasks ?? [];
      const done = tasks.filter((t) => t.status === 'done' && taskEpisodeEligibleForCompletion(p, state, t)).length;
      // Refs are a status concern (which bundles this one links to); rendering the links is not.
      // listRefs echoes stored entries verbatim: { slug, label?, repo? } under back/forward.
      const refs = listRefs(state);
      // F5: extend the base status with an `other runs` block — non-archived bundles discovered across
      // MAIN + nested/enclosing git repos (+ any configured .discovery.yml roots), EXCLUDING this bundle.
      // The multi-bundle picker still operates on MAIN-repo bundles only; this is surfacing, not takeover.
      // Fully isolated: any discovery failure degrades to an empty list so a broken foreign bundle never
      // takes down the current session's own status. Discovery de-dupes by (realpath(repo root), slug).
      let other_runs = [];
      try {
        const mainRoot = deriveDefaultTargetRepo(p);
        let selfCanon;
        try { selfCanon = fs.realpathSync(p); } catch { selfCanon = path.resolve(p); }
        const { runs } = discoverRuns({ repoRoot: mainRoot });
        other_runs = runs
          .filter((r) => !r.archived)
          .filter((r) => {
            let rc;
            try { rc = fs.realpathSync(r.statePath); } catch { rc = path.resolve(r.statePath); }
            return rc !== selfCanon;
          })
          .map((r) => ({
            repo: r.repo,
            slug: r.slug,
            status: r.status,
            phase: r.phase,
            tasks: { done: r.tasks_done, total: r.tasks_total },
            last_activity: r.last_activity,
            owner: r.owner,
          }));
      } catch {
        other_runs = [];
      }
      const statusEvents = readEventsSafe(path.dirname(p));
      let obligations = [];
      try { obligations = openObligations(deriveDefaultTargetRepo(p)); } catch { obligations = []; }
      out({
        slug: state.slug ?? null,
        status: state.status ?? null,
        completion_class: state?.status === 'archived' ? completionClass(state) : null,
        pushed: archivePushedOf(statusEvents),
        phase: state.phase ?? null,
        tasks: { done, total: tasks.length },
        refs,
        obligations,
        other_runs,
      });
      break;
    }
    case 'refs': {
      // F1: (repo,slug)-identified bidirectional plan-graph refs. This case is the SOLE CD-7 writer of
      // state.refs on the source (--state) AND the resolved target bundle. lib/refs.mjs owns the pure
      // transform (validation, reciprocal construction, idempotent upsert/remove, path/repo resolution);
      // this case owns Guard-D locking on BOTH bundles, the events.jsonl append, and the inline plan.html
      // re-render. Sub-dispatch on the first positional (add|remove|list).
      const sub = positional[0];
      if (sub === 'list') {
        // Read-only JSON — no lock, no write. (Stored slugs are re-validated by the pure core before any
        // path construction elsewhere; list builds no path, so it echoes entries verbatim.)
        out(listRefs(readState(need(flags, 'state'))));
        break;
      }
      if (sub === 'add') {
        performRefsAdd(flags, {
          sourcePath: need(flags, 'state'),
          direction: need(flags, 'direction'),
          targetSlug: need(flags, 'target'),
          subLabel: 'add',
        });
        break;
      }
      if (sub === 'remove') {
        const sourcePath = need(flags, 'state');
        let direction, targetSlug;
        try {
          direction = assertDirection(need(flags, 'direction'));
          targetSlug = validateTargetSlug(need(flags, 'target'));
        } catch (e) {
          die(`refs remove: ${e.message}`, 1);
        }
        let sourceRepoRoot;
        try {
          sourceRepoRoot = deriveDefaultTargetRepo(sourcePath);
        } catch (e) {
          die(`refs remove: ${e.message}`, 1);
        }
        let sourceState;
        try {
          sourceState = readState(sourcePath);
        } catch {
          die(`refs remove: cannot read source bundle ${sourcePath}`, 1);
        }
        const sourceSlug = sourceState.slug;
        // Removal is LENIENT about --repo: match the STORED identity as TEXT, canonicalizing only when the
        // supplied path still exists (a ref to a moved/deleted repo must stay removable — strict add-style
        // validation would make a dangling ref permanently unremovable).
        let targetRepoRoot;
        if (flags.repo !== undefined) {
          targetRepoRoot = String(flags.repo);
          try { if (fs.existsSync(targetRepoRoot)) targetRepoRoot = fs.realpathSync(targetRepoRoot); } catch { /* keep textual */ }
        } else {
          targetRepoRoot = sourceRepoRoot;
        }
        const targetBundlePath = resolveTargetBundlePath(targetRepoRoot, targetSlug);
        const targetResolved = fs.existsSync(targetBundlePath);
        const recipDir = reciprocalDirection(direction);
        const selfRef = (targetRepoRoot === sourceRepoRoot && targetSlug === sourceSlug);
        // Lock the source always; the target only when it resolves (an unresolvable target is source-only).
        const bundles = [{ statePath: sourcePath, repo: sourceRepoRoot, slug: sourceSlug, role: 'source' }];
        if (targetResolved && !selfRef) bundles.push({ statePath: targetBundlePath, repo: targetRepoRoot, slug: targetSlug, role: 'target' });
        const release = acquireRefsLocks(bundles, flags, 'remove');
        let renderOk = true;
        let sChanged = false;
        let tChanged = false;
        try {
          // Source side: drop the entry keyed on (targetRepoRoot, targetSlug). buildEntry reproduces the
          // exact stored (repo,slug) key (label is irrelevant to the match).
          const srcEntry = buildEntry({ slug: targetSlug, entryRepoRoot: targetRepoRoot, holdingRepoRoot: sourceRepoRoot });
          const s = removeRef(sourceState, direction, srcEntry, sourceRepoRoot);
          sChanged = s.changed;
          if (targetResolved) {
            const targetState = readState(targetBundlePath);
            const recipEntry = buildEntry({ slug: sourceSlug, entryRepoRoot: sourceRepoRoot, holdingRepoRoot: targetRepoRoot });
            const t = removeRef(targetState, recipDir, recipEntry, targetRepoRoot);
            tChanged = t.changed;
            if (t.changed) writeState(targetBundlePath, t.state); // target-then-source (atomic per file)
          } else {
            process.stderr.write(`refs remove: target bundle ${targetBundlePath} did not resolve — removing the SOURCE side only and WARNing (dangling ref cleanup)\n`);
          }
          if (s.changed) writeState(sourcePath, s.state);
          const ts = new Date().toISOString();
          // Skip the event on an idempotent no-op; source-only when the target didn't resolve.
          if (tChanged) appendEvent(targetBundlePath, { type: 'refs_removed', ts, direction: recipDir, slug: sourceSlug });
          if (sChanged) appendEvent(sourcePath, { type: 'refs_removed', ts, direction, target: targetSlug });
          if (sChanged && !rerenderRefsHtml(sourcePath, 'remove')) renderOk = false;
          if (tChanged && !rerenderRefsHtml(targetBundlePath, 'remove')) renderOk = false;
        } finally {
          release();
        }
        out({ refs: 'remove', direction, target: targetSlug, source_changed: sChanged, target_changed: tChanged, target_resolved: targetResolved });
        if (!renderOk) process.exit(1);
        break;
      }
      die(`unknown refs subcommand '${sub ?? ''}' — expected: add | remove | list`, 1);
      break;
    }
    default:
      die(`unknown subcommand: ${cmd ?? '(none)'}`, 2);
  }
}

function coerceId(v) {
  return /^-?\d+$/.test(String(v)) ? Number(v) : v;
}

// Run only when executed directly (`node bin/masterplan.mjs …`), not when imported by tests
// (which need formatBanner/applyPlanIndex without triggering the CLI dispatch + process.exit).
function isMain() {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false; // argv[1] not a real path (e.g. `node --test`) -> imported, not executed
  }
}
if (isMain()) {
  main().catch((err) => {
    die(err && err.message ? err.message : String(err), 1);
  });
}
