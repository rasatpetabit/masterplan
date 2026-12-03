import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, after } from 'node:test';
import {
  canonicalizeSubmittedReview,
  projectReviewRecord,
  readEligibleTaskReviewEvent,
  reviewCompletedTasks,
  taskReviewBlocksWave,
} from '../lib/task-review.mjs';

// Every fixture here builds a tree under os.tmpdir(); without this they accumulate across
// runs and fill a shared /tmp. Registered on creation, removed once when the file finishes.
const FIXTURE_TMPDIRS = [];
function mkdtempTracked(prefix) {
  const dir = fs.mkdtempSync(prefix);
  FIXTURE_TMPDIRS.push(dir);
  return dir;
}
after(() => {
  for (const d of FIXTURE_TMPDIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});

const healthy = {
  degraded: false,
  timed_out: false,
  stalled: false,
  deadline_exceeded: false,
  regions_unreviewed: 0,
  extraction_degraded: false,
};

const record = (final_verdict, extra = {}) => ({
  final_verdict,
  findings: [{ file: 'src/a.mjs', line: 7, summary: 'finding', severity: 'major' }],
  blocking_findings: [],
  summary: `${final_verdict} summary`,
  harness: { ...healthy },
  ...extra,
});

describe('projectReviewRecord', () => {
  it('preserves the canonical structured record', () => {
    assert.deepEqual(projectReviewRecord(record('approve')), {
      verdict: 'approve',
      findings: [{ file: 'src/a.mjs', line: 7, summary: 'finding', severity: 'major' }],
      blocking_findings: [],
      summary: 'approve summary',
      harness: healthy,
    });
  });

  it('projects malformed records to fail-closed error', () => {
    const review = projectReviewRecord({ final_verdict: 'approve', findings: 'not-an-array' });
    assert.equal(review.verdict, 'error');
    assert.match(review.summary, /malformed review record/i);
  });
});

describe('taskReviewBlocksWave', () => {
  it('allows only a healthy approve', () => {
    assert.equal(taskReviewBlocksWave(projectReviewRecord(record('approve'))), false);
  });

  it('preserves raw harness values and short-circuits before reading coverage', () => {
    assert.equal(taskReviewBlocksWave({ verdict: 'approve', harness: {} }), undefined);
    assert.equal(taskReviewBlocksWave({ verdict: 'approve', harness: null }), true);
    const degraded = { degraded: 'degraded', get timed_out() { assert.fail('read a later harness condition'); } };
    assert.equal(taskReviewBlocksWave({ verdict: 'approve', harness: degraded }), 'degraded');
    for (const review of [{ verdict: 'reject' }, { verdict: 'approve', reviewer_unavailable: true }]) {
      Object.defineProperty(review, 'harness', { get() { assert.fail('read the harness after an early refusal'); } });
      assert.equal(taskReviewBlocksWave(review), true);
    }
  });

  for (const verdict of ['rework', 'reject', 'error']) {
    it(`blocks ${verdict}`, () => {
      assert.equal(taskReviewBlocksWave(projectReviewRecord(record(verdict))), true);
    });
  }

  for (const [field, value] of [
    ['degraded', true],
    ['timed_out', true],
    ['stalled', true],
    ['deadline_exceeded', true],
    ['regions_unreviewed', 1],
    ['extraction_degraded', true],
  ]) {
    it(`blocks approve with harness.${field}`, () => {
      const review = projectReviewRecord(record('approve', {
        harness: { ...healthy, [field]: value },
      }));
      assert.equal(taskReviewBlocksWave(review), true);
    });
  }
});

const reviewInput = (sha = 'a'.repeat(64)) => ({
  repo: '/tmp/repo', diff: 'diff --git a/a b/a\n+change', sha,
  description: 'change a', class: 'bounded-edit',
});

describe('reviewCompletedTasks', () => {
  it('calls centralized review once and persists a satisfying structured event', async () => {
    const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-task-review-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const calls = [];
    const items = await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1000,
      items: [{ task_id: 7, digest: { task_id: 7, status: 'done' }, review_input: reviewInput() }],
      callReview: async (args) => { calls.push(args); return record('approve'); },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].job_id, `run-1-w2-t7-${'a'.repeat(12)}`);
    assert.equal(calls[0].diff, reviewInput().diff);
    assert.equal(calls[0].repo, '/tmp/repo');
    assert.equal(items[0].review.verdict, 'approve');
    assert.deepEqual(items[0].digest.review, items[0].review);
    const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
    assert.match(events, /"type":"task_adversary_review"/);
    assert.match(events, /"review":\{"verdict":"approve"/);
  });

  it('reuses a fresh non-deferred review for a duplicate key in the same batch', async () => {
    const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-task-review-dup-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const item = { task_id: 7, digest: { task_id: 7, status: 'done' }, review_input: reviewInput() };
    let calls = 0;
    const items = await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1000,
      items: [item, { ...item }],
      callReview: async () => { calls += 1; return record('approve'); },
    });
    assert.equal(calls, 1, 'the second item must see the receipt appended for the first');
    assert.equal(items[0].review.verdict, 'approve');
    assert.equal(items[1].review.verdict, 'approve');
    const lines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
  });

  it('reuses a fresh deferred (onEvent) review for a duplicate key in the same batch', async () => {
    const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-task-review-dup-defer-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const item = { task_id: 7, digest: { task_id: 7, status: 'done' }, review_input: reviewInput() };
    let calls = 0;
    let deferredBatch = null;
    const items = await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1000,
      items: [item, { ...item }],
      callReview: async () => { calls += 1; return record('approve'); },
      onEvent: (events) => { deferredBatch = events; },
    });
    assert.equal(calls, 1, 'deferred mode must not review the same key twice in one batch');
    assert.equal(items[0].review.verdict, 'approve');
    assert.equal(items[1].review.verdict, 'approve');
    assert.equal(deferredBatch.length, 1, 'deferred mode must emit only one receipt for the duplicate key');
  });

  it('reuses a completed event for the same run task and payload sha', async () => {
    const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-task-review-reuse-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const item = { task_id: 7, digest: { task_id: 7, status: 'done' }, review_input: reviewInput() };
    await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1000,
      items: [item], callReview: async () => record('approve'),
    });
    const second = await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1001,
      items: [item], callReview: async () => assert.fail('completed event must satisfy re-entry'),
    });
    assert.equal(second[0].review.verdict, 'approve');
  });

  it('does not persist a satisfying done event when the review call throws', async () => {
    const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-task-review-fail-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const item = { task_id: 7, digest: { task_id: 7, status: 'done' }, review_input: reviewInput() };
    const first = await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1000,
      items: [item], callReview: async () => { throw new Error('lane down'); },
    });
    assert.equal(first[0].review.verdict, 'error');
    assert.match(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'), /task_adversary_review_skipped/);
    let calls = 0;
    await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1001,
      items: [item], callReview: async () => { calls += 1; return record('approve'); },
    });
    assert.equal(calls, 1, 'skipped event never satisfies re-entry');
  });

  it('changed payload sha at the same base re-arms review', async () => {
    const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-task-review-rearm-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const itemA = { task_id: 7, digest: { task_id: 7, status: 'done' }, review_input: reviewInput('a'.repeat(64)) };
    await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'same-base', now: 1000,
      items: [itemA], callReview: async () => record('approve'),
    });
    let calls = 0;
    const itemB = { task_id: 7, digest: { task_id: 7, status: 'done' }, review_input: reviewInput('b'.repeat(64)) };
    await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'same-base', now: 1001,
      items: [itemB], callReview: async () => { calls += 1; return record('approve'); },
    });
    assert.equal(calls, 1);
  });

  it('onEvent receives ONE complete deferred batch (never partial/per-item) and defers all appends', async () => {
    // The recovery mode contract: dispatch-wave assigns deferredEvents = the whole batch from
    // a SINGLE onEvent call, so recordWaveResult can append it atomically after all guards
    // pass. A per-item or partial callback would let a partial batch leak into the log.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-task-review-defer-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const items = [
      { task_id: 1, digest: { task_id: 1, status: 'done' }, review_input: reviewInput('a'.repeat(64)) },
      { task_id: 2, digest: { task_id: 2, status: 'done' }, review_input: reviewInput('b'.repeat(64)) },
      { task_id: 3, digest: { task_id: 3, status: 'pending' }, review_input: reviewInput('c'.repeat(64)) },
    ];
    let calls = 0;
    let batch = null;
    await reviewCompletedTasks({
      statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1000,
      items,
      callReview: async () => record('approve'),
      onEvent: (events) => { calls += 1; batch = events; },
    });
    // Exactly one callback, containing ONLY the two done tasks (pending is skipped).
    assert.equal(calls, 1, 'onEvent is called exactly once for the whole batch');
    assert.equal(batch.length, 2, 'the batch contains one entry per done task');
    assert.deepEqual(batch.map((e) => e.event.data.task), [1, 2], 'batch is complete and ordered');
    for (const entry of batch) {
      assert.equal(entry.event.type, 'task_adversary_review');
      assert.equal(entry.review.verdict, 'approve');
    }
    // NOTHING was appended — the append is deferred to the caller (recordWaveResult).
    assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false, 'deferred mode appends nothing');
  });
});

for (const episode_subject of [undefined, 'old-episode', 'new-episode']) {
  it(`X22 R3 F2 centralized response ${episode_subject ?? 'missing'} preserves or refuses producer echo`, async () => {
    const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-task-review-episode-'));
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, 'schema_version: 9.0.0\n');
    const response = record('approve', episode_subject === undefined ? {} : { episode_subject });
    const before = JSON.stringify(response);
    const call = () => reviewCompletedTasks({ statePath, runId: 'run-1', wave: 2, baseSha: 'base', now: 1000,
      items: [{ task_id: 7, digest: { task_id: 7, status: 'done' },
        review_input: { ...reviewInput(), episode_subject: 'new-episode' } }],
      callReview: async (args) => { assert.equal(args.subject, 'new-episode'); return response; },
    });
    if (episode_subject === 'new-episode') {
      const out = await call();
      assert.equal(out[0].review.episode_subject, episode_subject);
      assert.equal(out[0].review.verdict, 'approve');
      assert.equal(projectReviewRecord(response).episode_subject, episode_subject);
      const event = JSON.parse(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim());
      assert.equal(event.data.review.episode_subject, episode_subject);
    } else {
      await assert.rejects(call, /episode.*mismatch/);
      assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false, 'refused before append');
    }
    assert.equal(JSON.stringify(response), before, 'never overwrite supplied echo');
  });
}

it('review contract: a stored rework with no findings still reads as rework', () => {
  const sha = 'c'.repeat(64);
  const event = {
    type: 'task_adversary_review', ts: '2020-01-01T00:00:00.000Z', summary: 'stored rework', note: 'stored rework',
    data: { run: 'run-1', task: 7, sha, count: 0, base: 'base', review: {
      verdict: 'rework', findings: [], blocking_findings: [], summary: 'stored rework', harness: healthy,
    } },
  };
  const prior = readEligibleTaskReviewEvent(`${JSON.stringify(event)}\n`,
    { run: 'run-1', task: 7, sha }, { current: { ok: true, identity: { legacy: true, goals_hash: null } } });
  assert.equal(prior.present, true);
  assert.equal(prior.review.verdict, 'rework');
  assert.deepEqual(prior.review.blocking_findings, []);
  assert.equal(projectReviewRecord({ final_verdict: 'rework', findings: [], blocking_findings: [],
    summary: 'stored rework', harness: healthy }).verdict, 'rework');
});

it('review flow rescope: only the two contradictory canonical submissions change the projection', () => {
  const finding = { summary: 'explain the defect' };
  const fields = {
    final_verdict: [undefined, 'approve', 'rework', 'reject', 'error', 'bogus'],
    blocking_findings: [undefined, [], [finding], 'a blocker', finding],
    findings: [undefined, [], [finding], 'a finding'],
    disposition: [undefined, 'accept', 'revise', 'reject', 'inconclusive', 'bogus'],
    blockers: [undefined, [], [finding], 'a fleet blocker'],
    advisories: [undefined, [], [finding]],
  };
  const receipts = Object.entries(fields).reduce((grid, [key, values]) =>
    grid.flatMap((r) => values.map((value) => value === undefined ? r : { ...r, [key]: value })), [{ harness: healthy }]);
  assert.equal(receipts.length, 8640);
  let approved = false;
  let reworkWithFinding = false;
  for (const r of receipts) {
    const example = JSON.stringify(r);
    const before = projectReviewRecord(r);
    const submitted = canonicalizeSubmittedReview(Object.freeze(r));
    const after = projectReviewRecord(submitted);
    const count = Array.isArray(r.blocking_findings) ? r.blocking_findings.length : null;
    if ((r.final_verdict === 'approve' && count > 0) || (r.final_verdict === 'rework' && count === 0)) {
      assert.equal(after.verdict, 'error', example);
      assert.equal(taskReviewBlocksWave(after), true, example);
    } else {
      assert.deepEqual(after, before, example);
      assert.equal(submitted, r, example);
    }
    approved ||= !taskReviewBlocksWave(after);
    reworkWithFinding ||= after.verdict === 'rework' && after.blocking_findings[0]?.summary === finding.summary;
  }
  assert.ok(approved, 'the grid must allow a healthy approval');
  assert.ok(reworkWithFinding, 'the grid must preserve a rework finding');
});
