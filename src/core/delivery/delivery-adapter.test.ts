import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getChannelAdapter: vi.fn(), isChannelRegistered: vi.fn() }));
vi.mock('../../shared/channels/channel-registry.js', () => ({
  getChannelAdapter: mocks.getChannelAdapter,
  isChannelRegistered: mocks.isChannelRegistered,
}));

import { closeDb, getDb } from '../../shared/db/connection.js';
import { createChannelRegistryDeliveryAdapter } from './delivery-adapter.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

describe('channel registry delivery adapter', () => {
  const deliver = vi.fn();
  const setTyping = vi.fn();

  beforeEach(() => {
    initMigratedTestDb();
    deliver.mockReset().mockResolvedValue('platform-1');
    setTyping.mockReset().mockResolvedValue(undefined);
    mocks.getChannelAdapter.mockReset().mockReturnValue({ deliver, setTyping });
    mocks.isChannelRegistered.mockReset().mockReturnValue(false);
  });

  afterEach(() => closeDb());

  it('sends through the registered adapter with the parsed content', async () => {
    const adapter = createChannelRegistryDeliveryAdapter({ rehearsal: false });
    await expect(adapter.deliver('telegram', 'telegram:1', null, 'chat', '{"text":"hi"}')).resolves.toBe('platform-1');
    expect(deliver).toHaveBeenCalledWith(
      'telegram:1',
      null,
      { kind: 'chat', content: { text: 'hi' }, files: undefined },
      undefined,
    );
    await adapter.setTyping!('telegram', 'telegram:1', null);
    expect(setTyping).toHaveBeenCalledWith('telegram:1', null);
  });

  it('refuses a channel type nothing registered with a permanent error', async () => {
    mocks.getChannelAdapter.mockReturnValue(undefined);
    const adapter = createChannelRegistryDeliveryAdapter({ rehearsal: false });
    await expect(adapter.deliver('nope', 'x', null, 'chat', '{}')).rejects.toMatchObject({
      message: 'No adapter for channel type nope',
      kind: 'PermanentDeliveryError',
      reason: 'no-channel-adapter',
    });
  });

  it('keeps a registered channel that is not active a retryable error', async () => {
    mocks.getChannelAdapter.mockReturnValue(undefined);
    mocks.isChannelRegistered.mockReturnValue(true);
    const adapter = createChannelRegistryDeliveryAdapter({ rehearsal: false });
    const error = await adapter.deliver('telegram', 'x', null, 'chat', '{}').catch((e: unknown) => e);
    expect(error).toMatchObject({ message: 'No adapter for channel type telegram' });
    expect((error as { kind?: string }).kind).toBeUndefined();
  });

  it('captures every send and typing call in a rehearsal', async () => {
    const adapter = createChannelRegistryDeliveryAdapter({ rehearsal: true });
    const id = await adapter.deliver('telegram', 'telegram:1', null, 'chat', '{"text":"hi"}');
    await adapter.setTyping!('telegram', 'telegram:1', null);

    expect(id).toMatch(/^rehearsal:/);
    expect(deliver).not.toHaveBeenCalled();
    expect(setTyping).not.toHaveBeenCalled();
    const row = getDb()
      .prepare("SELECT detail_json FROM runtime_events WHERE kind = 'delivery.test-captured'")
      .get() as {
      detail_json: string;
    };
    expect(JSON.parse(row.detail_json)).toMatchObject({ messageId: id, channelType: 'telegram' });
  });
});
