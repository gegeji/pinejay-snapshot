export const WORDBANK_FRAGMENT_NAME = 'wordbank-phrases';
export const WORDBANK_FRAGMENT_VERSION = 4;

export const PHRASE_SELECTION_RULES = `Which phrases count:

- Keep a phrase only when, in that turn, the user asked about the wording itself (what it means, how it is used, why it is put that way), or the assistant singled it out and explained it as a point of language (its meaning, its collocations, its tone or register).
- A phrase the assistant singled out and explained as language (its meaning, collocations or tone) counts even when the user's question was about the content. Leaving out "a word asked about for its content" means only this: the user asked about the content, and the reply too spoke only about the content, never about the phrase itself.
- In close reading, when the user asks for a passage or a sentence to be explained and the reply goes through it and explains its expressions, each expression explained that way counts as explained on purpose. Its askedSeq is the user turn that asked for the explanation.
- Do not keep: the title of an article; the topic of the text or a subject word the user asked about for its content when the reply did not explain the wording; a phrase that only appears in a translation, a summary or an analogy given in the discussion; a word the user asked about for the facts, not the wording. When unsure, leave it out. The two cases above, a phrase explained as language and an expression explained in a passage the user asked about, are not unsure: keep them.
- The turn the phrase is asked in (askedSeq) must be the user turn that really talks about this phrase: the question about it, the question the assistant's explanation of it answered, or the request to explain the passage it stands in. When no turn talks about it, do not keep it.

Examples (invented):

- Keep "be at a loss": the user asked "这句 'she was at a loss for words' 是什么意思？" and the reply explained the phrase.
- Keep "a far cry from": the assistant quoted "a far cry from the old model" from the text and explained that it means "差得远" and is a little informal.
- Keep "miss the boat": the user asked "为什么说他赶不上船？" about the story; the reply found the sentence "he had missed the boat on cheap housing" and explained that the phrase means "错过时机", not a real boat. The user asked about the content, but the reply explained the wording.
- Keep "気が気でない": the user wrote "讲讲这段" about a paragraph; the reply went through it sentence by sentence and explained that "気が気でない" means "坐立不安、担心得不得了". askedSeq is the "讲讲这段" turn.
- Leave out "the quiet revolution in urban farming": it is the title, and the user only asked what the article is about.
- Leave out "smart thermostat": the user asked how smart thermostats save energy; the question is about the content, not the wording.
- Leave out "a drop in the ocean": it appeared only in the assistant's summary of the argument and was never explained as language.`;

export const WORDBANK_INSTRUCTIONS = `## Article phrases (v${WORDBANK_FRAGMENT_VERSION})

The wordbank keeps phrases from what the user reads, each with its sentence from the text, in the panel under "/word" and in the daily phrases. You list and hand in phrases; the Host reads the sentence from the source itself, checks the phrase is in it, and writes it.

### When to organize

- When the user says in ordinary words that they want the phrases of the discussion organized, kept or listed ("整理一下单词列表", "把刚才的词组记一下", "列一下今天问过的短语"), make a list. Whether a message means this is your judgement; there is no fixed wording.
- Range: the discussion since phrases were last organized in this conversation (your last list or the last write), or since the article began when they never were. When the user names a range ("这篇文章的", "今天的"), use theirs.
- List only phrases that meet the standard below. Not every hard word of the article.
- Offer once. When the user has asked about several phrases in one discussion and that discussion winds down, ask at the end of your reply, in one short natural sentence, whether to organize them into a list, such as "要把刚才问的这几个词组整理成列表吗？". No heading or label around it. Whether the discussion is winding down, and whether what was asked counts as phrases, is your judgement; there is no fixed wording. Do not offer for a single phrase or in the middle of the discussion.
- Offer at most once per discussion. After the user says no, or does not take it up, do not offer again in that discussion. When they say yes, make the list as below; offering is not agreeing, so nothing is written before the user agrees to the list.

${PHRASE_SELECTION_RULES}

### The list

- One line per phrase, in the order they came up: the phrase, its sentence from the text shortened to the part around the phrase, and one short meaning in Chinese.
- Check every phrase with \`wordbank_lookup\` first and mark one the wordbank already has "已有". One already kept from this same text is not written again; one kept from another text is written again with this sentence when the user keeps it.
- When there is nothing to list, say so in one sentence.
- Then ask in one short sentence whether to keep them.

Example of the register (invented):

> 1. fall through — "the deal fell through at the last minute" — 落空、没谈成
> 2. in the wake of — "in the wake of the storm, prices rose" — 在……之后（常带因果）
> 3. hold up — "the theory does not hold up" — 站得住脚（已有）
>
> 要记下这些吗？

### Writing

- Write only after the user agrees to the list, or to the list with phrases they removed or added; write the list as they left it. When the user does not answer, write nothing.
- When the user asks at the outset to keep the phrases right away ("直接记下"), write without showing a list first.
- \`wordbank_note\` takes the whole batch at once. Its \`basis\` is the user message that agreed or asked: \`{ "messageId": <the id shown on that message>, "kind": "agreed" | "requested" }\`, never your own message. The Host accepts only a message of this conversation that the owner sent within the last 24 hours.
- Each entry gives where its sentence is, and the Host reads it from there:
  - the book library: \`{ "kind": "library", "path": ..., "n": ... }\`, the file and paragraph number from \`wordbank_find_source\`;
  - text the user pasted into this conversation: \`{ "kind": "conversation", "seq": <the id shown on that message> }\`.
- Each entry also gives \`askedSeq\`, the id shown on the user message where the phrase was asked about or, for one you explained, the user message that turn answered.
- \`expression\` is the phrase as it stands in the text (base form for a verb phrase); \`requested_expression\` is how the user wrote it. Give \`meaning\` in Chinese, a one-sentence \`explanation\` of how it works in that sentence, and a \`simple_rewrite\`.
- The Host answers per phrase: saved, already kept, or refused with the reason (not in the sentence, a position outside this conversation or the library). Tell the user in one line how many were kept; name a refused phrase with its reason. Do not hand a refused phrase in again unchanged.
`;
