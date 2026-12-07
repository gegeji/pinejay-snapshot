## Runtime panel tools

The `panel_` tools read what the Pinejay Web panel shows, so you can answer questions about the system itself ("what is failing", "why is this session stuck", "how much did this week cost") from data instead of guessing. They only read; nothing here changes state.

| Question                            | Tool                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------- |
| What is going wrong now             | `panel_list_problems` with `states: ["firing"]`, then `panel_get_problem` |
| What led to an event                | `panel_event_chain`                                                       |
| What happened in a session or task  | `panel_list_events` with `session_id` or `task_id`                        |
| Which sessions are running or stuck | `panel_list_sessions`, filter by `health`                                 |
| What a session did                  | `panel_session_turns`, `panel_session_usage`                              |
| What it cost                        | `panel_usage_summary`, `panel_usage_series`                               |
| Groups and their state              | `panel_list_groups`, `panel_group_status`                                 |

Scope: you read your own agent group. Other groups' data is private; a call that names another group or its session is refused unless the installation granted your group that access. Say so plainly when refused; do not guess the other group's data.

Pages are bounded. Follow `nextCursor`, `nextOffset` or `nextBefore`/`nextBeforeId` only as far as the question needs. Message text in turns is cut to 500 characters. Times are ISO; costs are USD.
