// test/same-wave-loci.test.mjs — known issue 3: same-wave disjointness equates relative and
// absolute spellings of one file once a repository root is known.
//
// lib/declared-scope.mjs stays purely lexical (test/declared-scope.test.mjs). The overlap
// checks (checkWaveDisjoint / prepareWave / validatePlanIndex / mergePlanFragments /
// analyzePlanSerialization, and the CLI verbs over them) canonicalize each task's files once
// through multi-repo resolution for comparison only and report the declarations as written.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkWaveDisjoint, prepareWave, buildWaveLaunchContext } from '../lib/wave.mjs';
import { validatePlanIndex, mergePlanFragments, analyzePlanSerialization } from '../lib/plan-merge.mjs';
import { canonicalizeScopePaths, resolveFileLocus, resolveComparisonLoci } from '../lib/dispatch/multi-repo.mjs';
import { pathWithinDeclaredScope, declarationsOverlap } from '../lib/declared-scope.mjs';
import { widenActiveScope } from '../lib/scope-authorization.mjs';
import { serializeState, parseState } from '../lib/bundle.mjs';
import { runGit } from './helpers/git-env.mjs';

const BIN = fileURLToPath(new URL('../bin/masterplan.mjs', import.meta.url));
const TMPDIRS = [];
after(() => {
  for (const d of TMPDIRS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});

// MAIN with src/a.txt, the run worktree MAIN/.worktrees/s, and an umbrella sibling checkout MAIN/sib.
function repoFixture() {
  const MAIN = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mp-loci-')));
  TMPDIRS.push(MAIN);
  const commit = (dir) => {
    runGit(dir, ['init', '-q', '-b', 'main']);
    runGit(dir, ['add', '-A']);
    runGit(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'init']);
  };
  fs.mkdirSync(path.join(MAIN, 'sib'), { recursive: true });
  fs.writeFileSync(path.join(MAIN, 'sib', 'a.txt'), 'sib a\n');
  fs.writeFileSync(path.join(MAIN, 'sib', 'b.txt'), 'sib b\n');
  commit(path.join(MAIN, 'sib'));
  fs.mkdirSync(path.join(MAIN, 'src'), { recursive: true });
  fs.writeFileSync(path.join(MAIN, 'src', 'a.txt'), 'a\n');
  fs.writeFileSync(path.join(MAIN, 'src', 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(MAIN, '.gitignore'), 'sib/\n.worktrees/\n');
  commit(MAIN);
  const WT = path.join(MAIN, '.worktrees', 's');
  runGit(MAIN, ['worktree', 'add', '-q', WT, '-b', 'masterplan/s']);
  return { MAIN, WT, slug: 's', loci: { mainRoot: MAIN, worktree: WT, slug: 's' } };
}

const fx = repoFixture();
const rel = 'src/a.txt';
const mainAbs = path.join(fx.MAIN, rel);
const wtAbs = path.join(fx.WT, rel);

// ---- canonicalization edge cases ----

test('repo-root directory declarations canonicalize to the relative root, not /', () => {
  const ctx = { ...fx.loci };
  assert.deepEqual(canonicalizeScopePaths([`${fx.MAIN}/`, `${fx.WT}/`], ctx), ['./', './']);
  assert.equal(declarationsOverlap('./', rel), true);
  assert.equal(pathWithinDeclaredScope(rel, ['./']), true);
});

test('relative paths are normalized before sibling-prefix detection', () => {
  assert.deepEqual(canonicalizeScopePaths(['.\\sib\\a.txt', 'sib/../src/a.txt', './src/./a.txt'], fx.loci),
    ['sib/a.txt', 'src/a.txt', 'src/a.txt']);
  assert.equal(resolveFileLocus('sib/../src/a.txt', fx.loci).siblingName, null);
  assert.equal(resolveFileLocus('.\\sib\\a.txt', fx.loci).siblingName, 'sib');
});

test('a MAIN reached through a symlink is recognized while loc.repo stays logical', () => {
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mp-loci-link-')), 'main');
  TMPDIRS.push(path.dirname(link));
  fs.symlinkSync(fx.MAIN, link);
  const opts = { mainRoot: link, worktree: path.join(link, '.worktrees', 's'), slug: 's' };
  for (const file of [path.join(link, rel), mainAbs]) {
    const loc = resolveFileLocus(file, opts);
    assert.equal(loc.repo, opts.worktree, 'loc.repo must stay the logical worktree');
    assert.equal(loc.siblingName, null);
    assert.equal(loc.rel, rel);
  }
  assert.deepEqual(canonicalizeScopePaths([path.join(link, rel), mainAbs], opts), [rel, rel]);

  // Umbrella siblings reached through a symlinked MAIN also keep their relative namespace and collide.
  const linkSibAbs = path.join(link, 'sib/a.txt');
  const physSibAbs = path.join(fx.MAIN, 'sib/a.txt');
  for (const file of [linkSibAbs, physSibAbs, 'sib/a.txt']) {
    const loc = resolveFileLocus(file, opts);
    assert.equal(loc.siblingName, 'sib');
    assert.equal(loc.siblingMain, path.join(link, 'sib'));
    assert.equal(loc.rel, 'a.txt');
  }
  assert.deepEqual(canonicalizeScopePaths([linkSibAbs, physSibAbs, 'sib/a.txt'], opts),
    ['sib/a.txt', 'sib/a.txt', 'sib/a.txt']);
  assert.deepEqual(
    checkWaveDisjoint([{ id: 1, files: ['sib/a.txt'] }, { id: 2, files: [linkSibAbs] }], { loci: opts }),
    { ok: false, conflicts: [{ a: 1, b: 2, shared: ['sib/a.txt', linkSibAbs] }] }
  );
});

test('resolveComparisonLoci accepts { loci } or root fields and returns null without a root', () => {
  assert.equal(resolveComparisonLoci({}), null);
  assert.equal(resolveComparisonLoci(), null);
  assert.deepEqual(resolveComparisonLoci({ loci: fx.loci }), fx.loci);
  assert.deepEqual(resolveComparisonLoci({ repoRoot: fx.MAIN, slug: 's' }), fx.loci);
  assert.deepEqual(resolveComparisonLoci({ mainRoot: fx.MAIN }), { mainRoot: fx.MAIN, worktree: fx.MAIN, slug: '' });
});

// ---- checkWaveDisjoint / prepareWave ----

for (const [label, abs] of [['MAIN', mainAbs], ['worktree', wtAbs], ['repo-root directory', `${fx.MAIN}/`],
  ['worktree-root directory', `${fx.WT}/`]]) {
  test(`checkWaveDisjoint rejects a relative path against its absolute ${label} spelling`, () => {
    const tasks = [{ id: 1, files: [rel] }, { id: 2, files: [abs] }];
    assert.deepEqual(checkWaveDisjoint(tasks, { loci: fx.loci }),
      { ok: false, conflicts: [{ a: 1, b: 2, shared: [rel, abs] }] });
    // Without a repository root the comparison stays lexical.
    assert.equal(checkWaveDisjoint(tasks).ok, true);
  });
}

test('checkWaveDisjoint allows non-overlapping absolute and relative paths and disjoint sibling paths', () => {
  const ok = checkWaveDisjoint([
    { id: 1, files: [rel, 'sib/a.txt'] },
    { id: 2, files: [path.join(fx.MAIN, 'src/b.txt'), path.join(fx.MAIN, 'sib/b.txt')] },
  ], { loci: fx.loci });
  assert.deepEqual(ok, { ok: true, conflicts: [] });
  const clash = checkWaveDisjoint([{ id: 1, files: ['sib/a.txt'] }, { id: 2, files: [path.join(fx.MAIN, 'sib/a.txt')] }],
    { loci: fx.loci });
  assert.equal(clash.ok, false);
});

const waveState = (files2) => ({
  slug: 's', worktree: fx.WT,
  tasks: [
    { id: 1, wave: 0, status: 'pending', files: [rel] },
    { id: 2, wave: 0, status: 'pending', files: files2 },
  ],
});
const wavePlan = (files2) => ({ schema_version: '6.0', tasks: [
  { id: 1, description: 'one', files: [rel], verify_commands: [], codex: null },
  { id: 2, description: 'two', files: files2, verify_commands: [], codex: null },
] });

test('prepareWave rejects a same-wave relative/absolute collision and names both spellings', () => {
  assert.throws(() => prepareWave(waveState([mainAbs]), wavePlan([mainAbs]), 0, {}, {}, undefined, undefined,
    { loci: fx.loci }), (err) => err.message.includes(`share [${rel}, ${mainAbs}]`));
  assert.doesNotThrow(() => prepareWave(waveState([mainAbs]), wavePlan([mainAbs]), 0, {}, {}));
});

test('prepareWave comparison loci never rewrite tasks[].files, scope or handoff keys', () => {
  const other = path.join(fx.MAIN, 'src/b.txt');
  const inputs = { runId: 'r', head: 'h', dirtyDigest: '', policyVersion: '', workerVersion: '' };
  const plain = prepareWave(waveState([other]), wavePlan([other]), 0, {}, {}, undefined, inputs);
  const withLoci = prepareWave(waveState([other]), wavePlan([other]), 0, {}, {}, undefined, inputs, { loci: fx.loci });
  assert.deepEqual(withLoci, plain);
  assert.deepEqual(withLoci.tasks[1].files, [other]);
  assert.deepEqual(withLoci.scope, [rel, other]);
});

test('buildWaveLaunchContext derives MAIN first and rejects the collision', () => {
  const bundleDir = path.join(fx.MAIN, 'docs', 'masterplan', 's-launch');
  fs.mkdirSync(bundleDir, { recursive: true });
  const planIndexPath = path.join(bundleDir, 'plan.index.json');
  fs.writeFileSync(planIndexPath, JSON.stringify(wavePlan([wtAbs])));
  assert.throws(() => buildWaveLaunchContext({ state: waveState([wtAbs]), planIndexPath, wave: 0 }), /collide on shared file/);
  fs.writeFileSync(planIndexPath, JSON.stringify(wavePlan([path.join(fx.WT, 'src/b.txt')])));
  const ctx = buildWaveLaunchContext({ state: waveState([path.join(fx.WT, 'src/b.txt')]), planIndexPath, wave: 0 });
  assert.equal(ctx.MAIN, fx.MAIN);
});

// ---- plan-merge ----

const indexTask = (id, wave, files) => ({ id, description: `task ${id}`, wave, files, verify_commands: [], codex: null });

test('validatePlanIndex rejects a same-wave relative/absolute collision only with loci', () => {
  const index = { schema_version: '6.0', tasks: [indexTask(1, 0, [rel]), indexTask(2, 0, [wtAbs]), indexTask(3, 0, ['src/b.txt'])] };
  const errors = validatePlanIndex(index, { loci: fx.loci });
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], new RegExp(`tasks 1 and 2 share file\\(s\\) ${wtAbs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, src/a\\.txt`));
  assert.deepEqual(validatePlanIndex(index), []);
  // Different waves stay valid.
  assert.deepEqual(validatePlanIndex({ tasks: [indexTask(1, 0, [rel]), indexTask(2, 1, [mainAbs])] }, { loci: fx.loci }), []);
});

test('mergePlanFragments layers relative and absolute spellings into separate waves, files as written', () => {
  const fragments = [{ key: 'f', tasks: [
    { key: 'a', description: 'a', files: [rel] },
    { key: 'b', description: 'b', files: [mainAbs] },
    { key: 'c', description: 'c', files: [path.join(fx.MAIN, 'src/b.txt')] },
  ] }];
  const merged = mergePlanFragments(fragments, { loci: fx.loci });
  assert.deepEqual(merged.tasks.map((t) => [t.files, t.wave]), [[[rel], 0], [[mainAbs], 1], [[path.join(fx.MAIN, 'src/b.txt')], 0]]);
  assert.deepEqual(validatePlanIndex(merged, { loci: fx.loci }), []);
  assert.deepEqual(mergePlanFragments(fragments).tasks.map((t) => t.wave), [0, 0, 0]);
});

test('analyzePlanSerialization sees a shared file across spellings and canonicalizes each declaration once', () => {
  const kbuildAbs = path.join(fx.MAIN, 'src/Kbuild');
  const tasks = [
    { id: 1, files: ['src/1.c', 'src/Kbuild'] },
    { id: 2, files: [path.join(fx.MAIN, 'src/2.c'), kbuildAbs] },
    { id: 3, files: ['src/3.c', './src/Kbuild'] },
    { id: 4, files: [path.join(fx.WT, 'src/4.c'), path.join(fx.WT, 'src/Kbuild')] },
  ];
  const snapshot = JSON.stringify(tasks);
  let gitCalls = 0;
  const counting = { ...fx.loci, runGit: (dir, args) => {
    gitCalls += 1;
    return runGit(dir, args);
  } };
  const warnings = analyzePlanSerialization(tasks, { loci: counting });
  assert.equal(JSON.stringify(tasks), snapshot, 'input tasks must not be mutated');
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.equal(warnings[0].file, 'src/Kbuild', 'the warning names the declaration as first written');
  assert.equal(warnings[0].task_count, 4);
  assert.equal(warnings[0].actual_waves, 4);
  // Two absolute MAIN declarations each need one rev-parse; worktree paths resolve lexically.
  // A per-sample re-canonicalization would multiply this by the candidate count.
  assert.equal(gitCalls, 2);
  assert.deepEqual(analyzePlanSerialization(tasks), [], 'lexically the spellings split into two 2-wave chains');
});

// ---- scope authorization ----

test('a repo-root declaration authorizes relative paths under the repository', () => {
  const ctx = { ...fx.loci };
  const frozen = canonicalizeScopePaths([`${fx.MAIN}/`], ctx);
  assert.equal(pathWithinDeclaredScope(rel, frozen), true);
  assert.equal(pathWithinDeclaredScope('../outside.txt', frozen), false);
  const state = { slug: 's', worktree: fx.WT,
    tasks: [{ id: 1, wave: 0, status: 'pending', files: [rel, 'docs/x.md'] }],
    active_run: { wave: 0, scope: [`${fx.MAIN}/`] } };
  assert.equal(widenActiveScope(state, ctx, 'reason'), null, 'nothing to widen: the repo root already covers both files');
});

// ---- CLI ----

function mp(args) {
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? 'mp-loci-test-session',
    PI_CODING_AGENT: undefined };
  try {
    return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
  } catch (e) {
    return { status: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

function cliBundle(name, phase, tasks, planTasks) {
  const dir = path.join(fx.MAIN, 'docs', 'masterplan', name);
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'state.yml');
  fs.writeFileSync(statePath, serializeState({ schema_version: '6.0', slug: 's', worktree: fx.WT,
    pending_gate: null, active_run: null, phase, tasks }));
  const planIndexPath = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIndexPath, JSON.stringify({ schema_version: '6.0', tasks: planTasks }));
  return { statePath, planIndexPath };
}

test('mp validate-plan-index rejects a same-wave relative/absolute collision', () => {
  const { planIndexPath } = cliBundle('cli-validate', 'plan', [], [indexTask(1, 0, [rel]), indexTask(2, 0, [mainAbs])]);
  const r = mp(['validate-plan-index', `--plan-index=${planIndexPath}`]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /tasks 1 and 2 share file\(s\)/);
  fs.writeFileSync(planIndexPath, JSON.stringify({ schema_version: '6.0',
    tasks: [indexTask(1, 0, [rel]), indexTask(2, 0, [path.join(fx.MAIN, 'src/b.txt')])] }));
  assert.equal(mp(['validate-plan-index', `--plan-index=${planIndexPath}`]).status, 0);
});

test('mp load-plan refuses a same-wave relative/absolute collision before materializing', () => {
  const { statePath, planIndexPath } = cliBundle('cli-load', 'plan', [], [indexTask(1, 0, [rel]), indexTask(2, 0, [wtAbs])]);
  const r = mp(['load-plan', `--state=${statePath}`, `--plan-index=${planIndexPath}`]);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /share file\(s\)/);
  assert.deepEqual(parseState(fs.readFileSync(statePath, 'utf8')).tasks ?? [], []);
});

test('mp prepare-wave refuses a same-wave relative/absolute collision', () => {
  const { statePath, planIndexPath } = cliBundle('cli-prepare', 'execute',
    [{ id: 1, status: 'pending', wave: 0, files: [rel] }, { id: 2, status: 'pending', wave: 0, files: [mainAbs] }],
    [indexTask(1, 0, [rel]), indexTask(2, 0, [mainAbs])]);
  const r = mp(['prepare-wave', `--state=${statePath}`, `--plan-index=${planIndexPath}`, '--wave=0']);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /collide on shared file/);
});

test('mp merge-plan-fragments layers the spellings into separate waves', () => {
  const dir = path.join(fx.MAIN, 'docs', 'masterplan', 'cli-merge');
  fs.mkdirSync(dir, { recursive: true });
  const fragmentsPath = path.join(dir, 'fragments.json');
  fs.writeFileSync(fragmentsPath, JSON.stringify([{ key: 'f', tasks: [
    { key: 'a', description: 'a', files: [rel] }, { key: 'b', description: 'b', files: [mainAbs] }] }]));
  const out = path.join(dir, 'plan.index.json');
  const r = mp(['merge-plan-fragments', `--fragments=${fragmentsPath}`, `--out=${out}`, '--generated-at=2026-12-07T00:00:00Z']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')).tasks.map((t) => [t.files, t.wave]), [[[rel], 0], [[mainAbs], 1]]);
});
