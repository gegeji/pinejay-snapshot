import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PreviewContent, PreviewResult, PreviewTarget } from '../../shared/channels/adapter.js';
import type { ChannelDeliveryAdapter } from '../delivery/delivery-adapter.js';

import {
  PREVIEW_CHANGE_INTERVAL_MS,
  PREVIEW_CHAT_BUDGET,
  PREVIEW_CHAT_BUDGET_WINDOW_MS,
  PREVIEW_CLOSE_GRACE_MS,
  PREVIEW_FIRST_DELAY_MS,
  PreviewPresenter,
  type PreviewSessionRef,
} from './preview-presenter.js';

const SESSION: PreviewSessionRef = { id: 'sess-1', agent_group_id: 'ag-1' };

function stateFile(turnId: string, seq: number, phase: 'working' | 'done' = 'working') {
  return {
    turnId,
    seq,
    phase,
    destination: { channelType: 'telegram', platformId: 'telegram:-1001', threadId: null },
    tools: [{ id: 't1', name: 'Bash', status: 'running' as const }],
  };
}

describe('PreviewPresenter', () => {
  let clock = 0;
  let file: ReturnType<typeof stateFile> | null;
  let mode: 'draft' | 'edit' | 'none';
  let update: ReturnType<
    typeof vi.fn<(c: string, t: PreviewTarget, p: PreviewContent, s?: AbortSignal) => Promise<PreviewResult>>
  >;
  let close: ReturnType<typeof vi.fn<(c: string, t: PreviewTarget, o: 'ended') => Promise<void>>>;
  let presenter: PreviewPresenter;
  let adapter: ChannelDeliveryAdapter;

  const advance = async (ms: number) => {
    clock += ms;
    await presenter.tick();
  };

  beforeEach(() => {
    clock = 1_000_000;
    file = null;
    mode = 'edit';
    update = vi.fn(async () => ({ ok: true }) as PreviewResult);
    close = vi.fn(async () => undefined);
    adapter = {
      deliver: async () => undefined,
      streamingMode: () => mode,
      updatePreview: update,
      closePreview: close,
    };
    presenter = new PreviewPresenter({
      listSessions: () => [SESSION],
      readState: () => file,
      adapter: () => adapter,
      now: () => clock,
      resolveTarget: () => ({ channelType: 'telegram', platformId: 'telegram:-1001', threadId: null }),
      requestTimeoutMs: 50,
    });
  });

  afterEach(() => presenter.stop());

  it('shows nothing for a turn that ends before the delay, then the first message after it', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS - 500);
    expect(update).not.toHaveBeenCalled();
    file = null;
    await advance(100);
    expect(update).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    file = stateFile('turn-b', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[2]).toMatchObject({ turnId: 'turn-b', elapsedMs: PREVIEW_FIRST_DELAY_MS });
  });

  it('does not show a turn that delivery sealed before the delay', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS - 1000);
    await presenter.seal(SESSION);
    await advance(PREVIEW_FIRST_DELAY_MS * 3);
    expect(update).not.toHaveBeenCalled();
  });

  it('seals a turn it has not shown yet, so its first update never appears', async () => {
    file = stateFile('turn-a', 1);
    await presenter.seal(SESSION);
    await advance(PREVIEW_FIRST_DELAY_MS * 3);
    expect(update).not.toHaveBeenCalled();
  });

  it('updates about every 30 seconds with a growing elapsed time, even when nothing else changed', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    expect(update).toHaveBeenCalledTimes(1);

    file = stateFile('turn-a', 2);
    await advance(PREVIEW_CHANGE_INTERVAL_MS - 1000);
    expect(update).toHaveBeenCalledTimes(1);
    await advance(1000);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1]?.[2]).toMatchObject({
      seq: 2,
      elapsedMs: PREVIEW_FIRST_DELAY_MS + PREVIEW_CHANGE_INTERVAL_MS,
    });
    await advance(PREVIEW_CHANGE_INTERVAL_MS);
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('keeps the message until the reply is delivered, then closes it', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    await presenter.seal(SESSION);
    expect(close).not.toHaveBeenCalled();
    presenter.finish(SESSION);
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.calls[0]?.[1]).toMatchObject({ turnId: 'turn-a', platformId: 'telegram:-1001' });
    presenter.finish(SESSION);
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the message after the grace period when the turn ends without a reply', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    file = null;
    await advance(1000);
    expect(close).not.toHaveBeenCalled();
    await advance(PREVIEW_CLOSE_GRACE_MS);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the previous turn message when the next turn starts', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    file = stateFile('turn-b', 1);
    await advance(1000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.calls[0]?.[1].turnId).toBe('turn-a');
  });

  it('drops updates that arrive after delivery sealed the turn', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    await presenter.seal(SESSION);
    file = stateFile('turn-a', 2);
    await advance(PREVIEW_CHANGE_INTERVAL_MS * 2);
    expect(update).toHaveBeenCalledTimes(1);

    file = stateFile('turn-b', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update.mock.calls[1]?.[2].turnId).toBe('turn-b');
  });

  it('stops updating at the done state', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    file = stateFile('turn-a', 2, 'done');
    await advance(PREVIEW_CHANGE_INTERVAL_MS);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('makes seal wait for the request on the wire, and closes the message that request created', async () => {
    let finish!: (r: PreviewResult) => void;
    update.mockImplementationOnce(() => new Promise<PreviewResult>((resolve) => (finish = resolve)));
    file = stateFile('turn-a', 1);
    await presenter.tick();
    clock += PREVIEW_FIRST_DELAY_MS;
    const pending = presenter.tick();
    await Promise.resolve();
    let sealed = false;
    const sealing = presenter.seal(SESSION).then(() => (sealed = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(sealed).toBe(false);
    finish({ ok: true });
    await sealing;
    await pending;
    expect(sealed).toBe(true);
    presenter.finish(SESSION);
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('bounds the seal wait when the request never answers', async () => {
    let signal: AbortSignal | undefined;
    update.mockImplementationOnce((_c, _t, _p, s) => {
      signal = s;
      return new Promise<PreviewResult>(() => undefined);
    });
    file = stateFile('turn-a', 1);
    await presenter.tick();
    clock += PREVIEW_FIRST_DELAY_MS;
    void presenter.tick();
    await Promise.resolve();
    await expect(presenter.seal(SESSION)).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
  });

  it('refuses a file destination that is not the session conversation, with no platform call', async () => {
    file = {
      ...stateFile('turn-a', 1),
      destination: { channelType: 'telegram', platformId: 'telegram:-2002', threadId: null },
    };
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS * 3);
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses every preview for a session without a conversation', async () => {
    presenter.stop();
    presenter = new PreviewPresenter({
      listSessions: () => [SESSION],
      readState: () => file,
      adapter: () => adapter,
      now: () => clock,
      resolveTarget: () => null,
    });
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS * 3);
    expect(update).not.toHaveBeenCalled();
  });

  it('does not let a stalled session hold up another one', async () => {
    const other: PreviewSessionRef = { id: 'sess-2', agent_group_id: 'ag-1' };
    presenter.stop();
    presenter = new PreviewPresenter({
      listSessions: () => [SESSION, other],
      readState: () => file,
      adapter: () => adapter,
      now: () => clock,
      resolveTarget: () => ({ channelType: 'telegram', platformId: 'telegram:-1001', threadId: null }),
      requestTimeoutMs: 60_000,
    });
    update.mockImplementationOnce(() => new Promise<PreviewResult>(() => undefined));
    file = stateFile('turn-a', 1);
    await presenter.tick();
    clock += PREVIEW_FIRST_DELAY_MS;
    void presenter.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(update).toHaveBeenCalledTimes(2);
    clock += 1000;
    void presenter.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('keeps delivery unaffected when the preview throws, and gives up after three failures', async () => {
    update.mockRejectedValue(new Error('boom'));
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    await expect(advance(PREVIEW_CHANGE_INTERVAL_MS)).resolves.toBeUndefined();
    await advance(PREVIEW_CHANGE_INTERVAL_MS);
    expect(update).toHaveBeenCalledTimes(3);
    await advance(PREVIEW_CHANGE_INTERVAL_MS * 3);
    expect(update).toHaveBeenCalledTimes(3);
  });

  it('gives the turn up on a definite 4xx and closes what it showed', async () => {
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    update.mockResolvedValue({ ok: false, permanent: true, reason: 'status 400' });
    await advance(PREVIEW_CHANGE_INTERVAL_MS);
    await advance(PREVIEW_CHANGE_INTERVAL_MS * 2);
    expect(update).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('pauses the chat on a short retry_after and resumes afterwards', async () => {
    update.mockResolvedValueOnce({ ok: false, permanent: false, reason: '429', retryAfterMs: 25_000 });
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    expect(update).toHaveBeenCalledTimes(1);
    await advance(10_000);
    expect(update).toHaveBeenCalledTimes(1);
    await advance(16_000);
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('abandons the turn when retry_after is longer than 30 seconds', async () => {
    update.mockResolvedValue({ ok: false, permanent: false, reason: '429', retryAfterMs: 31_000 });
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS);
    await advance(PREVIEW_CHANGE_INTERVAL_MS * 3);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each(['none', 'draft'] as const)('shows nothing when the channel mode is %s', async (value) => {
    mode = value;
    file = stateFile('turn-a', 1);
    await presenter.tick();
    await advance(PREVIEW_FIRST_DELAY_MS * 5);
    expect(update).not.toHaveBeenCalled();
  });

  describe('shared chat budget', () => {
    const sessions = (n: number): PreviewSessionRef[] =>
      Array.from({ length: n }, (_, i) => ({ id: `s${i}`, agent_group_id: 'ag-1', thread_id: `telegram:-1001:${i}` }));

    const build = (
      list: PreviewSessionRef[],
      platformOf: (s: PreviewSessionRef) => string = () => 'telegram:-1001',
    ) => {
      presenter.stop();
      presenter = new PreviewPresenter({
        listSessions: () => list,
        readState: (s) => ({
          ...stateFile(`turn-${s.id}`, 1),
          destination: { channelType: 'telegram', platformId: platformOf(s), threadId: s.thread_id ?? null },
        }),
        adapter: () => adapter,
        now: () => clock,
        resolveTarget: (s) => ({ channelType: 'telegram', platformId: platformOf(s), threadId: s.thread_id ?? null }),
      });
    };

    it('keeps seven concurrent topics of one chat inside the budget', async () => {
      build(sessions(7));
      const times: number[] = [];
      update.mockImplementation(async () => {
        times.push(clock);
        return { ok: true };
      });
      await presenter.tick();
      for (let t = 0; t < 300; t++) await advance(1000);
      expect(times.length).toBeGreaterThanOrEqual(7 * 6);
      for (const at of times) {
        expect(times.filter((x) => x >= at && x < at + PREVIEW_CHAT_BUDGET_WINDOW_MS).length).toBeLessThanOrEqual(
          PREVIEW_CHAT_BUDGET,
        );
      }
    });

    it('lets extra turns wait for budget instead of queueing requests', async () => {
      build(sessions(PREVIEW_CHAT_BUDGET + 3));
      await presenter.tick();
      await advance(PREVIEW_FIRST_DELAY_MS);
      expect(update).toHaveBeenCalledTimes(PREVIEW_CHAT_BUDGET);
      await advance(PREVIEW_CHAT_BUDGET_WINDOW_MS);
      const shown = new Set(update.mock.calls.map((c) => c[1].turnId));
      expect(shown.size).toBe(PREVIEW_CHAT_BUDGET + 3);
    });

    it('gives each chat its own budget', async () => {
      const list = sessions(PREVIEW_CHAT_BUDGET + 3);
      build(list, (s) => (Number(s.id.slice(1)) % 2 === 0 ? 'telegram:-1001' : 'telegram:-1002'));
      await presenter.tick();
      await advance(PREVIEW_FIRST_DELAY_MS);
      expect(update).toHaveBeenCalledTimes(list.length);
    });
  });
});
