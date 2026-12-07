// lib/dispatch-wave.mjs — the `dispatch_fabric` op consumer (`mp dispatch-wave`).
//
// Deterministic, zero-LLM-token wave dispatcher. Waves launch as NATIVE SPAWN
// PLANS: per-task descriptors the orchestrating harness executes with its own
// parallel subagent API, each pinned to a governed lane resolved from the
// host dispatch map (C1 — class to agent role and lane, never a guessed
// model). Results feed the SAME
// record-result transaction every dispatch vehicle uses.
//
// Flow (dispatchWaveViaFabric) — thin orchestrator over named stage helpers:
//   gateAndValidate   — fabric flag + active_run launching marker + wave key;
//                       redrive 'dispatched' records; reuse pending/recorded.
//                       WAVE-DISPATCH IDEMPOTENCY (review-mandated): stable key
//                       (run_id, wave, 'dispatch_fabric') with atomic create-or-
//                       return-existing over wave-<N>.dispatch.json (O_EXCL create
//                       + tmp/rename). Statuses: pending (never re-dispatch;
//                       `--takeover` supersedes), dispatched (re-drive record-
//                       result only), recorded (attempt N+1 when work remains).
//                       Each launch claims wave-<N>.dispatch.attempt-<K> before publication.
//   resolveWaveContext — prepareWave (same seam as `mp continue`; routing not
//                       forked here) + fingerprint; routing_inputs frozen at
//                       attempt-1 create and reused on retries.
//   buildDescriptors  — one fabric work item per routed task (buildWorkItem)
//                       with handoff key from the launch-time input fingerprint
//                       over the run's EXISTING worktree.
//   acquireAndWatch   — Guard D ownership (acquireOwner/heartbeatOwner; owner_lock=off
//                       escape hatch); attempt/token; watch baseline + precheck;
//                       pending record + review_context freeze BEFORE launch.
//                       Blocked/lost ownership THROWS.
//   buildNativePlan   — returns the spawn-plan descriptors for harness spawn;
//                       crash recovery via probeWaveToken, not re-dispatch.
//
// Boundary notes: same git-in-bin seam as continue/record-result (LOCAL git only,
// via captureInputFingerprint / recordWaveResult). Guard D: the caller resolves
// owner identity (bin); acquireAndWatch acquires + heartbeat-confirms before any
// launch transition, and recordWaveResult heartbeats it again.

import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { readState, appendEvent, loadBundleEvents, waveDispatchRecordPath, writeWaveDispatchRecord, readWaveDispatchRecord } from './bundle.mjs';
export { waveDispatchRecordPath, writeWaveDispatchRecord, readWaveDispatchRecord } from './bundle.mjs';
import { buildWaveLaunchContext, captureInputFingerprint } from './wave.mjs';
import { gitEnv } from './config.mjs';
import { pathWithinDeclaredScope } from './declared-scope.mjs';
import { readScopeEvents } from './scope-authorization.mjs';
import { completedRetryFiles, isNativeRetry, retryPathFingerprint, retryStatus } from './retry-scope.mjs';
import { normalizeReviewMode } from './dispatch/ops.mjs';
import { reviewCompletedTasks, taskReviewBlocksWave, isUsableBlockingReview, isCompleteBlockingReview } from './task-review.mjs';
import { captureWorkingReview } from './working-diff.mjs';
export { captureFullWorkingDiff } from './working-diff.mjs';
import { recordWaveResult, authorizeRecording, COMMITTED_REVIEW_REWORK,
  standingReworkBlocks, unchangedReviewAsk, blockingReviewSummary } from './wave-commit.mjs';
import { hasWaveRecording } from './wave-recording.mjs';
import { assertPrimaryBundle, episodeSubject, assertCanonicalRestart, reviewEpisodeIntent,
  restartedEpisodeSubject, assertEpisodeReviewBinding, validateTaskReviews } from './review-episode.mjs';
import { sanitizeNotNeededSummary } from './reentry-guard.mjs';
import {
  RECOVERY_CAPTURE_FORMAT,
  canonicalRepoIdentity,
  captureStableCommittedDiff,
  encodeRecoveryDiff,
  resolveCommitOid,
  isAncestor,
  fingerprintReviewContext,
  validateRecoveryTaskSet,
  buildRecoveryIdentity,
  validateRecoveryReceipt,
} from './recovery-controller.mjs';
import { stableStringify, sha256hex } from './canonical.mjs';
import {
  captureWatchBaseline,
  writeWatchBaseline,
  precheckWatchList,
  runGit,
} from './watch-integrity.mjs';
import { acquireOwner, heartbeatOwner } from './owner-fs.mjs';
import { isPidAlive } from './seed-lock.mjs';
import { CONTRACT_VERSION, DEFAULT_SKYNET_VERIFY_ALLOWLIST } from './dispatch/verify-transport.mjs';
import { buildWorkItem } from './dispatch/dispatch-digest.mjs';
import { discoverDispatchMap, resolveUsecase, resolvePhase, assertConfiguredDispatchMap } from './dispatch/routing-policy.mjs';
import { readEnv } from './config.mjs';
import {
  buildFabricLocus,
  canonicalizeScopePaths,
  rewriteVerifyForSibling,
} from './dispatch/multi-repo.mjs';

/** Pinned key-scheme version for the wave-dispatch idempotency record. */
export const WAVE_DISPATCH_KEY_VERSION = 'mp-wave-dispatch-v1';

/** The op this record substrate serves (the third key component, fixed). */
const WAVE_DISPATCH_OP = 'dispatch_fabric';

// ---------------------------------------------------------------------------
// Native spawn path — the ONLY launch path
// ---------------------------------------------------------------------------
//
// Every wave launches as a SPAWN PLAN: per-task descriptors the orchestrating
// harness executes with its own parallel subagent API, each pinned to the
// governed lane the repo-local routing policy resolves for the task class.
//
// TWO-PHASE LAUNCH MARKER. The failure this guards is a crash in the window between
// "children are running" and "their handles are durable", which otherwise looks
// identical to "nothing was dispatched" and invites a double-dispatch over live
// workers. Phase 1 persists a unique wave token BEFORE any child starts; every child
// carries it in its label and prompt. Phase 2 appends the handles as they come back.
// Recovery queries the harness job list for the token FIRST — any live match means
// children exist, so re-dispatch is refused regardless of what the handles say.

/** Prefix for the per-attempt wave token embedded in child labels/prompts. */
export const WAVE_TOKEN_PREFIX = 'mp-wave';

/**
 * Compose the unique per-attempt wave token. Attempt is part of the token so a
 * recover_wave retry's children are distinguishable from the attempt they replaced.
 */
export function composeWaveToken(runId, wave, attempt) {
  const slug = String(runId).replace(/[^A-Za-z0-9._-]/g, '-');
  return `${WAVE_TOKEN_PREFIX}-${slug}-w${wave}-a${attempt}`;
}


/** Resolve implementation intent from C1 on each dispatch; only built-in operations
 * may use the host-native unconfigured route on non-Pi hosts. */
export function resolveClassRouting(taskClass, { policy = null, host = 'pi', discoveryOptions = {} } = {}) {
  const discovery = policy
    ? { status: 'configured', path: null, schema: policy.schema, policy }
    : discoverDispatchMap({ host, ...discoveryOptions });
  if (discovery.status !== 'configured') {
    if (host === 'pi' || taskClass !== 'bounded-edit') {
      throw new Error(`dispatch: ${host} has no C1 dispatch map for task ${taskClass}; unknown task intent cannot be downgraded`);
    }
    return { phase: 'implement', agent: 'builder',
      routing_map: { status: discovery.status, path: discovery.path, schema: discovery.schema },
      model_source: 'host-native', resolved: true };
  }
  if (!taskClass || !Object.hasOwn(discovery.policy.usecases, taskClass)) {
    throw new Error(`dispatch: unsupported legacy class ${JSON.stringify(taskClass)}; migrate persisted task class to a canonical C1 use case`);
  }
  const intent = resolveUsecase(taskClass, { policy: discovery.policy });
  return { ...intent, routing_map: { status: discovery.status, path: discovery.path, schema: discovery.schema },
    model_source: host === 'pi' ? 'pi-governed' : 'host-native', resolved: true };
}

/**
 * Build the native spawn plan for a wave: one descriptor per routed task.
 *
 * Each descriptor carries the host-owned routing intent, agent role, edit locus,
 * file scope, prompt, and badge rendered by the TUI. The wave token rides in
 * both the label and prompt so recovery can find children in the harness job list.
 *
 * @returns {{token: string, concurrency: number, tasks: object[]}}
 */
export function buildNativeSpawnPlan({
  tasks,
  descriptors,
  token,
  concurrency,
  policy = null,
  host = 'pi',
  discoveryOptions = {},
  _resolve = resolveClassRouting,
} = {}) {
  const spawns = (tasks ?? []).map((t, i) => {
    const desc = descriptors?.[i] ?? {};
    if (Object.hasOwn(desc, 'model') || Object.hasOwn(desc, 'chain'))
      throw new Error(`dispatch: task ${t.id} has a legacy model/chain descriptor; explicit migration required before launch`);
    if (desc.phase && desc.phase !== 'implement') throw new Error(`dispatch: unknown implementation phase ${desc.phase}`);
    if (desc.usecase && desc.usecase !== (t.class ?? 'bounded-edit')) throw new Error(`dispatch: descriptor usecase ${desc.usecase} conflicts with task class`);
    const routing = _resolve(t.class ?? 'bounded-edit', { policy, host, discoveryOptions });
    return {
      task_id: t.id,
      label: `${token}/t${t.id}`,
      token,
      agent: routing.agent,
      class: t.class ?? 'bounded-edit',
      ...(routing.usecase ? { usecase: routing.usecase } : {}),
      phase: 'implement',
      routing_map: routing.routing_map,
      model_source: routing.model_source,
      ...(routing.vocabulary ? { vocabulary: routing.vocabulary } : {}),
      ...(desc.stakes ? { stakes: desc.stakes } : {}),
      ...(desc.raiseTier !== undefined ? { raiseTier: desc.raiseTier } : {}),
      ...(desc.raiseEffort !== undefined ? { raiseEffort: desc.raiseEffort } : {}),
      ...(desc.independentOf !== undefined ? { independentOf: desc.independentOf } : {}),
      ...(desc.noSubstitute ? { noSubstitute: true } : {}),
      ...(desc.blocking !== undefined ? { blocking: desc.blocking } : {}),
      ...(desc.subject ? { subject: desc.subject } : {}),
      // `repo` is what buildWorkItem names the run's existing worktree path; reading only
      // `cwd` here left every native descriptor with cwd:null, so the harness had to be told
      // the worktree path out of band at the spawn boundary (e2e finding 2). Accept both, so
      // the harness spawns children IN the wave's locus without being told twice.
      cwd: desc.cwd ?? desc.repo ?? null,
      branch: desc.branch ?? null,
      files: desc.files ?? t.files ?? [],
      verify_commands: desc.verify_commands ?? t.verify_commands ?? [],
      handoff_key: desc.handoff_key ?? null,
      create_files: desc.create_files ?? true,
      review: desc.review ?? null,
      prompt: renderSpawnPrompt(t, desc, token),
      badge: { class: t.class ?? 'bounded-edit', backend: 'native' },
      routing_resolved: routing.resolved,
      ...(routing.resolved ? {} : { routing_reason: routing.reason }),
    };
  });
  return { token, concurrency: normalizeWaveConcurrency(concurrency, spawns.length), tasks: spawns };
}

/** The child's brief. The token is embedded so recovery can find it by job-list match. */
function renderSpawnPrompt(task, desc, token) {
  const files = (desc.files ?? task.files ?? []).map((f) => `  - ${f}`).join('\n');
  const verify = (desc.verify_commands ?? task.verify_commands ?? []).map((c) => `  - ${c}`).join('\n');
  return [
    `[${token}] masterplan wave task ${task.id}`,
    '',
    task.description ?? '',
    '',
    'Files in scope (edit NOTHING else):',
    files || '  (none declared)',
    '',
    'Verification (must pass before you report done):',
    verify || '  (none declared)',
    '',
    // NOT "commit locally": the wave transaction owns the code-side commit (record-result's
    // split commit, code→worktree / state→MAIN), and the cross-locus watch fails the wave
    // on ANY child HEAD move — a child that committed made its work invisible to the
    // after-capture while moving the repo out from under the transaction. The old wording
    // told children to do the one thing integrity rejects, so an obedient child broke the
    // wave: `commits.code:null` with a HEAD-move violation (e2e finding 3, A3).
    'Report concrete evidence. Leave your work uncommitted — the wave commits it. Never commit or push.',
  ].join('\n');
}

/**
 * Bounded concurrency, shared by both paths. MP_DISPATCH_WAVE_CONCURRENCY overrides the
 * default of 8 (policy fanout max_concurrency). Never exceeds the task count.
 */
export function normalizeWaveConcurrency(requested, taskCount) {
  const envRaw = Number(readEnv('MP_DISPATCH_WAVE_CONCURRENCY'));
  const base = Number.isFinite(requested) && requested > 0
    ? requested
    : (Number.isFinite(envRaw) && envRaw > 0 ? envRaw : 8);
  return Math.max(1, Math.min(Math.floor(base), Math.max(taskCount || 1, 1)));
}

/**
 * Recovery probe: do children from `token` still exist in the harness job list?
 * Called BEFORE any re-dispatch decision — a live match means the two-phase window
 * was survived by real workers, and re-dispatching would double them.
 *
 * The job list is supplied by the caller (the harness owns it); a null/failed listing
 * is treated as UNKNOWN and blocks re-dispatch, never as "no children".
 *
 * @returns {{state: 'live'|'none'|'unknown', matches: object[], reason: string|null}}
 */
export function probeWaveToken(token, jobs) {
  if (!token) return { state: 'unknown', matches: [], reason: 'no wave token recorded' };
  if (!Array.isArray(jobs)) return { state: 'unknown', matches: [], reason: 'harness job list unavailable' };
  const matches = jobs.filter((j) => {
    const hay = `${j?.label ?? ''} ${j?.name ?? ''} ${j?.prompt ?? ''} ${j?.id ?? ''}`;
    return hay.includes(token);
  });
  const live = matches.filter((j) => {
    const s = String(j?.status ?? '').toLowerCase();
    return s === '' || s === 'running' || s === 'pending' || s === 'in_progress';
  });
  if (live.length) return { state: 'live', matches: live, reason: null };
  return { state: 'none', matches, reason: null };
}

// ---------------------------------------------------------------------------
// Wave-dispatch key + record substrate (single-writer, inside the run bundle)
// ---------------------------------------------------------------------------

/**
 * Compose the stable wave-dispatch idempotency key: (run_id, wave, 'dispatch_fabric').
 * Same ':'-encoding as lib/fabric-idempotency.mjs composeHandoffKey so the key is
 * unambiguous under simple string splitting.
 *
 * @param {string|number} runId — bundle/run slug
 * @param {number} wave         — integer wave id
 * @returns {string} 'mp-wave-dispatch-v1:<run>:<wave>:dispatch_fabric'
 */
export function composeWaveDispatchKey(runId, wave) {
  if (runId == null || String(runId).length === 0) {
    throw new TypeError('composeWaveDispatchKey: runId is required');
  }
  if (!Number.isInteger(wave)) {
    throw new TypeError(`composeWaveDispatchKey: wave must be an integer (got ${JSON.stringify(wave)})`);
  }
  const enc = (s) => String(s).replaceAll('%', '%25').replaceAll(':', '%3A');
  return `${WAVE_DISPATCH_KEY_VERSION}:${enc(runId)}:${wave}:${WAVE_DISPATCH_OP}`;
}

/**
 * ATOMIC create-or-return-existing: O_EXCL ('wx') create so exactly one caller
 * ever creates the record for a key — the loser reads the winner's record back.
 *
 * @returns {{ created: boolean, record: object }}
 */
export function createWaveDispatchRecord(bundleDir, record) {
  const p = waveDispatchRecordPath(bundleDir, record.wave);
  try {
    fs.writeFileSync(p, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    return { created: true, record };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    return { created: false, record: readWaveDispatchRecord(bundleDir, record.wave) };
  }
}

/** Archive the current attempt into a history entry (a stuck 'pending' taken over is marked superseded). */
function archiveAttempt(record, superseded) {
  const { history, ...current } = record;
  return superseded && current.status === 'pending'
    ? { ...current, status: 'superseded' }
    : current;
}

/** Append-only attempt-marker path, shared by the first launch and every retry. */
function waveDispatchAttemptMarkerPath(bundleDir, wave, attempt) {
  return path.join(bundleDir, `wave-${wave}.dispatch.attempt-${attempt}`);
}

/**
 * Publish a complete claim with an exclusive hard link. An existing claim is
 * never overwritten or removed, even when its process died before publication
 * of the dispatch record. Only the claimant can publish that attempt's watch
 * baseline and dispatch record.
 *
 * @returns {{ claimed: boolean }}
 */
export function claimAttemptMarker(bundleDir, wave, attempt, meta = {}) {
  const p = waveDispatchAttemptMarkerPath(bundleDir, wave, attempt);
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const text = JSON.stringify({ wave, attempt, claimed_at: new Date(meta.now ?? Date.now()).toISOString(),
    key: meta.key ?? null, session: meta.session ?? null, pid: meta.pid ?? process.pid,
    host: meta.host ?? os.hostname(), wave_token: meta.waveToken ?? null }) + '\n';
  const fd = fs.openSync(tmp, 'wx');
  try {
    try { fs.writeFileSync(fd, text, 'utf8'); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, p); }
    catch (err) {
      if (err.code === 'EEXIST') return { claimed: false };
      throw err;
    }
    return { claimed: true };
  } finally {
    fs.unlinkSync(tmp);
  }
}

function readAttemptClaim(bundleDir, wave, attempt) {
  try {
    return JSON.parse(fs.readFileSync(waveDispatchAttemptMarkerPath(bundleDir, wave, attempt), 'utf8'));
  } catch {
    return null; // an unreadable claim is never proof that the claimant died
  }
}

// ---------------------------------------------------------------------------
// Guard D — ownership before any dispatching transition (review finding 1)
// ---------------------------------------------------------------------------

/**
 * Acquire + heartbeat-confirm run ownership with the SAME owner-fs helpers
 * continue.mjs (acquire/confirm pair) and recordWaveResult (strict heartbeat)
 * use. Honors the seeded escape hatch (owner_lock=off). THROWS on blocked/lost —
 * "exits loudly": a dispatch must never proceed under another session's lock,
 * and there is no auto-steal here (ownership conflicts resolve at `mp continue`'s
 * owner-blocked gate, where --force is the explicit user-approved takeover).
 */
function assertDispatchOwnership(state, bundleDir, self, { now, ttlMs } = {}) {
  if (state.concurrency?.owner_lock === 'off') return;
  if (!self) {
    throw new Error('dispatch-wave: owner identity required (Guard D is on) — pass --session / set CLAUDE_CODE_SESSION_ID or PI_SESSION_ID, or seed with --owner-lock=off');
  }
  const acq = acquireOwner(bundleDir, self, { now, ttlMs });
  if (acq.outcome === 'blocked') {
    throw new Error(`dispatch-wave: bundle is owned by another live session (${acq.incumbent?.session ?? 'unknown'}@${acq.incumbent?.host ?? '?'}) — refusing to dispatch; resolve ownership at \`mp continue\`'s owner-blocked gate (its --force is the explicit takeover) first`);
  }
  const hb = heartbeatOwner(bundleDir, self, { now });
  if (hb.outcome !== 'held-by-self') {
    throw new Error(`dispatch-wave: run ownership lost mid-turn (${hb.reason ?? hb.outcome}) — refusing to dispatch`);
  }
}

// ---------------------------------------------------------------------------
// Per-task adversary review (config-gated; the fabric parity of L2's review())
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// The dispatcher
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} DispatchWaveOptions
 * @property {string}  statePath      — bundle state.yml path (required)
 * @property {object}  [self]         — Guard D owner identity (acquired/heartbeated before any dispatching transition)
 * @property {number}  [now]          — clock override (ms)
 * @property {number}  [ttlMs]        — Guard D ownership TTL override
 * @property {number}  [wave]         — wave override for record queries when the marker is gone
 * @property {boolean} [takeover]     — supersede a stuck 'pending' attempt (operator-confirmed dead)
 * @property {boolean} [codexSuppressed] — §0 host-detect fact, threaded for routing-input parity with `mp continue`
 * @property {object}  [policy]        — injected routing policy (tests; default repo copy / MP_ROUTING_POLICY)
 * @property {Function}[_record]           — injectable recordWaveResult seam (tests)
 * @property {Function}[_captureFingerprint] — injectable captureInputFingerprint seam (tests)
 */

/**
 * Dispatch the active wave as a native spawn plan: per-task descriptors the
 * orchestrating harness executes with its parallel subagent API, results
 * recorded via the standard record-result transaction.
 *
 * Idempotent on the wave-dispatch key (run_id, wave, 'dispatch_fabric'): the
 * record is persisted BEFORE launch; a retry after an accepted-but-unobserved
 * launch returns the existing record and never double-dispatches. See the
 * module header for the full status lifecycle.
 *
 * @param {DispatchWaveOptions} opts
 * @returns {Promise<object>} one result JSON the shell prints (outcome-first)
 */
// Task 8 owns panel seats, retry and adjudication. This producer emits one
// critical descriptor; it cannot pretend to be the panel coordinator.
export function reviewChallengeIntent(policy, host = 'pi', discoveryOptions = {}) {
  const discovery = policy
    ? { status: 'configured', path: null, schema: policy.schema, policy }
    : discoverDispatchMap({ host, ...discoveryOptions });
  const routing_map = { status: discovery.status, path: discovery.path, schema: discovery.schema };
  if (discovery.status === 'unconfigured') {
    return { phase: 'challenge', agent: 'breaker', routing_map, model_source: 'host-native' };
  }
  return { ...resolvePhase('challenge', { policy: discovery.policy }), routing_map,
    model_source: host === 'pi' ? 'pi-governed' : 'host-native' };
}

/** Explicit operator decision, never a review receipt. Guard D serializes the atomic record rewrite. */
export function disposeReviewEpisode({ statePath, wave, taskId, disposition, reason, self = null, now, ttlMs } = {}) {
  if (!statePath || !Number.isInteger(wave) || wave < 0 || !Number.isInteger(taskId) || taskId < 0)
    throw new Error('episode-disposition: state, nonnegative wave and task-id are required');
  if (!['retire', 'restart'].includes(disposition)) throw new Error('episode-disposition: expected retire or restart');
  if (disposition === 'retire' && (typeof reason !== 'string' || !reason.trim()))
    throw new Error('episode-disposition: retire requires a nonempty reason');
  if (disposition === 'restart' && reason !== undefined)
    throw new Error('episode-disposition: restart does not take a reason');
  const state = readState(statePath);
  const { bundleDir, main } = assertPrimaryBundle(statePath, state);
  assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
  const record = readWaveDispatchRecord(bundleDir, wave);
  if (!record || record.key !== composeWaveDispatchKey(state.slug, wave) || !record.review_context?.enabled ||
      !record.review_context.tasks?.some((task) => String(task.task_id) === String(taskId)))
    throw new Error('episode-disposition: no matching durable review slot');
  const old = record.review_context.episodes?.[String(taskId)];
  if (!old || typeof old !== 'object' || Array.isArray(old))
    throw new Error('episode-disposition: no identifiable episode entry; ambiguity refused');
  const prior = old.disposition;
  if (prior) {
    assertCanonicalRestart(old, { main, bundleDir, wave }, taskId);
    if (prior.kind !== disposition || (disposition === 'retire' && prior.reason !== reason.trim()))
      throw new Error('episode-disposition: conflicting re-apply refused');
    return { wave, task_id: taskId, disposition: prior };
  }
  if (!old.hold && old.subject) throw new Error('episode-disposition: already active on a persisted subject');
  const decided = disposition === 'retire'
    ? { kind: 'retire', reason: reason.trim(), reviewed: false }
    : { kind: 'restart', subject: episodeSubject(main, bundleDir, wave, taskId, '/restart-1'),
      lineage: { wave, task_id: taskId }, reviewed: false };
  writeWaveDispatchRecord(bundleDir, wave, {
    ...record, review_context: { ...record.review_context, episodes: {
      ...record.review_context.episodes, [String(taskId)]: { ...old, disposition: decided },
    } },
  });
  return { wave, task_id: taskId, disposition: decided };
}

/**
 * Native-path review ingestion. Runs the same centralized reviewCompletedTasks
 * flow the native review seam uses, using review_context frozen into the wave-dispatch
 * record at plan time. Returns a NEW result object; never mutates the caller's.
 * Old records without review_context (or with enabled:false) are a pure no-op.
 */
/**
 * Native adversarial review seam for a wave's completed tasks.
 *
 * Two-phase orchestrator contract (harness-native; no transport in this module):
 *   Phase A (no providedReviews): enrich each done task with review_input
 *     (edit-locus working diff + sha) and return pending_reviews spawn
 *     descriptors — one per unreviewed task, class 'adversary' resolved from
 *     the routing policy — under review_outcome:'native-review-pending'. The
 *     orchestrator runs them with harness-native subagents.
 *   Phase B (providedReviews supplied): ingest the orchestrator-collected
 *     review records through the same reviewCompletedTasks engine. A missing
 *     provided review fails closed as an 'error' review — never a silent
 *     approve.
 *
 * Without onReviewEvents, a fresh ordinary Phase B batch appends review events
 * before the recorder decides (a standing block holds those events back, and a
 * reused durable review appends nothing), so the recorder's "nothing was written"
 * covers only its own writes. The command flow passes onReviewEvents and writes
 * nothing on a partial-recording refusal.
 *
 * COMMITTED-RECOVERY MODE (recoverySelector supplied): the recovery controller
 * is a separate explicit path for resuming a wave whose work was already
 * committed to a recovered HEAD (clean tree, frozen base). It validates the
 * explicit selector (expected repo + full HEAD) against the frozen
 * review_context, captures the deterministic base→HEAD diff, and requires every
 * Phase B receipt to carry the full recomputed identity. In this mode review
 * events are DEFERRED until recordWaveResult (identity/ownership validated).
 *
 * @param {{ statePath: string, result: object, providedReviews?: Object<string,object>|null,
 *           policy?: object|null, now?: number, skillRoot?: string, self?: object|null, ttlMs?: number,
 *           recoverySelector?: {repo: string, head: string}|null, worktree?: string,
 *           onReviewEvents?: function }} opts
 */
export async function reviewNativeResult({
  statePath, result, providedReviews = null, policy = null, now = Date.now(), skillRoot,
  recoverySelector = null, host = 'pi', discoveryOptions = {}, self = null, ttlMs, worktree, onReviewEvents,
} = {}) {
  if (!statePath || result == null) return result;
  const absState = path.resolve(statePath);
  const state = readState(absState);
  if (state.active_run?.review_recovery && !recoverySelector) throw new Error(COMMITTED_REVIEW_REWORK);
  const { main } = assertPrimaryBundle(absState, state);
  const wave = Number.isInteger(result?.wave)
    ? result.wave
    : (Number.isInteger(state.active_run?.wave) ? state.active_run.wave : null);
  if (!Number.isInteger(wave)) return result;
  const bundleDir = path.dirname(absState);
  let record = readWaveDispatchRecord(bundleDir, wave);
  const ctx = record?.review_context;
  if (!ctx?.enabled) {
    // Explicit recovery with absent/disabled review context FAILS (never the legacy no-op).
    if (recoverySelector) {
      throw new Error('recovery: review_context is absent or disabled — committed recovery requires the frozen review context (explicit recovery must fail, not take the legacy no-op)');
    }
    return result;
  }

  const transactional = typeof onReviewEvents === 'function';
  // Phase A checks the frozen loci and intent before writing anything, even
  // with no embedded judgments. Existing judgments must pass the same
  // boundary before a heartbeat; the recorder later checks the whole batch.
  if (!recoverySelector && ((transactional && providedReviews == null) || (result.tasks ?? []).some((it) =>
    (it?.digest ?? it)?.status === 'done' && (it.review || it.digest?.review)))) {
    authorizeRecording({ statePath: absState, state, result, worktree, skillRoot, embeddedOnly: true });
  }
  // Phase B checks artifact binding before refreshing ownership. The CLI
  // then uses the recorder's strict heartbeat; standalone ingestion checks
  // ownership itself immediately before projecting/appending review events.
  if (recoverySelector) assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
  const slot = { main, bundleDir, wave };

  const runId = String(state.slug ?? record?.run_id ?? '');
  const contextFingerprint = fingerprintReviewContext(ctx);

  // ----- COMMITTED-RECOVERY MODE ----------------------------------------------
  if (recoverySelector) {
    return reviewCommittedRecovery({
      absState, state, bundleDir, record, ctx, runId, wave,
      contextFingerprint, result, providedReviews, policy, host, discoveryOptions, now, skillRoot,
      selector: recoverySelector, self, ttlMs,
    });
  }

  // ----- NORMAL WORKING-DIFF MODE ---------------------------------------------
  const diffCache = new Map();
  const heads = new Map();
  const items = (result.tasks ?? []).map((item) => {
    const taskId = item?.task_id ?? item?.digest?.task_id;
    const task = (ctx.tasks ?? []).find((t) => String(t.task_id) === String(taskId));
    if (!task || item?.digest?.status !== 'done') return { ...item, task_id: taskId };
    const base = task.base_sha ?? ctx.base_sha;
    const key = JSON.stringify([task.repo, base]);
    if (transactional && base && !heads.has(key)) {
      heads.set(key, assertNativeWorkingHead(task.repo, base));
    }
    // An embedded judgment keeps its ORIGINAL artifact carrier. Phase B may
    // have stripped it; then only the canonical recorded event can bind it.
    // Never attach a newly captured diff to a judgment about older bytes.
    if (item.review || item.digest?.review) return {
      ...item, task_id: task.task_id,
      ...(item.review_input ? { review_input: { ...item.review_input } } : {}),
    };
    const payload = captureWorkingReview(task, ctx, diffCache);
    return {
      ...item,
      task_id: task.task_id,
      review_input: {
        repo: task.repo,
        base: payload.base,
        description: task.description,
        class: task.class,
        diff: payload.diff,
        sha: payload.sha,
      },
    };
  });

  const done = items.filter((it) => it?.digest?.status === 'done');
  const doneUnreviewed = done.filter((it) => !it.review && !it.digest?.review);

  // An old record may prove a never-emitted slot only with an explicit durable
  // empty emission ledger. Missing ledger is ambiguous, not evidence of absence.
  const originalRecord = record;
  if (providedReviews == null && doneUnreviewed.some((it) => !ctx.episodes?.[String(it.task_id)])) {
    const emitted = ctx.emitted_reviews;
    if (!Array.isArray(emitted) || !emitted.every((id) => typeof id === 'string'))
      throw new Error('review episode: no identifiable entry; prior emission ambiguous');
    const episodes = { ...ctx.episodes };
    for (const it of doneUnreviewed) {
      const id = String(it.task_id);
      if (episodes[id]) continue;
      if (emitted.includes(id) || record.history?.length || record.attempt !== 1)
        throw new Error(`review episode task ${id}: ambiguous prior emission; refusing dispatch`);
      episodes[id] = { subject: episodeSubject(main, bundleDir, wave, it.task_id) };
    }
    record = {
      ...record, review_context: { ...ctx, episodes, emitted_reviews: [...new Set([...emitted, ...doneUnreviewed.map((it) => String(it.task_id))])] },
    };
  }

  // Eligibility applies to ALL done items, including embedded reviews. Only the
  // conservative never-emitted allocation above may establish a missing episode.
  for (const it of done) {
    reviewEpisodeIntent(record, it.task_id, {}, slot);
    if (!it.review && !it.digest?.review)
      it.review_input.episode_subject = restartedEpisodeSubject(record, it.task_id);
    for (const review of [it.review, it.digest?.review].filter(Boolean))
      assertEpisodeReviewBinding(record, it.task_id, review);
  }

  const standing = standingReworkBlocks(absState, state, record, new Set(done.map(({ task_id }) => String(task_id))), skillRoot);
  // Phase A — emit native review descriptors for the orchestrator to run.
  if (providedReviews == null) {
    if (standing.length) return standingReviewBlock(result, wave, standing, done);
    if (!transactional) assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
    if (doneUnreviewed.length === 0) return { ...result, tasks: items };
    const challenge = reviewChallengeIntent(policy, host, discoveryOptions);
    const priorFindings = earlierBlockingFindings(absState, record, runId);
    const pending = doneUnreviewed.map((it) => {
      const id = String(it.task_id);
      const priors = priorFindings.get(id);
      const reviewReason = priorReviewReason(it.task_id, priors);
      return {
        ...reviewEpisodeIntent(record, it.task_id, challenge, slot),
        task_id: it.task_id,
        class: 'adversary',
        repo: it.review_input.repo,
        base: it.review_input.base,
        diff_sha: it.review_input.sha,
        already_issued: record.native_review_artifacts?.[id]?.sha === it.review_input.sha,
        ...(priorFindings.has(id) ? { prior_blocking_findings: priors } : {}),
        ...(reviewReason ? { reviewReason } : {}),
        job_id: `${runId}-w${wave}-t${it.task_id}-${it.review_input.sha.slice(0, 12)}`,
      };
    });
    // Pin the first emitted hash for receipts from existing hosts that don't
    // echo diff_sha. A later Phase A must not relabel those receipts. A fresh
    // review on different bytes must carry the new descriptor's diff_sha.
    const pins = { ...record.native_review_artifacts };
    for (const it of doneUnreviewed) {
      const { repo, base, sha } = it.review_input;
      pins[String(it.task_id)] ??= { sha, head: heads.get(JSON.stringify([repo, base])) ?? null };
    }
    if (Object.keys(pins).length !== Object.keys(record.native_review_artifacts ?? {}).length) {
      record = { ...record, native_review_artifacts: pins };
    }
    if (transactional) assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
    publishReviewArtifacts(pending, doneUnreviewed, [main, bundleDir, worktree ?? state.worktree], record);
    if (record !== originalRecord) writeWaveDispatchRecord(bundleDir, wave, record);
    return {
      ...result,
      tasks: items,
      pending_reviews: pending,
      review_outcome: 'native-review-pending',
    };
  }

  // Phase B must not turn a retired or subjectless slot into a success by
  // supplying an otherwise valid-looking review record directly.
  for (const it of doneUnreviewed) {
    reviewEpisodeIntent(record, it.task_id, {}, slot);
    const id = String(it.task_id);
    const receipt = providedReviews[id];
    assertEpisodeReviewBinding(record, it.task_id, receipt);
    const pin = record.native_review_artifacts?.[id];
    const { repo, base, sha } = it.review_input;
    const head = heads.get(JSON.stringify([repo, base]));
    const reportedSha = receipt != null && Object.hasOwn(receipt, 'diff_sha') ? receipt.diff_sha : pin?.sha;
    if (receipt != null && reportedSha === undefined) {
      throw new Error(`review episode task ${id}: receipt is unbound; run Phase A and review its artifact, or supply the reviewed artifact's diff_sha hash`);
    }
    if (receipt != null && reportedSha !== sha) {
      if (head && head !== base && pin?.head && head !== pin.head) throw new Error(workingHeadMessage(repo, base, head));
      throw new Error(`review episode task ${id}: receipt does not bind the current working diff; fresh review required (use Phase A's diff_sha)`);
    }
  }
  if (!transactional && !standing.length) assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
  const provided = new Map(Object.entries(providedReviews).map(([k, v]) => [String(k), v]));
  const jobIdToTask = new Map(doneUnreviewed.map((it) => [
    `${runId}-w${wave}-t${it.task_id}-${it.review_input.sha.slice(0, 12)}`,
    String(it.task_id),
  ]));
  const reviewed = await reviewCompletedTasks({
    statePath: absState,
    runId,
    wave,
    baseSha: ctx.base_sha,
    items: items.filter((it) => !it.review && !it.digest?.review),
    skillRoot,
    callReview: async (args) => {
      const taskId = jobIdToTask.get(args.job_id) ?? String(args.task_id ?? '');
      const rec = provided.get(taskId);
      if (rec == null) {
        throw new Error(`native adversarial review not provided for task ${taskId}`);
      }
      return rec;
    },
    // Read the fresh blockers for the ask, but publish nothing from a refused batch.
    onEvent: standing.length ? () => {} : onReviewEvents,
    now,
  });
  let reviewedIndex = 0;
  const tasks = items.map((item) => {
    if (item.review || item.digest?.review) return item;
    const { review_input, ...fresh } = reviewed[reviewedIndex++];
    return fresh;
  });
  if (standing.length) return standingReviewBlock(result, wave, standing, tasks);
  return { ...result, tasks, review_outcome: 'native-reviews-recorded' };
}

// Round 2+ must name the blocker being rechecked. Round 1 (no prior blockers)
// carries no reviewReason, so a first review is not a re-review.
function priorReviewReason(taskId, findings) {
  if (!Array.isArray(findings) || findings.length === 0) return null;
  const summaries = [];
  for (const finding of findings) {
    if (summaries.length >= 2) break;
    const text = typeof finding === 'string' ? finding : finding?.summary;
    if (typeof text !== 'string' || !text.trim()) continue;
    summaries.push(text.trim());
  }
  let detail = summaries.join('; ');
  if (detail.length > 200) detail = `${detail.slice(0, 197)}...`;
  const prefix = `Verify resolution of prior blocking finding(s) on task ${taskId}`;
  return detail ? `${prefix}: ${detail}` : prefix;
}

// The earlier attempt's outcome identifies reworked tasks; the corresponding
// event keeps blocking findings separate from the combined display findings.
function earlierBlockingFindings(statePath, record, runId) {
  const prior = new Map();
  for (const attempt of [...(record.history ?? [])].reverse()) {
    if (attempt.status !== 'recorded') continue;
    for (const { id } of attempt.record_outcome?.blocking_reviews ?? []) {
      if (prior.has(String(id))) continue;
      const context = attempt.review_context;
      const task = context?.tasks?.find((t) => String(t.task_id) === String(id));
      if (task) prior.set(String(id), { base: task.base_sha ?? context.base_sha,
        subject: restartedEpisodeSubject(attempt, id) });
    }
  }
  const findings = new Map();
  if (!prior.size) return findings;
  for (const { type, data } of loadBundleEvents(statePath)) {
    const id = String(data?.task);
    const match = prior.get(id);
    if (type === 'task_adversary_review' && match && data.run === runId &&
        data.base === match.base && (data.episode_subject ?? null) === match.subject &&
        Array.isArray(data.review?.blocking_findings)) {
      findings.set(id, data.review.blocking_findings);
    }
  }
  return findings;
}

// Every published path is immutable: an outstanding reviewer can never open
// its old descriptor and receive new bytes. The caller owns these scratch files
// once emitted; they are not needed by Phase B or stored in the bundle.
function publishReviewArtifacts(descriptors, items, protectedPaths, record) {
  const temp = fs.realpathSync(os.tmpdir());
  for (const root of new Set([...protectedPaths, ...descriptors.map(({ repo }) => repo)].filter(Boolean))) {
    const rel = path.relative(fs.realpathSync(root), temp);
    if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))) {
      throw new Error('record-result: the review artifact temp directory must be outside the bundle and repositories');
    }
  }
  const uid = process.getuid?.();
  const slot = sha256hex(JSON.stringify([fs.realpathSync(protectedPaths[1]), record.wave, record.attempt, record.wave_token]));
  const dir = path.join(temp, `mp-review-${uid ?? 'local'}-${slot}`);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))) {
    throw new Error('record-result: review artifact directory is not private');
  }
  const written = new Set();
  for (const [i, descriptor] of descriptors.entries()) {
    const file = path.join(dir, `${descriptor.diff_sha}.diff`);
    if (!written.has(file)) {
      // Publish by exclusive link so two Phase A readers cannot see a partial
      // file or replace bytes a previously issued descriptor still names.
      const scratch = fs.mkdtempSync(path.join(dir, '.publish-'));
      const source = path.join(scratch, 'diff');
      try {
        fs.writeFileSync(source, items[i].review_input.diff, { mode: 0o600, flag: 'wx' });
        try { fs.linkSync(source, file); } catch (err) {
          if (err.code !== 'EEXIST' || !fs.lstatSync(file).isFile() ||
              sha256hex(fs.readFileSync(file)) !== descriptor.diff_sha) throw err;
        }
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
      }
      written.add(file);
    }
    descriptor.artifact_file = file;
  }
}

function standingReviewBlock(result, wave, standing, items) {
  const fresh = [];
  const reviewLimitations = new Map();
  for (const { task_id, digest, review: embedded } of items) {
    const review = digest?.review ?? embedded;
    if (digest?.status === 'done' && review && taskReviewBlocksWave(review)) {
      if (!isCompleteBlockingReview(review)) reviewLimitations.set(String(task_id),
        isUsableBlockingReview(review) ? 'incomplete-coverage' : 'no-usable-review');
      fresh.push(blockingReviewSummary(task_id, review));
    }
  }
  return { ...result, review_outcome: 'native-review-blocked',
    review_block: { ...unchangedReviewAsk(wave, standing, fresh, reviewLimitations), recorded: [], cleared: false } };
}

function workingHeadMessage(repo, base, head) {
  return `record-result: ${repo} HEAD ${head} differs from frozen review base ${base}; preserve the task edits and restore the run checkout to the frozen base, or inspect the committed delta and use explicit recovery (--recovery-repo and --recovery-head) for committed work`;
}

function assertNativeWorkingHead(repo, base) {
  const head = resolveCommitOid(repo, 'HEAD');
  // A descendant's changes (whether controller bookkeeping or worker commits)
  // are part of the full frozen-base review. An alternate history is only
  // equivalent if it did not change the checked-out tree at all.
  if (head === base || isAncestor(repo, base, head)) return head;
  try {
    if (runGit(repo, ['rev-parse', '--verify', `${base}^{tree}`]) ===
        runGit(repo, ['rev-parse', '--verify', `${head}^{tree}`])) return head;
  } catch (cause) {
    throw new Error(`${workingHeadMessage(repo, base, head)}; cannot resolve the frozen tree: ${cause.message}`);
  }
  throw new Error(workingHeadMessage(repo, base, head));
}

/**
 * Committed-recovery mode body. Validates the explicit selector against the frozen
 * context, captures the deterministic base→HEAD artifact, and binds every receipt.
 * Returns a result whose `deferred_review_events` must be passed to recordWaveResult;
 * events are NOT appended here.
 */
export async function reviewCommittedRecovery({
  absState, state, bundleDir, record, ctx, runId, wave,
  contextFingerprint, result, providedReviews, policy, host, discoveryOptions, now, skillRoot,
  selector, self = null, ttlMs,
} = {}) {
  // This exported consumer must also guard direct calls, not rely on its wrapper.
  state = readState(absState);
  const primary = assertPrimaryBundle(absState, state);
  bundleDir = primary.bundleDir;
  assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
  const authoritativeRecord = readWaveDispatchRecord(bundleDir, wave);
  const authoritativeCtx = authoritativeRecord?.review_context;
  const authoritativeRunId = String(state.slug ?? '');
  if (!authoritativeRunId || authoritativeRecord?.key !== composeWaveDispatchKey(authoritativeRunId, wave) ||
      !authoritativeCtx?.enabled) {
    throw new Error('recovery: authoritative review_context is absent, disabled or belongs to another run');
  }
  const authoritativeFingerprint = fingerprintReviewContext(authoritativeCtx);
  // Optional legacy caller snapshots are guards only, never the source of truth.
  // The artifact fingerprint deliberately excludes episodes, so compare snapshots too.
  if ((record != null && stableStringify(record) !== stableStringify(authoritativeRecord)) ||
      (ctx != null && stableStringify(ctx) !== stableStringify(authoritativeCtx)) ||
      (contextFingerprint != null && contextFingerprint !== authoritativeFingerprint) ||
      (runId != null && runId !== authoritativeRunId)) {
    throw new Error('recovery: stale caller review context; reread the canonical dispatch record');
  }
  record = authoritativeRecord;
  ctx = authoritativeCtx;
  runId = authoritativeRunId;
  contextFingerprint = authoritativeFingerprint;
  const slot = { main: primary.main, bundleDir, wave };
  const bundle = String(state.slug ?? record?.run_id ?? '');
  const attempt = Number.isInteger(record?.attempt) ? record.attempt : null;

  // 2. Validate the explicit selector + frozen context before capture.
  if (!selector || typeof selector !== 'object') {
    throw new Error('recovery: recoverySelector is required in recovery mode');
  }
  const { repo: expectedRepo, head: expectedHead } = selector;
  if (typeof expectedRepo !== 'string' || expectedRepo.trim() === '') {
    throw new Error('recovery: selector.repo must be a non-empty path');
  }
  if (typeof expectedHead !== 'string' || !/^[0-9a-f]{40}$/.test(expectedHead)) {
    throw new Error('recovery: selector.head must be a full 40-hex commit OID (never derive or accept short OIDs)');
  }

  // Single edit locus: the frozen task set must name exactly one repository, and the
  // canonical identity of that repo must agree with the selector (reject mixed loci).
  const frozenRepos = [...new Set((ctx.tasks ?? []).map((t) => t?.repo).filter(Boolean))];
  if (frozenRepos.length !== 1) {
    throw new Error(`recovery: frozen review_context names ${frozenRepos.length} repositories — recovery supports exactly one edit locus, got ${frozenRepos.join(', ')}`);
  }
  const repo = path.resolve(frozenRepos[0]);
  if (path.resolve(expectedRepo) !== repo) {
    throw new Error(`recovery: selector.repo ${path.resolve(expectedRepo)} does not match the frozen review_context repo ${repo}`);
  }
  const identity = canonicalRepoIdentity(repo);
  if (identity.name !== path.basename(repo)) {
    throw new Error(`recovery: cannot resolve canonical repo identity for ${repo}`);
  }

  // Full HEAD equality + valid commit objects + base ancestry.
  const head = resolveCommitOid(repo, expectedHead);
  if (head !== expectedHead) {
    throw new Error(`recovery: selector.head ${expectedHead} resolves to ${head} — exact HEAD equality required`);
  }
  const bases = [...new Set((ctx.tasks ?? []).map((task) => task.base_sha ?? ctx.base_sha))];
  if (bases.length !== 1) throw new Error('recovery: single edit locus has inconsistent frozen task bases');
  const base = resolveCommitOid(repo, bases[0]);
  if (!isAncestor(repo, base, head)) {
    throw new Error(`recovery: frozen base ${base} is not an ancestor of head ${head} — unrelated ancestry rejected`);
  }
  if (base === head) {
    throw new Error('recovery: frozen base equals head — the committed delta is empty; nothing to review');
  }

  // Shared clean-tree / stable-HEAD artifact boundary (also used by reconcile).
  const diff = captureStableCommittedDiff(repo, base, head);
  const diffSha = sha256hex(diff);

  // Task-set validation (unknown/duplicate tasks, item↔digest disagreement).
  validateRecoveryTaskSet(ctx, result.tasks ?? []);

  // 4. Phase A manifest — one identity per task, carried into every review request.
  const expectedById = new Map();
  const items = (result.tasks ?? []).map((item) => {
    const taskId = item?.task_id ?? item?.digest?.task_id;
    const expected = buildRecoveryIdentity({
      bundle, runId, wave, attempt, contextFingerprint, taskId,
      repo, base, head, diffSha,
    });
    expectedById.set(String(taskId), expected);
    return {
      ...item,
      task_id: taskId,
      review_input: {
        repo,
        base,
        head,
        diff: diff,       // the shared base→HEAD artifact (whole-wave committed delta)
        sha: diffSha,     // sha of the SAME artifact bytes all tasks review
        format: RECOVERY_CAPTURE_FORMAT,
        identity: expected,
      },
    };
  });

  // Phase A — emit identity-bearing recovery descriptors.
  // NOTE: in recovery mode, caller-supplied item.review/digest.review is NEVER authority.
  // recoveryDone recomputes over ALL done tasks (embedded reviews are discarded) so a
  // smuggled approve can never satisfy coverage — only a binding receipt (or an already
  // identity-matched durable event, checked inside reviewCompletedTasks) counts.
  const recoveryDone = items.filter((it) => it?.digest?.status === 'done');
  for (const it of recoveryDone) {
    reviewEpisodeIntent(record, it.task_id, {}, slot);
    it.review_input.episode_subject = restartedEpisodeSubject(record, it.task_id);
  }
  if (providedReviews == null) {
    if (recoveryDone.length === 0) return { ...result, tasks: items };
    const challenge = reviewChallengeIntent(policy, host, discoveryOptions);
    const pending = recoveryDone.map((it) => {
      const captured = Buffer.isBuffer(it.review_input.diff)
        ? it.review_input.diff
        : Buffer.from(it.review_input.diff ?? '');
      return {
        ...reviewEpisodeIntent(record, it.task_id, challenge, slot),
        task_id: it.task_id,
        class: 'adversary',
        repo: it.review_input.repo,
        base: it.review_input.base,
        head: it.review_input.head,
        // Lossless JSON carrier: NEVER put a Buffer here — JSON.stringify would emit
        // `{type:'Buffer',data:[...]}` and the reviewer would not see the artifact bytes.
        diff: encodeRecoveryDiff(captured),
        diff_encoding: 'base64',
        diff_sha: it.review_input.sha,
        format: RECOVERY_CAPTURE_FORMAT,
        identity: it.review_input.identity,
        job_id: `${runId}-w${wave}-t${it.task_id}-${it.review_input.sha.slice(0, 12)}`,
      };
    });
    publishReviewArtifacts(pending, recoveryDone, [primary.main, bundleDir, state.worktree], record);
    return {
      ...result,
      tasks: items,
      pending_reviews: pending,
      review_outcome: 'recovery-review-pending',
    };
  }

  // No direct Phase B receipt can revive a retired or unidentified episode.
  for (const it of recoveryDone) reviewEpisodeIntent(record, it.task_id, {}, slot);
  // Phase B — whole-batch validation BEFORE any event append: validate every provided
  // receipt's identity, then defer the events to recordWaveResult (which re-checks
  // ownership/epoch and appends only after the transaction guards pass).
  // Uses recoveryDone (ALL done tasks) — embedded reviews never exempt a task.
  const provided = new Map(Object.entries(providedReviews).map(([k, v]) => [String(k), v]));
  const errors = [];
  for (const it of recoveryDone) {
    const key = String(it.task_id);
    const rec = provided.get(key);
    if (rec == null) {
      errors.push(`native adversarial review not provided for task ${key}`);
      continue;
    }
    assertEpisodeReviewBinding(record, it.task_id, rec);
    const bound = validateRecoveryReceipt(rec, expectedById.get(key));
    if (!bound.ok) {
      errors.push(`task ${key}: ${bound.error}`);
    }
  }
  if (errors.length) {
    throw new Error(`recovery: receipt binding failed — ${errors.join('; ')}`);
  }

  let deferredEvents = [];
  const reviewed = await reviewCompletedTasks({
    statePath: absState,
    runId,
    wave,
    baseSha: base,
    items,
    skillRoot,
    requireIdentity: true,
    expectedIdentity: (item) => expectedById.get(String(item?.task_id ?? item?.digest?.task_id)) ?? null,
    callReview: async (args) => {
      const taskId = jobIdToTask(args.job_id, recoveryDone, runId, wave) ?? String(args.task_id ?? '');
      const rec = provided.get(taskId);
      if (rec == null) {
        throw new Error(`recovery: native adversarial review not provided for task ${taskId}`);
      }
      return rec;
    },
    onEvent: (events) => { deferredEvents = events; },
    now,
  });

  return {
    ...result,
    tasks: reviewed.map(({ review_input, ...item }) => item),
    review_outcome: 'recovery-reviews-recorded',
    deferred_review_events: deferredEvents,
  };
}

/** Local job-id → task-id resolver (mirrors the normal mode's map). */
function jobIdToTask(jobId, doneUnreviewed, runId, wave) {
  for (const it of doneUnreviewed) {
    const sha = it?.review_input?.sha?.slice(0, 12);
    if (sha && jobId === `${runId}-w${wave}-t${it.task_id}-${sha}`) return String(it.task_id);
  }
  return null;
}

// ---------------------------------------------------------------------------

/**
 * Flag gate + wave marker + idempotency record (pending/dispatched/recorded).
 * Early exits: flag-off, reused/pending, reused/dispatched (redrive).
 * Fall-through returns the validated context for the rest of the wave path.
 */
export function gateAndValidate({
  statePath,
  self = null,
  now,
  ttlMs,
  wave: waveFlag = null,
  takeover = false,
  _record = recordWaveResult,
} = {}) {
  if (!statePath) throw new Error('dispatch-wave: statePath is required');
  const absState = path.resolve(statePath);
  const bundleDir = path.dirname(absState);
  const state = readState(absState);

  // 1. Flag gate — the SAME per-run strangler flag continue.mjs reads when it
  //    emits the dispatch_fabric op. The legacy L2 wave path was deleted
  //    (lib/continue.mjs fabricActive = true, 2026-08-29, A3); fabric is the ONLY
  //    wave path, so a bundle without state.dispatch.fabric:true is
  //    UNEXECUTABLE — fail closed rather than silently no-op (the old reason text
  //    claimed "legacy dispatch_fabric/dispatch_fabric ops apply", ops that no
  //    longer exist). A non-fabric bundle surfaces this loudly at dispatch time.
  if (state.dispatch?.fabric !== true) {
    return {
      outcome: 'flag-off',
      dispatched: false,
      reason: 'state.dispatch.fabric is not true — the fabric wave path is the ONLY wave path since the L2 legacy dispatch_fabric/dispatch_fabric ops were deleted (A3); this bundle is unexecutable. Re-seed with --fabric=on (the default) or repair state.dispatch.fabric.'
    };
  }

  // 2. Wave from the phase-1 launching marker (mp continue wrote it before
  //    emitting the op). --wave only serves record QUERIES when the marker is gone.
  assertPrimaryBundle(absState, state);
  if (hasWaveRecording(absState)) return { outcome: 'recording-interrupted', dispatched: false,
    reason: 'finish the interrupted recording with mp record-result --reconcile or mp continue before dispatching' };
  const run = state.active_run ?? null;
  if (run?.review_recovery) return { outcome: 'recovery-review-required', dispatched: false, reason: COMMITTED_REVIEW_REWORK };
  if (run?.kind === 'plan') {
    throw new Error('dispatch-wave: active_run is a plan run — dispatch_fabric consumes execute waves only');
  }
  if (run?.task_id != null) {
    throw new Error(`dispatch-wave: active_run is promoted to a background task (task_id=${run.task_id}) — an L2 run owns this wave; probe/record it instead`);
  }
  const markerWave = Number.isInteger(run?.wave) ? run.wave : null;
  const wave = markerWave ?? (Number.isInteger(waveFlag) ? waveFlag : null);
  if (!Number.isInteger(wave)) {
    throw new Error('dispatch-wave: no active wave — run `mp continue` first (it writes the phase-1 launching marker this command consumes), or pass --wave=N to query a prior wave-dispatch record');
  }

  const runId = String(state.slug ?? '').trim();
  if (!runId) throw new Error('dispatch-wave: state has no slug — cannot compose the wave-dispatch key');
  const key = composeWaveDispatchKey(runId, wave);

  // 3. IDEMPOTENCY GATE — consult the existing record BEFORE any dispatch work.
  const existing = readWaveDispatchRecord(bundleDir, wave);
  if (existing != null && existing.key !== key) {
    throw new Error(`dispatch-wave: wave-dispatch record key mismatch — record ${waveDispatchRecordPath(bundleDir, wave)} carries ${JSON.stringify(existing.key)}, expected ${JSON.stringify(key)}; refusing to dispatch over a foreign record`);
  }
  if (existing?.status === 'pending' && !takeover) {
    // Accepted-but-unobserved window: an earlier invocation persisted the record
    // and may have launched children before dying. NEVER re-dispatch here.
    return {
      outcome: 'reused',
      dispatched: false,
      reused: true,
      wave,
      key,
      status: existing.status,
      record: existing,
      reason: "wave-dispatch record exists with status 'pending' — an accepted-but-unobserved dispatch may be in flight; NOT re-dispatching (pass --takeover only after confirming the prior attempt is dead)",
    };
  }
  if (existing?.status === 'dispatched') {
    // Results are durable in the record but the record-result transaction never
    // completed (crash between result ingestion and record). Re-drive record-result
    // from the STORED result — nothing is re-launched. Ownership first:
    // the re-drive writes state/record, so it is a dispatching-transition too.
    assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
    const rec = redriveRecordTransaction({ absState, bundleDir, wave, existing, self, now, _record, state });
    return {
      outcome: 'reused',
      dispatched: false,
      reused: true,
      redrove_record: true,
      wave,
      key,
      status: rec.record.status,
      record: rec.record,
      record_result: rec.recordResult,
    };
  }
  // existing 'recorded' (or absent) falls through: with pending tasks remaining a
  // new attempt is a legitimate OBSERVED retry (recover_wave), not a
  // double-dispatch. Zero pending tasks → nothing to do (checked below).
  return { absState, bundleDir, state, run, wave, runId, key, existing, markerWave };
}

/**
 * Shared launch context (buildWaveLaunchContext) + worktree/fingerprint.
 * Early exit: no-pending-tasks. Throws when a fresh dispatch lacks the launching marker.
 */
export function resolveWaveContext({
  absState,
  state,
  run,
  wave,
  runId,
  key,
  existing,
  codexSuppressed = false,
  markerWave = null,
  _captureFingerprint = captureInputFingerprint,
} = {}) {
  // 4. Routed tasks — shared launch-context seam (buildWaveLaunchContext):
  //    plan-index read, config/env from injected routingInputs, prepareWave,
  //    MAIN from bundleDir. Fabric path omits reposAllowlist (routing is policy-resolved).
  const bundleDir = path.dirname(absState);
  const planIndexPath = state.plan_index_path ?? path.join(bundleDir, 'plan.index.json');
  // ROUTING-INPUT PARITY (review finding 2): mirror continue.mjs's dispatchWave
  // inputs byte-for-byte — config {routing, implementer} with NO fabric key (the
  // state snapshot verified at step 1 turns the fabric branch on inside
  // prepareWave, exactly as it does for `mp continue`) and the same env facts
  // ({codexHostSuppressed, linkedWorktree: true}). On a retry the attempt-1
  // record's PERSISTED routing_inputs win over the current invocation's flags,
  // so a retry from a different host/flag-set can never prepare a divergent
  // payload for the same wave.
  const currentRoutingInputs = {
    routing: state.codex?.routing ?? 'auto',
    codex_host_suppressed: !!codexSuppressed,
    linked_worktree: true,
  };
  const routingInputs = existing?.routing_inputs ?? currentRoutingInputs;
  let prepared;
  let MAIN;
  try {
    ({ prepared, MAIN } = buildWaveLaunchContext({
      state,
      planIndexPath,
      wave,
      routingInputs,
      // fabric path: reposAllowlist intentionally omitted (routing is policy-resolved)
    }));
  } catch (e) {
    // Preserve the dispatch-wave-prefixed error surface for missing/unreadable
    // plan.index so existing callers and tests keep matching the prior messages.
    const msg = String(e?.message ?? e);
    if (/plan\.index\.json not found/.test(msg)) {
      throw new Error(`dispatch-wave: plan.index.json not found at ${planIndexPath} — cannot resolve descriptions/verify_commands`);
    }
    if (/plan\.index\.json unreadable/.test(msg)) {
      throw new Error(`dispatch-wave: ${msg}`);
    }
    throw e;
  }
  const tasks = prepared.tasks;
  if (tasks.length === 0) {
    return { outcome: 'no-pending-tasks', dispatched: false, wave, key, record: existing ?? null };
  }
  const effectiveMarkerWave = markerWave ?? (Number.isInteger(run?.wave) ? run.wave : null);
  if (effectiveMarkerWave === null) {
    // Fresh dispatch needs the launching marker (frozen scope/baseline + the
    // record transaction's anchor); --wave alone only serves record queries.
    throw new Error('dispatch-wave: no phase-1 launching marker for a fresh dispatch — run `mp continue` first');
  }

  // 5. The run's EXISTING worktree + the launch-time input fingerprint.
  const WT = path.resolve(String(state.worktree ?? ''));
  if (!state.worktree || !fs.existsSync(WT)) {
    throw new Error(`dispatch-wave: worktree ${state.worktree ?? '(unset)'} missing — \`mp continue\` creates/records it before emitting dispatch_fabric`);
  }
  const inputs = _captureFingerprint(WT);

  return { prepared, tasks, WT, MAIN, inputs, routingInputs };
}

/**
 * Per-task locus resolution + buildWorkItem + branch/create_files packaging.
 * No early exit — returns descriptors and the parallel local-verify command list.
 */
export function buildDescriptors({
  tasks,
  WT,
  MAIN,
  runId,
  inputs,
  reviewOn,
} = {}) {
  // 6. One fabric work item per routed task — the per-task handoff key
  //    (run_id, task_id, task_spec_hash, input_fingerprint) is composed inside
  //    buildWorkItem. `branch` rides on each descriptor (descriptor-only:
  //    excluded from the task-spec hash, so handoff keys are unchanged).
  //
  //    MULTI-REPO LOCUS (yanos-project umbrella): plan files may be under a
  //    sibling git checkout (yanos-os/..., yanos-builder/...). buildFabricLocus
  //    maps those to sibling worktrees (create-or-reuse), strips the sibling
  //    prefix from files, and auto-opts create_files when targets are missing.
  //    Mixed-repo tasks throw loud — one task = one edit locus.
  const wtBranch = (() => {
    try {
      return String(execFileSync('git', ['-C', WT, 'branch', '--show-current'], { encoding: 'utf8', env: gitEnv() })).trim() || null;
    } catch {
      return null; // detached HEAD / non-git: lease derivation falls back as before
    }
  })();
  const localVerifyCommands = [];
  const descriptors = tasks.map((t) => {
    let locus;
    try {
      locus = buildFabricLocus(t.files, {
        worktree: WT,
        mainRoot: MAIN,
        slug: runId,
        ensureSiblings: true,
      });
    } catch (e) {
      throw new Error(`dispatch-wave: task ${t.id} locus resolution failed: ${e.message}`);
    }
    const verify = rewriteVerifyForSibling(t.verify_commands, locus.siblingName, {
      mainRoot: MAIN,
      repo: locus.repo,
    });
    localVerifyCommands.push(verify);
    const desc = {
      ...buildWorkItem({
        task_id: t.id,
        description: t.description,
        files: locus.files,
        verify_commands: verify,
        cwd: locus.repo,
        class: t.class,
        run_id: runId,
        inputs,
        review: reviewOn ? { adversary: true } : null,
      }),
    };
    // Branch: prefer the locus's masterplan branch (sibling worktree); fall back
    // to the umbrella worktree branch for in-repo tasks.
    const branch = locus.branch || wtBranch;
    if (branch) desc.branch = branch;
    // create_files: existence-aware edit routing (missing paths → write loop).
    // Set explicitly so wave descriptors advertise intent and cannot inherit a
    // stale create_files:false template.
    desc.create_files = true;
    return desc;
  });
  return { descriptors, localVerifyCommands, wtBranch };
}

// ---------------------------------------------------------------------------
// Execute stages extracted from dispatchWaveViaFabric (acquire → launch plan).
// Behavior-preserving: the orchestrator sequences these after the prepare stages.
// ---------------------------------------------------------------------------

/**
 * Guard D ownership + attempt token + watch precheck + pending record persistence.
 * Early exits: precheck-failed, reused (attempt-claim / create race).
 * Fall-through returns { attempt, waveToken, record, watchBaseline }.
 */
export function acquireAndWatch({
  absState,
  bundleDir,
  state,
  run,
  self = null,
  now,
  ttlMs,
  wave,
  runId,
  key,
  existing,
  tasks,
  descriptors,
  WT,
  MAIN,
  inputs,
  routingInputs,
  reviewOn,
  taskReviews = {},
  riskSizing = null,
  effectiveAllowlist,
  takeover = false,
  _isPidAlive = isPidAlive,
} = {}) {
  // 7. GUARD D FIRST (review finding 1), then persist the wave-dispatch record
  //    BEFORE launch (the whole point: a crash after children are accepted
  //    leaves 'pending' on disk, and the retry above returns it instead of
  //    double-dispatching). Ownership is acquired + heartbeat-confirmed with the
  //    same helpers continue/record-result use — a blocked/lost lock throws and
  //    NOTHING is written or dispatched.
  assertDispatchOwnership(state, bundleDir, self, { now, ttlMs });
  let attempt = existing ? (existing.attempt ?? 0) + 1 : 1;

  // 7c. CROSS-LOCUS WATCH-LIST PRECHECK (CD-2). Snapshot MAIN + every scoped repo and
  //     refuse the launch if any task-scoped file is already dirty — a child would
  //     overwrite uncommitted user work, and the after-capture could not attribute it.
  //     The baseline doubles as the completion-side integrity comparison in record-result.
  const loci = { worktree: WT, mainRoot: MAIN, slug: runId };
  const pendingFiles = tasks.flatMap((t) => t.files ?? []);
  const retry = isNativeRetry(existing);
  if (retry && !Array.isArray(run?.scope))
    throw new Error('dispatch-wave: missing original launch scope; cannot safely redispatch');
  const scopePaths = canonicalizeScopePaths(run?.scope ?? pendingFiles, loci);
  const watchBaseline = captureWatchBaseline({
    mainRoot: MAIN, bundleDir, worktree: WT, slug: runId, scopePaths,
  });
  let retryLaunch = existing?.retry_launch;
  const baseline = Array.isArray(run?.baseline) ? run.baseline : null;
  const pendingScope = retry ? canonicalizeScopePaths(pendingFiles, loci) : scopePaths;
  // The original D6 baseline distinguishes pre-existing user dirt from retry residue.
  const { violations } = precheckWatchList(watchBaseline.snapshots, pendingScope, { baseline });
  if (retry) {
    const completed = completedRetryFiles(state, wave, existing, loci);
    const preserved = [];
    for (const snap of Object.values(watchBaseline.snapshots)) {
      if (snap.isMain || snap.protectedMain || snap.error) continue;
      for (const entry of retryStatus(snap.repo)) {
        const rel = entry.path;
        const file = snap.prefix ? `${snap.prefix}/${rel}` : rel;
        if (!pathWithinDeclaredScope(file, pendingScope)) {
          preserved.push({ repo: snap.repo, rel, file, fingerprint: retryPathFingerprint(snap.repo, entry) });
        } else if (pathWithinDeclaredScope(file, completed) || !pathWithinDeclaredScope(file, scopePaths)) {
          violations.push({ repo: snap.repo, path: rel, xy: entry.xy,
            reason: 'dirty retry path overlaps a completed task or is outside the original launch scope; ownership cannot be established' });
        }
      }
    }
    // Do not classify additional dirt as pre-launch user work during a takeover
    // of this same retry. A newly recorded attempt is the ordinary retry boundary.
    if (existing.status === 'recorded') {
      retryLaunch = { preserved, scope_event_cursor: readScopeEvents(absState).length };
    }
  }
  if (violations.length) {
    appendEvent(absState, {
      type: 'watch_list_precheck_failed',
      wave,
      attempt,
      violations,
      at: new Date(now ?? Date.now()).toISOString(),
    });
    return {
      outcome: 'precheck-failed',
      dispatched: false,
      wave,
      key,
      violations,
      reason: 'watch-list precheck failed — a task-scoped file is dirty in a watched repo, or a watched repo could not be read. Dispatching would overwrite uncommitted work (CD-2). Commit or stash it, then retry.',
    };
  }
  // Serialize publication even when two invocations see no existing record.
  // A failed precheck above cannot reserve an attempt it will never publish.
  const host = os.hostname();
  const abandonedClaims = [];
  let waveToken;
  for (;;) {
    if (abandonedClaims.length === 16)
      throw new Error('dispatch-wave: exhausted 16 abandoned attempt claims — refusing to dispatch; inspect the claim files');
    waveToken = composeWaveToken(runId, wave, attempt);
    const claim = claimAttemptMarker(bundleDir, wave, attempt, { key, session: self?.session ?? null, now, host, waveToken });
    if (claim.claimed) break;

    const incumbent = readAttemptClaim(bundleDir, wave, attempt);
    const pid = incumbent?.pid;
    const deadLocal = incumbent?.key === key && incumbent.host === host && Number.isInteger(pid) &&
      pid > 0 && pid <= 0x7fffffff && _isPidAlive(pid) === false;
    // Read AFTER checking liveness: the incumbent may have published this
    // attempt and exited between our original record read and the PID probe.
    const latest = readWaveDispatchRecord(bundleDir, wave);
    const uncommitted = latest == null || (latest.key === key && Number.isInteger(latest.attempt) && latest.attempt < attempt);
    if (!deadLocal || !uncommitted) {
      return { outcome: 'reused', dispatched: false, reused: true, wave, key,
        status: latest?.status ?? null, record: latest,
        reason: `lost the attempt-${attempt} claim race — cannot prove an uncommitted local claim; NOT re-dispatching` };
    }
    abandonedClaims.push(attempt);
    attempt += 1;
  }
  const allAbandoned = [...(existing?.abandoned_claims ?? []), ...abandonedClaims];
  // One identity and one HEAD per repo for this publication, not one git call per task.
  const mainSubjectRoot = (reviewOn && !existing && tasks.length)
    ? path.dirname(canonicalRepoIdentity(MAIN).commonDir)
    : null;
  const headByRepo = new Map();
  const headOf = (repo) => {
    if (!headByRepo.has(repo)) headByRepo.set(repo, resolveCommitOid(repo, 'HEAD'));
    return headByRepo.get(repo);
  };

  const record = {
    key,
    run_id: runId,
    wave,
    op: WAVE_DISPATCH_OP,
    contract_version: CONTRACT_VERSION,
    status: 'pending',
    attempt,
    wave_token: waveToken,
    ...(allAbandoned.length ? { abandoned_claims: allAbandoned } : {}),
    handles: [],
    dispatched_at: new Date(now ?? Date.now()).toISOString(),
    // Finding 2: freeze the prepare inputs + the prepared lean payload so retries
    // provably re-prepare from the SAME inputs (and audits can diff the payload).
    routing_inputs: routingInputs,
    payload: tasks,
    ...(retryLaunch ? { retry_launch: retryLaunch } : {}),
    tasks: descriptors.map((d) => ({ task_id: d.task_id, class: d.class, handoff_key: d.handoff_key })),
    // D3/R6: effective SKYNET_VERIFY_ALLOWLIST once per wave (default 'bash -c';
    // caller override preserved). Surfaces in the dispatch record for audit.
    gateway_verify_allowlist: effectiveAllowlist,
    // Native result-ingestion parity: task review context is durable BEFORE spawn so
    // `mp record-result` can run the same centralized review without re-deriving
    // task description/class/repo from a live marker that may already be gone.
    // Absent/disabled on old records → reviewNativeResult is a pure no-op.
    review_context: {
      enabled: reviewOn,
      // Whole-wave stakes 'none' is an audited opt-out, not an episode. Absent
      // unless this launch was risk-sized, so older records stay byte-identical.
      ...(riskSizing ? { risk_sizing: riskSizing } : {}),
      // Persisted in this wave record BEFORE any descriptor is emitted. An older
      // record cannot gain a fresh subject merely because it lacks this field.
      ...(existing?.review_context?.emitted_reviews !== undefined
        ? { emitted_reviews: existing.review_context.emitted_reviews } : {}),
      episodes: reviewOn ? Object.fromEntries(tasks.map((task) => {
        const previous = existing?.review_context?.episodes?.[String(task.id)];
        if (existing) return [String(task.id), previous ?? { hold: 'existing-subjectless' }];
        return [String(task.id), {
          subject: `${mainSubjectRoot}::${path.relative(MAIN, bundleDir)}/wave-${wave}/task-${task.id}`,
          ...(taskReviews[String(task.id)] ??
            (state.review?.stakes !== undefined ? { stakes: state.review.stakes } : {})),
          ...Object.fromEntries(['raiseTier', 'raiseEffort', 'independentOf', 'noSubstitute']
            .filter((key) => state.review?.[key] !== undefined).map((key) => [key, state.review[key]])),
        }];
      })) : {},
      base_sha: inputs.head,
      tasks: tasks.map((task, i) => ({
        task_id: task.id,
        description: task.description,
        class: task.class,
        repo: descriptors[i]?.repo ?? WT,
        base_sha: headOf(descriptors[i]?.repo ?? WT),
      })),
    },
    ...(existing ? { history: [...(existing.history ?? []), archiveAttempt(existing, takeover)] } : {}),
  };
  writeWatchBaseline(bundleDir, wave, watchBaseline);
  if (existing) {
    writeWaveDispatchRecord(bundleDir, wave, record);
  } else {
    const created = createWaveDispatchRecord(bundleDir, record);
    if (!created.created) {
      // Lost the atomic-create race to a concurrent invocation — its record wins.
      return {
        outcome: 'reused',
        dispatched: false,
        reused: true,
        wave,
        key,
        status: created.record?.status ?? null,
        record: created.record,
        reason: 'lost the wave-dispatch record create race — another invocation owns this dispatch',
      };
    }
    // Fresh create only. A retry of the same wave already has `existing` and
    // must not append a second risk-sizing event for the same attempt lineage.
    if (riskSizing) {
      const reasonText = Object.entries(riskSizing.tasks)
        .map(([id, choice]) => `${id}: ${String(choice.reason).trim()}`)
        .join('; ');
      appendEvent(absState, {
        type: 'wave_adversary_review_not_needed',
        ts: new Date(now ?? Date.now()).toISOString(),
        summary: sanitizeNotNeededSummary(`wave ${wave} adversary-review not needed (risk-sized) — ${reasonText}`),
        data: {
          run: runId,
          wave,
          base_sha: inputs.head,
          tasks: riskSizing.tasks,
          policy_source: riskSizing.policy_source,
        },
      });
    }
  }

  return { attempt, waveToken, record, watchBaseline };
}

/**
 * Per-task routing resolution + native spawn plan construction.
 * Early exits: routing-unresolved, native-spawn-plan (always returns an outcome).
 */
export function buildNativePlan({
  tasks,
  descriptors,
  waveToken,
  wave,
  runId,
  key,
  record,
  policy = null,
  host = 'pi',
  discoveryOptions = {},
} = {}) {
  let plan;
  try {
    plan = buildNativeSpawnPlan({ tasks, descriptors, token: waveToken, policy, host, discoveryOptions });
  } catch (error) {
    return { outcome: 'routing-unresolved', dispatched: false, wave, key,
      unresolved: [{ reason: error.message }], reason: error.message };
  }
  const unrouted = plan.tasks.filter((s) => !s.routing_resolved);
  if (unrouted.length) {
    // Fail closed: an unresolvable class means we would spawn a child on a guessed
    // lane. That is exactly the silent-degradation this bundle exists to remove.
    return {
      outcome: 'routing-unresolved',
      dispatched: false,
      wave,
      key,
      wave_token: waveToken,
      unresolved: unrouted.map((s) => ({ task_id: s.task_id, class: s.class, reason: s.routing_reason })),
      reason: 'the routing policy did not resolve every wave task class — refusing to spawn children on a guessed lane',
    };
  }
  return {
    outcome: 'native-spawn-plan',
    dispatched: false,
    awaiting_launch: true,
    wave,
    key,
    wave_token: waveToken,
    plan,
    record,
    reason: 'native-spawn host: spawn these descriptors with the harness parallel subagent API (bounded by plan.concurrency), then record handles and feed results to `mp record-result`',
  };
}


export async function dispatchWaveViaFabric({
  statePath,
  self = null,
  now,
  ttlMs,
  wave: waveFlag = null,
  takeover = false,
  codexSuppressed = false,
  policy = null,
  host = 'pi',
  discoveryOptions = {},
  taskReviews = null,
  _record = recordWaveResult,
  _captureFingerprint = captureInputFingerprint,
} = {}) {
  const gate = gateAndValidate({ statePath, self, now, ttlMs, wave: waveFlag, takeover, _record });
  if (gate.outcome) return gate;
  const { absState, bundleDir, state, run, wave, runId, key, existing, markerWave } = gate;

  const ctx = resolveWaveContext({
    absState, state, run, wave, runId, key, existing, codexSuppressed, markerWave,
    _captureFingerprint,
  });
  if (ctx.outcome) return ctx;
  const { prepared, tasks, WT, MAIN, inputs, routingInputs } = ctx;

  // Per-bundle adversary-review switch — the SAME gate L2's execute workflow
  // consumes (continue.mjs reviewMode parity, incl. the legacy
  // state.codex.review fallback). Computed HERE so the work-item descriptors
  // can advertise the review requirement (descriptor-only; never hashed).
  // Size once, before launch. Retried/in-flight episodes keep their frozen choice.
  const choices = validateTaskReviews(taskReviews, tasks);
  const noneChosen = Object.values(choices).some((choice) => choice.stakes === 'none');
  let riskSizing = null;
  let reviewOn;
  if (noneChosen) {
    // Fleet review policy only. An explicit policy object counts as configured;
    // an unconfigured host keeps built-in per-task reviews.
    const discovery = assertConfiguredDispatchMap({ host, policy, discoveryOptions });
    if (existing?.review_context?.enabled === true) {
      throw new Error("task review sizing: refusing to downgrade an already-launched reviewed wave to stakes 'none'; retries keep frozen episodes");
    }
    const wholeWave = tasks.length > 0 && tasks.every((task) => choices[String(task.id)]?.stakes === 'none');
    if (!wholeWave) {
      throw new Error("task review sizing: stakes 'none' applies only to a whole wave — size every task in the wave as 'none', or use 'routine'/'consequential'/'critical' for mixed-risk waves");
    }
    // Persisted review constraints are floors. Whole-wave stakes 'none' cannot
    // clear a critical panel or an escalation/independence constraint already
    // recorded on state.review (docs/internals/wave-dispatch.md).
    if (state.review?.stakes === 'critical') {
      throw new Error("task review sizing: refusing whole-wave stakes 'none' — critical stakes require independent review");
    }
    const persisted = state.review;
    const independentFloor = Array.isArray(persisted?.independentOf)
      ? persisted.independentOf.length > 0
      : Boolean(persisted?.independentOf);
    if ((persisted?.raiseTier != null && persisted.raiseTier !== false)
      || (persisted?.raiseEffort != null && persisted.raiseEffort !== false)
      || independentFloor
      || persisted?.noSubstitute === true) {
      throw new Error("task review sizing: refusing whole-wave stakes 'none' — persisted escalation/independence constraints on state.review remain floors");
    }
    reviewOn = false;
    riskSizing = {
      stakes: 'none',
      tasks: choices,
      policy_source: discovery.path ?? 'configured',
    };
  } else {
    reviewOn = existing?.review_context
      ? existing.review_context.enabled === true
      : normalizeReviewMode(state.review?.adversary ?? state.codex?.review) === 'on'
        || Object.keys(choices).length > 0;
  }
  // Effective allowlist for this wave (caller env wins; default 'bash -c').
  // Surfaced in the wave record for audit continuity.
  const callerAllowlist = readEnv('SKYNET_VERIFY_ALLOWLIST');
  const effectiveAllowlist = (callerAllowlist != null && String(callerAllowlist).trim() !== '')
    ? String(callerAllowlist)
    : DEFAULT_SKYNET_VERIFY_ALLOWLIST;

  const { descriptors } = buildDescriptors({
    tasks, WT, MAIN, runId, inputs, reviewOn,
  });
  // Resolve before recording a pending launch: a missing Pi map or unsupported
  // persisted class must not leave an accepted-but-never-launched wave marker.
  try {
    for (const [i, task] of tasks.entries()) {
      const desc = descriptors[i];
      if (Object.hasOwn(desc, 'model') || Object.hasOwn(desc, 'chain'))
        throw new Error(`dispatch: task ${task.id} has a legacy model/chain descriptor; explicit migration required before launch`);
      resolveClassRouting(task.class ?? 'bounded-edit', { policy, host, discoveryOptions });
    }
  } catch (error) {
    return { outcome: 'routing-unresolved', dispatched: false, wave, key,
      unresolved: [{ reason: error.message }], reason: error.message };
  }

  const acq = acquireAndWatch({
    absState, bundleDir, state, run, self, now, ttlMs, wave, runId, key, existing,
    tasks, descriptors, WT, MAIN, inputs, routingInputs, reviewOn, taskReviews: choices, riskSizing, effectiveAllowlist,
    takeover,
  });
  if (acq.outcome) return acq;
  const { attempt, waveToken, record } = acq;

  // Native spawn plan: the harness owns child spawn; crash recovery is
  // probeWaveToken, not re-dispatch.
  return buildNativePlan({
    tasks, descriptors, waveToken, wave, runId, key, record, policy, host, discoveryOptions,
  });
}

// Re-drive stored results. A cleared marker alone does not establish that an
// authorized prior recording completed; only the durable summary and task state do.
function redriveRecordTransaction({ absState, bundleDir, wave, existing, self, now, _record, state }) {
  let recordResult, event;
  try {
    recordResult = _record({
      statePath: absState,
      result: existing.result,
      self,
      now,
      worktree: state.worktree ?? undefined,
    });
  } catch (err) {
    if (!/no active_run marker/.test(err.message)) throw err;
    const currentState = readState(absState);
    try {
      event = loadBundleEvents(absState).findLast(e =>
        e?.type === 'wave_recorded' && e.wave === wave && Array.isArray(e.recorded));
    } catch (cause) {
      throw new Error(`dispatch-wave: DF-4 refused; cannot read events.jsonl for wave ${wave}: ${cause.message}`, { cause });
    }
    if (!event || (!event.recorded.length && !(Array.isArray(event.review_rework) && event.review_rework.length)) ||
        !event.recorded.every(id => Array.isArray(currentState.tasks) && currentState.tasks.some(task =>
          task?.id === id && typeof task.status === 'string' && !['pending', 'in_progress'].includes(task.status)))) {
      throw new Error(`dispatch-wave: DF-4 refused; no active_run marker and no durable wave_recorded proof for wave ${wave}; dispatch record unchanged`, { cause: err });
    }
    recordResult = { outcome: 'already-finalized', recorded: event.recorded,
      failed: event.failed ?? [], cleared: event.cleared ?? true };
  }
  if (event || (recordResult?.outcome === 'recorded' && (recordResult.recorded?.length || recordResult.review_rework?.length))) {
    const { recorded, failed, cleared } = recordResult;
    const { commits, blocking_reviews, review_rework, note } = event ?? recordResult;
    const record = writeWaveDispatchRecord(bundleDir, wave, {
      ...existing,
      status: 'recorded',
      completed_at: new Date(now ?? Date.now()).toISOString(),
      record_outcome: { recorded, failed, cleared, commits,
        ...(blocking_reviews?.length ? { blocking_reviews } : {}),
        ...(review_rework?.length ? { review_rework } : {}),
        ...(note !== undefined ? { note } : {}),
      },
    });
    return { record, recordResult };
  }
  const record = writeWaveDispatchRecord(bundleDir, wave, {
    ...existing,
    record_error: recordResult?.outcome === 'recorded'
      ? { outcome: 'recorded', reason: 'record-result recorded no tasks', recorded: [] }
      : { outcome: recordResult?.outcome ?? null, reason: recordResult?.reason ?? null },
  });
  return { record, recordResult };
}
