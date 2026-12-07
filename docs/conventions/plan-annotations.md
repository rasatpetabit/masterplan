# Plan Annotation Contract

The field contract for masterplan v8 planning. Both planner agents emit task data
against it; the deterministic merge (`lib/plan-merge.mjs`) then owns id assignment,
wave layering, and `codex` normalisation. **The LLM never authors the final
`plan.index.json` bytes** — it proposes task fields; JavaScript computes the rest.
Planner agents receive `goals.md` (the `topic:` anchor + `## Intent`) alongside `spec.md`;
plan fidelity is judged against the run Intent and spec. Mechanism detail lives in
[`docs/internals/plan-parser.md`](../internals/plan-parser.md);
this file is the field-level convention the planner agents are briefed against.

## Who produces what

- **Serial path — `agents/mp-planner.md`.** Reads the approved spec and writes
  both `plan.md` and `plan.index.json` directly into the run-bundle dir, emitting the
  canonical task fields below with `id`/`wave` already set. Omit the legacy `codex` field on new tasks. `mp
  validate-plan-index` re-checks the result before L1 accepts it.
- **Parallel path — `agents/mp-subsystem-planner.md`, one per subsystem.** Each
  returns a **fragment** — a subsystem-scoped task list **without** global `id`s or
  `wave`s. `mp merge-plan-fragments` flattens fragments, assigns ids, and derives waves.
  Drafters never see each other's tasks.

## Canonical task fields

Emit these exact keys — the canonical names `lib/dispatch/routing.mjs`, `applyPlanIndex`
(`bin/masterplan.mjs`), and `buildTasksFromPlanIndex` (`lib/bundle.mjs`) read:

| field | type | meaning |
|---|---|---|
| `description` | string (required) | What the task does. The loader reads **this** field — never `name`/`title`. |
| `files` | array of repo-relative paths | Declared write scope. Same-wave tasks MUST have disjoint `files`, compared as paths (a trailing `/` or `\` is that directory and everything under it; `.` is the current directory; equivalent spellings overlap). |
| `verify_commands` | array of shell strings | Commands that prove the task. Empty leaves the task unverifiable (the implementer reports that fact). |
| `codex` | string `"ok"` \| `"no"` \| `null`, or omit | Legacy optional field. Inert: it gates no runtime behavior. Omit it on new tasks. **Never a boolean** if present (trap 1). |
| `sensitive` | bool (optional) | Legacy hint. Does not change dispatch. |
| `conversational` | bool (optional) | Legacy hint. Does not change dispatch. |
| `spec_refs` | array of strings (optional) | Provenance back into `spec.md`. |
| `goals` | array of strings (optional) | Legacy goal annotations (from older plans); new plans omit this field or leave it empty. Ignored by `mp validate-plan-index`. |

**Fragment-only fields (parallel path — drive the merge, dropped from the final index):**

| field | type | meaning |
|---|---|---|
| `key` | string, unique | Stable task key (e.g. `"auth.token-store"`). Targets of `deps`. Duplicate keys across fragments throw. |
| `deps` | array of `key`s | Dependency edges; every entry must reference an existing key (dangling ⇒ throw). The merge derives `wave` from this DAG via Kahn order. |

**Computed fields (the merge assigns these on the parallel path — do NOT hand-author
on a fragment; the serial `mp-planner` path emits them directly):**

| field | type | meaning |
|---|---|---|
| `id` | integer, 1-based, unique | Task identity; propagates verbatim into `state.yml`. |
| `wave` | integer ≥ 0 | Tasks sharing a wave run as one `parallel()` batch; a dependency ⇒ a higher wave. |

## Legacy `codex` field (optional, inert)

`codex` gates no runtime behavior. Planners do not classify new tasks as `codex: "ok"` or `"no"`. Omit the field. `mp validate-plan-index` still accepts a legacy string `"ok"` | `"no"` | `null` (or a missing field) so older indexes keep parsing; a boolean or object is rejected. `normalizeCodex` in the parallel merge coerces those legacy shapes back to the string enum and does not consult the value when assigning waves. Review sizing does not read `codex`: the orchestrator records task consequences into the review episode via `dispatch-wave --reviews-file` ([per-task review contract](../internals/wave-dispatch.md#harness-native-per-task-review-caller--recorder-only)); absent choices retain the bundle defaults.

## Three silent-fallthrough traps

These fail by doing the **wrong** thing, not by erroring:

1. **If `codex` is present, it is a STRING, never a boolean.** New tasks omit it. `validatePlanIndex` accepts `"ok"`, `"no"`, `null`, or absence, and rejects a boolean or object. `normalizeCodex` coerces `true`/`false`/`{eligible}` only inside the parallel merge.
2. **`description`, not `name`.** The loader reads `description`. A task carried only
   under `name` has an empty description. This is not a routing classification.
3. **`wave`/`id` are integers, not strings.** A string fails the `Number.isInteger`
   guards on write (hard crash) and the strict `===` match in `markTask` (phantom write).

## Wave / parallelism rule

Tasks in the **same wave** MUST have **disjoint `files`** — the L2 engine runs a wave as
a `parallel()` barrier and each implementer asserts its own scope post-run. Disjointness
compares declarations as paths, not as exact strings. A directory declaration — a path ending
in `/` or `\`, or a bare `.` — overlaps that directory and everything under it. `\` is a
separator, the same as `/`. Spellings that normalize to the same path overlap, including `.`
segments, duplicate slashes, and a trailing directory marker versus the same path without one.
A normalized relative path has no leading `./`: `.` and a directory that normalizes to `./`
are the relative root and cover every relative path that does not climb out (`..` or a `../`
prefix). An absolute declaration and a relative one do not cover each other. A shared prefix
that is not on a separator boundary does not (`src/foo` does not overlap `src/foobar`). On the
parallel path the merge enforces this automatically
(file-conflict wave bump); on the serial path the planner hand-assigns waves so same-wave
file sets are disjoint. `mp validate-plan-index` rejects any plan that violates it, and names
the declarations as written. Dispatch rechecks the resolved file sets the same way.
