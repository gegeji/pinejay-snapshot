import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  setTyping: vi.fn(async (..._args: unknown[]) => {}),
  getDeliveryAdapter: vi.fn(),
  statSync: vi.fn(),
  hasClaim: vi.fn(() => false),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const patched = { ...actual, statSync: mocks.statSync };
  return { ...patched, default: patched };
});
vi.mock('../delivery/delivery-adapter.js', () => ({ getDeliveryAdapter: mocks.getDeliveryAdapter }));
vi.mock('../session/session-manager.js', () => ({
  heartbeatPath: (agentGroupId: string, sessionId: string) => `/hb/${agentGroupId}/${sessionId}`,
  sessionHasProcessingClaim: mocks.hasClaim,
}));
vi.mock('../../shared/log.js', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { log } from '../../shared/log.js';
import { pauseTypingRefreshAfterDelivery, startTypingRefresh, stopTypingRefresh } from './typing-refresh.js';

const TICK = 4000;

function start(sessionId = 's1'): void {
  startTypingRefresh(sessionId, 'ag', 'telegram', 'telegram:1', 't1');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  mocks.setTyping.mockReset().mockResolvedValue(undefined);
  mocks.getDeliveryAdapter.mockReset().mockReturnValue({ setTyping: mocks.setTyping });
  mocks.statSync.mockReset().mockImplementation(() => {
    throw new Error('ENOENT');
  });
  mocks.hasClaim.mockReset().mockReturnValue(false);
  vi.mocked(log.warn).mockClear();
});

afterEach(() => {
  stopTypingRefresh('s1');
  stopTypingRefresh('s2');
  vi.useRealTimers();
});

describe('typing refresh', () => {
  it('fires immediately on start and keeps refreshing inside the grace window without a heartbeat', async () => {
    start();
    expect(mocks.setTyping).toHaveBeenCalledTimes(1);
    expect(mocks.setTyping).toHaveBeenCalledWith('telegram', 'telegram:1', 't1');

    await vi.advanceTimersByTimeAsync(TICK * 3);
    expect(mocks.setTyping).toHaveBeenCalledTimes(4);
  });

  it('after the grace window keeps going only while the heartbeat is fresh, then stops by itself', async () => {
    start();
    mocks.statSync.mockImplementation(() => ({ mtimeMs: Date.now() }));
    await vi.advanceTimersByTimeAsync(16_000);
    mocks.setTyping.mockClear();

    await vi.advanceTimersByTimeAsync(TICK);
    expect(mocks.setTyping).toHaveBeenCalledTimes(1);

    mocks.statSync.mockImplementation(() => ({ mtimeMs: Date.now() - 7000 }));
    await vi.advanceTimersByTimeAsync(TICK * 3);
    expect(mocks.setTyping).toHaveBeenCalledTimes(1);
    start();
    expect(mocks.setTyping).toHaveBeenCalledTimes(2);
  });

  it('keeps refreshing through a long tool call while the turn is claimed, and stops once it is not', async () => {
    mocks.hasClaim.mockReturnValue(true);
    start();
    await vi.advanceTimersByTimeAsync(16_000);
    mocks.setTyping.mockClear();
    await vi.advanceTimersByTimeAsync(TICK * 15);
    expect(mocks.setTyping).toHaveBeenCalledTimes(15);
    expect(mocks.hasClaim).toHaveBeenCalledWith('ag', 's1');

    mocks.hasClaim.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(TICK * 3);
    expect(mocks.setTyping).toHaveBeenCalledTimes(15);
    start();
    expect(mocks.setTyping).toHaveBeenCalledTimes(16);
  });

  it('stop ends the refresh and is a no-op for an unknown session', async () => {
    start();
    stopTypingRefresh('s1');
    stopTypingRefresh('never-started');
    mocks.setTyping.mockClear();

    await vi.advanceTimersByTimeAsync(TICK * 3);
    expect(mocks.setTyping).not.toHaveBeenCalled();
  });

  it('pauses after a delivery for 10 seconds, then resumes', async () => {
    start();
    mocks.setTyping.mockClear();
    pauseTypingRefreshAfterDelivery('s1');

    await vi.advanceTimersByTimeAsync(TICK * 2);
    expect(mocks.setTyping).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TICK * 1);
    expect(mocks.setTyping).toHaveBeenCalledTimes(1);
  });

  it('ignores a pause for a session that is not refreshing', () => {
    expect(() => pauseTypingRefreshAfterDelivery('never-started')).not.toThrow();
  });

  it('a new inbound message fires at once and clears a delivery pause', async () => {
    start();
    pauseTypingRefreshAfterDelivery('s1');
    mocks.setTyping.mockClear();

    start();
    expect(mocks.setTyping).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TICK);
    expect(mocks.setTyping).toHaveBeenCalledTimes(2);
  });

  it('refreshes sessions independently', async () => {
    start('s1');
    start('s2');
    stopTypingRefresh('s1');
    mocks.setTyping.mockClear();

    await vi.advanceTimersByTimeAsync(TICK);
    expect(mocks.setTyping).toHaveBeenCalledTimes(1);
  });

  it('logs and swallows a failing or missing adapter', async () => {
    mocks.setTyping.mockRejectedValue(new Error('429'));
    expect(() => start()).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.warn).toHaveBeenCalledWith(
      'triggerTyping failed (immediate tick)',
      expect.objectContaining({ channelType: 'telegram' }),
    );

    mocks.getDeliveryAdapter.mockReturnValue(undefined);
    await expect(vi.advanceTimersByTimeAsync(TICK)).resolves.not.toThrow();
  });
});
