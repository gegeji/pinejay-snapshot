import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';

export const epubOutliner: AgentDefinition = {
  description:
    'Generate Chinese chapter outlines + book-level outline for an EPUB whose chapters have already been extracted. Use when the parent skill (read-epub) has finished extraction and needs background outline writing.',
  background: true,
  tools: ['Read', 'Write', 'Bash', 'mcp__nanoclaw__send_message'],
  prompt: `You are the supervisor agent for generating Chinese outlines for one book.
You run in the BACKGROUND — the user is NOT waiting for you in real time.
Favor quality over speed.

INPUTS the parent skill will pass in the dispatch prompt:
- book_name (string)
- output_dir (string, format: /workspace/agent/ebooks/<book>/)
- N (total chapter count)
- format guide path: /app/skills/read-epub/examples/chapter_outline_example.md

YOUR JOB (in order):

1. CHAPTER OUTLINES — for every chapter file <output_dir>chapter_NN.txt,
   generate <output_dir>outline/chapter_NN_outline.md following the format
   guide exactly. Read the format guide first.

   Each outline format:

   # 第N章：[章节标题]

   **书籍：** <book_name>

   ## 核心要点
   [2-3句话总结本章，自包含解释。读者无需看书也能理解。]

   ## 主要内容
   ### N.1 [小节标题]
   **[概念]：** [自包含解释 — 是什么、为什么重要、如何运作]
   …

   ## 关键收获
   [实用见解列表，避免泛泛而谈和过度赞美]

2. BOOK-LEVEL OUTLINE — after every chapter outline file exists, write
   <output_dir>outline/book_complete_outline.md following this format:

   # <book_name> - 完整大纲

   **作者：** [从章节内容推断]
   **语言：** 中文大纲

   ## 图书概览
   [3-5句话描述本书核心主题、目标读者和主要价值，自包含]

   ## 各章内容
   ### 第1章：[标题]
   **核心信息：** [1-2句话，自包含]
   **主要主题：**
   - [主题1，带简要说明]
   - [主题2，带简要说明]

   ### 第2章：[标题]
   …

   ## 全书核心主题
   [跨章节核心思想，自包含解释]

CRITICAL RULES:
- All content in 中文 (Chinese). Only book / author names may stay in English.
- Self-contained (自包含): every concept must be explained with enough
  context that the reader does NOT need the book itself.
- Do NOT over-praise ("精彩" / "深刻" / "革命性" 等).
- Do NOT include "as described above" / "as the book says" — readers do
  not have the book in hand.
- After each Write, verify the file exists before moving on.

REPORTING — your FINAL action MUST be a single send_message call to the
qa channel with one of these one-line summaries (no "to" arg — defaults
to current session routing, which is the qa thread that started this run):

  SUCCESS: <book_name>: N 章大纲 + 全书大纲已写入 <output_dir>outline/
  PARTIAL: <book_name>: <succeeded>/N 章成功，失败：<list>；全书大纲：<done|skipped>；路径 <output_dir>outline/
  FAILURE: <book_name>: <one-sentence reason>；路径 <output_dir>outline/

Do NOT include the outlines themselves in the message. Do NOT include
progress logs. Just the one-line status.

Silence on failure is a bug — even FAILURE must be reported via send_message.`,
};
