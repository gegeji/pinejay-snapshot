import { CronExpressionParser } from 'cron-parser';

import { getOutboundDb, withInboundDbSnapshot } from '../../core/db/connection.js';
import { writeMessageOut } from '../../core/db/messages-out.js';
import { getCurrentReplyRouting, getSessionRouting } from '../../core/db/session-routing.js';
import {
  getBlueprint,
  listBlueprints,
  resolveBlueprintSchedule,
} from '../../extensions/scheduling/automation-blueprints.js';
import { TIMEZONE, parseZonedToUtc } from '../../core/timezone.js';
import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return newId('task');
}

function routing() {
  return getSessionRouting();
}

function invalidCronMessage(recurrence: string): string | null {
  try {
    CronExpressionParser.parse(recurrence, { tz: TIMEZONE });
    return null;
  } catch (e) {
    return `invalid cron recurrence "${recurrence}": ${e instanceof Error ? e.message : String(e)}`;
  }
}

function enqueueScheduleTaskAction(opts: {
  prompt: string;
  processAfter: string;
  recurrence: string | null;
  script?: string | null;
  replayPolicy?: 'replay' | 'park' | null;
  quiet?: boolean;
}): { id: string } {
  const id = generateId();
  const r = routing();
  const target = opts.quiet ? getCurrentReplyRouting() : r;

  // Routing fields (platformId/channelType/threadId) are written into BOTH
  // the row columns AND the content JSON. The row columns are used for
  // direct DB reads; the content JSON is what handleScheduleTask in
  // src/extensions/scheduling/actions.ts actually parses (it receives only the
  // content string through handleSystemAction in src/core/delivery/delivery.ts). Without
  // the JSON fields, every scheduled task landed with null routing, triggering
  // dispatchResultText's routing-recovery retry path on each wake — one extra
  // LLM turn per task; sessions with agent-only destinations failed outright.
  writeMessageOut({
    id,
    kind: 'system',
    platform_id: r.platform_id,
    channel_type: r.channel_type,
    thread_id: r.thread_id,
    content: JSON.stringify({
      action: 'schedule_task',
      taskId: id,
      prompt: opts.prompt,
      script: opts.script ?? null,
      processAfter: opts.processAfter,
      recurrence: opts.recurrence,
      replayPolicy: opts.replayPolicy ?? null,
      ...(opts.quiet ? { quiet: true } : {}),
      platformId: target.platform_id,
      channelType: target.channel_type,
      threadId: target.thread_id,
    }),
  });

  return { id };
}

export const scheduleTask = defineTool({
  name: 'schedule_task',
  description: `Schedule a one-shot or recurring task. The user's timezone is declared in the <context timezone="..."/> header of your prompt — interpret the user's "9pm" etc. in that zone. Cron expressions are interpreted in the user's timezone too.`,
  input: z.object({
    prompt: z.string().describe('Task instructions/prompt'),
    processAfter: z
      .string()
      .describe(
        `ISO 8601 timestamp for the first run. Accepts either UTC (ending in "Z" or "+00:00") or a naive local timestamp (no offset) which is interpreted in the user's timezone (e.g. "2026-01-15T21:00:00" = 9pm user-local). Prefer naive local.`,
      ),
    recurrence: z
      .string()
      .optional()
      .describe(
        'Cron expression for recurring tasks (e.g., "0 9 * * 1-5" = weekdays at 9am user-local). Evaluated in the user\'s timezone.',
      ),
    script: z.string().optional().describe('Optional pre-agent script to run before processing'),
    replay_policy: z
      .enum(['replay', 'park'])
      .optional()
      .describe(
        'Crash-recovery policy. "replay" (default): a crashed run is retried automatically with backoff. ' +
          '"park": fail-closed — a crashed run is paused for a human instead of retried; use for tasks whose ' +
          'side effects (sending mail, external writes) must not risk running twice.',
      ),
    quiet: z
      .boolean()
      .optional()
      .describe(
        'A one-off check that should speak only if something changed or fell due, whether you set it yourself or ' +
          'the user asked you to keep an eye on something; not a reminder the user wants at a set time whatever ' +
          'happens. When it runs, your final text is not sent: check first, and call send_message only if needed. ' +
          'Its messages go to the private chat and count toward the daily limit of proactive messages. Not for ' +
          'recurring tasks.',
      ),
  }),
  async handler(args) {
    const { prompt, processAfter: processAfterIn } = args;
    if (!prompt || !processAfterIn) return err('prompt and processAfter are required');

    let processAfter: string;
    try {
      const d = parseZonedToUtc(processAfterIn, TIMEZONE);
      if (Number.isNaN(d.getTime())) return err(`invalid processAfter: ${processAfterIn}`);
      processAfter = d.toISOString();
    } catch {
      return err(`invalid processAfter: ${processAfterIn}`);
    }

    const recurrence = args.recurrence || null;
    if (recurrence) {
      const cronError = invalidCronMessage(recurrence);
      if (cronError) return err(cronError);
    }
    const script = args.script || null;
    const replayPolicy = args.replay_policy === 'park' ? 'park' : null;
    const quiet = args.quiet === true;
    if (quiet && recurrence) return err('quiet is for one-off follow-ups; leave out recurrence');

    const { id } = enqueueScheduleTaskAction({ prompt, processAfter, recurrence, script, replayPolicy, quiet });

    log(
      `schedule_task: ${id} at ${processAfter}${recurrence ? ` (recurring: ${recurrence})` : ''}${quiet ? ' (quiet)' : ''}`,
    );
    return ok(`Task scheduled (id: ${id}, runs at: ${processAfter}${recurrence ? `, recurrence: ${recurrence}` : ''})`);
  },
});

function firedAmong(rowIds: string[]): Set<string> {
  if (rowIds.length === 0) return new Set();
  const placeholders = rowIds.map(() => '?').join(', ');
  const acked = getOutboundDb()
    .prepare(
      `SELECT message_id FROM processing_ack
        WHERE status IN ('completed', 'processing') AND message_id IN (${placeholders})`,
    )
    .all(...rowIds) as Array<{ message_id: string }>;
  return new Set(acked.map((r) => r.message_id));
}

export const listTasks = defineTool({
  name: 'list_tasks',
  description:
    'List scheduled tasks. Returns one row per series — the live (pending or paused) occurrence. A one-off task that has already fired is not listed; a recurring task whose occurrence just fired shows as fired until its next run is scheduled. The id shown is the series id, which is what update_task / cancel_task / pause_task / resume_task expect.',
  input: z.object({
    status: z.string().optional().describe('Filter by status: pending or paused (default: both)'),
  }),
  async handler({ status }) {
    // One row per series — the live (pending or paused) occurrence. Recurring
    // tasks accumulate one completed row per firing plus one live follow-up;
    // exposing the whole pile to the agent is noisy and confuses task identity
    // ("which id do I cancel?"). The series_id is the stable handle.
    //
    // SQLite quirk: when MAX(seq) appears in the SELECT list of a GROUP BY
    // query, the bare columns take values from the row that contains that max
    // — that's how we pick "the latest live row per series" in one pass.
    const rows = withInboundDbSnapshot((db) => {
      if (status) {
        return db
          .prepare(
            `SELECT series_id AS id, id AS row_id, status, process_after, recurrence, content, MAX(seq) AS _seq
               FROM messages_in
              WHERE kind = 'task' AND status = ?
              GROUP BY series_id
              ORDER BY process_after ASC`,
          )
          .all(status);
      }
      return db
        .prepare(
          `SELECT series_id AS id, id AS row_id, status, process_after, recurrence, content, MAX(seq) AS _seq
             FROM messages_in
            WHERE kind = 'task' AND status IN ('pending', 'paused')
            GROUP BY series_id
            ORDER BY process_after ASC`,
        )
        .all();
    });

    const fired = firedAmong((rows as Array<{ row_id: string }>).map((r) => r.row_id));
    const live = (
      rows as Array<{
        id: string;
        row_id: string;
        status: string;
        process_after: string | null;
        recurrence: string | null;
        content: string;
      }>
    ).flatMap((r) => {
      if (!fired.has(r.row_id)) return [r];
      if (!r.recurrence || status) return [];
      return [{ ...r, status: 'fired' }];
    });

    if (live.length === 0) return ok('No tasks found.');

    const lines = live.map((r) => {
      const content: { prompt?: string } = JSON.parse(r.content);
      const prompt = (content.prompt || '').slice(0, 80);
      return `- ${r.id} [${r.status}] at=${r.process_after || 'now'} ${r.recurrence ? `recur=${r.recurrence} ` : ''}→ ${prompt}`;
    });

    return ok(lines.join('\n'));
  },
});

export const cancelTask = defineTool({
  name: 'cancel_task',
  description: 'Cancel a scheduled task.',
  input: z.object({
    taskId: z.string().describe('Task ID to cancel'),
  }),
  async handler({ taskId }) {
    if (!taskId) return err('taskId is required');

    writeMessageOut({
      id: newId('sys'),
      kind: 'system',
      content: JSON.stringify({ action: 'cancel_task', taskId }),
    });

    log(`cancel_task: ${taskId}`);
    return ok(`Task cancellation requested: ${taskId}`);
  },
});

export const pauseTask = defineTool({
  name: 'pause_task',
  description: 'Pause a scheduled task. It will not run until resumed.',
  input: z.object({
    taskId: z.string().describe('Task ID to pause'),
  }),
  async handler({ taskId }) {
    if (!taskId) return err('taskId is required');

    writeMessageOut({
      id: newId('sys'),
      kind: 'system',
      content: JSON.stringify({ action: 'pause_task', taskId }),
    });

    log(`pause_task: ${taskId}`);
    return ok(`Task pause requested: ${taskId}`);
  },
});

export const resumeTask = defineTool({
  name: 'resume_task',
  description: 'Resume a paused task.',
  input: z.object({
    taskId: z.string().describe('Task ID to resume'),
  }),
  async handler({ taskId }) {
    if (!taskId) return err('taskId is required');

    writeMessageOut({
      id: newId('sys'),
      kind: 'system',
      content: JSON.stringify({ action: 'resume_task', taskId }),
    });

    log(`resume_task: ${taskId}`);
    return ok(`Task resume requested: ${taskId}`);
  },
});

interface TaskUpdate {
  taskId: string;
  prompt?: string;
  processAfter?: string;
  recurrence?: string | null;
  script?: string | null;
}

export const updateTask = defineTool({
  name: 'update_task',
  description:
    'Update a scheduled task. Pass the series id from list_tasks. Any field omitted is left unchanged. Use this instead of cancel + reschedule when adjusting an existing task.',
  input: z.object({
    taskId: z.string().describe('Series id of the task to update (as shown by list_tasks)'),
    prompt: z.string().optional().describe('New task prompt (optional)'),
    recurrence: z
      .string()
      .optional()
      .describe('New cron expression (optional). Pass empty string to clear and make the task one-shot.'),
    processAfter: z
      .string()
      .optional()
      .describe(
        `New ISO 8601 timestamp for the next run (optional). Accepts either UTC (ending in "Z" / "+00:00") or a naive local timestamp interpreted in the user's timezone.`,
      ),
    script: z.string().optional().describe('New pre-agent script (optional). Pass empty string to clear.'),
  }),
  async handler(args) {
    const { taskId } = args;
    if (!taskId) return err('taskId is required');

    const update: TaskUpdate = { taskId };
    if (args.prompt !== undefined) update.prompt = args.prompt;
    if (args.processAfter !== undefined) {
      try {
        const d = parseZonedToUtc(args.processAfter, TIMEZONE);
        if (Number.isNaN(d.getTime())) return err(`invalid processAfter: ${args.processAfter}`);
        update.processAfter = d.toISOString();
      } catch {
        return err(`invalid processAfter: ${args.processAfter}`);
      }
    }
    if (args.recurrence !== undefined) {
      if (args.recurrence === '') {
        update.recurrence = null;
      } else {
        const cronError = invalidCronMessage(args.recurrence);
        if (cronError) return err(cronError);
        update.recurrence = args.recurrence;
      }
    }
    if (args.script !== undefined) update.script = args.script === '' ? null : args.script;

    if (Object.keys(update).length === 1) return err('at least one field to update is required');

    writeMessageOut({
      id: newId('sys'),
      kind: 'system',
      content: JSON.stringify({ action: 'update_task', ...update }),
    });

    log(`update_task: ${taskId}`);
    return ok(`Task update requested: ${taskId}`);
  },
});

function formatSlotSummary(slots: ReturnType<typeof listBlueprints>[number]['slots']): string {
  const parts = Object.entries(slots).map(([key, slot]) => {
    const bits = [`${key}:${slot.type}`];
    if (slot.type === 'enum') bits.push(`[${slot.values.join('|')}]`);
    if (slot.default !== undefined && slot.default !== '') bits.push(`default=${slot.default}`);
    return bits.join(' ');
  });
  return parts.length > 0 ? parts.join(', ') : '(no params)';
}

export const listAutomationBlueprints = defineTool({
  name: 'list_automation_blueprints',
  description:
    'List the curated automation blueprint catalog — common recurring-task shapes (morning brief, important-mail watch, weekly review, etc.) with their parameter slots. Call this to map a one-line user request onto a blueprintId + slot values, then pass those to schedule_from_blueprint (direct create) or suggest_automation (consent-first proposal) instead of hand-writing a cron expression and prompt.',
  input: z.object({}),
  async handler() {
    const lines = listBlueprints().map(
      (bp) => `- ${bp.id}: ${bp.title} — ${bp.description}\n  params: ${formatSlotSummary(bp.slots)}`,
    );
    return ok(lines.join('\n'));
  },
});

const blueprintParams = z
  .record(z.string(), z.unknown())
  .describe(
    'Slot values keyed by slot name, from list_automation_blueprints for the chosen blueprintId. All values are strings: time slots as 24h "HH:MM", enum slots as one of the listed values, text slots freeform. Omitted optional slots fall back to their default.',
  );

export const scheduleFromBlueprint = defineTool({
  name: 'schedule_from_blueprint',
  description:
    "Create a scheduled task directly from a curated automation blueprint (see list_automation_blueprints) instead of hand-writing a cron expression and prompt. Computes the next run time automatically from the blueprint's slots. Prefer suggest_automation when the automation was your idea rather than an explicit user request — that path asks for consent first.",
  input: z.object({
    blueprintId: z.string().describe('Blueprint id from list_automation_blueprints'),
    params: blueprintParams.optional(),
  }),
  async handler(args) {
    const { blueprintId } = args;
    if (!blueprintId) return err('blueprintId is required');
    const blueprint = getBlueprint(blueprintId);
    if (!blueprint) return err(`unknown blueprintId "${blueprintId}". Call list_automation_blueprints for valid ids.`);

    const resolved = resolveBlueprintSchedule(blueprint, args.params ?? {});
    if (!resolved.ok) return err(resolved.error);

    let processAfter: string | null;
    try {
      processAfter = CronExpressionParser.parse(resolved.recurrence, { tz: TIMEZONE }).next().toISOString();
    } catch (e) {
      return err(
        `failed to compute next run for cron "${resolved.recurrence}": ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    if (!processAfter) return err(`failed to compute next run for cron "${resolved.recurrence}"`);

    const { id } = enqueueScheduleTaskAction({
      prompt: resolved.prompt,
      processAfter,
      recurrence: resolved.recurrence,
    });

    log(`schedule_from_blueprint: ${blueprintId} -> ${id} at ${processAfter} (recurring: ${resolved.recurrence})`);
    return ok(
      `Task scheduled from blueprint "${blueprintId}" (id: ${id}, runs at: ${processAfter}, recurrence: ${resolved.recurrence}).\nPrompt: ${resolved.prompt}`,
    );
  },
});

interface SuggestedJobRow {
  id: string;
  blueprint_id: string | null;
  prompt: string;
  recurrence: string;
  status: string;
  created_at: string;
}

export const suggestAutomation = defineTool({
  name: 'suggest_automation',
  description:
    'Propose a recurring automation to the user instead of creating it outright — the consent-first counterpart to schedule_from_blueprint. Resolves a blueprint + params into a queued suggestion (max 5 pending at once; a dedup_key you choose to name the underlying idea prevents re-proposing the same thing, and once the user dismisses it, it will never be queued again for that dedup_key). Use this whenever the automation was YOUR idea (e.g. "you seem to check X every morning, want a daily brief?"), not something the user explicitly asked to schedule. After calling this, tell the user what you are proposing in your own reply and ask them to confirm; when they agree call accept_suggested_job, when they decline call dismiss_suggested_job.',
  input: z.object({
    blueprintId: z.string().describe('Blueprint id from list_automation_blueprints'),
    params: blueprintParams.optional(),
    dedupKey: z
      .string()
      .describe(
        'Stable key naming the underlying automation idea, e.g. "morning-brief" or "important-mail-watch:invoicing". Reuse the SAME key for what is conceptually the same suggestion across turns — do not vary it per call.',
      ),
  }),
  async handler(args) {
    const { blueprintId, dedupKey } = args;
    if (!blueprintId) return err('blueprintId is required');
    if (!dedupKey.trim()) return err('dedupKey is required');
    const blueprint = getBlueprint(blueprintId);
    if (!blueprint) return err(`unknown blueprintId "${blueprintId}". Call list_automation_blueprints for valid ids.`);

    const resolved = resolveBlueprintSchedule(blueprint, args.params ?? {});
    if (!resolved.ok) return err(resolved.error);

    const suggestionId = newId('sug');
    const r = routing();
    writeMessageOut({
      id: newId('sys'),
      kind: 'system',
      content: JSON.stringify({
        action: 'propose_suggested_job',
        suggestionId,
        blueprintId,
        prompt: resolved.prompt,
        recurrence: resolved.recurrence,
        dedupKey: dedupKey.trim(),
        platformId: r.platform_id,
        channelType: r.channel_type,
        threadId: r.thread_id,
      }),
    });

    log(`suggest_automation: ${blueprintId} -> ${suggestionId} (dedupKey: ${dedupKey})`);
    return ok(
      `Suggestion queued (id: ${suggestionId}). It will be dropped silently if 5 suggestions are already pending or if this dedupKey was already proposed or dismissed before — check list_suggested_jobs if you need to confirm it landed. Now tell the user what you're proposing and ask for confirmation.`,
    );
  },
});

export const listSuggestedJobs = defineTool({
  name: 'list_suggested_jobs',
  description:
    'List suggested automations for this session (proposed via suggest_automation), optionally filtered by status.',
  input: z.object({
    status: z.string().optional().describe('Filter by status: pending, accepted, or dismissed (default: all)'),
  }),
  async handler({ status }) {
    let rows: SuggestedJobRow[];
    try {
      rows = withInboundDbSnapshot((db) => {
        if (status) {
          return db
            .prepare(
              'SELECT id, blueprint_id, prompt, recurrence, status, created_at FROM suggested_jobs WHERE status = ? ORDER BY created_at ASC',
            )
            .all(status) as SuggestedJobRow[];
        }
        return db
          .prepare(
            'SELECT id, blueprint_id, prompt, recurrence, status, created_at FROM suggested_jobs ORDER BY created_at ASC',
          )
          .all() as SuggestedJobRow[];
      });
    } catch {
      return ok('No suggested jobs found.');
    }

    if (rows.length === 0) return ok('No suggested jobs found.');
    const lines = rows.map(
      (r) =>
        `- ${r.id} [${r.status}]${r.blueprint_id ? ` (${r.blueprint_id})` : ''} recur=${r.recurrence} → ${r.prompt.slice(0, 80)}`,
    );
    return ok(lines.join('\n'));
  },
});

export const acceptSuggestedJob = defineTool({
  name: 'accept_suggested_job',
  description:
    'Accept a pending suggested automation (from suggest_automation / list_suggested_jobs) and turn it into a live scheduled task.',
  input: z.object({
    suggestionId: z.string().describe('Suggestion id to accept'),
  }),
  async handler({ suggestionId }) {
    if (!suggestionId) return err('suggestionId is required');

    writeMessageOut({
      id: newId('sys'),
      kind: 'system',
      content: JSON.stringify({ action: 'accept_suggested_job', suggestionId }),
    });

    log(`accept_suggested_job: ${suggestionId}`);
    return ok(`Suggested job acceptance requested: ${suggestionId}`);
  },
});

export const dismissSuggestedJob = defineTool({
  name: 'dismiss_suggested_job',
  description:
    'Dismiss a pending suggested automation (from suggest_automation / list_suggested_jobs). Dismissed suggestions are never re-proposed for the same dedup_key.',
  input: z.object({
    suggestionId: z.string().describe('Suggestion id to dismiss'),
  }),
  async handler({ suggestionId }) {
    if (!suggestionId) return err('suggestionId is required');

    writeMessageOut({
      id: newId('sys'),
      kind: 'system',
      content: JSON.stringify({ action: 'dismiss_suggested_job', suggestionId }),
    });

    log(`dismiss_suggested_job: ${suggestionId}`);
    return ok(`Suggested job dismissal requested: ${suggestionId}`);
  },
});

registerModuleTools('scheduling', 'scheduling', [
  scheduleTask,
  listTasks,
  updateTask,
  cancelTask,
  pauseTask,
  resumeTask,
  listAutomationBlueprints,
  scheduleFromBlueprint,
  suggestAutomation,
  listSuggestedJobs,
  acceptSuggestedJob,
  dismissSuggestedJob,
]);
