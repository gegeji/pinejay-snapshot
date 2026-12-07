import type { ChronicleHostCapabilities } from './host.js';
import { getDb } from '../../shared/db/connection.js';
import { getLogicalChannel } from '../../shared/db/logical-channels.js';
import { getMessagingGroupByPlatform } from '../../shared/db/messaging-groups.js';
import { chronicleHost } from './host.js';
import {
  CHRONICLE_COMPILER_PROMPT,
  LEGACY_CHRONICLE_COMPILER_PROMPT,
  CHRONICLE_COMPILER_RECURRENCE,
} from './compiler.js';

const CHRONICLE_CHANNEL_ID = 'chronicle';
const CHRONICLE_AGENT_GROUP_ID = 'chronicle_agent';

interface LogicalBindingRow {
  channel_type: string;
  platform_id: string;
  thread_id: string | null;
}

const RETIRED_CHRONICLE_TASK_IDS = ['chronicle-clarification-summary-daily', 'chronicle-compiler-2h'] as const;
const LEGACY_COMPILER_SERIES_ID = /^task-\d+-[a-z0-9]+$/;

const RETIRED_CHRONICLE_SERIES_IDS = ['chronicle-weekly-review'] as const;

export interface ChronicleBootstrapResult {
  sessionId: string | null;
  retiredSeries: Array<{ seriesId: string; rows: number }>;
  skipped?: string;
}

function skipBootstrap(reason: string): ChronicleBootstrapResult {
  return { sessionId: null, retiredSeries: [], skipped: reason };
}

export function bootstrapChronicle(): ChronicleBootstrapResult {
  const channel = getLogicalChannel(CHRONICLE_CHANNEL_ID);
  if (!channel) return skipBootstrap('chronicle logical channel not found (not wired yet)');
  if (channel.agent_group_id !== CHRONICLE_AGENT_GROUP_ID) {
    throw new Error(`chronicle logical channel must be owned by ${CHRONICLE_AGENT_GROUP_ID}`);
  }

  const binding = getPrimaryBinding();
  if (!binding) return skipBootstrap('chronicle logical channel has no binding (not wired yet)');
  const messagingGroup = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
  if (!messagingGroup) {
    return skipBootstrap(
      `no messaging group for chronicle binding ${binding.channel_type}/${binding.platform_id} (not wired yet)`,
    );
  }

  const host = chronicleHost();
  const { sessionId } = host.sessions.resolve(CHRONICLE_AGENT_GROUP_ID, {
    kind: 'logical-channel',
    logicalChannelId: CHRONICLE_CHANNEL_ID,
    messagingGroupId: messagingGroup.id,
    threadId: binding.thread_id,
  });

  host.sessions.refreshRouting(CHRONICLE_AGENT_GROUP_ID, sessionId);

  for (const retiredId of RETIRED_CHRONICLE_TASK_IDS) {
    host.agent.cancelTask(CHRONICLE_AGENT_GROUP_ID, sessionId, retiredId);
  }
  retireLegacyCompilerSeries(host, sessionId);
  const retiredSeries: Array<{ seriesId: string; rows: number }> = [];
  for (const seriesId of RETIRED_CHRONICLE_SERIES_IDS) {
    const rows = host.agent.retireTaskSeries(CHRONICLE_AGENT_GROUP_ID, sessionId, seriesId);
    if (rows > 0) retiredSeries.push({ seriesId, rows });
  }
  return { sessionId, retiredSeries };
}

function retireLegacyCompilerSeries(host: ChronicleHostCapabilities, sessionId: string): void {
  const rows = host.sessions.query.listTasks(CHRONICLE_AGENT_GROUP_ID, sessionId, {
    recurrence: CHRONICLE_COMPILER_RECURRENCE,
    hasSeries: true,
  });

  const legacySeriesIds = new Set<string>();
  for (const row of rows) {
    if (!row.seriesId || !LEGACY_COMPILER_SERIES_ID.test(row.seriesId)) continue;
    try {
      const content = JSON.parse(row.content) as Record<string, unknown>;
      if (content.prompt !== CHRONICLE_COMPILER_PROMPT && content.prompt !== LEGACY_CHRONICLE_COMPILER_PROMPT) continue;
      legacySeriesIds.add(row.seriesId);
    } catch {}
  }

  for (const seriesId of legacySeriesIds) host.agent.retireTaskSeries(CHRONICLE_AGENT_GROUP_ID, sessionId, seriesId);
}

function getPrimaryBinding(): LogicalBindingRow | null {
  const row = getDb()
    .prepare(
      `SELECT channel_type, platform_id, thread_id
         FROM logical_channel_bindings
        WHERE logical_channel_id = ?
        ORDER BY CASE role WHEN 'primary' THEN 0 ELSE 1 END, created_at ASC
        LIMIT 1`,
    )
    .get(CHRONICLE_CHANNEL_ID) as LogicalBindingRow | undefined;

  return row ?? null;
}

export interface ChronicleRouting {
  sessionId: string;
  platformId: string;
  channelType: string;
  threadId: string | null;
}

export function resolveChronicleRouting(): ChronicleRouting | null {
  const channel = getLogicalChannel(CHRONICLE_CHANNEL_ID);
  if (!channel || channel.agent_group_id !== CHRONICLE_AGENT_GROUP_ID) return null;
  const binding = getPrimaryBinding();
  if (!binding) return null;
  const messagingGroup = getMessagingGroupByPlatform(binding.channel_type, binding.platform_id);
  if (!messagingGroup) return null;
  const { sessionId } = chronicleHost().sessions.resolve(CHRONICLE_AGENT_GROUP_ID, {
    kind: 'logical-channel',
    logicalChannelId: CHRONICLE_CHANNEL_ID,
    messagingGroupId: messagingGroup.id,
    threadId: binding.thread_id,
  });
  return {
    sessionId,
    platformId: binding.platform_id,
    channelType: binding.channel_type,
    threadId: binding.thread_id,
  };
}
