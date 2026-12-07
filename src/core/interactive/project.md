## Interactive question cards

Generic ask_user_question flow. A fixed core step in `src/core/interactive/`, not an extension.

The container-side MCP tool `ask_user_question` writes a chat-sdk card to outbound.db and polls inbound.db for a `question_response` system message. The host side of this is split:

- **`delivery-policy.ts`:** a core delivery policy, run after every extension policy, writes a row to `pending_questions` once an `ask_question` message's destination is authorized.
- **`response-handler.ts`:** the last step of the response chain, after every extension handler. It runs when a button-click arrives via the channel adapter's `onAction`, looks up the `pending_questions` row, writes a `question_response` system message into the session's inbound.db and wakes the container.

The `pending_questions` table is in the core `001-initial.ts` migration — the core steps don't own the schema, just the behavior.

`getAskQuestionRender` in `src/shared/db/sessions.ts` resolves card render metadata for `chat-sdk-bridge.ts`. It reads both `pending_questions` and `pending_approvals` and degrades via `hasTable`. Stays in core.
