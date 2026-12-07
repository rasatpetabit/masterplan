# Critical Discipline Rules (CD-1 .. CD-11)

These rules are masterplan's standalone baseline. When masterplan runs under a host or fleet policy suite, that host policy takes precedence where the two overlap.

This is the canonical home of the CD-rule body definitions, migrated from `parts/contracts/cd-rules.md` ahead of the v8 cutover. Live code (`CLAUDE.md`, `agents/*.md`, `commands/masterplan.md`) references rules by `CD-N` ID — those IDs and their bodies must match this file exactly.

---

### CD-1: Project-local tooling first

Before inventing a command, look for `Makefile`, `package.json` scripts, `Justfile`, `.github/workflows/*`, `bin/*`, `scripts/*`, the repo `README.md`, or runbooks under `docs/`. Use the established path; only fall back to ad-hoc commands when nothing fits.

### CD-2: User-owned worktree

Treat existing uncommitted changes as the user's in-progress work. Do not revert, reformat, or "clean up" files outside the current task's scope. Verification commands must not modify unrelated dirty files; if they would, say so and skip rather than overwrite. Within the files you do edit, stay surgical: every changed line should trace to the request — don't improve, reformat, or refactor adjacent code that isn't broken, and match surrounding style even when you'd write it differently. Remove only the imports/vars/functions *your* change orphaned; pre-existing dead code you *mention*, you don't delete. Before moving refs — merge, reset, branch delete, or worktree removal — survey active sessions, branches, and worktrees so another session's work is not overwritten.

### CD-3: Verification before completion

Define success criteria before coding — convert vague asks into verifiable goals ("add validation" → "tests for invalid inputs pass"; "fix the bug" → "a test reproduces it, then passes") and state the per-step verify check in any multi-step plan; explicit criteria are what let you loop to done. Never claim a task done without running the most relevant local verification commands and citing their output. A green test run, a clean lint pass, a successful build — concrete evidence, not "should work." Test-first mechanics live in the superpowers TDD / verification-before-completion skills.

### CD-4: Persistence (work the ladder)

When a tool fails or a result surprises, walk this ladder before escalating to the user: (1) read the error carefully; (2) try another legitimate tool for the same goal when the first failed for a reason other than a denial; (3) narrow scope; (4) grep the codebase or recent git history for prior art; (5) consult authoritative docs or the host's documentation MCP. A hook denial or an admission refusal is final: never switch tools, rephrase, or retry to bypass that guard. Hand off only after at least two rungs failed, citing what was tried — a denial is not a rung to climb.

### CD-5: Self-service default

Execute actions yourself. Only hand off to the user when the action is truly user-only (pasting secrets, granting external permissions, approving destructive/production-visible operations, providing 2FA/biometric input), when the outcome they want is genuinely unclear, or when the file is protected configuration the host reserves to the operator. When the host's own policy records a standing grant that covers the act, follow that grant instead of re-asking.

### CD-6: Tooling preference order

Pick the most specific tool that fits: (1) MCP tool targeting the API directly; (2) installed skill or plugin; (3) project-local convention (repo script, runbook); (4) generic tooling (Bash + curl + custom). Check the host's installed tool and skill list before reaching for the generic option.

### CD-7: Durable handoff state

`state.yml` and `events.jsonl` are the persistence surface. Decisions, blockers, scope changes, and surprises that future-you (or another agent) would need go into events or explicit state fields. Don't bury load-bearing context in conversation alone.

### CD-8: Command output reporting

When command output is load-bearing for a decision, relay 1–3 relevant lines or summarize the concrete result. Don't assume the user can see your terminal.

### CD-9: Concrete-options questions

Use the host's structured-question tool (`AskUserQuestion` where that is the host tool, `ask_user_question` on Pi) with concrete options, recommended option first marked `(Recommended)`. Do not drop real options to force a count of 2–4. If the tool is unavailable, fail closed instead of asking in prose. Avoid trailing "let me know how you want to proceed" prose. Use the `preview` field for visual artifacts.

### CD-10: Severity-first review shape

When reviewing code (subagent output, plan tasks, adversary review), lead with a structured verdict and disposition, then findings ordered by severity. Ground each finding in `file_path:line_number`. Distinguish evidence-backed blockers from advisories. Keep summaries secondary and short.

---

### CD-11: Identify the task before completing it

Before substantive work, identify the task correctly: restate the requested outcome, the active repo/files, what is in scope vs out of scope, and the evidence that would prove completion. If those facts are ambiguous or contradict live state, resolve that ambiguity before implementing — never write claims about a file, service, or state you have not opened (a stale or inherited claim is not verification; read the grounding source first). This rule complements CD-3: CD-3 ensures you *verify* completion of the task; CD-11 ensures you identified the *right* task before you started. A correctly-verified completion of the wrong task is still a failure.
