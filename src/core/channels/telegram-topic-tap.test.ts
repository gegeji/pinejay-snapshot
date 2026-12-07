import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { createAgentGroup, getAgentGroup } from '../../shared/db/agent-groups.js';
import {
  createLogicalChannel,
  createLogicalChannelBinding,
  getLogicalChannel,
} from '../../shared/db/logical-channels.js';
import { getTopicTitle } from '../../shared/db/telegram-topic-titles.js';
import { captureForumTopicTitle, installForumTopicTap } from './telegram-topic-tap.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const TS = '2026-06-27T00:00:00.000Z';

beforeEach(() => {
  initMigratedTestDb();
});
afterEach(() => closeDb());

describe('captureForumTopicTitle', () => {
  it('stores a forum_topic_created title keyed by thread_id', () => {
    captureForumTopicTitle({ message: { chat: { id: -100 }, message_id: 9, forum_topic_created: { name: '三体' } } });
    expect(getTopicTitle('telegram:-100:9')).toBe('三体');
  });

  it('updates on forum_topic_edited (rename), keyed by message_thread_id', () => {
    captureForumTopicTitle({ message: { chat: { id: -100 }, message_id: 9, forum_topic_created: { name: '旧名' } } });
    captureForumTopicTitle({
      message: { chat: { id: -100 }, message_thread_id: 9, forum_topic_edited: { name: '新名' } },
    });
    expect(getTopicTitle('telegram:-100:9')).toBe('新名');
  });

  it('ignores ordinary messages (no topic create/edit)', () => {
    captureForumTopicTitle({ message: { chat: { id: -100 }, message_thread_id: 9, text: 'hello' } });
    expect(getTopicTitle('telegram:-100:9')).toBeUndefined();
  });

  it('renames an existing logical channel + in-sync agent group on edit', () => {
    createAgentGroup({ id: 'qa_t9', name: 'QA: Topic 9', folder: 'qa_t9', created_at: TS });
    createLogicalChannel({ id: 'qa_t9', name: 'QA: Topic 9', kind: 'front', agent_group_id: 'qa_t9', created_at: TS });
    createLogicalChannelBinding({
      id: 'bind-1',
      logical_channel_id: 'qa_t9',
      channel_type: 'telegram',
      platform_id: 'telegram:-100',
      thread_id: 'telegram:-100:9',
      role: 'primary',
      created_at: TS,
    });

    captureForumTopicTitle({
      message: { chat: { id: -100 }, message_thread_id: 9, forum_topic_edited: { name: '越南语入门' } },
    });

    expect(getLogicalChannel('qa_t9')?.name).toBe('越南语入门');
    expect(getAgentGroup('qa_t9')?.name).toBe('越南语入门');
    expect(getTopicTitle('telegram:-100:9')).toBe('越南语入门');
  });
});

function settle(tasks: unknown): Promise<PromiseSettledResult<unknown>[]> {
  return Promise.allSettled(tasks as Iterable<unknown>);
}

describe('installForumTopicTap', () => {
  it('returns the adapter task array so the polling loop can settle it', async () => {
    const adapterTask = Promise.resolve('handled');
    const adapter = { processUpdate: (_update: unknown): unknown => [adapterTask] };
    installForumTopicTap(adapter);

    const returned = adapter.processUpdate({ update_id: 1, callback_query: { id: 'q', data: 'rr:x' } });

    expect(Array.isArray(returned)).toBe(true);
    const results = await settle(returned);
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    expect((returned as unknown[])[0]).toBe(adapterTask);
  });

  it('wraps processUpdate so raw updates are captured, then calls through', async () => {
    const seen: unknown[] = [];
    const adapter = { processUpdate: (u: unknown): unknown => seen.push(u) };
    installForumTopicTap(adapter);
    await settle(
      adapter.processUpdate({
        message: { chat: { id: -7 }, message_id: 3, forum_topic_created: { name: '汽车科普' } },
      }),
    );
    expect(seen).toHaveLength(1);
    expect(getTopicTitle('telegram:-7:3')).toBe('汽车科普');
  });

  it('processes the update immediately but defers title writes until host ready', async () => {
    const seen: unknown[] = [];
    let releaseReady: ((ready: boolean) => void) | undefined;
    const adapter = { processUpdate: (u: unknown): unknown => seen.push(u) };
    installForumTopicTap(
      adapter,
      () =>
        new Promise<boolean>((resolve) => {
          releaseReady = resolve;
        }),
    );

    const work = adapter.processUpdate({
      message: { chat: { id: -8 }, message_id: 4, forum_topic_created: { name: '启动后标题' } },
    });
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(getTopicTitle('telegram:-8:4')).toBeUndefined();

    releaseReady!(true);
    await settle(work);
    expect(getTopicTitle('telegram:-8:4')).toBe('启动后标题');
  });

  it('drops title writes when shutdown wins readiness', async () => {
    const adapter = { processUpdate: (_update: unknown): unknown => undefined };
    installForumTopicTap(adapter, async () => false);

    await settle(
      adapter.processUpdate({
        message: { chat: { id: -9 }, message_id: 5, forum_topic_created: { name: '不应写入' } },
      }),
    );
    expect(getTopicTitle('telegram:-9:5')).toBeUndefined();
  });
});
