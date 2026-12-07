import { describe, expect, it, vi } from 'vitest';

import { applyContainerRead } from './fragment-claim-read.js';

const table = { columns: ['fragment_ids'], rows: [{ fragment_ids: '5,6' }] };
const claimOk = vi.fn(async () => ({ ok: true as const, stdout: JSON.stringify(table), durationMs: 2 }));
const plain = vi.fn(() => ({ ok: true as const, payload: { columns: [], rows: [] }, durationMs: 1 }));

describe('applyContainerRead', () => {
  it('answers a compiler session reading the queue with a claim for the session the Host serves', async () => {
    claimOk.mockClear();
    const result = await applyContainerRead(
      { op: 'query-fragment-batches', argv: ['8'], agentGroupId: 'chronicle_compiler', sessionId: 'sess-host' },
      { reader: plain, claimWriter: claimOk },
    );

    expect(result).toEqual({ ok: true, payload: table, durationMs: 2 });
    expect(claimOk).toHaveBeenCalledWith({
      op: 'claim-fragment-batches',
      argv: ['8', '', 'sess-host'],
      actor: 'host-fragment-claim',
    });
    expect(plain).not.toHaveBeenCalled();
  });

  it('sends every other group and op to the plain reader', async () => {
    plain.mockClear();
    claimOk.mockClear();
    await applyContainerRead(
      { op: 'query-fragment-batches', argv: ['8'], agentGroupId: 'chronicle_agent', sessionId: 's' },
      { reader: plain, claimWriter: claimOk },
    );
    await applyContainerRead(
      { op: 'query-statements', argv: [], agentGroupId: 'chronicle_compiler', sessionId: 's' },
      { reader: plain, claimWriter: claimOk },
    );
    expect(plain).toHaveBeenCalledTimes(2);
    expect(claimOk).not.toHaveBeenCalled();
  });

  it('reports a failed or unreadable claim as a failed read', async () => {
    const failed = await applyContainerRead(
      { op: 'query-fragment-batches', argv: [], agentGroupId: 'chronicle_compiler', sessionId: 's' },
      { claimWriter: async () => ({ ok: false, error: 'database is locked', code: 'CHRONICLE_INTERNAL_ERROR' }) },
    );
    expect(failed).toEqual({ ok: false, error: 'database is locked', code: 'CHRONICLE_INTERNAL_ERROR' });
    const garbled = await applyContainerRead(
      { op: 'query-fragment-batches', argv: [], agentGroupId: 'chronicle_compiler', sessionId: 's' },
      { claimWriter: async () => ({ ok: true, stdout: 'not json', durationMs: 1 }) },
    );
    expect(garbled).toMatchObject({ ok: false });
  });
});
