import { describe, expect, it, vi } from 'vitest';

import { PermanentDeliveryError } from '../delivery/delivery-errors.js';

import { deliverApprovalCardWithRetry } from './primitive.js';

const noSleep = async (): Promise<void> => {};

describe('deliverApprovalCardWithRetry', () => {
  it('sends once when delivery succeeds', async () => {
    const send = vi.fn().mockResolvedValue(undefined);
    const result = await deliverApprovalCardWithRetry(send, noSleep);
    expect(result).toMatchObject({ ok: true, attempts: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retries a transient network failure and succeeds on a later attempt', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('Network error calling Telegram sendMessage'))
      .mockResolvedValue(undefined);
    const result = await deliverApprovalCardWithRetry(send, noSleep);
    expect(result).toMatchObject({ ok: true, attempts: 2 });
  });

  it('gives up after the attempt cap rather than looping', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Network error calling Telegram sendMessage'));
    const result = await deliverApprovalCardWithRetry(send, noSleep);
    expect(result.ok).toBe(false);
    expect(result.attempts).toBe(3);
    expect(result.deterministic).toBe(false);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('does not retry a payload-too-large failure, which fails identically every time', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Callback payload too large for Telegram (max 64 bytes).'));
    const result = await deliverApprovalCardWithRetry(send, noSleep);
    expect(result).toMatchObject({ ok: false, attempts: 1, deterministic: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("respects the repository's own permanent-failure discriminator", async () => {
    const send = vi.fn().mockRejectedValue(
      new PermanentDeliveryError('malformed', {
        reason: 'malformed-payload',
        throwSite: 'test.ts:1',
        errorClass: 'schema',
      }),
    );
    const result = await deliverApprovalCardWithRetry(send, noSleep);
    expect(result).toMatchObject({ ok: false, attempts: 1, deterministic: true });
  });

  it('backs off between attempts instead of hammering the channel', async () => {
    const waits: number[] = [];
    const send = vi.fn().mockRejectedValue(new Error('Network error calling Telegram sendMessage'));
    await deliverApprovalCardWithRetry(send, async (ms) => {
      waits.push(ms);
    });
    expect(waits).toEqual([250, 1000]);
  });

  it('reports the last error so the operator sees the real cause', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Network error calling Telegram sendMessage'));
    const result = await deliverApprovalCardWithRetry(send, noSleep);
    expect((result.error as Error).message).toBe('Network error calling Telegram sendMessage');
  });
});
