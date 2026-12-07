---
name: learn
description: Package a workflow from this conversation into a reusable skill for next time. Use when the user explicitly asks — "/learn", "把刚才这个流程存成 skill", "记住这个流程以后自动用", "把这个存成技能", "总结成一个 skill", "save this as a skill", "turn this into a skill", "remember how to do this". Foreground, user-triggered only — never invoke this on your own judgment without the user asking.
allowed-tools: Bash(bun *), Bash(mkdir *), Read, Write
---

# /learn — Save This Workflow As A Skill

The user just asked you to turn something from this conversation into a skill
so you (or a future session in this group) can do it again without being
re-taught. This is always **user-triggered** — do not decide on your own that
something "should" become a skill; that autonomous judgment belongs to a
separate background mechanism (review-fork), not to this skill.

## What this does under the hood

Group-private skills live at `groups/<g>/skills/<slug>/SKILL.md`, mounted
into your workspace at `/workspace/agent/skills/<slug>/SKILL.md`. A helper
script gives you a safe, versioned way to write there:

```bash
bun /app/src/cli/save-skill.ts list
bun /app/src/cli/save-skill.ts save \
  --slug <slug> \
  --description "<one-line, written for progressive disclosure — see below>" \
  --body-file /workspace/agent/.learn-draft.md \
  --reason "<one sentence: why this is being saved/updated>"
```

`save` is create-or-replace: if `<slug>` already exists it copies the current
file to `.history/vN.md` and bumps `version`; if not, it creates `version: 1`.
You never need to hand-write the frontmatter — the script fills in
`name` / `created_by` / `created_at` / `version` / `history` for you. Skills
saved this way are stamped `created_by: user` (not `review_fork`), so any
future automated cleanup pass leaves them alone — same protection a
hand-written skill gets.

## Workflow

1. **Check for duplicates first.** Run `bun /app/src/cli/save-skill.ts list`.
   If an existing skill already covers this, prefer editing it (same `--slug`)
   over creating a near-duplicate.
2. **Identify what actually worked.** Default to "what we just did in this
   conversation" — the concrete steps, tool calls, and parameters that
   produced a verified result. If it's ambiguous which part of the
   conversation the user means, ask before writing anything.
3. **Pick a slug**: lowercase letters, digits, hyphens only (`^[a-z0-9-]+$`),
   named by domain + action (`epub-cn-outline`, `daily-standup-recap`). Avoid
   throwaway names tied to this one conversation (`fix-this`, `user-request`).
4. **Write a description that earns its keep.** This is the only text the
   SDK shows you before deciding whether to load the full skill body next
   time (progressive disclosure) — it must say *when* to use the skill, not
   just what it does. One line, no newline.
5. **Write the body** to a scratch file, e.g. `/workspace/agent/.learn-draft.md`
   (`mkdir -p /workspace/agent` first if needed), as concrete, repeatable
   instructions — not a transcript of this conversation. Include exact
   commands/parameters that were verified to work, and note any failure modes
   you hit while getting there.
6. **Save it**: run the `save` command above with a one-sentence `--reason`
   (why this is being saved/updated — required, shows up in the skill's
   `history`).
7. **Tell the user what happened**: slug, version, and that it takes effect
   starting **next time** this group's agent spawns (progressive disclosure
   re-scans on spawn, not mid-conversation) — don't imply you'll use it later
   in *this* turn.

## What should NOT become a skill

- A one-off task with no reuse value ("finish reading this book")
- A style/tone preference — that belongs in `AGENT_MEMORY.md` when you need it on every turn, not in a skill
- Something that already has a skill covering it (edit that one instead —
  step 1)

## Constraints

- Skill bodies here are a single `SKILL.md` file — no `references/` /
  `scripts/` subdirectories (matches the phase-1 limit on agent-authored
  skills; hand-written skills under `container/skills/` may have those, this
  path does not).
- Never write to `container/skills/` (the shared, read-only skill library) —
  `save-skill.ts` only ever targets this group's private
  `/workspace/agent/skills/`, and that mount is read-write only for this
  group's own directory.
