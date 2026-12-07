---
name: word
description: Topic-based phrase and word-chunk collection for English, Japanese, and other reading channels. Use when the user says Word, runs /word followed by a phrase, asks to save or accumulate phrases, vocabulary chunks, collocations, sentence patterns, article expressions, magazine language, or source-backed language notes. Locates the requested phrase in the active article first, warns if it cannot be found, and hands it to the Host's wordbank_note tool, which reads the original sentence from the source and writes the wordbank for later review and web-panel browsing.
allowed-tools: Read, Glob, Grep
---

# Word

Use this skill to save useful expressions from articles, books, magazines, papers, or reading discussions. This is not a general transcript skill: save only phrases that improve future reading fluency.

The wordbank is written only by the Host. You hand phrases to the `wordbank_note` tool; the Host checks the user message the write rests on, reads the sentence from the position you give, has the phrase checked against it, and writes the entry. The wordbank folder in the container (`/workspace/extra/kb/language/wordbank/`) is read-only; never try to write it, and never save entries anywhere else.

If `wordbank_note` is not among your tools, this channel is not enabled for the wordbank: tell the user so and save nothing.

## Slash Phrase Capture

When the user invokes this skill with text after `word`, for example:

```text
/word slump property market
```

treat the text after `word` as the requested expression query. The article or book passage is expected to already be in the current conversation/channel context.

Required behavior:

1. Read the active article/passage context first. Do not use a different article unless the user confirms it.
2. Find the requested expression in the active text:
   - exact case-insensitive phrase
   - normalized variants such as hyphenation, plural/singular, word order, or inflection
   - close co-occurrence in one sentence when the requested words describe a phrase family, for example `slump` near `property market`
3. Find its position:
   - book library: `wordbank_find_source` with a few words of the sentence (and the book folder when known) gives the file `path` and paragraph number `n`;
   - text the user pasted into this conversation: the id shown on that message is `seq`.
4. If no match is found in the active article, save nothing. Warn that the expression was not found in the current article and ask whether the user is discussing the wrong article or wants to provide another source.
5. Check with `wordbank_lookup` whether the phrase is already kept. One kept from the same text is not written again; say so.
6. Call `wordbank_note` with one entry. `basis` is `{ "messageId": <the id shown on the /word message>, "kind": "requested" }`; `askedSeq` is the same id.
7. Use `requested_expression` for what the user typed and `expression` for the best canonical expression from the article. These can differ, for example `slump property market` -> `a slump in the property market`.

## What To Save

Prefer chunks over isolated dictionary words.

English examples:

- noun chunks: `property market`, `household debt`, `supply-chain disruption`
- verb + noun: `dampen demand`, `curb inflation`, `weigh on growth`
- adjective + noun: `sluggish growth`, `fragile recovery`, `murky outlook`
- frames: `in the wake of`, `at odds with`, `under pressure from`
- sentence skeletons: `X is less about A than about B`

Japanese examples:

- action and gaze verbs: `見上げる`, `うなずく`, `目をそらす`
- psychological description: `胸がざわつく`, `気が重い`, `息を呑む`
- compound verbs: `黙り込む`, `歩き出す`, `考え込む`
- voice/person markers: `俺`, `わし`, `〜だぜ`, `〜じゃないか`
- narrative patterns and ellipsis that make fiction hard to read

Avoid saving:

- one-off rare words with no reuse value
- every unknown word in an article
- entries without a source position
- guesses that you cannot anchor to the original text

## Entry Shape

Each entry of `wordbank_note`:

```json
{
  "expression": "dampen demand",
  "requested_expression": "dampen demand",
  "language": "en",
  "topic": "economics/property",
  "meaning": "抑制需求",
  "explanation": "How the expression works in that sentence.",
  "simple_rewrite": "reduce demand",
  "tags": ["finance", "collocation"],
  "source": { "kind": "library", "path": "<path from wordbank_find_source>", "n": 12 },
  "askedSeq": 41
}
```

For pasted text the source is `{ "kind": "conversation", "seq": <message id>, "title": "<article title when known>" }`. The Host fills in the quote, source title and match from the text it reads; do not send a quote.

## After Saving

Read the tool's answer: each phrase is `saved`, `existing` (already kept from the same text) or `rejected` with a reason. Reply with a concise summary: how many were saved, the source, and the reason for any that were not. Do not hand a rejected phrase in again unchanged, and do not paste the JSON unless the user asks.

## Web Panel Contract

The `/word` page reads `recent.json` and `entries.jsonl`, and `index.json` for topic counts. These are rebuilt by the Host after every write.
