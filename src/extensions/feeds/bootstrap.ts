import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { CronExpressionParser } from 'cron-parser';
import fs from 'fs';
import path from 'path';

import { getAgentGroup } from '../../shared/db/agent-groups.js';

const FEED_INTEL_AGENT_GROUP_ID = 'feed_intel';
const FEED_CONFIG_PATH = path.join('groups', FEED_INTEL_AGENT_GROUP_ID, 'feed-config.yaml');

interface FeedCronConfig {
  tier1_cron: string;
  tier2_cron: string;
}

interface FeedTask {
  id: string;
  recurrence: string;
  kind: 'hourly_score' | 'daily_assemble';
}

const FEED_TASK_PROMPTS: Record<FeedTask['kind'], string> = {
  hourly_score: [
    'Run the Tier 1 feed scoring workflow now.',
    'Call read_feed_pending(limit=200).',
    'If it returns items, call read_curation_rules(), optionally call read_score_history(top_n=10), then call write_feed_score once for EVERY returned item.',
    'Score every returned item before ending the turn — do not stop after scoring only a few. Keep calling write_feed_score until every item in the returned batch has a score.',
    'Set actual_topic from article content, never source_category; set event_key for the concrete event, new_fact for a specific development, and evidence_complete only when readable source supports the facts. Reclassify legacy unknown topics.',
    'Use the actual current model identifier in model_used and tier=1.',
    'If there are no pending items, write only <internal>hourly_score empty</internal>.',
  ].join('\n'),
  daily_assemble: [
    'Run the Tier 2 daily feed briefing workflow now.',
    'Use the YYYY-MM-DD date from the Local due time shown in this scheduled task message.',
    'Call read_emitable_briefing_items(date=<that date>).',
    'If silent_reason is non-null, call record_silent_briefing(briefing_date=<that date>, reason=<silent_reason>) and write only <internal>daily_assemble: silent reason=<reason></internal>.',
    'Build an ORDERED list and call emit_daily_briefing once. Set a semantic topic group, headline, substantive summary, and deeper paragraph adding evidence/background/caveats. Match length to the source rather than fixed sentence counts. Keep groups contiguous; array position is the displayed number. Host renders and paginates the content; never shorten it merely to fit one Telegram message.',
    'About eight useful items and two AI items are soft targets, not quotas; occasionally three independently important AI items are appropriate. Cover actual topics rather than source categories. Normally use at most two items from one source. News favors 24 hours, major developments 72 hours, deep reading seven days. Prefer a short useful briefing to filler.',
    'Outline candidates before expanding. Merge sources of one event into one item with source_item_ids containing every selected fragment ID. Inspect seven-day recent_events and revisit only for a concrete new fact. Keep different events in one multi-topic source independently selectable.',
    'Read thin sources with read_feed_item(supplement=true) and follow next_offset; explain supplement failures and evidence limits or omit unsupported candidates. Match depth to evidence rather than a fixed sentence quota.',
    'Never call read_feed_pool_today or read_recent_briefings here — they are audit tools only. Never call emit_daily_briefing with empty items.',
  ].join('\n'),
};

export interface FeedBootstrapResult {
  sessionId: string | null;
  insertedTaskIds: string[];
  skipped?: string;
}

export function bootstrapFeed(api: HostExtensionAPI<'agent' | 'sessions'>): FeedBootstrapResult {
  if (!getAgentGroup(FEED_INTEL_AGENT_GROUP_ID))
    return { sessionId: null, insertedTaskIds: [], skipped: 'feed_intel agent group not provisioned yet' };
  const config = loadFeedCronConfig();
  const tasks: FeedTask[] = [
    { id: 'feed_intel.hourly_score', recurrence: config.tier1_cron, kind: 'hourly_score' },
    { id: 'feed_intel.daily_assemble', recurrence: config.tier2_cron, kind: 'daily_assemble' },
  ];
  const { sessionId } = api.sessions.resolve(FEED_INTEL_AGENT_GROUP_ID, { kind: 'backend' });
  const insertedTaskIds: string[] = [];
  for (const task of tasks) {
    const rows = api.sessions.query.listTasks(FEED_INTEL_AGENT_GROUP_ID, sessionId, { seriesOrId: task.id });
    for (const row of rows) {
      if (row.id === task.id || ['pending', 'paused', 'processing'].includes(row.status))
        api.agent.reviseTask(FEED_INTEL_AGENT_GROUP_ID, sessionId, row.id, feedTaskContent(task), {
          expectedContent: row.content,
        });
    }
    const run = api.agent.runTask(FEED_INTEL_AGENT_GROUP_ID, {
      session: { kind: 'backend' },
      id: task.id,
      prompt: FEED_TASK_PROMPTS[task.kind],
      processAfter: CronExpressionParser.parse(task.recurrence, {
        tz: api.settings.get('TZ') || Intl.DateTimeFormat().resolvedOptions().timeZone,
      })
        .next()
        .toISOString()!,
      recurrence: task.recurrence,
      suppressResultText: true,
      extraContent: { kind: task.kind },
      dedupe: 'live-series',
    });
    if (run.created) insertedTaskIds.push(task.id);
  }
  return { sessionId, insertedTaskIds };
}
function feedTaskContent(task: FeedTask): string {
  return JSON.stringify({
    kind: task.kind,
    prompt: FEED_TASK_PROMPTS[task.kind],
    script: null,
    suppress_result_text: true,
  });
}

function loadFeedCronConfig(): FeedCronConfig {
  const raw = fs.readFileSync(path.resolve(FEED_CONFIG_PATH), 'utf8');
  return {
    tier1_cron: readTopLevelString(raw, 'tier1_cron'),
    tier2_cron: readTopLevelString(raw, 'tier2_cron'),
  };
}

function readTopLevelString(raw: string, field: keyof FeedCronConfig): string {
  for (const line of raw.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+):\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (!match || match[1] !== field) continue;

    const value = unquoteYamlString(match[2].trim());
    if (!value) throw new Error(`feed-config.yaml field ${field} must be a non-empty string`);
    if (/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/i.test(value)) {
      throw new Error(`feed-config.yaml field ${field} must be a string cron expression`);
    }
    return value;
  }
  throw new Error(`feed-config.yaml missing required field ${field}`);
}

function unquoteYamlString(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"');
  }
  return value;
}
