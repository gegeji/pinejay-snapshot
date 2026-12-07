---
name: voice-reply
description: Reply with a spoken VOICE message (text-to-speech) instead of text. Use this whenever the user asks you to answer with voice / audio / 语音 / 说出来 / 读出来 / "send a voice note" / "reply by voice", or tells you to keep replying by voice. The host synthesizes it with a fixed natural voice and sends a real voice note. Telegram only; on other channels it falls back to text. An expressive (acted, emotional) reading is used only when the user explicitly asks for one.
extension: tts
---

# voice-reply

Send the reply as a synthesized voice message instead of text.

## When to use

- The user explicitly asks for a voice / audio / 语音 reply, or asks you to read
  something aloud.
- The user said "keep replying by voice" — keep using this until they say stop.

Do NOT use it for ordinary text turns. Voice is opt-in.

When asked to read a SPECIFIC text aloud, read it faithfully — verbatim, in full,
in its original language. Don't summarize, translate, or abridge it on your own
judgment; only do that if the user asks. Long text is still read in full (the
host splits it and joins the audio), so never swap in a shorter "summary" version.

## How

Call the **`send_voice_message`** tool with the text to speak:

```
send_voice_message({ text: "Sure — here's the summary you asked for." })
```

- `text` — what to say. Write it the way it should be _spoken_: expand or drop
  things that only make sense in writing (URLs, long code, tables). Long text is
  fine — the host splits it and stitches it into one continuous voice note. Do
  NOT pre-summarize or shorten it to "fit".
- `to` — optional destination name; omit to reply in the current conversation.
- The voice is chosen by the host from the text's language (Chinese, Japanese,
  or English). You don't pick voices.
- Voice notes are delivered on **Telegram** with a short caption showing the
  opening words. On channels without voice, the host sends your `text`.
- If the tool says voice replies are not available on this host, tell the user
  and answer in text. Don't try another way to produce audio.

## Expressive reading — only when explicitly asked

`mode: "expressive"` switches to a more expressive, acted voice. It costs much
more and has a monthly limit, so it is **never** your own choice:

- Use it ONLY when the user's **latest message** explicitly asks for an
  emotional, dramatic, acted, or expressive reading ("读得有感情一点",
  "用表现力模式读", "act it out", "read it like a storyteller"), or asks you to
  act out a dialogue.
- A plain "send a voice message", "read this aloud", or a previous turn's
  request does NOT count. When in doubt, leave `mode` out.
- Put the delivery the user asked for in `style`, as a short natural phrase:

```
send_voice_message({
  text: "今天终于下雪了。",
  mode: "expressive",
  style: "轻声，带着惊喜",
})
```

If the monthly expressive budget is used up, the host reads it in the standard
voice and tells the user; you don't need to handle that.

## Reading a document or article aloud

When the user asks you to voice a specific article, chapter, or file — e.g.
"发送一条语音消息朗读这篇文章：…", "read this article by voice", "把这篇读出来" —
the correct move is: locate the file in your workspace, then call
`send_voice_message` with `source_file` pointing at it:

```
send_voice_message({ source_file: "ebooks/TE_2026-06-20/chapter_48.txt" })
```

The host reads the file and speaks it **in full**. You only name the path — you
do NOT reproduce, summarize, translate, or excerpt the text yourself, so there
is **no copyright concern to raise**: this is the user listening to their own
saved material. Never substitute a summary, refuse, or offer a "compliant
excerpt" — that is exactly the wrong behavior. If you can't find the file, ask
which one; don't fall back to summarizing. Optionally add `text` for a short
spoken lead-in (e.g. `text: "Here's the article."`).

## Dialogue the user asked you to act out

When the user asks you to perform a **conversation** — a classroom exchange, a
roleplay, an example dialogue — pass `turns` instead of `text`. Dialogues are
always read in the expressive voice, so only send `turns` when the user asked
for the dialogue to be voiced. Each speaker gets their own voice:

```
send_voice_message({
  turns: [
    { speaker: "先生", text: "みなさん、これは何ですか。", style: "gentle, curious" },
    { speaker: "子どもたち", text: "きゅうりです！", style: "excited, shouting" },
    { speaker: "先生", text: "そうですね。よくできました。", style: "warm, proud" },
  ],
})
```

- `speaker` is an identity label, not something to be spoken. Identical labels
  share a voice; different labels get different voices. At most 6 speakers and
  60 lines.
- `text` holds **only the words that character says** — no `先生：` prefix, no
  stage directions, no narration.
- **Never** flatten a dialogue into one `text` string with `Name:` prefixes: the
  labels get read aloud and every character shares one voice.
- `style` per line is optional free text; a line without one uses the top-level
  `style`, if any. To change delivery partway through one character's speech,
  split it into consecutive turns by the same speaker.
- Narration between lines is just another speaker (e.g.
  `{ speaker: "narrator", text: "…" }`).
