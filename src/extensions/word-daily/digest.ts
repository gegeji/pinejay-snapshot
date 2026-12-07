import type { HostExtensionEvent } from '../../shared/contracts/host-extension.js';
import type { HostMessageCapabilities, HostSessionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { log } from '../../shared/log.js';
import { formatWordDaily, type FormattedItem } from './format.js';
import { sampleWordDaily, type WordPool } from './sample.js';
import type { WordDailySettings } from './settings.js';
import { lastQueuedAtByKey, recordBatch } from './store.js';
import { resolveWordDailyTarget, type WordDailyTargetFailure } from './target.js';
import { fetchTatoebaExample, readTatoebaCache, writeTatoebaCache, type FetchImpl } from './tatoeba.js';

export interface WordDailyHost {
  messages: Pick<HostMessageCapabilities, 'send' | 'queued'>;
  sessions: Pick<HostSessionCapabilities, 'resolve'>;
}

export interface RunWordDailyDeps {
  now: Date;
  date: string;
  settings: WordDailySettings;
  host: WordDailyHost;
  recordEvent: (event: HostExtensionEvent) => void;
  tatoebaCachePath: string;
  legacyTatoebaCachePath?: string;
  loadPool: () => WordPool;
  fetchImpl?: FetchImpl;
}

export type RunWordDailyResult =
  | { status: 'queued'; itemCount: number; messageIds: string[] }
  | { status: 'empty' }
  | { status: 'target-unavailable'; reason: WordDailyTargetFailure };

export function wordDailyMessageId(date: string, ordinal: number): string {
  return `word-daily:${date}:${ordinal}`;
}

export async function runWordDaily(deps: RunWordDailyDeps): Promise<RunWordDailyResult> {
  const { now, date, settings, host } = deps;

  const resolved = resolveWordDailyTarget(settings.targetChannelId, host.sessions);
  if (!resolved.ok) {
    deps.recordEvent({
      severity: 'warn',
      summary: `Daily vocabulary target channel ${settings.targetChannelId} is unavailable`,
      detail: {
        kind: 'word-daily.target-unavailable',
        date,
        targetChannelId: settings.targetChannelId,
        reason: resolved.reason,
      },
    });
    return { status: 'target-unavailable', reason: resolved.reason };
  }
  const { target } = resolved;

  const pool = deps.loadPool();
  const items = sampleWordDaily(pool, {
    count: settings.count,
    aiMax: settings.aiMax,
    lastPushedAt: lastQueuedAtByKey(),
    seed: date,
  });
  if (items.length === 0) {
    log.info('word-daily: no items to push (empty pool)');
    return { status: 'empty' };
  }

  const cache = readTatoebaCache(deps.tatoebaCachePath, deps.legacyTatoebaCachePath);
  const formatted: FormattedItem[] = [];
  for (const item of items) {
    let example = item.context;
    let exampleSource = item.contextSource;
    if (!example) {
      const sentence = await fetchTatoebaExample(item.headword, cache, now, deps.fetchImpl);
      if (sentence) {
        example = sentence;
        exampleSource = 'Tatoeba';
      }
    }
    formatted.push({ ...item, example, exampleSource });
  }
  writeTatoebaCache(deps.tatoebaCachePath, cache);

  const messages = formatWordDaily(formatted, { date });
  const messageIds = messages.map((_, index) => wordDailyMessageId(date, index + 1));
  messages.forEach((text, index) => {
    const id = messageIds[index];
    if (host.messages.queued(target.agentGroupId, target.sessionId, id)) return;
    host.messages.send(target.agentGroupId, target.sessionId, {
      id,
      kind: 'chat',
      platformId: target.route.platformId,
      channelType: target.route.channelType,
      threadId: target.route.threadId,
      content: JSON.stringify({ text }),
    });
  });

  recordBatch({
    date,
    targetChannelId: settings.targetChannelId,
    agentGroupId: target.agentGroupId,
    sessionId: target.sessionId,
    messageIds,
    queuedAt: now.toISOString(),
    items: items.map((item) => ({ key: item.key, source: item.source })),
  });
  deps.recordEvent({
    severity: 'info',
    summary: 'Daily vocabulary queued',
    agentGroupId: target.agentGroupId,
    sessionId: target.sessionId,
    detail: {
      kind: 'word-daily.queued',
      date,
      targetChannelId: settings.targetChannelId,
      itemCount: items.length,
      messageIds,
    },
  });
  return { status: 'queued', itemCount: items.length, messageIds };
}
