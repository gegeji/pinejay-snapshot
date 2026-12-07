import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { screenNewMailAsNormal } from './__tests__/screened-mail.js';

import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { applyMigrations } from '../feeds/migrations/index.js';
import { createEmitEmailDigestAction, type EmitEmailDigestDeps } from './delivery-handler.js';
import { bindEmailHostAPI, runEmailDigest } from './digest.js';
import { insertEmailItems, selectEmailsByIds } from './queries.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { emailHost } from './host-context.js';

emailHost.set(hostInstall);

const DIGEST_CHANNEL = 'email-digest';

function setup(n: number): Database.Database {
  const db = new Database(':memory:');
  applyMigrations(db);
  screenNewMailAsNormal(db);
  insertEmailItems(
    db,
    Array.from({ length: n }, (_, i) => ({
      account: 'test',
      account_label: 'test',
      message_id: `m-${i}`,
      from_email: 'team@example.com',
      subject: `Account confirmation ${i}`,
      body: 'If you registered, confirm your email. No deadline is specified.',
      received_at: '2026-10-05T00:00:00Z',
      fetched_at: '2026-10-05T00:10:00Z',
    })),
  );
  return db;
}

const displayed = (email_id: number) => ({
  email_id,
  status: 'displayed' as const,
  category: 'action' as const,
  title: `账号确认 ${email_id}`,
  reason: '关系到账号启用',
  summary: '邮件要求确认注册邮箱。',
  action: '如果是你发起的注册，请回到原邮件确认。',
  deadline: null,
  evidence: [
    { field: 'summary' as const, quote: 'confirm your email' },
    { field: 'action' as const, quote: 'If you registered' },
  ],
});

const payload = (ids: number[], channel = DIGEST_CHANNEL) => ({
  logical_channel_id: channel,
  content_md: '邮件摘要',
  item_ids: ids,
  summaries: ids.map(displayed),
});

function session(agentGroupId: string) {
  return {
    id: `sess-${agentGroupId}`,
    agent_group_id: agentGroupId,
    messaging_group_id: null,
    thread_id: null,
  };
}

function harness(db: Database.Database, digestChannel: string | null = DIGEST_CHANNEL) {
  const delivery = {
    sendMessage: vi.fn<EmitEmailDigestDeps['sendMessage']>(async () => {}),
    updateMessage: vi.fn<NonNullable<EmitEmailDigestDeps['updateMessage']>>(async () => {}),
    recordEvent: () => {},
    now: () => new Date('2026-10-05T01:30:00Z'),
  };
  const action = createEmitEmailDigestAction({
    db: () => db,
    delivery: () => delivery,
    digestLogicalChannelId: () => digestChannel,
  });
  return { delivery, action };
}

function expectUntouched(db: Database.Database, ids: number[]): void {
  for (const row of selectEmailsByIds(db, ids)) {
    expect(row.disposition).toBeNull();
    expect(row.summarized_at).toBeNull();
  }
  for (const table of [
    'email_digest_operations',
    'email_digest_effects',
    'email_digest_batches',
    'email_digest_readers',
  ])
    expect((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0);
}

async function rejection(promise: Promise<unknown>): Promise<PermanentDeliveryError> {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(PermanentDeliveryError);
  return error as PermanentDeliveryError;
}

describe('emit_email_digest caller authority', () => {
  it('rejects a digest from another agent group without sending or marking any email', async () => {
    const db = setup(2);
    const { delivery, action } = harness(db);
    const error = await rejection(action(payload([1, 2]), session('family_chat'), { messageId: 'out-1' }));
    expect(error.reason).toBe('email-digest-caller-unauthorized');
    expect(error.errorClass).toBe('AuthorizationError');
    expect(delivery.sendMessage).not.toHaveBeenCalled();
    expect(delivery.updateMessage).not.toHaveBeenCalled();
    expectUntouched(db, [1, 2]);
    db.close();
  });

  it('rejects another group even when its ids belong to an open digest window', async () => {
    const db = setup(3);
    await runEmailDigest(db, {
      logicalChannelId: DIGEST_CHANNEL,
      enqueueDigestTask: async () => 'task',
      now: new Date('2026-10-05T01:10:00Z'),
      windowKey: '2026-10-05T09',
    });
    const { delivery, action } = harness(db);
    const error = await rejection(action(payload([1, 2, 3]), session('family_chat'), { messageId: 'out-2' }));
    expect(error.reason).toBe('email-digest-caller-unauthorized');
    expect(delivery.sendMessage).not.toHaveBeenCalled();
    expect((db.prepare('SELECT COUNT(*) AS n FROM email_digest_batches').get() as { n: number }).n).toBe(0);
    expect(selectEmailsByIds(db, [1, 2, 3]).every((row) => row.disposition === null)).toBe(true);
    db.close();
  });

  it('rejects a digest addressed to a channel other than the configured digest channel', async () => {
    const db = setup(1);
    const { delivery, action } = harness(db);
    const error = await rejection(action(payload([1], 'family'), session('feed_intel'), { messageId: 'out-3' }));
    expect(error.reason).toBe('email-digest-channel-unauthorized');
    expect(error.errorClass).toBe('AuthorizationError');
    expect(delivery.sendMessage).not.toHaveBeenCalled();
    expectUntouched(db, [1]);
    db.close();
  });

  it('rejects every digest while no digest channel is configured', async () => {
    const db = setup(1);
    const { delivery, action } = harness(db, null);
    const error = await rejection(action(payload([1]), session('feed_intel'), { messageId: 'out-4' }));
    expect(error.reason).toBe('email-digest-channel-unauthorized');
    expect(delivery.sendMessage).not.toHaveBeenCalled();
    expectUntouched(db, [1]);
    db.close();
  });

  it('delivers the digest agent’s batch to the configured channel and marks emails only after the send', async () => {
    const db = setup(2);
    const { delivery, action } = harness(db);
    delivery.sendMessage.mockRejectedValueOnce(new Error('channel down'));
    await expect(action(payload([1, 2]), session('feed_intel'), { messageId: 'out-5' })).rejects.toThrow(
      'channel down',
    );
    expect(selectEmailsByIds(db, [1, 2]).every((row) => row.summarized_at === null)).toBe(true);
    await action(payload([1, 2]), session('feed_intel'), { messageId: 'out-5' });
    expect(delivery.sendMessage).toHaveBeenCalledTimes(2);
    expect(delivery.sendMessage.mock.calls[1][0]).toBe(DIGEST_CHANNEL);
    expect(selectEmailsByIds(db, [1, 2]).every((row) => row.disposition === 'summarized')).toBe(true);
    db.close();
  });

  it('accepts the scheduled digest turn: the group and channel the host schedules pass its own check', async () => {
    const db = setup(30);
    const scheduled: Array<{ group: string; request: Parameters<HostExtensionAPI<'agent'>['agent']['runTask']>[1] }> =
      [];
    bindEmailHostAPI({
      agent: {
        runTask: (group: string, request: Parameters<HostExtensionAPI<'agent'>['agent']['runTask']>[1]) => {
          scheduled.push({ group, request });
          return { sessionId: 'backend', taskId: request.id, created: true };
        },
      },
    } as unknown as HostExtensionAPI<'agent'>);
    await runEmailDigest(db, {
      logicalChannelId: DIGEST_CHANNEL,
      now: new Date('2026-10-05T01:10:00Z'),
      windowKey: '2026-10-05T09',
    });
    expect(scheduled).toHaveLength(2);
    const { delivery, action } = harness(db);
    for (const [index, { group, request }] of scheduled.entries()) {
      const extra = request.extraContent as { email_ids: number[]; logical_channel_id: string };
      await action(payload(extra.email_ids, extra.logical_channel_id), session(group), {
        messageId: `batch-${index}`,
      });
    }
    expect(delivery.sendMessage).toHaveBeenCalledTimes(1);
    expect(delivery.sendMessage.mock.calls[0][0]).toBe(DIGEST_CHANNEL);
    expect(delivery.sendMessage.mock.calls[0][2]?.items).toHaveLength(30);
    const ids = scheduled.flatMap(({ request }) => (request.extraContent as { email_ids: number[] }).email_ids);
    expect(selectEmailsByIds(db, ids).every((row) => row.disposition === 'summarized')).toBe(true);
    db.close();
  });
});
