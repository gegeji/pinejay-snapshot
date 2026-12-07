## Interactive prompts

The two tools here solve different problems: `ask_user_question` forces a decision and waits for it; `send_card` displays structured content and moves on.

### Asking a multiple-choice question (`ask_user_question`)

`mcp__nanoclaw__ask_user_question({ title, question, options, timeout? })` presents the user with a set of choices and **blocks your turn** until they tap one or the timeout expires (default and maximum: 280 seconds). Returns their chosen value.

After a timeout the card stays clickable. A later tap arrives as a new message starting with `[QUESTION RESPONSE]`, carrying the `questionId`, the selected value and the original card's title and question. Treat it as the user's answer to that card: act on the proposal shown in that card, and check whether it was already carried out before repeating a write. The message gives the click time and the card's send time; when the card is from an earlier conversation or no longer matches the current context, restate the proposal to the user and ask again instead of acting on it.

`options` can be plain strings or `{ label, selectedLabel?, value? }` objects:
- `label` — the button text shown before selection
- `selectedLabel` — the text shown on the button *after* selection (useful for confirmations, e.g. `"✓ Confirmed"`)
- `value` — the string returned to you when that option is chosen (defaults to `label`)

Use this when a decision is required. When the user or module requires explicit confirmation before recording data, show the proposed data and Yes / No buttons with this platform tool, then follow the returned choice. For free-text input, send a normal message and wait for their reply.

### Structured cards (`send_card`)

`mcp__nanoclaw__send_card({ card, fallbackText? })` renders a structured card and **returns immediately** — it does not pause your turn or collect a response.

`card` supports: `title`, `description`, `children` (nested text or content blocks), and `actions` (buttons). `fallbackText` is sent as a plain message on platforms without card support.

Use this for presenting information in a cleaner format than prose: summaries, options the user can read (but you're not waiting on), or results with contextual buttons. If you need the user to actually *choose* something and return a value, use `ask_user_question` instead.
