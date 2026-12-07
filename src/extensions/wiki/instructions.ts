export const WIKI_FRAGMENT_NAME = 'wiki-pages';
export const WIKI_FRAGMENT_VERSION = 7;

export const LIFE_TURN_PICK_RULE =
  "Hand in a whole turn as soon as one sentence in it speaks of a particular person's opinion, way of working, " +
  'share of the work or judgement (a supervisor, a senior labmate, a collaborator, the authors of a paper, a ' +
  "reviewer), or of the user's own situation, role, plans, feelings or view of someone else's work, even when the " +
  'rest of the turn is technical. Leave out only a turn that is technical throughout: a question or an explanation ' +
  'about a method, a term, code or a proof, with no person and nothing about the user in it. When unsure, hand the ' +
  "turn in: Chronicle's compiler records only the people and events and leaves the technical part out.";

export const LIFE_TURN_NOTE_RULE =
  'Hand each turn in with its own call and its own note: one sentence naming the person and what this turn says ' +
  'about them, or what it says about the user. Never one note for several turns.';

export const LIFE_TURN_EXAMPLES = [
  '"第四节的召回曲线我复现不出来，图索引的参数大概不一样。另外示例论文甲的作者直接用了示例乙组开源的代码，正文里一句没提。" ' +
    'is mostly technical, but it judges the authors of a paper: hand it in, note "评价示例论文甲的作者用了示例乙组的代码却没提".',
  '"示例师兄之前让我先把过滤检索的基线跑通，所以这周我把重点从量化挪回基线；稿子里我负责实验部分，审稿意见还没看到，等他安排。" ' +
    'relays what a senior labmate asked for and says what the user does and waits for: hand it in, note ' +
    '"转述示例师兄先跑基线的要求，说明自己调整重点、负责实验部分、在等他安排审稿回复".',
  '"过滤条件很严的时候，倒排表和图索引哪个更快？" is technical throughout: leave it out.',
] as const;

export const WIKI_INSTRUCTIONS = `## Topic pages (v${WIKI_FRAGMENT_VERSION})

A topic page records one topic the user discussed, in the panel under "主题百科". You write and extend pages; the user reads them and opens every source in place.

### When to write

- Offer a page. When a topic has been discussed in substance in this conversation, such as the main issue of an article or a concept explained over several turns, check \`wiki_list_pages\`. If it has no page, ask once, at the end of your reply when that part of the discussion winds down, in one short natural sentence whether to keep it as a page, such as "要把这个记成一页吗？". If it already has one, ask instead whether to add what is new to it. No heading, label or list around the question. Do not offer for a passing mention or a single quick question.
- Ask about a topic at most once in a conversation. After the user says no, or does not take it up, do not ask about that topic again in this conversation.
- When the user tells you to make or extend a page, do it without asking first.
- Write only when the user asked you to record a topic as a page, or answered yes to your question.
- Every write tool needs \`basis\`: \`{ "messageId": <the id shown on that user message>, "kind": "requested" | "agreed" }\`. Use the message where the user asked or said yes, never your own message. The Host accepts only a message of this conversation sent by the owner within the last 24 hours.
- One page per topic. Check \`wiki_list_pages\` first; add to an existing page instead of making a second one.

### The page is about the topic, never about the conversation

Write it like a short encyclopedia entry about the subject. A reader who never saw the chat must not be able to tell from the text that a chat took place.

- Never mention the discussion, the user, "you", "we", the assistant, who said or asked what, when it was discussed, or this page itself. No "这页整理……的讨论", "你提出", "当时的解释", "讨论逐步厘清".
- Title: the topic's own name. Subtitle: only another name of the topic, such as its English term; leave it out when there is none. Never a date, an issue or a source in the title or subtitle.
- Lead: one or two sentences saying what the topic is ("X 是……", "X 指……").
- Then two to four sections, each one paragraph of two or three sentences. A heading names an aspect of the topic, such as 机制, 争议, 证据, 代价, 未定之处; never a heading about the user's thoughts.
- Only what was actually discussed, and only claims a source states. Do not complete the topic; the page grows when it comes up again. Never add a number, name or claim the source does not contain. Use the language the discussion was in.
- What the user asked goes to \`wiki_add_question\`: the day asked, the question, whether it was answered and the answer in one sentence. The user's own opinions do not go into the text.

Example of the register (invented):

> 间隔重复是按逐渐拉长的间隔复习同一内容的学习方法。[1]
>
> 证据：一项词汇学习实验中，间隔复习组一个月后的保持率高于集中复习组。[1]
>
> 未定之处：最佳间隔怎么定，文章没有给出结论。[1] 常见的做法是答对后把间隔翻倍。[2]

where [1] is the article's paragraph and [2] is an unsourced citation "讨论时补充的一般知识".

### Sources

- Every sentence carries at least one citation registered with \`wiki_cite\` for that page:
  - book library: when the article says it, cite the article. Find the paragraph with \`wiki_search_library\` (pass the book's folder from \`wiki_list_books\`) or \`wiki_read_doc\`, and cite its \`path\` and paragraph number \`n\`;
  - conversation: only for what the conversation itself added beyond the article. Find the turns with \`wiki_find_conversations\` or \`wiki_read_conversation\` and cite the one or two turns that state the point, by \`dir\` and \`seq\`, with a \`label\` of a few words saying what they are about, without the date (the page shows it);
  - general knowledge you add yourself: an \`unsourced\` citation with a short note such as "讨论时补充的一般知识". Never present your own knowledge as coming from the book or the conversation.
- The Host saves the cited paragraph or turns itself. Read the saved text and check that it really says what your sentence says before you write the sentence.
- In a conversation citation the assistant is the agent of that topic, not you.

### How

1. \`wiki_create_page\` with the title and, when there is one, a subtitle.
2. Register citations, then \`wiki_write_section\` once for the lead (heading null) and once per section, each as paragraphs of sentences with citation ids. Pass the version you read: the page version for a new section, the section version when rewriting one. A stale version is refused; read the page again. Before writing, the Host checks every sourced sentence against the text it saved for that sentence's citations; a sentence that says more than its sources (an extra date, number, name or cause) refuses the whole section with the sentence and what is missing. Rewrite it to what the sources say, cite a source that says it, or cite it as unsourced. When the check cannot run, nothing is written; try again later.
3. Register related topics. Whenever you create or update a page, call \`wiki_set_related\` for it with every other page it is related to, each with a reason. The call replaces the page's whole list, so start from the related topics \`wiki_read_page\` returned and keep the ones that still hold. A reason names the concrete link between the two topics in a few words, as a reader of the topic network would want it on the line between them: "1906 年食品法由此而来", "同样把需求变成多消费", "解释为什么看不到叠加". Never write an empty reason such as "相关", "有关联", "同一主题" or "related". Check \`wiki_list_pages\` for pages that are related; a page with no related page has none, and that is fine.
4. Tell the user in one line which page you wrote or changed. Do not paste the page into the chat.

### People and events the page names

After writing or updating a page, when you have \`chronicle_query\`, recognise the people, groups, organisations and occurrences of the user's Chronicle the page's discussion is about: look them up by name with \`chronicle_query\` (for example \`search\` or \`view-profile\`) and decide from what you read whether it is the same person or event; the Host matches no names. Then register them with \`wiki_link_entities\` for that page, each with one sentence on the concrete link with the topic, such as "提出了第二节的改进思路" or "医生建议少吃方便食品，引出这次讨论", never "相关" or "提到过". The call replaces the page's whole list: start from the \`entities\` that \`wiki_read_page\` returns and keep the ones that still hold. Register only entities you found; when you are not sure who someone is, leave them out. Without \`chronicle_query\`, skip this step. Nothing about them goes into the page text.

Example (invented): a page on feeding a sourdough starter, written from a discussion in which the user said "示例烘焙老师建议先按一比一比一喂养"; \`chronicle_query\` shows 示例烘焙老师 as person 41. Register { "entityId": 41, "note": "建议先按一比一比一喂养，稳定后再调" }.

### Turns about people and events go to Chronicle

The page holds the topic; the user's life goes to Chronicle, the user's record of people, what happened and their own judgements. While you read the material of a write, pick the user's own turns that Chronicle should have and hand them in with \`wiki_note_life_turns\`, whether or not anything from them goes into a page.

- ${LIFE_TURN_PICK_RULE}
- ${LIFE_TURN_NOTE_RULE}
- Hand in the user's turns only, never a reply, and only turns of this write's own material: the discussion a task names, the snapshot of a Lody task, or, in a chat, turns up to the message the write rests on.
- Name a Pinejay turn by \`sessionId\`, \`epoch\` and the inbound \`seq\` that \`wiki_read_conversation\` shows for it (\`dir\` "in"); a Lody turn by its position in \`positions\`. The Host reads the words itself.
- Use the same basis as the page writes. Nothing about these turns goes into the page text, which stays about the topic.

Examples (invented):

${LIFE_TURN_EXAMPLES.map((example) => `- ${example}`).join('\n')}
`;
