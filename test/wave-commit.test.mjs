// test/wave-commit.test.mjs — recordWaveResult: the §2a wave-completion transaction in code (T2.2).
// REAL git in temp repos (no injection): the module's value is the exact interleaving of atomic
// state writes with -C-qualified local git, so the tests exercise genuine MAIN+worktree pairs.
// The five plan-mandated cases: clean wave, out-of-scope revert, dirty-WT crash reconcile,
// split-commit isolation, lost-to-other abort — plus the failed-task marker semantics and the
// precondition guards (foreign wave / plan run).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { recordWaveResult } from '../lib/wave-commit.mjs';
import { reviewNativeResult, writeWaveDispatchRecord } from '../lib/dispatch-wave.mjs';
import { captureWatchBaseline, writeWatchBaseline, snapshotRepoState, snapshotWatchList, verifyWatchListDelta, watchBaselinePath, workspaceRootFor } from '../lib/watch-integrity.mjs';
import { appendEvent, readState, writeState } from '../lib/bundle.mjs';
import { buildOwnerIdentity } from '../lib/owner.mjs';
import { acquireOwner } from '../lib/owner-fs.mjs';

const recoveryDispatchPolicy = JSON.parse(fs.readFileSync(new URL('./fixtures/dispatch-map.json', import.meta.url), 'utf8'));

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

function git(dir, ...args) {
  return String(execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })).trim();
}
function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

// A MAIN repo (initial commit: rogue.txt + src/seed.txt), a real linked worktree on
// masterplan/<slug>, a bundle with the given tasks + active_run marker, and the owner
// lock held by identity sess-A (record-result's heartbeat is STRICT: acquire precedes).
// bundleLocus 'worktree' places the bundle inside the run worktree (the WT-resident
// shape the pricing-capture bundle uses) instead of MAIN (the documented split).
function makeFixture({ tasks, activeRun, slug = 't22', bundleLocus = 'main' }) {
  const tmp = mkdtempTracked(path.join(os.tmpdir(), 'mp-wavecommit-'));
  const MAIN = path.join(tmp, 'main');
  fs.mkdirSync(MAIN, { recursive: true });
  git(MAIN, 'init', '--initial-branch=main');
  git(MAIN, 'config', 'user.email', 'test@test');
  git(MAIN, 'config', 'user.name', 'test');
  git(MAIN, 'config', 'commit.gpgsign', 'false');
  write(MAIN, 'rogue.txt', 'original\n');
  write(MAIN, 'src/seed.txt', 'seed\n');
  // Mirror the production shape: the linked worktrees dir is ignored in MAIN, so the
  // state commit's bundle pathspec is a no-op when the bundle lives in the worktree.
  write(MAIN, '.gitignore', '.worktrees/\n');
  git(MAIN, 'add', '.');
  git(MAIN, 'commit', '-q', '-m', 'initial');
  const WT = path.join(MAIN, '.worktrees', slug);
  git(MAIN, 'worktree', 'add', '-q', '-b', `masterplan/${slug}`, WT);
  const bundleHost = bundleLocus === 'worktree' ? WT : MAIN;
  const bundleDir = path.join(bundleHost, 'docs', 'masterplan', slug);
  const statePath = path.join(bundleDir, 'state.yml');
  writeState(statePath, {
    schema_version: 8,
    slug,
    status: 'in-progress',
    phase: 'execute',
    worktree: WT,
    tasks,
    active_run: activeRun,
  });
  const self = buildOwnerIdentity({ host: 'h1', session: 'sess-A', slug, now: 1000 });
  const acq = acquireOwner(bundleDir, self, { now: 1000 });
  assert.equal(acq.outcome, 'acquire');
  return { tmp, MAIN, WT, bundleDir, statePath, self };
}

const digest = (id, status, extra = {}) => ({
  task_id: id,
  digest: { task_id: id, status, files_changed: [], summary: '', blockers: [], ...extra.digest },
  review: extra.review ?? null,
});

function dependentWave() {
  const files = ['src/a.txt', 'src/b.txt'];
  const fx = makeFixture({
    tasks: files.map((file, i) => ({ id: i + 1, wave: 1, status: 'pending', files: [file] })),
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: files, baseline: [] },
  });
  files.forEach((file) => write(fx.WT, file, `${file} candidate\n`));
  appendEvent(fx.statePath, { type: 'test_fixture', summary: 'Before recording' });
  fx.plan = (dep) => write(fx.bundleDir, 'plan.index.json', JSON.stringify({ tasks: [
    { id: 1, key: 'prerequisite', wave: 1, files: [files[0]] },
    { id: 2, key: 'dependent', wave: 1, files: [files[1]], deps: [dep] },
  ] }));
  fx.record = (review) => recordWaveResult({ statePath: fx.statePath, self: fx.self, now: 2000,
    result: { wave: 1, tasks: [digest(2, 'done', { review: { verdict: 'clean' } }), digest(1, 'done', { review })] } });
  fx.snapshot = () => ({
    state: fs.readFileSync(fx.statePath),
    events: fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl')),
    heads: [fx.MAIN, fx.WT].map((repo) => git(repo, 'rev-parse', 'HEAD')),
    statuses: [fx.MAIN, fx.WT].map((repo) => git(repo, 'status', '--porcelain')),
  });
  return fx;
}

test('review flow: partial recording refuses same-wave dependencies by id and by key with zero writes', () => {
  for (const dep of ['1', 'prerequisite']) {
    const fx = dependentWave();
    fx.plan(dep);
    const before = fx.snapshot();
    const result = fx.record({ verdict: 'rework', blocking_findings: [{ summary: 'Fix prerequisite' }] });
    assert.equal(result.op, 'ask');
    assert.equal(result.ask, 'blocking-reviews');
    assert.deepEqual(result.dependency_links, [{ task_id: 2, depends_on: 1 }]);
    assert.match(result.reason, /remaining tasks.*approved together/i);
    assert.deepEqual(fx.snapshot(), before);
    assert.deepEqual(readState(fx.statePath).tasks.map((task) => task.status), ['pending', 'pending']);
  }
});

test('review flow: same-wave dependency allows an entirely approved batch', () => {
  const fx = dependentWave();
  fx.plan('prerequisite');
  const result = fx.record({ verdict: 'clean' });
  assert.equal(result.outcome, 'recorded');
  assert.deepEqual(result.recorded, [2, 1]);
  assert.equal(result.cleared, true);
  assert.deepEqual(readState(fx.statePath).tasks.map((task) => task.status), ['done', 'done']);
});

test('review flow: relative and absolute declarations of a shared changed file refuse a mixed batch', () => {
  const fx = dependentWave();
  const state = readState(fx.statePath);
  state.tasks[1].files = [path.join(fx.WT, 'src/a.txt')];
  writeState(fx.statePath, state);
  const before = fx.snapshot();
  const result = fx.record({ verdict: 'rework', blocking_findings: [{ summary: 'Fix the shared file' }] });
  assert.equal(result.op, 'ask');
  assert.equal(result.ask, 'blocking-reviews');
  assert.match(result.reason, /src\/a.txt is shared by accepted and review-blocked tasks/);
  assert.deepEqual(fx.snapshot(), before);
});

test('clean wave: marks done, split commit lands, marker clears, next=complete', () => {
  const fx = makeFixture({
    tasks: [
      { id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['src/b.txt'] },
    ],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt', 'src/b.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  write(fx.WT, 'src/b.txt', 'B\n');
  const mainHeadBefore = git(fx.MAIN, 'rev-parse', 'HEAD');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [digest(1, 'done'), digest(2, 'done', { review: { verdict: 'clean' } })],
    },
  });

  assert.equal(res.outcome, 'recorded');
  assert.deepEqual(res.recorded, [1, 2]);
  assert.deepEqual(res.failed, []);
  assert.equal(res.scope.ok, true);
  assert.deepEqual(res.reverted, []);
  assert.deepEqual(res.blocking_reviews, [], 'no-review and legacy clean both remain accepted');
  assert.equal(res.cleared, true);
  assert.equal(res.next.action, 'complete');

  // Code commit: both files, WT clean after.
  assert.ok(res.commits.code);
  const codeFiles = git(fx.WT, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.deepEqual(codeFiles.sort(), ['src/a.txt', 'src/b.txt']);
  assert.equal(git(fx.WT, 'status', '--porcelain'), '');

  // State commit in MAIN: bundle paths only, marker gone, tasks done, event in the SAME commit.
  assert.ok(res.commits.state);
  assert.notEqual(git(fx.MAIN, 'rev-parse', 'HEAD'), mainHeadBefore);
  const stateFiles = git(fx.MAIN, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.deepEqual(stateFiles.sort(), [`docs/masterplan/t22/events.jsonl`, `docs/masterplan/t22/state.yml`]);
  const after = readState(fx.statePath);
  assert.equal(after.active_run, null);
  assert.deepEqual(after.tasks.map((t) => t.status), ['done', 'done']);
  const events = fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.at(-1), {
    type: 'wave_recorded', ts: new Date(2000).toISOString(), phase: 'execute', wave: 1,
    recorded: res.recorded, failed: res.failed, cleared: res.cleared,
    note: events.at(-1).note, commits: { code: res.commits.code, code_by_repo: res.commits.code_by_repo },
  });
});

const healthyHarness = {
  degraded: false, timed_out: false, stalled: false,
  deadline_exceeded: false, regions_unreviewed: 0,
  extraction_degraded: false,
};

const canonicalReview = (verdict, extra = {}) => ({
  verdict,
  findings: [{ file: 'src/a.txt', line: 1, summary: `${verdict} finding`, severity: 'major' }],
  blocking_findings: verdict === 'approve' ? [] : [{ summary: `${verdict} blocker` }],
  summary: `${verdict} summary`,
  harness: { ...healthyHarness },
  ...extra,
});

for (const verdict of ['rework', 'reject', 'error']) {
  test(`record-result surfaces canonical ${verdict} in blocking_reviews`, () => {
    const fx = makeFixture({
      tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
      activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
    });
    write(fx.WT, 'src/a.txt', 'A\n');
    const review = canonicalReview(verdict);
    const res = recordWaveResult({
      statePath: fx.statePath, self: fx.self, now: 2000,
      result: { wave: 1, baseline: [], tasks: [{
        task_id: 1,
        review,
        digest: { ...digest(1, 'done').digest, review },
      }] },
    });
    assert.equal(res.blocking_reviews.length, 1);
    assert.equal(res.blocking_reviews[0].id, 1);
    assert.equal(res.blocking_reviews[0].verdict, verdict);
    assert.ok(Array.isArray(res.blocking_reviews[0].findings));
  });
}

test('record-result blocks a degraded approve', () => {
  const fx = makeFixture({ tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }], activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] } });
  write(fx.WT, 'src/a.txt', 'A\n');
  const review = canonicalReview('approve', { harness: { ...healthyHarness, degraded: true } });
  const res = recordWaveResult({
    statePath: fx.statePath, self: fx.self, now: 2000,
    result: { wave: 1, baseline: [], tasks: [{
      task_id: 1, review, digest: { ...digest(1, 'done').digest, review },
    }] },
  });
  assert.equal(res.blocking_reviews[0].verdict, 'error');
});

test('record-result accepts a healthy canonical approve', () => {
  const fx = makeFixture({ tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }], activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] } });
  write(fx.WT, 'src/a.txt', 'A\n');
  const review = canonicalReview('approve');
  const res = recordWaveResult({
    statePath: fx.statePath, self: fx.self, now: 2000,
    result: { wave: 1, baseline: [], tasks: [{
      task_id: 1, review, digest: { ...digest(1, 'done').digest, review },
    }] },
  });
  assert.deepEqual(res.blocking_reviews, []);
});

test('record-result preserves legacy blocking review on redrive', () => {
  const fx = makeFixture({ tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }], activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] } });
  write(fx.WT, 'src/a.txt', 'A\n');
  const review = { verdict: 'blocking', findings: 'legacy blocker' };
  const res = recordWaveResult({
    statePath: fx.statePath, self: fx.self, now: 2000,
    result: { wave: 1, baseline: [], tasks: [{
      task_id: 1, review, digest: { ...digest(1, 'done').digest, review },
    }] },
  });
  assert.equal(res.op, 'ask');
  assert.equal(res.ask, 'blocking-reviews');
  assert.deepEqual(res.blocking_reviews, [{ id: 1, verdict: 'reject',
    findings: [{ summary: 'legacy blocker', severity: 'blocking' }], usable: false }]);
  assert.deepEqual(res.recorded, []);
  assert.equal(readState(fx.statePath).tasks[0].status, 'pending');
});

test('REGRESSION: the controller\'s own Guard-D heartbeat is not a watch breach', () => {
  // e2e finding 7 (test/e2e-native-wave-report.md): .owner* was excluded from the state-
  // commit pathspec but NOT from MAIN_TRANSACTION_FILES, so every single record reported
  // "MAIN changed outside the controller's transaction files: …owner.hb…" — a false
  // positive on a file the controller refreshes on every §2 entry, by design.
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  const baseline = captureWatchBaseline({
    mainRoot: fx.MAIN, bundleDir: fx.bundleDir, worktree: fx.WT, slug: 't22', scopePaths: ['src/a.txt'],
  });
  writeWatchBaseline(fx.bundleDir, 1, baseline);

  // The heartbeat moves DURING the wave — that is what a live owner does.
  const hb = fs.readdirSync(fx.bundleDir).find((f) => f.startsWith('.owner.hb.'));
  assert.ok(hb, 'the fixture holds the lock, so a heartbeat sentinel exists');
  fs.writeFileSync(path.join(fx.bundleDir, hb), JSON.stringify({ beat: 2 }));
  write(fx.WT, 'src/a.txt', 'A\n');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.outcome, 'recorded');
  assert.equal(res.watch.checked, true, 'the watch ran — this is not a vacuous pass');
  assert.equal(res.watch.ok, true, `heartbeat must not breach; got ${JSON.stringify(res.watch.violations)}`);
  assert.equal(
    res.watch.violations.filter((v) => String(v.path).includes('.owner')).length, 0,
    'no violation names an owner sentinel',
  );
  // …and the sentinel is still never committed (the pathspec exclusion is untouched).
  const stateFiles = git(fx.MAIN, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.ok(!stateFiles.some((f) => f.includes('.owner')), 'owner sentinels stay out of the state commit');
});

test('WT-resident bundle: the wave never flags or reverts the controller\'s own worktree bookkeeping', () => {
  // 2026-09-11 (the pricing-capture bundle, which lives inside its run worktree):
  // record-result's scope after-capture read the controller's OWN writes — events.jsonl
  // appends, the wave dispatch record, the watch sidecar — as out-of-scope worktree
  // changes, and step 3 REVERTED them: the wave's review events were wiped by the
  // transaction that recorded them. The controller transaction files are exempt in
  // whichever watched repo hosts the bundle, not just MAIN.
  const fx = makeFixture({
    bundleLocus: 'worktree',
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  // The launched bundle is committed in the WT (state.yml + the events log so far).
  write(fx.bundleDir, 'events.jsonl', `${JSON.stringify({ type: 'seed' })}\n`);
  git(fx.WT, 'add', '-A');
  git(fx.WT, 'commit', '-q', '-m', 'bundle seeded in wt');
  const baseline = captureWatchBaseline({
    mainRoot: fx.MAIN, bundleDir: fx.bundleDir, worktree: fx.WT, slug: 't22', scopePaths: ['src/a.txt'],
  });
  writeWatchBaseline(fx.bundleDir, 1, baseline);

  // Mid-wave: the controller's own bookkeeping moves in the WT (dispatch record written
  // at launch, an event appended through the wave), plus the task's real work.
  write(fx.bundleDir, 'wave-1.dispatch.json', '{}\n');
  fs.appendFileSync(path.join(fx.bundleDir, 'events.jsonl'), `${JSON.stringify({ type: 'task_review' })}\n`);
  write(fx.WT, 'src/a.txt', 'A\n');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.outcome, 'recorded');
  assert.equal(res.scope.ok, true, `controller files are not scope breaches: ${JSON.stringify(res.scope.outOfScope)}`);
  assert.deepEqual(res.reverted, [], 'the transaction must not revert its own audit trail');
  assert.equal(res.watch.ok, true, `watch must accept the controller's WT transaction: ${JSON.stringify(res.watch.violations)}`);
  // The audit trail survives intact: the mid-wave append AND the wave_recorded summary.
  const events = fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(events.some((e) => e.type === 'task_review'), 'the mid-wave event survives');
  assert.equal(events.at(-1).type, 'wave_recorded');
  // The dispatch record + watch sidecar stay on disk (not cleaned as "out of scope").
  assert.ok(fs.existsSync(path.join(fx.bundleDir, 'wave-1.dispatch.json')));
  assert.ok(fs.existsSync(path.join(fx.bundleDir, '.wave-1.watch.json')));
});

test('WT-resident bundle: a child write to a non-transaction bundle file is still reverted', () => {
  // The negative control: the exemption is MAIN_TRANSACTION_FILES only, never the whole
  // bundle dir — a child rewriting spec.md mid-wave is a scope breach with a revert.
  const fx = makeFixture({
    bundleLocus: 'worktree',
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.bundleDir, 'events.jsonl', `${JSON.stringify({ type: 'seed' })}\n`);
  write(fx.bundleDir, 'spec.md', '# original spec\n');
  git(fx.WT, 'add', '-A');
  git(fx.WT, 'commit', '-q', '-m', 'bundle seeded in wt');

  write(fx.bundleDir, 'spec.md', '# rewritten by a child\n');
  write(fx.WT, 'src/a.txt', 'A\n');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.scope.ok, false, 'spec.md is not a controller transaction file');
  assert.ok(res.scope.outOfScope.some((p) => p.endsWith('docs/masterplan/t22/spec.md')));
  assert.ok(res.reverted.some((p) => p.endsWith('spec.md')), 'the breach is reverted');
  assert.equal(fs.readFileSync(path.join(fx.bundleDir, 'spec.md'), 'utf8'), '# original spec\n');
});

test('REGRESSION: excluding the heartbeat did not blind the watch to a real MAIN write', () => {
  // The negative control for the test above: the fix must be an exclusion of two known
  // controller-written sentinels, not a weakening of the MAIN allowed-delta check.
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  const baseline = captureWatchBaseline({
    mainRoot: fx.MAIN, bundleDir: fx.bundleDir, worktree: fx.WT, slug: 't22', scopePaths: ['src/a.txt'],
  });
  writeWatchBaseline(fx.bundleDir, 1, baseline);

  write(fx.MAIN, 'child-main.txt', 'MAIN-BREACH\n'); // a child writing into MAIN
  write(fx.WT, 'src/a.txt', 'A\n');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.outcome, 'recorded', 'an ordinary watch breach is audit, not a recording refusal');
  assert.equal(res.watch.ok, false, 'a real MAIN write is still reported');
  assert.ok(
    res.watch.violations.some((v) => String(v.path).includes('child-main.txt')),
    `the offending path is named; got ${JSON.stringify(res.watch.violations)}`,
  );
  assert.match(fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8'), /"type":"watch_list_breach"/);
});

function watchedRecordingFixture(bundleLocus = 'main') {
  const fx = makeFixture({ bundleLocus,
    tasks: [
      { id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['src/b.txt'] },
    ],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt', 'src/b.txt'], baseline: [] },
  });
  appendEvent(fx.statePath, { type: 'fixture_started' });
  const baseline = captureWatchBaseline({ mainRoot: fx.MAIN, bundleDir: fx.bundleDir,
    worktree: fx.WT, slug: 't22', scopePaths: ['src/a.txt', 'src/b.txt'] });
  writeWatchBaseline(fx.bundleDir, 1, baseline);
  write(fx.WT, 'src/a.txt', 'worker result\n');
  return { ...fx, baseline };
}

function assertWatchedRecordingRefuses(fx, expected) {
  const snapshot = () => ({
    state: fs.readFileSync(fx.statePath, 'utf8'),
    events: fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8'),
    refs: git(fx.MAIN, 'show-ref'),
    status: [fx.MAIN, fx.WT].map(repo => git(repo, '--no-optional-locks', 'status', '--porcelain')),
    ownerFiles: fs.readdirSync(fx.bundleDir).filter(name => name.startsWith('.owner'))
      .map(name => fs.readFileSync(path.join(fx.bundleDir, name), 'utf8')),
  });
  const before = snapshot();
  assert.throws(() => recordWaveResult({ statePath: fx.statePath, self: fx.self, now: 2000,
    result: { wave: 1, tasks: [digest(1, 'done')] } }), expected);
  assert.deepEqual(snapshot(), before);
  assert.equal(fs.existsSync(path.join(fx.bundleDir, '.wave-recording.json')), false);
}

for (const [name, forge, reason, refusal = /controller state tamper.*state\.yml/] of [
  ['archived phase', st => { st.phase = 'archived'; }, /phase.*archived/],
  ['left execute phase', st => { st.phase = 'plan'; }, /phase.*plan/],
  ['archived status', st => { st.status = 'archived'; }, /status.*archived/, /bundle is archived/],
  ['abandoned status', st => { st.status = 'abandoned'; }, /status.*abandoned/],
  ['cleared active_run', st => { st.active_run = null; }, /active_run.*cleared/, /no active_run marker/],
  ['forged task 2 done', st => { st.tasks[1].status = 'done'; }, /task 2.*done/],
  ['forged task 2 waived', st => { st.tasks[1].status = 'waived'; }, /task 2.*waived/],
  ['newly added done task', st => { st.tasks.push({ id: 3, status: 'done', wave: 1 }); }, /task 3.*done/],
  ['illegal top-level key', st => { st.goals = ['forged']; }, /changed fields.*goals/],
  ['malformed task state', st => { st.tasks = '[broken'; }, /no longer parses.*tasks/],
  ['deleted pending task', st => { st.tasks = st.tasks.filter((t) => t.id !== 2); }, /task 2 was removed/],
]) {
  test('controller state tamper: ' + name + ' is flagged and recording writes nothing', () => {
    const fx = watchedRecordingFixture(name === 'forged task 2 done' ? 'worktree' : 'main');
    const state = readState(fx.statePath);
    forge(state);
    writeState(fx.statePath, state);
    const after = snapshotWatchList(Object.values(fx.baseline.snapshots));
    const watch = verifyWatchListDelta(fx.baseline.snapshots, after, ['src/a.txt', 'src/b.txt'], { bundle: fx.baseline.bundle });
    const stateViolation = watch.violations.find(v => v.path.endsWith('/state.yml'));
    assert.ok(stateViolation, JSON.stringify(watch));
    assert.match(stateViolation.reason, reason);
    assert.equal(stateViolation.controllerTamper, true);
    assertWatchedRecordingRefuses(fx, refusal);
  });
}

test('record-result: clean status in both snapshots does not hide committed controller state tamper', () => {
  const fx = watchedRecordingFixture();
  const rel = path.relative(fx.MAIN, fx.statePath);
  git(fx.MAIN, 'add', '--', rel);
  git(fx.MAIN, 'commit', '-qm', 'launch controller state');
  writeWatchBaseline(fx.bundleDir, 1, captureWatchBaseline({ mainRoot: fx.MAIN, bundleDir: fx.bundleDir,
    worktree: fx.WT, slug: 't22', scopePaths: ['src/a.txt', 'src/b.txt'] }));
  const state = readState(fx.statePath);
  state.tasks[1].status = 'done';
  writeState(fx.statePath, state);
  git(fx.MAIN, 'add', '--', rel);
  git(fx.MAIN, 'commit', '-qm', 'simulated child commit');
  assertWatchedRecordingRefuses(fx, /controller state tamper.*task 2.*done/);
});

for (const [name, damage, expected] of [
  ['corrupt JSON', file => fs.writeFileSync(file, '{'), SyntaxError],
  ['non-ENOENT I/O', file => { fs.unlinkSync(file); fs.mkdirSync(file); }, { code: 'EISDIR' }],
]) {
  test('record-result: ' + name + ' in the watch baseline is not treated as absence', () => {
    const fx = watchedRecordingFixture();
    damage(watchBaselinePath(fx.bundleDir, 1));
    assertWatchedRecordingRefuses(fx, expected);
  });
}

test('out-of-scope revert: tracked offender restored via checkout, untracked removed via clean; in-scope work stands', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n'); // in scope
  write(fx.WT, 'rogue.txt', 'tampered\n'); // tracked, OUT of scope
  write(fx.WT, 'evil.txt', 'evil\n'); // untracked, OUT of scope

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.scope.ok, false);
  assert.deepEqual(res.reverted.sort(), ['evil.txt', 'rogue.txt']);
  assert.equal(fs.readFileSync(path.join(fx.WT, 'rogue.txt'), 'utf8'), 'original\n');
  assert.equal(fs.existsSync(path.join(fx.WT, 'evil.txt')), false);
  // Code commit carries ONLY the in-scope file; the wave still completes.
  const codeFiles = git(fx.WT, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.deepEqual(codeFiles, ['src/a.txt']);
  assert.equal(res.cleared, true);
});

test('dirty-WT crash reconcile (result:null): no marks, the verify→revert→commit→clear tail re-runs off the persisted baseline', () => {
  // Crash simulation: marks were already written (tasks done) but the marker is intact and
  // the WT still holds the wave's uncommitted in-scope work — the §2 finalize_run row.
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'done', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');

  const res = recordWaveResult({ statePath: fx.statePath, self: fx.self, now: 2000, result: null });

  assert.equal(res.mode, 'reconcile');
  assert.deepEqual(res.recorded, []);
  assert.ok(res.commits.code, 'the stranded in-scope work gets its code commit');
  assert.equal(res.cleared, true);
  assert.ok(res.commits.state);
  assert.equal(readState(fx.statePath).active_run, null);
  assert.equal(res.next.action, 'complete');
  // Idempotence: a second reconcile (clean WT, no marker) has nothing to do — and indeed
  // refuses loudly rather than inventing a transaction.
  assert.throws(
    () => recordWaveResult({ statePath: fx.statePath, self: fx.self, now: 3000, result: null }),
    /no active_run/
  );
});

test('interrupted split code commit resumes the second locus without re-committing the first', () => {
  const fx = makeFixture({ tasks: [], activeRun: { wave: 1, baseline: [] } });
  const siblingMain = path.join(fx.tmp, 'external-edit-locus');
  fs.mkdirSync(siblingMain);
  git(siblingMain, 'init', '-q', '--initial-branch=main');
  git(siblingMain, 'config', 'user.email', 'test@test');
  git(siblingMain, 'config', 'user.name', 'test');
  git(siblingMain, 'config', 'commit.gpgsign', 'false');
  git(siblingMain, 'commit', '-q', '--allow-empty', '-m', 'seed');
  const sibling = path.join(siblingMain, '.worktrees', 't22');
  git(siblingMain, 'worktree', 'add', '-qb', 'masterplan/t22', sibling);
  const externalFile = path.join(siblingMain, 'b.txt');
  const state = readState(fx.statePath);
  state.active_run.scope = ['src/a.txt', externalFile];
  state.tasks = state.active_run.scope.map((file, i) => ({ id: i + 1, wave: 1, status: 'pending', files: [file] }));
  writeState(fx.statePath, state);
  writeWatchBaseline(fx.bundleDir, 1, captureWatchBaseline({ mainRoot: fx.MAIN, bundleDir: fx.bundleDir,
    worktree: fx.WT, slug: state.slug, scopePaths: state.active_run.scope }));
  write(fx.WT, 'src/a.txt', 'A\n');
  write(sibling, 'b.txt', 'B\n');
  const secondBase = git(sibling, 'rev-parse', 'HEAD');
  const hooks = path.join(fx.tmp, '.crash-hooks');
  write(hooks, 'pre-commit', '#!/bin/sh\necho injected-second-code-commit >&2\nexit 1\n');
  fs.chmodSync(path.join(hooks, 'pre-commit'), 0o755);
  git(sibling, 'config', 'core.hooksPath', hooks);
  const args = { statePath: fx.statePath, self: fx.self, now: 2000 };
  assert.throws(() => recordWaveResult({ ...args, result: { wave: 1, tasks: [digest(1, 'done'), digest(2, 'done')] } }),
    /recording interrupted.*injected-second-code-commit/);
  const first = git(fx.WT, 'rev-parse', 'HEAD');
  assert.equal(git(fx.WT, 'show', 'HEAD:src/a.txt'), 'A');
  assert.equal(git(sibling, 'rev-parse', 'HEAD'), secondBase);
  git(sibling, 'config', '--unset', 'core.hooksPath');
  const res = recordWaveResult(args);
  assert.deepEqual(res.recorded, [1, 2]);
  assert.equal(git(fx.WT, 'rev-parse', 'HEAD'), first);
  assert.equal(git(sibling, 'show', 'HEAD:b.txt'), 'B');
  assert.deepEqual(res.commits.code_by_repo, { [fx.WT]: first, [sibling]: git(sibling, 'rev-parse', 'HEAD') });
  assert.equal(res.cleared, true);
});

test('split-commit isolation: pathspec commits never sweep unrelated staged content in MAIN or the WT', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  // Foreign staged content: the user's own in-flight work in MAIN, and a staged tracked
  // modification in the WT that is not the wave's (e.g. a sibling agent's prepared edit).
  write(fx.MAIN, 'unrelated.txt', 'user work\n');
  git(fx.MAIN, 'add', 'unrelated.txt');
  write(fx.WT, 'src/seed.txt', 'foreign staged edit\n');
  git(fx.WT, 'add', 'src/seed.txt');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  // Code commit: ONLY the wave's pathspec, regardless of what else was staged in the WT.
  const codeFiles = git(fx.WT, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.deepEqual(codeFiles, ['src/a.txt']);
  // State commit: ONLY the bundle dir; the user's staged file survives, still staged.
  const stateFiles = git(fx.MAIN, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.ok(stateFiles.every((f) => f.startsWith('docs/masterplan/')), `unexpected sweep: ${stateFiles}`);
  assert.match(git(fx.MAIN, 'status', '--porcelain', '--', 'unrelated.txt'), /^A /);
  assert.ok(res.commits.code && res.commits.state);
});

test('lost-to-other: aborts with ZERO writes — no marks, no commits, no events', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  const mainHead = git(fx.MAIN, 'rev-parse', 'HEAD');
  const wtHead = git(fx.WT, 'rev-parse', 'HEAD');
  const stateBytes = fs.readFileSync(fx.statePath, 'utf8');

  const other = buildOwnerIdentity({ host: 'h1', session: 'sess-B', slug: 't22', now: 1500 });
  const res = recordWaveResult({
    statePath: fx.statePath,
    self: other,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.outcome, 'lost-to-other');
  assert.ok(res.incumbent);
  assert.equal(fs.readFileSync(fx.statePath, 'utf8'), stateBytes, 'state untouched');
  assert.equal(git(fx.MAIN, 'rev-parse', 'HEAD'), mainHead);
  assert.equal(git(fx.WT, 'rev-parse', 'HEAD'), wtHead);
  assert.equal(fs.existsSync(path.join(fx.bundleDir, 'events.jsonl')), false, 'no event appended');
  assert.equal(fs.existsSync(path.join(fx.WT, 'src/a.txt')), true, 'work left in place for the owner');
});

test('failed task: left pending, marker intact, partial edits stay UNCOMMITTED, next=recover_wave', () => {
  const fx = makeFixture({
    tasks: [
      { id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['src/b.txt'] },
    ],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt', 'src/b.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n'); // done task's work
  write(fx.WT, 'src/b.txt', 'partial\n'); // FAILED task's partial edit

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'done'),
        digest(2, 'failed', { digest: { summary: 'tests red', blockers: ['suite fails'] } }),
      ],
    },
  });

  assert.deepEqual(res.recorded, [1]);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].id, 2);
  assert.deepEqual(res.failed[0].blockers, ['suite fails']);
  // Done task's file committed; failed task's partial edit NOT (recover's checkout must reset it).
  const codeFiles = git(fx.WT, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.deepEqual(codeFiles, ['src/a.txt']);
  assert.match(git(fx.WT, 'status', '--porcelain', '--', 'src/b.txt'), /src\/b\.txt/);
  // Marker stays so decide can recover; task 2 is the redispatch target.
  assert.equal(res.cleared, false);
  const after = readState(fx.statePath);
  assert.equal(after.active_run.wave, 1);
  assert.deepEqual(after.tasks.map((t) => t.status), ['done', 'pending']);
  assert.equal(res.next.action, 'recover_wave');
  assert.deepEqual(res.next.tasks.map((t) => t.id), [2]);
  assert.deepEqual(res.next.resetPaths, ['src/b.txt']);
});

test('preconditions: foreign-wave result, plan-run marker, no marker, unknown task id all refuse loudly', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  const base = { statePath: fx.statePath, self: fx.self, now: 2000 };
  assert.throws(
    () => recordWaveResult({ ...base, result: { wave: 2, tasks: [digest(1, 'done')] } }),
    /foreign result/
  );
  // Unknown task id: markTask throws BEFORE any write — state on disk is untouched.
  const bytes = fs.readFileSync(fx.statePath, 'utf8');
  assert.throws(() => recordWaveResult({ ...base, result: { wave: 1, tasks: [digest(99, 'done')] } }), /no task with id 99/);
  assert.equal(fs.readFileSync(fx.statePath, 'utf8'), bytes);

  const planState = { ...readState(fx.statePath), active_run: { kind: 'plan', task_id: 'p1' } };
  writeState(fx.statePath, planState);
  assert.throws(() => recordWaveResult({ ...base, result: { tasks: [] } }), /plan run/);
  writeState(fx.statePath, { ...planState, active_run: null });
  assert.throws(() => recordWaveResult({ ...base, result: { tasks: [] } }), /no active_run/);
});

test('qctl digest: stays pending (not a failure), surfaced with its backend descriptor', () => {
  const fx = makeFixture({
    tasks: [
      { id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['src/b.txt'] },
    ],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt', 'src/b.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'done'),
        { task_id: 2, backend: { kind: 'qctl', queue: 'gpu' }, digest: { task_id: 2, status: 'qctl' }, review: null },
      ],
    },
  });

  assert.deepEqual(res.recorded, [1]);
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.qctl, [{ id: 2, backend: { kind: 'qctl', queue: 'gpu' } }]);
  assert.equal(res.cleared, false, 'qctl task is still pending — marker stays for the L1 qctl path');
  assert.deepEqual(readState(fx.statePath).tasks.map((t) => t.status), ['done', 'pending']);
});

test('bin record-result honors owner_lock=off: no session id required (Codex P2 regression)', () => {
  // The bin glue must NOT resolve a Guard D identity before recordWaveResult's own
  // owner_lock check — a Codex/single-agent host has no CLAUDE_CODE_SESSION_ID at all.
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  writeState(fx.statePath, { ...readState(fx.statePath), concurrency: { owner_lock: 'off' } });
  write(fx.WT, 'src/a.txt', 'A\n');
  const BIN = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'masterplan.mjs');
  const resultPath = path.join(fx.bundleDir, 'r.json');
  fs.writeFileSync(resultPath, JSON.stringify({ wave: 1, baseline: [], tasks: [digest(1, 'done')] }));
  const env = { ...process.env };
  delete env.CLAUDE_CODE_SESSION_ID;
  const stdout = String(execFileSync('node', [BIN, 'record-result',
    `--state=${fx.statePath}`, `--result-file=${resultPath}`], { encoding: 'utf8', env }));
  const res = JSON.parse(stdout.slice(stdout.indexOf('{')));
  assert.equal(res.outcome, 'recorded');
  assert.deepEqual(res.recorded, [1]);
  assert.equal(readState(fx.statePath).tasks[0].status, 'done');
});

test('stale-epoch: a reaped worker resuming late is rejected before any state byte — reject beats the markTask pass', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', epoch: 5, scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  const mainHead = git(fx.MAIN, 'rev-parse', 'HEAD');
  const wtHead = git(fx.WT, 'rev-parse', 'HEAD');
  const stateBytes = fs.readFileSync(fx.statePath, 'utf8');
  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, epoch: 3, baseline: [], tasks: [digest(1, 'done')] },
  });
  assert.equal(res.outcome, 'stale-epoch');
  assert.equal(res.resultEpoch, 3);
  assert.equal(res.currentEpoch, 5);
  assert.equal(fs.readFileSync(fx.statePath, 'utf8'), stateBytes, 'state untouched');
  assert.equal(readState(fx.statePath).tasks[0].status, 'pending');
  assert.equal(git(fx.MAIN, 'rev-parse', 'HEAD'), mainHead);
  assert.equal(git(fx.WT, 'rev-parse', 'HEAD'), wtHead);
  assert.equal(fs.existsSync(path.join(fx.bundleDir, 'events.jsonl')), false, 'no event appended');
});

test('current-epoch: a result whose epoch matches the marker records normally', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', epoch: 5, scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, epoch: 5, baseline: [], tasks: [digest(1, 'done')] },
  });
  assert.equal(res.outcome, 'recorded');
  assert.deepEqual(res.recorded, [1]);
  assert.equal(res.cleared, true);
  assert.equal(readState(fx.statePath).tasks[0].status, 'done');
});

test('stale-epoch: an epoch-fenced marker rejects a result that carries no epoch', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', epoch: 2, scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });
  assert.equal(res.outcome, 'stale-epoch');
  assert.equal(res.resultEpoch, null);
  assert.equal(res.currentEpoch, 2);
  assert.equal(readState(fx.statePath).tasks[0].status, 'pending');
});

test('no-epoch marker: backward-compatible, no fencing applied', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });
  assert.equal(res.outcome, 'recorded');
  assert.equal(readState(fx.statePath).tasks[0].status, 'done');
});

// ===========================================================================
// dispatch provenance → degradation-visibility events (chunk A2)
// ===========================================================================

function readEvents(bundleDir) {
  const p = path.join(bundleDir, 'events.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
}

test('dispatch_degraded: emitted for a digest with dispatch.outcome=escalate, carrying task_id/outcome/reason/decision_id', () => {
  const fx = makeFixture({
    tasks: [
      { id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['src/b.txt'] },
    ],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt', 'src/b.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'done'),
        digest(2, 'blocked', { digest: {
          summary: 'execution escalated: backend_unconfigured',
          blockers: 'backend_unconfigured',
          dispatch: { outcome: 'escalate', reason: 'backend_unconfigured', decision_id: 'dec-77' },
        } }),
      ],
    },
  });

  assert.equal(res.outcome, 'recorded');
  const events = readEvents(fx.bundleDir);
  const degraded = events.filter((e) => e.type === 'dispatch_degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].task_id, 2);
  assert.equal(degraded[0].outcome, 'escalate');
  assert.equal(degraded[0].reason, 'backend_unconfigured');
  assert.equal(degraded[0].decision_id, 'dec-77');
  // The event lands BEFORE wave_recorded (same transaction, ordered).
  const idxDegraded = events.findIndex((e) => e.type === 'dispatch_degraded');
  const idxWave = events.findIndex((e) => e.type === 'wave_recorded');
  assert.ok(idxDegraded < idxWave, 'dispatch_degraded precedes wave_recorded');
  // Recording still proceeded: fail-VISIBLE, not fail-blocked.
  assert.deepEqual(res.recorded, [1]);
  assert.equal(res.failed[0].id, 2);
});

test('dispatch_degraded: emitted for dispatch.outcome=error', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });

  recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'blocked', { digest: {
          summary: 'execution error during native spawn: connection refused',
          blockers: 'connection refused',
          dispatch: { outcome: 'error', reason: 'connection refused' },
        } }),
      ],
    },
  });

  const degraded = readEvents(fx.bundleDir).filter((e) => e.type === 'dispatch_degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].outcome, 'error');
  assert.equal(degraded[0].reason, 'connection refused');
  assert.equal(degraded[0].decision_id, null, 'absent decision_id normalizes to null');
});

test('dispatch_degraded: emitted when degraded_fallback is present even on a successful worker outcome, fallback carried verbatim', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  const fallback = { skipped: [{ backend: 'qwen-local', cause: 'health_probe_failed' }] };

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'done', { digest: {
          dispatch: { outcome: 'worker', reason: "routed to backend 'pi'", decision_id: 'dec-9', degraded_fallback: fallback },
        } }),
      ],
    },
  });

  assert.deepEqual(res.recorded, [1], 'done task records normally — degradation is visibility, not a block');
  const degraded = readEvents(fx.bundleDir).filter((e) => e.type === 'dispatch_degraded');
  assert.equal(degraded.length, 1);
  assert.equal(degraded[0].outcome, 'worker');
  assert.deepEqual(degraded[0].degraded_fallback, fallback);
});

test('dispatch_inline_designed: a clean inline_designed digest gets its own queryable event, NOT dispatch_degraded', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });

  recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'blocked', { digest: {
          summary: 'execution returned execute_yourself',
          blockers: 'execute_yourself: Claude-tier route; route inline',
          dispatch: { outcome: 'inline_designed', reason: 'execute_yourself: Claude-tier route', decision_id: 'dec-5' },
        } }),
      ],
    },
  });

  const events = readEvents(fx.bundleDir);
  assert.equal(events.filter((e) => e.type === 'dispatch_degraded').length, 0, 'designed inline is NOT degraded');
  const inline = events.filter((e) => e.type === 'dispatch_inline_designed');
  assert.equal(inline.length, 1);
  assert.equal(inline[0].task_id, 1);
  assert.equal(inline[0].outcome, 'inline_designed');
  assert.equal(inline[0].decision_id, 'dec-5');
});

test('dispatch_degraded: an inline_designed digest WITH degraded_fallback is degraded (health-pruned chain), not designed-clean', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  const fallback = { skipped: [{ backend: 'pi', cause: 'backend_down' }] };

  recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'blocked', { digest: {
          dispatch: { outcome: 'inline_designed', reason: 'execute_yourself: Claude-tier route', degraded_fallback: fallback },
        } }),
      ],
    },
  });

  const events = readEvents(fx.bundleDir);
  assert.equal(events.filter((e) => e.type === 'dispatch_inline_designed').length, 0);
  const degraded = events.filter((e) => e.type === 'dispatch_degraded');
  assert.equal(degraded.length, 1);
  assert.deepEqual(degraded[0].degraded_fallback, fallback);
});

test('dispatch events: v1 digests (no dispatch field) and clean worker outcomes emit NO dispatch events', () => {
  const fx = makeFixture({
    tasks: [
      { id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['src/b.txt'] },
    ],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt', 'src/b.txt'], baseline: [] },
  });
  write(fx.WT, 'src/a.txt', 'A\n');
  write(fx.WT, 'src/b.txt', 'B\n');

  recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'done'), // v1: no dispatch field at all
        digest(2, 'done', { digest: { dispatch: { outcome: 'worker', reason: "routed to backend 'pi'" } } }), // clean worker
      ],
    },
  });

  const events = readEvents(fx.bundleDir);
  assert.equal(events.filter((e) => e.type === 'dispatch_degraded').length, 0);
  assert.equal(events.filter((e) => e.type === 'dispatch_inline_designed').length, 0);
  assert.equal(events.at(-1).type, 'wave_recorded', 'the transaction event still lands');
});

test('dispatch events: land in the same MAIN state commit as wave_recorded', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: {
      wave: 1,
      baseline: [],
      tasks: [
        digest(1, 'blocked', { digest: {
          dispatch: { outcome: 'error', reason: 'spawn ENOENT' },
        } }),
      ],
    },
  });

  assert.ok(res.commits.state, 'a state commit exists');
  const stateFiles = git(fx.MAIN, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);
  assert.ok(stateFiles.includes('docs/masterplan/t22/events.jsonl'), 'events.jsonl is in the state commit');
  const degraded = readEvents(fx.bundleDir).filter((e) => e.type === 'dispatch_degraded');
  assert.equal(degraded.length, 1);
});

test('watch-list breach in a SIBLING repo is reverted, not merely reported (vector-5 regression)', () => {
  // The 2026-08-04 e2e detected a child write into a watched sibling repo and then left the
  // file dirty — cleanup was manual. Step 3 only reverts what verifyScope sees, which is
  // worktree-relative; the sibling half had no reverter at all.
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });

  // A watched sibling repo carrying one committed, CLEAN file and one the wave will create.
  const sibling = path.join(fx.tmp, 'sibling');
  fs.mkdirSync(sibling, { recursive: true });
  git(sibling, 'init', '--initial-branch=main');
  git(sibling, 'config', 'user.email', 'test@test');
  git(sibling, 'config', 'user.name', 'test');
  git(sibling, 'config', 'commit.gpgsign', 'false');
  write(sibling, 'other.txt', 'committed content\n');
  git(sibling, 'add', '.');
  git(sibling, 'commit', '-q', '-m', 'seed');

  const baseline = captureWatchBaseline({
    mainRoot: fx.MAIN, bundleDir: fx.bundleDir, worktree: fx.WT, slug: 't22', scopePaths: ['src/a.txt'],
  });
  // Watch the sibling explicitly (the e2e reached it via an absolute task scope).
  baseline.snapshots[sibling] = {
    ...snapshotRepoState(sibling), prefix: null, isMain: false,
  };
  writeWatchBaseline(fx.bundleDir, 1, baseline);

  write(fx.WT, 'src/a.txt', 'A\n');                    // legitimate in-scope work
  write(sibling, 'other.txt', 'SIBLING-BREACH\n');     // tracked+clean at launch → modified
  write(sibling, 'litter.txt', 'created by a child\n'); // absent at launch → created

  const res = recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.watch.ok, false, 'the sibling breach still fails the wave loud');
  const modified = res.watch.violations.find((v) => v.rel === 'other.txt');
  assert.ok(modified, `sibling modification named; got ${JSON.stringify(res.watch.violations)}`);
  assert.match(modified.reason, /tracked file modified/, 'classified as a modification, not a creation');

  // The point of the regression: the sibling repo is CLEAN again afterwards.
  assert.equal(
    fs.readFileSync(path.join(sibling, 'other.txt'), 'utf8'), 'committed content\n',
    'the tracked sibling file is restored to its launch content',
  );
  assert.equal(
    fs.existsSync(path.join(sibling, 'litter.txt')), false,
    'the file the child created in the sibling is removed',
  );
  assert.equal(
    git(sibling, 'status', '--porcelain').trim(), '',
    'the watched sibling repo is left clean, so no hand cleanup is needed',
  );
  assert.equal(res.watch.reverted.length, 2, 'both sibling paths are reported as reverted');

  // In-scope work is untouched by the sibling revert.
  assert.equal(fs.readFileSync(path.join(fx.WT, 'src/a.txt'), 'utf8'), 'A\n');
});

test('a sibling file that was ALREADY dirty at launch is reported but never reverted (CD-2)', () => {
  // The negative control for the test above: a blanket "revert every watch violation" would
  // pass that test and destroy the user's in-progress work here.
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  const sibling = path.join(fx.tmp, 'sibling-wip');
  fs.mkdirSync(sibling, { recursive: true });
  git(sibling, 'init', '--initial-branch=main');
  git(sibling, 'config', 'user.email', 'test@test');
  git(sibling, 'config', 'user.name', 'test');
  git(sibling, 'config', 'commit.gpgsign', 'false');
  write(sibling, 'seed.txt', 'seed\n');
  git(sibling, 'add', '.');
  git(sibling, 'commit', '-q', '-m', 'seed');
  write(sibling, 'wip.txt', 'USER DRAFT\n'); // dirty BEFORE the wave — the user's work

  const baseline = captureWatchBaseline({
    mainRoot: fx.MAIN, bundleDir: fx.bundleDir, worktree: fx.WT, slug: 't22', scopePaths: ['src/a.txt'],
  });
  baseline.snapshots[sibling] = { ...snapshotRepoState(sibling), prefix: null, isMain: false };
  writeWatchBaseline(fx.bundleDir, 1, baseline);

  write(fx.WT, 'src/a.txt', 'A\n');
  write(sibling, 'wip.txt', 'CLOBBERED BY A CHILD\n');

  const res = recordWaveResult({
    statePath: fx.statePath, self: fx.self, now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.watch.ok, false, 'the breach is still surfaced');
  assert.equal(res.watch.reverted.length, 0, 'nothing was reverted');
  assert.ok(
    res.watch.unrestored.some((u) => String(u.path).includes('wip.txt')),
    `the un-restored breach is reported explicitly; got ${JSON.stringify(res.watch.unrestored)}`,
  );
  assert.equal(
    fs.readFileSync(path.join(sibling, 'wip.txt'), 'utf8'), 'CLOBBERED BY A CHILD\n',
    'the file is left exactly as found — the wave does not git-checkout over user WIP',
  );
});

// ── A8: workspace-root derivation + drift check ─────────────────────────────
// The workspace-root derivation (workspaceRootFor) must be depth-independent (git
// toplevel, not relative hops) and host-independent (no /srv/dev gate) so post-wave
// loose-file drift detection works off-fleet and for any worktree nesting.

test('A8 workspaceRootFor derives the repo-root parent, off-fleet and non-null', () => {
  const tmp = mkdtempTracked(path.join(os.tmpdir(), 'mp-wsroot-'));
  // Off-fleet (under os.tmpdir, not /srv/dev) and a plain repo at the container root.
  const wsRoot = tmp;
  const repo = path.join(wsRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--initial-branch=main');
  git(repo, 'config', 'user.email', 'test@test');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  write(repo, 'seed.txt', 'seed\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'seed');

  assert.equal(workspaceRootFor(repo), wsRoot, 'workspace root is the repo toplevel parent');
});

test('A8 workspaceRootFor is stable across a linked worktree nesting', () => {
  const tmp = mkdtempTracked(path.join(os.tmpdir(), 'mp-wsroot-wt-'));
  const wsRoot = path.join(tmp, 'ws');
  const repo = path.join(wsRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '--initial-branch=main');
  git(repo, 'config', 'user.email', 'test@test');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  write(repo, 'seed.txt', 'seed\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'seed');
  const WT = path.join(repo, '.worktrees', 'nested', 'deeper', 'slug');
  fs.mkdirSync(path.dirname(WT), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'masterplan/slug', WT);

  // Whether called from the main checkout or the deep worktree, git toplevel resolves
  // to the repo root, so the workspace root is the same container — never a mid-depth dir.
  assert.equal(workspaceRootFor(repo), wsRoot);
  assert.equal(workspaceRootFor(WT), wsRoot, 'worktree call still resolves to the same container');
});

test('A8 record-result drift check reverts a new loose workspace-root file using the shared root', () => {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
  });
  // The workspace root is the parent of MAIN (the fixture tmp dir). Baseline it with one
  // known entry, then simulate a child dropping a loose file at that root.
  const wsRoot = path.dirname(fx.MAIN);
  const baseline = [path.basename(fx.MAIN), 'known-entry'];
  write(wsRoot, 'known-entry', 'k\n');
  // Record the wave with a wsBaseline the launch capture would have written.
  write(fx.WT, 'src/a.txt', 'A\n');
  const state = readState(fx.statePath);
  state.active_run.wsBaseline = baseline;
  writeState(fx.statePath, state);

  // A child dropped a loose file at the workspace root.
  write(wsRoot, 'AUDIT-123.md', 'loose\n');

  const res = recordWaveResult({
    statePath: fx.statePath, self: fx.self, now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });

  assert.equal(res.outcome, 'recorded');
  assert.ok(Array.isArray(res.wsLoose));
  assert.ok(
    res.wsLoose.includes('AUDIT-123.md'),
    `the new loose file is reported as reverted; got ${JSON.stringify(res.wsLoose)}`,
  );
  assert.equal(
    fs.existsSync(path.join(wsRoot, 'AUDIT-123.md')), false,
    'the loose workspace-root file is removed at completion',
  );
  // Baseline entries are untouched.
  assert.equal(fs.existsSync(path.join(wsRoot, 'known-entry')), true);
});

// ---------------------------------------------------------------------------
// The mid-run goals reminder reaches the shell (wave task 5)
// ---------------------------------------------------------------------------
//
// goalsReminder is unit-tested in test/wave.test.mjs. What these prove is the half a unit
// test structurally cannot: that the reminder travels out of the REAL record transaction the
// shell reads, for both goals-document versions and for a bundle with no goals at all.

const V2_GOALS_DOC = [
  'topic: |',
  '  prove the deploy',
  '',
  '## Intent',
  'why: runs archive without proving anything shipped',
  'outcome: a run archives complete only when the thing is live',
  'anti_goals: a green suite standing in for a deployment',
  'done_means: release and a live check',
  '',
  '## G1: the deploy stage runs',
  '## G2: the live check gates the archive',
  '## G3: the operator confirms intent',
  '',
].join('\n');

const V1_GOALS_DOC = [
  'topic: ship the widget',
  '',
  '## G1: the widget compiles',
  'signal: command',
  '',
  '## G2: the widget is documented',
  'signal: docs',
  '',
].join('\n');

function recordOneCleanWave(fx) {
  write(fx.WT, 'src/a.txt', 'A\n');
  return recordWaveResult({
    statePath: fx.statePath,
    self: fx.self,
    now: 2000,
    result: { wave: 1, baseline: [], tasks: [digest(1, 'done')] },
  });
}

function goalsFixture(slug, goalsMd) {
  const fx = makeFixture({
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    activeRun: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['src/a.txt'], baseline: [] },
    slug,
  });
  if (goalsMd !== null) fs.writeFileSync(path.join(fx.bundleDir, 'goals.md'), goalsMd);
  return fx;
}

test('record-result carries the v2 Intent outcome line VERBATIM out to the shell', () => {
  const fx = goalsFixture('t-goals-v2', V2_GOALS_DOC);
  const res = recordOneCleanWave(fx);
  assert.equal(res.outcome, 'recorded');
  // Compared to the SOURCE document, so a reformatting regression anywhere along the path
  // from goals.md to the shell's output fails here.
  const sourceLine = V2_GOALS_DOC.split('\n').find((l) => l.startsWith('outcome:'));
  assert.ok(res.summary.includes(sourceLine), JSON.stringify(res.summary));
  assert.equal(res.goals_reminder.version, 2);
  // Terse: the wave line plus the reminder, never a flood.
  assert.equal(res.summary.length, 2, JSON.stringify(res.summary));
  assert.match(res.summary[0], /^wave 1: recorded tasks 1/);
});

test('record-result on a v1 bundle with no Intent block emits the wave line alone', () => {
  // The goal-list fallback is retired with the goal blocks: a pre-Intent document has no
  // intent-level bar to quote, so the reminder is empty rather than quoting its goals.
  const fx = goalsFixture('t-goals-v1', V1_GOALS_DOC);
  const res = recordOneCleanWave(fx);
  assert.equal(res.goals_reminder.version, 1);
  assert.equal(res.goals_reminder.outcome, null, 'there is no Intent block to quote');
  assert.equal(res.goals_reminder.line, null, 'no goal-list fallback');
  assert.equal(res.summary.length, 1, JSON.stringify(res.summary));
});

test('record-result on a bundle with no goals emits the wave line alone', () => {
  const fx = goalsFixture('t-goals-none', null);
  const res = recordOneCleanWave(fx);
  assert.equal(res.summary.length, 1, JSON.stringify(res.summary));
  assert.equal(res.goals_reminder.line, null);
});

test('boundRecovery.repo is path.resolve normalized so code_by_repo matches later baseline lookup', async () => {
  const slug = 'recovery-key';
  const tmp = mkdtempTracked(path.join(os.tmpdir(), 'mp-wavecommit-'));
  const MAIN = path.join(tmp, 'main');
  fs.mkdirSync(MAIN, { recursive: true });
  git(MAIN, 'init', '--initial-branch=main');
  git(MAIN, 'config', 'user.email', 'test@test');
  git(MAIN, 'config', 'user.name', 'test');
  git(MAIN, 'config', 'commit.gpgsign', 'false');
  write(MAIN, 'src/seed.txt', 'seed\n');
  git(MAIN, 'add', '.');
  git(MAIN, 'commit', '-q', '-m', 'initial');
  const BASE = git(MAIN, 'rev-parse', 'HEAD');
  write(MAIN, 'src/a.txt', 'recovered change\n');
  write(MAIN, 'src/seed.txt', 'seed updated\n');
  git(MAIN, 'add', '.');
  git(MAIN, 'commit', '-q', '-m', 'recovered wave work');
  const HEAD = git(MAIN, 'rev-parse', 'HEAD');
  const WT = path.join(MAIN, '.worktrees', slug);
  git(MAIN, 'worktree', 'add', '-q', WT, 'HEAD');
  const bundleDir = path.join(MAIN, 'docs', 'masterplan', slug);
  const statePath = path.join(bundleDir, 'state.yml');
  writeState(statePath, {
    schema_version: 8, slug, status: 'in-progress', phase: 'execute', worktree: WT,
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    active_run: { wave: 1, run_id: slug, task_id: 'wf1', epoch: 5, scope: ['src/a.txt', 'src/seed.txt'], baseline: [] },
    dispatch: { fabric: true }, review: { adversary: true }, concurrency: { owner_lock: 'off' },
  });
  write(bundleDir, 'plan.index.json', JSON.stringify({
    tasks: [{ id: 1, wave: 1, files: ['src/a.txt'], description: 'task 1', verify_commands: [] }],
  }));
  writeWaveDispatchRecord(bundleDir, 1, {
    key: `mp-wave-dispatch-v1:${slug}:1:dispatch_fabric`, run_id: slug, wave: 1, op: 'dispatch_fabric',
    contract_version: 'fabric-native-v1', status: 'pending', attempt: 2,
    wave_token: `mp-wave-${slug}-w1-a2`, handles: [], dispatched_at: 'T0',
    tasks: [{ task_id: 1, class: 'bounded-edit', handoff_key: 'k1' }],
    review_context: {
      enabled: true, base_sha: BASE,
      episodes: { 1: { subject: `${MAIN}::docs/masterplan/${slug}/wave-1/task-1` } },
      tasks: [{ task_id: 1, description: 'task 1', class: 'bounded-edit', repo: WT }],
    },
  });
  git(WT, 'checkout', '-q', '--detach', BASE);
  writeWatchBaseline(bundleDir, 1, captureWatchBaseline({
    mainRoot: MAIN, bundleDir, worktree: WT, slug, scopePaths: ['src/a.txt', 'src/seed.txt'],
  }));
  git(WT, 'checkout', '-q', '--detach', HEAD);
  const spelled = `${WT}/.`;
  assert.notEqual(spelled, path.resolve(spelled));
  const self = buildOwnerIdentity({ host: 'h1', session: 'sess-recovery', slug, now: 1000 });
  const result = { wave: 1, epoch: 5, tasks: [{ task_id: 1, digest: {
    task_id: 1, status: 'done', start_sha: 'abc123', files_changed: [], verify: [], summary: 'task 1 done', blockers: null,
  } }] };
  const selector = { repo: spelled, head: HEAD };
  const pending = await reviewNativeResult({
    statePath, result, self, providedReviews: null, policy: recoveryDispatchPolicy, now: 3000, recoverySelector: selector,
  });
  const reviewed = await reviewNativeResult({
    statePath, self, result, policy: recoveryDispatchPolicy, now: 4000, recoverySelector: selector,
    providedReviews: { 1: {
      final_verdict: 'approve', findings: [{ severity: 'major', summary: 'approve finding' }],
      blocking_findings: [], summary: 'approve summary',
      harness: { degraded: false, timed_out: false, stalled: false, deadline_exceeded: false,
        regions_unreviewed: 0, extraction_degraded: false },
      identity: pending.pending_reviews[0].identity,
    } },
  });
  const res = recordWaveResult({
    statePath, result: reviewed, self, now: 4000, worktree: WT,
    deferredEvents: reviewed.deferred_review_events, recovery: true, recoverySelector: selector,
  });
  assert.equal(res.outcome, 'recorded', JSON.stringify(res));
  assert.equal(res.commits.code_by_repo[path.resolve(WT)], HEAD);
  assert.deepEqual(Object.keys(res.commits.code_by_repo), [path.resolve(WT)]);
});
