// test/bin-masterplan.test.mjs — the L1 deterministic adapter's CLI contract (build step 2).
// Unit-tests the two exported helpers directly; integration-tests every subcommand by spawning the
// real CLI over temp bundles (the contract the markdown shell depends on). bin is fs-only: no git
// here. Results land on stdout; errors exit non-zero with a stderr hint.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatBanner, applyPlanIndex, readPluginVersion, shouldSuppressWorkflow, KNOWN_FLAGS, isKnownFlag } from '../bin/masterplan.mjs';
import { serializeState, parseState, CURRENT_SCHEMA_VERSION } from '../lib/bundle.mjs';
import { liveCheckDigest } from '../lib/finish.mjs';
import { captureWatchBaseline, writeWatchBaseline } from '../lib/watch-integrity.mjs';
import { createHash } from 'node:crypto';
import { composeWaveDispatchKey, captureFullWorkingDiff } from '../lib/dispatch-wave.mjs';

const BIN = fileURLToPath(new URL('../bin/masterplan.mjs', import.meta.url));
const SAMPLE = fileURLToPath(new URL('./fixtures/legacy-bundles/5.0-inflight-sample.yml', import.meta.url));

function run(args, opts = {}) {
  // Hermetic session identity (the v10.0.0 tag CI caught this): the CLI refuses an owner-less
  // verb ('no session id'), and a clean CI environment carries no CLAUDE_CODE_SESSION_ID —
  // the tests that rely on the ambient session inherit a stable default instead of the
  // developer's live session env. Explicit opts.env still wins.
  const env = {
    ...process.env,
    // Pre-migration snapshots must be cleaned up with the test, not retained in the real HOME.
    ...(args[0] === 'migrate-bundle' ? { HOME: tmpDir('mp-migrate-home-') } : {}),
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? 'mp-bin-test-hermetic-session',
    PI_CODING_AGENT: undefined, // hermetic non-pi host (the pass-4 review's finding: the pi-host
    // suppression branch routes planning serial — tests asserting non-pi behavior must not see the
    // ambient host marker; tests asserting pi-host behavior set it via opts.env, which wins).
    ...(opts.env ?? {}),
  };
  try {
    return { status: 0, stdout: execFileSync('node', [BIN, ...args], { encoding: 'utf8', ...opts, env }), stderr: '' };
  } catch (e) {
    return { status: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}
function tmpDir(prefix) {
  return mkdtempTracked(path.join(os.tmpdir(), prefix));
}
function tmpBundle(stateObj) {
  const p = path.join(tmpDir('mp-bin-'), 'state.yml');
  fs.writeFileSync(p, serializeState(stateObj));
  return p;
}
const read = (p) => parseState(fs.readFileSync(p, 'utf8'));

// §8: `mp seed` requires an overlap review bound to the current run inventory. These tests are
// about seed's OTHER behaviours, so the review is minted here from whatever `runs list` reports
// for the bundle's own repo root — the same digest the recorder recomputes.
function seedArgs(statePath, extra = []) {
  const repoRoot = seedRepoRootFor(statePath);
  const listed = run(['runs', 'list', `--repo-root=${repoRoot}`]);
  const digest = listed.status === 0 ? JSON.parse(listed.stdout).inventory_sha256 : null;
  const reviewPath = path.join(path.dirname(statePath), '..', `.overlap-${path.basename(path.dirname(statePath))}.json`);
  fs.mkdirSync(path.dirname(reviewPath), { recursive: true });
  fs.writeFileSync(reviewPath, JSON.stringify({ inventory_sha256: digest, candidates: [], action: 'proceed' }));
  return [`--repo-root=${repoRoot}`, `--overlap-review=${reviewPath}`, ...extra];
}

// A bundle path is <repo>/docs/masterplan/<slug>/state.yml; the repo root is what sits above
// the docs directory. A fixture not shaped that way falls back to the state file's directory.
function seedRepoRootFor(statePath) {
  const parts = path.resolve(statePath).split(path.sep);
  const i = parts.lastIndexOf('docs');
  return i > 0 ? parts.slice(0, i).join(path.sep) || path.sep : path.dirname(statePath);
}

// Satisfy a pre-execute gate the honest way: mint a structured receipt for the gate's CURRENT artifacts
// and record it as done so enforceGateReview lets the transition proceed — exercising the real gate-
// satisfied path, NEVER --force. The gate is fail-closed (required artifacts must exist on disk), so we
// stub spec.md / plan.md / plan.index.json if the fixture didn't create them; `ensure` never clobbers a
// file the test wrote. We learn the exact { hash, artifacts } via `gate-hash` and echo them into the
// receipt (the same --plan-md/--plan-index in `extra` go to both, so the hashes match). Asserts it landed.
function passGate(statePath, gate, extra = []) {
  const dir = path.dirname(statePath);
  const ensure = (name, content) => {
    const fp = path.join(dir, name);
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, content);
  };
  ensure('spec.md', '# spec\nstub spec for gate test\n');
  if (gate === 'plan') {
    ensure('plan.md', '# plan\nstub plan for gate test\n');
    ensure('plan.index.json', JSON.stringify({ schema_version: '6.0', tasks: [] }));
  }
  const gh = run(['gate-hash', `--state=${statePath}`, `--gate=${gate}`, ...extra]);
  assert.equal(gh.status, 0, `passGate(${gate}) gate-hash must succeed: ${gh.stderr}`);
  const { hash, artifacts } = JSON.parse(gh.stdout);
  const receiptPath = path.join(dir, `gate-${gate}-receipt.json`);
  fs.writeFileSync(
    receiptPath,
    JSON.stringify({
      gate,
      hash,
      artifacts,
      dispatch_id: 'test-dispatch',
      provider: 'test',
      model: 'test-model',
      output_tokens: 1,
      status: 'done',
      ts: '2026-01-01T00:00:00Z',
      digest: 'test findings: none blocking',
    })
  );
  const r = run([
    'record-gate-review',
    `--state=${statePath}`,
    `--gate=${gate}`,
    '--status=done',
    `--receipt=${receiptPath}`,
    ...extra,
  ]);
  assert.equal(r.status, 0, `passGate(${gate}) must record cleanly: ${r.stderr}`);
}
const v8 = (over = {}) => ({
  schema_version: '6.0', slug: 'demo', pending_gate: null, active_run: null,
  tasks: [
    { id: 1, status: 'pending', wave: 0, files: ['a.txt'] },
    { id: 2, status: 'pending', wave: 1, files: ['b.txt'] },
  ],
  ...over,
});

// ---- unit: the two exported helpers (logic is in lib; these are the bin-local formatters) ----
test('formatBanner: version + args + cwd', () => {
  assert.equal(formatBanner('1.2.3', 'doctor --fix', '/x'), "→ /masterplan v1.2.3 args: 'doctor --fix' cwd: /x");
});
test('formatBanner: no version -> vUNKNOWN; empty args -> (empty)', () => {
  assert.equal(formatBanner(null, '', '/x'), "→ /masterplan vUNKNOWN args: '(empty)' cwd: /x");
});

test('shouldSuppressWorkflow: Pi/no-workflow hosts use foreground dispatch instead of dispatch_fabric', () => {
  assert.equal(shouldSuppressWorkflow({}, {}), false);
  assert.equal(shouldSuppressWorkflow({ 'codex-suppressed': true }, {}), true);
  assert.equal(shouldSuppressWorkflow({ 'no-workflow': true }, {}), true);
  assert.equal(shouldSuppressWorkflow({}, { PI_CODING_AGENT: 'true' }), true);
  assert.equal(shouldSuppressWorkflow({}, { PI_CODING_AGENT: 'false' }), false);
});
test('readPluginVersion: CLAUDE_PLUGIN_ROOT (the loaded plugin) wins over marketplace-name-specific paths', () => {
  // regression: a registry swap under a non-canonical marketplace name (masterplan-v8 scoped deploy)
  // must still report the RUNNING version, not fall back to a stale same-named rasatpetabit clone.
  const root = tmpDir('mp-root-');
  fs.mkdirSync(path.join(root, '.claude-plugin'));
  fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), JSON.stringify({ version: '9.9.9' }));
  assert.equal(readPluginVersion('/nonexistent', { CLAUDE_PLUGIN_ROOT: root }), '9.9.9');
});
test('applyPlanIndex: sets wave+files by id; parallel_group->wave; {tasks:[]} & bare-array; unmatched untouched', () => {
  const state = { tasks: [
    { id: 1, status: 'pending', wave: null, files: [] },
    { id: 2, status: 'done', wave: null, files: [] },
    { id: 3, status: 'pending', wave: null, files: [] },
  ] };
  const r = applyPlanIndex(state, { tasks: [{ id: 1, wave: 0, files: ['a'] }, { id: 2, parallel_group: 1, files: ['b'] }] });
  assert.equal(r.tasks[0].wave, 0);
  assert.deepEqual(r.tasks[0].files, ['a']);
  assert.equal(r.tasks[1].wave, 1); // parallel_group -> wave
  assert.equal(r.tasks[2].wave, null); // unmatched task left untouched
  assert.equal(applyPlanIndex(state, [{ id: 3, wave: 5, files: ['c'] }]).tasks[2].wave, 5); // bare array
});

// ---- integration: version + host detection ----
test('version: emits the CC-2 banner (the lone CC-2/CC-3 survivor)', () => {
  const r = run(['version', '--args=doctor', '--cwd=/repo/x']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^→ \/masterplan v.+ args: 'doctor' cwd: \/repo\/x/);
});
test('detect-host: codex signal -> isCodex true; none -> false', () => {
  const yes = JSON.parse(run(['detect-host', '--agent-is-codex']).stdout);
  assert.equal(yes.isCodex, true);
  const no = JSON.parse(run(['detect-host']).stdout);
  assert.equal(no.isCodex, false);
});

// ---- integration: decide (resume controller over the wire) ----
test('decide: v8 pending tasks -> dispatch_wave (lowest wave only)', () => {
  const d = JSON.parse(run(['decide', `--state=${tmpBundle(v8())}`]).stdout);
  assert.equal(d.action, 'dispatch_wave');
  assert.equal(d.wave, 0);
  assert.deepEqual(d.tasks.map((t) => t.id), [1]);
});
test('decide: all-done -> complete; open gate -> surface_gate', () => {
  assert.equal(JSON.parse(run(['decide', `--state=${tmpBundle(v8({ tasks: [{ id: 1, status: 'done', wave: 0, files: [] }] }))}`]).stdout).action, 'complete');
  const g = JSON.parse(run(['decide', `--state=${tmpBundle(v8({ pending_gate: { id: 'plan_approval', opened_at: 't' } }))}`]).stdout);
  assert.equal(g.action, 'surface_gate');
  assert.equal(g.gate.id, 'plan_approval');
});
test('decide: legacy bundle migrates in-memory; null waves trip the guard -> exit 2 + backfill hint', () => {
  const r = run(['decide', `--state=${SAMPLE}`]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /backfill waves from plan\.index\.json/);
});

// ---- integration: migrate-bundle + backfill-waves (the on-load migrate contract) ----
test('migrate-bundle: backs up original + rewrites as v8; second run is a no-op', () => {
  const p = path.join(tmpDir('mp-mig-'), 'state.yml');
  fs.copyFileSync(SAMPLE, p);
  const r = JSON.parse(run(['migrate-bundle', `--state=${p}`]).stdout);
  assert.equal(r.migrated, true);
  assert.equal(r.from, '5.0');
  assert.ok(!fs.existsSync(`${p}.v5.0.bak`), 'no sibling backup written');
  assert.deepEqual(fs.readFileSync(r.backup), fs.readFileSync(SAMPLE));
  const migrated = read(p);
  assert.equal(migrated.schema_version, 8); // canonical v8 schema NUMBER (was string '6.0' — the doctor false-ERROR fix)
  assert.equal(typeof migrated.schema_version, 'number'); // on-disk type the doctor's validateCoreState requires
  assert.equal(JSON.parse(run(['migrate-bundle', `--state=${p}`]).stdout).migrated, false); // idempotent
});
test('seed: stamps CURRENT_SCHEMA_VERSION, so a fresh bundle is never grandfathered out of its own checks', () => {
  // Regression: bin hardcoded `schemaVersion: 8` while CURRENT_SCHEMA_VERSION was 9, so every
  // freshly-seeded bundle landed BELOW the floor that version-scoped doctor checks gate on.
  // `spec-assumptions` consequently skipped 100% of bundles — and because it degrades to SKIP
  // rather than failing, the outage was silent. Assert against the CONSTANT, never a literal,
  // so the next version bump cannot re-open this gap.
  const dir = tmpDir('mp-seedver-');
  const p = path.join(dir, 'state.yml');
  run(['seed', `--state=${p}`, '--slug=freshly-seeded', '--topic=schema version regression', ...seedArgs(p)]);
  const seeded = read(p);
  assert.equal(seeded.schema_version, CURRENT_SCHEMA_VERSION);
  assert.equal(typeof seeded.schema_version, 'number');
  assert.ok(!(seeded.schema_version < CURRENT_SCHEMA_VERSION), 'a fresh bundle must never be below the doctor feature floor');
});
test('seed: --schema-version still overrides, for the migration/test paths that need it', () => {
  const p = path.join(tmpDir('mp-seedver-ovr-'), 'state.yml');
  run(['seed', `--state=${p}`, '--slug=pinned', '--topic=pinned version', '--schema-version=8', ...seedArgs(p)]);
  assert.equal(read(p).schema_version, 8);
});
test('ISSUE H: migrate-bundle on a sub-5.0 bundle refuses + surfaces the CD-7/seed-fresh guidance over the WIRE (operator surface, not just lib)', () => {
  // The operator never calls migrate() directly — they hit `mp migrate-bundle`, whose throw->die wrapper
  // (bin :320-322) must carry the refusal GUIDANCE intact to stderr. Pins that operator-facing contract so
  // a future bin change can't silently swallow the CD-7 prohibition. Real phase-37 was schema-3; migrate()
  // throws BEFORE the backup/write (:325-327), so the original stays byte-identical (refuse, never corrupt).
  const orig = 'schema_version: 3\nslug: ancient\nphase: execution\n';
  const p = path.join(tmpDir('mp-h-'), 'state.yml');
  fs.writeFileSync(p, orig);
  const r = run(['migrate-bundle', `--state=${p}`]);
  assert.equal(r.status, 2);                              // refused, non-zero exit
  assert.match(r.stderr, /predates the supported floor/); // the deliberate R3 floor refusal
  assert.match(r.stderr, /do not hand-rewrite|CD-7/i);    // 2A: the CD-7 prohibition reaches the operator
  assert.match(r.stderr, /mp seed|seed-tasks|fresh/i);    // 2A: the seed-fresh recovery path reaches the operator
  assert.equal(fs.readFileSync(p, 'utf8'), orig);         // refused BEFORE writing — original untouched
});
test('migrated bundle: backfill-waves satisfies the guard -> decide dispatches', () => {
  const dir = tmpDir('mp-bf-');
  const p = path.join(dir, 'state.yml');
  fs.copyFileSync(SAMPLE, p);
  run(['migrate-bundle', `--state=${p}`]);
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(Array.from({ length: 32 }, (_, i) => ({ id: i + 1, wave: 0, files: [] }))));
  assert.equal(JSON.parse(run(['backfill-waves', `--state=${p}`, `--plan-index=${planIdx}`]).stdout).updated, 32);
  const d = JSON.parse(run(['decide', `--state=${p}`]).stdout);
  assert.equal(d.action, 'dispatch_wave'); // ids 28 + 32 were the only non-done tasks
  assert.equal(d.wave, 0);
});

// ---- integration: load-plan (the plan→execute seam — step 7) ----
// REGRESSION for the cutover-blocker the fresh-eyes review caught: a planned bundle that lands on
// phase=execute with tasks:[] is data loss, because decideNextAction reads the TASK LIST (not the
// phase label) — a bare `set-phase execute` would make the very next `decide` return `complete` →
// ARCHIVE the just-planned bundle. The suite was 299/299 WITH this bug present (the dogfood hand-
// seeded `tasks`), so the regression must drive the ACTUAL transition end-to-end, not a unit test.
function planIndexFixture() {
  return {
    schema_version: '6.0',
    tasks: [
      { id: 1, wave: 0, description: 'greet', files: ['src/greet.mjs'], verify_commands: ['true'], codex: null },
      { id: 2, wave: 0, description: 'farewell', files: ['src/farewell.mjs'], verify_commands: ['true'], codex: null },
      { id: 3, wave: 1, description: 'index', files: ['src/index.mjs'], verify_commands: ['true'], codex: 'ok' },
    ],
  };
}
test('load-plan: materializes tasks + advances phase→execute atomically; decide then DISPATCHES (not completes)', () => {
  const dir = tmpDir('mp-loadplan-');
  const p = path.join(dir, 'state.yml');
  // a freshly-planned bundle: phase=plan, NO tasks yet (the exact seam the dogfood hand-seeded around)
  fs.writeFileSync(p, serializeState(v8({ phase: 'plan', tasks: [] })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));

  passGate(p, 'plan');
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { loaded: 3, waves: 2, phase: 'execute' });

  const s = read(p);
  assert.equal(s.phase, 'execute');                                   // phase advanced…
  assert.deepEqual(s.tasks.map((t) => t.id), [1, 2, 3]);             // …AND tasks materialized (atomic)
  assert.deepEqual(s.tasks.map((t) => t.status), ['pending', 'pending', 'pending']);
  assert.deepEqual(s.tasks.map((t) => t.wave), [0, 0, 1]);
  assert.deepEqual(s.tasks[2].files, ['src/index.mjs']);
  // state.tasks carries ONLY {id,status,wave,files}; codex stays in plan.index.json (no drift — the
  // exact field-duplication class 3dbad7f was built to kill; prepare-wave reads codex from the index).
  assert.ok(!('codex' in s.tasks[2]), 'state.tasks must NOT duplicate the codex routing field');

  // THE regression: decide must DISPATCH the planned wave, not COMPLETE→archive it.
  const d = JSON.parse(run(['decide', `--state=${p}`]).stdout);
  assert.equal(d.action, 'dispatch_wave');
  assert.equal(d.wave, 0);

  // …and even the codex:"ok" task (wave 1) now routes by the governed CLASS, not the deleted
  // annotation heuristic — C6 removed the pre-resolved codex/inline/ask brain, so an unpinned task
  // carries the default implementer class and NO target/eligible/reason. This is the empirical proof
  // the {id,status,wave,files} field set is correct (prepare-wave sources the class from the index by id).
  const pw = JSON.parse(run(['prepare-wave', `--state=${p}`, `--plan-index=${planIdx}`, '--wave=1']).stdout);
  const t3 = pw.tasks.find((t) => t.id === 3);
  assert.equal(t3.class, 'bounded-edit');
  assert.equal(t3.target, undefined, 'no pre-resolved target (C6)');
  assert.equal(t3.eligible, undefined, 'no pre-resolved eligibility (C6)');
  assert.equal(t3.reason, undefined, 'no routing reason (C6)');
});

// ---- integration: plan.html render artifact (auto-emit at load-plan + the render-plan verb) ----
test('load-plan: also auto-emits a static plan.html (minimal bundle: no spec.md/plan.md needed)', () => {
  const dir = tmpDir('mp-loadplan-html-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({ phase: 'plan', tasks: [], slug: 'demo-run' })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));

  passGate(p, 'plan');
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 0);
  const html = fs.readFileSync(path.join(dir, 'plan.html'), 'utf8');
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.ok(html.includes('greet') && html.includes('farewell') && html.includes('index'));
  assert.ok(html.includes('badge status-pending'), 'freshly materialized tasks render as pending');
  assert.ok(html.includes('demo-run'), 'title derives from the bundle slug');
  // self-containment / headless-safety: no executable or remote-resource markup
  assert.ok(!/<(script|img|iframe|link)\b/i.test(html), 'no script/img/iframe/link tags');
});

test('load-plan: a plan.html write failure is swallowed and never fails the atomic state write', () => {
  const dir = tmpDir('mp-loadplan-htmlfail-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({ phase: 'plan', tasks: [] })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  fs.mkdirSync(path.join(dir, 'plan.html')); // EISDIR on write → forces a render/write failure

  passGate(p, 'plan');
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 0, 'load-plan must succeed despite the artifact write failure');
  assert.deepEqual(JSON.parse(r.stdout), { loaded: 3, waves: 2, phase: 'execute' });
  assert.equal(read(p).phase, 'execute'); // the state transition still landed
});

test('render-plan: writes plan.html with live status from state.tasks and leaves state.yml byte-unchanged', () => {
  const dir = tmpDir('mp-render-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({
    phase: 'execute',
    slug: 'live-run',
    tasks: [
      { id: 1, status: 'done', wave: 0, files: ['a.txt'] },
      { id: 2, status: 'failed', wave: 1, files: ['b.txt'] },
      { id: 3, status: 'in_progress', wave: 1, files: ['c.txt'] }, // not in the badge whitelist
    ],
  })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify({
    schema_version: '6.0',
    tasks: [
      { id: 1, wave: 0, description: 'first', files: ['a.txt'], verify_commands: ['true'], codex: null },
      { id: 2, wave: 1, description: 'second', files: ['b.txt'], verify_commands: ['true'], codex: null },
      { id: 3, wave: 1, description: 'third', files: ['c.txt'], verify_commands: ['true'], codex: null },
    ],
  }));
  const before = fs.readFileSync(p);

  const r = run(['render-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 0);
  const html = fs.readFileSync(path.join(dir, 'plan.html'), 'utf8');
  assert.ok(html.includes('badge status-done'), 'task 1 → done');
  assert.ok(html.includes('badge status-failed'), 'task 2 → failed');
  assert.ok(html.includes('badge status-pending'), 'task 3 unknown status → pending fallback');
  assert.ok(!html.includes('badge status-in_progress'), 'unknown status never becomes a badge class');
  assert.ok(html.includes('live-run'), 'title from slug');

  assert.deepEqual(fs.readFileSync(p), before, 'render-plan must not mutate state.yml (read-only)');
});

test('load-plan: refuses a bundle that already has tasks (no clobber of execution state)', () => {
  const dir = tmpDir('mp-loadplan2-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({ phase: 'plan' })));        // v8() ships 2 tasks
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already has 2 task/);
  assert.equal(read(p).phase, 'plan');                               // untouched — NOT advanced to execute
});
test('load-plan: refuses an invalid plan.index.json (the compensating gate for the direct mp-planner write)', () => {
  const dir = tmpDir('mp-loadplan3-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({ phase: 'plan', tasks: [] })));
  const planIdx = path.join(dir, 'plan.index.json');
  // codex:"maybe" is the exact silent-heuristic-fallthrough class validatePlanIndex rejects.
  // schema_version:'6.0' clears the v8-floor gate so this exercises the STRUCTURAL rejection, not the floor.
  fs.writeFileSync(planIdx, JSON.stringify({ schema_version: '6.0', tasks: [{ id: 1, wave: 0, description: 'x', files: [], codex: 'maybe' }] }));
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /codex must be/);
  assert.deepEqual(read(p).tasks, []);                               // nothing materialized
});
test('load-plan: refuses an un-migrated legacy bundle (no silent overwrite before backup)', () => {
  const dir = tmpDir('mp-loadplan4-');
  const p = path.join(dir, 'state.yml');
  fs.copyFileSync(SAMPLE, p);                                        // schema 5.0 — pre-v8
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /migrate-bundle/);
});
test('load-plan: refuses a pre-v8 plan.index.json (schema_version floor — mirrors the doctor + loadForWrite major<6 gate)', () => {
  const dir = tmpDir('mp-loadplan5-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({ phase: 'plan', tasks: [] })));
  const planIdx = path.join(dir, 'plan.index.json');
  // structurally fine, but a legacy schema_version — must be refused at the seam, BEFORE materializing.
  fs.writeFileSync(planIdx, JSON.stringify({ ...planIndexFixture(), schema_version: 5 }));
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /schema_version|v8 floor/);
  assert.deepEqual(read(p).tasks, []);                               // nothing materialized
  assert.equal(read(p).phase, 'plan');                               // phase untouched
});
test('set-phase: refuses --phase=execute on an empty-tasks bundle, names both seed-tasks + load-plan, honors --force', () => {
  // Even a hand-run `set-phase --phase=execute` on a freshly-planned bundle (tasks:[]) must die — it
  // would strand the bundle in the state where the next `decide` throws (refuses to finalize an unseeded
  // run). The guard names BOTH materialization remedies: `seed-tasks` (populate only) and `load-plan`
  // (populate + advance phase atomically). --force still moves the phase pointer (recovery/scripting) —
  // but the decide-layer backstop (resume.test.mjs) still refuses to finalize the resulting empty run.
  const empty = tmpBundle(v8({ phase: 'plan', tasks: [] }));
  const r = run(['set-phase', `--state=${empty}`, '--phase=execute']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refusing to enter 'execute' with 0 tasks/);
  assert.match(r.stderr, /seed-tasks/);                              // the populate-only remedy
  assert.match(r.stderr, /load-plan/);                               // the atomic populate+advance remedy
  assert.equal(read(empty).phase, 'plan');                           // untouched — NOT advanced to execute
  // --force escape: advances the phase pointer even on an empty-tasks bundle (recovery / scripting).
  const forced = tmpBundle(v8({ phase: 'plan', tasks: [] }));
  assert.equal(JSON.parse(run(['set-phase', `--state=${forced}`, '--phase=execute', '--force']).stdout).phase, 'execute');
  assert.equal(read(forced).phase, 'execute');
  // …and advancing a bundle that DOES have tasks (v8 ships 2) is still allowed without --force.
  const withTasks = tmpBundle(v8({ phase: 'plan' }));
  passGate(withTasks, 'plan');
  assert.equal(JSON.parse(run(['set-phase', `--state=${withTasks}`, '--phase=execute']).stdout).phase, 'execute');
  assert.equal(read(withTasks).phase, 'execute');
});

// ---- integration: CD-7 single-writer ops ----
test('mark-task: write updates status; decide then advances to the next wave', () => {
  const p = tmpBundle(v8());
  run(['mark-task', `--state=${p}`, '--id=1', '--status=done']);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'done');
  assert.equal(JSON.parse(run(['decide', `--state=${p}`]).stdout).wave, 1);
});

test('mark-task: --status=blocked requires --reason and attaches block_reason', () => {
  const p = tmpBundle(v8());
  // missing --reason -> refused (so a block is always diagnosable later)
  const noReason = run(['mark-task', `--state=${p}`, '--id=1', '--status=blocked']);
  assert.notEqual(noReason.status, 0, 'blocked without --reason must fail');
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'pending', 'state unchanged on refusal');
  // with --reason -> block_reason recorded
  const ok = run(['mark-task', `--state=${p}`, '--id=1', '--status=blocked', '--reason=HIL GPU offline']);
  assert.equal(ok.status, 0, ok.stderr);
  const t = read(p).tasks.find((x) => x.id === 1);
  assert.equal(t.status, 'blocked');
  assert.equal(t.block_reason, 'HIL GPU offline');
});

test('mark-task: --status=waived is refused (waived is waive-task-only)', () => {
  const p = tmpBundle(v8());
  const r = run(['mark-task', `--state=${p}`, '--id=1', '--status=waived']);
  assert.notEqual(r.status, 0, 'mark-task --status=waived must be refused');
  assert.match(r.stderr, /waive-task/);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'pending', 'state unchanged on refusal');
});

test('mark-task: --status=blocked under a live active_run requires --force (emits audit event)', () => {
  // task 1 is in-flight under an active_run whose task_id covers it
  const p = tmpBundle(v8({ active_run: { run_id: 'wf_1', task_id: '1', wave: 0, phase: 'running' } }));
  const refused = run(['mark-task', `--state=${p}`, '--id=1', '--status=blocked', '--reason=halt']);
  assert.notEqual(refused.status, 0, 'blocking an in-flight task without --force must fail');
  assert.match(refused.stderr, /active_run|--force/);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'pending', 'state unchanged on refusal');
  // --force proceeds AND emits the task_blocked_under_active_run audit event
  const eventsBefore = fs.existsSync(path.join(path.dirname(p), 'events.jsonl'))
    ? fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8').trim().split('\n').length
    : 0;
  const forced = run(['mark-task', `--state=${p}`, '--id=1', '--status=blocked', '--reason=halt', '--force']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'blocked');
  const eventsAfter = fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8').trim().split('\n');
  assert.ok(eventsAfter.length > eventsBefore, 'a task_blocked_under_active_run event was appended');
  assert.ok(eventsAfter.some((l) => l.includes('task_blocked_under_active_run')));
});

// ---- waive-task: the ONLY writer of status:'waived' (blocked-only, --reason required) ----
test('waive-task: waives a blocked task, sets waive_reason, emits task_waived event', () => {
  const p = tmpBundle(v8());
  // First block the task
  run(['mark-task', `--state=${p}`, '--id=1', '--status=blocked', '--reason=HIL GPU offline']);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'blocked');
  // Now waive it
  const r = run(['waive-task', `--state=${p}`, '--id=1', '--reason=HIL permanently decommissioned']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.waived, [1]);
  const st = read(p);
  const t = st.tasks.find((x) => x.id === 1);
  assert.equal(t.status, 'waived');
  assert.equal(t.waive_reason, 'HIL permanently decommissioned');
  assert.ok(!('block_reason' in t), 'block_reason deleted on waive');
  // event emitted
  const events = fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const waived = events.filter((e) => e.type === 'task_waived');
  assert.equal(waived.length, 1);
  assert.equal(waived[0].data.id, 1);
  assert.equal(waived[0].data.reason, 'HIL permanently decommissioned');
  assert.match(waived[0].summary, /task 1 waived/);
});

test('waive-task --all: waives every blocked task, one event each; non-blocked tasks untouched', () => {
  const p = tmpBundle(v8({ tasks: [
    { id: 1, status: 'blocked', wave: 0, files: ['a.txt'], block_reason: 'HIL down' },
    { id: 2, status: 'blocked', wave: 0, files: ['b.txt'], block_reason: 'HIL down' },
    { id: 3, status: 'pending', wave: 1, files: ['c.txt'] },
  ] }));
  const r = run(['waive-task', `--state=${p}`, '--all', '--reason=HIL permanently decommissioned']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).waived.sort((a, b) => a - b), [1, 2]);
  const st = read(p);
  assert.equal(st.tasks.find((t) => t.id === 1).status, 'waived');
  assert.equal(st.tasks.find((t) => t.id === 2).status, 'waived');
  assert.equal(st.tasks.find((t) => t.id === 3).status, 'pending', 'non-blocked task untouched');
  assert.equal(st.tasks.find((t) => t.id === 1).waive_reason, 'HIL permanently decommissioned');
  assert.ok(!('block_reason' in st.tasks.find((t) => t.id === 1)), 'block_reason deleted');
  // one task_waived event per waived task
  const events = fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const waived = events.filter((e) => e.type === 'task_waived');
  assert.equal(waived.length, 2);
});

test('waive-task: refuses a non-blocked task (pending/done/in_progress) with state unchanged', () => {
  const p = tmpBundle(v8({ tasks: [
    { id: 1, status: 'pending', wave: 0, files: ['a.txt'] },
    { id: 2, status: 'done', wave: 0, files: ['b.txt'] },
    { id: 3, status: 'in_progress', wave: 0, files: ['c.txt'] },
  ] }));
  // pending
  const rp = run(['waive-task', `--state=${p}`, '--id=1', '--reason=test']);
  assert.notEqual(rp.status, 0, 'pending task must be refused');
  assert.match(rp.stderr, /status 'pending'/);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'pending', 'unchanged');
  // done
  const rd = run(['waive-task', `--state=${p}`, '--id=2', '--reason=test']);
  assert.notEqual(rd.status, 0, 'done task must be refused');
  assert.match(rd.stderr, /status 'done'/);
  assert.equal(read(p).tasks.find((t) => t.id === 2).status, 'done', 'unchanged');
  // in_progress
  const ri = run(['waive-task', `--state=${p}`, '--id=3', '--reason=test']);
  assert.notEqual(ri.status, 0, 'in_progress task must be refused');
  assert.match(ri.stderr, /status 'in_progress'/);
  assert.equal(read(p).tasks.find((t) => t.id === 3).status, 'in_progress', 'unchanged');
});

test('waive-task: --reason is required (missing/empty -> non-zero exit)', () => {
  const p = tmpBundle(v8({ tasks: [{ id: 1, status: 'blocked', wave: 0, files: ['a.txt'], block_reason: 'x' }] }));
  // missing
  const noReason = run(['waive-task', `--state=${p}`, '--id=1']);
  assert.notEqual(noReason.status, 0, 'missing --reason must fail');
  assert.match(noReason.stderr, /--reason is required/);
  // empty/whitespace
  const emptyReason = run(['waive-task', `--state=${p}`, '--id=1', '--reason=  ']);
  assert.notEqual(emptyReason.status, 0, 'empty --reason must fail');
  assert.match(emptyReason.stderr, /--reason is required/);
  // state unchanged
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'blocked');
});

test('waive-task: refuses under a live active_run without --force; --force succeeds + emits audit event', () => {
  const p = tmpBundle(v8({ tasks: [
    { id: 1, status: 'blocked', wave: 0, files: ['a.txt'], block_reason: 'x' },
  ], active_run: { run_id: 'wf_1', task_id: '1', wave: 0, phase: 'running' } }));
  // refused without --force
  const refused = run(['waive-task', `--state=${p}`, '--id=1', '--reason=halt']);
  assert.notEqual(refused.status, 0, 'waiving under active_run without --force must fail');
  assert.match(refused.stderr, /active_run|--force/);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'blocked', 'state unchanged on refusal');
  // succeeds with --force
  const forced = run(['waive-task', `--state=${p}`, '--id=1', '--reason=halt', '--force']);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'waived');
  // audit event emitted
  const events = fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8').trim().split('\n');
  assert.ok(events.some((l) => l.includes('task_blocked_under_active_run')), 'audit event emitted');
  assert.ok(events.some((l) => l.includes('task_waived')), 'task_waived event emitted');
});

// ---- amend-tasks (D4): status-preserving upsert (mp amend-tasks) ----
function writeIdx(tasks) {
  const d = tmpDir('mp-idx-');
  const ip = path.join(d, 'plan.index.json');
  fs.writeFileSync(ip, JSON.stringify({ schema_version: 1, tasks, plan_hash: 'x', generated_at: 't' }));
  return ip;
}
test('amend-tasks: appends new ids as pending, refreshes existing, PRESERVES status + reasons', () => {
  const p = tmpBundle(v8({ tasks: [
    { id: 1, status: 'done', wave: 0, files: ['old1.txt'] },
    { id: 2, status: 'blocked', wave: 1, files: ['old2.txt'], block_reason: 'HIL' },
  ] }));
  const idx = writeIdx([
    { id: 1, wave: 9, files: ['new1.txt'] }, // existing -> refresh, keep done
    { id: 2, wave: 8, files: ['new2.txt'] }, // existing -> refresh, keep blocked+reason
    { id: 5, wave: 3, files: ['c.mjs'] },    // new -> append pending
  ]);
  const r = run(['amend-tasks', `--state=${p}`, `--plan-index=${idx}`]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.amend_tasks, 'upserted');
  assert.deepEqual(out.appended, [5]);
  assert.deepEqual(out.refreshed.sort(), [1, 2]);
  assert.deepEqual(out.pruned, []);
  const st = read(p);
  const t1 = st.tasks.find((x) => x.id === 1);
  assert.equal(t1.status, 'done'); assert.equal(t1.wave, 9); assert.deepEqual(t1.files, ['new1.txt']);
  const t2 = st.tasks.find((x) => x.id === 2);
  assert.equal(t2.status, 'blocked'); assert.equal(t2.block_reason, 'HIL'); assert.equal(t2.wave, 8);
  const t5 = st.tasks.find((x) => x.id === 5);
  assert.equal(t5.status, 'pending'); assert.equal(t5.wave, 3);
});

test('amend-tasks: absent ids kept verbatim by default; --prune drops bare pending only', () => {
  const base = () => v8({ tasks: [
    { id: 1, status: 'done', wave: 0, files: [] },
    { id: 2, status: 'pending', wave: 1, files: ['x.txt'] }, // bare pending
  ] });
  const idx = writeIdx([{ id: 1, wave: 0, files: [] }]); // id 2 absent
  const p1 = tmpBundle(base());
  const r1 = run(['amend-tasks', `--state=${p1}`, `--plan-index=${idx}`]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(read(p1).tasks.find((t) => t.id === 2).status, 'pending'); // kept
  assert.deepEqual(JSON.parse(r1.stdout).pruned, []);
  const p2 = tmpBundle(base());
  const r2 = run(['amend-tasks', `--state=${p2}`, `--plan-index=${idx}`, '--prune']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(r2.stdout).pruned, [2]);
  assert.equal(read(p2).tasks.find((t) => t.id === 2), undefined); // dropped
});

test('amend-tasks --prune: refuses accumulated state w/o --prune-non-pending (exit 1, unchanged)', () => {
  const p = tmpBundle(v8({ tasks: [
    { id: 1, status: 'done', wave: 0, files: [] }, // accumulated
  ] }));
  const idx = writeIdx([]); // id 1 absent
  const rRefuse = run(['amend-tasks', `--state=${p}`, `--plan-index=${idx}`, '--prune']);
  assert.notEqual(rRefuse.status, 0, 'must refuse to prune accumulated state');
  assert.match(rRefuse.stderr, /--prune-non-pending/);
  assert.equal(read(p).tasks.find((t) => t.id === 1).status, 'done'); // unchanged
  const rOk = run(['amend-tasks', `--state=${p}`, `--plan-index=${idx}`, '--prune', '--prune-non-pending']);
  assert.equal(rOk.status, 0, rOk.stderr);
  assert.deepEqual(JSON.parse(rOk.stdout).pruned, [1]);
  assert.equal(read(p).tasks.length, 0);
});

test('amend-tasks: wave-less stuck-guard fails loud before write (exit 1)', () => {
  const p = tmpBundle(v8({ tasks: [{ id: 1, status: 'done', wave: 0, files: [] }] }));
  const idx = writeIdx([
    { id: 1, wave: 0, files: [] },
    { id: 9, wave: null, files: ['z.mjs'] }, // new pending, no integer wave -> stuck
  ]);
  const r = run(['amend-tasks', `--state=${p}`, `--plan-index=${idx}`]);
  assert.notEqual(r.status, 0, 'must fail on a wave-less pending task');
  assert.match(r.stderr, /no integer wave/);
  assert.match(r.stderr, /9/);
});

test('set-phase / set-status: write the lifecycle fields; reject a value outside the enum', () => {
  // The CD-7 closure for the line-333 hand-edit: there is now an `mp` write for the phase/status
  // fields, so the orchestrator never hand-edits state.yml to advance a phase or archive a run.
  const p = tmpBundle(v8());
  passGate(p, 'spec');
  assert.equal(JSON.parse(run(['set-phase', `--state=${p}`, '--phase=plan']).stdout).phase, 'plan');
  assert.equal(read(p).phase, 'plan');
  assert.equal(JSON.parse(run(['set-status', `--state=${p}`, '--status=archived']).stdout).status, 'archived');
  assert.equal(read(p).status, 'archived');
  // Enum guard: a typo ('planning'/'archive') PASSES validateCoreState (presence-only) yet would break
  // the §2 discover filter (status==='archived') or the resume.mjs pre-execute guard (phase ∈ {…}).
  // It must die at the bin boundary, leaving the field untouched.
  const badPhase = run(['set-phase', `--state=${p}`, '--phase=planning']);
  assert.notEqual(badPhase.status, 0);
  assert.match(badPhase.stderr, /invalid --phase/);
  const badStatus = run(['set-status', `--state=${p}`, '--status=archive']);
  assert.notEqual(badStatus.status, 0);
  assert.match(badStatus.stderr, /invalid --status/);
  assert.equal(read(p).phase, 'plan');       // unchanged by the rejected writes
  assert.equal(read(p).status, 'archived');
});
test('set-worktree-disposition: write the field; reject a value outside the enum (C3)', () => {
  // CD-7 closure for the worktree-integrity fix message: the disposition the doctor reads to SKIP a retired
  // worktree now has an `mp` writer, so a post-merge active→removed_after_merge transition never forces a
  // raw hand-edit of state.yml (the only path that existed before this verb).
  const p = tmpBundle(v8());
  assert.equal(
    JSON.parse(run(['set-worktree-disposition', `--state=${p}`, '--disposition=removed_after_merge']).stdout).worktree_disposition,
    'removed_after_merge');
  assert.equal(read(p).worktree_disposition, 'removed_after_merge');
  // revertible via the SAME verb — 'active' is a valid value, so a premature retirement isn't a one-way door
  assert.equal(JSON.parse(run(['set-worktree-disposition', `--state=${p}`, '--disposition=active']).stdout).worktree_disposition, 'active');
  assert.equal(read(p).worktree_disposition, 'active');
  // Enum guard: a typo must die at the bin boundary, leaving the field untouched.
  const bad = run(['set-worktree-disposition', `--state=${p}`, '--disposition=removed']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /invalid --disposition/);
  assert.equal(read(p).worktree_disposition, 'active'); // unchanged by the rejected write
});

test('rebase-paths: rewrite the absolute path fields under a new repo root (CD-7 writer for repo relocation)', () => {
  // Closing the 2026-06-22 hand-edit gap: the bundle's absolute path fields (spec_path / plan_path /
  // plan_index_path / worktree) get stale when the repo moves. `mp rebase-paths` is the single-writer
  // (CD-7) replacement for hand-editing state.yml after a repo move. Reports the rebased field count.
  const p = tmpBundle(v8({
    spec_path: '/tmp/old-masterplan/docs/b/spec.md',
    plan_path: '/tmp/old-masterplan/docs/b/plan.md',
    plan_index_path: '/tmp/old-masterplan/docs/b/plan.index.json',
    worktree: '/tmp/old-masterplan/.worktrees/b',
    topic: 'unrelated',
  }));
  const out = JSON.parse(run(['rebase-paths', `--state=${p}`, '--from=/tmp/old-masterplan', '--to=/srv/dev/ras/masterplan']).stdout);
  assert.equal(out.rebased, 4);
  const after = read(p);
  assert.equal(after.spec_path, '/srv/dev/ras/masterplan/docs/b/spec.md');
  assert.equal(after.plan_path, '/srv/dev/ras/masterplan/docs/b/plan.md');
  assert.equal(after.plan_index_path, '/srv/dev/ras/masterplan/docs/b/plan.index.json');
  assert.equal(after.worktree, '/srv/dev/ras/masterplan/.worktrees/b');
  assert.equal(after.topic, 'unrelated'); // unrelated field untouched
});

test('rebase-paths: re-running with the same `from` is a no-op (idempotent re-rebase)', () => {
  const p = tmpBundle(v8({
    spec_path: '/tmp/old-masterplan/docs/b/spec.md',
    plan_path: '/tmp/old-masterplan/docs/b/plan.md',
    plan_index_path: '/tmp/old-masterplan/docs/b/plan.index.json',
    worktree: '/tmp/old-masterplan/.worktrees/b',
  }));
  run(['rebase-paths', `--state=${p}`, '--from=/tmp/old-masterplan', '--to=/srv/dev/ras/masterplan']);
  const second = JSON.parse(run(['rebase-paths', `--state=${p}`, '--from=/tmp/old-masterplan', '--to=/srv/dev/ras/masterplan']).stdout);
  assert.equal(second.rebased, 0); // already rebased — prefix no longer matches
});

test('rebase-paths: rejects a relative root at the bin boundary (validation surface)', () => {
  const p = tmpBundle(v8({ spec_path: '/tmp/old-masterplan/docs/b/spec.md' }));
  const bad = run(['rebase-paths', `--state=${p}`, '--from=relative/from', '--to=/srv/x']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /must be absolute paths/);
});

// ---- worktree plan|record|reconcile (Phase 1 lifecycle subcommands) ----------

test('worktree plan: a fresh kickoff emits a create plan with `git worktree add … -b <branch>`', () => {
  const out = JSON.parse(run(['worktree', 'plan', '--slug=brave-fox', '--repo-root=/r']).stdout);
  assert.equal(out.action, 'create');
  assert.equal(out.path, '/r/.worktrees/brave-fox');
  assert.equal(out.branch, 'masterplan/brave-fox');
  assert.deepEqual(out.gitArgs, ['worktree', 'add', '/r/.worktrees/brave-fox', '-b', 'masterplan/brave-fox']);
});

test('worktree plan: reads slug + existing worktree from --state; canonical existing → reuse', () => {
  const p = tmpBundle(v8({ slug: 'brave-fox', worktree: '/r/.worktrees/brave-fox' }));
  const out = JSON.parse(run(['worktree', 'plan', `--state=${p}`, '--repo-root=/r']).stdout);
  assert.equal(out.action, 'reuse');
  assert.equal(out.gitArgs, undefined);
});

test('worktree plan: --branch-exists drops `-b` (attach the existing branch)', () => {
  const out = JSON.parse(run(['worktree', 'plan', '--slug=x', '--repo-root=/r', '--branch-exists']).stdout);
  assert.deepEqual(out.gitArgs, ['worktree', 'add', '/r/.worktrees/x', 'masterplan/x']);
});

test('worktree plan: missing --repo-root dies', () => {
  const bad = run(['worktree', 'plan', '--slug=x']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /repo-root/);
});

test('worktree record: --worktree records the path; --disposition records the lifecycle field', () => {
  const p = tmpBundle(v8());
  const out = JSON.parse(
    run(['worktree', 'record', `--state=${p}`, '--worktree=/r/.worktrees/demo', '--disposition=active']).stdout
  );
  assert.equal(out.worktree, '/r/.worktrees/demo');
  assert.equal(out.worktree_disposition, 'active');
  assert.equal(read(p).worktree, '/r/.worktrees/demo');
  assert.equal(read(p).worktree_disposition, 'active');
});

test('worktree record: legacy --disposition=missing is NORMALIZED to removed_after_merge', () => {
  const p = tmpBundle(v8());
  const out = JSON.parse(run(['worktree', 'record', `--state=${p}`, '--disposition=missing']).stdout);
  assert.equal(out.worktree_disposition, 'removed_after_merge');
  assert.equal(read(p).worktree_disposition, 'removed_after_merge');
});

test('worktree record: an unknown disposition dies, leaving state untouched', () => {
  const p = tmpBundle(v8({ worktree_disposition: 'active' }));
  const bad = run(['worktree', 'record', `--state=${p}`, '--disposition=bogus']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /invalid --disposition/);
  assert.equal(read(p).worktree_disposition, 'active');
});

test('worktree record: neither --worktree, --disposition, nor --choice dies', () => {
  const p = tmpBundle(v8());
  const bad = run(['worktree', 'record', `--state=${p}`]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /at least one of --worktree, --disposition, or --choice/);
});

test('worktree record: --choice=merge --removal-confirmed records removed_after_merge', () => {
  const p = tmpBundle(v8({ worktree_disposition: 'active' }));
  const out = JSON.parse(
    run(['worktree', 'record', `--state=${p}`, '--choice=merge', '--removal-confirmed']).stdout
  );
  assert.equal(out.worktree_disposition, 'removed_after_merge');
  assert.equal(read(p).worktree_disposition, 'removed_after_merge');
});

test('worktree record: --choice=merge WITHOUT --removal-confirmed stays active (unconfirmed teardown)', () => {
  const p = tmpBundle(v8({ worktree_disposition: 'active' }));
  const out = JSON.parse(run(['worktree', 'record', `--state=${p}`, '--choice=merge']).stdout);
  assert.equal(out.worktree_disposition, 'active');
  assert.equal(read(p).worktree_disposition, 'active');
});

test('worktree record: --choice=keep records kept_by_user regardless of removal-confirmed', () => {
  const p = tmpBundle(v8());
  const out = JSON.parse(run(['worktree', 'record', `--state=${p}`, '--choice=keep']).stdout);
  assert.equal(out.worktree_disposition, 'kept_by_user');
});

test('worktree record: an unknown --choice dies, leaving state untouched', () => {
  const p = tmpBundle(v8({ worktree_disposition: 'active' }));
  const bad = run(['worktree', 'record', `--state=${p}`, '--choice=bogus']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown --choice/);
  assert.equal(read(p).worktree_disposition, 'active');
});

test('worktree record: --disposition and --choice together die (mutually exclusive)', () => {
  const p = tmpBundle(v8({ worktree_disposition: 'active' }));
  const bad = run(['worktree', 'record', `--state=${p}`, '--disposition=active', '--choice=merge']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /mutually exclusive/);
  assert.equal(read(p).worktree_disposition, 'active');
});

test('worktree reconcile: classifies a foreign-leftover (remove) + a legacy-missing bundle (normalize)', () => {
  const root = tmpDir('mp-wt-');
  // The repo's OWN admin dir must EXIST on disk so the bin caller's realpath resolves it (a `remove`
  // requires BOTH sides canonicalize — the Codex Round-2 BLOCKER; an unresolvable repo .git can never
  // auto-remove a stray). A real repo always has one.
  fs.mkdirSync(path.join(root, '.git', 'worktrees'), { recursive: true });
  // A foreign-repo leftover checkout under .worktrees/ (its .git points at a DIFFERENT repo). The
  // foreign admin dir must EXIST on disk so canonicalization can PROVE it foreign — an unresolvable
  // target is left untouched as foreign-unverified, never auto-removed (the Codex realpath BLOCKER).
  const foreignAdmin = path.join(tmpDir('mp-foreign-'), '.git', 'worktrees', 'cc3');
  fs.mkdirSync(foreignAdmin, { recursive: true });
  fs.mkdirSync(path.join(root, '.worktrees', 'cc3'), { recursive: true });
  fs.writeFileSync(path.join(root, '.worktrees', 'cc3', '.git'), `gitdir: ${foreignAdmin}\n`);
  // A bundle still carrying the phantom `missing` disposition.
  const bdir = path.join(root, 'docs', 'masterplan', 'legacy');
  fs.mkdirSync(bdir, { recursive: true });
  fs.writeFileSync(
    path.join(bdir, 'state.yml'),
    serializeState({
      schema_version: '6.0', slug: 'legacy', status: 'archived', phase: 'execute',
      worktree: '/x', worktree_disposition: 'missing',
    })
  );
  const res = run(['worktree', 'reconcile', `--repo-root=${root}`, `--repo-git-dir=${root}/.git`, '--worktree-list=']);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const foreign = out.actions.find((a) => a.reason === 'foreign-leftover');
  assert.ok(foreign, 'expected a foreign-leftover action');
  assert.equal(foreign.action, 'remove');
  assert.equal(foreign.registered, false);
  const norm = out.actions.find((a) => a.reason === 'legacy-missing');
  assert.ok(norm, 'expected a legacy-missing normalize action');
  assert.equal(norm.action, 'normalize');
  assert.equal(norm.slug, 'legacy');
  assert.equal(out.findings.length, 2); // both non-none actions surface as WARN findings
});

test('worktree reconcile: a repo with no .worktrees/ and no bundles → empty plan', () => {
  const root = tmpDir('mp-wt-empty-');
  const out = JSON.parse(
    run(['worktree', 'reconcile', `--repo-root=${root}`, '--worktree-list=']).stdout
  );
  assert.deepEqual(out, { actions: [], findings: [] });
});

test('worktree: an unknown subcommand dies with the expected list', () => {
  const bad = run(['worktree', 'frobnicate']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /plan \| record \| reconcile/);
});
test('set-review-config: writes state.review.adversary (+ legacy routing); merge-preserve; reject bad value / empty patch (CD-7)', () => {
  // The review-arm config the finish-step gate reads (state.review.adversary) has an `mp` writer, so
  // turning review off for a bundle never forces a raw hand-edit. --routing is the legacy per-task
  // dispatch default (state.codex.routing) the prepare-wave path still reads for in-flight bundles.
  const p = tmpBundle(v8());
  const o = JSON.parse(run(['set-review-config', `--state=${p}`, '--routing=off', '--review=false']).stdout);
  assert.deepEqual(o.review, { routing: 'off', adversary: false });
  assert.deepEqual(read(p).review, { adversary: false }); // review arm persisted to state.review
  assert.deepEqual(read(p).codex, { routing: 'off' });     // legacy routing persisted to state.codex
  // partial set merge-preserves the other facet: flip routing back to auto, review stays false
  assert.deepEqual(JSON.parse(run(['set-review-config', `--state=${p}`, '--routing=auto']).stdout).review, { routing: 'auto' });
  assert.deepEqual(read(p).codex, { routing: 'auto' });
  assert.deepEqual(read(p).review, { adversary: false });
  // review normalizes on/true -> the boolean `true` the gate predicate compares against
  const q = tmpBundle(v8());
  assert.equal(JSON.parse(run(['set-review-config', `--state=${q}`, '--review=on']).stdout).review.adversary, true);
  assert.equal(read(q).review.adversary, true);
  // Back-compat: the old command name `set-codex-config` is a hidden alias for the same handler.
  const r = tmpBundle(v8());
  assert.equal(JSON.parse(run(['set-codex-config', `--state=${r}`, '--review=on']).stdout).review.adversary, true);
  assert.equal(read(r).review.adversary, true);
  // Enum guard + empty-patch guard: both die at the bin boundary, leaving state untouched.
  const badRouting = run(['set-review-config', `--state=${p}`, '--routing=sometimes']);
  assert.notEqual(badRouting.status, 0);
  assert.match(badRouting.stderr, /invalid --routing/);
  const empty = run(['set-review-config', `--state=${p}`]);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /at least one of --routing or --review/);
  assert.deepEqual(read(p).review, { adversary: false }); // unchanged by the rejected writes
});
test('finish-status: adversary_review mirrors state.review.adversary (the predicate that arms the §2c whole-branch gate)', () => {
  // The §2c finish-gate runs the whole-branch adversary review only when review is armed. finish-status
  // surfaces that as a normalized boolean using the SAME predicate as the dispatch/prepare-wave path
  // (raw === true|'on'|'true'), so the gate and the wave workflow can never disagree on "review is on".
  const p = tmpBundle(v8());
  // Default bundle — no review config → not armed.
  assert.equal(JSON.parse(run(['finish-status', `--state=${p}`]).stdout).adversary_review, false);
  // set-review-config --review=on persists the boolean true; finish-status reports the gate armed.
  run(['set-review-config', `--state=${p}`, '--review=on']);
  assert.equal(JSON.parse(run(['finish-status', `--state=${p}`]).stdout).adversary_review, true);
  // …and back off — the gate disarms (the value is read live from state each snapshot).
  run(['set-review-config', `--state=${p}`, '--review=off']);
  assert.equal(JSON.parse(run(['finish-status', `--state=${p}`]).stdout).adversary_review, false);
});
test('active_run two-phase: set (launching) -> recover w/ null staleTaskId; promote -> wait(alive)/recover(dead, staleTaskId)', () => {
  const p = tmpBundle(v8());
  assert.deepEqual(JSON.parse(run(['set-active-run', `--state=${p}`, '--wave=0']).stdout).active_run, { wave: 0, phase: 'launching' });
  const d1 = JSON.parse(run(['decide', `--state=${p}`]).stdout);
  assert.equal(d1.action, 'recover_wave');
  assert.equal(d1.staleTaskId, null); // crashed in the launch gap — nothing to reconcile
  assert.deepEqual(JSON.parse(run(['promote-run', `--state=${p}`, '--run-id=wf_9', '--task-id=k9']).stdout).active_run,
    { wave: 0, run_id: 'wf_9', task_id: 'k9' });
  assert.equal(JSON.parse(run(['decide', `--state=${p}`, '--alive']).stdout).action, 'wait');
  const d2 = JSON.parse(run(['decide', `--state=${p}`]).stdout);
  assert.equal(d2.action, 'recover_wave');
  assert.equal(d2.staleTaskId, 'k9'); // dead -> shell reconciles this handle before reset+redispatch
  run(['clear-active-run', `--state=${p}`]);
  assert.equal(read(p).active_run, null);
});
test('F-SCOPE snapshot: set-active-run --scope freezes the allow-set; promote preserves it; verify-scope reads it (immune to a mid-wave state.tasks edit)', () => {
  const p = tmpBundle(v8({ tasks: [{ id: 1, status: 'pending', wave: 0, files: ['a.js'] }] }));
  // 1) Launch-time snapshot: set-active-run --wave --scope freezes the resolved file union.
  const set = JSON.parse(run(['set-active-run', `--state=${p}`, '--wave=0', '--scope=["a.js"]']).stdout);
  assert.deepEqual(set.active_run, { wave: 0, phase: 'launching', scope: ['a.js'], scope_event_cursor: 0 });
  // 2) Promotion preserves the frozen scope through the phase-1 -> phase-2 transition.
  const prom = JSON.parse(run(['promote-run', `--state=${p}`, '--run-id=wf_1', '--task-id=k1']).stdout);
  assert.deepEqual(prom.active_run, { wave: 0, run_id: 'wf_1', task_id: 'k1', scope: ['a.js'], scope_event_cursor: 0 });
  // 3) Simulate a ROGUE mid-wave widening of state.tasks[].files to include rogue.js — exactly the tamper
  //    the snapshot defends against. If verify-scope re-derived the allow-set from state (the pre-fix
  //    path), rogue.js would now be ALLOWED and this test would pass vacuously. It must instead read the
  //    frozen active_run.scope (['a.js']) and STILL reject rogue.js.
  const tampered = read(p);
  tampered.tasks[0].files = ['a.js', 'rogue.js'];
  fs.writeFileSync(p, serializeState(tampered));
  assert.deepEqual(read(p).active_run.scope, ['a.js'], 'the frozen snapshot survives the state.tasks tamper');
  const vs = JSON.parse(run(['verify-scope', `--state=${p}`, '--wave=0', '--before=[]', '--after=["a.js","rogue.js"]']).stdout);
  assert.equal(vs.ok, false);
  assert.deepEqual(vs.outOfScope, ['rogue.js']);
});
test('F-SCOPE snapshot: a run with NO active_run.scope falls back to state-only declaredScope (back-compat)', () => {
  const p = tmpBundle(v8({ tasks: [{ id: 1, status: 'pending', wave: 0, files: ['a.js'] }], active_run: null }));
  // No snapshot -> declared comes from state.tasks[].files; a.js is allowed, rogue.js is the breach.
  const vs = JSON.parse(run(['verify-scope', `--state=${p}`, '--wave=0', '--before=[]', '--after=["a.js","rogue.js"]']).stdout);
  assert.equal(vs.ok, false);
  assert.deepEqual(vs.outOfScope, ['rogue.js']);
});
test('set-active-run --scope rejects a non-array JSON value (fail loud)', () => {
  const p = tmpBundle(v8());
  const bad = run(['set-active-run', `--state=${p}`, '--wave=0', '--scope={"x":1}']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /must be a JSON array/);
});
test('D6 baseline: set-active-run --baseline persists; promote carries it; verify-scope falls back to it when --before is omitted (crash-resume)', () => {
  const p = tmpBundle(v8({ tasks: [{ id: 1, status: 'pending', wave: 0, files: ['a.js'] }] }));
  // 1) Launch: freeze BOTH the scope allow-set and the D6 `before` baseline into the phase-1 marker.
  const set = JSON.parse(run(['set-active-run', `--state=${p}`, '--wave=0', '--scope=["a.js"]', '--baseline=["pre.js"]']).stdout);
  assert.deepEqual(set.active_run, { wave: 0, phase: 'launching', scope: ['a.js'], baseline: ['pre.js'], scope_event_cursor: 0 });
  // 2) Promotion carries the baseline forward (mirror of scope) so a post-completion-crash resume still has it.
  const prom = JSON.parse(run(['promote-run', `--state=${p}`, '--run-id=wf_1', '--task-id=k1']).stdout);
  assert.deepEqual(prom.active_run, { wave: 0, run_id: 'wf_1', task_id: 'k1', scope: ['a.js'], baseline: ['pre.js'], scope_event_cursor: 0 });
  // 3) finalize_run RESUME path: verify-scope is called with NO --before (the workflow result is gone),
  //    so it must fall back to active_run.baseline (['pre.js']). pre.js is in `before` -> excluded from the
  //    diff; a.js is in scope -> allowed; rogue.js is the out-of-scope breach the re-run still catches.
  const vs = JSON.parse(run(['verify-scope', `--state=${p}`, '--wave=0', '--after=["pre.js","a.js","rogue.js"]']).stdout);
  assert.equal(vs.ok, false);
  assert.deepEqual(vs.outOfScope, ['rogue.js']);
});
test('set-active-run --baseline rejects a non-array JSON value (fail loud)', () => {
  const p = tmpBundle(v8());
  const bad = run(['set-active-run', `--state=${p}`, '--wave=0', '--baseline={"x":1}']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /must be a JSON array/);
});
test('worktree plan --worktree-registered reuses even with no recorded worktree (crash-between-add-and-record idempotency)', () => {
  const p = tmpBundle(v8({ slug: 'reg-slug' }));
  // No state.worktree recorded; the canonical path is already a registered worktree (the shell probed it).
  const r = run(['worktree', 'plan', `--state=${p}`, '--repo-root=/r', '--branch=masterplan/reg-slug', '--branch-exists', '--worktree-registered']);
  assert.equal(r.status, 0);
  const plan = JSON.parse(r.stdout);
  assert.equal(plan.action, 'reuse');
  assert.equal(plan.gitArgs, undefined);
});
test('planning active_run: set --kind=plan writes launching marker without --wave', () => {
  const p = tmpBundle(v8());
  const r = run(['set-active-run', `--state=${p}`, '--kind=plan']);
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).active_run, { kind: 'plan', phase: 'launching' });
  assert.deepEqual(read(p).active_run, { kind: 'plan', phase: 'launching' });
});
test('planning active_run: promote attaches run and task handles without a wave', () => {
  const p = tmpBundle(v8({ active_run: { kind: 'plan', phase: 'launching' } }));
  const r = run(['promote-run', `--state=${p}`, '--run-id=R', '--task-id=T']);
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).active_run, { kind: 'plan', run_id: 'R', task_id: 'T' });
  assert.deepEqual(read(p).active_run, { kind: 'plan', run_id: 'R', task_id: 'T' });
});
test('open-gate / clear-gate write the durable marker', () => {
  const p = tmpBundle(v8());
  run(['open-gate', `--state=${p}`, '--id=spec_approval', '--opened-at=2026-05-28']);
  assert.equal(JSON.parse(run(['decide', `--state=${p}`]).stdout).action, 'surface_gate');
  run(['clear-gate', `--state=${p}`]);
  assert.equal(JSON.parse(run(['decide', `--state=${p}`]).stdout).action, 'dispatch_wave');
});
test('write ops refuse an un-migrated legacy bundle (no silent overwrite before backup)', () => {
  const p = path.join(tmpDir('mp-guard-'), 'state.yml');
  fs.copyFileSync(SAMPLE, p);
  const r = run(['mark-task', `--state=${p}`, '--id=1', '--status=done']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /migrate-bundle/);
});

// ---- integration: seed + event (CD-7 writers that retire the raw-Write diff-flood) ----
test('seed: creates a core-valid current-schema brainstorm bundle with sibling artifact paths; output is terse', () => {
  const dir = tmpDir('mp-seed-');
  const p = path.join(dir, 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo-run', '--topic=A licensing topic', '--created-at=2026-05-29T00:00:00Z',
                 '--complexity=high', '--autonomy=loose', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  const s = read(p);
  // Was `8`, a literal that pinned fresh bundles below the doctor feature floor and
  // silently disabled every version-scoped check. Assert the constant, not a number.
  assert.equal(s.schema_version, CURRENT_SCHEMA_VERSION);
  assert.equal(s.phase, 'brainstorm');
  assert.equal(s.status, 'in-progress');
  assert.equal(s.slug, 'demo-run');
  assert.equal(s.topic, 'A licensing topic');
  assert.equal(s.complexity, 'high');
  assert.equal(s.autonomy, 'loose');
  assert.equal(s.planning_mode, 'auto');
  assert.deepEqual(s.tasks, []);
  assert.equal(s.active_run, null);
  assert.equal(s.pending_gate, null);
  assert.equal(s.spec_path, path.join(dir, 'spec.md')); // derived as siblings of the bundle dir
  assert.equal(s.plan_path, path.join(dir, 'plan.md'));
  assert.equal(s.plan_index_path, path.join(dir, 'plan.index.json'));
  // a fresh seed is a mid-design (brainstorm-phase, tasks:[]) bundle — NOT a finished run. `decide`
  // must hand it to the phase lifecycle, never `complete` (which would archive a run that never ran).
  const seedDecision = JSON.parse(run(['decide', `--state=${p}`]).stdout);
  assert.equal(seedDecision.action, 'resume_phase');
  assert.equal(seedDecision.phase, 'brainstorm');
  // terse stdout: a short confirmation, NOT a full-state echo (anti-flood — the whole point of the fix)
  const o = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(o).sort(), ['path', 'phase', 'seeded', 'status']);
  assert.ok(!r.stdout.includes('A licensing topic'));
});
test('seed: accepts and validates --planning-mode', () => {
  const good = path.join(tmpDir('mp-seed-plan-mode-'), 'state.yml');
  const r = run(['seed', `--state=${good}`, '--slug=demo-run', '--topic=A topic', '--planning-mode=parallel', ...seedArgs(good)]);
  assert.equal(r.status, 0);
  assert.equal(read(good).planning_mode, 'parallel');

  const bad = path.join(tmpDir('mp-seed-plan-mode-bad-'), 'state.yml');
  const rejected = run(['seed', `--state=${bad}`, '--slug=demo-run', '--topic=A topic', '--planning-mode=bogus', ...seedArgs(bad)]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /invalid --planning-mode/);
});
test('seed: relative path flags are absolutized against cwd (gate-resolution footgun)', () => {
  // Gate resolution joins spec_path against the BUNDLE DIR — a stored repo-relative value
  // double-paths (bundleDir/docs/...) and dies unreadable at set-phase. Seed must absolutize.
  const p = path.join(tmpDir('mp-seed-relpath-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic',
    '--spec-path=docs/demo/spec.md', '--plan-path=docs/demo/plan.md',
    '--plan-index-path=docs/demo/plan.index.json', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  const st = read(p);
  assert.equal(st.spec_path, path.resolve('docs/demo/spec.md'));
  assert.equal(st.plan_path, path.resolve('docs/demo/plan.md'));
  assert.equal(st.plan_index_path, path.resolve('docs/demo/plan.index.json'));
});
test('rebase-paths: --base absolutizes relative path fields (repair seam for legacy relative seeds)', () => {
  const p = tmpBundle({
    schema_version: CURRENT_SCHEMA_VERSION, slug: 'rel-fields', status: 'in-progress', phase: 'brainstorm',
    topic: 't', created_at: '2026-08-28T00:00:00Z',
    spec_path: 'docs/rel-fields/spec.md', plan_path: 'docs/rel-fields/plan.md',
    plan_index_path: 'docs/rel-fields/plan.index.json', tasks: [],
  });
  const r = run(['rebase-paths', `--state=${p}`, '--base=/srv/dev/x']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /"rebased":3/);
  const st = read(p);
  assert.equal(st.spec_path, '/srv/dev/x/docs/rel-fields/spec.md');
  assert.equal(st.plan_path, '/srv/dev/x/docs/rel-fields/plan.md');
  assert.equal(st.plan_index_path, '/srv/dev/x/docs/rel-fields/plan.index.json');
  // a relative --base is rejected loud; absolute fields are never re-based
  const bad = run(['rebase-paths', `--state=${p}`, '--base=relative/root']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /absolute/);
});
test('seed: defaults state.review.adversary=true at seed time (spec §4.1 default-on)', () => {
  const p = path.join(tmpDir('mp-seed-review-default-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  assert.deepEqual(read(p).review, { adversary: true });
  assert.ok(!('codex' in read(p)), 'vestigial state.codex routing is no longer seeded');
});
test('seed: --adversary-review=on arms explicitly (matches default behavior)', () => {
  const p = path.join(tmpDir('mp-seed-review-on-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', '--adversary-review=on', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  assert.deepEqual(read(p).review, { adversary: true });
});
test('seed: --codex-review=on is a hidden back-compat alias for --adversary-review', () => {
  const p = path.join(tmpDir('mp-seed-review-alias-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', '--codex-review=on', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  assert.deepEqual(read(p).review, { adversary: true });
});
test('seed: --adversary-review=off opts out (omits state.review entirely, A9 absent-field style)', () => {
  const p = path.join(tmpDir('mp-seed-review-off-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', '--adversary-review=off', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  assert.ok(!('review' in read(p)), 'explicit opt-out must leave state.review absent');
});
test('seed: --adversary-review rejects bogus values loud (on/off only)', () => {
  const p = path.join(tmpDir('mp-seed-review-bogus-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', '--adversary-review=maybe', ...seedArgs(p)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /invalid --adversary-review/);
});

test('seed: defaults state.dispatch.fabric=true at seed time (fabric default-on)', () => {
  const p = path.join(tmpDir('mp-seed-fabric-default-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  assert.deepEqual(read(p).dispatch, { fabric: true });
});
test('seed: --fabric=on arms explicitly (matches default)', () => {
  const p = path.join(tmpDir('mp-seed-fabric-on-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', '--fabric=on', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  assert.deepEqual(read(p).dispatch, { fabric: true });
});
test('seed: --fabric=off opts out (omits state.dispatch, A9 absent-field style)', () => {
  const p = path.join(tmpDir('mp-seed-fabric-off-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', '--fabric=off', ...seedArgs(p)]);
  assert.equal(r.status, 0);
  assert.ok(!('dispatch' in read(p)), 'explicit fabric opt-out must leave state.dispatch absent');
});
test('seed: --fabric rejects bogus values loud (on/off only)', () => {
  const p = path.join(tmpDir('mp-seed-fabric-bogus-'), 'state.yml');
  const r = run(['seed', `--state=${p}`, '--slug=demo', '--topic=A topic', '--fabric=maybe', ...seedArgs(p)]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /invalid --fabric/);
});
test('seed: refuses an existing bundle unless --force', () => {
  const p = path.join(tmpDir('mp-seed2-'), 'state.yml');
  assert.equal(run(['seed', `--state=${p}`, '--slug=x', '--topic=t', ...seedArgs(p)]).status, 0);
  const refused = run(['seed', `--state=${p}`, '--slug=x', '--topic=t', ...seedArgs(p)]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already exists/);
  assert.equal(run(['seed', `--state=${p}`, '--slug=x', '--topic=t', '--force', ...seedArgs(p)]).status, 0); // --force overwrites
});
test('seed: a missing required flag fails loud', () => {
  const p = path.join(tmpDir('mp-seed3-'), 'state.yml');
  assert.equal(run(['seed', `--state=${p}`, '--slug=x', ...seedArgs(p)]).status, 2); // no --topic -> need() dies (exit 2)
});
test('event: appends one JSON line per call to the bundle\'s events.jsonl, accumulating', () => {
  const p = path.join(tmpDir('mp-event-'), 'state.yml');
  const ep = path.join(path.dirname(p), 'events.jsonl');
  const r1 = run(['event', `--state=${p}`, '--type=seeded', '--ts=T1', '--phase=brainstorm']);
  assert.equal(r1.status, 0);
  assert.equal(JSON.parse(r1.stdout).path, ep); // events.jsonl is a sibling of state.yml
  run(['event', `--state=${p}`, '--type=gate_opened', '--ts=T2', '--data={"id":"plan_approval"}']);
  // --summary is the structured signal channel (v7's audit scanner — lib/masterplan_session_audit.py,
  // deleted at the cutover — read type/kind/event/message/detail/summary/notes/status; NOT note). The §2c whole-branch finish-gate
  // emits its codex_review invocation here so the audit COUNTS it (suppressing
  // codex_review_configured_but_zero_invocations); --note remains the un-scanned free-text channel. Assert
  // both land as DISTINCT fields from one call.
  run(['event', `--state=${p}`, '--type=codex_review', '--ts=T3', '--note=fyi', '--summary=codex review complete (whole-branch, base main) — 3 findings']);
  const lines = fs.readFileSync(ep, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0]), { type: 'seeded', ts: 'T1', phase: 'brainstorm' });
  assert.deepEqual(JSON.parse(lines[1]), { type: 'gate_opened', ts: 'T2', data: { id: 'plan_approval' } });
  assert.deepEqual(JSON.parse(lines[2]), {
    type: 'codex_review', ts: 'T3', note: 'fyi',
    summary: 'codex review complete (whole-branch, base main) — 3 findings',
  });
});
test('event: rejects non-JSON --data', () => {
  const p = path.join(tmpDir('mp-event2-'), 'state.yml');
  const r = run(['event', `--state=${p}`, '--type=x', '--data=not json']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /must be valid JSON/);
});

// ---- integration: adversary-review-status (the §2c step-7 durable re-entry guard's fs front) ----
test('adversary-review-status: reads back a durable adversary_review event for a given HEAD (the P2 re-entry guard)', () => {
  // The §2c finish-gate writes an adversary_review event (data:{sha,base,count}, note:<digest>) BEFORE
  // open-gate. On resume the step-7 guard reads it via this subcommand: present at HEAD ⇒ skip the
  // network re-run + rehydrate the digest. End-to-end: `mp event` writes, `mp adversary-review-status` reads.
  const p = path.join(tmpDir('mp-ars-'), 'state.yml');
  const HEAD = 'deadbeef123';
  // Absent events.jsonl → {present:false}, no throw.
  assert.deepEqual(JSON.parse(run(['adversary-review-status', `--state=${p}`, `--sha=${HEAD}`]).stdout),
    { present: false, digest: null, count: null, base: null });
  // Write the durable record exactly as step-7's exit-0 path does (the channel split: scalars→--data,
  // free-text digest→--note, audit signal→--summary).
  run(['event', `--state=${p}`, '--type=adversary_review', '--ts=T1',
    '--summary=adversary review complete (whole-branch, base main) — 2 findings',
    `--data={"sha":"${HEAD}","base":"main","count":2}`, '--note=P2: stale lock; P3: naming']);
  assert.deepEqual(JSON.parse(run(['adversary-review-status', `--state=${p}`, `--sha=${HEAD}`]).stdout),
    { present: true, digest: 'P2: stale lock; P3: naming', count: 2, base: 'main' });
  // A different HEAD does not match (the guard keys on the exact tree).
  assert.equal(JSON.parse(run(['adversary-review-status', `--state=${p}`, '--sha=other999']).stdout).present, false);
  // A degraded adversary_review_skipped record at HEAD must NOT satisfy the guard (a skip ≠ a review).
  run(['event', `--state=${p}`, '--type=adversary_review_skipped', '--ts=T2',
    '--summary=whole-branch adversary-review skipped (degraded) — no network',
    `--data={"sha":"${HEAD}"}`]);
  // The earlier success still wins; the skip is ignored either way.
  assert.equal(JSON.parse(run(['adversary-review-status', `--state=${p}`, `--sha=${HEAD}`]).stdout).present, true);
});

test('adversary-review-status: the codex-review-status alias still works AND a legacy codex_review event satisfies the guard', () => {
  // In-flight bundles: a run started before the rename writes type:'codex_review' and the orchestrator
  // prose may still call `mp codex-review-status`. Both the alias command name and the legacy event
  // family must keep working so a resumed run is not re-reviewed.
  const p = path.join(tmpDir('mp-ars-legacy-'), 'state.yml');
  const HEAD = 'legacyf00d';
  run(['event', `--state=${p}`, '--type=codex_review', '--ts=T1',
    '--summary=codex review complete (whole-branch, base main) — 1 findings',
    `--data={"sha":"${HEAD}","base":"main","count":1}`, '--note=legacy digest']);
  // Read via the new command name…
  assert.deepEqual(JSON.parse(run(['adversary-review-status', `--state=${p}`, `--sha=${HEAD}`]).stdout),
    { present: true, digest: 'legacy digest', count: 1, base: 'main' });
  // …and via the back-compat alias.
  assert.equal(JSON.parse(run(['codex-review-status', `--state=${p}`, `--sha=${HEAD}`]).stdout).present, true);
});

test('event --note-file: reads arbitrary bytes verbatim into record.note (the shell-safe digest transport)', () => {
  // The §2c finish-gate's codex-review digest is review-derived free text. Interpolating it into a
  // `--note="<digest>"` shell word is an injection/quoting hazard (quote/backtick/$()/newline). The fix:
  // the shell Writes the digest to a file (Write is not shell-evaluated) and passes the PATH; bin reads
  // the bytes verbatim. Round-trip a digest packed with every char that would break a shell word.
  const dir = tmpDir('mp-notefile-');
  const p = path.join(dir, 'state.yml');
  const HEAD = 'cafef00d';
  const adversarial = 'P2: a "quoted" $(rm -rf /) `backtick`\nsecond line; --data={"sha":"evil"}\n';
  const digestFile = path.join(dir, 'codex-review-digest.txt');
  fs.writeFileSync(digestFile, adversarial);
  run(['event', `--state=${p}`, '--type=codex_review', '--ts=T1',
    '--summary=codex review complete (whole-branch, base main) — 1 findings',
    `--data={"sha":"${HEAD}","base":"main","count":1}`, `--note-file=${digestFile}`]);
  // The bytes survive verbatim — no shell ever saw them, and the injected `--data=` is inert text.
  const status = JSON.parse(run(['adversary-review-status', `--state=${p}`, `--sha=${HEAD}`]).stdout);
  assert.equal(status.present, true);
  assert.equal(status.digest, adversarial);
  assert.equal(status.count, 1);
  assert.equal(status.base, 'main');
});

test('event: --note and --note-file are mutually exclusive (die, no event written)', () => {
  const dir = tmpDir('mp-notefile-mx-');
  const p = path.join(dir, 'state.yml');
  const digestFile = path.join(dir, 'd.txt');
  fs.writeFileSync(digestFile, 'x');
  const r = run(['event', `--state=${p}`, '--type=codex_review', `--note=inline`, `--note-file=${digestFile}`]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /mutually exclusive/);
  // The collision aborts before any append — no events.jsonl materializes.
  assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false);
});

test('event: --note-file pointing at a missing path dies loud (not a silent empty note)', () => {
  const dir = tmpDir('mp-notefile-enoent-');
  const p = path.join(dir, 'state.yml');
  const r = run(['event', `--state=${p}`, '--type=codex_review', `--note-file=${path.join(dir, 'nope.txt')}`]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /note-file unreadable/);
});

test('adversary-review-status: a non-ENOENT events.jsonl read error fails loud (never masquerades as present:false)', () => {
  // ENOENT == no review yet → {present:false}. But any OTHER read error (here: events.jsonl is a
  // directory → EISDIR) must NOT be swallowed — a silent {present:false} would falsely re-run the
  // network gate or look "skipped". The subcommand must die.
  const dir = tmpDir('mp-crs-eisdir-');
  const p = path.join(dir, 'state.yml');
  fs.mkdirSync(path.join(dir, 'events.jsonl')); // sibling of state.yml, as a directory
  const r = run(['adversary-review-status', `--state=${p}`, '--sha=deadbeef']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /events\.jsonl unreadable/);
});

// ---- integration: seed-tasks (the fresh-plan plan.index.json -> state.tasks writer) ----
test('seed-tasks: populates state.tasks from plan.index.json so a freshly-planned run dispatches instead of finalizing empty', () => {
  // The fresh-plan path's missing CD-7 writer: a brainstorm bundle seeds tasks:[]; nothing loaded the
  // plan's tasks until now, forcing a hand-rewrite of state.yml (CD-7 violation + diff-flood). Feed the
  // REAL openxcvr shape — 42 tasks, numeric id/wave, the full routing key set — and assert the minimal
  // 4-field task lands, the rich fields stay in plan.index, and decide then dispatches wave 0.
  const dir = tmpDir('mp-seedtasks-');
  const p = path.join(dir, 'state.yml');
  run(['seed', `--state=${p}`, '--slug=lic-lock', '--topic=commercial license lock', ...seedArgs(p)]);
  captureInitialIntent(p, dir); // seeded bundle is goals_enabled — the run Intent is captured entering plan
  const planIdx = path.join(dir, 'plan.index.json');
  const planTasks = Array.from({ length: 42 }, (_, i) => ({
    id: i + 1, wave: Math.floor(i / 6), files: [`src/f${i}.rs`], description: `task ${i + 1}`,
    verify_commands: ['cargo test'], codex: i % 2 ? 'ok' : 'no', sensitive: i === 0, conversational: false,
  }));
  fs.writeFileSync(planIdx, JSON.stringify({ schema_version: '6.0', tasks: planTasks }));
  const r = run(['seed-tasks', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 0);
  const o = JSON.parse(r.stdout);
  assert.equal(o.seeded_tasks, 42);                 // terse: count + waves only, no full-state echo (anti-flood)
  assert.deepEqual(o.waves, [0, 1, 2, 3, 4, 5, 6]);
  assert.ok(!r.stdout.includes('cargo test'));      // routing fields never hit the screen
  const s = read(p);
  assert.equal(s.tasks.length, 42);
  assert.deepEqual(s.tasks[0], { id: 1, status: 'pending', wave: 0, files: ['src/f0.rs'] }); // minimal shell-owned shape
  assert.ok(!('description' in s.tasks[0]) && !('codex' in s.tasks[0]));                      // rich fields stay in plan.index
  // BEFORE this fix the orchestrator had to hand-write state.yml here. With tasks loaded, at
  // phase=execute decide dispatches wave 0 — NOT `complete` over an empty run.
  passGate(p, 'plan');
  assert.equal(JSON.parse(run(['set-phase', `--state=${p}`, '--phase=execute']).stdout).phase, 'execute');
  const d = JSON.parse(run(['decide', `--state=${p}`]).stdout);
  assert.equal(d.action, 'dispatch_wave');
  assert.equal(d.wave, 0);
});
test('seed-tasks: refuses to clobber a non-empty task list unless --force', () => {
  const p = tmpBundle(v8()); // v8() already carries 2 tasks
  const planIdx = path.join(path.dirname(p), 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify([{ id: 9, wave: 0, files: [] }]));
  const refused = run(['seed-tasks', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already has 2 task/);
  assert.equal(read(p).tasks.length, 2);            // untouched — no silent overwrite of in-flight statuses
  assert.equal(run(['seed-tasks', `--state=${p}`, `--plan-index=${planIdx}`, '--force']).status, 0);
  assert.deepEqual(read(p).tasks, [{ id: 9, status: 'pending', wave: 0, files: [] }]); // --force replaces
});
test('seed-tasks: a non-integer wave fails loud BEFORE writing (mirror of backfill-waves stuck-guard)', () => {
  const dir = tmpDir('mp-seedtasks3-');
  const p = path.join(dir, 'state.yml');
  run(['seed', `--state=${p}`, '--slug=x', '--topic=t', ...seedArgs(p)]);
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify([{ id: 1, wave: 0, files: [] }, { id: 2, wave: '1', files: [] }]));
  const r = run(['seed-tasks', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no integer wave.*2/);
  assert.deepEqual(read(p).tasks, []);              // guard fired before writeState — bundle untouched
});
test('seed-tasks: a task with no id fails loud (mark-task could never address it)', () => {
  const dir = tmpDir('mp-seedtasks4-');
  const p = path.join(dir, 'state.yml');
  run(['seed', `--state=${p}`, '--slug=x', '--topic=t', ...seedArgs(p)]);
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify([{ wave: 0, files: [] }]));
  const r = run(['seed-tasks', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /has no id/);
  assert.deepEqual(read(p).tasks, []);
});
test('ISSUE G: set-phase execute over 0 tasks is refused (--force advances but decide still refuses to finalize)', () => {
  // Write-side prevention + read-side backstop for the §3 ordering invariant (`mp seed-tasks` loads
  // the plan into state.tasks BEFORE `set-phase execute`). Without it the bundle carries tasks:[];
  // entering execute there is the exact shape decideNextAction would mis-finalize — a planned-but-
  // unseeded run archived as "done" (data loss). Same-class preventive: the openxcvr operator hand-
  // populated tasks first, so the wild run never hit this; this is the defensive completion of the
  // pre-execute (brainstorm|plan) guard for the phase it skipped.
  const dir = tmpDir('mp-issueg-');
  const p = path.join(dir, 'state.yml');
  run(['seed', `--state=${p}`, '--slug=lic-lock', '--topic=commercial license lock', ...seedArgs(p)]);
  captureInitialIntent(p, dir); // seeded bundle is goals_enabled — the run Intent is captured entering plan
  // (1) write guard: refuse to enter execute with 0 tasks; phase stays 'plan', nothing written.
  const refused = run(['set-phase', `--state=${p}`, '--phase=execute']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /refusing to enter 'execute' with 0 tasks/);
  assert.equal(read(p).phase, 'plan');
  // (2) --force advances the phase pointer (recovery / scripting) ...
  assert.equal(run(['set-phase', `--state=${p}`, '--phase=execute', '--force']).status, 0);
  assert.equal(read(p).phase, 'execute');
  // (3) ... but does NOT enable silent finalize: decide on the forced execute+empty bundle throws,
  //     surfaced as a clean die by the caller (NOT {action:'complete'}). The universal backstop.
  const decided = run(['decide', `--state=${p}`]);
  assert.notEqual(decided.status, 0);
  assert.match(decided.stderr, /phase is 'execute' but state\.tasks is empty/);
  // (4) seed-tasks loads the plan -> the SAME execute bundle now dispatches instead of throwing.
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify({ schema_version: '6.0', tasks: [{ id: 1, wave: 0, files: ['a.rs'], description: 'x', verify_commands: ['cargo test'] }] }));
  assert.equal(run(['seed-tasks', `--state=${p}`, `--plan-index=${planIdx}`]).status, 0);
  const d = JSON.parse(run(['decide', `--state=${p}`]).stdout);
  assert.equal(d.action, 'dispatch_wave');
  assert.equal(d.wave, 0);
});

// ---- regression coverage: the three Codex-review findings (2026-05-28) ----
test('promote-run without a phase-1 launching marker is refused (HIGH: no wave-less active_run)', () => {
  const p = tmpBundle(v8()); // active_run: null — no set-active-run was called
  const r = run(['promote-run', `--state=${p}`, '--run-id=wf_9', '--task-id=k9']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /set-active-run/);
  assert.equal(read(p).active_run, null); // state untouched — nothing orphaned
});
test('decide refuses a wave-less active_run (HIGH: fail loud, never finalize while tasks pend)', () => {
  const p = tmpBundle(v8({ active_run: { run_id: 'wf_x', task_id: 'k', wave: null } }));
  const r = run(['decide', `--state=${p}`]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /non-integer wave/);
});
test('mark-task refuses an unknown id and an invalid status (MEDIUM: no phantom success)', () => {
  const p = tmpBundle(v8());
  const unknown = run(['mark-task', `--state=${p}`, '--id=99', '--status=done']);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /no task with id/);
  assert.deepEqual(read(p).tasks.map((t) => t.status), ['pending', 'pending']); // unchanged
  const bad = run(['mark-task', `--state=${p}`, '--id=1', '--status=DONE']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /invalid --status/);
});
test('backfill-waves fails loud when a pending task stays wave-less (LOW: no phantom success)', () => {
  const dir = tmpDir('mp-bf2-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({ tasks: [
    { id: 1, status: 'pending', wave: null, files: [] },
    { id: 2, status: 'pending', wave: null, files: [] },
  ] })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify([{ id: 1, wave: 0, files: ['a'] }])); // omits id 2
  const r = run(['backfill-waves', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /still have no integer wave/);
});
test('applyPlanIndex matches across id type (LOW: string plan id vs numeric state id)', () => {
  const state = { tasks: [{ id: 1, status: 'pending', wave: null, files: [] }] };
  const r = applyPlanIndex(state, [{ id: '1', wave: 3, files: ['x'] }]); // string id on the plan side
  assert.equal(r.tasks[0].wave, 3);
  assert.deepEqual(r.tasks[0].files, ['x']);
});

// ---- fresh-eyes review follow-up (2026-05-28): the set-active-run origin guard + backfill message ----
test('set-active-run refuses a non-integer wave at the origin (MEDIUM: a bad --wave never persists to wedge decide)', () => {
  const p = tmpBundle(v8());
  const bad = run(['set-active-run', `--state=${p}`, '--wave=2.0']); // float string — not an integer
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--wave must be an integer/);
  assert.equal(read(p).active_run, null); // state untouched — nothing persisted to throw on the next decide
  assert.notEqual(run(['set-active-run', `--state=${p}`, '--wave']).status, 0); // bare --wave (boolean) also refused
  // happy path still works: an integer wave writes the phase-1 launching marker
  assert.deepEqual(JSON.parse(run(['set-active-run', `--state=${p}`, '--wave=0']).stdout).active_run, { wave: 0, phase: 'launching' });
});
test('backfill-waves: a present-but-string wave is caught and named (LOW: message covers non-integer, not just missing)', () => {
  const dir = tmpDir('mp-bf3-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8({ tasks: [{ id: 1, status: 'pending', wave: null, files: [] }] })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify([{ id: 1, wave: '0', files: ['a'] }])); // wave is a STRING, not 0
  const r = run(['backfill-waves', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /non-integer wave value/); // the clarified message names this cause
});

// ============================================================================
// GitHub coordination CLI subcommands (§7.3) — task 6 additions
// ============================================================================

// ---- helpers ----
function makeIssueFixture(taskId, labels, depsOverride) {
  // Build a minimal issue object with a metadata-bearing body, suitable for CLI input.
  // The body encodes the given taskId + deps; callers supply labels.
  const task = { id: taskId, deps: depsOverride ?? [] };
  // Build the body by calling gh-issue-body via the CLI (A2 round-trip), so the helper
  // uses the same serialization path under test.
  const bodyResult = run(['gh-issue-body',
    `--task=${JSON.stringify(task)}`,
    '--run-slug=test-run',
  ]);
  if (bodyResult.status !== 0) throw new Error(`makeIssueFixture failed: ${bodyResult.stderr}`);
  return { body: bodyResult.stdout.trimEnd(), labels };
}

// ---- A2: gh-issue-body / parse-issue CLI round-trip ----
test('A2 CLI: gh-issue-body emits a markdown body containing the task metadata block', () => {
  const task = { id: 7, description: 'Implement coordinator', files: ['lib/github-coord.mjs'], verify_commands: ['node --test'], deps: ['3', '4'] };
  const r = run(['gh-issue-body',
    `--task=${JSON.stringify(task)}`,
    '--run-slug=my-run',
    '--contract-ref=mp-coord/my-run/abc123',
    '--integration-branch=mp-int/my-run',
    '--base-sha=deadbeef',
    '--plan-hash=abc123',
    '--wave=2',
  ]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /T7: Implement coordinator/);
  assert.match(r.stdout, /<!-- mp-coord-meta/);
  assert.match(r.stdout, /mp-coord-meta -->/);
  assert.match(r.stdout, /"run_slug":"my-run"/);
  assert.match(r.stdout, /"task_id":"7"/);
  assert.match(r.stdout, /"wave":2/);
});

test('A2 CLI: parse-issue reads body from stdin and returns parsed metadata JSON', () => {
  const task = { id: 42, description: 'parse me', files: ['x.mjs'], verify_commands: ['true'], deps: ['1'] };
  const bodyR = run(['gh-issue-body', `--task=${JSON.stringify(task)}`, '--run-slug=slugA', '--plan-hash=hash1', '--base-sha=sha1', '--wave=3']);
  assert.equal(bodyR.status, 0);
  // pipe the body back through parse-issue
  const parseR = run(['parse-issue'], { input: bodyR.stdout });
  assert.equal(parseR.status, 0);
  const meta = JSON.parse(parseR.stdout);
  assert.equal(meta.run_slug, 'slugA');
  assert.equal(meta.task_id, '42');
  assert.equal(meta.plan_hash, 'hash1');
  assert.equal(meta.base_sha, 'sha1');
  assert.equal(meta.wave, 3);
  assert.deepEqual(meta.files, ['x.mjs']);
  assert.deepEqual(meta.verify_commands, ['true']);
  assert.deepEqual(meta.deps, ['1']);
});

test('A2 CLI: gh-issue-body/parse-issue round-trip preserves all fields (end-to-end A2)', () => {
  const task = { id: 99, description: 'round-trip', files: ['a.mjs', 'b.mjs'], verify_commands: ['npm test', 'true'], deps: ['10', '11'] };
  const opts = { runSlug: 'rt-run', contractRef: 'mp-coord/rt-run/xyz', integrationBranch: 'mp-int/rt-run', baseSha: 'cafebabe', planHash: 'hashXYZ', wave: 5 };
  const bodyR = run(['gh-issue-body',
    `--task=${JSON.stringify(task)}`,
    `--run-slug=${opts.runSlug}`,
    `--contract-ref=${opts.contractRef}`,
    `--integration-branch=${opts.integrationBranch}`,
    `--base-sha=${opts.baseSha}`,
    `--plan-hash=${opts.planHash}`,
    `--wave=${opts.wave}`,
  ]);
  assert.equal(bodyR.status, 0);
  const parseR = run(['parse-issue'], { input: bodyR.stdout });
  assert.equal(parseR.status, 0);
  const meta = JSON.parse(parseR.stdout);
  assert.equal(meta.run_slug, opts.runSlug);
  assert.equal(meta.task_id, '99');
  assert.equal(meta.contract_ref, opts.contractRef);
  assert.equal(meta.integration_branch, opts.integrationBranch);
  assert.equal(meta.base_sha, opts.baseSha);
  assert.equal(meta.plan_hash, opts.planHash);
  assert.equal(meta.wave, opts.wave);
  assert.deepEqual(meta.files, task.files);
  assert.deepEqual(meta.verify_commands, task.verify_commands);
  assert.deepEqual(meta.deps, task.deps);
});

test('A2 CLI: gh-issue-body fails without --task; parse-issue fails on body without metadata block', () => {
  // missing --task
  const noTask = run(['gh-issue-body', '--run-slug=x']);
  assert.notEqual(noTask.status, 0);
  assert.match(noTask.stderr, /missing required --task/);
  // parse-issue on a plain body
  const noMeta = run(['parse-issue'], { input: 'just a plain issue body with no metadata\n' });
  assert.notEqual(noMeta.status, 0);
  assert.match(noMeta.stderr, /no mp-coord-meta block/);
});

// ---- A3: validate-claim accept/reject ----
test('A3 CLI: validate-claim returns won for sole assignee + mp:claimed label + no PRs', () => {
  const issue = { assignees: ['alice'], labels: ['mp:claimed'], state: 'open' };
  const r = run(['validate-claim', `--issue=${JSON.stringify(issue)}`, '--actor=alice', '--prs=[]']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).result, 'won');
});

test('A3 CLI: validate-claim returns lost when another assignee holds the claim', () => {
  const issue = { assignees: ['bob'], labels: ['mp:claimed'], state: 'open' };
  const r = run(['validate-claim', `--issue=${JSON.stringify(issue)}`, '--actor=alice']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).result, 'lost');
});

test('A3 CLI: validate-claim returns lost when label is mp:open (not yet claimed)', () => {
  const issue = { assignees: ['alice'], labels: ['mp:open'] };
  const r = run(['validate-claim', `--issue=${JSON.stringify(issue)}`, '--actor=alice']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).result, 'lost');
});

test('A3 CLI: validate-claim returns lost when an existing PR is present', () => {
  const issue = { assignees: ['alice'], labels: ['mp:claimed'], state: 'open' };
  const prs = [{ number: 42, state: 'open' }];
  const r = run(['validate-claim', `--issue=${JSON.stringify(issue)}`, '--actor=alice', `--prs=${JSON.stringify(prs)}`]);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).result, 'lost');
});

test('A3 CLI: validate-claim returns lost for multiple assignees (race condition)', () => {
  const issue = { assignees: ['alice', 'bob'], labels: ['mp:claimed'] };
  const r = run(['validate-claim', `--issue=${JSON.stringify(issue)}`, '--actor=alice']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).result, 'lost');
});

test('A3 CLI: validate-claim same-assignee re-claim returns won (idempotent recover)', () => {
  // alice re-claims after a crash — sole assignee, mp:claimed present, no existing PRs
  const issue = { assignees: ['alice'], labels: ['mp:claimed'], state: 'open' };
  const r = run(['validate-claim', `--issue=${JSON.stringify(issue)}`, '--actor=alice', '--prs=[]']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).result, 'won');
});

test('A3 CLI: validate-claim fails on missing required flags', () => {
  const issue = { assignees: ['alice'], labels: ['mp:claimed'] };
  const noActor = run(['validate-claim', `--issue=${JSON.stringify(issue)}`]);
  assert.notEqual(noActor.status, 0);
  assert.match(noActor.stderr, /missing required --actor/);
  const noIssue = run(['validate-claim', '--actor=alice']);
  assert.notEqual(noIssue.status, 0);
  assert.match(noIssue.stderr, /missing required --issue/);
});

// ---- A4: select-claimable disjoint-file and wave-order (dep satisfaction) guarantees ----
test('A4 CLI: select-claimable returns all open issues with no deps and no merged tasks', () => {
  const issues = [
    makeIssueFixture(1, ['mp:open']),
    makeIssueFixture(2, ['mp:open']),
  ];
  const r = run(['select-claimable', `--issues=${JSON.stringify(issues)}`, '--merged=[]']);
  assert.equal(r.status, 0);
  const { claimable } = JSON.parse(r.stdout);
  assert.equal(claimable.length, 2);
});

test('A4 CLI: select-claimable excludes claimed/pr-open/closed issues', () => {
  const issues = [
    makeIssueFixture(1, ['mp:open']),
    makeIssueFixture(2, ['mp:claimed']),
    makeIssueFixture(3, ['mp:pr-open']),
    makeIssueFixture(4, ['mp:closed']),
  ];
  const r = run(['select-claimable', `--issues=${JSON.stringify(issues)}`]);
  assert.equal(r.status, 0);
  const { claimable } = JSON.parse(r.stdout);
  assert.equal(claimable.length, 1);
  // Only task 1 (mp:open) is claimable
  const parseR = run(['parse-issue'], { input: claimable[0].body });
  assert.equal(JSON.parse(parseR.stdout).task_id, '1');
});

test('A4 CLI: wave-order guarantee — issues with unsatisfied deps are gated out', () => {
  // Issues for tasks in a later wave with deps on earlier wave tasks.
  // File-disjointness is a plan-build property; we assert dep-gating enforces wave ordering.
  const issues = [
    makeIssueFixture(10, ['mp:open'], ['5', '6']), // deps 5 and 6 not yet merged
    makeIssueFixture(11, ['mp:open'], ['5']),       // dep 5 not merged
    makeIssueFixture(12, ['mp:open'], []),           // no deps → claimable regardless of wave
  ];
  // No merged tasks → only task 12 (no deps) is claimable
  const blocked = run(['select-claimable', `--issues=${JSON.stringify(issues)}`, '--merged=[]']);
  assert.equal(blocked.status, 0);
  const blockedResult = JSON.parse(blocked.stdout);
  assert.equal(blockedResult.claimable.length, 1);
  const bMeta = JSON.parse(run(['parse-issue'], { input: blockedResult.claimable[0].body }).stdout);
  assert.equal(bMeta.task_id, '12');

  // Once deps 5 and 6 are merged, both tasks 10 and 11 become claimable
  const satisfied = run(['select-claimable', `--issues=${JSON.stringify(issues)}`, `--merged=${JSON.stringify(['5', '6'])}`]);
  assert.equal(satisfied.status, 0);
  assert.equal(JSON.parse(satisfied.stdout).claimable.length, 3);
});

test('A4 CLI: disjoint-file guarantee — two wave-0 tasks with distinct files are both claimable concurrently', () => {
  // File disjointness is a plan-build property (§6) — NOT computed by selectClaimableUnits.
  // This test verifies that the CLI returns both issues when no deps exist, confirming that
  // concurrent claiming is possible for disjoint-file tasks (the plan builder's guarantee survives
  // the selection step unchanged).
  const issues = [
    { ...makeIssueFixture(20, ['mp:open']), files: ['lib/a.mjs'] }, // disjoint file set
    { ...makeIssueFixture(21, ['mp:open']), files: ['lib/b.mjs'] }, // disjoint file set
  ];
  const r = run(['select-claimable', `--issues=${JSON.stringify(issues)}`, '--merged=[]']);
  assert.equal(r.status, 0);
  const { claimable } = JSON.parse(r.stdout);
  // Both are claimable — disjoint files means no concurrency risk
  assert.equal(claimable.length, 2);
});

test('A4 CLI: --plan-deps override wins over body deps', () => {
  // Issue body says dep '99' (not merged), but planIndexDeps says no deps for task 30
  const issues = [makeIssueFixture(30, ['mp:open'], ['99'])]; // body says dep 99
  const planDeps = { '30': [] }; // override: no deps
  const r = run(['select-claimable', `--issues=${JSON.stringify(issues)}`, `--plan-deps=${JSON.stringify(planDeps)}`]);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).claimable.length, 1, '--plan-deps override should make the issue claimable');
});

test('A4 CLI: select-claimable returns empty on non-array or empty issues', () => {
  const r = run(['select-claimable', '--issues=[]']);
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).claimable, []);
});

// ---- A6: reconcile-integration idempotence ----

function makeGhIssueForReconcile(taskId, merged, prNumber, mergeSha) {
  // Build a gh-style issue object whose body has the mp-coord-meta block for the given taskId.
  const bodyR = run(['gh-issue-body', `--task=${JSON.stringify({ id: taskId })}`, '--run-slug=run']);
  if (bodyR.status !== 0) throw new Error(`makeGhIssueForReconcile failed: ${bodyR.stderr}`);
  return {
    number: 100 + Number(taskId),
    body: bodyR.stdout.trimEnd(),
    state: merged ? 'closed' : 'open',
    labels: merged ? ['mp:closed'] : ['mp:pr-open'],
    pr: merged
      ? { merged: true, number: prNumber, merge_sha: mergeSha }
      : { merged: false, number: prNumber },
  };
}

test('A6 CLI: reconcile-integration emits mark_done for merged-but-not-local-done task', () => {
  const p = tmpBundle(v8({
    tasks: [
      { id: 1, status: 'pending', wave: 0, files: ['a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['b.txt'] },
    ],
    coordination: {
      issue_map: {
        '1': { issue: 101, pr: 201, merge_sha: null, status: 'pr-open' },
        '2': { issue: 102, pr: 202, merge_sha: null, status: 'pr-open' },
      },
    },
  }));
  const ghIssues = [
    makeGhIssueForReconcile('1', true, 201, 'sha-abc'),  // merged
    makeGhIssueForReconcile('2', false, 202, null),       // not merged
  ];
  const r = run(['reconcile-integration', `--state=${p}`], { input: JSON.stringify(ghIssues) });
  assert.equal(r.status, 0);
  const { actions } = JSON.parse(r.stdout);
  const markDone = actions.filter((a) => a.action === 'mark_done');
  assert.equal(markDone.length, 1);
  assert.equal(markDone[0].task_id, '1');
  assert.equal(markDone[0].merge_sha, 'sha-abc');
  // read-only: the bundle's task statuses are unchanged
  const state = read(p);
  assert.deepEqual(state.tasks.map((t) => t.status), ['pending', 'pending']);
});

test('A6 CLI: reconcile-integration emits surface for locally-done-but-not-merged task', () => {
  const p = tmpBundle(v8({
    tasks: [
      { id: 1, status: 'done', wave: 0, files: ['a.txt'] },  // done locally
      { id: 2, status: 'pending', wave: 1, files: ['b.txt'] },
    ],
    coordination: {
      issue_map: {
        '1': { issue: 101, pr: 201, merge_sha: null, status: 'pr-open' },
        '2': { issue: 102, pr: 202, merge_sha: null, status: 'pr-open' },
      },
    },
  }));
  const ghIssues = [
    makeGhIssueForReconcile('1', false, 201, null),  // NOT merged on GitHub
    makeGhIssueForReconcile('2', false, 202, null),
  ];
  const r = run(['reconcile-integration', `--state=${p}`], { input: JSON.stringify(ghIssues) });
  assert.equal(r.status, 0);
  const { actions } = JSON.parse(r.stdout);
  const surface = actions.filter((a) => a.action === 'surface');
  assert.equal(surface.length, 1);
  assert.equal(surface[0].task_id, '1');
  assert.equal(surface[0].reason, 'locally-done-but-not-merged');
});

test('A6 CLI: reconcile-integration idempotence — applying mark_done then re-running yields zero new mark_done', () => {
  const p = tmpBundle(v8({
    tasks: [
      { id: 1, status: 'pending', wave: 0, files: ['a.txt'] },
      { id: 2, status: 'pending', wave: 1, files: ['b.txt'] },
    ],
    coordination: {
      issue_map: {
        '1': { issue: 101, pr: 201, merge_sha: null, status: 'pr-open' },
        '2': { issue: 102, pr: 202, merge_sha: null, status: 'pr-open' },
      },
    },
  }));
  const ghIssues = [
    makeGhIssueForReconcile('1', true, 201, 'sha-abc'),
    makeGhIssueForReconcile('2', true, 202, 'sha-def'),
  ];
  // First reconcile: both tasks need mark_done
  const r1 = run(['reconcile-integration', `--state=${p}`], { input: JSON.stringify(ghIssues) });
  assert.equal(r1.status, 0);
  const actions1 = JSON.parse(r1.stdout).actions.filter((a) => a.action === 'mark_done');
  assert.equal(actions1.length, 2);

  // Apply the mark_done actions via mark-task (the shell would do this)
  for (const action of actions1) {
    const mr = run(['mark-task', `--state=${p}`, `--id=${action.task_id}`, '--status=done']);
    assert.equal(mr.status, 0);
  }

  // Second reconcile: same GitHub state, tasks now done → zero new mark_done
  const r2 = run(['reconcile-integration', `--state=${p}`], { input: JSON.stringify(ghIssues) });
  assert.equal(r2.status, 0);
  const markDone2 = JSON.parse(r2.stdout).actions.filter((a) => a.action === 'mark_done');
  assert.equal(markDone2.length, 0, 'idempotent: no new mark_done actions after applying them');
});

test('A6 CLI: reconcile-integration emits no actions when local and GitHub agree (both done)', () => {
  const p = tmpBundle(v8({
    tasks: [{ id: 1, status: 'done', wave: 0, files: ['a.txt'] }],
    coordination: {
      issue_map: { '1': { issue: 101, pr: 201, merge_sha: 'sha-xyz', status: 'merged' } },
    },
  }));
  const ghIssues = [makeGhIssueForReconcile('1', true, 201, 'sha-xyz')];
  const r = run(['reconcile-integration', `--state=${p}`], { input: JSON.stringify(ghIssues) });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).actions, []);
});

// ---- coord-status: READ-ONLY snapshot ----
test('coord-status: returns null coordination when not a coordinated run', () => {
  const p = tmpBundle(v8()); // no coordination field
  const r = run(['coord-status', `--state=${p}`]);
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { coordination: null });
});

test('coord-status: returns the coordination object when present', () => {
  const coord = {
    mode: 'github',
    contract_ref: 'mp-coord/my-run/abc',
    integration_branch: 'mp-int/my-run',
    current_wave: 1,
    published_waves: [0],
    issue_map: {},
  };
  const p = tmpBundle(v8({ coordination: coord }));
  const r = run(['coord-status', `--state=${p}`]);
  assert.equal(r.status, 0);
  const { coordination } = JSON.parse(r.stdout);
  assert.equal(coordination.mode, 'github');
  assert.equal(coordination.contract_ref, 'mp-coord/my-run/abc');
  assert.equal(coordination.integration_branch, 'mp-int/my-run');
  assert.equal(coordination.current_wave, 1);
  assert.deepEqual(coordination.published_waves, [0]);
});

test('coord-status: is read-only (does not write to state)', () => {
  const p = tmpBundle(v8());
  const before = fs.readFileSync(p, 'utf8');
  run(['coord-status', `--state=${p}`]);
  const after = fs.readFileSync(p, 'utf8');
  assert.equal(before, after, 'coord-status must not modify the bundle');
});

// --- prepare-wave: the governed-class fabric payload (C6), with the dormant qctl seam ---
// C6 deleted the legacy pre-resolved target/eligible/reason routing brain: prepareWave now emits the
// lean class-only fabric payload {id, description, files, verify_commands, class} unconditionally,
// with routing deferred to core resolve/guard via the seam (resolveTaskClass -> FABRIC_DEFAULT_CLASS
// for an unpinned task). backend/target/reason are absent by construction. The ONE exception is the
// dormant qctl discriminator, attached only when config.implementer.qctl.enabled === true AND the
// task is qctlEligible (allowlist covers the files); the {kind:'agent'} downgrade is OMITTED entirely.
//
// buildSeedState never emits `implementer`, so the default is byte-identical. loadPlanTasks seeds
// state.tasks[].files FROM plan.index (lib/bundle.mjs), so a REAL bundle's state and plan file sets
// are identical by construction. The generic v8() uses a.txt/b.txt while planIndexFixture() uses
// src/*.mjs — independently authored, a shape that never co-occurs live — so these align the state
// files to the plan fixture, the in-sync shape prepareWave's dispatch-time plan/state divergence gate
// (lib/wave.mjs) expects. (Waves stay v8's: task 1 wave 0, task 2 wave 1.)
const v8AlignedToPlanFixture = (over = {}) => v8({
  tasks: [
    { id: 1, status: 'pending', wave: 0, files: ['src/greet.mjs'] },
    { id: 2, status: 'pending', wave: 1, files: ['src/farewell.mjs'] },
  ],
  ...over,
});
test('prepare-wave: default (no implementer in state) -> lean governed-class payload, no backend/target/reason', () => {
  const dir = tmpDir('mp-backend-default-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8AlignedToPlanFixture()));  // task 1 wave 0 (files match plan)
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  const pw = JSON.parse(run(['prepare-wave', `--state=${p}`, `--plan-index=${planIdx}`, '--wave=0']).stdout);
  assert.ok(pw.tasks.length >= 1);
  for (const t of pw.tasks) {
    assert.equal(t.class, 'bounded-edit', 'unpinned task carries the governed default class');
    assert.equal(t.backend, undefined, 'no pre-baked backend on the lean fabric payload');
    assert.equal(t.target, undefined, 'no pre-resolved target (C6)');
    assert.equal(t.reason, undefined, 'no routing reason (C6)');
  }
});

test('prepare-wave: qctl.enabled=true with no --repos-allowlist wired -> no backend discriminator (predicate dormant until flip-time loader)', () => {
  // bin/masterplan.mjs calls prepareWave with 5 args (no reposAllowlist) — the production
  // allowlist loader is a deliberate flip-time precondition (see plan.index task C.flag-flip),
  // NOT implemented in this build. With the flag on but no allowlist threaded through, the
  // qctlEligible gate (lib/wave.mjs) fail-closes and the {kind:'agent'} downgrade is OMITTED —
  // the payload stays byte-identical to the unarmed shape. The qctl-positive descriptor
  // (scope==task.files, deliver=patch) is proven at the lib level in test/wave.test.mjs with a
  // fixture allowlist passed directly to prepareWave.
  const dir = tmpDir('mp-backend-qctl-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8AlignedToPlanFixture({ implementer: { qctl: { enabled: true } } })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  const pw = JSON.parse(run(['prepare-wave', `--state=${p}`, `--plan-index=${planIdx}`, '--wave=0']).stdout);
  const t1 = pw.tasks.find((t) => t.id === 1);
  assert.equal(t1.class, 'bounded-edit');
  assert.equal(t1.backend, undefined, 'dormant qctl seam leaves the payload unadorned');
});

// flag-flip precondition #5: the production --repos-allowlist loader. prepare-wave now parses an
// optional --repos-allowlist (JSON = parsed repos.yml) and threads it as prepareWave's 6th arg, so
// with the flag ON the qctlEligible gate can finally pass. This is the wire the line-1025 test noted
// as deliberately absent; it is now present.
test('prepare-wave: qctl.enabled=true WITH --repos-allowlist covering the task files -> backend {kind:qctl}', () => {
  const dir = tmpDir('mp-backend-qctl-allow-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8AlignedToPlanFixture({ implementer: { qctl: { enabled: true } } })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  // task 1's plan.index files are ['src/greet.mjs'] (verify ['true'], non-infra) — covered by the glob.
  const allowlist = JSON.stringify({ 'test-repo': { scope: ['src/greet.mjs', 'src/**'] } });

  const pw = JSON.parse(run([
    'prepare-wave', `--state=${p}`, `--plan-index=${planIdx}`, '--wave=0', `--repos-allowlist=${allowlist}`,
  ]).stdout);
  const t1 = pw.tasks.find((t) => t.id === 1);
  assert.equal(t1.backend.kind, 'qctl');
  assert.deepEqual(t1.backend.scope, ['src/greet.mjs']);   // task 1's plan.index files
  assert.deepEqual(t1.backend.verify, ['true']);           // task 1's verify_commands
  assert.equal(t1.backend.deliver, 'patch');

  // Negative control: the gate is genuinely consulted (not flag-only). An allowlist that does NOT
  // cover the files fail-closes — and under C6 the {kind:'agent'} downgrade is OMITTED entirely, so
  // the payload reverts to the lean class-only shape (no backend field at all).
  const noCover = JSON.stringify({ 'test-repo': { scope: ['other/**'] } });
  const pw2 = JSON.parse(run([
    'prepare-wave', `--state=${p}`, `--plan-index=${planIdx}`, '--wave=0', `--repos-allowlist=${noCover}`,
  ]).stdout);
  const t2 = pw2.tasks.find((t) => t.id === 1);
  assert.equal(t2.class, 'bounded-edit');
  assert.equal(t2.backend, undefined, 'ineligible task: no backend discriminator (C6 omits the agent downgrade)');
});

test('prepare-wave: a malformed --repos-allowlist (not JSON) exits non-zero with a hint', () => {
  const dir = tmpDir('mp-backend-qctl-badjson-');
  const p = path.join(dir, 'state.yml');
  fs.writeFileSync(p, serializeState(v8AlignedToPlanFixture({ implementer: { qctl: { enabled: true } } })));
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  const r = run(['prepare-wave', `--state=${p}`, `--plan-index=${planIdx}`, '--wave=0', '--repos-allowlist=not-json']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /repos-allowlist.*JSON/);
});

// ---- qctl async-loop subcommands (§6) ----

// ---- record-qctl-job: durable job_id persistence (the CD-7 single-writer path) ----
test('record-qctl-job: round-trips a durable job_id to state.qctl_jobs[task_id]', () => {
  const p = tmpBundle(v8());
  const r = run(['record-qctl-job', `--state=${p}`, '--task-id=1', '--job-id=qwen-job-0042', '--key=abc123']);
  assert.equal(r.status, 0, `expected exit 0, got stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.task_id, '1');
  assert.equal(out.job_id, 'qwen-job-0042');
  assert.equal(out.key, 'abc123');

  // Verify durable persistence: the key round-trips through serializeState/parseState
  const state = read(p);
  assert.ok(state.qctl_jobs && typeof state.qctl_jobs === 'object', 'qctl_jobs must be persisted');
  assert.equal(state.qctl_jobs['1'].job_id, 'qwen-job-0042');
  assert.equal(state.qctl_jobs['1'].key, 'abc123');
});

test('record-qctl-job: idempotent re-write with same data (overwrite is byte-identical)', () => {
  const p = tmpBundle(v8());
  run(['record-qctl-job', `--state=${p}`, '--task-id=2', '--job-id=qwen-job-0099', '--key=deadbeef']);
  // Second call with identical args
  const r2 = run(['record-qctl-job', `--state=${p}`, '--task-id=2', '--job-id=qwen-job-0099', '--key=deadbeef']);
  assert.equal(r2.status, 0);
  const state = read(p);
  assert.equal(state.qctl_jobs['2'].job_id, 'qwen-job-0099');
  assert.equal(state.qctl_jobs['2'].key, 'deadbeef');
});

test('record-qctl-job: multiple tasks stored independently', () => {
  const p = tmpBundle(v8());
  run(['record-qctl-job', `--state=${p}`, '--task-id=1', '--job-id=job-A', '--key=key-A']);
  run(['record-qctl-job', `--state=${p}`, '--task-id=2', '--job-id=job-B', '--key=key-B']);
  const state = read(p);
  assert.equal(state.qctl_jobs['1'].job_id, 'job-A');
  assert.equal(state.qctl_jobs['2'].job_id, 'job-B');
});

test('record-qctl-job: fails on missing required flags', () => {
  const p = tmpBundle(v8());
  const noJobId = run(['record-qctl-job', `--state=${p}`, '--task-id=1', '--key=k']);
  assert.notEqual(noJobId.status, 0);
  assert.match(noJobId.stderr, /missing required --job-id/);
  const noKey = run(['record-qctl-job', `--state=${p}`, '--task-id=1', '--job-id=j']);
  assert.notEqual(noKey.status, 0);
  assert.match(noKey.stderr, /missing required --key/);
});

// ---- enqueue-key: idempotency check (upsert → record → reuse) ----
test('enqueue-key: no prior job -> action:upsert with key, job:null', () => {
  const p = tmpBundle(v8());
  const r = run(['enqueue-key', `--state=${p}`, '--run-slug=my-run', '--wave=0', '--task-id=1', '--base=abc123sha']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.action, 'upsert');
  assert.match(out.key, /^[0-9a-f]{64}$/);
  assert.equal(out.job, null);
});

test('enqueue-key: idempotent under a repeated call — record-qctl-job then re-enqueue -> action:reuse', () => {
  const p = tmpBundle(v8());
  // First call: no job stored yet → upsert
  const r1 = run(['enqueue-key', `--state=${p}`, '--run-slug=my-run', '--wave=0', '--task-id=1', '--base=sha-abc', '--scope=["lib/a.mjs"]']);
  assert.equal(r1.status, 0);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.action, 'upsert');

  // Shell "mints" a job_id and persists it
  const fakeJobId = 'qwen-job-0001';
  const recR = run(['record-qctl-job', `--state=${p}`, '--task-id=1', `--job-id=${fakeJobId}`, `--key=${out1.key}`]);
  assert.equal(recR.status, 0);

  // Second call with SAME tuple → action:reuse, job contains the stored entry
  const r2 = run(['enqueue-key', `--state=${p}`, '--run-slug=my-run', '--wave=0', '--task-id=1', '--base=sha-abc', '--scope=["lib/a.mjs"]']);
  assert.equal(r2.status, 0);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.action, 'reuse', 'same tuple after record-qctl-job must return reuse');
  assert.equal(out2.job.job_id, fakeJobId);
  assert.equal(out2.key, out1.key, 'key must be stable across repeated calls with same inputs');
});

test('enqueue-key: drifted base SHA -> action:upsert (new identity)', () => {
  const p = tmpBundle(v8());
  // Record a job for the first base
  const r1 = run(['enqueue-key', `--state=${p}`, '--run-slug=my-run', '--wave=0', '--task-id=1', '--base=base-sha-1']);
  const key1 = JSON.parse(r1.stdout).key;
  run(['record-qctl-job', `--state=${p}`, '--task-id=1', '--job-id=job-1', `--key=${key1}`]);
  // Now call with a DIFFERENT base SHA — must upsert (new identity)
  const r2 = run(['enqueue-key', `--state=${p}`, '--run-slug=my-run', '--wave=0', '--task-id=1', '--base=base-sha-2']);
  assert.equal(r2.status, 0);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.action, 'upsert', 'drifted base must trigger upsert');
  assert.notEqual(out2.key, key1);
});

// ---- artifact-verify: integrity check and digest projection ----
test('artifact-verify: verifyArtifact mode — matching digest -> ok:true', () => {
  const dir = tmpDir('mp-av-');
  const patchContent = '--- a/foo.js\n+++ b/foo.js\n@@ -1 +1 @@\n-old\n+new\n';
  const patchFile = path.join(dir, 'patch.txt');
  fs.writeFileSync(patchFile, patchContent);
  const declared = createHash('sha256').update(patchContent, 'utf8').digest('hex');
  const r = run(['artifact-verify', `--declared-sha256=${declared}`, `--bytes-file=${patchFile}`]);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.reason, null);
});

test('artifact-verify: verifyArtifact mode — mismatched digest -> ok:false, reason:sha256-mismatch', () => {
  const dir = tmpDir('mp-av2-');
  const patchFile = path.join(dir, 'patch.txt');
  fs.writeFileSync(patchFile, 'correct bytes');
  const wrongDigest = 'a'.repeat(64);
  const r = run(['artifact-verify', `--declared-sha256=${wrongDigest}`, `--bytes-file=${patchFile}`]);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'sha256-mismatch');
});

test('artifact-verify: parseQctlDigest mode (--result=JSON) -> task_id + status + files_changed + summary', () => {
  const result = JSON.stringify({ task_id: 5, status: 'accepted', files_changed: ['a.mjs'], summary: 'ok', extra: 'ignored' });
  const r = run(['artifact-verify', `--result=${result}`]);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.task_id, 5);
  assert.equal(out.status, 'accepted');
  assert.deepEqual(out.files_changed, ['a.mjs']);
  assert.equal(out.summary, 'ok');
  // extra fields are dropped
  assert.ok(!('extra' in out));
});

// ---- status-map: §6.2 qctl producer status mapping ----
test('status-map: accepted -> task_status:done, flags:[]', () => {
  const r = run(['status-map', '--producer-status=accepted']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.task_status, 'done');
  assert.deepEqual(out.flags, []);
  assert.equal(out.producer_status, 'accepted');
});

test('status-map: review -> task_status:done, flags:[claude-review]', () => {
  const r = run(['status-map', '--producer-status=review']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.task_status, 'done');
  assert.deepEqual(out.flags, ['claude-review']);
});

test('status-map: dead-letter -> task_status:failed', () => {
  const r = run(['status-map', '--producer-status=dead-letter']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).task_status, 'failed');
});

test('status-map: accepted + apply-ok=false -> task_status:blocked (override)', () => {
  const r = run(['status-map', '--producer-status=accepted', '--apply-ok=false']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).task_status, 'blocked');
});

test('status-map: accepted + d6-ok=false -> task_status:failed (override)', () => {
  const r = run(['status-map', '--producer-status=accepted', '--d6-ok=false']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).task_status, 'failed');
});

// ---- base-drift: §6.3 base-drift requeue decision ----
test('base-drift: matching SHAs -> action:apply, requeueBase:null', () => {
  const r = run(['base-drift', '--recorded-base=abc123', '--current-head=abc123']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.action, 'apply');
  assert.equal(out.requeueBase, null);
});

test('base-drift: differing SHAs -> action:requeue, requeueBase=currentHead', () => {
  const r = run(['base-drift', '--recorded-base=old-sha', '--current-head=new-sha']);
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.action, 'requeue');
  assert.equal(out.requeueBase, 'new-sha');
});

test('base-drift: missing recorded-base -> action:requeue (safety-first)', () => {
  const r = run(['base-drift', '--recorded-base=', '--current-head=some-head']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).action, 'requeue');
});

// ---- integration: pre-execute gate enforcement (the adversarial-triage hardening) ----
// Helpers local to this block: build a plan-phase bundle (tasks:[] to dodge the clobber guard) with the
// required artifacts on disk so the plan gate is satisfiable.
function planBundleWithArtifacts() {
  const p = tmpBundle(v8({ phase: 'plan', tasks: [] }));
  const dir = path.dirname(p);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\nreal spec\n');
  fs.writeFileSync(path.join(dir, 'plan.md'), '# plan\nreal plan\n');
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  return { p, dir, planIdx };
}

test('gate: unsatisfied set-phase→plan exits 3 with a run_gate_review op and does NOT advance phase', () => {
  const p = tmpBundle(v8());
  const dir = path.dirname(p);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\nreal\n');
  const before = read(p).phase;
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 3, `expected exit 3, got ${r.status}: ${r.stderr}`);
  const op = JSON.parse(r.stdout);
  assert.equal(op.op, 'run_gate_review');
  assert.equal(op.gate, 'spec');
  assert.deepEqual(op.artifacts, ['spec.md']);
  assert.equal(read(p).phase, before, 'phase must be unchanged when the gate refuses');
});

test('gate: unsatisfied load-plan exits 3 AFTER index validation and writes no tasks', () => {
  const { p, planIdx } = planBundleWithArtifacts();
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 3, `expected exit 3, got ${r.status}: ${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).gate, 'plan');
  assert.equal(read(p).tasks.length, 0, 'no tasks materialized when the gate refuses');
});

test('gate: editing spec.md re-arms the spec gate (a stale review no longer satisfies it)', () => {
  const p = tmpBundle(v8());
  passGate(p, 'spec'); // records done at the current spec.md hash
  // set-phase would pass now; mutate the reviewed artifact and it must re-arm.
  fs.appendFileSync(path.join(path.dirname(p), 'spec.md'), '\nNEW CONTENT after review\n');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 3, 'editing spec.md must re-arm the gate');
  assert.equal(JSON.parse(r.stdout).gate, 'spec');
});

test('gate: editing ONLY plan_hash/generated_at does NOT re-arm the plan gate (they are normalized out)', () => {
  const { p, planIdx } = planBundleWithArtifacts();
  passGate(p, 'plan'); // records done over the normalized index
  const idx = JSON.parse(fs.readFileSync(planIdx, 'utf8'));
  idx.plan_hash = 'deadbeefdeadbeef';
  idx.generated_at = '2026-06-25T12:00:00Z';
  fs.writeFileSync(planIdx, JSON.stringify(idx));
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 0, `gate should still pass (normalized hash unchanged): ${r.stderr}${r.stdout}`);
  assert.ok(read(p).tasks.length > 0, 'tasks materialized — the transition proceeded');
});

test('gate: --status=skipped requires both --reason and a non-empty --digest-file', () => {
  const p = tmpBundle(v8());
  fs.writeFileSync(path.join(path.dirname(p), 'spec.md'), '# spec\n');
  // no digest-file (missing required flag → usage error)
  const noDigest = run(['record-gate-review', `--state=${p}`, '--gate=spec', '--status=skipped', '--reason=lane down']);
  assert.notEqual(noDigest.status, 0);
  assert.match(noDigest.stderr, /digest-file/);
  // empty digest-file
  const empty = path.join(path.dirname(p), 'empty.txt');
  fs.writeFileSync(empty, '   \n');
  const emptyDigest = run(['record-gate-review', `--state=${p}`, '--gate=spec', '--status=skipped', '--reason=lane down', `--digest-file=${empty}`]);
  assert.equal(emptyDigest.status, 1);
  assert.match(emptyDigest.stderr, /empty/);
});

function policyEnv(configured) {
  const home = tmpDir('mp-review-policy-');
  const env = {
    ...process.env,
    HOME: home,
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? 'mp-bin-test-hermetic-session',
  };
  delete env.MP_DISPATCH_MAP;
  delete env.MP_ROUTING_POLICY;
  delete env.PI_CODING_AGENT;
  if (configured) {
    const dest = path.join(home, '.pi', 'workflows');
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL('./fixtures/dispatch-map.json', import.meta.url)), path.join(dest, 'dispatch-map.json'));
  }
  return env;
}
function runWithEnv(args, env) {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('gate: risk-sized not-needed is refused without a configured dispatch map and accepted with one', () => {
  const AUDIT = /\b(codex|adversary)\s+review\b/;
  for (const gate of ['spec', 'plan']) {
    const make = () => {
      if (gate === 'plan') return planBundleWithArtifacts();
      const p = tmpBundle(v8());
      fs.writeFileSync(path.join(path.dirname(p), 'spec.md'), '# spec\n');
      return { p, dir: path.dirname(p) };
    };
    const refusedBundle = make();
    const refused = runWithEnv([
      'record-gate-review', `--state=${refusedBundle.p}`, `--gate=${gate}`, '--status=not-needed', '--reason=comment-only wording',
    ], policyEnv(false));
    assert.notEqual(refused.status, 0, refused.stderr);
    assert.match(refused.stderr, /configured host dispatch map/);
    assert.match(refused.stderr, /standalone runs keep built-in reviews/);

    const acceptedBundle = make();
    const emptyReason = runWithEnv([
      'record-gate-review', `--state=${acceptedBundle.p}`, `--gate=${gate}`, '--status=not-needed', '--reason=   ',
    ], policyEnv(true));
    assert.notEqual(emptyReason.status, 0);
    assert.match(emptyReason.stderr, /reason must be non-empty/);

    const accepted = runWithEnv([
      'record-gate-review', `--state=${acceptedBundle.p}`, `--gate=${gate}`, '--status=not-needed',
      '--reason=comment-only wording; no runtime effect',
    ], policyEnv(true));
    assert.equal(accepted.status, 0, accepted.stderr);
    const recorded = JSON.parse(accepted.stdout);
    assert.equal(recorded.status, 'not-needed');
    assert.equal(recorded.recorded, `${gate}_adversary_review_not_needed`);
    const [event] = fs.readFileSync(path.join(acceptedBundle.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === recorded.recorded);
    assert.equal(event.summary, `${gate} adversary-review not needed (risk-sized) — comment-only wording; no runtime effect`);
    assert.equal(AUDIT.test(event.summary), false, 'risk-sizing summary must not match the adversary-review audit regex');
    assert.equal(event.data.reason, 'comment-only wording; no runtime effect');
    assert.equal(event.data.hash, recorded.hash);
    assert.ok(event.data.policy_source && event.data.policy_source.endsWith('dispatch-map.json'));
    const status = runWithEnv(['gate-review-status', `--state=${acceptedBundle.p}`, `--gate=${gate}`], policyEnv(true));
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).status, 'not-needed');

    if (gate === 'spec') {
      const passed = runWithEnv(['set-phase', `--state=${acceptedBundle.p}`, '--phase=plan'], policyEnv(true));
      assert.equal(passed.status, 0, `${passed.stderr}${passed.stdout}`);
      fs.appendFileSync(path.join(acceptedBundle.dir, 'spec.md'), '\nedited\n');
      const rearmed = runWithEnv(['gate-review-status', `--state=${acceptedBundle.p}`, '--gate=spec'], policyEnv(true));
      assert.equal(rearmed.status, 0, `${rearmed.stderr}${rearmed.stdout}`);
      assert.equal(JSON.parse(rearmed.stdout).present, false);
      assert.equal(JSON.parse(rearmed.stdout).status, null);
    } else {
      const passed = runWithEnv(['load-plan', `--state=${acceptedBundle.p}`, `--plan-index=${acceptedBundle.planIdx}`], policyEnv(true));
      assert.equal(passed.status, 0, `${passed.stderr}${passed.stdout}`);
      fs.appendFileSync(path.join(acceptedBundle.dir, 'plan.md'), '\nedited\n');
      const rearmed = runWithEnv(['gate-review-status', `--state=${acceptedBundle.p}`, '--gate=plan', `--plan-index=${acceptedBundle.planIdx}`], policyEnv(true));
      assert.equal(rearmed.status, 0, `${rearmed.stderr}${rearmed.stdout}`);
      assert.equal(JSON.parse(rearmed.stdout).present, false);
    }
  }
});

test('finish-step: --review-not-needed cannot be combined with a done or skipped review answer', () => {
  const r = run(['finish-step', '--review-not-needed', '--review-done', '--state=/tmp/unused.yml']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cannot be combined/);
  const skipped = run(['finish-step', '--review-not-needed', '--codex-skipped', '--state=/tmp/unused.yml']);
  assert.equal(skipped.status, 2);
  assert.match(skipped.stderr, /cannot be combined/);
});

test('gate: a recorded skip (with evidence) satisfies the gate — fail-soft', () => {
  const p = tmpBundle(v8());
  fs.writeFileSync(path.join(path.dirname(p), 'spec.md'), '# spec\n');
  const notes = path.join(path.dirname(p), 'lane-error.txt');
  fs.writeFileSync(notes, 'gateway 503 — adversary lane unreachable\n');
  const rec = run(['record-gate-review', `--state=${p}`, '--gate=spec', '--status=skipped', '--reason=gateway 503', `--digest-file=${notes}`]);
  assert.equal(rec.status, 0, rec.stderr);
  const sp = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(sp.status, 0, `a recorded skip must satisfy the gate: ${sp.stderr}${sp.stdout}`);
  assert.equal(read(p).phase, 'plan');
});

test('gate: a fabricated done is rejected — receipt must echo the recomputed hash and carry tokens', () => {
  const { p, planIdx } = planBundleWithArtifacts();
  const gh = JSON.parse(run(['gate-hash', `--state=${p}`, '--gate=plan']).stdout);
  const base = { gate: 'plan', hash: gh.hash, artifacts: gh.artifacts, dispatch_id: 'd', provider: 'pv', model: 'm', output_tokens: 5, status: 'done', ts: 't', digest: 'ok' };
  const write = (obj) => { const f = path.join(path.dirname(p), 'r.json'); fs.writeFileSync(f, JSON.stringify(obj)); return f; };
  // wrong hash
  let r = run(['record-gate-review', `--state=${p}`, '--gate=plan', '--status=done', `--receipt=${write({ ...base, hash: 'sha256:stale' })}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /receipt rejected/);
  // zero tokens
  r = run(['record-gate-review', `--state=${p}`, '--gate=plan', '--status=done', `--receipt=${write({ ...base, output_tokens: 0 })}`]);
  assert.equal(r.status, 1);
  // a valid receipt is accepted, and then satisfies load-plan
  const ok = run(['record-gate-review', `--state=${p}`, '--gate=plan', '--status=done', `--receipt=${write(base)}`]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]).status, 0);
});

test('gate: --review-json builds the receipt from reviewers[] provenance', () => {
  const { p, planIdx } = planBundleWithArtifacts();
  const dir = path.dirname(p);
  // Shape of a native review result: provenance is per-reviewer inside reviewers[],
  // NOT at the top level. Mis-inspecting this is what produced a false "no provenance" skip.
  const reviewFile = path.join(dir, 'review.json');
  fs.writeFileSync(reviewFile, JSON.stringify({
    final_verdict: 'rework',
    findings: [],
    reviewers: [{ reviewer: 'adversary', verdict: 'rework', provider: 'dispatch-adversary', model: 'review-model-a', dispatch_id: 'chatcmpl-1', output_tokens: 7104 }],
  }));
  const notes = path.join(dir, 'digest.md');
  fs.writeFileSync(notes, 'operator adjudication of the findings\n');
  // Artifacts must predate the review for it to be current.
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(reviewFile, past, past);
  const older = new Date(Date.now() - 120_000);
  for (const rel of JSON.parse(run(['gate-hash', `--state=${p}`, '--gate=plan']).stdout).artifacts) {
    fs.utimesSync(path.join(dir, rel), older, older);
  }
  const ok = run(['record-gate-review', `--state=${p}`, '--gate=plan', '--status=done', `--review-json=${reviewFile}`, `--digest-file=${notes}`]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]).status, 0);
});

test('gate: --review-json refuses a review that predates the artifacts it would certify', () => {
  const { p } = planBundleWithArtifacts();
  const dir = path.dirname(p);
  const reviewFile = path.join(dir, 'review.json');
  fs.writeFileSync(reviewFile, JSON.stringify({
    reviewers: [{ provider: 'dispatch-adversary', model: 'review-model-a', dispatch_id: 'chatcmpl-1', output_tokens: 10 }],
  }));
  const notes = path.join(dir, 'digest.md');
  fs.writeFileSync(notes, 'notes\n');
  // The real failure mode: artifacts amended in response to the review's own findings, after it ran.
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(reviewFile, past, past);
  const r = run(['record-gate-review', `--state=${p}`, '--gate=plan', '--status=done', `--review-json=${reviewFile}`, `--digest-file=${notes}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /stale/);
});

test('gate: --review-json refuses a degraded review with no reviewer provenance', () => {
  const { p } = planBundleWithArtifacts();
  const dir = path.dirname(p);
  const reviewFile = path.join(dir, 'review.json');
  fs.writeFileSync(reviewFile, JSON.stringify({ final_verdict: 'error', degraded: true, reviewers: [] }));
  const notes = path.join(dir, 'digest.md');
  fs.writeFileSync(notes, 'notes\n');
  const r = run(['record-gate-review', `--state=${p}`, '--gate=plan', '--status=done', `--review-json=${reviewFile}`, `--digest-file=${notes}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no reviewer with dispatch_id/);
});

function ageReviewBeforeArtifacts(statePath, gate, reviewFile) {
  const dir = path.dirname(statePath);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(reviewFile, past, past);
  const older = new Date(Date.now() - 120_000);
  for (const rel of JSON.parse(run(['gate-hash', `--state=${statePath}`, `--gate=${gate}`]).stdout).artifacts) {
    fs.utimesSync(path.join(dir, rel), older, older);
  }
}

function recordReviewJson(statePath, review) {
  const dir = path.dirname(statePath);
  const reviewFile = path.join(dir, 'review.json');
  const notes = path.join(dir, 'digest.md');
  fs.writeFileSync(reviewFile, JSON.stringify(review));
  fs.writeFileSync(notes, 'operator adjudication of the findings\n');
  ageReviewBeforeArtifacts(statePath, 'plan', reviewFile);
  return run(['record-gate-review', `--state=${statePath}`, '--gate=plan', '--status=done', `--review-json=${reviewFile}`, `--digest-file=${notes}`]);
}

test('gate: --review-json accepts a Pi workflow run from observed serving identity', () => {
  const { p, planIdx } = planBundleWithArtifacts();
  const ok = recordReviewJson(p, {
    agents: [{
      callId: 'run-1:0',
      status: 'done',
      model: 'requested-model-must-not-be-used',
      tokenUsage: { output: 42 },
      servedModelProvenance: { responses: [
        { model: '', source: 'empty' },
        { model: 'review-model-a', source: 'x-litellm-model-id', deploymentMap: '[["model-a","vendor-a","review-model-a","model-a"]]' },
      ] },
      verifier_evidence: { payload: { disposition: 'accept', regions_unreviewed: 0, blockers: [], advisories: [] } },
    }],
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]).status, 0);
  const event = fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8');
  assert.match(event, /"provider":"vendor-a"/);
  assert.match(event, /"model":"review-model-a"/);
  assert.doesNotMatch(event, /requested-model-must-not-be-used/);
});

test('gate: --review-json accepts a Pi subagent result from observed serving identity', () => {
  const { p, planIdx } = planBundleWithArtifacts();
  const ok = recordReviewJson(p, {
    model: 'candidate-model-must-not-be-used',
    execution: { executionId: 'exec-9' },
    tokenUsage: { output: 11 },
    servedModelProvenance: { responses: [{ model: 'review-model-b', source: 'provider_stream_event', provider: 'vendor-b' }] },
    structuredOutput: { disposition: 'revise', regions_unreviewed: 0, blockers: ['fix the gate'] },
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]).status, 0);
  const event = fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8');
  assert.match(event, /"dispatch_id":"exec-9"/);
  assert.match(event, /"provider":"vendor-b"/);
  assert.match(event, /"model":"review-model-b"/);
  assert.doesNotMatch(event, /candidate-model-must-not-be-used/);
});

test('gate: --review-json fails closed without observed Pi serving identity', () => {
  const { p } = planBundleWithArtifacts();
  const missing = recordReviewJson(p, {
    agents: [{ callId: 'run-1:0', status: 'done', model: 'requested-only', tokenUsage: { output: 8 } }],
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /servedModelProvenance/);
  const unknown = recordReviewJson(p, {
    execution: { executionId: 'exec-9' },
    output_tokens: 8,
    servedModelProvenance: { responses: [{ model: 'review-model-b', source: 'unknown', provider: 'vendor-b' }] },
  });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /unattributed or source unknown/);
});

test('gate: --review-json fails closed on inconclusive or unreviewed Pi coverage', () => {
  const { p } = planBundleWithArtifacts();
  const served = { responses: [{ model: 'review-model-a', source: 'x-litellm-model-id' }] };
  const inconclusive = recordReviewJson(p, {
    agents: [{
      callId: 'run-1:0', status: 'done', tokenUsage: { output: 8 }, servedModelProvenance: served,
      verifier_evidence: { payload: { disposition: 'inconclusive', regions_unreviewed: 0, status: 'done' } },
    }],
  });
  assert.equal(inconclusive.status, 1);
  assert.match(inconclusive.stderr, /inconclusive/);
  const unreviewed = recordReviewJson(p, {
    execution: { executionId: 'exec-9' },
    tokenUsage: { output: 8 },
    servedModelProvenance: served,
    structuredOutput: { disposition: 'accept', regions_unreviewed: 2 },
  });
  assert.equal(unreviewed.status, 1);
  assert.match(unreviewed.stderr, /regions_unreviewed/);
});

function recordRawReviewJson(statePath, text) {
  const dir = path.dirname(statePath);
  const reviewFile = path.join(dir, 'review.json');
  const notes = path.join(dir, 'digest.md');
  fs.writeFileSync(reviewFile, text);
  fs.writeFileSync(notes, 'operator adjudication of the findings\n');
  ageReviewBeforeArtifacts(statePath, 'plan', reviewFile);
  return run(['record-gate-review', `--state=${statePath}`, '--gate=plan', '--status=done', `--review-json=${reviewFile}`, `--digest-file=${notes}`]);
}

test('gate: --review-json fails closed when the structured Pi payload is missing, non-finite, contradictory, or split', () => {
  const served = { responses: [{ model: 'review-model-a', source: 'x-litellm-model-id' }] };
  const workflow = (payload) => ({
    agents: [{ callId: 'run-1:0', status: 'done', tokenUsage: { output: 8 }, servedModelProvenance: served, ...(payload === undefined ? {} : { verifier_evidence: { payload } }) }],
  });
  const subagent = (payload, extra = {}) => ({
    execution: { executionId: 'exec-9' },
    tokenUsage: { output: 8 },
    servedModelProvenance: served,
    ...(payload === undefined ? {} : { structuredOutput: payload }),
    ...extra,
  });
  const { p } = planBundleWithArtifacts();
  const missingWorkflow = recordReviewJson(p, workflow(undefined));
  assert.equal(missingWorkflow.status, 1);
  assert.match(missingWorkflow.stderr, /missing structured review payload/);
  const missingSubagent = recordReviewJson(p, subagent(undefined));
  assert.equal(missingSubagent.status, 1);
  assert.match(missingSubagent.stderr, /missing structured review payload/);

  const accept = { disposition: 'accept', blockers: [], advisories: [], regions_unreviewed: 0 };
  const badRegions = [
    ['negative', { ...accept, regions_unreviewed: -1 }],
    ['non-integer', { ...accept, regions_unreviewed: 1.5 }],
    ['string', { ...accept, regions_unreviewed: '0' }],
    ['missing', { disposition: 'accept', blockers: [], advisories: [] }],
    ['conflicting harness', { ...accept, harness: { regions_unreviewed: 1 } }],
    ['inverse conflicting harness', { ...accept, regions_unreviewed: 1, harness: { regions_unreviewed: 0 } }],
  ];
  for (const [label, payload] of badRegions) {
    const refused = recordReviewJson(p, subagent(payload));
    assert.equal(refused.status, 1, label);
    assert.match(refused.stderr, /regions_unreviewed/, label);
  }
  const infinite = recordRawReviewJson(p, `{
    "execution": {"executionId": "exec-inf"},
    "tokenUsage": {"output": 8},
    "servedModelProvenance": {"responses": [{"model": "review-model-a", "source": "x-litellm-model-id"}]},
    "structuredOutput": {"disposition": "accept", "blockers": [], "advisories": [], "regions_unreviewed": 1e400}
  }`);
  assert.equal(infinite.status, 1);
  assert.match(infinite.stderr, /regions_unreviewed must be a finite non-negative integer/);
  const acceptWithBlockers = recordReviewJson(p, subagent({ disposition: 'accept', blockers: ['fix it'], advisories: [], regions_unreviewed: 0 }));
  assert.equal(acceptWithBlockers.status, 1);
  assert.match(acceptWithBlockers.stderr, /disposition accept with blockers/);
  const reviseEmpty = recordReviewJson(p, workflow({ disposition: 'revise', blockers: [], advisories: [], regions_unreviewed: 0 }));
  assert.equal(reviseEmpty.status, 1);
  assert.match(reviseEmpty.stderr, /disposition revise without blockers/);
  const reviseMissing = recordReviewJson(p, workflow({ disposition: 'revise', regions_unreviewed: 0 }));
  assert.equal(reviseMissing.status, 1);
  assert.match(reviseMissing.stderr, /disposition revise without blockers/);
  const approveBlocked = recordReviewJson(p, subagent({ final_verdict: 'approve', blocking_findings: ['no'], regions_unreviewed: 0 }));
  assert.equal(approveBlocked.status, 1);
  assert.match(approveBlocked.stderr, /final_verdict approve with blocking_findings/);
  const reworkEmpty = recordReviewJson(p, subagent({ final_verdict: 'rework', blocking_findings: [], regions_unreviewed: 0 }));
  assert.equal(reworkEmpty.status, 1);
  assert.match(reworkEmpty.stderr, /final_verdict rework without blocking_findings/);

  const { p: payloadBundle, planIdx } = planBundleWithArtifacts();
  const viaEvidence = recordReviewJson(payloadBundle, {
    execution: { executionId: 'exec-payload' },
    tokenUsage: { output: 9 },
    servedModelProvenance: served,
    verifier_evidence: { payload: { disposition: 'accept', blockers: [], advisories: [], regions_unreviewed: 0 } },
  });
  assert.equal(viaEvidence.status, 0, viaEvidence.stderr);
  assert.equal(run(['load-plan', `--state=${payloadBundle}`, `--plan-index=${planIdx}`]).status, 0);
});

test('gate: not-needed keeps a verbatim reason and refuses an audit-matching summary', () => {
  const AUDIT = /\b(codex|adversary)\s+review\b/i;
  const p = tmpBundle(v8());
  const dir = path.dirname(p);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  const reason = 'whole-branch adversary review unnecessary; a codex review would duplicate it';
  const accepted = runWithEnv([
    'record-gate-review', `--state=${p}`, '--gate=spec', '--status=not-needed', `--reason=${reason}`,
  ], policyEnv(true));
  assert.equal(accepted.status, 0, accepted.stderr);
  const [event] = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    .filter((entry) => entry.type === 'spec_adversary_review_not_needed');
  assert.equal(event.data.reason, reason);
  assert.equal(AUDIT.test(event.summary), false);
  assert.match(event.summary, /adversary-review/);
  assert.match(event.summary, /codex-review/);
  const explicit = runWithEnv([
    'record-gate-review', `--state=${p}`, '--gate=spec', '--status=not-needed',
    '--reason=still low risk', '--summary=adversary review complete',
  ], policyEnv(true));
  assert.equal(explicit.status, 1);
  assert.match(explicit.stderr, /must not claim an adversary\/codex review/);
});

test('gate: an unsatisfied review names a stable subject, and a prior review names the reason', () => {
  const p = tmpBundle(v8());
  const dir = path.dirname(p);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\nreal\n');
  const first = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(first.status, 3);
  const op = JSON.parse(first.stdout);
  assert.equal(op.subject, `${path.resolve(dir)}::${path.basename(dir)}/gate-spec`);
  assert.equal(op.reviewReason, undefined);
  passGate(p, 'spec');
  fs.appendFileSync(path.join(dir, 'spec.md'), '\nchanged after review\n');
  const again = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(again.status, 3);
  const rearmed = JSON.parse(again.stdout);
  assert.equal(rearmed.subject, op.subject);
  assert.match(rearmed.reviewReason, /Re-review spec gate: prior spec_adversary_review at /);
});

test('Guard D uses PI_SESSION_ID when CLAUDE_CODE_SESSION_ID is empty', () => {
  const p = tmpBundle(v8());
  const acquired = run(['acquire-owner', `--state=${p}`, '--host=h1', '--now=1000'], {
    env: { CLAUDE_CODE_SESSION_ID: '', PI_SESSION_ID: 'pi-sess-1' },
  });
  assert.equal(acquired.status, 0, acquired.stderr);
  assert.equal(JSON.parse(acquired.stdout).identity.session, 'pi-sess-1');
  const flagged = run(['heartbeat-owner', `--state=${p}`, '--host=h1', '--now=1000', '--session=flag-wins'], {
    env: { CLAUDE_CODE_SESSION_ID: '', PI_SESSION_ID: 'pi-sess-1' },
  });
  assert.equal(flagged.status, 0, flagged.stderr);
  assert.notEqual(JSON.parse(flagged.stdout).outcome, 'held-by-self');
});

test('gate: fail-closed on a missing required artifact — exit 1, not a silent empty-hash pass', () => {
  const p = tmpBundle(v8()); // no spec.md on disk
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1, 'a missing spec.md must hard-fail, never hash as empty');
  assert.match(r.stderr, /spec\.md.*(unreadable|fail-closed)/);
  assert.notEqual(read(p).phase, 'plan');
});

test('gate: a --plan-md outside the bundle is refused (path/symlink escape)', () => {
  const { p, planIdx } = planBundleWithArtifacts();
  const outsideMd = path.join(tmpDir('mp-outside-'), 'plan.md');
  fs.writeFileSync(outsideMd, '# evil\n');
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`, `--plan-md=${outsideMd}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /outside the bundle/);
});

test('gate: a symlinked spec.md escaping the bundle is refused', () => {
  const p = tmpBundle(v8());
  const outside = path.join(tmpDir('mp-outside-'), 'real-spec.md');
  fs.writeFileSync(outside, '# elsewhere\n');
  fs.symlinkSync(outside, path.join(path.dirname(p), 'spec.md'));
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /outside the bundle/);
});

test('gate: populated load-plan is refused at the clobber guard BEFORE index validation', () => {
  const p = tmpBundle(v8()); // v8() ships 2 tasks
  const dir = path.dirname(p);
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify({ not: 'a valid index' })); // would fail validation IF reached
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already has 2 task/);
  assert.doesNotMatch(r.stderr, /invalid plan|schema_version/, 'clobber must precede validation');
});

test('gate: --force bypasses set-phase→plan and appends a spec_gate_bypassed audit event', () => {
  const p = tmpBundle(v8()); // no spec.md — --force must still work (recovery, no resolve/hash)
  const r = run(['set-phase', `--state=${p}`, '--phase=plan', '--force']);
  assert.equal(r.status, 0, `--force should bypass the gate: ${r.stderr}`);
  assert.equal(read(p).phase, 'plan');
  const events = fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8');
  assert.match(events, /spec_gate_bypassed/);
});

// ---- spec→plan run-Intent capture (set-phase --phase=plan) + reserved event types ----
// The goals-load/goals-amend/goals-status verbs are retired: capture is mechanical at the
// brainstorm→plan seam, the sanctioned mid-run Intent amendment is the promotion transaction,
// and `mp event` refuses the machine-owned event types.
import { goalsHash as goalsHashFn, encodeIntentBlock, INTENT_CODEC_VERSION } from '../lib/goals.mjs';
import { captureSchema, registerSchemaSnapshotModule } from '../lib/interview.mjs';
import { captureSchemaSnapshot, computeSkillIdentity } from '../lib/schema-snapshot.mjs';
import { repairFormatPin, resolveFormatPin } from '../lib/bundle.mjs';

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
function goalsBundle(over = {}) {
  return tmpBundle(v8({ phase: 'brainstorm', goals_enabled: true, tasks: [], ...over }));
}
// A zero-G run-Intent document: the `topic:` anchor + `## Intent` block, nothing else.
const INTENT_MD = 'topic: ship the widget\n\n## Intent\nwhy: operators need the widget\noutcome: the widget ships and is documented\nanti_goals:\n- unrelated infrastructure\ndone_means: the widget is usable in production\n';
function writeBundleGoals(dir, md = INTENT_MD) {
  const gp = path.join(dir, 'goals.md');
  fs.writeFileSync(gp, md);
  return gp;
}
// The capture path a real run takes: write goals.md, record the spec review (the gate whose
// hash spans spec.md + goals.md — where the operator approves the Intent), then enter plan.
// set-phase validates the document, enforces the interview gate, and appends goals_frozen.
function captureInitialIntent(p, dir, md = INTENT_MD) {
  writeBundleGoals(dir, md);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\nstub spec for gate test\n');
  passGate(p, 'spec');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 0, `capture (set-phase --phase=plan) should succeed: ${r.stderr}${r.stdout}`);
  return goalsHashFn(md);
}
function frozenEvents(p) {
  return fs.readFileSync(path.join(path.dirname(p), 'events.jsonl'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'goals_frozen');
}

test('capture: entering plan freezes a zero-G run Intent — goals_frozen carries the Intent hash and an empty goal list', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  const hash = captureInitialIntent(p, dir);
  assert.equal(read(p).phase, 'plan');
  const frozen = frozenEvents(p);
  assert.equal(frozen.length, 1);
  assert.equal(frozen[0].data.goals_hash, hash, 'the frozen hash is the canonical goalsHash of the document');
  assert.deepEqual(frozen[0].data.goals, [], 'new documents carry an empty goal list');
  assert.equal(frozen[0].data.approval, undefined, 'no operator approval receipt at capture — the spec gate approves the Intent');
  // The derived state.goals cache is no longer produced.
  assert.equal(read(p).goals, undefined);
  assert.equal(fs.readFileSync(path.join(dir, 'goals.md'), 'utf8'), INTENT_MD, 'capture never rewrites the document');
});

test('capture: a document that still carries historical G blocks is accepted — G blocks are neither required nor validated', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  const md = INTENT_MD + '\n## G1: a historical goal block\nsignal: whatever-class\n';
  const hash = captureInitialIntent(p, dir, md);
  const frozen = frozenEvents(p);
  assert.equal(frozen.length, 1);
  assert.equal(frozen[0].data.goals_hash, hash, 'the hash covers the whole document (G blocks included) byte-identically');
});

test('capture: idempotent — re-entering plan at the same hash appends no second goals_frozen', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  captureInitialIntent(p, dir);
  const r2 = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r2.status, 0, `re-entry must be a no-op: ${r2.stderr}${r2.stdout}`);
  assert.equal(frozenEvents(p).length, 1, 'no second goals_frozen event on idempotent re-entry');
});

test('capture: an existing freeze never bypasses validation; a frozen bundle gets no second goals_frozen event (L1)', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  // A legacy in-flight bundle: frozen before the upgrade, with G blocks and NO Intent block.
  // The freeze event is not a bypass of the plan-entry checks — validation runs on EVERY
  // attempt, so re-entering plan is refused until goals.md carries an Intent block (added
  // through a promotion transaction, the sanctioned amendment path; an out-of-band edit
  // trips the split-brain guard).
  const legacyMd = 'topic: ship the widget\n\n## G1: the widget compiles\nsignal: command\n\n## G2: the widget is documented\nsignal: docs\n';
  writeBundleGoals(dir, legacyMd);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  run(['event', `--state=${p}`, '--type=goals_frozen', `--data=${JSON.stringify({ goals_hash: goalsHashFn(legacyMd) })}`]);
  passGate(p, 'spec');
  const refused = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(refused.status, 1, 'a legacy frozen document without an Intent block is refused at plan entry');
  assert.match(refused.stderr, /no `## Intent` block/);
  assert.equal(read(p).phase, 'brainstorm', 'no advance');
  assert.equal(frozenEvents(p).length, 1, 'no second goals_frozen on the refused attempt');

  // The same bundle WITH an Intent block (a sanctioned amendment, recorded as a goal_amended
  // lineage event so the split-brain guard accepts the new hash): validation passes on the
  // re-attempt and the existing freeze stands — exactly one event, no re-freeze.
  const amendedMd = `${legacyMd}\n## Intent\nwhy: the widget ships\noutcome: the widget ships and is documented\nanti_goals:\n- unrelated infrastructure\ndone_means: the widget is usable in production\n`;
  writeBundleGoals(dir, amendedMd);
  run(['event', `--state=${p}`, '--type=goal_amended', `--data=${JSON.stringify({ goals_hash: goalsHashFn(amendedMd), old_goals_hash: goalsHashFn(legacyMd) })}`]);
  passGate(p, 'spec');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 0, `a frozen bundle that validates must advance: ${r.stderr}${r.stdout}`);
  const frozen = frozenEvents(p);
  assert.equal(frozen.length, 1, 'the existing goals_frozen event is the only one — the append is idempotent');
});

test('capture: missing Intent at spec→plan is refused (design regression case 3)', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  writeBundleGoals(dir, 'topic: ship the widget\n\n## G1: the widget compiles\nsignal: command\n');
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  passGate(p, 'spec');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no `## Intent` block/);
  assert.equal(read(p).phase, 'brainstorm', 'no advance');
  assert.equal(frozenEvents(p).length, 0, 'nothing frozen');
});

test('capture: a missing topic anchor is refused', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  writeBundleGoals(dir, '## Intent\nwhy: w\noutcome: o\nanti_goals:\n- a\ndone_means: d\n');
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  passGate(p, 'spec');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no `topic:` anchor/);
  assert.equal(frozenEvents(p).length, 0);
});

test('capture: an invalid Intent block is refused', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  writeBundleGoals(dir, 'topic: t\n\n## Intent\nwhy: \noutcome: o\nanti_goals:\n- a\ndone_means: d\n');
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  passGate(p, 'spec');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Intent\.why must be a non-empty string/);
  assert.equal(frozenEvents(p).length, 0);
});

test('capture: an unreadable/absent goals.md is refused (fail-closed, no silent skip)', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  // No goals.md at all: the capture seam (which runs BEFORE the spec gate) refuses — the
  // run Intent cannot be captured from nothing. (The spec gate's own gate-hash refuses the
  // same bundle too; here the capture seam owns the failure without a gate attempt.)
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /goals\.md unreadable/);
  assert.equal(read(p).phase, 'brainstorm');
});

test('capture: the interview-exit gate — an exhausted interview owing an Assumptions row refuses entry', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  writeBundleGoals(dir);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\nno assumptions table\n');
  // A terminal ledger event in the shape endInterview writes (top-level reason/unresolved
  // lists — `mp event` cannot author one, which is the point of the reserved-type rule).
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'interview_end', ts: '2026-07-01T00:00:00Z', reason: 'exhausted', asked: 3, cap: 20, attempts: 1, critic_failures: [], payload_sha256: null, unknowns: [{ id: 'U1' }], contradictions: [], misclassified: [], policy: 'legacy' })}\n`);
  passGate(p, 'spec');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /assumed_row_missing/);
  assert.equal(read(p).phase, 'brainstorm');
  assert.equal(frozenEvents(p).length, 0);
});

test('capture: the interview-exit gate — a permitted exit proceeds', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  writeBundleGoals(dir);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\nno assumptions table\n');
  fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'interview_end', ts: '2026-07-01T00:00:00Z', reason: 'converged', asked: 3, cap: 20, attempts: 1, critic_failures: [], payload_sha256: null, unknowns: [], contradictions: [], misclassified: [], policy: 'legacy' })}\n`);
  passGate(p, 'spec');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 0, `a converged interview must not block capture: ${r.stderr}${r.stdout}`);
  assert.equal(frozenEvents(p).length, 1);
});

test('mp event refuses the reserved types verify_passed and goal_check (exit 2)', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'bundle_created', ts: '2026-07-01T00:00:00Z', data: { goals_enabled: true, slug: 'fixture' } })}\n`);
  for (const type of ['verify_passed', 'goal_check']) {
    const r = run(['event', `--state=${p}`, `--type=${type}`]);
    assert.equal(r.status, 2, `${type} must exit 2, got ${r.status}`);
    assert.match(r.stderr, new RegExp(`type '${type}' is reserved`));
    const evs = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(!evs.some((l) => JSON.parse(l).type === type), `no ${type} event may land in the ledger`);
  }
});

// ---- spec gate coverage of goals.md (unchanged by the goal-block removal) ----------------------

test('spec gate: gate-hash on a goals_enabled bundle includes goals.md alongside spec.md', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  writeBundleGoals(dir);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  const gh = JSON.parse(run(['gate-hash', `--state=${p}`, '--gate=spec']).stdout);
  assert.deepEqual(gh.artifacts, ['spec.md', 'goals.md']);
});

test('run-Intent happy path: a zero-G document + a recorded spec review lets set-phase --phase=plan advance (design regression case 2, capture part)', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  const hash = captureInitialIntent(p, dir);
  assert.equal(read(p).phase, 'plan');
  assert.equal(frozenEvents(p)[0].data.goals_hash, hash);
});

// masterplan-schema-backed-goals-hash-deadlock: the capture seam must hash under the
// durable pin so every later guard (split-brain, checkpoint identity) agrees.
function schemaBackedVersionedGoals(g1Title) {
  const authoritative = {
    version: INTENT_CODEC_VERSION,
    schema: { identity: 'design-intent@fixture', format_version: 1 },
    sections: {
      purpose: { body: 'Pin writers and guards to the same hash.\n' },
      non_goals: { items: ['no second canonicalizer'] },
      top_invariant: { body: 'One pin, every hash family.' },
      direction: { body: 'capture and set-phase agree.' },
      posture: { body: 'Refuse unpinned hashes on a schema_backed bundle.' },
    },
    context: { outcome: { body: 'set-phase --phase=plan succeeds at capture.' }, done_means: { body: 'release' } },
    evidence: [{ section: 'purpose', source: 'operator interview 2026-09-09' }],
    reconciliation: [{ target: 'repository INTENT.md §1', status: 'verified' }],
  };
  const enc = encodeIntentBlock(authoritative);
  assert.ok(enc.ok, JSON.stringify(enc));
  return `topic: |\n  Schema-backed deadlock fixture.\n${enc.block}## G1: ${g1Title}\nsignal: test\n`;
}
function stampSchemaBackedPin(statePath) {
  const skillRoot = path.join(path.dirname(statePath), 'skill');
  const manifest = {
    manifest_version: 1, skill: 'fixture-intent', host_contract_version: 1, schema_format_version: 1,
    identity: { algorithm: 'sha256', closed_file_set: ['SKILL.md', 'manifest.json', 'schema.json'] },
  };
  fs.mkdirSync(skillRoot, { recursive: true });
  fs.writeFileSync(path.join(skillRoot, 'SKILL.md'), '# fixture design-intent\n');
  fs.writeFileSync(path.join(skillRoot, 'schema.json'), `${JSON.stringify({
    version: 1,
    core: ['Purpose'],
    standard_extensions: ['Direction', 'Posture'],
    checked_sections: ['Purpose', 'Top invariant', 'Non-goals', 'Direction', 'Posture'],
    check_verdicts: ['serves', 'neutral', 'fights', 'unavailable'],
    plan_level: {
      anchor_key: 'topic',
      reconciliation: 'Reconciliation',
      reconciliation_unit: 'section',
      reconciliation_verdicts: ['serves', 'neutral', 'conflicts'],
      goal_heading_pattern: '^## G\\d+:',
    },
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(skillRoot, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  registerSchemaSnapshotModule({ captureSchemaSnapshot, computeSkillIdentity });
  captureSchema({ statePath, skillRoot });
  repairFormatPin(statePath);
  assert.deepEqual(resolveFormatPin(statePath), { pin: 'schema_backed' });
  return skillRoot;
}

test('schema-backed capture: the frozen hash is the PINNED one, and a stripped representation is refused (design regression case 3)', () => {
  const doc = schemaBackedVersionedGoals('Works');
  const p = goalsBundle();
  const dir = path.dirname(p);
  stampSchemaBackedPin(p);
  const pinned = goalsHashFn(doc, { formatPin: 'schema_backed' });
  const legacy = goalsHashFn(doc);
  assert.notEqual(pinned, legacy, 'the two flavors must differ (the seam is real)');

  writeBundleGoals(dir, doc);
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n');
  // --force skips ONLY the spec-review gate (orthogonal: this fixture has no §6.3
  // reconciliation). Capture and the split-brain guard still run — that is the seam tested.
  const r = run(['set-phase', `--state=${p}`, '--phase=plan', '--force']);
  assert.equal(r.status, 0, `capture must succeed under the pin: ${r.stderr}${r.stdout}`);
  assert.equal(frozenEvents(p)[0].data.goals_hash, pinned, 'capture records the PINNED hash, never the unpinned legacy flavor');

  // A NEW bundle whose versioned representation is stripped dies at the downgrade refusal.
  const p2 = goalsBundle();
  const dir2 = path.dirname(p2);
  stampSchemaBackedPin(p2);
  const stripped = doc.replace(/```mp-intent-schema v1[\s\S]*?```/, '');
  writeBundleGoals(dir2, stripped);
  fs.writeFileSync(path.join(dir2, 'spec.md'), '# spec\n');
  const r2 = run(['set-phase', `--state=${p2}`, '--phase=plan', '--force']);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /downgrade refused/);
  assert.equal(frozenEvents(p2).length, 0);
});

// ---- split-brain hash guard (task 7; the guard itself is unchanged by the removal) -------------

test('split-brain guard (set-phase): goals.md drifted out-of-band from the committed hash → reconcile error, no advance', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  captureInitialIntent(p, dir);
  fs.writeFileSync(path.join(dir, 'goals.md'), 'topic: tampered\n\n## Intent\nwhy: w\noutcome: o\nanti_goals:\n- a\ndone_means: d\n');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 1, `split brain must hard-fail: ${r.stdout}`);
  assert.match(r.stderr, /split brain|does not match the committed/);
});

test('split-brain guard (load-plan): drifted goals.md blocks materialization with a reconcile error', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  captureInitialIntent(p, dir);
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  fs.writeFileSync(path.join(dir, 'goals.md'), 'topic: tampered\n\n## Intent\nwhy: w\noutcome: o\nanti_goals:\n- a\ndone_means: d\n');
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 1, `split brain must hard-fail load-plan: ${r.stdout}`);
  assert.match(r.stderr, /split brain|does not match the committed/);
  assert.equal(read(p).tasks.length, 0);
});

test('split-brain guard NO-OPS pre-capture: a goals_enabled bundle with no goals_frozen event reaches the plan gate (not a reconcile error) on load-plan', () => {
  const p = goalsBundle();
  const dir = path.dirname(p);
  const planIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(planIdx, JSON.stringify(planIndexFixture()));
  fs.writeFileSync(path.join(dir, 'spec.md'), '# spec\n'); // plan gate is fail-closed on missing artifacts
  fs.writeFileSync(path.join(dir, 'plan.md'), '# plan\n');
  const r = run(['load-plan', `--state=${p}`, `--plan-index=${planIdx}`]);
  assert.equal(r.status, 3, `expected the plan gate, got ${r.status}: ${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).gate, 'plan');
});

test('pre-feature exempt: a non-goals bundle (no goals_enabled marker) skips the capture seam entirely', () => {
  const p = tmpBundle(v8({ phase: 'brainstorm', tasks: [] }));
  fs.writeFileSync(path.join(path.dirname(p), 'spec.md'), '# spec\n');
  const r = run(['set-phase', `--state=${p}`, '--phase=plan']);
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout).op, 'run_gate_review');
});

// ---- plan-index goal coverage is retired: an old index carrying goals fields still loads --------
// (Goal coverage and task goals: annotations are gone; the historical field is ignored.)

test('validate-plan-index: an old index carrying task goals fields still validates (the field is ignored)', () => {
  const dir = tmpDir('mp-cov-');
  const ip = path.join(dir, 'plan.index.json');
  fs.writeFileSync(ip, JSON.stringify({
    schema_version: '6.0',
    tasks: [
      { id: 1, description: 'do a thing', wave: 0, files: ['a.js'], verify_commands: [], codex: 'no', goals: ['G1'] },
      { id: 2, description: 'another thing', wave: 0, files: ['b.js'], verify_commands: [], codex: 'no', goals: 'not-even-an-array' },
    ],
  }));
  const r = run(['validate-plan-index', `--plan-index=${ip}`]);
  assert.equal(r.status, 0, `the goals field must be ignored, not validated: ${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).valid, true);
});

test('merge-plan-fragments: fragments carrying goals fields merge fine and the emitted tasks drop the field', () => {
  const dir = tmpDir('mp-cov-');
  const fp = path.join(dir, 'fragments.json');
  fs.writeFileSync(fp, JSON.stringify([{
    key: 'sub',
    tasks: [{ key: 't1', description: 'do a thing', files: ['a.js'], verify_commands: [], codex: 'no', goals: ['G1'] }],
  }]));
  const out = path.join(dir, 'plan.index.json');
  const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(r.status, 0, `coverage retirement must not break merges: ${r.stderr}`);
  const index = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(index.tasks.length, 1);
  assert.equal(index.tasks[0].goals, undefined, 'the emitted task carries no goals field');
});

// ---- the planning verb (task 5: planning-fanout — plan-gate fold R6 bin coverage) ----
// `continue` on a plan-marker bundle is the planning verb: it must emit the native
// dispatch_plan planning op (read-only class + enumerated roots) and retain no
// dispatch_fabric(plan) arm. continue is a git-touching verb (mainRepoRoot), so unlike
// the fs-only fixtures above this one builds a minimal real repo around the bundle.
test('continue (planning verb): a plan marker yields the read-only dispatch_plan planning op — no dispatch_fabric(plan) arm remains', () => {
  const repo = tmpDir('mp-bin-plan-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');
  const bundleDir = path.join(repo, 'docs', 'masterplan', 'demo');
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  fs.writeFileSync(statePath, serializeState({
    schema_version: '6.0', slug: 'demo', status: 'in-progress', phase: 'plan',
    pending_gate: null, tasks: [],
    active_run: { kind: 'plan', phase: 'launching' },
    concurrency: { owner_lock: 'off' },
  }));
  // PI_CODING_AGENT stripped: the suppressed host path (serial reroute) is not under test here.
  const r = run(['continue', `--state=${statePath}`, '--now=2000'], { env: { ...process.env, PI_CODING_AGENT: '' } });
  assert.equal(r.status, 0, r.stderr);
  const op = JSON.parse(r.stdout);
  assert.equal(op.op, 'dispatch_plan');
  assert.equal(op.kind, 'plan');
  assert.equal(op.read_only, true);
  assert.equal(op.phase, 'plan');
  assert.equal(op.next, 'stage-plan-fragments');
  assert.ok(Array.isArray(op.roots) && op.roots.length === 2, 'enumerated roots: repo + spec');
  assert.equal(op.roots[0], op.cwd);
  assert.equal(op.roots[1], path.join(bundleDir, 'spec.md'));
  assert.equal(op.spec_path, path.join(bundleDir, 'spec.md'));
  assert.ok(!r.stdout.includes('dispatch_fabric'), 'the dispatch_fabric(plan) arm is retired');
});

test('dispatch-plan: --subsystems required and JSON-validated; a non-plan marker dies loudly (never dispatches)', () => {
  const p = tmpBundle(v8()); // active_run: null — not a plan marker
  const miss = run(['dispatch-plan', `--state=${p}`]);
  assert.notEqual(miss.status, 0);
  assert.match(miss.stderr, /--subsystems/);
  const bad = run(['dispatch-plan', `--state=${p}`, '--subsystems={not json']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /valid JSON/);
  const noMarker = run(['dispatch-plan', `--state=${p}`, '--subsystems=[{"key":"core"}]']);
  assert.notEqual(noMarker.status, 0);
  assert.match(noMarker.stderr, /plan marker/);
});


// ---- native wave review parity (record-result awaits reviewNativeResult) ----
for (const [verdict, incomplete, expected] of [
  ['rework', false, 'rework'], ['reject', false, 'reject'],
  ['error', false, 'error'], ['approve', true, 'error'],
]) test(`record-result awaits native review before the state transaction (${incomplete ? 'incomplete approval' : verdict})`, () => {
  const repo = tmpDir('mp-bin-native-review-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'src-seed.txt'), 'seed\n');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'seed.txt'), 'seed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');

  const slug = 'cli-native-review';
  const bundleDir = path.join(repo, 'docs', 'masterplan', slug);
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  const WT = path.join(repo, '.worktrees', slug);
  fs.mkdirSync(path.dirname(WT), { recursive: true });
  git('worktree', 'add', '-b', `masterplan/${slug}`, WT, 'HEAD');
  // Task edit lands in the worktree (what reviewNativeResult will capture).
  fs.mkdirSync(path.join(WT, 'src'), { recursive: true });
  fs.writeFileSync(path.join(WT, 'src', 'a.txt'), 'native edit\n');

  const head = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8,
    slug,
    status: 'in-progress',
    phase: 'execute',
    worktree: WT,
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    active_run: {
      wave: 1, kind: 'execute', phase: 'launching',
      baseline: [], scope: ['src/a.txt'], started_at: 'T0',
    },
    dispatch: { fabric: true },
    review: { adversary: true },
    concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'plan.index.json'), JSON.stringify({
    tasks: [{ id: 1, wave: 1, files: ['src/a.txt'], description: 'task 1', verify_commands: [] }],
  }));
  // Persist the same review_context shape dispatch-wave freezes for native plans.
  fs.writeFileSync(path.join(bundleDir, 'wave-1.dispatch.json'), JSON.stringify({
    key: `mp-wave-dispatch-v1|${slug}|1|dispatch_fabric`,
    run_id: slug,
    wave: 1,
    op: 'dispatch_fabric',
    contract_version: 'fabric-native-v1',
    status: 'pending',
    attempt: 1,
    wave_token: `mp-wave-${slug}-w1-a1`,
    handles: [],
    dispatched_at: 'T0',
    tasks: [{ task_id: 1, class: 'masterplan-implementation', handoff_key: 'k1' }],
    review_context: {
      enabled: true,
      episodes: { '1': { subject: `${repo}::docs/masterplan/${slug}/wave-1/task-1` } },
      base_sha: head,
      tasks: [{
        task_id: 1,
        description: 'task 1',
        class: 'masterplan-implementation',
        repo: WT,
      }],
    },
  }, null, 2));

  const resultPath = path.join(bundleDir, 'native-result.json');
  fs.writeFileSync(resultPath, JSON.stringify({
    wave: 1,
    tasks: [{
      task_id: 1,
      digest: {
        task_id: 1, status: 'done', start_sha: head, files_changed: ['src/a.txt'],
        verify: [], summary: 'task 1 done', blockers: null,
      },
    }],
  }));
  // Phase A: no reviews provided yet — the CLI owes native review descriptors and
  // records NOTHING.
  const rA = run([
    'record-result',
    `--state=${statePath}`,
    `--result-file=${resultPath}`,
    `--worktree=${WT}`,
    '--now=3000',
  ], { timeout: 30_000 });
  assert.equal(rA.status, 0, `record-result phase A must succeed: ${rA.stderr}\n${rA.stdout}`);
  const outA = JSON.parse(rA.stdout);
  assert.equal(outA.op, 'run_native_reviews', 'owed reviews surface as native review descriptors');
  assert.ok(Array.isArray(outA.pending_reviews) && outA.pending_reviews.length === 1);
  assert.equal(outA.pending_reviews[0].class, 'adversary');
  assert.equal(read(statePath).tasks[0].status, 'pending', 'nothing is recorded before reviews land');

  // Phase B: the orchestrator supplies the native review records; the CLI ingests
  // them BEFORE the state transaction so blocking_reviews is populated.
  const reviewsPath = path.join(bundleDir, 'native-reviews.json');
  fs.writeFileSync(reviewsPath, JSON.stringify({
    1: {
      final_verdict: verdict,
      findings: [{ severity: 'high', summary: 'breaks the contract' }],
      blocking_findings: [{ summary: 'breaks the contract', proof: 'diff shows it' }],
      summary: 'blocking contract break',
      harness: {
        degraded: false, timed_out: false, stalled: false,
        deadline_exceeded: false, regions_unreviewed: incomplete ? 1 : 0, extraction_degraded: false,
      },
    },
  }));
  const r = run([
    'record-result',
    `--state=${statePath}`,
    `--result-file=${resultPath}`,
    `--reviews-file=${reviewsPath}`,
    `--worktree=${WT}`,
    '--now=3000',
  ], { timeout: 30_000 });
  assert.equal(r.status, 0, `record-result must succeed: ${r.stderr}\n${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.outcome, 'recorded');
  assert.equal(out.blocking_reviews[0].verdict, expected,
    'CLI must await native review before recordWaveResult so blocking_reviews is populated');
  const decided = run(['decide', `--state=${statePath}`]);
  assert.equal(decided.status, 0, decided.stderr);
  const next = JSON.parse(decided.stdout);
  const state = read(statePath);
  assert.ok(state.active_run, 'retain the active wave');
  assert.deepEqual({ status: state.tasks[0].status, action: next.action, tasks: next.tasks?.map((t) => t.id) },
    { status: 'pending', action: 'recover_wave', tasks: [1] });
  assert.deepEqual(next.resetPaths, [], 'rework is not a crash reset target');
  assert.deepEqual(out.recorded, [], 'the worker digest alone is not completion');
});

test('native-path record-result ignores a smuggled deferred_review_events field (recovery path only)', async () => {
  // R1: deferredEvents must not reach recordWaveResult on the native path even if the
  // workflow JSON carries deferred_review_events. A smuggled identity-bearing review event
  // must not land in events.jsonl.
  const repo = tmpDir('mp-bin-native-deferred-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'seed.txt'), 'seed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');

  const slug = 'cli-native-deferred';
  const bundleDir = path.join(repo, 'docs', 'masterplan', slug);
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  const WT = path.join(repo, '.worktrees', slug);
  fs.mkdirSync(path.dirname(WT), { recursive: true });
  git('worktree', 'add', '-b', `masterplan/${slug}`, WT, 'HEAD');
  fs.mkdirSync(path.join(WT, 'src'), { recursive: true });
  fs.writeFileSync(path.join(WT, 'src', 'a.txt'), 'native edit\n');

  const head = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8,
    slug,
    status: 'in-progress',
    phase: 'execute',
    worktree: WT,
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    active_run: {
      wave: 1, kind: 'execute', phase: 'launching',
      baseline: [], scope: ['src/a.txt'], started_at: 'T0',
    },
    dispatch: { fabric: true },
    review: { adversary: true },
    concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'plan.index.json'), JSON.stringify({
    tasks: [{ id: 1, wave: 1, files: ['src/a.txt'], description: 'task 1', verify_commands: [] }],
  }));
  fs.writeFileSync(path.join(bundleDir, 'wave-1.dispatch.json'), JSON.stringify({
    key: `mp-wave-dispatch-v1|${slug}|1|dispatch_fabric`,
    run_id: slug, wave: 1, op: 'dispatch_fabric', contract_version: 'fabric-native-v1',
    status: 'pending', attempt: 1, wave_token: `mp-wave-${slug}-w1-a1`, handles: [],
    dispatched_at: 'T0',
    tasks: [{ task_id: 1, class: 'masterplan-implementation', handoff_key: 'k1' }],
    review_context: {
      enabled: true, base_sha: head,
      episodes: { 1: { subject: `${repo}::docs/masterplan/${slug}/wave-1/task-1` } },
      tasks: [{ task_id: 1, description: 'task 1', class: 'masterplan-implementation', repo: WT }],
    },
  }, null, 2));

  const smuggled = {
    type: 'task_adversary_review',
    summary: 'smuggled',
    ts: 'T0',
    data: { run: slug, task: 1, sha: 'a'.repeat(64), identity: { smuggled: true } },
  };
  const resultPath = path.join(bundleDir, 'native-result.json');
  fs.writeFileSync(resultPath, JSON.stringify({
    wave: 1,
    deferred_review_events: [{ event: smuggled, review: { verdict: 'approve' } }],
    tasks: [{
      task_id: 1,
      digest: {
        task_id: 1, status: 'done', start_sha: head, files_changed: ['src/a.txt'],
        verify: [], summary: 'task 1 done', blockers: null,
      },
    }],
  }));
  const reviewsPath = path.join(bundleDir, 'native-reviews.json');
  fs.writeFileSync(reviewsPath, JSON.stringify({
    1: {
      final_verdict: 'approve',
      findings: [],
      blocking_findings: [],
      summary: 'ok',
      diff_sha: createHash('sha256').update(captureFullWorkingDiff(WT, undefined, head)).digest('hex'),
      harness: {
        degraded: false, timed_out: false, stalled: false,
        deadline_exceeded: false, regions_unreviewed: 0, extraction_degraded: false,
      },
    },
  }));
  const r = run([
    'record-result',
    `--state=${statePath}`,
    `--result-file=${resultPath}`,
    `--reviews-file=${reviewsPath}`,
    `--worktree=${WT}`,
    '--now=3000',
  ], { timeout: 30_000 });
  assert.equal(r.status, 0, `record-result must succeed: ${r.stderr}\n${r.stdout}`);
  const events = fs.readFileSync(path.join(bundleDir, 'events.jsonl'), 'utf8');
  assert.equal(events.includes('smuggled'), false, 'smuggled deferred event must not land');
  assert.equal(events.includes('"smuggled":true'), false);
});

test('A5: record-result does NOT finalize the wave-dispatch record to \'recorded\' when nothing was recorded', async () => {
  // Audit A5: record-result previously stamped status 'recorded' on any 'pending'
  // wave-dispatch record regardless of whether recRes.recorded landed any task — a
  // lost-to-other / recorded-nothing outcome would let the next attempt believe the
  // wave completed. Now only a recorded-non-empty transaction finalizes; a nothing
  // outcome leaves the record 'pending' with a record_error and keeps it re-drivable.
  const repo = tmpDir('mp-bin-a5-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');

  const slug = 'a5-record-nothing';
  const bundleDir = path.join(repo, 'docs', 'masterplan', slug);
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  const WT = path.join(repo, '.worktrees', slug);
  fs.mkdirSync(path.dirname(WT), { recursive: true });
  git('worktree', 'add', '-b', `masterplan/${slug}`, WT, 'HEAD');
  const head = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8,
    slug,
    status: 'in-progress',
    phase: 'execute',
    worktree: WT,
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    active_run: { wave: 1, kind: 'execute', phase: 'launching', baseline: [], scope: [], started_at: 'T0' },
    dispatch: { fabric: true },
    review: { adversary: false },
    concurrency: { owner_lock: 'off' },
  }));
  // A 'pending' wave-dispatch record (the native launch persisted this pre-spawn).
  fs.writeFileSync(path.join(bundleDir, 'wave-1.dispatch.json'), JSON.stringify({
    key: `mp-wave-dispatch-v1|${slug}|1|dispatch_fabric`,
    run_id: slug, wave: 1, op: 'dispatch_fabric',
    contract_version: 'fabric-native-v1', status: 'pending', attempt: 1,
    wave_token: `mp-wave-${slug}-w1-a1`, handles: [], dispatched_at: 'T0',
    tasks: [{ task_id: 1, class: 'bounded-edit', handoff_key: 'k1' }],
  }, null, 2));

  // The result records NOTHING: task 1 stays pending (e.g. a lost/errored worker).
  const resultPath = path.join(bundleDir, 'native-result.json');
  fs.writeFileSync(resultPath, JSON.stringify({
    wave: 1,
    tasks: [{ task_id: 1, digest: { task_id: 1, status: 'failed', start_sha: head, files_changed: [], verify: [], summary: 'worker lost' } }],
  }));
  const r = run(['record-result', `--state=${statePath}`, `--result-file=${resultPath}`, `--worktree=${WT}`, '--now=3000'], { timeout: 30_000 });
  assert.equal(r.status, 0, `record-result must succeed: ${r.stderr}\n${r.stdout}`);
  const rec = JSON.parse(fs.readFileSync(path.join(bundleDir, 'wave-1.dispatch.json'), 'utf8'));
  assert.notEqual(rec.status, 'recorded', 'A5: nothing recorded — must NOT be finalized to recorded');
  assert.equal(rec.status, 'pending', 'A5: nothing recorded — the record stays pending (re-drivable)');
  assert.ok(rec.record_error, 'A5: the nothing-recorded outcome must surface on the record as record_error');
  assert.ok(rec.record_error.reason, 'A5: record_error must carry a reason');
  assert.equal(read(statePath).tasks[0].status, 'pending', 'no task was marked done');
});

// ---------------------------------------------------------------------------
// The v10 wiring (wave task 3) — implementation-facing smoke cases
// ---------------------------------------------------------------------------

test('record-intent-check binds the deploy tuple the RECORDER supplies and the branch facts the LEDGER recorded', () => {
  // A goals_enabled bundle with the binding source the finish machinery records: a
  // verify_passed whose git facts were computed by finish-step (the fixture writes the line
  // exactly as appendEvent would — the generic `mp event` writer refuses the type).
  const GOALS = 'topic: cover the widget\n\n## Intent\nwhy: the widget needs covering\noutcome: the widget ships covered\ndone_means: release\n';
  const GH = goalsHashFn(GOALS);
  const HEAD = 'a'.repeat(40);
  const BASE = 'main';
  const DIFF = 'sha256:diff-1';
  const VOUT = 'sha256:verify-1';
  const DEPLOY_BASE = 'd'.repeat(40);
  const CHAIN = 'sha256:deploy-chain';
  // --digest-file names the FILE the live check wrote; the binding is the digest of its
  // CONTENT, so the fixture computes it exactly as the recorder does rather than inventing a
  // literal that no evidence backs.
  const LIVE_FILE = path.join(tmpDir('mp-final-live-'), 'live.txt');
  fs.writeFileSync(LIVE_FILE, 'the live check observed the deployed surface\n');
  const LIVE = liveCheckDigest(LIVE_FILE);

  const mkBundle = ({ binding = true, retire = true } = {}) => {
    const dir = tmpDir('mp-final-');
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, serializeState({
      schema_version: 8, slug: 'demo', status: 'active', phase: 'execute',
      goals_enabled: true, goals_md_hash: GH,
    }));
    fs.writeFileSync(path.join(dir, 'goals.md'), GOALS);
    const lines = [];
    if (binding) lines.push(JSON.stringify({ type: 'verify_passed', ts: '2026-01-01T00:00:00Z', data: { head_sha: HEAD, base: BASE, diff_hash: DIFF, verify_output_hash: VOUT } }));
    // The retirement record the real flow always carries by final-assessment time: its
    // branch_tip is the finish HEAD the binding is selected for (resolveFinishHead).
    if (retire) lines.push(JSON.stringify({ type: 'branch_finish', ts: '2026-01-01T00:00:01Z', note: 'merge', branch_tip: HEAD }));
    if (lines.length) fs.writeFileSync(path.join(dir, 'events.jsonl'), `${lines.join('\n')}\n`);
    return { dir, statePath, eventsPath: path.join(dir, 'events.jsonl') };
  };
  const receipt = (over = {}) => JSON.stringify({
    goals_hash: GH, head_sha: HEAD, base_diff_hash: DIFF, verify_output_hash: VOUT, clean: true,
    deploy_base_sha: DEPLOY_BASE, deploy_chain_hash: CHAIN, live_check_digest: LIVE,
    intent_verdict: { verdict: 'met', evidence: 'the deployed surface answers as intended' },
    dispatch_id: 'disp-final-1', model: 'assessor', output_tokens: 256, ts: '2026-07-01T00:00:00Z',
    ...over,
  });
  const baseFlags = (statePath) => [
    `--state=${statePath}`,
    `--base-sha=${DEPLOY_BASE}`,
    `--deploy-chain-hash=${CHAIN}`,
    `--digest-file=${LIVE_FILE}`,
  ];

  // A FINAL receipt that echoes every recorder-supplied binding AND the ledger's branch facts
  // is accepted.
  const ok = mkBundle();
  // CHAIN is deliberately DIFFERENT from DIFF: the deploy-event chain hash and the
  // implementation diff hash are independent values, and forcing them equal would make a
  // valid final receipt unrecordable.
  const accepted = run(['record-intent-check', ...baseFlags(ok.statePath),
    `--receipt=${receipt()}`]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).recorded, 'goal_check');
  assert.equal(JSON.parse(accepted.stdout).mode, 'final');

  // ...and altering ONE final-only binding is refused, naming that field. The recorder's value
  // is authoritative: a receipt cannot supply its own deploy base and validate its own claim.
  for (const [field, flagged] of [
    ['deploy_base_sha', DEPLOY_BASE],
    ['deploy_chain_hash', CHAIN],
    ['live_check_digest', LIVE],
    // ...and the branch facts echo the LEDGER's binding source, never the caller's claim.
    ['head_sha', HEAD],
  ]) {
    const b = mkBundle();
    const bad = run(['record-intent-check', ...baseFlags(b.statePath),
      `--receipt=${receipt({ [field]: `${flagged}-tampered` })}`]);
    assert.notEqual(bad.status, 0, `${field} mismatch must be refused`);
    assert.match(bad.stderr, new RegExp(field), `the refusal must name ${field}`);
  }

  // No binding source on the ledger at all: refused outright — a final receipt may never
  // validate its own branch bindings.
  const none = mkBundle({ binding: false });
  const refused = run(['record-intent-check', ...baseFlags(none.statePath), `--receipt=${receipt()}`]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /no verify_passed/);
});

test('reindex-plan defaults its index from the bundle rather than requiring it twice', () => {
  const dir = tmpDir('mp-planpath-');
  const statePath = path.join(dir, 'state.yml');
  const idxPath = path.join(dir, 'plan.index.json');
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8, slug: 'pp', status: 'in-progress', phase: 'plan',
    pending_gate: null, active_run: null, tasks: [], plan_index_path: idxPath,
  }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
  // reindex-plan reads the plan markdown beside the index and RESTAMPS an existing stamp, so
  // the fixture supplies both.
  fs.writeFileSync(path.join(dir, 'plan.md'), '# plan\n\nstub plan for the stored-path test\n');
  // Pretty-printed: the restamp is a targeted line rewrite and refuses a blind one.
  fs.writeFileSync(idxPath, `${JSON.stringify({
    schema_version: '6.0', plan_hash: `sha256:${'0'.repeat(64)}`, generated_at: '2026-01-01T00:00:00Z', tasks: [],
  }, null, 2)}\n`);
  // No --plan-index: the bundle already records where its index lives, and the command must
  // SUCCEED using it — "not a usage error" would still pass if the stored path were ignored.
  const r = run(['reindex-plan', `--state=${statePath}`]);
  assert.equal(r.status, 0, `reindex-plan must succeed from the stored path: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /missing required --plan-index/);
  // ...and it operated on THAT index: the file it rewrote is the stored one.
  const reindexed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  assert.ok(reindexed && typeof reindexed === 'object', 'the stored index is still valid JSON');
  assert.ok(Array.isArray(reindexed.tasks), 'and still an index');

  // With neither a stored path nor a sibling index, it is a usage error naming both ways out.
  const bare = tmpDir('mp-planpath2-');
  const barePath = path.join(bare, 'state.yml');
  fs.writeFileSync(barePath, serializeState({
    schema_version: 8, slug: 'pp2', status: 'in-progress', phase: 'plan',
    pending_gate: null, active_run: null, tasks: [],
  }));
  const missing = run(['reindex-plan', `--state=${barePath}`]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /missing required --plan-index/);
});

test('seed --predecessor projects an intent rejection into the successor bundle', () => {
  const repo = tmpDir('mp-succ-');
  execFileSync('git', ['init', '-q', '--initial-branch=main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@e.invalid']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# repo\n');
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed']);

  // The predecessor archived incomplete on an INTENT rejection, carrying the correction.
  const predDir = path.join(repo, 'docs', 'masterplan', 'pred');
  fs.mkdirSync(predDir, { recursive: true });
  fs.writeFileSync(path.join(predDir, 'state.yml'), serializeState({
    schema_version: 8, slug: 'pred', status: 'archived', phase: 'execute',
    pending_gate: null, active_run: null, tasks: [],
  }));
  fs.writeFileSync(path.join(predDir, 'events.jsonl'), `${JSON.stringify({
    type: 'incomplete_authorized', ts: '2026-07-01T00:00:00Z', reason: 'intent_rejected',
    class: 'intent', correction: 'the operator wanted the deploy proven, not just the code merged',
  })}\n`);

  const succPath = path.join(repo, 'docs', 'masterplan', 'succ', 'state.yml');
  const r = run(['seed', `--state=${succPath}`, '--slug=succ', '--topic=the successor run',
    '--predecessor=pred', '--repo-root=' + repo, ...seedArgs(succPath)]);
  assert.equal(r.status, 0, r.stderr);
  // seed --predecessor prints the refs op and then its own line; the seed record is the last.
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  const parsed = JSON.parse(lines.at(-1));
  // The reciprocal ledger write is skipped on an archived predecessor, and says so.
  const refsLine = JSON.parse(lines[0]);
  assert.equal(refsLine.target_event_skipped, 'archived', JSON.stringify(refsLine));
  // The correction reaches the successor's own record, so its interview opens holding it.
  assert.ok(parsed.predecessor_rejection, `expected a projection: ${r.stdout}`);
  assert.equal(parsed.predecessor_rejection.class, 'intent');
  assert.match(parsed.predecessor_rejection.correction, /deploy proven/);
  const evs = fs.readFileSync(path.join(path.dirname(succPath), 'events.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const projected = evs.find((e) => e.type === 'predecessor_rejection');
  assert.ok(projected, 'the projection is durable, not just printed');
  assert.equal(projected.predecessor, 'pred');
});

// ---- merge-plan-fragments honours the plan path the bundle owns (wave task 4) ----
//
// The planning fan-out advertises a plan path to its drafters; the merge writes the plan. If
// the two pick differently, the run's real plan is never written and stays stale forever —
// which is why one selection rule is shared rather than each side defaulting for itself.

function planPathBundle(planPath) {
  const dir = tmpDir('mp-planpath-');
  fs.writeFileSync(path.join(dir, 'state.yml'), serializeState({
    schema_version: 8, slug: 'pp', status: 'in-progress', phase: 'plan',
    ...(planPath ? { plan_path: planPath } : {}),
  }));
  const fp = path.join(dir, 'frags.json');
  fs.writeFileSync(fp, JSON.stringify([{
    key: 'sub',
    tasks: [{ key: 'sub.one', description: 'do a thing', files: ['a.js'], verify_commands: [], codex: 'no' }],
  }]));
  return { dir, fp, out: path.join(dir, 'plan.index.json') };
}

test('merge-plan-fragments writes the bundle\'s OWN plan_path when --plan-md is omitted', () => {
  const { dir, fp, out } = planPathBundle('custom-plan.md');
  const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'custom-plan.md')), 'the plan the run owns is the one written');
  assert.equal(fs.existsSync(path.join(dir, 'plan.md')), false, 'and the conventional name is NOT');
});

test('merge-plan-fragments: an explicit --plan-md beats a conflicting stored plan_path', () => {
  const { dir, fp, out } = planPathBundle('custom-plan.md');
  const explicit = path.join(dir, 'explicit.md');
  const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, `--plan-md=${explicit}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(explicit));
  assert.equal(fs.existsSync(path.join(dir, 'custom-plan.md')), false, 'only the explicit file is written');
});

test('merge-plan-fragments: no stored path and no flag keeps the conventional plan.md', () => {
  const { dir, fp, out } = planPathBundle(null);
  const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'plan.md')));
});

test('merge-plan-fragments REFUSES a blank --plan-md instead of writing into cwd', () => {
  const { fp, out } = planPathBundle('custom-plan.md');
  const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, '--plan-md=', '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /non-empty string/);
});

test('merge-plan-fragments REFUSES an unreadable state.yml rather than defaulting to plan.md', () => {
  // Round-2 finding: catching every read/parse error made "no bundle" and "this bundle's
  // recorded plan_path is unreadable" the same thing, and the second silently wrote a
  // different file from the one the fan-out advertised.
  const { dir, fp, out } = planPathBundle('custom-plan.md');
  // Unreadable, not malformed: parseState is deliberately lenient, so the read is what has to
  // fail for this to be the "exists but cannot be seen" case.
  fs.rmSync(path.join(dir, 'state.yml'));
  fs.mkdirSync(path.join(dir, 'state.yml'));
  const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /could not be read/);
  assert.equal(fs.existsSync(path.join(dir, 'plan.md')), false, 'no plan was written at all');
  assert.equal(fs.existsSync(path.join(dir, 'custom-plan.md')), false);
});

test('mp continue STOPS when the planning mode cannot be resolved', () => {
  // Round-2 finding: swallowing the resolution failure routed the run on the mode recorded at
  // seed, which is the stale-value substitution the fail-closed rule forbids.
  const dir = tmpDir('mp-planmode-');
  const bundleDir = path.join(dir, 'docs', 'masterplan', 'pm');
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8, slug: 'pm', status: 'in-progress', phase: 'plan', tasks: [],
    planning_mode: 'serial', concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'events.jsonl'), '');
  // A real repo, so the config chain actually runs and can reject the value it finds.
  execFileSync('git', ['init', '-q', dir]);
  // A configured value the chain rejects: continuing would route on the persisted `serial`.
  fs.writeFileSync(path.join(dir, '.masterplan.yaml'), 'planning_mode: sideways\n');
  const r = run(['continue', `--state=${statePath}`, '--dead']);
  assert.notEqual(r.status, 0, `expected a stop, got: ${r.stdout}`);
  assert.match(`${r.stderr}${r.stdout}`, /planning_mode/, r.stderr);
});

test('mp continue STOPS when the repo root cannot be derived, rather than using the seeded mode', () => {
  // The other half of the same finding: "could not evaluate the hierarchy" must not read as
  // "the hierarchy said nothing".
  const dir = tmpDir('mp-planmode-noroot-');
  const bundleDir = path.join(dir, 'docs', 'masterplan', 'pm');
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8, slug: 'pm', status: 'in-progress', phase: 'plan', tasks: [],
    planning_mode: 'serial', concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'events.jsonl'), '');
  const r = run(['continue', `--state=${statePath}`, '--dead']); // not a git repo
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /planning mode could not be resolved/);
});

test('mp status and mp runs report completion_class only for archived bundles', () => {
  const root = tmpDir('mp-completion-class-');
  execFileSync('git', ['init', '-q', root]);
  const writeBundle = (slug, state) => {
    const dir = path.join(root, 'docs', 'masterplan', slug);
    fs.mkdirSync(dir, { recursive: true });
    const statePath = path.join(dir, 'state.yml');
    fs.writeFileSync(statePath, serializeState({
      schema_version: '8.0', slug, phase: 'execute', tasks: [], pending_gate: null, active_run: null,
      concurrency: { owner_lock: 'off' },
      ...state,
    }));
    fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
    return statePath;
  };
  const active = writeBundle('active-run', { status: 'in-progress', completion: 'complete' });
  const archived = writeBundle('archived-run', { status: 'archived', completion: 'complete' });
  const legacy = writeBundle('legacy-run', { status: 'archived' });
  const readStatus = (statePath) => {
    const res = run(['status', `--state=${statePath}`]);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  assert.equal(readStatus(active).completion_class, null, 'a non-archived bundle stays null even with a stale completion field');
  assert.equal(readStatus(archived).completion_class, 'complete');
  assert.equal(readStatus(legacy).completion_class, 'legacy');
  const listed = run(['runs', 'list', `--repo-root=${root}`]);
  assert.equal(listed.status, 0, listed.stderr);
  const bySlug = Object.fromEntries(JSON.parse(listed.stdout).runs.map((row) => [row.slug, row.completion_class]));
  assert.equal(bySlug['active-run'], null);
  assert.equal(bySlug['archived-run'], 'complete');
  assert.equal(bySlug['legacy-run'], 'legacy');
});

test('mp continue on a schema-backed bundle loads the schema snapshot module', () => {
  const root = tmpDir('mp-continue-schema-');
  execFileSync('git', ['init', '-q', root]);
  const bundleDir = path.join(root, 'docs', 'masterplan', 'schema-cont');
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  fs.writeFileSync(statePath, serializeState(v8({
    slug: 'schema-cont',
    phase: 'execute',
    status: 'in-progress',
    goals_enabled: true,
    concurrency: { owner_lock: 'off' },
    tasks: [{ id: 1, status: 'done', wave: 1, files: ['a.txt'] }],
    active_run: { wave: 1, run_id: 'r1', task_id: 'wf1', scope: ['a.txt'] },
  })));
  fs.writeFileSync(path.join(bundleDir, 'events.jsonl'), '');
  fs.writeFileSync(path.join(bundleDir, 'goals.md'), schemaBackedVersionedGoals('Continue'));
  const skillRoot = stampSchemaBackedPin(statePath);
  fs.writeFileSync(path.join(bundleDir, 'wave-1.dispatch.json'), JSON.stringify({
    status: 'pending',
    review_context: { enabled: true, base_sha: null, tasks: [], episodes: {} },
  }));
  const r = run(['continue', `--state=${statePath}`, '--dead', `--skill-root=${skillRoot}`]);
  const text = `${r.stderr}\n${r.stdout}`;
  assert.doesNotMatch(text, /schema_snapshot_module_not_implemented/);
  assert.match(text, /no recorded reconciliation/, `continue must reach the schema-backed checkpoint, got: ${text}`);
});

// ---- round-3: the fail-open edges of both boundaries ------------------------------------

test('merge-plan-fragments refuses a DANGLING state.yml symlink', () => {
  // existsSync follows symlinks and swallows errors, so a dangling link — an entry that plainly
  // exists and plainly cannot be read — reported false and was treated as "no bundle at all".
  const { dir, fp, out } = planPathBundle('custom-plan.md');
  fs.rmSync(path.join(dir, 'state.yml'));
  fs.symlinkSync(path.join(dir, 'gone.yml'), path.join(dir, 'state.yml'));
  const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(fs.existsSync(path.join(dir, 'plan.md')), false, 'no plan was written');
});

test('merge-plan-fragments refuses a state.yml that parses but is not a bundle state', () => {
  // parseState is lenient: an empty or truncated file yields an object with no plan_path, which
  // is indistinguishable from a bundle that deliberately omitted one — and one of those two
  // should write plan.md while the other must not.
  for (const content of ['', '# just a comment\n', 'not: a bundle\n']) {
    const { dir, fp, out } = planPathBundle('custom-plan.md');
    fs.writeFileSync(path.join(dir, 'state.yml'), content);
    const r = run(['merge-plan-fragments', `--fragments=${fp}`, `--out=${out}`, '--generated-at=2026-07-01T00:00:00Z']);
    assert.equal(r.status, 1, `${JSON.stringify(content)}: ${r.stdout}`);
    assert.match(r.stderr, /not a readable bundle state/);
    assert.equal(fs.existsSync(path.join(dir, 'plan.md')), false);
    assert.equal(fs.existsSync(path.join(dir, 'custom-plan.md')), false);
  }
});

test('a bare --planning-mode is refused, not silently discarded', () => {
  // `--planning-mode` with no value parses as a boolean. Dropping it discarded an explicit
  // control and resumed on the mode recorded at seed.
  const dir = tmpDir('mp-planmode-bare-');
  const bundleDir = path.join(dir, 'docs', 'masterplan', 'pm');
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8, slug: 'pm', status: 'in-progress', phase: 'plan', tasks: [],
    planning_mode: 'serial', concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'events.jsonl'), '');
  execFileSync('git', ['init', '-q', dir]);
  const r = run(['continue', `--state=${statePath}`, '--dead', '--planning-mode']);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /--planning-mode needs a value/);
});

test('a resolved planning mode OVERRIDES the one recorded at seed, through the real CLI', () => {
  // The positive half: without it, a stop-on-everything implementation would satisfy the
  // negatives above while never actually routing on the resolved value.
  const dir = tmpDir('mp-planmode-override-');
  const bundleDir = path.join(dir, 'docs', 'masterplan', 'pm');
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8, slug: 'pm', status: 'in-progress', phase: 'plan', tasks: [],
    planning_mode: 'serial', concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'events.jsonl'), '');
  execFileSync('git', ['init', '-q', dir]);
  const r = run(['continue', `--state=${statePath}`, '--dead', '--planning-mode=parallel']);
  assert.equal(r.status, 0, r.stderr);
  const op = JSON.parse(r.stdout);
  assert.equal(op.planning_mode, 'parallel', `the persisted serial must not win: ${r.stdout}`);
});

// ---- committed-recovery controller mode (record-result CLI roundtrip) ----
test('recovery CLI: --recovery-repo/--recovery-head reproduce the exact artifact identity and bind receipts', async () => {
  const repo = tmpDir('mp-bin-recovery-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'seed.txt'), 'seed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');
  const base = git('rev-parse', 'HEAD').trim();

  const slug = 'cli-recovery';
  const bundleDir = path.join(repo, 'docs', 'masterplan', slug);
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  const WT = path.join(repo, '.worktrees', slug);
  fs.mkdirSync(path.dirname(WT), { recursive: true });
  git('worktree', 'add', '-b', `masterplan/${slug}`, WT, 'HEAD');
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8,
    slug,
    status: 'in-progress',
    phase: 'execute',
    worktree: WT,
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    active_run: {
      wave: 1, kind: 'execute', phase: 'launching', epoch: 5,
      baseline: [], scope: ['src/a.txt'], started_at: 'T0',
    },
    dispatch: { fabric: true },
    review: { adversary: true },
    concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'plan.index.json'), JSON.stringify({
    tasks: [{ id: 1, wave: 1, files: ['src/a.txt'], description: 'task 1', verify_commands: [] }],
  }));
  fs.writeFileSync(path.join(bundleDir, 'wave-1.dispatch.json'), JSON.stringify({
    key: composeWaveDispatchKey(slug, 1),
    run_id: slug, wave: 1, op: 'dispatch_fabric', contract_version: 'fabric-native-v1',
    status: 'pending', attempt: 2, wave_token: `mp-wave-${slug}-w1-a2`, handles: [],
    dispatched_at: 'T0', tasks: [{ task_id: 1, class: 'bounded-edit', handoff_key: 'k1' }],
    review_context: {
      enabled: true, base_sha: base,
      episodes: { '1': { subject: `${repo}::docs/masterplan/${slug}/wave-1/task-1` } },
      tasks: [{ task_id: 1, description: 'task 1', class: 'bounded-edit', repo: WT }],
    },
  }, null, 2));

  // The real committed-recovery protocol (dispatch-wave acquireAndWatch) writes the launch
  // watch baseline before the wave-dispatch record that recovery reads; the recovery
  // preflight requires it (fails closed when absent). Write it so this CLI round-trip
  // represents a legitimate committed recovery.
  const watchBaseline = captureWatchBaseline({
    mainRoot: repo, bundleDir, worktree: WT, slug, scopePaths: ['src/a.txt'],
  });
  writeWatchBaseline(bundleDir, 1, watchBaseline);
  const baselineBytes = fs.readFileSync(path.join(bundleDir, '.wave-1.watch.json'));

  // Wave work happens on the linked worktree AFTER the launch capture.
  const wtGit = (...args) => execFileSync('git', ['-C', WT, ...args], { encoding: 'utf8' });
  fs.writeFileSync(path.join(WT, 'src', 'a.txt'), 'recovered change\n');
  wtGit('add', '--', 'src/a.txt');
  wtGit('commit', '-q', '-m', 'recovered work');
  const head = wtGit('rev-parse', 'HEAD').trim();

  // Result + reviews files live OUTSIDE the MAIN repo entirely (the real protocol passes
  // them via --result-file/--reviews-file from arbitrary paths). Dropping them inside the
  // repo — bundle dir OR repo root — would look like a non-controller write to the watch
  // baseline, which is exactly the drift committed recovery must reject.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-bin-recovery-files-'));
  const resultPath = path.join(scratch, 'native-result.json');
  fs.writeFileSync(resultPath, JSON.stringify({
    wave: 1, epoch: 5,
    tasks: [{ task_id: 1, digest: { task_id: 1, status: 'done', start_sha: base, files_changed: ['src/a.txt'], verify: [], summary: 'task 1 done', blockers: null } }],
  }));
  // Phase A via the CLI: identity-bearing recovery descriptors.
  const rA = run([
    'record-result', `--state=${statePath}`, `--result-file=${resultPath}`,
    `--recovery-repo=${WT}`, `--recovery-head=${head}`, '--now=3000',
  ], { timeout: 30_000 });
  assert.equal(rA.status, 0, `recovery phase A must succeed: ${rA.stderr}\n${rA.stdout}`);
  const outA = JSON.parse(rA.stdout);
  assert.equal(outA.op, 'run_native_reviews');
  assert.equal(outA.recovery, true);
  assert.equal(outA.pending_reviews.length, 1);
  const d = outA.pending_reviews[0];
  assert.equal(d.head, head);
  assert.equal(d.base, base);
  assert.equal(d.format, 'mp-recovery-diff-v1');
  assert.equal(d.identity.head, head);
  assert.equal(d.identity.base, base);
  assert.equal(d.identity.attempt, 2);
  assert.equal(read(statePath).tasks[0].status, 'pending', 'phase A records nothing');

  // Phase B via the CLI with the EXACT identity the CLI itself emitted.
  const reviewsPath = path.join(scratch, 'native-reviews.json');
  fs.writeFileSync(reviewsPath, JSON.stringify({
    1: {
      final_verdict: 'approve',
      findings: [],
      blocking_findings: [],
      summary: 'approve recovered commit',
      harness: {
        degraded: false, timed_out: false, stalled: false,
        deadline_exceeded: false, regions_unreviewed: 0, extraction_degraded: false,
      },
      identity: d.identity,
    },
  }));
  const r = run([
    'record-result', `--state=${statePath}`, `--result-file=${resultPath}`,
    `--reviews-file=${reviewsPath}`,
    `--recovery-repo=${WT}`, `--recovery-head=${head}`, '--now=4000',
  ], { timeout: 30_000 });
  assert.equal(r.status, 0, `recovery phase B must succeed: ${r.stderr}\n${r.stdout}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.outcome, 'recorded');
  assert.deepEqual(out.recorded, [1]);
  assert.equal(read(statePath).tasks[0].status, 'done');
  const events = fs.readFileSync(path.join(bundleDir, 'events.jsonl'), 'utf8');
  assert.match(events, /"type":"task_adversary_review"/);
  assert.match(events, /"identity":\{/);
  assert.ok(events.includes(d.identity.diff_sha), 'the identity-bearing diff sha lands in the event');
  assert.equal(out.watch.ok, true);
  assert.ok(!events.includes('watch_list_breach'));
  assert.deepEqual(fs.readFileSync(path.join(bundleDir, '.wave-1.watch.json')), baselineBytes);
  assert.equal(git('rev-parse', 'HEAD').trim(), out.commits.state, 'MAIN records the controller state commit');
  const mainChanged = git('diff', '--name-only', base, 'HEAD').trim().split('\n').filter(Boolean);
  assert.ok(mainChanged.every((file) => file.startsWith(`docs/masterplan/${slug}/`)),
    'MAIN commit is confined to controller bundle state');
  assert.equal(wtGit('rev-parse', 'HEAD').trim(), head, 'recovered commit is preserved');
});

test('recovery CLI: --recovery-repo without --recovery-head is an operator error (both-or-neither)', () => {
  const p = tmpBundle(v8());
  const r = run(['record-result', `--state=${p}`, `--result-file=${p}`.replace('state.yml', 'result.json'), `--recovery-repo=/tmp/x`]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /must be supplied together/);
});

test('recovery CLI: a dirty tree rejects with recovery-preservation-violation and leaves the tree intact', async () => {
  const repo = tmpDir('mp-bin-recovery-preserve-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '--initial-branch=main');
  git('config', 'user.email', 'test@test');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'seed.txt'), 'seed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'initial');
  const base = git('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'recovered\n');
  git('add', '--', 'src/a.txt');
  git('commit', '-q', '-m', 'recovered');
  const head = git('rev-parse', 'HEAD').trim();

  const slug = 'cli-recovery-preserve';
  const bundleDir = path.join(repo, 'docs', 'masterplan', slug);
  fs.mkdirSync(bundleDir, { recursive: true });
  const statePath = path.join(bundleDir, 'state.yml');
  const WT = path.join(repo, '.worktrees', slug);
  fs.mkdirSync(path.dirname(WT), { recursive: true });
  git('worktree', 'add', '-b', `masterplan/${slug}`, WT, 'HEAD');
  fs.writeFileSync(statePath, serializeState({
    schema_version: 8,
    slug,
    status: 'in-progress',
    phase: 'execute',
    worktree: WT,
    tasks: [{ id: 1, status: 'pending', wave: 1, files: ['src/a.txt'] }],
    active_run: { wave: 1, kind: 'execute', phase: 'launching', epoch: 5, baseline: [], scope: ['src/a.txt'], started_at: 'T0' },
    dispatch: { fabric: true },
    review: { adversary: true },
    concurrency: { owner_lock: 'off' },
  }));
  fs.writeFileSync(path.join(bundleDir, 'plan.index.json'), JSON.stringify({
    tasks: [{ id: 1, wave: 1, files: ['src/a.txt'], description: 'task 1', verify_commands: [] }],
  }));
  fs.writeFileSync(path.join(bundleDir, 'wave-1.dispatch.json'), JSON.stringify({
    key: composeWaveDispatchKey(slug, 1),
    run_id: slug, wave: 1, op: 'dispatch_fabric', contract_version: 'fabric-native-v1',
    status: 'pending', attempt: 2, wave_token: `mp-wave-${slug}-w1-a2`, handles: [],
    dispatched_at: 'T0', tasks: [{ task_id: 1, class: 'bounded-edit', handoff_key: 'k1' }],
    review_context: {
      enabled: true, base_sha: base,
      episodes: { '1': { subject: `${repo}::docs/masterplan/${slug}/wave-1/task-1` } },
      tasks: [{ task_id: 1, description: 'task 1', class: 'bounded-edit', repo: WT }],
    },
  }, null, 2));

  // Dirty tree: an out-of-scope untracked file in the worktree.
  fs.writeFileSync(path.join(WT, 'out-of-scope.txt'), 'unexpected\n');
  const beforeHead = git('rev-parse', 'HEAD').trim();

  const resultPath = path.join(bundleDir, 'native-result.json');
  fs.writeFileSync(resultPath, JSON.stringify({
    wave: 1, epoch: 5,
    tasks: [{ task_id: 1, digest: { task_id: 1, status: 'done', start_sha: base, files_changed: ['src/a.txt'], verify: [], summary: 'task 1 done', blockers: null } }],
  }));
  // Phase A still works (capture reads HEAD + clean probe — but the tree is dirty, so it should
  // reject the CAPTURE itself with the clean-tree error).
  const rA = run([
    'record-result', `--state=${statePath}`, `--result-file=${resultPath}`,
    `--recovery-repo=${WT}`, `--recovery-head=${head}`, '--now=3000',
  ], { timeout: 30_000 });
  assert.notEqual(rA.status, 0, 'a dirty tree must fail recovery capture (not record)');
  assert.match(rA.stderr, /clean tree|not clean/);
  // No destructive op: file still there, HEAD unchanged, nothing recorded.
  assert.ok(fs.existsSync(path.join(WT, 'out-of-scope.txt')), 'the out-of-scope file is NOT deleted');
  assert.equal(git('rev-parse', 'HEAD').trim(), beforeHead, 'HEAD unchanged');
  assert.equal(read(statePath).tasks[0].status, 'pending', 'nothing recorded');
});

// ---- review-fallback: the finish-step reviewer flags reach the CLI ----------------
test('review-fallback: --review-reviewer / --review-fallback-reason are registered CLI flags', () => {
  assert.ok(KNOWN_FLAGS.has('review-reviewer'), '--review-reviewer must be a known flag');
  assert.ok(KNOWN_FLAGS.has('review-fallback-reason'), '--review-fallback-reason must be a known flag');
  assert.ok(isKnownFlag('review-reviewer'));
  assert.ok(isKnownFlag('review-fallback-reason'));
});

test('review-fallback: a valueless reviewer flag is refused at the CLI boundary, not silently dropped', () => {
  // A bare flag parses as boolean true; dropping it would record a review with no reviewer
  // while the shell believes it named one — so the bin refuses it before dispatch.
  const statePath = tmpBundle({ schema_version: 8, slug: 's', status: 'in-progress', phase: 'execute', concurrency: { owner_lock: 'off' } });
  const r = run(['finish-step', `--state=${statePath}`, '--review-reviewer']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--review-reviewer must be a string/);
  const r2 = run(['finish-step', `--state=${statePath}`, '--review-fallback-reason']);
  assert.equal(r2.status, 2);
  assert.match(r2.stderr, /--review-fallback-reason must be a string/);
});

// ---- Issue #20: shared_file_serialization warnings in merge-plan-fragments & validate-plan-index ----
function runCapture(args) {
  const r = spawnSync('node', [BIN, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID ?? 'mp-bin-test-hermetic-session',
      PI_CODING_AGENT: undefined,
    },
  });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('merge-plan-fragments and validate-plan-index surface shared_file_serialization warnings on JSON + stderr', () => {
  const dir = tmpDir('mp-bin-serial-');
  const fragsPath = path.join(dir, 'fragments.json');
  const outIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(fragsPath, JSON.stringify([
    {
      key: 'drivers',
      tasks: [
        { key: 'd1', description: 'add a', files: ['drivers/a.c', 'drivers/Kbuild'], verify_commands: ['true'] },
        { key: 'd2', description: 'add b', files: ['drivers/b.c', 'drivers/Kbuild'], verify_commands: ['true'] },
        { key: 'd3', description: 'add c', files: ['drivers/c.c', 'drivers/Kbuild'], verify_commands: ['true'] },
      ],
    },
  ]));

  const merged = runCapture(['merge-plan-fragments', `--fragments=${fragsPath}`, `--out=${outIdx}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(merged.status, 0, merged.stderr);
  assert.match(merged.stderr, /^WARN: drivers\/Kbuild appears in 3\/3 tasks and serializes the plan into 3 waves \(hoisting it would yield 1 waves\)$/m);
  const mOut = JSON.parse(merged.stdout);
  assert.equal(mOut.tasks, 3);
  assert.equal(mOut.waves, 3);
  assert.equal(mOut.warnings.length, 1);
  assert.equal(mOut.warnings[0].code, 'shared_file_serialization');
  assert.equal(mOut.warnings[0].file, 'drivers/Kbuild');

  const validated = runCapture(['validate-plan-index', `--plan-index=${outIdx}`]);
  assert.equal(validated.status, 0, validated.stderr);
  assert.match(validated.stderr, /^WARN: drivers\/Kbuild appears in 3\/3 tasks/m);
  const vOut = JSON.parse(validated.stdout);
  assert.equal(vOut.valid, true);
  assert.equal(vOut.warnings.length, 1);
  assert.equal(vOut.warnings[0].code, 'shared_file_serialization');
});

test('merge-plan-fragments and validate-plan-index omit warnings and emit empty stderr on clean plans', () => {
  const dir = tmpDir('mp-bin-clean-');
  const fragsPath = path.join(dir, 'fragments.json');
  const outIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(fragsPath, JSON.stringify([
    {
      key: 'drivers',
      tasks: [
        { key: 'd1', description: 'add a', files: ['drivers/a.c'], verify_commands: ['true'] },
        { key: 'd2', description: 'add b', files: ['drivers/b.c'], verify_commands: ['true'] },
        { key: 'd3', description: 'add c', files: ['drivers/c.c'], verify_commands: ['true'] },
      ],
    },
  ]));

  const merged = runCapture(['merge-plan-fragments', `--fragments=${fragsPath}`, `--out=${outIdx}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(merged.stderr, '');
  const mOut = JSON.parse(merged.stdout);
  assert.equal('warnings' in mOut, false);

  const validated = runCapture(['validate-plan-index', `--plan-index=${outIdx}`]);
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(validated.stderr, '');
  const vOut = JSON.parse(validated.stdout);
  assert.equal('warnings' in vOut, false);
});

test('merge-plan-fragments does not emit shared_file_serialization when genuine deps already serialize tasks', () => {
  const dir = tmpDir('mp-bin-depchain-');
  const fragsPath = path.join(dir, 'fragments.json');
  const outIdx = path.join(dir, 'plan.index.json');
  fs.writeFileSync(fragsPath, JSON.stringify([
    {
      key: 'chain',
      tasks: [
        { key: 'd1', description: 'step 1', files: ['drivers/a.c', 'drivers/Kbuild'], verify_commands: ['true'], deps: [] },
        { key: 'd2', description: 'step 2', files: ['drivers/b.c', 'drivers/Kbuild'], verify_commands: ['true'], deps: ['d1'] },
        { key: 'd3', description: 'step 3', files: ['drivers/c.c', 'drivers/Kbuild'], verify_commands: ['true'], deps: ['d2'] },
        { key: 'd4', description: 'step 4', files: ['drivers/d.c', 'drivers/Kbuild'], verify_commands: ['true'], deps: ['d3'] },
      ],
    },
  ]));

  const merged = runCapture(['merge-plan-fragments', `--fragments=${fragsPath}`, `--out=${outIdx}`, '--generated-at=2026-07-01T00:00:00Z']);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(merged.stderr, '');
  const mOut = JSON.parse(merged.stdout);
  assert.equal(mOut.waves, 4);
  assert.equal('warnings' in mOut, false);

  // Re-validating the exact emitted plan.index.json must agree (0 warnings) because deps are preserved.
  const validated = runCapture(['validate-plan-index', `--plan-index=${outIdx}`]);
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(validated.stderr, '');
  const vOut = JSON.parse(validated.stdout);
  assert.equal(vOut.valid, true);
  assert.equal('warnings' in vOut, false);
});

test('validate-plan-index does not crash when a structurally valid hand-authored index has cyclic deps', () => {
  const dir = tmpDir('mp-bin-cyclic-');
  const ip = path.join(dir, 'plan.index.json');
  fs.writeFileSync(ip, JSON.stringify({
    schema_version: '6.0',
    tasks: [
      { id: 1, description: 'a', wave: 0, files: ['a.js', 'Kbuild'], verify_commands: [], codex: 'no', deps: [3] },
      { id: 2, description: 'b', wave: 1, files: ['b.js', 'Kbuild'], verify_commands: [], codex: 'no', deps: [1] },
      { id: 3, description: 'c', wave: 2, files: ['c.js', 'Kbuild'], verify_commands: [], codex: 'no', deps: [2] },
    ],
  }));
  const res = runCapture(['validate-plan-index', `--plan-index=${ip}`]);
  assert.equal(res.status, 0, res.stderr);
  const vOut = JSON.parse(res.stdout);
  assert.equal(vOut.valid, true);
  assert.equal(vOut.tasks, 3);
  assert.equal('warnings' in vOut, false);
});
