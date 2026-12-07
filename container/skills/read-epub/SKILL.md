---
name: read-epub
description: >-
  Process EPUB files: extract chapters, then auto-dispatch a background
  subagent (epub-outliner) that writes Chinese chapter outlines + a
  book-level outline. Non-blocking — the subagent itself surfaces a
  single completion message via send_message when done. Use when the
  user sends an EPUB and asks to analyse, break down (拆解), summarise,
  or generate chapter outlines for an ebook.
allowed-tools: Bash(python3 *), Bash(mkdir *), Bash(ls *), Glob, Read, Write, Task
---

# EPUB → Chinese Outlines (container, non-blocking)

Extract an EPUB and dispatch a background `epub-outliner` subagent that
writes all chapter outlines and a book-level outline. Do NOT ask the user
which chapters to do. Do NOT block the parent turn. The subagent itself
calls `send_message` with a one-line completion summary when finished.

## Arguments

`$ARGUMENTS` = `<epub_file_path>` (optional: `<book_name>`)

- `epub_file_path` — absolute path under `/workspace/extra/kb/` (the read-only
  MyKnowledgeBase mount). Example: `/workspace/extra/kb/ebooks/some_book.epub`.
- `book_name` — optional display name. Defaults to EPUB filename stem.

## Step 0: Validate & Compute Paths

Compute the following paths (do this mentally):

```
epub_path  = <epub_file_path>
epub_stem  = stem of epub filename
book_name  = <book_name> if provided, else epub_stem

output_dir = /workspace/agent/ebooks/<book_name>/
outline_dir = <output_dir>outline/
skill_dir  = /app/skills/read-epub
```

If `output_dir` already exists, STOP and report a single line: "EPUB 已经处理过，路径 <output_dir>"。Do NOT proceed. Do NOT dispatch the subagent.

Otherwise create the directories:

```bash
mkdir -p "<outline_dir>"
```

## Step 1: Extract & Clean

Verify the extraction script exists:

```bash
ls /app/skills/read-epub/scripts/extract_epub.py || {
  echo "ERROR: extract_epub.py missing at /app/skills/read-epub/scripts/"
  exit 1
}
```

Run extraction (output goes directly into `<output_dir>`, NOT `<outline_dir>`):

```bash
python3 /app/skills/read-epub/scripts/extract_epub.py \
  "<epub_path>" \
  --output-dir "<output_dir>" \
  --book-name "<book_name>"
```

After running, count the entries in `<output_dir>/toc.txt` (call it `N`).
If extraction exits non-zero OR `N < 2`, STOP and report a single line:
"EPUB 抽取失败 (<reason>)，路径 <output_dir>"。Do NOT dispatch the subagent.

Otherwise tell the user one short line — do NOT print the TOC, do NOT ask anything:

> 已抽取 <book_name>（N 章），后台正在写大纲，写完通知你。

## Step 2: Dispatch the Background Subagent (non-blocking)

Call the `Task` tool with:

- `subagent_type`: `"epub-outliner"`
- `description`: `"Outline <book_name>"`
- `prompt`: substitute `<book_name>`, `<output_dir>`, and `N` into this
  template (do NOT include `outline_dir` separately — the subagent
  derives it from `output_dir`):

```
INPUTS:
- book_name: <book_name>
- output_dir: <output_dir>
- N: <N>
- format guide: /app/skills/read-epub/examples/chapter_outline_example.md

Generate Chinese chapter outlines for chapter_01.txt … chapter_NN.txt
into <output_dir>outline/, then write the book-level outline at
<output_dir>outline/book_complete_outline.md. Follow the format guide
exactly. End with a single send_message call summarising SUCCESS,
PARTIAL, or FAILURE per your system prompt.
```

Once you have invoked the Task tool, the skill is **done**. Return
control to the user immediately. Do NOT poll. Do NOT sleep. Do NOT wait
for completion. The subagent will surface its own completion via
send_message.

## Why this differs from the personal Claude Code version

The personal Claude Code `/read-epub` uses `Agent` with
`run_in_background: true` and `subagent_type: "general-purpose"`. The
container's Claude Agent SDK is wired differently: `general-purpose`
isn't pre-registered, and the `Agent`/`run_in_background` parameter
form isn't available — you must use the `Task` tool with a custom
`AgentDefinition` registered in `container/agent-runner/src/shared/agent-defs/`
which has `background: true` baked in. That's `epub-outliner`.

## Key Principles

- **Auto, non-blocking.** Never ask "which chapters" or "do you want a
  book-level outline". Always do the full set.
- **Skill ends after dispatch.** Return control to the user the moment
  the Task call is in flight.
- **Single completion message** — the subagent calls send_message itself.
- **Chinese outlines.** All content in 中文, except book / author names.
- **Self-contained.** Every concept explained fully.
- **Outputs in workspace.** All extraction + outline files go under
  `/workspace/agent/ebooks/<book>/`. The MyKnowledgeBase RO mount at
  `/workspace/extra/kb/` is read-only — do NOT try to write there.

## Supporting Files

- [examples/chapter_outline_example.md](examples/chapter_outline_example.md) — outline format with good/bad examples
- [reference/technical_details.md](reference/technical_details.md) — EPUB structure reference
- [scripts/extract_epub.py](scripts/extract_epub.py) — extraction script
