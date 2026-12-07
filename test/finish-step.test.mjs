// test/finish-step.test.mjs — finishStep: the §2c finalization flow in code (T2.4).
// REAL git in temp repos (the wave-commit.test.mjs pattern): the module's value is the exact
// interleaving of atomic state writes with -C-qualified local git, so tests exercise genuine
// MAIN+worktree pairs. Coverage is the plan-mandated re-entry-at-every-boundary set: each op
// boundary is exercised both fresh and as a resume (a death between any two steps must land
// back on the same op, never re-run a completed transaction).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

import { finishStep } from '../lib/finish-step.mjs';
import { preflightFinishLoci, finishOtherLoci, ownsMergeInProgress } from '../lib/finish-loci.mjs';
import { liveCheckDigest } from '../lib/finish.mjs';
import { readState, writeState, buildSeedState, appendEvent } from '../lib/bundle.mjs';
import { buildOwnerIdentity } from '../lib/owner.mjs';
import { acquireOwner } from '../lib/owner-fs.mjs';
import { captureSchema, registerSchemaSnapshotModule } from '../lib/interview.mjs';
import { captureSchemaSnapshot, computeSkillIdentity } from '../lib/schema-snapshot.mjs';
import { resolveReconciliationTarget, buildReconciliationRows, recordReconciliation } from '../lib/reconcile-intent.mjs';
import { buildIntentIdentity } from '../lib/checkpoint-evidence.mjs';
import { encodeIntentBlock, INTENT_CODEC_VERSION } from '../lib/goals.mjs';

const dispatchFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/dispatch-map.json', import.meta.url), 'utf8'));

// Every fixture builds a git repo under os.tmpdir(); without this they accumulate across
// runs and fill a shared /tmp. Registered here, removed once when the file finishes.
const FIXTURE_TMPDIRS = [];
after(() => {
  for (const d of FIXTURE_TMPDIRS) fs.rmSync(d, { recursive: true, force: true });
});

function git(dir, ...args) {
  return String(execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })).trim();
}
function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
function readEvents(bundleDir) {
  try {
    return fs.readFileSync(path.join(bundleDir, 'events.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

// A MAIN repo on `main`, a linked worktree on masterplan/<slug> with one committed task file,
// a bundle whose single task is done, and the owner lock held by sess-A.
function makeFixture({ slug = 't24', state: over = {}, ownerLockOff = false, verifyCommands = null, explicitCodex = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-finishstep-'));
  FIXTURE_TMPDIRS.push(tmp);
  const MAIN = path.join(tmp, 'main');
  fs.mkdirSync(MAIN, { recursive: true });
  git(MAIN, 'init', '--initial-branch=main');
  git(MAIN, 'config', 'user.email', 'test@test');
  git(MAIN, 'config', 'user.name', 'test');
  git(MAIN, 'config', 'commit.gpgsign', 'false');
  write(MAIN, 'src/seed.txt', 'seed\n');
  write(MAIN, '.gitignore', '.worktrees/\n'); // as in the real repo: linked worktrees live under an ignored dir
  git(MAIN, 'add', '.');
  git(MAIN, 'commit', '-q', '-m', 'initial');
  const WT = path.join(MAIN, '.worktrees', slug);
  // v10 deploy stage: a repo without a done definition is gated; these v9-flow fixtures declare done: none.
  write(MAIN, '.masterplan.yaml', 'done: none\n');
  git(MAIN, 'add', '.masterplan.yaml');
  git(MAIN, 'commit', '-q', '-m', 'done: none');
  git(MAIN, 'worktree', 'add', '-q', '-b', `masterplan/${slug}`, WT);
  write(WT, 'src/a.txt', 'A\n');
  git(WT, 'add', '.');
  git(WT, 'commit', '-q', '-m', 'task 1');
  const bundleDir = path.join(MAIN, 'docs', 'masterplan', slug);
  const statePath = path.join(bundleDir, 'state.yml');
  const stateObj = {
    schema_version: 8,
    slug,
    status: 'in-progress',
    phase: 'execute',
    worktree: WT,
    pending_gate: null,
    active_run: null,
    finish_review_new: true, // fixtures represent new episodes unless explicitly legacy
    tasks: [{ id: 1, status: 'done', wave: 1, files: ['src/a.txt'] }],
    ...(ownerLockOff ? { concurrency: { owner_lock: 'off' } } : {}),
    ...over,
  };
  // Default: explicit opt-out (a bundle with NEITHER state.review nor state.codex would now be
  // defensively armed, breaking every existing test). Tests that want to exercise the legacy/defensive
  // path pass explicitCodex: false to omit both blocks entirely.
  if (explicitCodex && stateObj.review === undefined && stateObj.codex === undefined) {
    stateObj.review = { adversary: false };
  }
  writeState(statePath, stateObj);
  if (verifyCommands) {
    fs.writeFileSync(path.join(bundleDir, 'plan.index.json'),
      JSON.stringify({ tasks: [{ id: 1, verify_commands: verifyCommands }] }));
  }
  let self = null;
  if (!ownerLockOff) {
    self = buildOwnerIdentity({ host: 'h1', session: 'sess-A', slug, now: 1000 });
    assert.equal(acquireOwner(bundleDir, self, { now: 1000 }).outcome, 'acquire');
  }
  // finish-bindings-2: every pass answer carries its evidence file — the default stands in
  // for the verification output the real sequencer writes before re-invoking.
  const verifyOut = path.join(tmp, 'verify-output.txt');
  fs.writeFileSync(verifyOut, 'suite green\n');
  const step = (extra = {}) => finishStep({
    statePath, self, now: 2000,
    ...(extra.verify === 'pass' && extra.verifyOutputFile === undefined ? { verifyOutputFile: verifyOut } : {}),
    ...extra,
  });
  return { tmp, MAIN, WT, bundleDir, statePath, self, step };
}

// Walk a fixture to the open branch_finish gate: verify pass → retro written → gate.
function walkToGate(fx) {
  let op = fx.step();
  assert.equal(op.op, 'run_verify');
  op = fx.step({ verify: 'pass' });
  assert.equal(op.op, 'write_retro');
  fs.writeFileSync(op.path, '# retro\n');
  op = fx.step();
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'branch_finish');
  return op;
}

test('happy path: run_verify → write_retro → branch_finish gate → merge → archived', () => {
  const fx = makeFixture({ verifyCommands: ['node --test x'] });

  let op = fx.step();
  assert.equal(op.op, 'run_verify');
  assert.deepEqual(op.commands, ['node --test x']);
  assert.equal(op.head, git(fx.WT, 'rev-parse', 'HEAD'));

  op = fx.step({ verify: 'pass' });
  assert.equal(op.op, 'write_retro');
  assert.equal(readState(fx.statePath).verified_sha, git(fx.WT, 'rev-parse', 'HEAD'));
  fs.writeFileSync(op.path, '# retro\n');

  op = fx.step();
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'branch_finish');
  assert.equal(op.base, 'main');
  assert.equal(readState(fx.statePath).pending_gate?.id, 'branch_finish');
  assert.equal(op.dispositions.merge, 'removed_after_merge');

  op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'stop');
  assert.equal(op.reason, 'archived');
  const st = readState(fx.statePath);
  assert.equal(st.status, 'archived');
  assert.equal(st.worktree_disposition, 'removed_after_merge');
  assert.equal(st.pending_gate, null);
  // the merge really landed in MAIN, the worktree is gone, the branch retired
  assert.equal(fs.readFileSync(path.join(fx.MAIN, 'src/a.txt'), 'utf8'), 'A\n');
  assert.equal(fs.existsSync(fx.WT), false);
  assert.ok(!git(fx.MAIN, 'branch', '--format=%(refname:short)').includes('masterplan/'));
  // archive committed the bundle; owner lock released
  assert.match(git(fx.MAIN, 'log', '-1', '--format=%s'), /archive run/);
  assert.equal(fs.existsSync(path.join(fx.bundleDir, '.owner.lock')), false);
  // events: branch_finish recorded with the choice
  assert.ok(readEvents(fx.bundleDir).some((e) => e.type === 'branch_finish' && e.note === 'merge'));
});

test('re-entry at every boundary: each op is stable until its answer arrives', () => {
  const fx = makeFixture();
  // boundary 1: verification pending — repeat call returns the same op (no state change)
  assert.equal(fx.step().op, 'run_verify');
  assert.equal(fx.step().op, 'run_verify');
  // boundary 2: verified, retro pending — repeated write_retro until the file exists
  let op = fx.step({ verify: 'pass' });
  assert.equal(op.op, 'write_retro');
  assert.equal(fx.step().op, 'write_retro', 'retro absence re-checked from fs, no flag needed');
  fs.writeFileSync(op.path, '# retro\n');
  // boundary 3: gate open — re-entry re-renders the SAME gate (idempotent open)
  assert.equal(fx.step().gate, 'branch_finish');
  assert.equal(fx.step().gate, 'branch_finish');
  // boundary 4: verified-at-SHA survives — clearing the gate and re-walking skips verify+retro
  const cleared = { ...readState(fx.statePath), pending_gate: null };
  writeState(fx.statePath, cleared);
  op = fx.step();
  assert.equal(op.gate, 'branch_finish', 'verify and retro both skipped on re-walk');
});

test('verify fail opens the durable verification_failed gate; pass override resolves it', () => {
  const fx = makeFixture();
  assert.equal(fx.step().op, 'run_verify');
  let op = fx.step({ verify: 'fail' });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'verification_failed');
  assert.equal(readState(fx.statePath).pending_gate?.id, 'verification_failed');
  // re-entry with no answer re-renders the gate, not run_verify (the durable marker outranks)
  op = fx.step();
  assert.equal(op.gate, 'verification_failed');
  // "Proceed anyway (reviewed)" = --verify-passed: records the SHA AND clears the gate
  op = fx.step({ verify: 'pass' });
  assert.equal(op.op, 'write_retro');
  assert.equal(readState(fx.statePath).pending_gate, null);
  assert.equal(readState(fx.statePath).verified_sha, git(fx.WT, 'rev-parse', 'HEAD'));
});

test('dirty task-scope paths commit in WT before verification; unrelated dirt untouched', () => {
  const fx = makeFixture();
  write(fx.WT, 'src/a.txt', 'A2\n'); // task scope
  write(fx.WT, 'notes.txt', 'user-owned\n'); // unrelated
  const before = git(fx.WT, 'rev-parse', 'HEAD');
  const op = fx.step();
  assert.equal(op.op, 'run_verify');
  assert.notEqual(op.head, before, 'dirty-commit moved HEAD; run_verify sees the new commit');
  const porcelain = git(fx.WT, 'status', '--porcelain');
  assert.ok(!porcelain.includes('src/a.txt'), 'task scope committed');
  assert.ok(porcelain.includes('notes.txt'), 'unrelated dirt left alone (protect-user-work)');
  // verified_sha from BEFORE the dirty-commit must not skip verification of the new commit
  writeState(fx.statePath, { ...readState(fx.statePath), verified_sha: before });
  assert.equal(fx.step().op, 'run_verify', 'stale verified SHA does not skip the fresh commit');
});

test('adversary review: armed (new key) → run_adversary_review once; done-event is the durable re-entry guard', () => {
  const fx = makeFixture({ state: { review: { adversary: 'on' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  let op = fx.step();
  assert.equal(op.op, 'run_adversary_review');
  assert.equal(op.base, 'main');
  assert.equal(op.host, 'pi');
  assert.equal(fx.step({ host: 'codex' }).host, 'codex', 'finish handoff carries the actual host');
  // resume before the answer lands → the SAME op (no event yet at this HEAD)
  assert.equal(fx.step().op, 'run_adversary_review');
  // the answer: event written by finish-step (digest via file — shell-safe transport)
  const digestFile = path.join(fx.bundleDir, 'adversary-review-digest.txt');
  fs.writeFileSync(digestFile, 'P2: tighten the thing\n');
  op = fx.step({ review: 'done', reviewCount: 1, reviewBase: 'main', reviewDigestFile: digestFile });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'branch_finish');
  assert.equal(op.review.count, 1, 'gate AUQ carries the rehydrated digest');
  assert.equal(op.review.digest, 'P2: tighten the thing\n');
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'adversary_review');
  assert.match(ev.summary, /adversary review complete/);
  assert.equal(ev.data.sha, git(fx.WT, 'rev-parse', 'HEAD'));
  // re-entry after gate cleared: durable event at unchanged HEAD → review NOT re-run
  writeState(fx.statePath, { ...readState(fx.statePath), pending_gate: null });
  op = fx.step();
  assert.equal(op.gate, 'branch_finish');
  assert.equal(op.review.present, true);
});

function emptyReviewHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-finish-review-home-'));
  FIXTURE_TMPDIRS.push(home);
  return home;
}

test('finish review: risk-sized not-needed clears the gate only on a configured host, at that HEAD', () => {
  const fx = makeFixture({ state: { review: { adversary: 'on' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const unconfigured = () => fx.step({
    review: 'not-needed',
    reviewReason: 'comment-only diff; git revert restores it',
    host: 'claude-code',
    discoveryOptions: { homeDir: emptyReviewHome(), env: {} },
  });
  assert.throws(unconfigured, /configured host dispatch map/);
  assert.equal(readEvents(fx.bundleDir).some((e) => e.type === 'adversary_review_not_needed'), false);
  assert.equal(fx.step({ policy: dispatchFixture, host: 'claude-code' }).op, 'run_adversary_review');

  assert.throws(() => fx.step({
    review: 'not-needed', reviewReason: '   ', policy: dispatchFixture, host: 'claude-code',
  }), /non-empty --review-reason/);
  assert.throws(() => fx.step({
    review: 'not-needed', reviewReason: 'low risk', stakes: 'critical', policy: dispatchFixture, host: 'claude-code',
  }), /critical stakes/);

  const head = git(fx.WT, 'rev-parse', 'HEAD');
  appendEvent(fx.statePath, {
    type: 'adversary_review', ts: '2026-01-01T00:00:00Z',
    summary: 'adversary review complete — revise',
    data: { sha: head, verdict: 'revise', count: 1 },
  });
  assert.throws(() => fx.step({
    review: 'not-needed', reviewReason: 'low risk', policy: dispatchFixture, host: 'claude-code',
  }), /non-approving review already exists/);
  const eventsPath = path.join(fx.bundleDir, 'events.jsonl');
  const kept = fs.readFileSync(eventsPath, 'utf8').split('\n').filter((line) => !line.includes('"verdict":"revise"'));
  fs.writeFileSync(eventsPath, kept.filter(Boolean).join('\n') + (kept.filter(Boolean).length ? '\n' : ''));

  const op = fx.step({
    review: 'not-needed',
    reviewReason: 'comment-only diff; git revert restores it',
    reviewBase: 'main',
    policy: dispatchFixture,
    host: 'claude-code',
  });
  assert.equal(op.gate, 'branch_finish');
  assert.equal(op.review.present, true);
  assert.equal(op.review.not_needed, true);
  assert.equal(op.review.digest, null);
  assert.equal(op.review.count, null);
  assert.equal(op.review.base, 'main');
  assert.match(op.review.reason, /comment-only diff/);
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'adversary_review_not_needed');
  assert.equal(ev.summary, 'adversary-review not needed (risk-sized) — comment-only diff; git revert restores it');
  assert.equal(/\b(codex|adversary)\s+review\b/.test(ev.summary), false);
  assert.equal(ev.data.policy_source, 'configured');
  assert.equal(ev.data.sha, head);
  assert.equal(ev.data.subject, readState(fx.statePath).finish_review_subject);

  write(fx.WT, 'src/a.txt', 'moved\n');
  git(fx.WT, 'add', 'src/a.txt');
  git(fx.WT, 'commit', '-q', '-m', 'move head');
  assert.throws(() => fx.step(), /governed review required/);
});

test('spec gate re-arm accepts a risk-sized not-needed record at the current hash and re-arms on edit', () => {
  const fx = makeFixture({ state: { goals_enabled: true, review: { adversary: false } } });
  fs.writeFileSync(path.join(fx.bundleDir, 'spec.md'), '# spec\n');
  fs.writeFileSync(path.join(fx.bundleDir, 'goals.md'), 'topic: |\n  original\n\n## Intent\nwhy: test\n');
  const hashOf = () => {
    const h = createHash('sha256');
    for (const rel of ['spec.md', 'goals.md']) {
      h.update(rel); h.update('\0'); h.update(fs.readFileSync(path.join(fx.bundleDir, rel))); h.update('\0');
    }
    return `sha256:${h.digest('hex')}`;
  };
  appendEvent(fx.statePath, {
    type: 'spec_adversary_review_not_needed',
    ts: '2026-01-01T00:00:00Z',
    summary: 'spec adversary-review not needed (risk-sized) — wording only',
    data: { gate: 'spec', hash: hashOf(), reason: 'wording only', policy_source: 'configured' },
  });
  let op = fx.step();
  assert.equal(op.op, 'run_verify');
  op = fx.step({ verify: 'pass' });
  assert.equal(op.op, 'write_retro', JSON.stringify(op));
  fs.writeFileSync(path.join(fx.bundleDir, 'goals.md'), 'topic: |\n  edited\n\n## Intent\nwhy: test\n');
  op = fx.step();
  assert.equal(op.ask, 'spec_gate_rearmed');
  assert.equal(op.hash, hashOf());
});

function schemaBackedGoals() {
  const authoritative = {
    version: INTENT_CODEC_VERSION,
    schema: { identity: 'design-intent@fixture', format_version: 1 },
    sections: {
      purpose: { body: 'The finish spec gate rechecks identity.\n' },
      non_goals: { items: ['no silent pass'] },
      top_invariant: { body: 'A drifted reconciliation re-arms the spec gate.' },
      direction: { body: 'Bytes of spec.md and goals.md can stay put.' },
      posture: { body: 'Fail closed.' },
    },
    context: { outcome: { body: 'identity matches or the gate rearms' }, done_means: { body: 'release' } },
    evidence: [{ section: 'purpose', source: 'operator interview 2026-09-06' }],
    reconciliation: [{ target: 'repository INTENT.md §1', status: 'verified' }],
  };
  const enc = encodeIntentBlock(authoritative);
  assert.ok(enc.ok, JSON.stringify(enc));
  return `topic: |\n  Schema-backed finish fixture.\n${enc.block}\n## G1: Works\n## G2: Fast\n## G3: Documented\n`;
}

function recordFinishReconciliation(statePath) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-finish-recon-'));
  FIXTURE_TMPDIRS.push(tmp);
  const target = path.join(tmp, 'target');
  fs.mkdirSync(target);
  git(target, 'init', '-q', '--initial-branch=main');
  git(target, 'config', 'user.email', 'test@test');
  git(target, 'config', 'user.name', 'test');
  git(target, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(target, 'INTENT.md'), '# INTENT\n\n## Purpose\nKeep work resumable.\n\n## Top invariant\nNothing is silently lost.\n\n## Non-goals\nNo general framework.\n');
  fs.writeFileSync(path.join(target, 'README.md'), 'fixture\n');
  git(target, 'add', '-A');
  git(target, 'commit', '-q', '-m', 'init');
  const consumer = path.join(tmp, 'consumer');
  execFileSync('git', ['clone', '-q', target, consumer], { encoding: 'utf8' });
  const resolved = resolveReconciliationTarget({ repository: consumer, remote: 'origin', ref: 'main', now: 1757112000000 });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  const rows = buildReconciliationRows({
    identity: resolved.identity,
    statePath,
    verdictBySection: { Purpose: 'serves', 'Top invariant': 'serves', 'Non-goals': 'serves' },
  });
  assert.equal(rows.ok, true, JSON.stringify(rows));
  return recordReconciliation({ statePath, record: rows.record, at: 1757112000001 });
}

test('spec gate re-arm rechecks schema-backed risk-sizing identity without requiring spec or goals bytes to change', () => {
  const fx = makeFixture({ slug: 'schema-rearm', state: { goals_enabled: true, review: { adversary: false } } });
  const skillRoot = path.join(fx.bundleDir, 'skill');
  const schema = {
    version: 1,
    core: ['Purpose'],
    standard_extensions: ['Audience', 'Core bet', 'Direction', 'Posture'],
    checked_sections: ['Purpose', 'Top invariant', 'Non-goals', 'Direction', 'Posture'],
    check_verdicts: ['serves', 'neutral', 'fights', 'unavailable'],
    plan_level: {
      anchor_key: 'topic',
      reconciliation: 'Reconciliation',
      reconciliation_unit: 'section',
      reconciliation_verdicts: ['serves', 'neutral', 'conflicts'],
      goal_heading_pattern: '^## G\\d+:',
    },
  };
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '# fixture design-intent\n');
  fs.writeFileSync(path.join(skillRoot, 'schema.json'), `${JSON.stringify(schema, null, 2)}\n`);
  fs.writeFileSync(path.join(skillRoot, 'manifest.json'), `${JSON.stringify({
    manifest_version: 1, skill: 'fixture-intent', host_contract_version: 1, schema_format_version: 1,
    identity: { algorithm: 'sha256', closed_file_set: ['SKILL.md', 'manifest.json', 'schema.json'] },
  }, null, 2)}\n`);
  registerSchemaSnapshotModule({ captureSchemaSnapshot, computeSkillIdentity });
  captureSchema({ statePath: fx.statePath, skillRoot });
  const goals = schemaBackedGoals();
  const spec = '# spec\nunchanged\n';
  fs.writeFileSync(path.join(fx.bundleDir, 'goals.md'), goals);
  fs.writeFileSync(path.join(fx.bundleDir, 'spec.md'), spec);
  recordFinishReconciliation(fx.statePath);
  const identity = buildIntentIdentity({ statePath: fx.statePath, skillRoot });
  assert.equal(identity.ok, true, identity.reason);
  assert.equal(identity.family, 'schema_backed');
  const hashOf = () => {
    const h = createHash('sha256');
    for (const rel of ['spec.md', 'goals.md']) {
      h.update(rel); h.update('\0'); h.update(fs.readFileSync(path.join(fx.bundleDir, rel))); h.update('\0');
    }
    return `sha256:${h.digest('hex')}`;
  };
  const specHash = hashOf();
  appendEvent(fx.statePath, {
    type: 'spec_adversary_review_not_needed',
    ts: '2026-01-01T00:00:00Z',
    summary: 'spec adversary-review not needed (risk-sized) — wording only',
    data: { gate: 'spec', hash: specHash, reason: 'wording only', policy_source: 'configured', identity: identity.identity },
  });
  const step = (extra = {}) => fx.step({ skillRoot, ...extra });
  let op = step();
  assert.equal(op.op, 'run_verify', JSON.stringify(op));
  op = step({ verify: 'pass' });
  assert.equal(op.op, 'write_retro', JSON.stringify(op));

  const eventsPath = path.join(fx.bundleDir, 'events.jsonl');
  const rewrite = (mutate) => {
    const lines = fs.readFileSync(eventsPath, 'utf8').split('\n').filter(Boolean).map((line) => {
      const rec = JSON.parse(line);
      if (rec.type === 'spec_adversary_review_not_needed') mutate(rec);
      return JSON.stringify(rec);
    });
    fs.writeFileSync(eventsPath, `${lines.join('\n')}\n`);
  };
  rewrite((rec) => { rec.data.identity = { ...rec.data.identity, reconciliation_digest: 'sha256:' + 'ab'.repeat(32) }; });
  op = step();
  assert.equal(op.ask, 'spec_gate_rearmed', JSON.stringify(op));
  assert.equal(op.hash, specHash);
  assert.match(op.reason, /no longer verifies against the current intent identity/);
  assert.match(op.reason, /reconciliation_digest/);
  assert.equal(fs.readFileSync(path.join(fx.bundleDir, 'spec.md'), 'utf8'), spec);
  assert.equal(fs.readFileSync(path.join(fx.bundleDir, 'goals.md'), 'utf8'), goals);

  rewrite((rec) => {
    rec.data.intent_identity = identity.identity;
    delete rec.data.identity;
  });
  op = step();
  assert.equal(op.op, 'write_retro', JSON.stringify(op));
});

test('finish review: a risk-sized reason that names an adversary or codex review stays verbatim and is hyphenated only in the summary', () => {
  const fx = makeFixture({ state: { review: { adversary: 'on' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const reason = 'whole-branch adversary review unnecessary';
  const op = fx.step({
    review: 'not-needed',
    reviewReason: reason,
    policy: dispatchFixture,
    host: 'claude-code',
  });
  assert.equal(op.gate, 'branch_finish', JSON.stringify(op));
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'adversary_review_not_needed');
  assert.equal(ev.data.reason, reason);
  assert.equal(/\b(codex|adversary)\s+review\b/i.test(ev.summary), false);
  assert.match(ev.summary, /adversary-review/);
});

test('CLI forwards Codex host into the finish review handoff', () => {
  const fx = makeFixture({ state: { review: { adversary: 'on' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const binary = path.resolve('bin/masterplan.mjs');
  const op = JSON.parse(execFileSync(process.execPath, [binary, 'finish-step', `--state=${fx.statePath}`,
    '--agent-is-codex', '--session=sess-A', '--host=h1', '--now=2000'],
  { encoding: 'utf8', env: { ...process.env, PI_CODING_AGENT: '' } }));
  assert.equal(op.op, 'run_adversary_review');
  assert.equal(op.host, 'codex');
});

test('adversary review: a LEGACY state.codex.review still arms the gate (in-flight bundle fallback)', () => {
  // A bundle seeded before the codex→adversary rename has state.codex.review but no state.review.
  // The finish-step gate reads state.review?.adversary ?? state.codex?.review, so it still arms.
  const fx = makeFixture({ explicitCodex: false, state: { codex: { review: 'on' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  assert.equal(fx.step().op, 'run_adversary_review', 'legacy state.codex.review arms the gate');
});

test('adversary review verdict: --review-verdict lands on the event data; absent flag = no verdict field; a bad enum refuses', () => {
  const fx = makeFixture({ state: { review: { adversary: 'on' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  assert.equal(fx.step().op, 'run_adversary_review');
  // the answer WITHOUT a verdict: the event carries no verdict field (back-compat)
  write(fx.bundleDir, 'adversary-review-digest.txt', 'Observed complete primary review\n');
  fx.step({ review: 'done', reviewCount: 2, reviewBase: 'main', reviewDigestFile: path.join(fx.bundleDir, 'adversary-review-digest.txt') });
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'adversary_review');
  assert.equal(ev.data.sha, git(fx.WT, 'rev-parse', 'HEAD'));
  assert.equal(ev.data.verdict, undefined, 'an absent --review-verdict writes no verdict field');
  assert.equal('verdict' in ev.data, false);

  // a fresh fixture: the verdict lands on the event's data, machine-readable
  const fx2 = makeFixture({ state: { review: { adversary: 'on' } } });
  fx2.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx2.bundleDir, 'retro.md'), '# retro\n');
  assert.equal(fx2.step().op, 'run_adversary_review');
  write(fx2.bundleDir, 'adversary-review-digest.txt', 'Observed complete primary review\n');
  fx2.step({ review: 'done', reviewCount: 1, reviewBase: 'main', reviewVerdict: 'revise', reviewDigestFile: path.join(fx2.bundleDir, 'adversary-review-digest.txt') });
  const ev2 = readEvents(fx2.bundleDir).find((e) => e.type === 'adversary_review');
  assert.equal(ev2.data.verdict, 'revise', 'the verdict is machine-readable on the event');
  assert.equal(ev2.data.count, 1);

  // the enum is validated: an arbitrary string never lands on the durable record
  const fx3 = makeFixture({ state: { review: { adversary: 'on' } } });
  fx3.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx3.bundleDir, 'retro.md'), '# retro\n');
  assert.equal(fx3.step().op, 'run_adversary_review');
  assert.throws(() => fx3.step({ review: 'done', reviewVerdict: 'ship-it' }), /--review-verdict must be one of approve\|revise\|rework\|reject/);
  assert.equal(readEvents(fx3.bundleDir).filter((e) => e.type === 'adversary_review').length, 0, 'nothing written for a bad verdict');
});

test('adversary review verdict: --review-verdict=accept records approve and satisfies the finish gate', () => {
  const fx = armedFixture();
  const op = walkToReview(fx, { policy: fixture });
  assert.equal(op.reviewReason, undefined, 'the first finish review has no prior verdict');
  fs.writeFileSync(op.digest_path, 'Complete review: accepted.\n');
  const gate = fx.step({ review: 'done', reviewVerdict: 'accept', reviewCount: 0,
    reviewBase: op.base, reviewDigestFile: op.digest_path });
  assert.equal(gate.gate, 'branch_finish');
  const receipt = readEvents(fx.bundleDir).find((e) => e.type === 'adversary_review');
  assert.equal(receipt.data.verdict, 'approve');
});

test('finish re-review names a non-approving prior and stays silent after a settled approve', () => {
  const reopen = (fx) => {
    writeState(fx.statePath, { ...readState(fx.statePath), pending_gate: null });
    write(fx.WT, 'src/a.txt', `edit ${Date.now()}\n`);
    git(fx.WT, 'add', '.');
    git(fx.WT, 'commit', '-qm', 'edit after review');
    const op = fx.step({ verify: 'pass', policy: fixture });
    return op.op === 'run_adversary_review' ? op : fx.step({ policy: fixture });
  };
  const fx = armedFixture();
  const first = walkToReview(fx, { policy: fixture });
  fs.writeFileSync(first.digest_path, 'Revise the branch.\n');
  fx.step({ review: 'done', reviewVerdict: 'revise', reviewCount: 1, reviewBase: first.base, reviewDigestFile: first.digest_path });
  const prior = git(fx.WT, 'rev-parse', 'HEAD');
  const again = reopen(fx);
  assert.equal(again.op, 'run_adversary_review');
  const head = git(fx.WT, 'rev-parse', 'HEAD');
  assert.equal(again.reviewReason,
    `Verify fixes for prior finish review (revise) at ${prior.slice(0, 12)} against current HEAD ${head.slice(0, 12)}`);

  const approved = armedFixture();
  const opened = walkToReview(approved, { policy: fixture });
  fs.writeFileSync(opened.digest_path, 'Approved.\n');
  approved.step({ review: 'done', reviewVerdict: 'approve', reviewCount: 0, reviewBase: opened.base, reviewDigestFile: opened.digest_path });
  const next = reopen(approved);
  assert.equal(next.op, 'run_adversary_review');
  assert.equal(next.reviewReason, undefined, 'an earlier approve is a settled claim');
});

test('adversary review skip: outage is not an owner opt-out', () => {
  const fx = makeFixture({ state: { review: { adversary: true } } });
  fx.step({ verify: 'pass' }); fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  assert.equal(fx.step().op, 'run_adversary_review');
  assert.throws(() => fx.step({ review: 'skipped', reviewReason: 'review runner unavailable' }), /inconclusive/);
  assert.equal(fx.step().op, 'run_adversary_review');
});

// ---- defensive arming (spec §4.2-C) -------------------------------------------

test('defensive arm: state.review AND state.codex missing entirely → armed once + skip event never emitted', () => {
  // Truly-legacy bundle: no state.review and no state.codex block at all. Defensive arm fires
  // (one-time per bundle, presence-scoped) and the gate proceeds to run review because base exists.
  const fx = makeFixture({ explicitCodex: false });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const op = fx.step();
  assert.equal(op.op, 'run_adversary_review', 'defensive arm makes the gate fire review');
  const events = readEvents(fx.bundleDir);
  const armEvent = events.find((e) => e.type === 'adversary_review_defensively_armed');
  assert.ok(armEvent, 'adversary_review_defensively_armed event emitted');
  assert.match(armEvent.data.sha, /^[0-9a-f]{40}$/, 'data.sha is a real SHA');
  // re-entry: defensive-arm event presence prevents re-emission, but the gate doesn't loop on this alone
  assert.ok(events.filter((e) => e.type === 'adversary_review_defensively_armed').length === 1, 'emitted exactly once');
});

test('defensive arm: state.review present but adversary=undefined → NOT defensively armed', () => {
  // Explicit review block without adversary is NOT a legacy bundle — user is presumed to know.
  // codexArmed(undefined) is false; the gate falls through with a typed skip event.
  const fx = makeFixture({ explicitCodex: false, state: { review: { other: 'x' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const op = fx.step();
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'branch_finish');
  const events = readEvents(fx.bundleDir);
  assert.ok(!events.some((e) => e.type === 'adversary_review_defensively_armed'), 'no defensive-arm event for explicit review block');
  const skip = events.find((e) => e.type === 'adversary_review_skipped');
  assert.match(skip.summary, /state.review.adversary not armed/);
});

test('skip events: typed reasons land in events.jsonl with sha + reason fields', () => {
  const fx = makeFixture({ state: { review: { adversary: false } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  fx.step(); // gate
  const skip = readEvents(fx.bundleDir).find((e) => e.type === 'adversary_review_skipped');
  assert.ok(skip, 'adversary_review_skipped emitted');
  assert.equal(skip.data.reason, 'state.review.adversary not armed');
  assert.ok(skip.data.sha, 'sha recorded for the re-entry guard');
});

test('skip events: re-entry at same SHA does NOT re-emit the skip', () => {
  // Open a gate, force a skip event, re-enter: the sha-keyed guard (hasCodexSkipAtSha) prevents
  // a second skip event at the same head — durable event is one-per-SHA.
  const fx = makeFixture({ state: { review: { adversary: false } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  fx.step(); // gate + skip event emitted
  // open the gate for re-entry
  writeState(fx.statePath, { ...readState(fx.statePath), pending_gate: null });
  fx.step(); // re-render: skip event NOT re-emitted
  const skips = readEvents(fx.bundleDir).filter((e) => e.type === 'adversary_review_skipped');
  assert.equal(skips.length, 1, 'one skip event per HEAD');
});

test('branch_finish AUQ: notice field surfaces the skip reason (spec §4.2-D)', () => {
  const fx = makeFixture({ state: { review: { adversary: false } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const op = fx.step();
  assert.equal(op.gate, 'branch_finish');
  assert.match(op.notice, /adversary review skipped — state.review.adversary not armed/);
});

test('Codex host no longer suppresses adversary review (cross-vendor lane, no recursion)', () => {
  // The legacy --codex-suppressed flag is inert at finish-step: whole-branch review now
  // runs harness-native on the cross-vendor adversary class/panel, not Codex, so there is
  // no Codex-calling-Codex recursion to avoid — review runs regardless of host.
  const fx = makeFixture({ state: { review: { adversary: 'on' } } });
  fx.step({ verify: 'pass' });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const op = fx.step({ codexSuppressed: true });
  assert.equal(op.op, 'run_adversary_review');
});

test('defensive arm remains blocked on a routing outage, never an authorized skip', () => {
  const fx = makeFixture({ explicitCodex: false });
  fx.step({ verify: 'pass' }); fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  assert.throws(() => fx.step({ review: 'skipped', reviewReason: 'review runner unavailable' }), /inconclusive/);
  assert.equal(fx.step().op, 'run_adversary_review');
});

test('discard: forced teardown, branch -D, kept dirt discarded, archived', () => {
  const fx = makeFixture();
  write(fx.WT, 'notes.txt', 'unsaved\n'); // dirty WT — discard must still remove (--force)
  walkToGate(fx);
  const op = fx.step({ choice: 'discard' });
  assert.equal(op.op, 'stop');
  assert.equal(op.reason, 'archived');
  assert.equal(fs.existsSync(fx.WT), false);
  assert.equal(fs.existsSync(path.join(fx.MAIN, 'src/a.txt')), false, 'nothing merged');
  assert.equal(readState(fx.statePath).worktree_disposition, 'removed_after_merge');
});

test('pr: two-phase handshake — push_pr leaves the gate open; --pushed retires and archives', () => {
  const fx = makeFixture();
  walkToGate(fx);
  // Phase 1: the shell op, with NOTHING durable changed — a death before the push must
  // re-render the gate, never silently archive with no PR (Codex r5 P1).
  let op = fx.step({ choice: 'pr' });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'publication');
  assert.equal(readState(fx.statePath).pending_gate?.id, 'publication');
  op = fx.step();
  assert.equal(op.gate, 'publication', 'publication approval survives re-entry');
  op = fx.step({ choice: 'pr', publicationApproved: true, publicationHead: op.head });
  assert.equal(op.op, 'shell');
  assert.equal(op.kind, 'push_pr');
  assert.equal(op.branch, 'masterplan/t24');
  assert.equal(op.base, 'main');
  let st = readState(fx.statePath);
  assert.notEqual(st.worktree_disposition, 'kept_by_user', 'not retired before the push is confirmed');
  assert.equal(st.pending_gate?.id, 'branch_finish', 'retirement gate stays open across the network half');
  assert.ok(fs.existsSync(fx.WT), 'pr keeps the worktree');

  // Crash before the push: a bare re-call re-renders the gate — nothing archived.
  op = fx.step();
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'branch_finish');
  assert.notEqual(readState(fx.statePath).status, 'archived');

  // Re-issuing the choice re-emits the shell op without re-asking publication (approval is durable).
  op = fx.step({ choice: 'pr' });
  assert.equal(op.kind, 'push_pr');

  // Phase 2: the shell confirms the push → retire, clear the gate; the run waits for the merge
  // (the deploy base is the landing, §7.1 — done: none records deploy_base there and runs no group).
  op = fx.step({ choice: 'pr', pushed: true });
  assert.equal(op.reason, 'await_merge');
  st = readState(fx.statePath);
  assert.equal(st.worktree_disposition, 'kept_by_user');
  assert.notEqual(st.status, 'archived');
  const tipRetired = readEvents(fx.bundleDir).find((e) => e.type === 'branch_finish').branch_tip;
  git(fx.MAIN, 'merge', '-q', '--no-ff', '--no-edit', tipRetired);
  op = fx.step({ merged: true, mergeSha: git(fx.MAIN, 'rev-parse', 'HEAD') });
  assert.equal(op.reason, 'archived');
  st = readState(fx.statePath);
  assert.equal(st.pending_gate, null);
  assert.equal(st.status, 'archived');
});

test('pr: tip moved after publication gate opened — approval re-opens at new tip without push', () => {
  const fx = makeFixture();
  walkToGate(fx);
  const opened = fx.step({ choice: 'pr' });
  assert.equal(opened.gate, 'publication');
  assert.equal(readState(fx.statePath).pending_gate?.head, opened.head);
  write(fx.WT, 'src/a.txt', 'changed tip\n');
  git(fx.WT, 'add', 'src/a.txt');
  git(fx.WT, 'commit', '-q', '-m', 'changed tip');
  const op = fx.step({ choice: 'pr', publicationApproved: true, publicationHead: opened.head });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'publication');
  assert.equal(op.head, git(fx.WT, 'rev-parse', 'HEAD'));
  assert.notEqual(op.head, opened.head);
  assert.equal(readState(fx.statePath).pending_gate?.head, op.head);
  assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'publication_approved').length, 0);
});

test('pr: bare approval flag without open publication gate cannot authorize push', () => {
  const fx = makeFixture();
  walkToGate(fx);
  const op = fx.step({ choice: 'pr', publicationApproved: true, publicationHead: git(fx.WT, 'rev-parse', 'HEAD') });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'publication');
  assert.equal(op.head, readState(fx.statePath).pending_gate?.head);
  assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'publication_approved').length, 0);
  // A boolean by itself still cannot satisfy an existing gate without its displayed head.
  const unbound = fx.step({ choice: 'pr', publicationApproved: true });
  assert.equal(unbound.gate, 'publication');
  assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'publication_approved').length, 0);
});

test('pr: pending publication gate whose tip moved re-opens even without answer flags', () => {
  const fx = makeFixture();
  walkToGate(fx);
  const opened = fx.step({ choice: 'pr' });
  write(fx.WT, 'src/a.txt', 'advanced\n');
  git(fx.WT, 'add', 'src/a.txt');
  git(fx.WT, 'commit', '-q', '-m', 'advanced');
  const op = fx.step();
  assert.equal(op.gate, 'publication');
  assert.notEqual(op.head, opened.head);
  assert.equal(readState(fx.statePath).pending_gate?.head, op.head);
});

test('pr: missing worktree refuses publication rather than treating missing tip as approved', () => {
  const fx = makeFixture();
  walkToGate(fx);
  const gate = fx.step({ choice: 'pr' });
  git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT);
  assert.throws(() => fx.step({ choice: 'pr', publicationApproved: true, publicationHead: gate.head }), /git -C .* failed/);
  assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'publication_approved').length, 0);
});

test('pr: tip-bound publication approval is recorded once, and a later tip needs fresh approval', () => {
  const fx = makeFixture();
  walkToGate(fx);
  assert.throws(() => fx.step({ choice: 'pr', pushed: true }), /requires publication approval/);
  const gate = fx.step({ choice: 'pr' });
  let op = fx.step({ choice: 'pr', publicationApproved: true, publicationHead: gate.head });
  assert.equal(op.kind, 'push_pr');
  assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'publication_approved').length, 1);
  op = fx.step({ choice: 'pr' });
  assert.equal(op.kind, 'push_pr', 'recorded approval avoids a ceremonial re-ask');
  write(fx.WT, 'src/a.txt', 'changed tip\n');
  git(fx.WT, 'add', 'src/a.txt');
  git(fx.WT, 'commit', '-q', '-m', 'changed tip');
  op = fx.step({ choice: 'pr' });
  assert.equal(op.gate, 'publication', 'old tip approval must not authorize new bytes');
  assert.notEqual(readState(fx.statePath).worktree_disposition, 'kept_by_user');
});

test('merge target guard: MAIN checked out on a non-base branch → dispatch-error, nothing merged', () => {
  const fx = makeFixture();
  walkToGate(fx);
  git(fx.MAIN, 'checkout', '-q', '-b', 'unrelated-feature');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'ask');
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /merge target mismatch/);
  assert.match(op.error, /unrelated-feature/);
  assert.equal(readState(fx.statePath).pending_gate?.id, 'branch_finish', 'gate intact');
  // back on the base, the same choice completes the transaction
  git(fx.MAIN, 'checkout', '-q', 'main');
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assert.ok(git(fx.MAIN, 'log', '--oneline').includes('task 1'), 'merge landed on main');
});

test('teardown crash window: WT removed but disposition not recorded — gate re-renders MAIN-side, choice replay retires by absence', () => {
  const fx = makeFixture();
  walkToGate(fx);
  // simulate a death between `worktree remove` and the disposition write
  git(fx.MAIN, 'merge', '--no-edit', '-q', 'masterplan/t24');
  git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT);
  // bare re-call: the open gate re-renders from MAIN-side refs instead of dying on WT git
  let op = fx.step();
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'branch_finish');
  assert.equal(op.wt_missing, true);
  assert.ok(op.head, 'head hydrated from the surviving branch ref');
  assert.equal(op.base, 'main');
  // replaying the same choice treats the missing path as removal-confirmed and retires
  op = fx.step({ choice: 'merge' });
  assert.equal(op.reason, 'archived');
  assert.equal(readState(fx.statePath).worktree_disposition, 'removed_after_merge');
});

test('keep: kept_by_user, worktree + branch survive, archived in the same call', () => {
  const fx = makeFixture();
  walkToGate(fx);
  const op = fx.step({ choice: 'keep' });
  assert.equal(op.reason, 'archived');
  assert.ok(fs.existsSync(fx.WT));
  assert.equal(readState(fx.statePath).worktree_disposition, 'kept_by_user');
});

test('retirement shortcut: disposition already retired archives with NO WT git (WT gone)', () => {
  const fx = makeFixture();
  // simulate the prior-turn teardown: WT removed + disposition recorded, death before archive
  git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT);
  writeState(fx.statePath, { ...readState(fx.statePath), worktree_disposition: 'removed_after_merge' });
  const op = fx.step();
  assert.equal(op.op, 'stop');
  assert.equal(op.reason, 'archived');
  assert.equal(readState(fx.statePath).status, 'archived');
  // archive is idempotent — a replayed call stays terminal
  assert.equal(fx.step().reason, 'archived');
});

test('merge conflict: aborts cleanly, surfaces dispatch-error, gate stays open', () => {
  const fx = makeFixture();
  walkToGate(fx);
  // make MAIN conflict with the branch
  write(fx.MAIN, 'src/a.txt', 'CONFLICT\n');
  git(fx.MAIN, 'add', '.');
  git(fx.MAIN, 'commit', '-q', '-m', 'conflicting main work');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'ask');
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /merge of masterplan\/t24/);
  assert.equal(git(fx.MAIN, 'status', '--porcelain'), '', 'merge aborted, MAIN clean');
  assert.equal(readState(fx.statePath).pending_gate?.id, 'branch_finish', 'gate survives the failure');
  assert.equal(readState(fx.statePath).status, 'in-progress', 'nothing archived');
});

test('choice re-entry guard: retired disposition means the action is NOT re-run', () => {
  const fx = makeFixture();
  walkToGate(fx);
  // prior turn: teardown ran + disposition recorded, death before clear-gate
  git(fx.MAIN, 'merge', '--no-edit', '-q', 'masterplan/t24');
  git(fx.MAIN, 'worktree', 'remove', fx.WT);
  writeState(fx.statePath, { ...readState(fx.statePath), worktree_disposition: 'removed_after_merge' });
  const mainHead = git(fx.MAIN, 'rev-parse', 'HEAD');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.reason, 'archived');
  // no second merge commit beyond the bundle commits (subject lines prove it)
  const subjects = git(fx.MAIN, 'log', '--format=%s', `${mainHead}..HEAD`);
  assert.ok(!/Merge branch/.test(subjects), 'merge not re-run on re-entry');
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'branch_finish'),
    'no duplicate branch_finish event from the replayed act');
});

test('missing WT without a retired disposition is a loud invariant, not a silent archive', () => {
  const fx = makeFixture();
  git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT); // crash-leak: WT gone, disposition active
  const op = fx.step();
  assert.equal(op.op, 'ask');
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /worktree .* missing/);
  assert.equal(readState(fx.statePath).status, 'in-progress');
});

test('retro-only: write_retro if absent, then terminal retro_done — nothing else runs', () => {
  const fx = makeFixture();
  let op = fx.step({ retroOnly: true });
  assert.equal(op.op, 'write_retro');
  assert.equal(op.retro_only, true);
  fs.writeFileSync(op.path, '# retro\n');
  op = fx.step({ retroOnly: true });
  assert.equal(op.op, 'stop');
  assert.equal(op.reason, 'retro_done');
  assert.equal(readState(fx.statePath).status, 'in-progress', 'retro-only never archives');
  assert.equal(readState(fx.statePath).pending_gate, null, 'retro-only never gates');
});

test('Guard D: a live concurrent owner blocks finish; owner_lock=off needs no identity', () => {
  const fx = makeFixture();
  const other = buildOwnerIdentity({ host: 'h2', session: 'sess-B', slug: 't24', now: 1500 });
  const op = finishStep({ statePath: fx.statePath, self: other, now: 1500 });
  assert.equal(op.op, 'ask');
  assert.equal(op.ask, 'owner-blocked');

  const fx2 = makeFixture({ slug: 't24off', ownerLockOff: true });
  assert.equal(fx2.step().op, 'run_verify', 'lock-off bundle runs with self=null');
});

test('gate-resolution and archive each commit the bundle in MAIN (split-commit discipline)', () => {
  const fx = makeFixture();
  walkToGate(fx);
  fx.step({ choice: 'keep' });
  const subjects = git(fx.MAIN, 'log', '--format=%s');
  assert.match(subjects, /branch_finish resolved \(keep\)/);
  assert.match(subjects, /archive run \(finish complete\)/);
  // the bundle commits exclude Guard D sentinels
  const shown = git(fx.MAIN, 'show', '--stat', '--format=', 'HEAD');
  assert.ok(!shown.includes('.owner'), 'owner sentinels never committed');
});

// Commit a markdown doc on the WT branch so the docs_normalize offer has a candidate.
function addDoc(fx, rel = 'docs/plans/t24-design.md', content = '# plan t24\n') {
  write(fx.WT, rel, content);
  git(fx.WT, 'add', '.');
  git(fx.WT, 'commit', '-q', '-m', 'docs');
}

test('docs_normalize: offer fires on branch-touched markdown; bare re-entry re-renders with recomputed candidates', () => {
  const fx = makeFixture();
  addDoc(fx);
  let op = fx.step();
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'docs_normalize');
  assert.deepEqual(op.candidates, ['docs/plans/t24-design.md']);
  assert.equal(op.base, 'main');
  assert.equal(op.head, git(fx.WT, 'rev-parse', 'HEAD'));
  assert.equal(readState(fx.statePath).pending_gate?.id, 'docs_normalize');
  // bare re-entry: the durable gate re-renders; candidates recomputed, never persisted
  op = fx.step();
  assert.equal(op.gate, 'docs_normalize');
  assert.deepEqual(op.candidates, ['docs/plans/t24-design.md']);
  assert.equal(readState(fx.statePath).pending_gate.candidates, undefined,
    'gate payload stays minimal — the list is recomputed, not stored (scalar-cap discipline)');
});

test('docs_normalize: --docs-normalized writes the durable event, clears the gate, verification covers the FINAL tree', () => {
  const fx = makeFixture();
  addDoc(fx);
  assert.equal(fx.step().gate, 'docs_normalize');
  // the shell's LLM half: fold the plan doc into a category doc in WT and commit
  fs.rmSync(path.join(fx.WT, 'docs/plans/t24-design.md'));
  write(fx.WT, 'docs/design.md', '# design\n');
  git(fx.WT, 'add', '-A');
  git(fx.WT, 'commit', '-q', '-m', 'normalize docs');
  const newHead = git(fx.WT, 'rev-parse', 'HEAD');
  const op = fx.step({ docs: 'normalized', docsCount: 1 });
  assert.equal(op.op, 'run_verify');
  assert.equal(op.head, newHead, 'the normalization commit lands BEFORE verified_sha is recorded');
  assert.equal(readState(fx.statePath).pending_gate, null);
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'docs_normalize');
  assert.match(ev.summary, /1 file\(s\) folded/);
  assert.equal(ev.data.sha, newHead);
  assert.equal(ev.data.count, 1);
  // the presence-keyed event guard: a re-walk never re-offers (HEAD moved, diff is NOT self-clearing)
  assert.equal(fx.step().op, 'run_verify');
});

test('docs_normalize: --docs-skipped records the durable skip event and never re-offers', () => {
  const fx = makeFixture();
  addDoc(fx);
  assert.equal(fx.step().gate, 'docs_normalize');
  const op = fx.step({ docs: 'skipped', docsReason: 'keep plan layout' });
  assert.equal(op.op, 'run_verify');
  assert.equal(readState(fx.statePath).pending_gate, null);
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'docs_normalize_skipped');
  assert.match(ev.summary, /skipped — keep plan layout/);
  assert.equal(fx.step().op, 'run_verify', 'skip is durable — no re-offer on re-walk');
});

test('docs_normalize: silent (no gate, NO event) for zero candidates, non-md changes, bundle-dir-only docs', () => {
  // base fixture: the branch's only change is src/a.txt (non-md) → straight to verification
  const fx = makeFixture();
  assert.equal(fx.step().op, 'run_verify');
  assert.equal(readState(fx.statePath).pending_gate, null);
  assert.equal(readEvents(fx.bundleDir).filter((e) => String(e.type).startsWith('docs_normalize')).length, 0,
    'a non-offer is recomputed deterministically — nothing to make durable');
  // bundle-dir markdown is the archived audit record — filtered out, still no offer
  const fx2 = makeFixture({ slug: 't24b' });
  addDoc(fx2, 'docs/masterplan/t24b/notes.md', 'bundle-internal\n');
  assert.equal(fx2.step().op, 'run_verify');
  assert.equal(readState(fx2.statePath).pending_gate, null);
});

test('docs_normalize: state.docs.normalize off suppresses; --docs-suppressed is per-invocation only', () => {
  const fx = makeFixture({ state: { docs: { normalize: 'off' } } });
  addDoc(fx);
  assert.equal(fx.step().op, 'run_verify');
  const fx2 = makeFixture({ slug: 't24sup' });
  addDoc(fx2);
  assert.equal(fx2.step({ docsSuppressed: true }).op, 'run_verify');
  // one-invocation suppression: an unsuppressed re-entry still offers (no event was written)
  assert.equal(fx2.step().gate, 'docs_normalize');
});

test('docs_normalize: undetectable base → silent skip (fail-soft, mirrors the codex row)', () => {
  const fx = makeFixture();
  addDoc(fx);
  git(fx.MAIN, 'branch', '-m', 'main', 'trunk');
  assert.equal(fx.step().op, 'run_verify');
  assert.equal(readState(fx.statePath).pending_gate, null);
});

test('docs_normalize: replayed answer after a crash between event append and clear-gate is idempotent', () => {
  const fx = makeFixture();
  addDoc(fx);
  assert.equal(fx.step().gate, 'docs_normalize');
  assert.equal(fx.step({ docs: 'skipped' }).op, 'run_verify');
  // simulate the crash window: the event landed but clearGate never ran → gate re-opened
  writeState(fx.statePath, { ...readState(fx.statePath), pending_gate: { id: 'docs_normalize', opened_at: 2000 } });
  assert.equal(fx.step({ docs: 'skipped' }).op, 'run_verify');
  assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'docs_normalize_skipped').length, 1,
    'the presence guard blocks a duplicate event');
  assert.equal(readState(fx.statePath).pending_gate, null, 'the replay still clears the gate');
});

test('docs_normalize: a dirty task-scope .md is dirty-committed FIRST and appears in the candidates', () => {
  const fx = makeFixture({
    state: { tasks: [{ id: 1, status: 'done', wave: 1, files: ['src/a.txt', 'docs/notes.md'] }] },
  });
  addDoc(fx, 'docs/notes.md', 'v1\n'); // committed on the branch…
  write(fx.WT, 'docs/notes.md', 'v2 — dirty edit\n'); // …then modified, uncommitted at finish
  const op = fx.step();
  assert.equal(op.gate, 'docs_normalize');
  assert.ok(op.candidates.includes('docs/notes.md'), 'step 4 dirty-commit precedes candidate detection');
  assert.equal(op.head, git(fx.WT, 'rev-parse', 'HEAD'));
  assert.equal(git(fx.WT, 'status', '--porcelain'), '', 'the .md was committed, not left dirty');
});

test('docs_normalize: full flow — normalize then verify → retro → branch_finish → archived', () => {
  const fx = makeFixture();
  addDoc(fx);
  assert.equal(fx.step().gate, 'docs_normalize');
  let op = fx.step({ docs: 'normalized', docsCount: 1 });
  assert.equal(op.op, 'run_verify');
  op = fx.step({ verify: 'pass' });
  assert.equal(op.op, 'write_retro');
  fs.writeFileSync(op.path, '# retro\n');
  op = fx.step();
  assert.equal(op.gate, 'branch_finish');
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assert.equal(readState(fx.statePath).status, 'archived');
});

test('full-teardown crash replay (Codex r6 P2): branch already deleted — merge is skipped, replay retires', () => {
  const fx = makeFixture();
  walkToGate(fx);
  // Simulate a death AFTER the whole teardown (merge → worktree remove → branch -d) but
  // BEFORE the disposition write: the branch ref is gone, so a naive replay's re-merge
  // would fail and strand the run on dispatch-error.
  git(fx.MAIN, 'merge', '--no-edit', '-q', 'masterplan/t24');
  git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT);
  git(fx.MAIN, 'branch', '-d', 'masterplan/t24');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.reason, 'archived');
  const st = readState(fx.statePath);
  assert.equal(st.worktree_disposition, 'removed_after_merge');
  assert.equal(st.status, 'archived');
  assert.ok(git(fx.MAIN, 'log', '--oneline').includes('task 1'), 'the prior merge is intact');
});

// ---- deploy stage (T2.4 §2c) ------------------------------------------------

test('deploy: done:none → merge archives with a single deploy_base and no deploy_step', () => {
  const fx = makeFixture();
  walkToGate(fx);
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.reason, 'archived');
  const events = readEvents(fx.bundleDir);
  const bases = events.filter((e) => e.type === 'deploy_base');
  assert.equal(bases.length, 1);
  assert.ok(bases[0].done_sha256, 'done_sha256 recorded');
  assert.ok(!events.some((e) => e.type === 'deploy_step'), 'no deploy_step for done:none');
});

test('deploy: no definition → no_definition_of_done gate; abort-incomplete archives', () => {
  const fx = makeFixture();
  walkToGate(fx);
  // remove the done definition from MAIN
  git(fx.MAIN, 'rm', '-q', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'remove done definition');
  let op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'no_definition_of_done');
  assert.deepEqual(op.choices, ['adhoc', 'abort-incomplete']);
  op = fx.step({ deployAbortIncomplete: true });
  assert.equal(op.op, 'stop', JSON.stringify(op));
  assert.equal(op.reason, 'archived');
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'incomplete_authorized');
  assert.equal(ev.reason, 'no_definition_of_done');
  assert.equal(readState(fx.statePath).status, 'archived');
  // replay: a re-entered finish on the archived bundle never re-asks the gate
  const again = fx.step({});
  assert.notEqual(again.gate, 'no_definition_of_done');
});

test('deploy: gated flow — authorize → start → done → next group', () => {
  const fx = makeFixture({
    state: { autonomy: 'gated' },
  });
  // commit a real done definition (release creates rel.ok, install echoes)
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: touch rel.ok\n      check: test -f rel.ok\n  install:\n    - run: echo inst\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  let op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'run_deploy_step', JSON.stringify(op));
  assert.equal(op.group, 'release');
  assert.equal(op.index, 0);
  assert.equal(op.ask, true);
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'deploy_step_authorized'), 'no authorize yet');
  // authorize
  op = fx.step({ deployAuthorize: { group: 'release', index: 0 } });
  assert.equal(op.op, 'run_deploy_step', JSON.stringify(op));
  assert.equal(op.group, 'release');
  assert.equal(op.index, 0);
  assert.equal(op.ask, false);
  const events = readEvents(fx.bundleDir);
  assert.ok(events.some((e) => e.type === 'deploy_step_authorized' && e.group === 'release' && e.index === 0), 'authorized recorded');
  assert.ok(events.some((e) => e.type === 'deploy_step_started' && e.group === 'release' && e.index === 0), 'started recorded');
  // the shell ran `touch rel.ok` from MAIN; simulate its effect before reporting the exit
  write(fx.MAIN, 'rel.ok', '');
  // report done
  // The report names an evidence FILE; the event carries the digest of what is in it.
  const evidence = path.join(fx.MAIN, 'release-evidence.txt');
  fs.writeFileSync(evidence, 'released\n');
  op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0, digestFile: evidence } });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.group, 'install');
  assert.equal(op.index, 0);
  const doneEv = readEvents(fx.bundleDir).find((e) => e.type === 'deploy_step' && e.group === 'release' && e.index === 0);
  assert.equal(doneEv.status, 'done');
  assert.equal(doneEv.digest, liveCheckDigest(evidence));
});

test('deploy: loose autonomy — authorize+start recorded before the first run_deploy_step', () => {
  const fx = makeFixture({
    state: { autonomy: 'loose' },
  });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: touch rel.ok\n      check: test -f rel.ok\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.ask, false);
  const events = readEvents(fx.bundleDir);
  assert.ok(events.some((e) => e.type === 'deploy_step_authorized' && e.group === 'release' && e.index === 0), 'authorized auto-recorded');
  assert.ok(events.some((e) => e.type === 'deploy_step_started' && e.group === 'release' && e.index === 0), 'started auto-recorded');
});

test('deploy: failure and indeterminate outcomes', () => {
  // failure: exit 1 → deploy_failed gate
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: touch rel.ok\n      check: test -f rel.ok\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' }); // returns run_deploy_step ask:false
  let op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'deploy_failed');
  assert.ok(op.choices.includes('retry'));
  const failEv = readEvents(fx.bundleDir).find((e) => e.type === 'deploy_failed');
  assert.equal(failEv.exit, 1);

  // indeterminate: run exit 0, check exit 2
  const fx2 = makeFixture({ state: { autonomy: 'loose' } });
  write(fx2.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n      check: exit 2\n');
  git(fx2.MAIN, 'add', '.masterplan.yaml');
  git(fx2.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx2);
  fx2.step({ choice: 'merge' });
  op = fx2.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'deploy_indeterminate');
  const indetEv = readEvents(fx2.bundleDir).find((e) => e.type === 'deploy_indeterminate');
  assert.equal(indetEv.check_exit, 2);
});

test('deploy: a recorded failure halts on re-entry until retried', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/false\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' }); // run_deploy_step ask:false
  let op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } });
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'deploy_failed');
  // re-entry: the gate re-renders, no new start
  op = fx.step({});
  assert.equal(op.op, 'ask');
  assert.equal(op.gate, 'deploy_failed');
  const starts = readEvents(fx.bundleDir).filter((e) => e.type === 'deploy_step_started' && e.group === 'release' && e.index === 0);
  assert.equal(starts.length, 1, 'exactly one start before retry');
  // retry: fresh authorization + re-run
  op = fx.step({ deployRetry: { group: 'release', index: 0 } });
  assert.equal(op.op, 'run_deploy_step');
  const auths = readEvents(fx.bundleDir).filter((e) => e.type === 'deploy_step_authorized' && e.group === 'release' && e.index === 0);
  assert.equal(auths.length, 2, 'retry re-authorizes');
  const startsAfter = readEvents(fx.bundleDir).filter((e) => e.type === 'deploy_step_started' && e.group === 'release' && e.index === 0);
  assert.equal(startsAfter.length, 2, 'the retried attempt records its own started transition');
});

test('deploy: skip archives incomplete', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/false\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' });
  fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } }); // deploy_failed
  const op = fx.step({ deploySkip: { group: 'release', index: 0 } });
  assert.equal(op.op, 'stop');
  assert.equal(op.reason, 'archived');
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'incomplete_authorized');
  assert.equal(ev.reason, 'deploy_skip:release[0]');
});

test('deploy: attest only for a check-less indeterminate step', () => {
  // with a check → throws /has a check/
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n      check: exit 2\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' });
  fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } }); // indeterminate
  assert.throws(() => fx.step({ deployAttest: { group: 'release', index: 0 } }), /has a check/);

  // without a check, but not indeterminate → throws /not indeterminate/
  const fx2 = makeFixture({ state: { autonomy: 'loose' } });
  write(fx2.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n');
  git(fx2.MAIN, 'add', '.masterplan.yaml');
  git(fx2.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx2);
  fx2.step({ choice: 'merge' });
  fx2.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } }); // done
  assert.throws(() => fx2.step({ deployAttest: { group: 'release', index: 0 } }), /not indeterminate/);
});

test('deploy: abort archives incomplete', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/false\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' });
  fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } }); // deploy_failed
  const op = fx.step({ deployAbort: true });
  assert.equal(op.op, 'stop');
  assert.equal(op.reason, 'archived');
  const ev = readEvents(fx.bundleDir).find((e) => e.type === 'incomplete_authorized');
  assert.equal(ev.reason, 'deploy_abort');
});

test('deploy: deployStepDone requires authorization and start', () => {
  const fx = makeFixture({ state: { autonomy: 'gated' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.ask, true);
  assert.throws(() => fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } }), /without authorization\/start/);
});

test('deploy: mergeSha must be a commit', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  assert.throws(() => fx.step({ choice: 'merge', mergeSha: 'deadbeef' }), /full 40-hex commit id/);
  assert.throws(() => fx.step({ choice: 'merge', mergeSha: 'deadbeef'.repeat(5) }), /not a commit/);
});

test('deploy: a merged PR (kept_by_user + --merged --merge-sha) enters the deploy stage at the merge sha', () => {
  const fx = makeFixture({ state: { autonomy: 'loose', worktree_disposition: 'kept_by_user' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  // The PR disposition is already retired (branch kept, PR open); verify/retro ran before it.
  // Emulate the remote merge: MAIN gains a real merge commit of the branch (identity is checked, §7.3).
  git(fx.MAIN, 'merge', '-q', '--no-ff', '--no-edit', 'masterplan/t24');
  const mergeSha = git(fx.MAIN, 'rev-parse', 'HEAD');
  assert.throws(() => fx.step({ merged: true }), /requires --merge-sha/);
  const op = fx.step({ merged: true, mergeSha });
  assert.equal(op.op, 'run_deploy_step', JSON.stringify(op));
  const base = readEvents(fx.bundleDir).find((e) => e.type === 'deploy_base');
  assert.equal(base.sha, mergeSha);
});

test('deploy: skip is only accepted for a halted failed step', () => {
  const fx = makeFixture({ state: { autonomy: 'gated' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'run_deploy_step');
  assert.throws(() => fx.step({ deploySkip: { group: 'release', index: 0 } }), /not a failed step/);
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'incomplete_authorized'));
});

test('deploy: a plain authorization cannot clear a halted failure', () => {
  const fx = makeFixture({ state: { autonomy: 'gated' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/false\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' });
  fx.step({ deployAuthorize: { group: 'release', index: 0 } });
  const gate = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } });
  assert.equal(gate.gate, 'deploy_failed');
  assert.throws(() => fx.step({ deployAuthorize: { group: 'release', index: 0 } }), /is halted/);
  const again = fx.step({});
  assert.equal(again.gate, 'deploy_failed');
});

test('deploy: an interrupted started step is probed on re-entry, never rerun blindly', () => {
  // check passes on probe → recovered as done
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  // The step's evidence file lives in the bundle: untracked output outside docs/masterplan is dirt (§7.3).
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: touch docs/masterplan/t24/rel.ok\n      check: test -f docs/masterplan/t24/rel.ok\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' }); // authorized + started, run_deploy_step
  write(fx.MAIN, 'docs/masterplan/t24/rel.ok', ''); // the command ran, then the driver crashed before reporting
  const op = fx.step({});
  assert.equal(op.op, 'stop', JSON.stringify(op));
  const rec = readEvents(fx.bundleDir).find((e) => e.type === 'deploy_step' && e.group === 'release');
  assert.equal(rec.source, 'recovery-probe');

  // check-less step → indeterminate gate, no rerun
  const fx2 = makeFixture({ state: { autonomy: 'loose' } });
  write(fx2.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n');
  git(fx2.MAIN, 'add', '.masterplan.yaml');
  git(fx2.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx2);
  fx2.step({ choice: 'merge' });
  const op2 = fx2.step({});
  assert.equal(op2.op, 'ask');
  assert.equal(op2.gate, 'deploy_indeterminate');
  assert.equal(readEvents(fx2.bundleDir).filter((e) => e.type === 'deploy_step_started').length, 1);
  // attest is allowed here (check-less, indeterminate)
  const op3 = fx2.step({ deployAttest: { group: 'release', index: 0 } });
  assert.equal(op3.reason, 'archived');
  assert.equal(readEvents(fx2.bundleDir).find((e) => e.type === 'deploy_step').status, 'attested');
});

test('deploy: a completion report cannot overwrite a halted failure without a retry', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/false\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' });
  const gate = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } });
  assert.equal(gate.gate, 'deploy_failed');
  assert.throws(() => fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } }), /is halted/);
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'deploy_step'));
  fx.step({ deployRetry: { group: 'release', index: 0 } });
  const op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } });
  assert.equal(op.reason, 'archived');
});

test('deploy: a merged PR keeps progressing on re-entry without repeating --merged/--merge-sha', () => {
  const fx = makeFixture({ state: { autonomy: 'loose', worktree_disposition: 'kept_by_user' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n  install:\n    - run: /bin/true\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  git(fx.MAIN, 'merge', '-q', '--no-ff', '--no-edit', 'masterplan/t24');
  const mergeSha = git(fx.MAIN, 'rev-parse', 'HEAD');
  let op = fx.step({ merged: true, mergeSha });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.group, 'release');
  op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } });
  assert.equal(op.op, 'run_deploy_step', JSON.stringify(op));
  assert.equal(op.group, 'install');
  op = fx.step({ deployStepDone: { group: 'install', index: 0, exit: 0 } });
  assert.notEqual(op.op, 'run_deploy_step');
  const steps = readEvents(fx.bundleDir).filter((e) => e.type === 'deploy_step').map((e) => e.group);
  assert.deepEqual(steps, ['release', 'install']);
});

test('deploy: an ad-hoc definition edited after deploy_base is refused on replay', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  git(fx.MAIN, 'rm', '-q', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'no done definition');
  walkToGate(fx);
  let op = fx.step({ choice: 'merge' });
  assert.equal(op.gate, 'no_definition_of_done');
  const adhoc = path.join(fx.tmp, 'adhoc.json');
  fs.writeFileSync(adhoc, JSON.stringify({ release: [{ run: '/bin/true' }] }));
  op = fx.step({ doneAdhocFile: adhoc });
  assert.equal(op.op, 'run_deploy_step');
  fs.writeFileSync(path.join(fx.bundleDir, 'done-adhoc.json'), JSON.stringify({ release: [{ run: '/bin/false' }] }));
  assert.throws(() => fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } }), /done_sha256/);
  assert.throws(() => fx.step(), /done_sha256/);
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'deploy_step'));
});

test('deploy: retry answers only a failure, rerun only an indeterminate result; checked steps never offer attest', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, 'chk2.sh', '#!/bin/sh\nexit 2\n');
  fs.chmodSync(path.join(fx.MAIN, 'chk2.sh'), 0o755);
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/false\n    - run: /bin/true\n      check: ./chk2.sh\n');
  git(fx.MAIN, 'add', '.masterplan.yaml', 'chk2.sh');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  fx.step({ choice: 'merge' });
  let op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } });
  assert.equal(op.gate, 'deploy_failed');
  assert.throws(() => fx.step({ deployRerun: { group: 'release', index: 0 } }), /answered by --deploy-retry, not --deploy-rerun/);
  op = fx.step({ deployRetry: { group: 'release', index: 0 } });
  assert.equal(op.op, 'run_deploy_step');
  op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.index, 1);
  op = fx.step({ deployStepDone: { group: 'release', index: 1, exit: 0 } });
  assert.equal(op.gate, 'deploy_indeterminate');
  assert.deepEqual(op.choices, ['rerun', 'abort']);
  assert.throws(() => fx.step({ deployRetry: { group: 'release', index: 1 } }), /answered by --deploy-rerun, not --deploy-retry/);
  assert.throws(() => fx.step({ deployAttest: { group: 'release', index: 1 } }), /has a check/);
  op = fx.step({ deployRerun: { group: 'release', index: 1 } });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.index, 1);
});

test('deploy: a user_only report is refused until the ordered chain exposes that step', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n  user_only:\n    - text: flip the switch\n      check: /bin/true\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  let op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'run_deploy_step');
  assert.throws(() => fx.step({ deployStepDone: { group: 'user_only', index: 0, exit: 0 } }), /out of order/);
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'deploy_step'));
  op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } });
  assert.equal(op.ask, 'handback');
  op = fx.step({ deployStepDone: { group: 'user_only', index: 0, exit: 0 } });
  const steps = readEvents(fx.bundleDir).filter((e) => e.type === 'deploy_step').map((e) => e.group);
  assert.deepEqual(steps, ['release', 'user_only']);
});

test('deploy: gated authorization binds to the exposed step — no pre-authorizing a later one', () => {
  const fx = makeFixture({ state: { autonomy: 'gated' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/true\n  install:\n    - run: /bin/true\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  assert.throws(() => fx.step({ choice: 'merge', deployAuthorize: { group: 'release', index: 0 } }), /before deploy_base/);
  let op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.ask, true);
  assert.throws(() => fx.step({ deployAuthorize: { group: 'install', index: 0 } }), /out of order/);
  assert.throws(() => fx.step({ deployAuthorize: { group: 'release', index: 5 } }), /unknown step/);
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'deploy_step_authorized'));
  op = fx.step({ deployAuthorize: { group: 'release', index: 0 } });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.ask, false);
  op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 0 } });
  assert.equal(op.op, 'run_deploy_step');
  assert.equal(op.group, 'install');
  assert.equal(op.ask, true, 'the next gated step still asks');
});

test('deploy: abort is refused unless the current step is halted in an abort-capable gate', () => {
  const fx = makeFixture({ state: { autonomy: 'loose' } });
  write(fx.MAIN, '.masterplan.yaml', 'done:\n  release:\n    - run: /bin/false\n');
  git(fx.MAIN, 'add', '.masterplan.yaml');
  git(fx.MAIN, 'commit', '-q', '-m', 'done definition');
  walkToGate(fx);
  assert.throws(() => fx.step({ choice: 'merge', deployAbort: true }), /before deploy_base/);
  assert.ok(!readEvents(fx.bundleDir).some((e) => e.type === 'incomplete_authorized'));
  let op = fx.step({ choice: 'merge' });
  assert.equal(op.op, 'run_deploy_step');
  assert.throws(() => fx.step({ deployAbort: true }), /is not halted/);
  op = fx.step({ deployStepDone: { group: 'release', index: 0, exit: 1 } });
  assert.equal(op.gate, 'deploy_failed');
  op = fx.step({ deployAbort: true });
  assert.equal(op.reason, 'archived');
});

// ---- model-free finish review ----
import * as finishModule from '../lib/finish-step.mjs';
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/dispatch-map.json', import.meta.url), 'utf8'));
function armedFixture(over = {}) { return makeFixture({ state: { review: { adversary: true }, ...over } }); }
function walkToReview(fx, extra = {}) {
  fx.step({ verify: 'pass', ...extra });
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const op = fx.step(extra);
  assert.equal(op.op, 'run_adversary_review');
  return op;
}
test('finish review carries no model fallback and honors off', () => {
  const fx = armedFixture();
  write(fx.MAIN, '.masterplan.yaml', 'done: none\nadversary_review_fallback: off\n');
  const r = finishModule.finishReviewDispatch({ policy: fixture, main: fx.MAIN, host: 'pi', subject: 'fixture-project::finish-review' });
  assert.equal(r.subject, 'fixture-project::finish-review');
  assert.equal(r.usecase, fixture.phases.challenge);
  assert.equal(r.stakes, 'consequential');
  assert.equal(r.blocking, true);
  assert.equal(r.noSubstitute, true);
  assert.equal(Object.hasOwn(r, 'model'), false);
  assert.equal(Object.hasOwn(r, 'fallback_reviewers'), false);
  for (const subject of [undefined, '', ' ']) assert.throws(() => finishModule.finishReviewDispatch({ policy: fixture, main: fx.MAIN, host: 'pi', subject }), /subject/);
  write(fx.MAIN, '.masterplan.yaml', 'done: none\nadversary_review_fallback:\n  - synthetic-choice\n');
  assert.throws(() => finishModule.finishReviewDispatch({ policy: fixture, main: fx.MAIN, host: 'pi', subject: 'fixture-project::finish-review' }), /model arrays retired/);
});
test('finishStep persists one subject across changed HEAD, retry and process restart', () => {
  const fx = armedFixture();
  const first = walkToReview(fx, { policy: fixture, stakes: 'critical' });
  assert.equal(first.subject, `${fx.MAIN}::docs/masterplan/t24/finish-review`);
  assert.equal(readState(fx.statePath).finish_review_subject, first.subject);
  assert.equal(first.stakes, 'critical');
  write(fx.WT, 'src/a.txt', 'repair\n'); git(fx.WT, 'add', '.'); git(fx.WT, 'commit', '-qm', 'repair');
  fx.step({ verify: 'pass' });
  // History is snapshotted AFTER the verify answer: a pass now durably records the
  // verify_passed branch binding (the goal-block removal), so only the REVIEW surface's
  // own writes may follow.
  const history = readEvents(fx.bundleDir);
  const again = finishStep({ statePath: fx.statePath, self: fx.self, now: 2000, policy: fixture });
  assert.equal(again.subject, first.subject);
  assert.equal(again.stakes, 'critical');
  assert.deepEqual(readEvents(fx.bundleDir), history);
  assert.equal(Object.hasOwn(again, 'fallback_reviewers'), false);
  // Real new CLI process resumes the durable episode after the changed HEAD.
  const binary = path.resolve('bin/masterplan.mjs');
  const restarted = JSON.parse(execFileSync(process.execPath, [binary, 'finish-step', `--state=${fx.statePath}`,
    '--agent-is-codex', '--session=sess-A', '--host=h1', '--now=2000'],
    { encoding: 'utf8', env: { ...process.env, PI_CODING_AGENT: '' } }));
  assert.equal(restarted.subject, first.subject);
  assert.equal(restarted.stakes, 'critical'); assert.equal(restarted.host, 'codex');
  assert.deepEqual(readEvents(fx.bundleDir), history);
});
for (const host of ['claude-code', 'codex']) test(`finishStep unconfigured ${host} retains critical intent and constraints`, () => {
  const fx = armedFixture();
  write(fx.MAIN, '.masterplan.yaml', 'done: none\nadversary_review_fallback: off\n');
  const discoveryOptions = { env: {}, homeDir: '/fixture-absent', readFile: () => { throw Object.assign(new Error('absent'), { code: 'ENOENT' }); } };
  const op = walkToReview(fx, { host, stakes: 'critical', discoveryOptions });
  assert.deepEqual(op.routing_map, { status: 'unconfigured', path: null, schema: null });
  assert.equal(op.model_source, 'host-native');
  assert.equal(op.phase, 'challenge'); assert.equal(op.agent, 'breaker');
  assert.equal(Object.hasOwn(op, 'usecase'), false);
  assert.equal(Object.hasOwn(op, 'model'), false);
  assert.equal(op.stakes, 'critical'); assert.equal(op.noSubstitute, true); assert.equal(op.blocking, true);
  assert.equal(op.subject, readState(fx.statePath).finish_review_subject);
});
for (const reason of ['denied', 'exhausted', 'empty', 'incomplete critical panel']) test(`finishStep refuses routing-failure skip: ${reason}`, () => {
  const fx = armedFixture(); walkToReview(fx, { policy: fixture, stakes: 'critical' });
  const before = readEvents(fx.bundleDir);
  assert.throws(() => fx.step({ review: 'skipped', reviewReason: reason }), /inconclusive|authorization/);
  assert.deepEqual(readEvents(fx.bundleDir), before);
  assert.equal(readState(fx.statePath).pending_gate, null);
  assert.equal(fx.step({ policy: fixture }).op, 'run_adversary_review');
});
test('finishStep refuses successful inconclusive review before evidence or branch_finish', () => {
  const fx = armedFixture(); walkToReview(fx, { policy: fixture, stakes: 'critical' });
  assert.throws(() => fx.step({ review: 'done', reviewVerdict: 'inconclusive' }), /inconclusive/);
  assert.equal(readEvents(fx.bundleDir).filter(e => e.type === 'adversary_review').length, 0);
  assert.equal(readState(fx.statePath).pending_gate, null);
});
test('historical routing skip cannot clear a newly governed gate or allocate a new subject', () => {
  const fx = armedFixture();
  fs.writeFileSync(path.join(fx.bundleDir, 'events.jsonl'), JSON.stringify({ type: 'adversary_review_skipped', data: { sha: git(fx.WT, 'rev-parse', 'HEAD') }, summary: 'outage' })+'\n');
  assert.throws(() => walkToReview(fx, { policy: fixture }), /active-episode.*migration/);
  assert.equal(readState(fx.statePath).finish_review_subject, undefined);
  // The only legal append is the mechanical verify_passed the pass answer records; the
  // historical skip is still the only review-family record on the ledger.
  const evs = readEvents(fx.bundleDir);
  assert.deepEqual(evs.filter((e) => e.type !== 'verify_passed'),
    [{ type: 'adversary_review_skipped', data: { sha: git(fx.WT, 'rev-parse', 'HEAD') }, summary: 'outage' }]);
});

test('critical empty or verdict-less completion refuses before any successful review event', () => {
  for (const verdict of [null, 'approve']) {
    const fx = armedFixture(); walkToReview(fx, { policy: fixture, stakes: 'critical' });
    const empty = path.join(fx.bundleDir, 'empty-review.txt'); fs.writeFileSync(empty, '  \n');
    assert.throws(() => fx.step({ review: 'done', reviewVerdict: verdict, reviewDigestFile: empty }), /inconclusive|complete review/);
    assert.equal(readState(fx.statePath).pending_gate, null);
    assert.equal(readEvents(fx.bundleDir).filter(e => e.type === 'adversary_review').length, 0);
  }
});
test('old outage-cleared branch_finish cannot authorize disposition or re-render as cleared', () => {
  const fx = armedFixture(); walkToReview(fx, { policy: fixture });
  const head = git(fx.WT, 'rev-parse', 'HEAD');
  writeState(fx.statePath, { ...readState(fx.statePath), pending_gate: { id: 'branch_finish' } });
  fs.writeFileSync(path.join(fx.bundleDir, 'events.jsonl'), JSON.stringify({ type: 'adversary_review_skipped', data: { sha: head }, summary: 'exhausted' })+'\n');
  for (const extra of [{}, { choice: 'keep' }]) assert.throws(() => fx.step(extra), /governed review required/);
  assert.equal(readState(fx.statePath).pending_gate.id, 'branch_finish');
  assert.equal(git(fx.WT, 'rev-parse', 'HEAD'), head);
});
test('persisted finish constraints and subject cannot be reset on resume', () => {
  const fx = armedFixture({ finish_review_subject: 'fixture-project::finish-review',
    finish_review_intent: { stakes: 'critical', raiseTier: 'frontier', raiseEffort: 'xhigh', independentOf: { lineage: ['synthetic-author'], required: true }, noSubstitute: true } });
  const op = walkToReview(fx, { policy: fixture });
  for (const key of ['stakes', 'raiseTier', 'raiseEffort', 'independentOf', 'noSubstitute']) assert.deepEqual(op[key], readState(fx.statePath).finish_review_intent[key]);
  assert.equal(op.subject, 'fixture-project::finish-review');
  assert.throws(() => fx.step({ policy: fixture, stakes: 'consequential' }), /stakes.*persisted/);
});

test('consequential missing review output is inconclusive, not successful completion', () => {
  const fx = armedFixture(); walkToReview(fx, { policy: fixture });
  assert.throws(() => fx.step({ review: 'done', reviewCount: 0, reviewVerdict: 'approve' }), /complete review.*digest|inconclusive/);
  assert.equal(readEvents(fx.bundleDir).filter(e => e.type === 'adversary_review').length, 0);
  assert.equal(readState(fx.statePath).pending_gate, null);
});

test('complete critical primary review records observed digest and stable subject, not fallback metadata', () => {
  const fx = armedFixture(); const op = walkToReview(fx, { policy: fixture, stakes: 'critical' });
  const digest = "Three complete reports and adjudication: supported; shell bytes $(do-not-run) 'quoted'\n";
  fs.writeFileSync(op.digest_path, digest);
  const result = fx.step({ review: 'done', reviewCount: 0, reviewBase: 'main',
    reviewVerdict: 'approve', reviewReviewer: 'observed-primary', reviewDigestFile: op.digest_path });
  assert.equal(result.gate, 'branch_finish');
  assert.equal(Object.hasOwn(result.review, 'fallback'), false);
  const receipt = readEvents(fx.bundleDir).find(e => e.type === 'adversary_review');
  assert.equal(receipt.data.subject, op.subject); assert.equal(receipt.data.reviewer, 'observed-primary');
  assert.equal(receipt.note, digest); assert.equal(Object.hasOwn(receipt.data, 'fallback'), false);
});

function walkToReviewedGate(fx) {
  const review = walkToReview(fx, { policy: fixture });
  fs.writeFileSync(review.digest_path, 'Complete review: approved, zero findings.\n');
  const gate = fx.step({ review: 'done', reviewVerdict: 'approve', reviewCount: 0,
    reviewBase: review.base, reviewDigestFile: review.digest_path });
  assert.equal(gate.gate, 'branch_finish');
  return gate;
}

for (const deleteBranch of [false, true]) test(`armed review teardown crash replay: branch deleted=${deleteBranch}`, () => {
  const fx = armedFixture();
  const gate = walkToReviewedGate(fx);
  const history = readEvents(fx.bundleDir);
  git(fx.MAIN, 'merge', '--no-edit', '-q', 'masterplan/t24');
  git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT);
  if (deleteBranch) git(fx.MAIN, 'branch', '-d', 'masterplan/t24');
  const replay = fx.step();
  assert.equal(replay.gate, 'branch_finish');
  assert.equal(replay.wt_missing, true);
  assert.equal(replay.head, gate.head);
  assert.equal(replay.review.present, true);
  assert.deepEqual(readEvents(fx.bundleDir), history, 're-render does not rewrite historical evidence');
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assert.equal(readState(fx.statePath).worktree_disposition, 'removed_after_merge');
});

test('armed review missing worktree cannot substitute outage-only or unlanded evidence', () => {
  for (const outage of [true, false]) {
    const fx = armedFixture();
    const gate = walkToReviewedGate(fx);
    if (outage) {
      fs.writeFileSync(path.join(fx.bundleDir, 'events.jsonl'), JSON.stringify({
        type: 'adversary_review_skipped', data: { sha: gate.head }, summary: 'exhausted',
      }) + '\n');
      git(fx.MAIN, 'merge', '--no-edit', '-q', 'masterplan/t24');
    }
    git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT);
    git(fx.MAIN, 'branch', '-D', 'masterplan/t24');
    for (const answer of [{}, { choice: 'merge' }])
      assert.throws(() => fx.step(answer), /governed review required|teardown evidence/);
    assert.equal(readState(fx.statePath).pending_gate.id, 'branch_finish');
    assert.equal(readState(fx.statePath).worktree_disposition, undefined);
  }
});

// Execute the actual pre-retirement producer and reader without restoring either
// file to the checkout. Relative dependencies still resolve to this repository.
async function baselineFinishStep() {
  const repo = path.resolve(new URL('..', import.meta.url).pathname);
  const sourceAt = (relative) => execFileSync('git', ['-C', repo, 'show', `823d6bc0aa1f3b7ff92d97e5e3252743f5f8305f:${relative}`], { encoding: 'utf8' });
  const asModule = (relative, overrides = {}) => {
    const url = pathToFileURL(path.join(repo, relative));
    const source = sourceAt(relative).replace(/from '([^']+)'/g, (match, specifier) => {
      if (!specifier.startsWith('.')) return match;
      return `from '${overrides[specifier] ?? new URL(specifier, url).href}'`;
    }).replaceAll('import.meta.url', JSON.stringify(url.href));
    return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  };
  const routing = asModule('lib/dispatch/routing-policy.mjs');
  return (await import(asModule('lib/finish-step.mjs', { './dispatch/routing-policy.mjs': routing }))).finishStep;
}

function hasCommit(repo, sha) {
  try {
    execFileSync('git', ['-C', repo, 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const baselineCommitExists = hasCommit(path.resolve(new URL('..', import.meta.url).pathname), '823d6bc0aa1f3b7ff92d97e5e3252743f5f8305f');
const legacyFinishTest = baselineCommitExists ? test : test.skip;

legacyFinishTest('legacy emitted finish review with empty history requires migration before new subject allocation', async () => {
  const fx = armedFixture({ finish_review_new: undefined });
  write(fx.MAIN, '.masterplan.yaml', 'done: none\nadversary_review_fallback: off\n');
  const legacyStep = await baselineFinishStep();
  const args = { statePath: fx.statePath, self: fx.self, now: 2000 };
  assert.equal(legacyStep({ ...args, verify: 'pass' }).op, 'write_retro');
  fs.writeFileSync(path.join(fx.bundleDir, 'retro.md'), '# retro\n');
  const emitted = legacyStep(args);
  assert.equal(emitted.op, 'run_adversary_review');
  assert.equal(emitted.subject, undefined);
  assert.deepEqual(readEvents(fx.bundleDir), [], 'baseline emission leaves no event');
  const stateBefore = fs.readFileSync(fx.statePath, 'utf8');
  assert.throws(() => fx.step({ policy: fixture }), /active-episode.*migration/);
  assert.equal(fs.readFileSync(fx.statePath, 'utf8'), stateBefore);
  assert.deepEqual(readEvents(fx.bundleDir), []);
});

test('positively new seeded finish episode allocates subject once and consumes newness marker', () => {
  const seed = buildSeedState({ slug: 't24', topic: 'new run', createdAt: '2026-09-30T00:00:00Z' });
  assert.equal(seed.finish_review_new, true);
  const fx = armedFixture({ finish_review_new: seed.finish_review_new });
  const first = walkToReview(fx, { policy: fixture });
  assert.ok(first.subject);
  assert.equal(readState(fx.statePath).finish_review_new, undefined);
  assert.equal(fx.step({ policy: fixture }).subject, first.subject);
});

for (const choice of ['merge', 'discard']) test(`armed review teardown recovers durable ${choice} intent without gate tip`, () => {
  const fx = armedFixture();
  const gate = walkToReviewedGate(fx);
  writeState(fx.statePath, { ...readState(fx.statePath), pending_gate: { id: 'branch_finish' } });
  if (choice === 'merge') git(fx.MAIN, 'merge', '--no-edit', '-q', 'masterplan/t24');
  appendEvent(fx.statePath, { type: 'branch_finish_intent', note: choice, branch_tip: gate.head });
  git(fx.MAIN, 'worktree', 'remove', '--force', fx.WT);
  git(fx.MAIN, 'branch', choice === 'merge' ? '-d' : '-D', 'masterplan/t24');
  assert.equal(fx.step().review.present, true);
  assert.equal(fx.step({ choice }).reason, 'archived');
  assert.equal(readState(fx.statePath).worktree_disposition, 'removed_after_merge');
});

// A real second repository BESIDE the bundle repository, not an umbrella child.
function addFinishLocus(fx, { name = 'EXT', nested = false, files = {} } = {}) {
  const main = path.join(nested ? fx.MAIN : fx.tmp, name);
  fs.mkdirSync(main, { recursive: true });
  git(main, 'init', '--initial-branch=main');
  git(main, 'config', 'user.email', 'test@test');
  git(main, 'config', 'user.name', 'test');
  git(main, 'config', 'commit.gpgsign', 'false');
  write(main, '.gitignore', '.worktrees/\n');
  write(main, 'a.txt', 'seed\n');
  for (const [rel, content] of Object.entries(files)) write(main, rel, content);
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'external seed');
  const slug = readState(fx.statePath).slug;
  const branch = `masterplan/${slug}`;
  const wt = path.join(main, '.worktrees', slug);
  git(main, 'worktree', 'add', '-qb', branch, wt);
  write(wt, 'a.txt', 'external change\n');
  git(wt, 'commit', '-qam', 'external task');
  const state = readState(fx.statePath);
  state.tasks.push({ id: state.tasks.length + 1, status: 'done', wave: 1,
    files: [nested ? `${name}/a.txt` : path.join(main, 'a.txt')] });
  writeState(fx.statePath, state);
  return { main, wt, branch, tip: git(wt, 'rev-parse', 'HEAD') };
}
function assertAncestor(main, tip) { git(main, 'merge-base', '--is-ancestor', tip, 'HEAD'); }
function assertLocusRemoved(locus) {
  assert.equal(fs.existsSync(locus.wt), false, 'external worktree removed');
  assert.ok(!git(locus.main, 'branch', '--format=%(refname:short)').split('\n').includes(locus.branch), 'external branch retired');
}

test('multi-repo finish: merge lands EXT and retires both repositories with durable locus identity', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  const runTip = git(fx.WT, 'rev-parse', 'HEAD');
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assertAncestor(ext.main, ext.tip);
  assertAncestor(fx.MAIN, runTip);
  assertLocusRemoved(ext);
  assert.equal(fs.existsSync(fx.WT), false);
  const evs = readEvents(fx.bundleDir);
  for (const type of ['locus_finish_intent', 'locus_finish']) {
    const matches = evs.filter((e) => e.type === type);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].main, ext.main);
    assert.equal(matches[0].branch, ext.branch);
    assert.equal(matches[0].branch_tip, ext.tip);
    assertAncestor(ext.main, matches[0].merge_sha);
  }
  assert.equal(evs.find((e) => e.type === 'locus_finish').removed, true);
  assert.ok(evs.findIndex((e) => e.type === 'locus_finish_intent') < evs.findIndex((e) => e.type === 'locus_finish'));
});

for (const failure of ['non-base', 'conflict', 'dirty', 'missing-tip']) {
  test(`multi-repo finish: preflight ${failure} in EXT refuses BEFORE either merge or any event`, () => {
    const fx = makeFixture();
    const ext = addFinishLocus(fx);
    walkToGate(fx);
    if (failure === 'non-base') git(ext.main, 'checkout', '-qb', 'other');
    if (failure === 'conflict') {
      write(ext.main, 'a.txt', 'conflicting main change\n');
      git(ext.main, 'commit', '-qam', 'conflicting main');
    }
    if (failure === 'dirty') write(ext.wt, 'untracked.txt', 'uncommitted\n');
    if (failure === 'missing-tip') git(ext.main, 'update-ref', '-d', `refs/heads/${ext.branch}`);
    const before = [git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')];
    const events = fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8');
    const op = fx.step({ choice: 'merge' });
    assert.equal(op.ask, 'dispatch-error');
    assert.ok(op.error.includes(ext.main), op.error);
    assert.deepEqual([git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')], before);
    assert.equal(fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8'), events, 'no event written');
    assert.ok(fs.existsSync(fx.WT));
    assert.ok(fs.existsSync(ext.wt));
  });
}

test('multi-repo finish: preflight reports EVERY failing locus including the run', () => {
  const fx = makeFixture();
  const a = addFinishLocus(fx);
  const b = addFinishLocus(fx, { name: 'EXT-B' });
  walkToGate(fx);
  for (const main of [fx.MAIN, a.main, b.main]) git(main, 'checkout', '-qb', 'other');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  for (const main of [fx.MAIN, a.main, b.main]) assert.ok(op.error.includes(main), op.error);
});

for (const prefix of ['merged', 'intent', 'removed', 'deleted', 'finished']) {
  test(`multi-repo finish: replay at EXT ${prefix} prefix converges without a second merge`, () => {
    const fx = makeFixture();
    const ext = addFinishLocus(fx);
    walkToGate(fx);
    git(ext.main, 'merge', '--no-ff', '--no-edit', '-m', 'external landing', ext.tip);
    const landing = git(ext.main, 'rev-parse', 'HEAD');
    const identity = { main: ext.main, branch: ext.branch, branch_tip: ext.tip, merge_sha: landing };
    if (prefix !== 'merged') appendEvent(fx.statePath, { type: 'locus_finish_intent', ...identity });
    if (['removed', 'deleted', 'finished'].includes(prefix)) git(ext.main, 'worktree', 'remove', ext.wt);
    if (['deleted', 'finished'].includes(prefix)) git(ext.main, 'branch', '-d', ext.branch);
    if (prefix === 'finished') appendEvent(fx.statePath, { type: 'locus_finish', ...identity, removed: true, note: 'merge' });
    assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
    assert.equal(git(ext.main, 'rev-parse', 'HEAD'), landing, 'no second merge commit');
    assertLocusRemoved(ext);
    const evs = readEvents(fx.bundleDir);
    assert.equal(evs.filter((e) => e.type === 'locus_finish_intent').length, 1);
    assert.equal(evs.filter((e) => e.type === 'locus_finish').length, 1);
  });
}

for (const choice of ['discard', 'keep']) {
  test(`multi-repo finish: ${choice} applies to EXT and records its disposition`, () => {
    const fx = makeFixture();
    const ext = addFinishLocus(fx);
    walkToGate(fx);
    write(ext.wt, 'dirty.txt', 'unsaved\n');
    const head = git(ext.main, 'rev-parse', 'HEAD');
    assert.equal(fx.step({ choice }).reason, 'archived');
    assert.equal(git(ext.main, 'rev-parse', 'HEAD'), head);
    if (choice === 'discard') assertLocusRemoved(ext);
    else {
      assert.equal(git(ext.wt, 'rev-parse', 'HEAD'), ext.tip);
      assert.equal(fs.readFileSync(path.join(ext.wt, 'dirty.txt'), 'utf8'), 'unsaved\n');
    }
    const evs = readEvents(fx.bundleDir).filter((e) => e.type.startsWith('locus_finish'));
    assert.equal(evs.length, 1);
    assert.equal(evs[0].note, choice);
    assert.equal(evs[0].removed, choice === 'discard');
  });
}

test('multi-repo finish: pr refuses changed EXT before publication or ledger writes', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  const before = fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8');
  const heads = [git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')];
  const op = fx.step({ choice: 'pr' });
  assert.equal(op.ask, 'dispatch-error');
  assert.ok(op.error.includes(ext.main));
  assert.match(op.error, /a PR disposition publishes one repository.*choose merge, keep or discard/);
  assert.equal(fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8'), before);
  assert.deepEqual([git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')], heads);
  assert.equal(readState(fx.statePath).pending_gate.id, 'branch_finish');
});

test('multi-repo finish: fresh and resumed gate and finish-status show EXT tip, ahead and landing', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  const gate = walkToGate(fx);
  const expected = { main: ext.main, wt: ext.wt, branch: ext.branch,
    base: 'main', branch_tip: ext.tip, ahead: 1, wt_dirty: false, landed: false };
  for (const op of [gate, fx.step()]) {
    assert.equal(op.loci.length, 1);
    for (const [key, value] of Object.entries(expected)) assert.equal(op.loci[0][key], value, key);
  }
  const cli = path.resolve('bin/masterplan.mjs');
  const status = JSON.parse(execFileSync(process.execPath, [cli, 'finish-status', `--state=${fx.statePath}`], { encoding: 'utf8' }));
  assert.deepEqual(status.loci, gate.loci);
  git(ext.main, 'merge', '--no-edit', ext.tip);
  appendEvent(fx.statePath, { type: 'locus_finish_intent', main: ext.main, branch: ext.branch, branch_tip: ext.tip, merge_sha: ext.tip });
  git(ext.main, 'worktree', 'remove', ext.wt);
  git(ext.main, 'branch', '-d', ext.branch);
  const replay = fx.step();
  assert.equal(replay.loci[0].landed, true);
  assert.equal(replay.loci[0].ahead, 0);
  assert.equal(replay.loci[0].branch_tip, ext.tip);
});

test('multi-repo finish: umbrella and external loci deduplicate and integrate in main-path order', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx, { name: 'Z-EXT' });
  // An umbrella sibling must be ignored in the umbrella checkout, as in production.
  write(fx.MAIN, '.git/info/exclude', 'nested/\n');
  const nested = addFinishLocus(fx, { name: 'nested', nested: true });
  const state = readState(fx.statePath);
  state.tasks[1].files.push(path.join(ext.main, 'a.txt'));
  writeState(fx.statePath, state);
  const gate = walkToGate(fx);
  const expected = [ext.main, nested.main].sort();
  assert.deepEqual(gate.loci.map((locus) => locus.main), expected);
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assert.deepEqual(readEvents(fx.bundleDir).filter((e) => e.type === 'locus_finish').map((e) => e.main), expected);
  assertLocusRemoved(ext);
  assertLocusRemoved(nested);
});

test('multi-repo finish: partial teardown failure records landed loci and retries without remerging', () => {
  const fx = makeFixture();
  const a = addFinishLocus(fx, { name: 'EXT-A' });
  const z = addFinishLocus(fx, { name: 'EXT-Z' });
  walkToGate(fx);
  git(z.main, 'worktree', 'lock', z.wt);
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.ok(op.error.includes(z.main));
  assertLocusRemoved(a);
  assertAncestor(z.main, z.tip);
  assert.equal(fs.existsSync(fx.WT), true, 'run teardown waits for every locus');
  const evs = readEvents(fx.bundleDir);
  assert.ok(evs.some((e) => e.type === 'locus_finish' && e.main === a.main));
  assert.ok(evs.some((e) => e.type === 'locus_finish_intent' && e.main === z.main));
  assert.ok(!evs.some((e) => e.type === 'locus_finish' && e.main === z.main));
  const heads = [git(a.main, 'rev-parse', 'HEAD'), git(z.main, 'rev-parse', 'HEAD')];
  git(z.main, 'worktree', 'unlock', z.wt);
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assert.deepEqual([git(a.main, 'rev-parse', 'HEAD'), git(z.main, 'rev-parse', 'HEAD')], heads);
  assertLocusRemoved(z);
  for (const locus of [a, z]) {
    assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'locus_finish_intent' && e.main === locus.main).length, 1);
    assert.equal(readEvents(fx.bundleDir).filter((e) => e.type === 'locus_finish' && e.main === locus.main).length, 1);
  }
});

test('multi-repo finish: absent unrecorded EXT ref/path fails closed rather than forgetting the locus', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'worktree', 'remove', ext.wt);
  git(ext.main, 'branch', '-D', ext.branch);
  const head = git(fx.MAIN, 'rev-parse', 'HEAD');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.ok(op.error.includes(ext.main));
  assert.equal(git(fx.MAIN, 'rev-parse', 'HEAD'), head);
});

test('multi-repo finish: discard replay after EXT removal/deletion still records its disposition', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(fx.MAIN, 'worktree', 'remove', fx.WT);
  git(fx.MAIN, 'branch', '-D', ext.branch);
  git(ext.main, 'worktree', 'remove', ext.wt);
  git(ext.main, 'branch', '-D', ext.branch);
  assert.equal(fx.step({ choice: 'discard' }).reason, 'archived');
  const event = readEvents(fx.bundleDir).find((e) => e.type === 'locus_finish');
  assert.equal(event.main, ext.main);
  assert.equal(event.note, 'discard');
  assert.equal(event.removed, true);
});

test('multi-repo finish: a moved EXT tip is not a replay of its recorded retirement', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'merge', '--no-edit', ext.tip);
  appendEvent(fx.statePath, { type: 'locus_finish_intent', main: ext.main, branch: ext.branch,
    branch_tip: ext.tip, merge_sha: ext.tip });
  write(ext.wt, 'extra.txt', 'later unapproved work\n');
  git(ext.wt, 'add', 'extra.txt');
  git(ext.wt, 'commit', '-qm', 'moved tip');
  const before = git(fx.MAIN, 'rev-parse', 'HEAD');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /branch tip differs from the recorded landing/);
  assert.equal(git(fx.MAIN, 'rev-parse', 'HEAD'), before);
  assert.ok(fs.existsSync(ext.wt));
});

test('multi-repo finish: a run-branch conflict also preflights before EXT is merged', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  write(fx.MAIN, 'src/a.txt', 'conflict\n');
  git(fx.MAIN, 'add', '.');
  git(fx.MAIN, 'commit', '-qm', 'run conflict');
  const before = [git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')];
  const events = fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.ok(op.error.includes(fx.MAIN));
  assert.deepEqual([git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')], before);
  assert.equal(fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8'), events);
});

for (const choice of ['merge', 'pr']) {
  test(`multi-repo finish: ${choice} refusal precedes combined verification ledger writes`, () => {
    const fx = makeFixture();
    const ext = addFinishLocus(fx);
    walkToGate(fx);
    if (choice === 'merge') git(ext.main, 'checkout', '-qb', 'other');
    const events = fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8');
    const state = fs.readFileSync(fx.statePath, 'utf8');
    const op = fx.step({ choice, verify: 'pass' });
    assert.equal(op.ask, 'dispatch-error');
    assert.ok(op.error.includes(ext.main));
    assert.equal(fs.readFileSync(path.join(fx.bundleDir, 'events.jsonl'), 'utf8'), events);
    assert.equal(fs.readFileSync(fx.statePath, 'utf8'), state);
  });
}

test('multi-repo finish: a surviving EXT tip with an absent clean worktree can land and retire', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'worktree', 'remove', ext.wt);
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assertAncestor(ext.main, ext.tip);
  assertLocusRemoved(ext);
});

test('multi-repo finish: replay before EXT intent recovers the landing, not a later HEAD', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'merge', '--no-ff', '--no-edit', '-m', 'original external landing', ext.tip);
  const landing = git(ext.main, 'rev-parse', 'HEAD');
  write(ext.main, 'later.txt', 'unrelated later work\n');
  git(ext.main, 'add', 'later.txt');
  git(ext.main, 'commit', '-qm', 'after the crash');
  const later = git(ext.main, 'rev-parse', 'HEAD');
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assert.equal(git(ext.main, 'rev-parse', 'HEAD'), later);
  const intent = readEvents(fx.bundleDir).find((e) => e.type === 'locus_finish_intent');
  assert.equal(intent.merge_sha, landing);
});

// Brief D regressions: real repositories, splitting preflight/merge only to inject races.
test('F1: containing non-base checkout is not a landing and cannot retire EXT', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'checkout', '-qb', 'other', ext.tip);
  const before = [git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'main')];
  assert.equal(fx.step().loci[0].landed, false);
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /merge target mismatch/);
  assert.deepEqual([git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'main')], before);
  assert.equal(git(ext.main, 'rev-parse', ext.branch), ext.tip);
  assert.ok(fs.existsSync(ext.wt));
});

test('F1: replay recovers the base landing even with a different containing HEAD', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'merge', '--no-ff', '--no-edit', '-m', 'base landing', ext.tip);
  const landing = git(ext.main, 'rev-parse', 'HEAD');
  git(ext.main, 'checkout', '-qb', 'other', `${ext.tip}^`);
  git(ext.main, 'merge', '--no-ff', '--no-edit', '-m', 'other landing', ext.tip);
  const other = git(ext.main, 'rev-parse', 'HEAD');
  assert.notEqual(other, landing);
  assert.equal(fx.step({ choice: 'merge' }).reason, 'archived');
  assert.equal(git(ext.main, 'rev-parse', 'HEAD'), other);
  assert.equal(readEvents(fx.bundleDir).find((e) => e.type === 'locus_finish_intent').merge_sha, landing);
});

test('F2: sole dirty run keeps legacy merge-then-failed-removal handling', () => {
  const fx = makeFixture({ state: { worktree_disposition: 'active' } });
  walkToGate(fx);
  const tip = git(fx.WT, 'rev-parse', 'HEAD');
  write(fx.WT, 'untracked.txt', 'preserved dirty run\n');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /worktree removal failed/i);
  assertAncestor(fx.MAIN, tip);
  assert.equal(readState(fx.statePath).worktree_disposition, 'active');
  assert.ok(fs.existsSync(fx.WT));
  assert.equal(fs.readFileSync(path.join(fx.WT, 'untracked.txt'), 'utf8'), 'preserved dirty run\n');
});

test('F2: multi-locus preflight leaves run dirt to legacy teardown', () => {
  const fx = makeFixture({ state: { worktree_disposition: 'active' } });
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  const tip = git(fx.WT, 'rev-parse', 'HEAD');
  write(fx.WT, 'untracked.txt', 'dirty run\n');
  const op = fx.step({ choice: 'merge' });
  assert.match(op.error, /worktree removal failed/i);
  assertAncestor(fx.MAIN, tip);
  assertAncestor(ext.main, ext.tip);
  assertLocusRemoved(ext);
  assert.equal(readState(fx.statePath).worktree_disposition, 'active');
});

for (const choice of ['merge', 'discard']) {
  test(`failed ${choice} teardown retains branch_finish and replays after manual removal`, () => {
    const fx = makeFixture({ state: { worktree_disposition: 'active' } });
    const gate = walkToGate(fx);
    const pending = readState(fx.statePath).pending_gate;
    git(fx.MAIN, 'worktree', 'lock', fx.WT);

    const failed = fx.step({ choice });
    assert.equal(failed.ask, 'dispatch-error');
    assert.match(failed.error, /worktree removal failed/);
    assert.equal(readState(fx.statePath).worktree_disposition, 'active');
    assert.deepEqual(readState(fx.statePath).pending_gate, pending);
    const retirements = (events) => events.filter((e) => ['branch_finish_intent', 'branch_finish'].includes(e.type));
    const recorded = retirements(readEvents(fx.bundleDir));
    assert.deepEqual(recorded.map((e) => [e.type, e.note, e.branch_tip]), [
      ['branch_finish_intent', choice, gate.head], ['branch_finish', choice, gate.head],
    ]);
    const committedEvents = git(fx.MAIN, 'show', `HEAD:${path.relative(fx.MAIN, fx.bundleDir)}/events.jsonl`);
    assert.deepEqual(retirements(committedEvents.split('\n').map((line) => JSON.parse(line))), recorded);
    assert.equal(fx.step().gate, 'branch_finish');

    git(fx.MAIN, 'worktree', 'unlock', fx.WT);
    fs.rmSync(fx.WT, { recursive: true }); // operator removed the checkout, leaving the git admin entry
    const replayGate = fx.step();
    assert.equal(replayGate.gate, 'branch_finish');
    assert.equal(replayGate.head, gate.head);
    assert.equal(replayGate.wt_missing, true);
    assert.equal(fx.step({ choice }).reason, 'archived');
    const retired = readState(fx.statePath);
    assert.equal(retired.worktree_disposition, 'removed_after_merge');
    assert.equal(retired.pending_gate, null);
    assert.ok(!git(fx.MAIN, 'worktree', 'list', '--porcelain').includes(fx.WT));
    assert.deepEqual(retirements(readEvents(fx.bundleDir)), recorded, 'the replay does not duplicate audit events');
  });
}

for (const choice of ['merge', 'discard']) {
  test(`bare finish recovers an older cleared gate after recorded ${choice} and manual removal`, () => {
    const fx = makeFixture({ state: { worktree_disposition: 'active' } });
    const gate = walkToGate(fx);
    git(fx.MAIN, 'worktree', 'lock', fx.WT);
    assert.match(fx.step({ choice }).error, /worktree removal failed/);
    writeState(fx.statePath, { ...readState(fx.statePath), pending_gate: null }); // state left by older finish-step
    git(fx.MAIN, 'worktree', 'unlock', fx.WT);
    git(fx.MAIN, 'worktree', 'remove', fx.WT);
    git(fx.MAIN, 'branch', choice === 'discard' ? '-D' : '-d', 'masterplan/t24');

    const replay = fx.step();
    assert.equal(replay.gate, 'branch_finish');
    assert.equal(replay.head, gate.head, 'the head comes from the durable retirement record');
    assert.equal(replay.wt_missing, true);
    assert.equal(readState(fx.statePath).pending_gate.id, 'branch_finish');
    assert.equal(fx.step({ choice }).reason, 'archived');
  });
}

test('F3: EXT tip moved after preflight is refused before its merge', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  const verified = preflightFinishLoci([ext], []);
  assert.notEqual(typeof verified, 'string');
  write(ext.wt, 'extra.txt', 'unverified commit\n');
  git(ext.wt, 'add', '.');
  git(ext.wt, 'commit', '-qm', 'advanced after preflight');
  const before = git(ext.main, 'rev-parse', 'HEAD');
  const events = [];
  const error = finishOtherLoci({ choice: 'merge' }, [ext], [], (e) => events.push(e), verified);
  assert.equal(typeof error, 'string');
  assert.ok(error.includes(ext.main), error);
  assert.match(error, /tip.*(?:moved|changed).*preflight/i);
  assert.equal(git(ext.main, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(events, []);
  assert.ok(fs.existsSync(ext.wt));
});

test('F4: unavailable EXT stays in gate and status and refuses pr', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'worktree', 'remove', ext.wt);
  git(ext.main, 'branch', '-D', ext.branch);
  const gate = fx.step();
  assert.equal(gate.loci.length, 1);
  assert.equal(gate.loci[0].main, ext.main);
  assert.equal(gate.loci[0].unavailable, true);
  assert.match(gate.loci[0].reason, /branch tip.*(?:unavailable|resolved)/);
  const status = JSON.parse(execFileSync(process.execPath, [path.resolve('bin/masterplan.mjs'),
    'finish-status', `--state=${fx.statePath}`], { encoding: 'utf8' }));
  assert.deepEqual(status.loci, gate.loci);
  const events = readEvents(fx.bundleDir);
  const op = fx.step({ choice: 'pr' });
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /unavailable/);
  assert.ok(op.error.includes(ext.main), op.error);
  assert.equal(readState(fx.statePath).pending_gate.id, 'branch_finish');
  assert.deepEqual(readEvents(fx.bundleDir), events);
});

for (const choice of ['keep', 'discard']) test(`F4: ${choice} records an unavailable EXT`, () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  git(ext.main, 'worktree', 'remove', ext.wt);
  git(ext.main, 'branch', '-D', ext.branch);
  assert.equal(fx.step({ choice }).reason, 'archived');
  const event = readEvents(fx.bundleDir).find((e) => e.type === 'locus_finish');
  assert.equal(event.main, ext.main);
  assert.equal(event.note, choice);
  assert.equal(event.branch_tip, null);
  assert.equal(event.unavailable, true);
  assert.match(event.reason, /branch tip/);
});

function beginOperatorMerge(ext) {
  write(ext.main, 'operator.txt', 'operator seed\n');
  git(ext.main, 'add', 'operator.txt');
  git(ext.main, 'commit', '-qm', 'operator seed');
  git(ext.main, 'checkout', '-qb', 'operator');
  write(ext.main, 'operator.txt', 'operator branch\n');
  git(ext.main, 'commit', '-qam', 'operator branch');
  git(ext.main, 'checkout', 'main');
  write(ext.main, 'operator.txt', 'operator base\n');
  git(ext.main, 'commit', '-qam', 'operator base');
  assert.throws(() => git(ext.main, 'merge', 'operator'));
  const marker = path.join(ext.main, '.git', 'MERGE_HEAD');
  return { marker, mergeHead: fs.readFileSync(marker, 'utf8') };
}

test('F5: operator merge in EXT is refused and its MERGE_HEAD survives', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  const { marker, mergeHead } = beginOperatorMerge(ext);
  const before = git(fx.MAIN, 'rev-parse', 'HEAD');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.equal(fs.readFileSync(marker, 'utf8'), mergeHead);
  assert.match(op.error, /MERGE_HEAD/);
  assert.equal(git(fx.MAIN, 'rev-parse', 'HEAD'), before);
});

for (const marker of ['rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']) {
  test(`F5: preflight refuses EXT operation marker ${marker}`, () => {
    const fx = makeFixture();
    const ext = addFinishLocus(fx);
    walkToGate(fx);
    const target = path.join(ext.main, '.git', marker);
    if (marker.startsWith('rebase-')) fs.mkdirSync(target);
    else fs.writeFileSync(target, `${ext.tip}\n`);
    const before = git(fx.MAIN, 'rev-parse', 'HEAD');
    const op = fx.step({ choice: 'merge' });
    assert.equal(op.ask, 'dispatch-error');
    assert.ok(op.error.includes(marker), op.error);
    assert.ok(fs.existsSync(target));
    assert.equal(git(fx.MAIN, 'rev-parse', 'HEAD'), before);
  });
}

for (const dirt of ['tracked', 'staged', 'untracked']) test(`F5: overlapping ${dirt} EXT main dirt is refused before either merge`, () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  const rel = dirt === 'untracked' ? 'new.txt' : 'a.txt';
  if (dirt === 'untracked') {
    write(ext.wt, rel, 'branch file\n');
    git(ext.wt, 'add', rel);
    git(ext.wt, 'commit', '-qm', 'branch adds file');
  }
  write(ext.main, rel, 'operator dirty bytes\n');
  if (dirt === 'staged') {
    git(ext.main, 'add', rel);
    // Include index dirt even when the worktree bytes match HEAD.
    write(ext.main, rel, 'seed\n');
  }
  const bytes = fs.readFileSync(path.join(ext.main, rel), 'utf8');
  const status = git(ext.main, 'status', '--porcelain');
  const heads = [git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')];
  const events = readEvents(fx.bundleDir);
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /uncommitted changes.*merge paths/);
  assert.ok(op.error.includes(rel), op.error);
  assert.deepEqual([git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')], heads);
  assert.deepEqual(readEvents(fx.bundleDir), events);
  assert.equal(fs.readFileSync(path.join(ext.main, rel), 'utf8'), bytes);
  assert.equal(git(ext.main, 'status', '--porcelain'), status);
});

test('F5: an ignored EXT main file at a path the merge adds is refused and keeps its bytes', () => {
  // git merge treats ignored files as expendable and would overwrite them.
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  walkToGate(fx);
  fs.appendFileSync(path.join(ext.main, '.git', 'info', 'exclude'), 'new.txt\n');
  write(ext.wt, 'new.txt', 'branch file\n');
  git(ext.wt, 'add', '-f', 'new.txt');
  git(ext.wt, 'commit', '-qm', 'branch adds an ignored path');
  write(ext.main, 'new.txt', 'operator ignored bytes\n');
  const heads = [git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')];
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.ask, 'dispatch-error');
  assert.match(op.error, /uncommitted changes.*merge paths/);
  assert.ok(op.error.includes('new.txt'), op.error);
  assert.deepEqual([git(fx.MAIN, 'rev-parse', 'HEAD'), git(ext.main, 'rev-parse', 'HEAD')], heads);
  assert.equal(fs.readFileSync(path.join(ext.main, 'new.txt'), 'utf8'), 'operator ignored bytes\n');
});

test('F5: only a merge of this tip is owned by finish; an operator merge that appears later is not', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  assert.equal(ownsMergeInProgress(ext.main, ext.tip), false, 'no merge in progress');
  const { marker, mergeHead } = beginOperatorMerge(ext);
  assert.equal(ownsMergeInProgress(ext.main, ext.tip), false, 'operator merge of another commit');
  assert.equal(fs.readFileSync(marker, 'utf8'), mergeHead);
  fs.writeFileSync(marker, `${ext.tip}\n`);
  assert.equal(ownsMergeInProgress(ext.main, ext.tip), true, 'a merge of the preflighted tip');
});

for (const tracked of [false, true]) test(`F5: unrelated ${tracked ? 'tracked' : 'untracked'} EXT main dirt survives a successful merge`, () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx, { files: tracked ? { 'unrelated.txt': 'original\n' } : {} });
  walkToGate(fx);
  write(ext.main, 'unrelated.txt', 'operator dirty bytes\n');
  const op = fx.step({ choice: 'merge' });
  assert.equal(op.reason, 'archived', JSON.stringify(op));
  assertAncestor(ext.main, ext.tip);
  assert.equal(fs.readFileSync(path.join(ext.main, 'unrelated.txt'), 'utf8'), 'operator dirty bytes\n');
  assert.equal(git(ext.main, 'status', '--porcelain'), tracked ? 'M unrelated.txt' : '?? unrelated.txt');
});

test('F5: merge failure never aborts an operator merge started after preflight', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  const verified = preflightFinishLoci([ext], []);
  assert.notEqual(typeof verified, 'string');
  const { marker, mergeHead } = beginOperatorMerge(ext);
  const before = git(ext.main, 'rev-parse', 'HEAD');
  const events = [];
  const error = finishOtherLoci({ choice: 'merge' }, [ext], [], (e) => events.push(e), verified);
  assert.equal(typeof error, 'string');
  assert.equal(fs.readFileSync(marker, 'utf8'), mergeHead);
  assert.equal(git(ext.main, 'rev-parse', 'HEAD'), before);
  assert.ok(fs.existsSync(ext.wt));
  assert.deepEqual(events, []);
});

test('F5: a conflict created by this finish merge is still aborted', () => {
  const fx = makeFixture();
  const ext = addFinishLocus(fx);
  const verified = preflightFinishLoci([ext], []);
  assert.notEqual(typeof verified, 'string');
  write(ext.main, 'a.txt', 'conflicting change after preflight\n');
  git(ext.main, 'commit', '-qam', 'concurrent base commit');
  const before = git(ext.main, 'rev-parse', 'HEAD');
  const events = [];
  const error = finishOtherLoci({ choice: 'merge' }, [ext], [], (e) => events.push(e), verified);
  assert.match(error, /merge.*failed/);
  assert.equal(fs.existsSync(path.join(ext.main, '.git', 'MERGE_HEAD')), false);
  assert.equal(git(ext.main, 'rev-parse', 'HEAD'), before);
  assert.equal(git(ext.main, 'status', '--porcelain'), '');
  assert.ok(fs.existsSync(ext.wt));
  assert.deepEqual(events, []);
});
