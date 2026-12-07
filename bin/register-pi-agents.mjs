// bin/register-pi-agents.mjs — register the masterplan agents for a pi host.
//
// Claude Code discovers agents/mp-*.md via its plugin loader as the
// `masterplan:mp-*` namespace. Pi hosts need adapted copies under
// `~/.pi/agent/agents/` with the `model:` line REMOVED: the frontmatter lane alias
// is retired. The governed host owns routing, not source frontmatter.
//
// Registration is **bare-only**: one file per agent (`mp-X.md`). Colon alias
// copies (`masterplan:mp-X.md`) are no longer emitted. On write, managed
// leftover colon files (one per agents/mp-*.md basename, including SKIP_FOR_PI)
// are removed. --check reports those leftovers as drift. Unmanaged
// masterplan:mp-*.md files outside the managed set are left alone (UNEXPECTED
// only if they match owned bare patterns that this run did not produce).
//
// CD-1 (project-local tooling): invoked as `node bin/register-pi-agents.mjs`. No deps.
// Fail-closed CLI: only `--check` and `--help` are recognized; any other option or
// unexpected argument is rejected with exit 2 BEFORE any filesystem access. This
// script MUTATES ~/.pi/agent/agents/ in write mode, so an unknown flag must never
// fall through to a write (the A6 repair — previously `--help`/any typo ran a full
// write and exited 0).
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { gitEnv } from '../lib/config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const PI_USER_AGENTS_DIR = join(homedir(), '.pi', 'agent', 'agents');

function resolveRepoRoot() {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: REPO_ROOT, encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return out;
  } catch { /* fall through to module-derived root */ }
  return REPO_ROOT;
}

// Historical CC plugin namespace prefix. Colon alias *generation* is retired;
// the constant remains so managed cleanup can target leftover masterplan:mp-*.md.
const COLON_PREFIX = 'masterplan:';

// Agents that are CC-only by design and must NOT be registered for pi. Empty since
// fresh-eyes-remediation C7 (2026-08-30) deleted mp-implementer.md — the mechanism stays:
// any future CC-only agent is added here (and gets a test via runRegister's skipSet seam).
// Skip bare install; managed colon leftovers for listed names are still cleaned.
const SKIP_FOR_PI = new Set();

function mapModelLine(body, file) {
  // Strip only frontmatter. A body line beginning model: is reviewer-authored prose.
  const match = body.match(/^(---\r?\n)([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/m);
  if (!match || match.index !== 0) throw new Error(`${file}: missing frontmatter`);
  const frontmatter = match[2].replace(/^model:[^\r\n]*(?:\r?\n|$)/gm, '');
  return { mapped: null, body: match[1] + frontmatter + match[3] + body.slice(match[0].length) };
}

// Planning judges return a plan or a decomposition, not a verified change, so the governed
// boundary must not hold them to the verifier contract. Only these three judge-preset agents
// get `verifierContract: false`; breaker agents keep the default contract.
const PLANNING_JUDGE_AGENTS = new Set(['mp-planner.md', 'mp-spec-decomposer.md', 'mp-subsystem-planner.md']);

function addPlanningVerifierContract(body, file) {
  if (!PLANNING_JUDGE_AGENTS.has(file)) return body;
  const match = body.match(/^(---\r?\n)([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/m);
  if (!match || match.index !== 0) throw new Error(`${file}: missing frontmatter`);
  const frontmatter = match[2];
  if (!/^preset:\s*judge\s*$/m.test(frontmatter) || /^verifierContract:/m.test(frontmatter)) return body;
  const eol = match[1].endsWith('\r\n') ? '\r\n' : '\n';
  const withContract = frontmatter.replace(/^(preset:\s*judge[ \t]*)(\r?\n|$)/m,
    (_, line, end) => `${line}${end || eol}verifierContract: false${end}`);
  return match[1] + withContract + match[3] + body.slice(match[0].length);
}

/** Retired host pins refuse before registration writes; never echo their values. */
function assertNoLaneOverrides(homeDir) {
  const file = join(homeDir, '.config', 'masterplan', 'lane-overrides.json');
  let value;
  try { value = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error('lane-overrides.json retired; remove it and migrate choices to inference routing');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length)
    throw new Error('lane-overrides.json retired; remove it and migrate choices to inference routing');
}

// Kept for unit-test compatibility / historical callers; no longer used by write path.
function mapNameLine(body, file) {
  const m = body.match(/^name:\s*(\S+)\s*$/m);
  if (!m) throw new Error(`${file}: no \`name:\` frontmatter line to prefix`);
  const base = m[1];
  if (base.startsWith(COLON_PREFIX)) return body;
  return body.replace(/^name:\s*\S+\s*$/m, `name: ${COLON_PREFIX}${base}`);
}

// Bare-only: one pi file per CC agent (model hint removed; name unchanged).
function outputsFor(file, modelMappedBody) {
  const base = file.replace(/\.md$/, '');
  return [{ rel: `${base}.md`, body: modelMappedBody }];
}

/** Managed colon alias path for a source basename (e.g. mp-planner.md → masterplan:mp-planner.md). */
function managedColonRel(file) {
  return `${COLON_PREFIX}${file}`;
}

// Pure, filesystem-driven core. main() wraps this with real dirs + argv; tests call it
// with temp dirs. `check` mode is strictly read-only (no writes, no deletes, no mkdir);
// it reports drift (mismatch, missing, stale, or unexpected files) and returns a count.
// Owned-files manifest: the tool's memory of which target files it manages.
// Write mode removes previously-managed files whose source agent is gone;
// files that never appear in a manifest are NEVER touched (they may be
// user-authored) — they surface as UNEXPECTED for manual review instead.
const MANAGED_MANIFEST = '.masterplan-managed.json';

function loadManagedManifest(targetDir) {
  try {
    const m = JSON.parse(readFileSync(join(targetDir, MANAGED_MANIFEST), 'utf8'));
    if (m && m.schema === 1 && Array.isArray(m.files)) return new Set(m.files.map(String));
  } catch {
    /* missing or corrupt manifest -> pre-manifest adoption semantics: adopt only
       the current canonical outputs, never delete anything unknown */
  }
  return new Set();
}

function writeManagedManifest(targetDir, files) {
  writeFileSync(
    join(targetDir, MANAGED_MANIFEST),
    JSON.stringify({ schema: 1, files: [...files].sort() }, null, 2) + '\n',
    'utf8',
  );
}

export function runRegister({ agentsDir, targetDir, check, skipSet = SKIP_FOR_PI, homeDir = homedir() }) {
  assertNoLaneOverrides(homeDir);
  const files = readdirSync(agentsDir).filter((f) => /^mp-.*\.md$/.test(f)).sort();
  if (files.length === 0) throw new Error(`no mp-*.md found under ${agentsDir}`);
  // Write mode ensures the target dir exists; check mode must NOT create anything.
  if (!check) mkdirSync(targetDir, { recursive: true });

  let drift = 0;
  let written = 0;
  let skipped = 0;
  let removed = 0;
  const report = [];
  const prevManaged = loadManagedManifest(targetDir);
  // Bare rels actually produced from canonical agents this run (the manifest's
  // ownership list). expectedBare is broader: it also covers skip-agent paths
  // purely to suppress UNEXPECTED noise.
  const producedBare = new Set();
  // Dest filenames this run owns for orphan detection (bare only) + managed colon names
  // we deliberately clean (expected so they are not UNEXPECTED, but handled separately).
  const expectedBare = new Set();
  const managedColon = new Set();

  for (const file of files) {
    managedColon.add(managedColonRel(file));

    if (skipSet.has(file)) {
      const why = 'CC-only by design (SKIP_FOR_PI)';
      // Stale bare + managed colon for skipped agents: check → drift; write → remove.
      for (const rel of [`${file}`, managedColonRel(file)]) {
        expectedBare.add(rel); // suppress UNEXPECTED for these managed paths
        const stale = join(targetDir, rel);
        if (existsSync(stale)) {
          if (check) {
            drift++;
            report.push(`DRIFT  ${rel} (stale: ${file} is now CC-only / colon retired; re-run without --check to remove)`);
          } else {
            unlinkSync(stale);
            removed++;
            report.push(`RMSTALE ${rel}  (${file} is now CC-only / colon retired)`);
          }
        }
      }
      report.push(`SKIP   ${file}  (${why})`);
      skipped++;
      continue;
    }

    const srcBody = readFileSync(join(agentsDir, file), 'utf8');
    const body = addPlanningVerifierContract(mapModelLine(srcBody, file).body, file);
    for (const out of outputsFor(file, body)) {
      expectedBare.add(out.rel);
      producedBare.add(out.rel);
      const dstPath = join(targetDir, out.rel);
      if (check) {
        const installed = existsSync(dstPath) ? readFileSync(dstPath, 'utf8') : null;
        if (installed !== out.body) {
          drift++;
          report.push(`DRIFT  ${out.rel} (installed ${installed === null ? 'MISSING' : 'differs from canonical+map'})`);
        } else {
          report.push(`OK     ${out.rel}  (host-owned routing; no model hint emitted)`);
        }
      } else {
        writeFileSync(dstPath, out.body, 'utf8');
        written++;
        report.push(`WROTE  ${out.rel}  (host-owned routing; no model hint emitted)`);
      }
    }

    // Managed colon leftover for non-skipped agents (retired dual-reg).
    const colonRel = managedColonRel(file);
    expectedBare.add(colonRel);
    const colonPath = join(targetDir, colonRel);
    if (existsSync(colonPath)) {
      if (check) {
        drift++;
        report.push(`DRIFT  ${colonRel} (retired colon alias; re-run without --check to remove)`);
      } else {
        unlinkSync(colonPath);
        removed++;
        report.push(`RMCOLON ${colonRel}  (bare-only registration)`);
      }
    }
  }

  // Orphan detection for bare mp-*.md not produced this run.
  // Unmanaged masterplan:mp-*.md outside managedColon are IGNORED (not drift, not deleted).
  // prevManaged entries are handled by the manifest sweep below, not here.
  if (existsSync(targetDir)) {
    for (const name of readdirSync(targetDir)) {
      if (!/^mp-.*\.md$/.test(name)) continue; // bare only for unexpected
      if (expectedBare.has(name) || prevManaged.has(name)) continue;
      const note = `UNEXPECTED ${name} (not produced from current agents/*.md — manual review)`;
      if (check) { drift++; report.push(`DRIFT  ${note}`); }
      else { report.push(note); }
    }
  }

  // Managed-manifest sweep: files this tool owned on the previous run but no
  // longer produces (source agent deleted or renamed) are removed in write
  // mode and previewed as drift in check mode. This is the safe cleanup for
  // agent deletions — only tool-owned files are ever touched.
  for (const rel of [...prevManaged].filter((r) => !producedBare.has(r)).sort()) {
    const stalePath = join(targetDir, rel);
    if (!existsSync(stalePath)) continue;
    if (check) {
      drift++;
      report.push(`DRIFT  ${rel} (managed previously; no longer produced — re-run without --check to remove)`);
    } else {
      unlinkSync(stalePath);
      removed++;
      report.push(`REMOVED ${rel}  (managed previously; no longer produced)`);
    }
  }
  if (!check) writeManagedManifest(targetDir, producedBare);

  return { report, drift, written, skipped, removed, registered: files.length - skipped, managedColon: [...managedColon] };
}

// Exported for unit tests (test/register-pi-agents.test.mjs). main() is the only thing
// that touches the real host filesystem; runRegister takes explicit dirs.
export { COLON_PREFIX, SKIP_FOR_PI, mapModelLine, mapNameLine, outputsFor, managedColonRel };

const USAGE = `Usage: node bin/register-pi-agents.mjs [--check] [--help]

Registers the masterplan agents for a pi host: writes bare mp-*.md copies
under ~/.pi/agent/agents/ with the model: line REMOVED — the lane alias in the
source is stripped without a model map (already model-free source is accepted).
The governed host owns routing; source name, preset, tools and body are retained. Colon alias copies are retired
and cleaned.
Owns a manifest (.masterplan-managed.json) listing which files it manages; in
write mode it removes previously-managed files whose source agent is gone.
Files it never managed are left untouched and reported as UNEXPECTED for
manual review.

Options:
  --check   Read-only drift check: compare installed files against canonical
            agents/mp-*.md after frontmatter model-line removal. Reports
            drift; exits 1 on drift, 0 when in sync. Never writes, deletes, or
            creates anything.
  --help    Print this help and exit. Read-only — performs no writes.

Any unrecognized option or unexpected argument is rejected with exit 2.
This script MUTATES ~/.pi/agent/agents/ in write mode, so an unknown flag
must never fall through to a write. (--help and typo paths are safe: they
change nothing on disk.)
`;

/**
 * Strict, fail-closed CLI parser. Recognized options only: --check, --help.
 * Anything else — unknown flags OR positional args — throws; main() maps the
 * throw to stderr + exit 2 before any filesystem access. `--help` short-circuits
 * in main() and returns before runRegister is ever called.
 */
export function parseCliArgs(argv) {
  const opts = { check: false, help: false };
  for (const arg of argv) {
    if (arg === '--check') { opts.check = true; continue; }
    if (arg === '--help') { opts.help = true; continue; }
    if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}\n\n${USAGE}`);
    }
    throw new Error(`unexpected argument: ${arg}\n\n${USAGE}`);
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`register-pi-agents: ${e.message}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  const check = opts.check;
  const agentsDir = join(resolveRepoRoot(), 'agents');
  const targetDir = PI_USER_AGENTS_DIR;
  let result;
  try { result = runRegister({ agentsDir, targetDir, check }); }
  catch (error) { console.error(`register-pi-agents: ${error.message}`); process.exit(2); }
  const { report, drift, written, skipped, removed, registered } = result;

  for (const line of report) console.error(line);
  if (check) {
    if (drift > 0) {
      console.error(`register-pi-agents: ${drift} drift item(s) — re-run without --check to resync.`);
      process.exit(1);
    }
    const skipNote = skipped > 0 ? `, ${skipped} skipped (CC-only)` : '';
    console.error(`register-pi-agents: ${registered} agent(s) (bare-only${skipNote}) in sync at ${targetDir}`);
  } else {
    const parts = [`${written} wrote`, `${registered} bare`];
    if (removed > 0) parts.push(`${removed} retired/stale removed`);
    if (skipped > 0) parts.push(`${skipped} skipped (CC-only)`);
    console.error(`register-pi-agents: ${parts.join(' · ')} — to ${targetDir}`);
    console.error('register-pi-agents: verify with `node bin/register-pi-agents.mjs --check` (drift) and bare subagent probes.');
  }
}

function isMain() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// Run main() only when executed directly (not when imported by tests).
if (isMain()) main();
