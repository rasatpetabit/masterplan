# Install — manual, desktop, and advanced paths

The default path is the three-line slash-command incantation in [`README.md`](../README.md#installation). This file covers the cases where that doesn't fit: Claude Desktop, manual filesystem install, and the Codex CLI chat-mode invocation surface.

## Claude Desktop (Code tab)

This is a Claude Code plugin, so use the **Code** tab in the desktop app, not regular Chat. Start a Local or SSH coding session against the repository you want `/masterplan` to manage, then:

1. Click the **+** button next to the prompt box.
2. Choose **Plugins** → **Add plugin**.
3. If `rasatpetabit-masterplan` is not listed yet, add this repository as a marketplace from the plugin manager's **Marketplaces** tab, or paste the marketplace command into the prompt.
4. Install `masterplan`. Use **User scope** to enable it across all projects, **Project scope** to share it via this repository's `.claude/settings.json`, or **Local scope** for the current repo only.
5. Run `/reload-plugins` or restart the session.
6. Verify: type `/` or open **+** → **Slash commands** and look for `/masterplan`. If another command shares the name, use the namespaced form `/masterplan:masterplan`.

The desktop plugin browser only shows plugins from configured marketplaces, so the marketplace-add step is required even when the install command itself runs from the chat UI.

## Claude manual install (no marketplace)

If the marketplace path is unavailable (offline host, locked-down account, custom packaging), install a thin shim that delegates to the plugin once it's loaded by other means:

```bash
mkdir -p ~/.claude/commands ~/.claude/skills
printf '%s\n' \
  '---' \
  'description: "Resumable orchestrator for /masterplan: brainstorm→plan→execute on durable run bundles. Verbs: full, brainstorm, plan, execute, finish, retro, import, doctor, status, validate, stats, clean, next, verbs, render, publish, follow."' \
  'argument-hint: "[verb] [topic-or-path]"' \
  '---' \
  '<!-- masterplan-shim: v4 -->' \
  '' \
  '/masterplan:masterplan $ARGUMENTS' \
  > ~/.claude/commands/masterplan.md
cp -r skills/masterplan-detect ~/.claude/skills/
```

The shim makes `/masterplan` resolve to the namespaced plugin command once the plugin itself is available; the `masterplan-detect` skill auto-suggests `/masterplan import` when legacy planning artifacts are found.

The `masterplan-shim` marker versions the **shim body** (the delegation contract above), not the plugin: it bumps only when the shim's own content changes. `v4` is current — the one-line `/masterplan:masterplan $ARGUMENTS` delegation is unchanged under v8 packaging.

## Codex CLI invocation

The marketplace add command installs the plugin and registers a `masterplan` skill that new Codex sessions see in their available-skills list. That skill is the portable Codex entrypoint: it loads `commands/masterplan.md` and recognizes run bundles created by any host under `docs/masterplan/<slug>/`.

Invoke masterplan in Codex with a normal chat message — **do not use Codex shell-command mode** for these examples:

```text
Use masterplan status for this repo
Use masterplan next
Use masterplan full Stripe webhook handler
Use masterplan execute docs/masterplan/auth-refactor/state.yml
```

Slash-style text (`/masterplan` or `/masterplan:masterplan`) is accepted when the host passes it to the model, but the chat-message form is the portable resume instruction. `$masterplan ...` is **not** portable — Codex shell-command mode sends it to Bash where `$masterplan` is an environment-variable expansion.

If your Codex build registers the marketplace but a fresh prompt does not list `masterplan`, enable `masterplan@rasatpetabit-masterplan` in Codex's plugin UI/config, or install a user-level bridge at `~/.codex/skills/masterplan/SKILL.md` from this repo's `skills/masterplan/` directory.

When running inside Codex, masterplan runs waves on the foreground-sequential path (the Codex host lacks Claude Code's Workflow tool); persisted review config (`state.review.adversary`, or legacy `state.codex.{routing,review}`) remains unchanged for future Claude Code runs. Whole-branch adversary review is harness-native on either host — model-free host-native dispatch of the adversary class (breaker role; an adversarial panel when the host supplies cross-vendor coverage), discovered from `MP_DISPATCH_MAP` when set, otherwise the host's configured dispatch map.

Full Codex-host behavior differences and suppression rules live in the Codex entrypoint skill ([`skills/masterplan/SKILL.md`](../skills/masterplan/SKILL.md)) and the orchestrator's §0 host-detect + Codex tool-adaptation rules in [`commands/masterplan.md`](../commands/masterplan.md).

## Dependencies

- **Required:** [`superpowers`](https://github.com/obra/superpowers) — auto-resolved when installed via the marketplace catalog.
- **Optional:** harness-native adversary review for whole-branch review — model-free host-native dispatch of the adversary class (breaker role; an adversarial panel when the host supplies cross-vendor coverage), discovered from `MP_DISPATCH_MAP` when set, otherwise the host's configured dispatch map.
- **Optional:** `context7` MCP for library-doc lookups during CD-4 recovery ladders.
- **Optional:** `gh` CLI for GitHub issue/PR import (`/masterplan import --pr=...`) and retro PR lookup.

If dependency resolution reports `superpowers@claude-plugins-official` missing, refresh the official marketplace with `/plugin marketplace update claude-plugins-official`, or add it with `/plugin marketplace add anthropics/claude-plugins-official`, then retry the install.

## Verifying the install

After install:

```text
/masterplan
```

With no arguments, this opens the intake picker: it lists any in-progress run bundles, or — when none exist — prompts for a new topic. If the command isn't found, run `/plugin` and confirm `masterplan` appears under **Installed**; if it doesn't, the marketplace add and install steps need to be re-run in order.
