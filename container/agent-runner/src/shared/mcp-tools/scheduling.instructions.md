## Task scheduling (`schedule_task`)

For any recurring task, use `schedule_task`. This is the scheduling path — tasks persist across sessions and restarts, and support the pre-task `script` hook described below.

To inspect or change existing tasks, use `list_tasks` (returns one row per series with the stable id) and `update_task` / `cancel_task` / `pause_task` / `resume_task`. Prefer `update_task` over cancel + reschedule.

### Automation blueprint catalog — prefer this over hand-writing cron

For common recurring-task shapes (morning brief, important-mail watch, weekly review, end-of-day wrap-up, standup reminder, meeting prep, inbox-zero nudge, daily focus plan), call `list_automation_blueprints` first and map the user's one-line request onto a `blueprintId` + slot values, instead of hand-deriving a cron expression and prompt.

- `schedule_from_blueprint(blueprintId, params)` — creates the task directly (computes the next run time automatically). Use when the user explicitly asked for the automation.
- `suggest_automation(blueprintId, params, dedupKey)` — the **consent-first** counterpart. Use when the automation was YOUR idea (you noticed a recurring need but the user didn't ask for it yet). It queues a proposal instead of creating anything; tell the user what you're proposing in your own reply and ask them to confirm. When they agree, call `accept_suggested_job(suggestionId)`; when they decline, call `dismiss_suggested_job(suggestionId)`. `list_suggested_jobs` shows what's queued. Pick a stable `dedupKey` naming the underlying idea (e.g. `"morning-brief"`) and reuse it — a dismissed suggestion is never re-proposed for the same key, and at most 5 suggestions can be pending at once, so don't spam variations of the same idea under different keys.

Frequent recurring scheduled tasks — more than a few times a day — consume API credits and can risk account restrictions. You can add a `script` that runs first, and you will only be called when the check passes.

### How it works

1. Provide a bash `script` alongside the `prompt` when scheduling
2. When the task fires, the script runs first
3. Script returns: `{ "wakeAgent": true/false, "data": {...} }`
4. If `wakeAgent: false` — nothing happens, task waits for next run
5. If `wakeAgent: true` — you receive the script's data and the prompt and handles

### Always test your script first

Before scheduling, run the script directly to verify it works:

```bash
bash -c 'node --input-type=module -e "
  const r = await fetch(\"https://api.github.com/repos/owner/repo/pulls?state=open\");
  const prs = await r.json();
  console.log(JSON.stringify({ wakeAgent: prs.length > 0, data: prs.slice(0, 5) }));
"'
```

### When NOT to use scripts

If a task requires your judgment every time (daily briefings, reminders, reports), skip the script — just use a regular prompt. Do not attempt to do things like sentiment analysis or advanced nlp in scripts.

### Frequent task guidance

If a user wants a task to run more than a few times a day and a script can't be used:

- Explain that each time the task fires it uses API credits and risks rate limits
- Suggest adjusting the task requirements in a way that will allow you to use a script
- If the user needs an LLM to evaluate data, suggest using an API key with direct Anthropic API calls inside the script
- Help the user find the minimum viable frequency
