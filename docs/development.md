# Development & contributor discipline

Repo-specific working rules for `masterplan`. Generic agent policy (AUQ,
verification-before-completion, durable handoff, model routing) is global
fleet policy (`/srv/workflows/policy/`) and is **not** restated here. The
canonical CD-rule bodies
(CD-1…CD-11, referenced by live code via their IDs) live in
[`docs/conventions/cd-rules.md`](./conventions/cd-rules.md). This file collects
the masterplan-specific discipline that used to crowd `AGENTS.md`.

## Build / test / lint commands

- **Unit suite:** `node --test test/*.test.mjs` — the real, fast test surface
  for `lib/*.mjs`. Run it after any change to deterministic logic. (Report the
  *actual* pass count from the run; don't hardcode one.)
- **Doctor:** `node bin/doctor.mjs` — repo + bundle health checks; non-zero
  exit iff any `ERROR`.
- **Publish hygiene:** `test/publish-hygiene.test.mjs` (part of the suite)
  guards verb/skill-namespace consistency and path discipline.

## Durable-state discipline (single-writer)

- **Never hand-write `state.yml`/`events.jsonl`, and never let a wave member
  write state or commit.** Every durable mutation goes through an `mp`
  subcommand (CD-7) — a raw write both violates the single-writer rule and
  floods the screen with the diff (anti-flood). Wave members (agents / the L2
  engine) return digests only; the shell is the canonical writer + committer,
  which is exactly what makes re-dispatch idempotent.
- When you complete a task in a run bundle, append the activity via
  `mp event …` (never hand-edit `events.jsonl`) and mark tasks with
  `mp mark-task …`. Never silently mark a task done.
- **Run bundle is the only source of truth (CD-7).** `state.yml` plus bundled
  artifacts should be enough to resume any work. The shell is the sole writer
  (via `mp`); git is committed *after* the `mp` write so a crash in between
  re-derives on resume.

## Don't work in the shell's own context

Dispatch substantive work to agents (`agents/*.md` via the L2 engine), `mp`
subcommands, or `superpowers` skills. The orchestrator context holds sequencing
state only — never raw file contents or verification dumps. Subagents take a
bounded brief (Goal / Inputs / Scope / Constraints / Return shape), don't
inherit session history, and return compact digests. Dispatch carries model-free
intent: `MP_DISPATCH_MAP` overrides the delivered C1 path
`~/.pi/workflows/dispatch-map.json`. Masterplan packages neither map nor resolver.
Pi's governed boundary selects models; Claude Code/Codex use host-native selection.
A name preserves the custom contract, not a fleet model guarantee.

## Keep sync'd surfaces in lockstep

**Don't add a verb or doctor check without updating every sync'd location.**

- A **verb** lives in: `commands/masterplan.md` frontmatter `description:`
  (line 2), the §1 reserved-verbs list + arg-precedence, the §3 routing table,
  `README.md`'s verb table, `docs/verbs.md`, and `skills/masterplan/SKILL.md`'s
  verb lists. `lib/hygiene.mjs` `parseReservedVerbs()` parses the frontmatter
  list and `test/publish-hygiene.test.mjs` asserts the surfaces agree.
- A **doctor check** is a new `lib/doctor/<check>.mjs` module (auto-discovered
  by `bin/doctor.mjs`) plus a test, documented in `docs/internals/doctor.md`'s
  module table.

Drift breaks autocomplete, the hygiene test, or silently skips checks.

## Fresh-eyes / cross-vendor review of large edits

Don't trust your own confirmation bias on large markdown/code edits. After a
multi-edit pass, dispatch a fresh-eyes reader subagent over the changed files
end-to-end for contradictions or dangling references. For a reviewable diff,
prefer a pass with independent reviewer provenance — the model-free `challenge`
phase intent with appropriate stakes and independence constraints (Pi-native
critical panel when requested) — over a same-author self-check (central policy: diff-review routes cross-vendor). Scope it
correctly: hand it a path-filtered `git diff -- <paths>` rather than a
whole-tree scan; in a dirty bundle (active `state.yml`, `WORKLOG.md`,
sibling-wave edits) commit first and use `--base <ref>`, or pass a scoped diff.
masterplan's own `mp-adversarial-reviewer` already does this — it reviews a
pre-built path-filtered diff, never a whole-tree scan.

## Completion is durable, never silent

The finish flow ([`commands/masterplan.md`](../commands/masterplan.md) §2c)
verifies and cites output → writes `retro.md` if absent → opens the durable
`branch_finish` gate → archives **last**. Archiving earlier strands the run
(the discover filter hides archived bundles). Verification before completion
(CD-3): cite real command output and exit code — "should work" is not evidence.

## Never silently inline a delegated role (CD-11)

When a named agent (`mp-spec-decomposer`, `mp-planner`, etc.) fails to
resolve — or a dispatch path looks unavailable — the orchestrator MUST NOT
silently run that role inline and "record the decision" as cover. "Recording"
a bypass is not a fix; only a code/config/behavior change is (see the global
Hindsight rule). The escape ladder is strict:

1. **Retry once** — a transient resolve error is not a verdict on availability.
2. **Probe the real state** — `subagent({ action: 'list' })` for agent
   resolution and `mp doctor` (`routing-policy-health`) for the
   dispatch map. Never assert "degraded" without one of these; an
   unverified excuse is the anti-pattern.
3. **Escalate** — open an AUQ (`ask_user_question`) with concrete options, or
   surface via `contact_supervisor`. Do not proceed on an unverified
   assumption.

If the root cause is a registration gap (e.g. mp-* not discovered on a host),
**fix the registration** rather than working around it. Registration is
host-specific:

- **Claude Code** discovers `agents/mp-*.md` directly via its plugin loader as
  the `masterplan:mp-*` colon namespace. Those files are the single source of
  truth for role contracts; CC is unchanged by pi registration.
- **Pi hosts** discover `~/.pi/agent/agents/`, `.pi/agents/` and `.agents/`.
  Registration creates adapted **bare-only** copies (`mp-spec-decomposer.md`,
  etc.) using [`bin/register-pi-agents.mjs`](../bin/register-pi-agents.mjs).
  Source definitions omit model frontmatter; the registrar can still strip
  old model lines without resolving them. It preserves names, declared tools,
  presets, distinct common briefs and C4 `## usecase: <name>` sections, and adds
  `verifierContract: false` to the three `preset: judge` planning aliases only.
  Governed preparation is owned by `pi-subagents`, not masterplan:
  `discoverAgentsAll` (`subagents/src/agents/agents.ts`) reads `preset` and
  `verifierContract`; `registerPresetAliases` and `createCoreModelResolver`
  (`engine/standalone/runtime-routing.mjs`) resolve an alias through its preset
  and an explicit task class, and an unserved class or unregistered alias fails
  closed. The child receives the registered system prompt as written, so each
  `mp-*` definition carries exactly one `## usecase:` section (its common brief
  plus its single operation); never flatten several operations into one file.
  Breaker aliases get only `GOVERNED_BREAKER_READ_ONLY_TOOLS` (`read`, `grep`,
  `find`, `ls`), not source-declared bash/write tools:
  `enforceGovernedRoleTools` inside `buildPiArgs`
  (`engine/runs/shared/pi-args.ts`) is the single chokepoint for foreground and
  background launches and reports the dropped declarations (`droppedTools`).
  Source/registered declarations alone are not enforcement.
  Managed colon copies (`masterplan:mp-*`) are retired; write mode removes only
  managed leftovers and `--check` flags drift. Unmanaged copies stay untouched.
  Registration/delivery to real user paths is operator-gated; tests register only
  disposable copies. Builder tasks retain `bounded-edit` defaults; planning
  selects phase `plan`, reviews phase `challenge`. CC independently loads the
  same contracts via its plugin namespace with no model override; Codex remains
  foreground-sequential without recursive wave spawning.

On pi, call **bare** names with an explicit task class:
`subagent({ agent: 'mp-spec-decomposer', taskClass: 'planned-execution' })`,
with the brief stating the C4 `plan` operation. `pi-subagents` no longer accepts
a `usecase` argument on `subagent`; the retired `usecase: 'plan'` form must not be
used. A name-only call resolves the judge preset's default class (`architecture`
in the live roster), not the decomposer's planning class. Use this form for both
initial decomposition and recovery re-dispatch.
Colon alias files are no longer installed; CC-authored `masterplan:mp-*` names
still resolve on Claude Code via the plugin loader. A host where
`subagent({ action: 'list' })` shows no `mp-*` is a registration gap to fix
(re-run the script), not a license to inline.

This complements CD-3: CD-3 ensures you *verify* completion; CD-11 ensures
the *delegation* actually happened rather than being narrated into existence.

## C1 verification and service evidence

Restore an absolute `W` naming the joint integration checkout (the workflows
repository holding `pi-subagents/` and `hooks/`) for agent and full suite runs:
`W=<checkout> npm run test:joint`. Missing roots/exports fail rather than skip.
Record `W` and `git -C "$W" rev-parse HEAD` with the test evidence.

- `test/register-pi-agents.test.mjs` registers the eight `mp-*` agents into a
  disposable directory and, in a Node helper with cwd `$W/pi-subagents` and
  `--import tsx`, drives the live `discoverAgentsAll`, `PRESETS`,
  `registerPresetAliases` + `createCoreModelResolver` (against a synthetic
  pi-subagents routing map passed as an explicit `policyPath`), and
  `enforceGovernedRoleTools` / `buildPiArgs`. It pins the documented decomposer
  call above, `planned-execution` for the judge planners, `adversary` for the
  breaker reviewers, read-only `--tools` with reported `droppedTools` for every
  breaker alias, and `verifierContract: false` on the planners only.
- `test/routing-consumer-integration.test.mjs` and
  `test/dispatch-wave.native.test.mjs` feed real masterplan review descriptors
  to `test/fixtures/task5-panel-integration.mjs`, which calls the live
  `hooks/lib/review_admission.py` `check(payload, policy)` under an isolated
  `AGENT_HOOKS_POLICY` (temporary `state_db` and synthetic `dispatch_map`). It
  alternates the linked worktree and primary repository as `cwd` and asserts one
  SQLite `review_rounds` counter for the subject, a fail-closed denial of every
  round-2+ re-review without a `Re-review reason:` line, idempotent re-admission
  of the same `launchId`, and the circuit's reassessment advisory on the round
  past the policy ceiling. The live circuit treats that ceiling as advisory, not
  as a launch refusal.

Run with disposable HOME seeded with synthetic maps, never with real host
registration or the delivered `~/.pi/workflows` maps as a test shortcut.

C1 discovery refuses an explicit missing path, missing Pi map, unreadable or
invalid present map (`schema !== 1`), and unknown phases/use cases separately.
Non-Pi marketplace hosts alone may be unconfigured (no override or default file).
Configured Pi intents carry use case, stakes, constraints and stable `subject`,
never model refs. Requested effort is a floor; observed model and served effort
come from C3 service receipts, not the selected candidate or badge. Non-Pi records
use `model_source: host-native`. An incomplete critical panel is inconclusive;
an unavailable review is never replaced by narrated inline success.
