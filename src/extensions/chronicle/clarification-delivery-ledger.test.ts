import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getWritableDb } from './db/connection.js';
import {
  addClarificationRequest,
  markClarificationAsked,
  resolveClarificationRequest,
  updateClarificationRequest,
} from './db/writes-topics.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './db/test-support.js';
import {
  enqueueClarificationDelivery,
  readClarificationDeliveryLedger,
  readPendingClarificationDeliveryOperations,
  reconcileClarificationDeliveryReceipt,
  reenqueuePendingClarificationDeliveries,
} from './clarification-delivery-ledger.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('clarification-delivery-ledger-'));
});

afterEach(() => teardownChronicleTestDb(testDir));

function addRequest(question = '请确认这段记录是否准确？'): number {
  return addClarificationRequest(
    { requestType: 'date_conflict', riskLevel: 'medium', question, sourceFragmentIds: '[1]' },
    'test',
  ).id;
}

function operationInput(requestIds: number[]) {
  return {
    operationId: 'clarification-op-1',
    sessionId: 'session-1',
    outboundMessageId: 'outbound-1',
    messageText: '有件事想跟你确认一下：\n请确认这段记录是否准确？',
    route: { platformId: 'telegram:1', channelType: 'telegram', threadId: null },
    requestIds,
    createdAt: '2026-09-10T12:00:00Z',
  };
}

describe('clarification delivery ledger', () => {
  it('persists the request snapshot before calling the outbound queue', () => {
    const id = addRequest();
    const enqueue = vi.fn(() => {
      const rows = readClarificationDeliveryLedger('clarification-op-1');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ requestId: id, state: 'queued', messageText: operationInput([id]).messageText });
    });

    const result = enqueueClarificationDelivery(operationInput([id]), enqueue);

    expect(result.created).toBe(true);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(getWritableDb().prepare(`SELECT asked_count FROM clarification_requests WHERE id = ?`).get(id)).toEqual({
      asked_count: 0,
    });
  });

  it('retries the same durable operation without duplicating ledger rows', () => {
    const id = addRequest();
    const enqueue = vi.fn();
    enqueueClarificationDelivery(operationInput([id]), enqueue);
    const retry = enqueueClarificationDelivery(operationInput([id]), enqueue);

    expect(retry.created).toBe(false);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(readClarificationDeliveryLedger('clarification-op-1')).toHaveLength(1);
  });

  it('lists the durable route without mutating a stale snapshot before receipt reconciliation', () => {
    const id = addRequest();
    enqueueClarificationDelivery(operationInput([id]), vi.fn());

    expect(readPendingClarificationDeliveryOperations('session-1')).toEqual([
      expect.objectContaining({
        operationId: 'clarification-op-1',
        outboundMessageId: 'outbound-1',
        messageText: operationInput([id]).messageText,
        route: { platformId: 'telegram:1', channelType: 'telegram', threadId: null },
        requestIds: [id],
      }),
    ]);

    getWritableDb().prepare(`UPDATE clarification_requests SET question = ? WHERE id = ?`).run('已修订的问题', id);
    expect(readPendingClarificationDeliveryOperations('session-1')).toHaveLength(1);
    const enqueue = vi.fn();
    const cancel = vi.fn(() => {
      expect(readClarificationDeliveryLedger('clarification-op-1')[0].state).toBe('queued');
      return true;
    });
    reenqueuePendingClarificationDeliveries('session-1', enqueue, new Set(), cancel);
    expect(cancel).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
    expect(readClarificationDeliveryLedger('clarification-op-1')[0]).toMatchObject({
      state: 'skipped',
      lastError: 'question_changed',
    });
  });

  it('cancels an entire obsolete batch before skipping it instead of replaying resolved questions', () => {
    const first = addRequest('已解决的问题');
    const second = addRequest('仍待确认的问题');
    enqueueClarificationDelivery(
      { ...operationInput([first, second]), messageText: '已解决的问题\n仍待确认的问题' },
      vi.fn(),
    );
    resolveClarificationRequest({ id: first, status: 'resolved' }, 'test');
    const enqueue = vi.fn();
    const cancellationError = new Error('cancellation write failed');
    expect(() =>
      reenqueuePendingClarificationDeliveries('session-1', enqueue, new Set(), () => {
        throw cancellationError;
      }),
    ).toThrow(cancellationError);
    expect(readClarificationDeliveryLedger('clarification-op-1').map((row) => row.state)).toEqual(['queued', 'queued']);
    const cancel = vi.fn(() => true);
    reenqueuePendingClarificationDeliveries('session-1', enqueue, new Set(), cancel);
    expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ requestIds: [first, second] }));
    expect(enqueue).not.toHaveBeenCalled();
    expect(readClarificationDeliveryLedger('clarification-op-1').map((row) => row.state)).toEqual([
      'skipped',
      'skipped',
    ]);
  });

  it('keeps an operation available for reconciliation if cancellation sees a completed delivery', () => {
    const id = addRequest();
    enqueueClarificationDelivery(operationInput([id]), vi.fn());
    resolveClarificationRequest({ id, status: 'resolved' }, 'test');
    const enqueue = vi.fn();
    reenqueuePendingClarificationDeliveries('session-1', enqueue, new Set(), () => false);
    expect(readClarificationDeliveryLedger('clarification-op-1')[0].state).toBe('queued');
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('increments asked_count only after a real delivered receipt and never twice', () => {
    const id = addRequest();
    enqueueClarificationDelivery(operationInput([id]), vi.fn());

    const result = reconcileClarificationDeliveryReceipt(
      { operationId: 'clarification-op-1', outboundMessageId: 'outbound-1', deliveredAt: '2026-09-10T12:01:00Z' },
      'host-surfacer',
    );
    const retry = reconcileClarificationDeliveryReceipt(
      { operationId: 'clarification-op-1', outboundMessageId: 'outbound-1', deliveredAt: '2026-09-10T12:01:00Z' },
      'host-surfacer',
    );

    expect(result.results).toEqual([{ requestId: id, result: { status: 'marked' } }]);
    expect(retry.results).toEqual([{ requestId: id, result: { status: 'already_marked' } }]);
    expect(
      getWritableDb().prepare(`SELECT asked_count, status FROM clarification_requests WHERE id = ?`).get(id),
    ).toEqual({
      asked_count: 1,
      status: 'asked',
    });
    expect(readClarificationDeliveryLedger('clarification-op-1')[0]).toMatchObject({
      state: 'marked',
      deliveredAt: '2026-09-10T12:01:00Z',
    });
  });

  it('records the delivery receipt but skips a request resolved before it arrived', () => {
    const id = addRequest();
    enqueueClarificationDelivery(operationInput([id]), vi.fn());
    resolveClarificationRequest({ id, status: 'resolved' }, 'test');

    const result = reconcileClarificationDeliveryReceipt(
      { operationId: 'clarification-op-1', outboundMessageId: 'outbound-1', deliveredAt: '2026-09-10T12:01:00Z' },
      'host-surfacer',
    );

    expect(result.results).toEqual([{ requestId: id, result: { status: 'skipped', reason: 'request_closed' } }]);
    expect(readClarificationDeliveryLedger('clarification-op-1')[0]).toMatchObject({
      state: 'skipped',
      lastError: 'request_closed',
    });
    expect(getWritableDb().prepare(`SELECT asked_count FROM clarification_requests WHERE id = ?`).get(id)).toEqual({
      asked_count: 0,
    });
  });

  it('does not increment a request whose question changed after the queue snapshot', () => {
    const id = addRequest();
    enqueueClarificationDelivery(operationInput([id]), vi.fn());
    updateClarificationRequest({ id, field: 'question', value: '已经改写的问题', reason: 'correct wording' }, 'test');

    const result = reconcileClarificationDeliveryReceipt(
      { operationId: 'clarification-op-1', outboundMessageId: 'outbound-1', deliveredAt: '2026-09-10T12:01:00Z' },
      'host-surfacer',
    );

    expect(result.results).toEqual([{ requestId: id, result: { status: 'skipped', reason: 'question_changed' } }]);
    expect(getWritableDb().prepare(`SELECT asked_count FROM clarification_requests WHERE id = ?`).get(id)).toEqual({
      asked_count: 0,
    });
  });

  it('does not increment a request whose asked_count changed after the queue snapshot', () => {
    const id = addRequest();
    enqueueClarificationDelivery(operationInput([id]), vi.fn());
    markClarificationAsked({ id, nextAskAfter: '2026-09-17T12:00:00Z' }, 'other-delivery');

    const result = reconcileClarificationDeliveryReceipt(
      { operationId: 'clarification-op-1', outboundMessageId: 'outbound-1', deliveredAt: '2026-09-10T12:01:00Z' },
      'host-surfacer',
    );

    expect(result.results).toEqual([{ requestId: id, result: { status: 'skipped', reason: 'asked_count_changed' } }]);
    expect(getWritableDb().prepare(`SELECT asked_count FROM clarification_requests WHERE id = ?`).get(id)).toEqual({
      asked_count: 1,
    });
  });
});
