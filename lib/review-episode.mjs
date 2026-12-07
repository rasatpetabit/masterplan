// Shared fail-closed episode eligibility at ingestion and durable recording.
import fs from 'node:fs';
import path from 'node:path';
import { canonicalRepoIdentity } from './recovery-controller.mjs';

export function assertPrimaryBundle(statePath, state) {
  const bundleDir = path.dirname(path.resolve(statePath));
  // Derive the physical destination independently of the possibly redirected
  // bundle path. Resolving `expected` itself would bless a symlink into a stale WT.
  const main = fs.realpathSync(path.dirname(canonicalRepoIdentity(bundleDir).commonDir));
  const slug = state.slug;
  const expected = path.join(main, 'docs', 'masterplan', typeof slug === 'string' ? slug : '');
  const expectedState = path.join(expected, 'state.yml');
  if (typeof slug !== 'string' || !slug || slug === '.' || slug === '..' || path.basename(slug) !== slug ||
      bundleDir !== expected || fs.realpathSync(bundleDir) !== expected ||
      path.resolve(statePath) !== expectedState || fs.lstatSync(statePath).isSymbolicLink() ||
      fs.realpathSync(statePath) !== expectedState) {
    throw new Error('review episode: only the primary bundle owner may read or write dispositions (stale worktree copy refused)');
  }
  return { bundleDir, main };
}

export function episodeSubject(main, bundleDir, wave, taskId, suffix = '') {
  return `${main}::${path.relative(main, bundleDir)}/wave-${wave}/task-${taskId}${suffix}`;
}

export function assertCanonicalRestart(episode, { main, bundleDir, wave }, taskId) {
  const disposition = episode?.disposition;
  if (disposition?.kind !== 'restart') return;
  const subject = episodeSubject(main, bundleDir, wave, taskId, '/restart-1');
  const lineage = disposition.lineage;
  if (disposition.subject !== subject || disposition.subject === episode.subject ||
      !lineage || typeof lineage !== 'object' || Array.isArray(lineage) ||
      Object.keys(lineage).length !== 2 || lineage.wave !== wave || lineage.task_id !== taskId) {
    throw new Error(`review episode task ${taskId}: invalid restart subject or lineage; refusing dispatch`);
  }
}

/** Orchestrator-sized review using C2's existing vocabulary; never classify task prose. */
export function validateTaskReviews(taskReviews, tasks) {
  if (taskReviews == null) return {};
  if (typeof taskReviews !== 'object' || Array.isArray(taskReviews))
    throw new Error('task review sizing: expected an object keyed by task id');
  const ids = new Set(tasks.map((task) => String(task.id)));
  for (const [id, choice] of Object.entries(taskReviews)) {
    if (!ids.has(id) || !choice || typeof choice !== 'object' || Array.isArray(choice) ||
        Object.keys(choice).some((key) => !['stakes', 'reason'].includes(key)) ||
        !['none', 'routine', 'consequential', 'critical'].includes(choice.stakes) ||
        typeof choice.reason !== 'string' || !choice.reason.trim()) {
      throw new Error(`task review sizing: task ${id} requires stakes (none|routine|consequential|critical) and a nonempty reason; unknown tasks or fields refused`);
    }
  }
  return taskReviews;
}

export function reviewEpisodeIntent(record, taskId, challenge, slot) {
  const episode = record?.review_context?.episodes?.[String(taskId)];
  if (!episode || typeof episode !== 'object' || Array.isArray(episode)) throw new Error(`review episode task ${taskId}: no identifiable entry in active-episode receipt; refusing dispatch`);
  // 'none' is a whole-wave opt-out recorded with review_context.enabled false.
  // It must never fall through the routine/consequential default and dispatch a review.
  if (episode.stakes === 'none') {
    throw new Error(`review episode task ${taskId}: stakes 'none' cannot dispatch a review episode; whole-wave risk-sizing disables review instead`);
  }
  if (episode.disposition?.kind === 'retire') throw new Error(`review episode task ${taskId}: retired as not reviewed; refusing dispatch`);
  if ((episode.hold || !episode.subject) && episode.disposition?.kind !== 'restart')
    throw new Error(`review episode task ${taskId}: subjectless hold; refusing dispatch without an identifiable migration entry`);
  if (episode.disposition && !['restart', 'retire'].includes(episode.disposition.kind))
    throw new Error(`review episode task ${taskId}: unknown disposition; refusing dispatch`);
  assertCanonicalRestart(episode, slot, taskId);
  return { ...challenge, subject: episode.disposition?.subject ?? episode.subject,
    stakes: episode.stakes === 'critical' ? 'critical'
      : episode.stakes === 'routine' && typeof episode.reason === 'string' && episode.reason.trim()
        ? 'routine' : 'consequential',
    ...(episode.reason !== undefined ? { reason: episode.reason } : {}),
    ...(episode.raiseTier !== undefined ? { raiseTier: episode.raiseTier } : {}),
    ...(episode.raiseEffort !== undefined ? { raiseEffort: episode.raiseEffort } : {}),
    ...(episode.independentOf !== undefined ? { independentOf: episode.independentOf } : {}),
    ...(episode.noSubstitute ? { noSubstitute: true } : {}),
    blocking: true };
}

/**
 * Dispatch membership, not episode presence, owns a task. The writer freezes the
 * emitted descriptors in tasks; payload is the older record's membership fallback
 * only when tasks is absent. History is appended oldest-first by archiveAttempt.
 * Stop at the first owner: broken newer evidence must never reveal older approval.
 */
export function resolveTaskReviewAttempt(record, taskId, slot) {
  const attempts = [record, ...(record?.history ?? []).slice().reverse()];
  const owner = attempts.find((attempt) => {
    const members = attempt?.tasks ?? attempt?.payload;
    return Array.isArray(members) && members.some((task) =>
      String(attempt.tasks != null ? task.task_id : task.id) === String(taskId));
  });
  if (!owner) throw new Error(`review episode task ${taskId}: no identifiable owning dispatch attempt; refusing recording or completion`);
  if (!owner.review_context?.enabled)
    throw new Error(`review episode task ${taskId}: owning dispatch attempt has no enabled review context; refusing recording or completion`);
  const intent = reviewEpisodeIntent(owner, taskId, {}, slot);
  return { record: owner, intent };
}

/** Only new restart subjects are evidence keys; historical subjects are never imported. */
export function restartedEpisodeSubject(record, taskId) {
  const disposition = record?.review_context?.episodes?.[String(taskId)]?.disposition;
  return disposition?.kind === 'restart' ? disposition.subject : null;
}

export function assertEpisodeReviewBinding(record, taskId, review) {
  assertReviewEpisodeSubject(restartedEpisodeSubject(record, taskId), taskId, review);
}

/** Validate the producer's raw response before any projection can relabel it. */
export function assertReviewEpisodeSubject(subject, taskId, review) {
  if (subject && review?.episode_subject !== subject) {
    throw new Error(`review episode task ${taskId}: episode subject mismatch; fresh restarted-episode review required`);
  }
}

/** Read-only completion count: retirement/HOLD/unlinked work is never reviewed. */
export function taskEpisodeEligibleForCompletion(statePath, state, task) {
  try {
    const recordPath = path.join(path.dirname(path.resolve(statePath)), `wave-${task.wave}.dispatch.json`);
    let record;
    try { record = JSON.parse(fs.readFileSync(recordPath, 'utf8')); }
    catch (err) { if (err.code === 'ENOENT') return true; throw err; }
    if (![record, ...(record?.history ?? [])].some((attempt) => attempt?.review_context?.enabled))
      return true; // pre-episode/disabled compatibility, not a lost newer context
    resolveTaskReviewAttempt(record, task.id, { ...assertPrimaryBundle(statePath, state), wave: task.wave });
    return true;
  } catch { return false; } // status cannot bless an unreadable or ineligible episode
}
