// test/watch-integrity.test.mjs — focused UNIT tests for lib/watch-integrity.mjs.
//
// Complements test/wave-integrity.test.mjs (23 integration tests using real git repos)
// with focused unit tests for the pure utility functions and edge cases that are
// currently only exercised as side-effects of the integration tests.
//
// Coverage:
//   - runGit: _exec injection, error formatting, output trimming
//   - gitLines: empty/multiline output, filter behavior
//   - parsePorcelainV2Entry: all record kinds + malformed/edge cases
//   - watchBaselinePath: path composition
//   - writeWatchBaseline/readWatchBaseline: round-trip + missing file
//   - MAIN_TRANSACTION_FILES / CONTROLLER_STATE_KEYS: membership

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runGit,
  RUN_GIT_MAX_BUFFER,
  gitLines,
  parsePorcelainV2Entry,
  watchBaselinePath,
  writeWatchBaseline,
  readWatchBaseline,
  MAIN_TRANSACTION_FILES,
  CONTROLLER_STATE_KEYS,
  verifyWatchListDelta,
} from '../lib/watch-integrity.mjs';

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

// ── runGit ──────────────────────────────────────────────────────────────────

test('runGit: injects _exec and trims output', () => {
  const fakeExec = (cmd, args, opts) => {
    assert.equal(cmd, 'git');
    assert.deepEqual(args.slice(0, 2), ['-C', '/repo']);
    assert.deepEqual(args.slice(2), ['rev-parse', 'HEAD']);
    return '  abc123\n';
  };
  const result = runGit('/repo', ['rev-parse', 'HEAD'], fakeExec);
  assert.equal(result, 'abc123');
});

test('runGit: formats error with stderr when available', () => {
  const fakeExec = () => {
    const err = new Error('Command failed');
    err.stderr = 'fatal: not a git repository';
    throw err;
  };
  assert.throws(
    () => runGit('/nope', ['status'], fakeExec),
    /git -C \/nope status failed: fatal: not a git repository/,
  );
});

test('runGit: formats error with message when no stderr', () => {
  const fakeExec = () => { throw new Error('spawn ENOENT'); };
  assert.throws(
    () => runGit('/repo', ['log'], fakeExec),
    /git -C \/repo log failed: spawn ENOENT/,
  );
});

test('runGit: passes a maxBuffer of RUN_GIT_MAX_BUFFER', () => {
  let seen;
  const fakeExec = (cmd, args, opts) => { seen = opts; return 'x'; };
  runGit('/repo', ['diff'], fakeExec);
  assert.equal(seen.maxBuffer, RUN_GIT_MAX_BUFFER);
  assert.ok(RUN_GIT_MAX_BUFFER > 1024 * 1024);
});

test('runGit: captures a whole-branch diff larger than the 1 MiB execFileSync default', () => {
  // Regression: finish-step hashes `git diff --no-color <base>...HEAD`; a branch diff over
  // 1 MiB died with spawnSync git ENOBUFS and blocked recording a passing verification.
  const repo = mkdtempTracked(path.join(os.tmpdir(), 'mp-rungit-big-'));
  const g = (...a) => runGit(repo, a);
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.invalid');
  g('config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  g('add', 'a.txt');
  g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'big');
  const line = 'x'.repeat(99) + '\n';
  fs.writeFileSync(path.join(repo, 'big.txt'), line.repeat(15000)); // ~1.5 MB of added lines
  g('add', 'big.txt');
  g('commit', '-q', '-m', 'big');
  const diff = runGit(repo, ['diff', '--no-color', 'main...HEAD']);
  assert.ok(diff.length > 1024 * 1024, 'diff length ' + diff.length);
  assert.ok(diff.includes('+++ b/big.txt'));
});

// ── gitLines ────────────────────────────────────────────────────────────────

test('gitLines: splits multiline output into array', () => {
  const fakeExec = () => 'line1\nline2\nline3\n';
  const result = gitLines('/repo', ['ls-files'], fakeExec);
  assert.deepEqual(result, ['line1', 'line2', 'line3']);
});

test('gitLines: empty output yields empty array', () => {
  const fakeExec = () => '';
  assert.deepEqual(gitLines('/repo', ['status'], fakeExec), []);
});

test('gitLines: filters blank lines', () => {
  const fakeExec = () => 'keep\n\nkeep2\n\n';
  assert.deepEqual(gitLines('/repo', ['ls-files'], fakeExec), ['keep', 'keep2']);
});

test('gitLines: passes _exec through to runGit', () => {
  const fakeExec = (cmd, args) => {
    assert.equal(cmd, 'git');
    return 'only\n';
  };
  assert.deepEqual(gitLines('/repo', ['diff', '--name-only'], fakeExec), ['only']);
});

// ── parsePorcelainV2Entry ───────────────────────────────────────────────────

test('parsePorcelainV2Entry: untracked entry (kind ?)', () => {
  const e = parsePorcelainV2Entry('? new-file.txt');
  assert.deepEqual(e, { xy: '?', path: 'new-file.txt' });
});

test('parsePorcelainV2Entry: ignored entry (kind !)', () => {
  const e = parsePorcelainV2Entry('! ignored.log');
  assert.deepEqual(e, { xy: '!', path: 'ignored.log' });
});

test('parsePorcelainV2Entry: changed entry (kind 1)', () => {
  const line = '1 .M N... 100644 100644 100644 abc123 def456 src/index.ts';
  const e = parsePorcelainV2Entry(line);
  assert.equal(e.xy, '.M');
  assert.equal(e.path, 'src/index.ts');
});

test('parsePorcelainV2Entry: rename entry (kind 2)', () => {
  const line = '2 RM N... 100644 100644 100644 abc123 def456 R100 new.txt\told.txt';
  const e = parsePorcelainV2Entry(line);
  assert.equal(e.xy, 'RM');
  assert.equal(e.path, 'new.txt');
});

test('parsePorcelainV2Entry: unmerged entry (kind u)', () => {
  const line = 'u AA N... 100644 100644 100644 100644 abc123 def456 ghi789 conflicted.ts';
  const e = parsePorcelainV2Entry(line);
  assert.equal(e.xy, 'AA');
  assert.equal(e.path, 'conflicted.ts');
});

test('parsePorcelainV2Entry: path with spaces preserved', () => {
  const e = parsePorcelainV2Entry('? my file with spaces.txt');
  assert.equal(e.path, 'my file with spaces.txt');
});

test('parsePorcelainV2Entry: null for empty input', () => {
  assert.equal(parsePorcelainV2Entry(''), null);
  assert.equal(parsePorcelainV2Entry(null), null);
});

test('parsePorcelainV2Entry: null for unrecognized kind', () => {
  assert.equal(parsePorcelainV2Entry('# header'), null);
});

test('parsePorcelainV2Entry: kind 1 with too few fields returns null', () => {
  // Truncated entry — missing path
  assert.equal(parsePorcelainV2Entry('1 .M N... 100644 100644 100644 abc123 def456'), null);
});

// ── watchBaselinePath ───────────────────────────────────────────────────────

test('watchBaselinePath: composes .wave-N.watch.json', () => {
  const p = watchBaselinePath('/bundle', 3);
  assert.equal(p, path.join('/bundle', '.wave-3.watch.json'));
});

test('watchBaselinePath: wave 0', () => {
  const p = watchBaselinePath('/bundle', 0);
  assert.ok(p.endsWith('.wave-0.watch.json'));
});

// ── writeWatchBaseline / readWatchBaseline ──────────────────────────────────

test('writeWatchBaseline + readWatchBaseline: round-trip', () => {
  const dir = mkdtempTracked(path.join(os.tmpdir(), 'watch-bl-'));
  const baseline = {
    snapshots: [{ repo: '/repo', head: 'abc123', dirty: new Map([['file.ts', 'hash']]) }],
    bundle: { bundleDir: dir, eventsBytes: 42, eventsSha: 'deadbeef', stateText: 'key: val' },
  };
  const written = writeWatchBaseline(dir, 2, baseline);
  assert.ok(fs.existsSync(written));
  const read = readWatchBaseline(dir, 2);
  assert.deepEqual(read.snapshots[0].head, 'abc123');
  assert.deepEqual(read.bundle.eventsSha, 'deadbeef');
  fs.rmSync(dir, { recursive: true });
});

test('readWatchBaseline: returns null for missing file', () => {
  const dir = mkdtempTracked(path.join(os.tmpdir(), 'watch-bl-'));
  assert.equal(readWatchBaseline(dir, 99), null);
  fs.rmSync(dir, { recursive: true });
});

test('writeWatchBaseline: uses atomic tmp+rename', () => {
  const dir = mkdtempTracked(path.join(os.tmpdir(), 'watch-bl-'));
  writeWatchBaseline(dir, 1, { snapshots: [], bundle: {} });
  // No leftover .tmp file
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
  assert.equal(files.length, 0);
  fs.rmSync(dir, { recursive: true });
});

// ── MAIN_TRANSACTION_FILES ──────────────────────────────────────────────────

test('readWatchBaseline: propagates corrupt JSON and non-ENOENT I/O errors', () => {
  const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-watch-corrupt-'));
  const file = watchBaselinePath(dir, 1);
  assert.equal(readWatchBaseline(dir, 1), null);
  fs.writeFileSync(file, '{');
  assert.throws(() => readWatchBaseline(dir, 1), SyntaxError);
  fs.writeFileSync(file, 'null');
  assert.throws(() => readWatchBaseline(dir, 1), /watch baseline/);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => readWatchBaseline(dir, 1), { code: 'EISDIR' });
});

test('writeWatchBaseline: each publication uses its own transaction temp file', (t) => {
  const dir = mkdtempTracked(path.join(os.tmpdir(), 'mp-watch-temp-'));
  const rename = t.mock.method(fs, 'renameSync');
  writeWatchBaseline(dir, 1, { snapshots: {} });
  writeWatchBaseline(dir, 1, { snapshots: {} });
  const temps = rename.mock.calls.map(({ arguments: [tmp, target] }) => {
    assert.equal(target, watchBaselinePath(dir, 1));
    return path.basename(tmp);
  });
  assert.equal(new Set(temps).size, 2);
  for (const tmp of temps) assert.match(tmp, /^\.wave-1\.watch\.json\.tmp-\d+-[a-f0-9]{8}$/);
  for (const name of ['state.yml', '.wave-recording.json', 'wave-1.dispatch.json',
    'wave-1.dispatch.attempt-1', '.wave-1.watch.json']) {
    assert.ok(MAIN_TRANSACTION_FILES.some(re => re.test(name + '.tmp-123-abcd1234')), name);
  }
  assert.deepEqual(fs.readdirSync(dir), ['.wave-1.watch.json']);
});

test('MAIN_TRANSACTION_FILES: matches state.yml', () => {
  assert.ok(MAIN_TRANSACTION_FILES.some((re) => re.test('state.yml')));
});

test('MAIN_TRANSACTION_FILES: matches events.jsonl', () => {
  assert.ok(MAIN_TRANSACTION_FILES.some((re) => re.test('events.jsonl')));
});

test('MAIN_TRANSACTION_FILES: matches wave watch baseline', () => {
  assert.ok(MAIN_TRANSACTION_FILES.some((re) => re.test('.wave-5.watch.json')));
});

test('MAIN_TRANSACTION_FILES: matches plan.index.json', () => {
  assert.ok(MAIN_TRANSACTION_FILES.some((re) => re.test('plan.index.json')));
});

test('MAIN_TRANSACTION_FILES: excludes arbitrary files', () => {
  assert.ok(!MAIN_TRANSACTION_FILES.some((re) => re.test('random.md')));
  assert.ok(!MAIN_TRANSACTION_FILES.some((re) => re.test('src/index.ts')));
});

test('MAIN_TRANSACTION_FILES: includes owner sentinels (Guard D owns them)', () => {
  // Owner lock + heartbeat files ARE allowed MAIN writes — the commit pathspec
  // excludes them from shipping, and Guard D validates their presence. Content
  // validation is skipped (a child forging a sentinel is Guard D's problem).
  assert.ok(MAIN_TRANSACTION_FILES.some((re) => re.test('.owner.lock')));
  assert.ok(MAIN_TRANSACTION_FILES.some((re) => re.test('.owner.hb.session-1')));
});

// ── CONTROLLER_STATE_KEYS ───────────────────────────────────────────────────

test('CONTROLLER_STATE_KEYS: includes wave transaction keys', () => {
  for (const key of ['active_run', 'tasks', 'updated_at', 'worktree', 'status', 'phase']) {
    assert.ok(CONTROLLER_STATE_KEYS.has(key), `should include ${key}`);
  }
});

test('CONTROLLER_STATE_KEYS: excludes non-transaction keys', () => {
  assert.ok(!CONTROLLER_STATE_KEYS.has('goals'));
  assert.ok(!CONTROLLER_STATE_KEYS.has('slug'));
  assert.ok(!CONTROLLER_STATE_KEYS.has('refs'));
  assert.ok(!CONTROLLER_STATE_KEYS.has('plan_index_path'));
});

test('deleting a pending task from state.yml mid-wave is controller tamper', () => {
  const repo = mkdtempTracked(path.join(os.tmpdir(), 'mp-watch-delete-'));
  const bundleDir = path.join(repo, 'docs', 'masterplan', 'slug');
  fs.mkdirSync(bundleDir, { recursive: true });
  const stateText = (tasks) => [
    'schema_version: "8.0"',
    'slug: slug',
    'status: active',
    'phase: execute',
    'tasks: ' + JSON.stringify(tasks),
    'active_run: {"wave":1}',
    '',
  ].join('\n');
  const beforeText = stateText([
    { id: 1, status: 'pending' },
    { id: 2, status: 'pending' },
  ]);
  fs.writeFileSync(path.join(bundleDir, 'state.yml'), stateText([{ id: 1, status: 'pending' }]));
  const snap = { repo, head: 'aaa', isMain: true, entries: {} };
  const watch = verifyWatchListDelta(
    { [repo]: snap },
    { [repo]: { ...snap } },
    [],
    { bundle: { bundleDir, stateText: beforeText } },
  );
  const stateViolation = watch.violations.find((v) => String(v.path).endsWith('state.yml'));
  assert.ok(stateViolation, JSON.stringify(watch));
  assert.match(stateViolation.reason, /task 2 was removed during the wave/);
  assert.equal(stateViolation.controllerTamper, true);
  assert.equal(watch.ok, false);
});
