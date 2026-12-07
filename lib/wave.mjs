// lib/wave.mjs — wave preparation + post-barrier scope verification (build step 4).
//
// Pure wave-preparation, scope-verification, and launch-context helpers (originally two functions bracketing the L2 Workflow engine; now six exports) that keep ALL decidable logic in tested L1 code
// (design goals 2/3: deterministic, zero-LLM-token, unit-tested — never re-interpreted prose):
//
//   prepareWave(state, planIndex, wave, config, env) -> { wave, tasks: [routed payload] }
//     Merges each wave-N PENDING task's state fields {id,wave,status,files} with its
//     plan.index.json fields {description,verify_commands,codex,sensitive,conversational},
//     and emits a LEAN per-task payload carrying the dispatch `class` (routing is resolved
//     downstream from the policy, not pre-baked here — C6).
//     the shell passes to the workflow via `args`. A Workflow script has no module/fs access, so
//     "L2 consumes the dispatch module" can ONLY mean L1 pre-resolves routing HERE — this is that.
//     The pending filter mirrors decideNextAction's dispatch_wave/recover task set exactly.
//     Each task's dispatch files are RESOLVED once (plan.index wins when it declares any, else
//     state's) and reused for routing, the payload, AND verifyScope (via declaredScope) so dispatch
//     and the F-SCOPE allow-set can never disagree. Two dispatch-time gates fail loud BEFORE launch:
//     a plan-vs-state file-set divergence (drift), and checkWaveDisjoint over the resolved sets.
//
//   checkWaveDisjoint(resolvedTasks) -> { ok, conflicts: [{ a, b, shared }] }
//     PURE pairwise overlap check over the RESOLVED per-task file sets. Declarations are compared
//     as paths (directory containment and equivalent spellings); `shared` lists them as written.
//     validatePlanIndex already lints plan.index.json overlaps, but prepareWave dispatches the
//     plan/state-MERGED files — an overlap that only emerges after the merge (plan-side omitted,
//     state-side collides) is invisible to that lint. prepareWave composes this and throws on any
//     conflict, gating BEFORE dispatch. With comparison loci (opts), each task's files are
//     canonicalized once through multi-repo resolution for the comparison only, so an absolute
//     MAIN/worktree path and a relative spelling of it meet here; `shared` stays as written.
//
//   declaredScope(state, wave, planIndex?) -> [files]
//     The union of EVERY wave-N task's RESOLVED files — done included. At the post-barrier moment
//     nothing is committed yet (agents never commit), so a task that finished earlier in this same
//     wave still has uncommitted edits in its declared files; they are allowed. Passed the optional
//     planIndex it resolves each task's files the SAME way prepareWave dispatched them (plan-wins-
//     when-present); omit it and it falls back to state.tasks[].files — byte-identical to the old
//     2-arg call, so existing callers are unaffected while the F-SCOPE allow-set tracks dispatch.
//
//   verifyScope(declared, before, after) -> { ok, touched, outOfScope }
//     The D6/F-SCOPE post-barrier check. The spike found agents may write OUTSIDE their cwd-
//     relative scope; the shell captures the git-touched path set before launch and after the
//     barrier, and this computes (after - before) and flags anything not `declared`. Git runs
//     in the shell (bin is fs-only); the set math is tested here.
//
//   buildWaveLaunchContext({ state, planIndexPath, wave, routingInputs, reposAllowlist?, _exec? })
//     -> { prepared, planIndex, MAIN }
//     Shared PREPARE/EXECUTE launch-context seam: plan-index read, config/env from injected
//     routingInputs, prepareWave, MAIN from bundleDir. Callers own routing-input source selection.

// Routing/backend/eligibility decisions live in lib/dispatch/ (the consolidated dispatch
// module); this module is their wave-shaped consumer. qctlEligible is re-exported for the
// callers that historically imported it from here.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { resolveTaskBackend, qctlEligible } from './dispatch/index.mjs';
import { gitEnv } from './config.mjs';
// The pure handoff-idempotency module (spec §5.5): environmental facts are captured shell-side
// HERE (captureInputFingerprint) and passed in as plain data — the module never shells out.
import { computeTaskSpecHash, computeInputFingerprint, composeHandoffKey } from './fabric-idempotency.mjs';
import { parseGoals } from './goals.mjs';
import { declarationsOverlap, pathWithinDeclaredScope } from './declared-scope.mjs';
import { canonicalizeScopePaths, resolveComparisonLoci } from './dispatch/multi-repo.mjs';
import { worktreePathFor } from './worktree.mjs';

export { qctlEligible };

// ---- input-fingerprint capture (spec §5.5 frozen dispatch record) ----------------------------
//
// Captured ONCE at work-item launch time, alongside the immutable F-SCOPE scope snapshot, so the
// handoff key binds each dispatched task to the exact repo + policy/worker state it launched
// against. Shell-side by design (fabric-idempotency is pure); git is -C-qualified and injectable
// (`_exec`) following the runGit idiom in watch-integrity.mjs. Deterministic for an unchanged tree:
// the dirty digest is a stable sha256 over `git status --porcelain` + the diff of tracked
// changes — the payload carries fingerprint fields, never raw diffs.
export function captureInputFingerprint(worktreeDir, { policyVersion = '', workerVersion = '' } = {}, _exec = execFileSync) {
  const git = (args) => {
    try {
      return String(_exec('git', ['-C', worktreeDir, ...args], { encoding: 'utf8', env: gitEnv({}, undefined, { stripIndex: true }), stdio: ['ignore', 'pipe', 'pipe'] })).trim();
    } catch (err) {
      const stderr = String(err?.stderr ?? '').trim();
      throw new Error(`captureInputFingerprint: git -C ${worktreeDir} ${args.join(' ')} failed: ${stderr || err.message}`);
    }
  };
  const head = git(['rev-parse', 'HEAD']);
  const status = git(['status', '--porcelain']);
  // Tracked-change content: an unchanged tree yields identical bytes → identical digest.
  const diff = status ? git(['diff', 'HEAD']) : '';
  const dirtyDigest = status
    ? createHash('sha256').update(`${status}\n${diff}`, 'utf8').digest('hex')
    : '';
  return { head, dirtyDigest, policyVersion: String(policyVersion), workerVersion: String(workerVersion) };
}

// What the workflow actually needs per task. NEVER spec excerpts or
// file contents — this payload transits the orchestrator context (goal 3).
// (C6: the legacy pre-resolved target/eligible/reason routing payload was deleted —
// routing is policy-resolved from the task class downstream.)


// ---- fabric-mode routing (strangler phase flag: state.dispatch.fabric / config.fabric) --------
//
// Routing/eligibility no longer runs through masterplan's DUPLICATED routing brain (the
// pre-resolved target/backend decision modules were deleted in C6). Each task carries only its
// dispatch `class`; the routing-policy resolver (lib/dispatch/routing-policy.mjs) maps that
// class to its governed agent role + lane model — one routing brain, not two. This is the
// SAME strangler phase flag that gates the wave dispatch op (buildWaveDispatchOp's `fabric`
// branch, sourced from state.dispatch.fabric).
//
// A2 (2026-08-30): the former default `masterplan-implementation` is not a governed class and
// fell back to `workflow.defaultClass: "unknown"`. Repointed to the existing `bounded-edit` class
// (agent `builder`, writes: true, cap: `edit` — the implementer semantic). Routing is neutral —
// `bounded-edit` carries the same agent/model chain as the effective `unknown` fallback, so no
// in-flight bundle changes lane; the spawn-record `capability` field does change chat→edit, but it
// is recorded only (no gating consumer reads it).
const FABRIC_DEFAULT_CLASS = 'bounded-edit';

// Resolve the dispatch CLASS the seam hands to core resolve/guard. plan.index may pin a task `class`;
// otherwise the masterplan-worker default (the policy-overlay-governed implementer class). NO codex/inline/backend
// decision is made here — that is exactly the routing that moves to core under the seam.
function resolveTaskClass(planTask) {
  const c = planTask?.class;
  return typeof c === 'string' && c.length ? c : FABRIC_DEFAULT_CLASS;
}

// The lean fabric payload: only what the seam adapter consumes. NO target/eligible/reason —
// those are resolved downstream by core resolve/guard from the task `class`, not pre-baked here.
// The ONE exception is the dormant qctl `backend` discriminator, attached by prepareWave
// (not here) only when the qctl flag is armed AND the task is eligible — see prepareWave below.
function fabricPayload(stateTask, planTask, taskClass, files) {
  return {
    id: stateTask.id,
    description: planTask.description ?? '',
    files,
    verify_commands: planTask.verify_commands ?? [],
    class: taskClass,
  };
}

// ---- dispatch file-set resolution + disjointness (the dispatch-time concurrency guards) ------
//
// Each task's files appear in BOTH plan.index.json (the planner's current intent) and
// state.tasks[].files (seeded from the plan; the fallback). prepareWave RESOLVES them to ONE set and
// reuses it for routing, the dispatched payload, AND the launch-time F-SCOPE scope snapshot — so the
// scope an agent is dispatched with and the scope F-SCOPE later polices are provably the same set.
const fileList = (x) => (Array.isArray(x) ? x : []);
const sameFileSet = (a, b) => {
  const sa = new Set(fileList(a));
  const sb = new Set(fileList(b));
  return sa.size === sb.size && [...sa].every((f) => sb.has(f));
};

// Dispatch-time resolver: plan-side wins when present, else state-side, but FAIL LOUD when BOTH sides
// declare files that DISAGREE. That is plan/state drift — dispatching one scope while verifyScope
// polices another — so it mirrors the no-plan-entry throw rather than silently trusting one side.
function resolveDispatchFiles(planFiles, stateFiles, id, wave) {
  const pf = fileList(planFiles);
  const sf = fileList(stateFiles);
  if (pf.length && sf.length && !sameFileSet(pf, sf)) {
    throw new Error(
      `prepareWave: task ${JSON.stringify(id)} (wave ${wave}) has divergent file sets — ` +
        `plan.index.json [${pf.join(', ')}] vs state.yml [${sf.join(', ')}]. Re-run the planner or ` +
        `reconcile state.tasks[].files so dispatch and F-SCOPE agree.`
    );
  }
  return pf.length ? pf : sf;
}

// checkWaveDisjoint: PURE pairwise overlap over the RESOLVED file sets. Returns every colliding pair
// so the shell can surface a precise pre-dispatch gate. prepareWave composes this and throws on !ok.
// `shared` is the declarations as written (left task's order, then the other spelling when it differs).
// opts ({ loci } or { repoRoot|mainRoot, worktree, slug }): when a repository root is known, each
// task's files are canonicalized ONCE through multi-repo resolution for comparison only, so a
// relative path and an absolute MAIN/worktree spelling of it collide. Returned declarations stay as
// written; without a root the comparison is purely lexical.
export function checkWaveDisjoint(resolvedTasks = [], opts = {}) {
  const list = Array.isArray(resolvedTasks) ? resolvedTasks : [];
  const loci = resolveComparisonLoci(opts);
  const written = list.map((t) => fileList(t.files));
  const compared = loci ? written.map((files) => canonicalizeScopePaths(files, loci)) : written;
  const conflicts = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const shared = overlappingDeclarations(written[i], written[j], compared[i], compared[j]);
      if (shared.length) conflicts.push({ a: list[i].id, b: list[j].id, shared });
    }
  }
  return { ok: conflicts.length === 0, conflicts };
}

function overlappingDeclarations(left, right, leftCmp = left, rightCmp = right) {
  const shared = [];
  const seen = new Set();
  const add = (decl) => {
    if (seen.has(decl)) return;
    seen.add(decl);
    shared.push(decl);
  };
  for (let i = 0; i < left.length; i++) {
    for (let j = 0; j < right.length; j++) {
      if (!declarationsOverlap(leftCmp[i], rightCmp[j])) continue;
      add(left[i]);
      if (right[j] !== left[i]) add(right[j]);
    }
  }
  return shared;
}

// `dispatchInputs` (optional, 7th arg): the launch-time capture from captureInputFingerprint plus
// the run id — { runId, head, dirtyDigest, policyVersion, workerVersion }. When present, each
// task payload gains a LEAN `idempotency` block (task_spec_hash, input_fingerprint, handoff_key —
// hashes only, never raw diffs) computed via the pure fabric-idempotency module, and the wave result
// carries `input_fingerprint` for the frozen dispatch record (spec §5.5). Omitted → payload and
// return shape are byte-identical to the pre-fingerprint contract.
// `opts` (optional, 8th arg): comparison loci for checkWaveDisjoint only (see there). It never
// rewrites the returned tasks[].files or scope, so task_spec_hash/handoff_key are unchanged.
export function prepareWave(state = {}, planIndex = {}, wave, config = {}, env = {}, reposAllowlist, dispatchInputs, opts = {}) {
  // Mirror the integer-wave invariant the rest of the pipeline enforces (set-active-run,
  // decideNextAction): a string/float wave matches NOTHING in the filter below, which would
  // silently emit an empty wave. Fail loud at the source instead.
  if (!Number.isInteger(wave)) {
    throw new Error(`prepareWave: wave must be an integer (got ${JSON.stringify(wave)}).`);
  }
  // Strangler phase flag — SAME source as the wave dispatch op (buildWaveDispatchOp's `fabric`
  // branch reads state.dispatch?.fabric). Fabric is the ONLY wave path (C6 deleted the
  // pre-resolved target/backend payload; dispatch-wave fails closed on a non-fabric
  // bundle), so every task carries the class-only fabric payload unconditionally.
  const list = Array.isArray(planIndex) ? planIndex : Array.isArray(planIndex?.tasks) ? planIndex.tasks : [];
  // Key by STRING id (plan.index ids are often "1"; state ids are 1) — same normalization as
  // applyPlanIndex, so the lookup is type-insensitive.
  const byId = new Map(list.map((p) => [String(p.id ?? p.idx), p]));
  // SAME set decideNextAction dispatches: this wave's not-yet-done tasks.
  const pending = (state.tasks ?? []).filter(
    (t) => t.wave === wave && t.status !== 'done' && t.status !== 'blocked' && t.status !== 'waived'
  );
  const tasks = pending.map((st) => {
    const p = byId.get(String(st.id));
    // A wave task with no plan.index entry can't be routed or described — that's plan/state
    // drift. Fail loud (mirror backfill-waves) rather than dispatch a description-less no-op.
    if (!p) {
      throw new Error(
        `prepareWave: task ${JSON.stringify(st.id)} (wave ${wave}) has no plan.index.json entry — ` +
          `cannot resolve its description/verify_commands/routing. Re-run the planner or rebuild plan.index.json.`
      );
    }
    // Resolve the dispatch file set ONCE (plan-wins-when-present; throws on plan/state divergence) and
    // reuse it for routing, the payload, AND declaredScope — so dispatch scope === the F-SCOPE allow-set.
    const files = resolveDispatchFiles(p.files, st.files, st.id, wave);
    // Merge for the qctl seam: state owns {id,wave,status,files}; plan.index owns the exec
    // fields resolveTaskBackend reads (files/description/verify_commands/sensitive).
    const merged = {
      files,
      description: p.description,
      verify_commands: p.verify_commands ?? [],
      codex: p.codex ?? null,
      sensitive: p.sensitive,
      conversational: p.conversational,
    };
    // Routing is deferred to core resolve/guard via the seam — carry only the class.
    const payload = fabricPayload(st, p, resolveTaskClass(p), files);
    // Dormant qctl seam (docs/design/qctl-multi-repo-apply.md): when the qctl discriminator
    // is armed (config.implementer.qctl.enabled === true — the same strictly-true gate
    // resolveTaskBackend itself short-circuits on), the §6.3 eligibility gate
    // (resolveTaskBackend/qctlEligible, lib/dispatch/backend.mjs) is exercised from HERE — so
    // the seam stays reachable after the routing brain deletion. An eligible task's payload
    // gains the `backend` work-item discriminator; {kind:'agent'} (the ineligible downgrade
    // AND the shipped flag-off default) is OMITTED ENTIRELY, so payloads and handoff keys for
    // tasks that don't select qctl stay byte-identical by construction (like the descriptor's
    // `review` field, `backend` is advisory/descriptor-only and never hashed).
    if (config?.implementer?.qctl?.enabled === true) {
      const backend = resolveTaskBackend(merged, config, env, reposAllowlist);
      if (backend.kind !== 'agent') payload.backend = backend;
    }
    return payload;
  });
  // Dispatch-time disjointness over the RESOLVED sets (NOT plan.index alone — validatePlanIndex lints
  // that). Fail loud BEFORE launch so two concurrent implementers can never collide on a shared file.
  const disjoint = checkWaveDisjoint(tasks.map((t) => ({ id: t.id, files: t.files })), opts);
  if (!disjoint.ok) {
    throw new Error(
      `prepareWave: wave ${wave} tasks collide on shared file(s) at dispatch — ` +
        disjoint.conflicts.map((c) => `tasks ${c.a}+${c.b} share [${c.shared.join(', ')}]`).join('; ') +
        `. Re-wave the plan so same-wave tasks are file-disjoint before dispatch.`
    );
  }
  // The IMMUTABLE F-SCOPE allow-set snapshot: the union of every task's RESOLVED dispatch file set,
  // captured HERE at launch (before any agent runs). The shell persists it into active_run.scope so the
  // post-barrier verify-scope polices the SAME set it dispatched — it must NOT re-derive scope from
  // plan.index.json/state.yml after the wave, since a rogue agent could edit those mid-wave to widen its
  // own allow-set (the Codex tamper MAJOR). Computed off the resolved `tasks[].files`, so it is provably
  // identical to what each implementer was dispatched with.
  const scope = [...new Set(tasks.flatMap((t) => fileList(t.files)))];
  // Handoff-idempotency wiring (spec §5.5): only when the caller supplies the launch-time
  // dispatchInputs capture. Fingerprint is computed ONCE per wave (same repo/policy/worker state
  // for every task); the per-task spec hash covers exactly the lean body the worker receives plus
  // its dispatch-time routing context, so a replanned body OR a rerouted dispatch re-keys.
  if (dispatchInputs != null) {
    const { runId, head, dirtyDigest, policyVersion, workerVersion } = dispatchInputs;
    const inputFingerprint = computeInputFingerprint({ head, dirtyDigest, policyVersion, workerVersion });
    for (const t of tasks) {
      const taskSpecHash = computeTaskSpecHash({
        body: { id: t.id, description: t.description, files: t.files, verify_commands: t.verify_commands },
        context: { class: t.class },
      });
      // LEAN block — hashes only, never raw diffs (goal 3: payload transits orchestrator context).
      t.idempotency = {
        task_spec_hash: taskSpecHash,
        input_fingerprint: inputFingerprint,
        handoff_key: composeHandoffKey(runId, t.id, taskSpecHash, inputFingerprint),
      };
    }
    return { wave, tasks, scope, input_fingerprint: inputFingerprint };
  }
  // dispatchInputs omitted → byte-identical legacy shape (no idempotency key, no fingerprint).
  return { wave, tasks, scope };
}

// State-only fallback allow-set, used by verify-scope ONLY when a launch-time active_run.scope snapshot
// is absent (a run that predates the snapshot field). The primary path passes the immutable snapshot
// instead — see prepareWave's `scope`. Deliberately does NOT read plan.index.json: re-reading a mutable
// artifact post-barrier is exactly the tamper hole the snapshot closes; for a legacy run with no
// snapshot, the seeded state.tasks[].files is the best available frozen-at-seed approximation.
export function declaredScope(state = {}, wave) {
  return (state.tasks ?? [])
    .filter((t) => t.wave === wave)
    .flatMap((t) => fileList(t.files));
}

export function verifyScope(declared = [], before = [], after = []) {
  const baseline = new Set(before);
  // (after - before): paths the wave INTRODUCED. The pre-launch baseline (user-owned dirty
  // files + masterplan's own bundle writes) is pre-existing and not a wave scope violation.
  const touched = after.filter((p) => !baseline.has(p));
  // Directory membership is pathWithinDeclaredScope: the same canonical paths as
  // same-wave disjointness (a trailing '/' or '\', '.', './', and equivalent
  // spellings). A directory does not cover the bare path (`src/` vs `src`).
  // Anything touched-but-not-declared is the F-SCOPE breach: an agent wrote outside its scope.
  const outOfScope = touched.filter((p) => !pathWithinDeclaredScope(p, declared));
  return { ok: outOfScope.length === 0, touched, outOfScope };
}

// Shared PREPARE/EXECUTE launch-context seam: plan-index read, config/env derivation from
// INJECTED routingInputs, prepareWave, and MAIN resolution from the bundle dir. Callers own
// routing-input source selection (persisted record vs current flags); this function never
// reads state.codex.routing or host flags itself. reposAllowlist is optional — the fabric
// path omits it (policy-resolved routing); PREPARE may pass it for legacy multi-repo eligibility.
export function buildWaveLaunchContext({
  state = {},
  planIndexPath,
  wave,
  routingInputs = {},
  reposAllowlist,
  _exec = execFileSync,
} = {}) {
  if (!planIndexPath) throw new Error('buildWaveLaunchContext: planIndexPath is required');
  const bundleDir = path.dirname(planIndexPath);
  let planIndex;
  try {
    planIndex = JSON.parse(fs.readFileSync(planIndexPath, 'utf8'));
  } catch (e) {
    if (!fs.existsSync(planIndexPath)) throw new Error(`plan.index.json not found at ${planIndexPath}`);
    throw new Error(`plan.index.json unreadable: ${e.message}`);
  }
  const config = {
    routing: routingInputs.routing ?? 'auto',
    implementer: state.implementer ?? {},
  };
  const env = {
    codexHostSuppressed: !!routingInputs.codex_host_suppressed,
    linkedWorktree: routingInputs.linked_worktree !== false,
  };
  // MAIN is derived BEFORE prepareWave: the same-wave disjointness check compares declarations
  // against the run's loci, so relative and absolute spellings of one file collide.
  let MAIN;
  try {
    MAIN = path.dirname(String(_exec(
      'git',
      ['-C', bundleDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', env: gitEnv({}, undefined, { stripIndex: true }) },
    )).trim());
  } catch {
    MAIN = path.resolve(state.worktree ?? bundleDir, '..', '..');
  }
  const prepared = prepareWave(state, planIndex, wave, config, env, reposAllowlist, undefined, {
    loci: {
      mainRoot: MAIN,
      worktree: state.worktree ?? worktreePathFor(MAIN, state.slug ?? ''),
      slug: String(state.slug ?? ''),
    },
  });
  return { prepared, planIndex, MAIN };
}

// ---- the mid-run Intent reminder (§6.2) ---------------------------------------
//
// The run's Intent is the bar the finish measures against, so every wave summary carries its
// `outcome:` line forward — VERBATIM, because a paraphrase is a different bar. (The historical
// goal-list reminder is gone: new documents carry no G<n> blocks, and the Intent outcome is
// the intent-level carrier that survives.)

/**
 * The RAW `outcome:` source line from the Intent block, exactly as the frozen document wrote
 * it. The parsed value is normalized (trimmed, split off its key), so quoting it back would
 * be a reconstruction, not a quotation — and the outcome is the operator's own statement of
 * what is true in the world when the run is done, which is the one thing a reminder must not
 * reword. The scan is bounded to the Intent block so an `outcome:` line belonging to a goal
 * further down the document can never be picked up instead.
 *
 * @param {string} goalsMd
 * @returns {string|null} the source line, or null when the Intent block has no outcome line
 */
export function rawIntentOutcomeLine(goalsMd) {
  if (typeof goalsMd !== 'string') return null;
  // Delegated to the PARSER, which captures the source line of the very field it assigned. A
  // second scanner here would be a second set of lexical rules — where a fence ends, which
  // heading closes the Intent block, which of two `outcome:` lines wins — and the two would
  // drift silently until the reminder quoted something the verdict was never judged against.
  try {
    return parseGoals(goalsMd).intentOutcomeLine ?? null;
  } catch {
    return null;
  }
}

/**
 * The one-line Intent reminder a wave summary carries.
 *
 * @param {string|null} goalsMd - The bundle's goals.md, or null when it has none.
 * @returns {{version: 1|2|null, line: string|null, outcome: string|null}}
 */
export function goalsReminder(goalsMd) {
  if (typeof goalsMd !== 'string' || goalsMd.trim() === '') {
    return { version: null, line: null, outcome: null };
  }
  let parsed;
  try {
    parsed = parseGoals(goalsMd);
  } catch {
    // An unreadable goals document must not take down a wave summary: the reminder is a
    // courtesy, and the finish-time Intent assessment is what actually enforces the bar.
    return { version: null, line: null, outcome: null };
  }
  if (parsed.version === 2) {
    // The RAW line — see rawIntentOutcomeLine. The parsed value travels alongside it for
    // callers that want the semantic string rather than the source text.
    const raw = rawIntentOutcomeLine(goalsMd);
    const outcome = typeof parsed.intent?.outcome === 'string' && parsed.intent.outcome.trim()
      ? parsed.intent.outcome
      : null;
    return { version: 2, line: raw, outcome };
  }
  // v1: no Intent block exists to quote. A pre-Intent document has no intent-level bar to
  // carry forward; the reminder is empty rather than quoting its historical goal list.
  return { version: 1, line: null, outcome: null };
}

/**
 * Reads the bundle's goals.md, if it has one, and returns its reminder. A bundle with no
 * goals document is not an error — the Intent artifact is optional on legacy bundles.
 *
 * @param {string} bundleDir
 * @returns {{version: 1|2|null, line: string|null, outcome: string|null}}
 */
export function bundleGoalsReminder(bundleDir, _fs = fs) {
  try {
    return goalsReminder(_fs.readFileSync(path.join(bundleDir, 'goals.md'), 'utf8'));
  } catch {
    return { version: null, line: null, outcome: null };
  }
}

/**
 * The terse wave summary the shell prints: what completed, what is next, and the Intent
 * reminder. Deliberately one or two lines — a wave summary that floods the screen is the
 * thing the anti-flood rule exists to prevent.
 *
 * @param {{wave:number, recorded?:number[], failed?:Array, next?:string|null, bundleDir?:string, goalsMd?:string|null}} input
 * @returns {{lines: string[], reminder: object}}
 */
export function waveSummary({ wave, recorded = [], failed = [], next = null, bundleDir = null, goalsMd = null } = {}) {
  const reminder = goalsMd !== null ? goalsReminder(goalsMd) : (bundleDir ? bundleGoalsReminder(bundleDir) : goalsReminder(null));
  const lines = [];
  const done = recorded.length ? `tasks ${recorded.join(', ')}` : 'no tasks';
  const failedPart = failed.length ? `, ${failed.length} failed` : '';
  lines.push(`wave ${wave}: recorded ${done}${failedPart}${next ? ` — next: ${next}` : ''}`);
  if (reminder.line) lines.push(reminder.line);
  return { lines, reminder };
}
