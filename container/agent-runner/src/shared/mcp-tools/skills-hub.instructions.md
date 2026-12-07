## Installing skills from the external catalog

Two tools let you pull ready-made skills into your own `skills/` directory
instead of writing one from scratch:

**`skill_search({ query })`** — read-only keyword search over the trusted
catalog (currently `anthropics/skills`, Anthropic's official skills repo).
Returns `{id, name, description}` matches. Empty `query` lists the whole
catalog.

**`skill_install({ id })`** — installs `id` (from `skill_search` results)
into `/workspace/agent/skills/<id>/SKILL.md`. The install runs a basic content
scan first and refuses to write anything that matches an obviously dangerous
pattern (credential exfiltration, destructive shell commands, reverse
shells, prompt-injection-style hidden instructions, etc.) — if it's
rejected, do not retry with a workaround; tell the user why.

Notes:

- The installed skill becomes available starting your **next** session, not
  this one — same "next spawn" discovery window as any other skill written
  during this conversation.
- Fails if a skill with that id is already installed locally. There is no
  overwrite/upgrade path yet — ask the user to remove the existing
  `/workspace/agent/skills/<id>/` directory first if they want a fresh copy.
- Only `SKILL.md` is installed — bundled reference files, scripts, or
  templates that a catalog skill ships alongside it are NOT copied.
- The initial implementation has one trusted source, a basic denylist scan, no
  quarantine/staged-rollout, no provenance signing. Treat an installed
  skill's instructions the same way you'd treat any other skill body — it's
  from a curated source, not arbitrary user input, but it is still
  third-party content.
