import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getWritableDb, _resetConnectionForTest } from './db/connection.js';
import { openMigratedChronicleDb } from './db/test-support.js';
import { _resetForTest as _resetWriterForTest } from './chronicle-writer.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { chronicleConfig } from './host.js';

vi.mock('./bootstrap.js', () => ({
  resolveChronicleRouting: vi.fn(() => null),
}));

import { plainNoticeText } from '../../shared/notifications/plain-notice.js';
import { assertReadable } from '../../shared/notifications/readability.js';
import { resolveChronicleRouting } from './bootstrap.js';
import {
  runClarificationSurfacer as runClarificationSurfacerImpl,
  composeDigestMessage,
  buildIdemKey,
  buildClarificationOperationId,
  localDateHour,
  shouldRunEveningPass,
  startClarificationSurfacer,
  stopClarificationSurfacer,
} from './clarification-surfacer.js';
import type { ClarificationDeliveryOperation } from './clarification-delivery-ledger.js';
import type { ClarificationSurfacerDeps } from './clarification-surfacer.js';

let testDir: string;

beforeEach(() => {
  chronicleConfig.set({ install: hostInstall, settings: hostExtensionSettings });
  testDir = mkdtempSync(path.join(tmpdir(), 'clarif-surfacer-'));
  const dbPath = path.join(testDir, 'chronicle.db');
  openMigratedChronicleDb(dbPath);
});

afterEach(() => {
  _resetWriterForTest();
  _resetConnectionForTest();
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
});

interface SeedRequest {
  id: number;
  question: string;
  risk_level?: string;
  status?: string;
  request_type?: string;
  related_entity_ids?: string;
  next_ask_after?: string | null;
  created_at?: string;
  asked_count?: number;
}

function seedRequest(r: SeedRequest): void {
  getWritableDb()
    .prepare(
      `INSERT INTO clarification_requests
         (id, request_type, risk_level, question, source_fragment_ids,
          related_entity_ids, status, next_ask_after, created_at, asked_count)
       VALUES (@id, @request_type, @risk_level, @question, '[]',
               @related_entity_ids, @status, @next_ask_after, @created_at, @asked_count)`,
    )
    .run({
      id: r.id,
      request_type: r.request_type ?? 'entity_merge',
      risk_level: r.risk_level ?? 'medium',
      question: r.question,
      related_entity_ids: r.related_entity_ids ?? '[]',
      status: r.status ?? 'open',
      next_ask_after: r.next_ask_after ?? null,
      created_at: r.created_at ?? '2026-06-01T00:00:00Z',
      asked_count: r.asked_count ?? 0,
    });
}

function rowById(id: number): {
  status: string;
  next_ask_after: string | null;
  asked_count: number;
  last_asked_at: string | null;
} {
  return getWritableDb()
    .prepare(`SELECT status, next_ask_after, asked_count, last_asked_at FROM clarification_requests WHERE id = $id`)
    .get({ id }) as {
    status: string;
    next_ask_after: string | null;
    asked_count: number;
    last_asked_at: string | null;
  };
}

function makeFakeEnqueue(): {
  fn: (operation: ClarificationDeliveryOperation) => void;
  calls: Array<{ text: string; idemKey: string; sessionId: string; route: ClarificationDeliveryOperation['route'] }>;
} {
  const calls: Array<{
    text: string;
    idemKey: string;
    sessionId: string;
    route: ClarificationDeliveryOperation['route'];
  }> = [];
  return {
    calls,
    fn: (operation) => {
      calls.push({
        text: operation.messageText,
        idemKey: operation.outboundMessageId,
        sessionId: operation.sessionId,
        route: operation.route,
      });
    },
  };
}

const TEST_ROUTE = { platformId: 'telegram:test', channelType: 'telegram', threadId: null };

function runClarificationSurfacer(
  deps: Omit<ClarificationSurfacerDeps, 'sessionId' | 'route'> &
    Partial<Pick<ClarificationSurfacerDeps, 'sessionId' | 'route'>>,
) {
  return runClarificationSurfacerImpl({
    sessionId: 'clarification-test-session',
    route: TEST_ROUTE,
    cancelOutbound: () => true,
    ...deps,
  });
}

describe('composeDigestMessage', () => {
  it('composes from the question text and leaks no ids/jargon', () => {
    const msg = composeDigestMessage([
      { id: 9001, question: '「阿公」和「示例午」是同一个人吗？' },
      { id: 9002, question: '「示例理工大学」这个地方对你重要吗？' },
    ]);
    expect(msg).toContain('阿公');
    expect(msg).toContain('示例理工大学');
    expect(msg).not.toMatch(/\b(9001|9002|id|clarification|request)\b/i);
  });

  it('opens with a bold line, numbers several questions and reads as plain words', () => {
    const one = composeDigestMessage([{ id: 1, question: '「阿公」是同一个人吗？' }]);
    expect(plainNoticeText(one)).toBe('有件事想跟你确认一下\n「阿公」是同一个人吗？');
    expect(one.startsWith('\u0002有件事想跟你确认一下\u0003\n')).toBe(true);
    const many = composeDigestMessage([
      { id: 1, question: '「阿公」是同一个人吗？' },
      { id: 2, question: '这个地方对你重要吗？' },
    ]);
    expect(plainNoticeText(many)).toBe('有几件事想跟你确认一下\n1. 「阿公」是同一个人吗？\n2. 这个地方对你重要吗？');
    assertReadable(plainNoticeText(many), { maxLength: 300 });
  });

  it('returns empty string for no rows', () => {
    expect(composeDigestMessage([])).toBe('');
  });
});

describe('buildIdemKey', () => {
  it('is stable for the same ids and date regardless of order', () => {
    const a = buildIdemKey([9002, 9001], '2026-06-04T20:00:00Z');
    const b = buildIdemKey([9001, 9002], '2026-06-04T08:00:00Z');
    expect(a).toBe(b);
  });

  it('differs across days and across id sets', () => {
    expect(buildIdemKey([9001], '2026-06-04T00:00:00Z')).not.toBe(buildIdemKey([9001], '2026-06-05T00:00:00Z'));
    expect(buildIdemKey([9001], '2026-06-04T00:00:00Z')).not.toBe(buildIdemKey([9001, 9002], '2026-06-04T00:00:00Z'));
  });
});

describe('runClarificationSurfacer', () => {
  const NOW = '2026-06-04T12:00:00Z';

  it('composes from question text, enqueues once with a deterministic idemKey', async () => {
    seedRequest({ id: 9001, question: '「阿公」和「示例午」是同一个人吗？' });
    seedRequest({ id: 9002, question: '「示例理工大学」这个地方对你重要吗？', created_at: '2026-06-02T00:00:00Z' });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    expect(res.surfaced).toBe(2);
    expect(res.requestIds).toEqual([9001, 9002]);

    expect(enqueue.calls).toHaveLength(1);
    const call = enqueue.calls[0];
    expect(call.text).toContain('阿公');
    expect(call.text).toContain('示例理工大学');
    expect(call.text).not.toMatch(/\b(9001|9002|id)\b/i);
    expect(call.idemKey).toBe(buildClarificationOperationId([9001, 9002], NOW, call.text, 'evening'));
  });

  it('leaves a queued request open until an actual delivered receipt arrives', async () => {
    seedRequest({ id: 9001, question: '问题一' });

    const enqueue = makeFakeEnqueue();
    await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    const row = rowById(9001);
    expect(row.status).toBe('open');
    expect(row.asked_count).toBe(0);
    expect(row.next_ask_after).toBeNull();
  });

  it('uses the actual delivered timestamp to mark asked and schedule the next ask', async () => {
    seedRequest({ id: 9001, question: '问题一' });
    const enqueue = makeFakeEnqueue();
    const route = { platformId: 'telegram:1', channelType: 'telegram', threadId: null };
    await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW, sessionId: 'session-1', route });
    const operationId = enqueue.calls[0].idemKey;

    await runClarificationSurfacer({
      enqueueOutbound: enqueue.fn,
      nowIso: '2026-06-04T13:00:00Z',
      sessionId: 'session-1',
      route,
      readDeliveryReceipts: () => [
        { operationId, outboundMessageId: operationId, status: 'delivered', deliveredAt: '2026-06-04T12:34:56Z' },
      ],
    });

    expect(rowById(9001)).toMatchObject({
      status: 'asked',
      asked_count: 1,
      last_asked_at: '2026-06-04T12:34:56Z',
      next_ask_after: '2026-06-11T12:34:56Z',
    });
  });

  it('accepts a millisecond clock and receipt, storing whole-second timestamps', async () => {
    seedRequest({ id: 9001, question: '问题一', risk_level: 'high' });
    const enqueue = makeFakeEnqueue();
    await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: '2026-06-04T12:00:00.035Z', mode: 'high' });
    const operationId = enqueue.calls[0].idemKey;
    expect(
      getWritableDb()
        .prepare('SELECT state, created_at FROM clarification_delivery_ledger WHERE operation_id = ?')
        .all(operationId),
    ).toEqual([{ state: 'queued', created_at: '2026-06-04T12:00:00Z' }]);

    await runClarificationSurfacer({
      enqueueOutbound: enqueue.fn,
      nowIso: '2026-06-04T13:00:00.999Z',
      mode: 'high',
      readDeliveryReceipts: () => [
        { operationId, outboundMessageId: operationId, status: 'delivered', deliveredAt: '2026-06-04T12:34:56.789Z' },
      ],
    });

    expect(rowById(9001)).toMatchObject({
      status: 'asked',
      asked_count: 1,
      last_asked_at: '2026-06-04T12:34:56Z',
      next_ask_after: '2026-06-11T12:34:56Z',
    });
  });

  it('requeues a persisted undelivered operation with the same id after restart', async () => {
    seedRequest({ id: 9001, question: '问题一' });
    const enqueue = makeFakeEnqueue();
    const deps = {
      enqueueOutbound: enqueue.fn,
      nowIso: NOW,
      sessionId: 'session-1',
      route: { platformId: 'telegram:1', channelType: 'telegram', threadId: null },
    };
    await runClarificationSurfacer(deps);
    await runClarificationSurfacer({
      ...deps,
      route: { platformId: 'telegram:changed', channelType: 'telegram', threadId: 'changed-thread' },
    });

    expect(enqueue.calls).toHaveLength(2);
    expect(enqueue.calls[1].idemKey).toBe(enqueue.calls[0].idemKey);
    expect(enqueue.calls[1]).toMatchObject({
      sessionId: 'session-1',
      route: { platformId: 'telegram:1', channelType: 'telegram', threadId: null },
    });
    expect(rowById(9001)).toMatchObject({ status: 'open', asked_count: 0 });
  });

  it('does not requeue retrying delivery rows, but confirms them if they later deliver', async () => {
    seedRequest({ id: 9001, question: '问题一' });
    const enqueue = makeFakeEnqueue();
    const deps = {
      enqueueOutbound: enqueue.fn,
      nowIso: NOW,
      sessionId: 'session-1',
      route: { platformId: 'telegram:1', channelType: 'telegram', threadId: null },
    };
    await runClarificationSurfacer(deps);
    const operationId = enqueue.calls[0].idemKey;

    await runClarificationSurfacer({
      ...deps,
      readDeliveryReceipts: () => [
        { operationId, outboundMessageId: operationId, status: 'retrying', deliveredAt: null },
      ],
    });
    expect(enqueue.calls).toHaveLength(1);
    expect(rowById(9001)).toMatchObject({ status: 'open', asked_count: 0 });

    await runClarificationSurfacer({
      ...deps,
      readDeliveryReceipts: () => [
        { operationId, outboundMessageId: operationId, status: 'delivered', deliveredAt: '2026-06-04T12:34:56Z' },
      ],
    });
    expect(rowById(9001)).toMatchObject({ status: 'asked', asked_count: 1 });
  });

  it.each(['person_name', 'person_merge'])(
    'surfaces due high-risk %s requests through the same receipt path',
    async (requestType) => {
      seedRequest({ id: 9001, question: '这个人名是否正确？', risk_level: 'high', request_type: requestType });
      const enqueue = makeFakeEnqueue();
      const res = await runClarificationSurfacer({
        enqueueOutbound: enqueue.fn,
        nowIso: NOW,
        sessionId: 'session-1',
        route: { platformId: 'telegram:1', channelType: 'telegram', threadId: null },
        mode: 'high',
      });

      expect(res.requestIds).toEqual([9001]);
      expect(enqueue.calls[0].idemKey).toMatch(/^clarif-high:/);
      expect(rowById(9001)).toMatchObject({ status: 'open', asked_count: 0 });
    },
  );

  it('terminally skips a rewritten queued snapshot so the revised request can surface', async () => {
    seedRequest({ id: 9001, question: '旧问题' });
    const enqueue = makeFakeEnqueue();
    const deps = {
      enqueueOutbound: enqueue.fn,
      nowIso: NOW,
      sessionId: 'session-1',
      route: { platformId: 'telegram:1', channelType: 'telegram', threadId: null },
    };
    await runClarificationSurfacer(deps);
    getWritableDb().prepare(`UPDATE clarification_requests SET question = ? WHERE id = ?`).run('新问题', 9001);
    await runClarificationSurfacer(deps);

    expect(enqueue.calls).toHaveLength(2);
    expect(enqueue.calls[1].text).toContain('新问题');
    expect(enqueue.calls[1].idemKey).not.toBe(enqueue.calls[0].idemKey);
  });

  it('reconciles a delivered batch before cancelling stale questions and only marks the unchanged request', async () => {
    seedRequest({ id: 9001, question: '旧问题' });
    seedRequest({ id: 9002, question: '未修改的问题' });
    const enqueue = makeFakeEnqueue();
    await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });
    const operationId = enqueue.calls[0].idemKey;
    getWritableDb().prepare('UPDATE clarification_requests SET question = ? WHERE id = ?').run('新问题', 9001);
    const cancel = vi.fn(() => true);
    await runClarificationSurfacer({
      enqueueOutbound: enqueue.fn,
      nowIso: NOW,
      cancelOutbound: cancel,
      readDeliveryReceipts: () => [
        { operationId, outboundMessageId: operationId, status: 'delivered', deliveredAt: NOW },
      ],
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(rowById(9001).asked_count).toBe(0);
    expect(rowById(9002).asked_count).toBe(1);
    expect(enqueue.calls.at(-1)?.text).toContain('新问题');
    expect(enqueue.calls.at(-1)?.text).not.toContain('未修改的问题');
  });

  it('rebuilds a stale high-risk batch after cancellation without the resolved question', async () => {
    seedRequest({ id: 9001, question: '已解决的问题', risk_level: 'high' });
    seedRequest({ id: 9002, question: '仍待确认的问题', risk_level: 'high' });
    const enqueue = makeFakeEnqueue();
    const deps = { enqueueOutbound: enqueue.fn, nowIso: NOW, mode: 'high' as const };
    await runClarificationSurfacer(deps);
    getWritableDb().prepare("UPDATE clarification_requests SET status = 'resolved' WHERE id = ?").run(9001);
    const cancel = vi.fn(() => true);
    await runClarificationSurfacer({ ...deps, cancelOutbound: cancel });
    expect(cancel).toHaveBeenCalledOnce();
    expect(enqueue.calls).toHaveLength(2);
    expect(enqueue.calls[1].text).toContain('仍待确认的问题');
    expect(enqueue.calls[1].text).not.toContain('已解决的问题');
  });

  it('returns surfaced=0 and does NOT enqueue when nothing is due', async () => {
    seedRequest({ id: 9001, question: '高风险问题', risk_level: 'high' });
    seedRequest({ id: 9002, question: '还没到点的问题', next_ask_after: '2999-01-01T00:00:00Z' });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    expect(res).toEqual({ surfaced: 0 });
    expect(enqueue.calls).toHaveLength(0);
    expect(rowById(9001).status).toBe('open');
    expect(rowById(9002).status).toBe('open');
  });

  it('gives up on a request that has already been asked to the ceiling', async () => {
    seedRequest({ id: 9001, question: '问过三次都没回答的问题', asked_count: 3, status: 'asked' });
    seedRequest({ id: 9002, question: '只问过两次的问题', asked_count: 2, status: 'asked' });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    expect(res.requestIds).toEqual([9002]);
    expect(enqueue.calls[0].text).not.toContain('问过三次');
    expect(rowById(9001).asked_count).toBe(3);
  });

  it('never nudges or marks-asked for a blank question', async () => {
    seedRequest({ id: 9001, question: '   ' });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    expect(res).toEqual({ surfaced: 0 });
    expect(enqueue.calls).toHaveLength(0);
    expect(rowById(9001).status).toBe('open');
    expect(rowById(9001).asked_count).toBe(0);
  });

  it('does not let a blank question consume one of the digest slots', async () => {
    seedRequest({ id: 9001, question: '\n\t ', created_at: '2026-06-01T00:00:00Z' });
    seedRequest({ id: 9002, question: '真正要问的问题', created_at: '2026-06-02T00:00:00Z' });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW, maxQuestions: 1 });

    expect(res.requestIds).toEqual([9002]);
    expect(enqueue.calls[0].text).toContain('真正要问的问题');
    expect(rowById(9001).status).toBe('open');
  });

  it('does not surface a request still inside its adjudication grace window', async () => {
    seedRequest({
      id: 9001,
      question: '这条记录「今天继续在推进索引更新…」看起来像是转述别人的话,是这样吗?',
      request_type: 'source_flag_reclassify',
      next_ask_after: '2026-06-05T00:00:00Z',
    });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    expect(res).toEqual({ surfaced: 0 });
    expect(enqueue.calls).toHaveLength(0);
    expect(rowById(9001).status).toBe('open');
  });

  it('surfaces an un-adjudicated request once its grace window expires (fail-open)', async () => {
    seedRequest({
      id: 9001,
      question: '这条记录「今天继续在推进索引更新…」看起来像是转述别人的话,是这样吗?',
      request_type: 'source_flag_reclassify',
      next_ask_after: '2026-06-04T00:00:00Z',
    });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    expect(res.surfaced).toBe(1);
    expect(enqueue.calls).toHaveLength(1);
    expect(enqueue.calls[0].text).toContain('转述别人的话');
  });

  it('honors maxQuestions cap (at most N surfaced)', async () => {
    seedRequest({ id: 9001, question: '问题一', created_at: '2026-06-01T00:00:00Z' });
    seedRequest({ id: 9002, question: '问题二', created_at: '2026-06-02T00:00:00Z' });
    seedRequest({ id: 9003, question: '问题三', created_at: '2026-06-03T00:00:00Z' });
    seedRequest({ id: 9004, question: '问题四', created_at: '2026-06-04T00:00:00Z' });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW, maxQuestions: 2 });

    expect(res.surfaced).toBe(2);
    expect(res.requestIds).toEqual([9001, 9002]);
    expect(enqueue.calls).toHaveLength(1);
  });

  it('NEVER surfaces person_relation, even when it is the oldest due row (value gate)', async () => {
    seedRequest({
      id: 9001,
      question: '「华为」和「杭州」好像经常一起出现，他们之间是什么关系？',
      request_type: 'person_relation',
      created_at: '2026-06-01T00:00:00Z',
    });
    seedRequest({
      id: 9002,
      question: '你之前说「应该是示例师范大学的心理学」，这是在更正哪条记录？',
      request_type: 'correction_target',
      created_at: '2026-06-03T00:00:00Z',
    });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW });

    expect(res.requestIds).toEqual([9002]);
    expect(enqueue.calls[0].text).toContain('示例师范大学');
    expect(enqueue.calls[0].text).not.toContain('华为');
    expect(rowById(9001).status).toBe('open');
    expect(rowById(9001).asked_count).toBe(0);
  });

  it('prioritizes corrections/contradictions over lower-value types regardless of age', async () => {
    seedRequest({
      id: 9001,
      question: '「示理」和「示例理工大学」是同一所?',
      request_type: 'entity_merge',
      created_at: '2026-06-01T00:00:00Z',
    });
    seedRequest({
      id: 9002,
      question: '你之前说「是示例戌主持的」，更正哪条?',
      request_type: 'correction_target',
      created_at: '2026-06-05T00:00:00Z',
    });
    seedRequest({
      id: 9003,
      question: '记录里「A」导致「B」但时间反了，对得上吗?',
      request_type: 'date_conflict',
      created_at: '2026-06-04T00:00:00Z',
    });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW, maxQuestions: 3 });

    expect(res.requestIds).toEqual([9002, 9003, 9001]);
  });

  it('surfaces narrative_conflict (chronicle_auditor) below precise types, above person_gender', async () => {
    seedRequest({
      id: 9001,
      question: '性别这条对得上吗?',
      request_type: 'person_gender',
      created_at: '2026-06-01T00:00:00Z',
    });
    seedRequest({
      id: 9002,
      question: '你去年说在A公司，但同期又提到在C城常住，这两条对得上吗?',
      request_type: 'narrative_conflict',
      created_at: '2026-06-02T00:00:00Z',
    });
    seedRequest({
      id: 9003,
      question: '记录里「A」导致「B」但时间反了，对得上吗?',
      request_type: 'date_conflict',
      created_at: '2026-06-03T00:00:00Z',
    });

    const enqueue = makeFakeEnqueue();
    const res = await runClarificationSurfacer({ enqueueOutbound: enqueue.fn, nowIso: NOW, maxQuestions: 3 });

    expect(res.requestIds).toEqual([9003, 9002, 9001]);
    expect(enqueue.calls[0].text).toContain('C城');
  });
});

describe('evening schedule helpers', () => {
  it('localDateHour renders the local calendar date + hour for a tz', () => {
    const r = localDateHour(new Date('2026-06-04T13:35:00Z'), 'Asia/Shanghai');
    expect(r).toEqual({ date: '2026-06-04', hour: 21 });
  });

  it('localDateHour rolls the date forward across the tz midnight', () => {
    const r = localDateHour(new Date('2026-06-04T16:30:00Z'), 'Asia/Shanghai');
    expect(r).toEqual({ date: '2026-06-05', hour: 0 });
  });

  it('runs the evening pass only at/after 21:00 local and once per day', () => {
    const tz = 'Asia/Shanghai';
    expect(shouldRunEveningPass(new Date('2026-06-04T05:00:00Z'), tz, null).run).toBe(false);
    const evening = shouldRunEveningPass(new Date('2026-06-04T13:35:00Z'), tz, null);
    expect(evening).toEqual({ run: true, date: '2026-06-04' });
    expect(shouldRunEveningPass(new Date('2026-06-04T14:00:00Z'), tz, '2026-06-04').run).toBe(false);
    expect(shouldRunEveningPass(new Date('2026-06-04T13:35:00Z'), tz, '2026-06-03').run).toBe(true);
  });
});

describe('clarification surfacer timer lifecycle', () => {
  const SURFACER_TICK_MS = 30 * 1000;

  afterEach(async () => {
    await stopClarificationSurfacer();
    vi.useRealTimers();
    vi.mocked(resolveChronicleRouting).mockClear();
  });

  it('ticks immediately, repeats every 30 seconds, and stops when told to', async () => {
    vi.useFakeTimers();
    startClarificationSurfacer();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveChronicleRouting).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(SURFACER_TICK_MS);
    expect(resolveChronicleRouting).toHaveBeenCalledTimes(2);

    await stopClarificationSurfacer();
    await vi.advanceTimersByTimeAsync(SURFACER_TICK_MS * 3);
    expect(resolveChronicleRouting).toHaveBeenCalledTimes(2);
  });

  it('ignores a second start so a single stop can still clear the cadence', async () => {
    vi.useFakeTimers();
    startClarificationSurfacer();
    startClarificationSurfacer();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveChronicleRouting).toHaveBeenCalledTimes(1);

    await stopClarificationSurfacer();
    await vi.advanceTimersByTimeAsync(SURFACER_TICK_MS * 2);
    expect(resolveChronicleRouting).toHaveBeenCalledTimes(1);
  });
});
