import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChannelSetup } from '../../shared/channels/adapter.js';
import { chronicleSseHub } from './panel/sse-hub.js';
import { createWebAdapter, submitWebMessage, WEB_PLATFORM_ID } from './web-channel.js';

function fakeSetup(): ChannelSetup {
  return {
    onInbound: vi.fn(),
    onInboundEvent: vi.fn(),
    onMetadata: vi.fn(),
    onAction: vi.fn(),
  };
}

afterEach(async () => {
  await createWebAdapter().teardown();
});

describe('web channel adapter', () => {
  it('submitWebMessage routes through the stored onInbound with channelType web semantics', async () => {
    const adapter = createWebAdapter();
    const setup = fakeSetup();
    await adapter.setup(setup);

    await submitWebMessage('conv-1', 'hello chronicle');

    expect(setup.onInbound).toHaveBeenCalledTimes(1);
    const [platformId, threadId, msg] = (setup.onInbound as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(platformId).toBe(WEB_PLATFORM_ID);
    expect(threadId).toBe('conv-1');
    expect(msg.kind).toBe('chat');
    expect(msg.content).toMatchObject({ text: 'hello chronicle', sender: 'web' });
  });

  it('deliver pushes assistant text into the SSE hub keyed by threadId', async () => {
    const adapter = createWebAdapter();
    await adapter.setup(fakeSetup());
    const spy = vi.spyOn(chronicleSseHub, 'broadcast');

    await adapter.deliver(WEB_PLATFORM_ID, 'conv-9', { kind: 'chat', content: { text: '答复' } });

    expect(spy).toHaveBeenCalledWith('conv-9', { role: 'assistant', content: '答复' });
    spy.mockRestore();
  });

  it('submitWebMessage rejects when the channel is not yet ready (before setup)', async () => {
    await expect(submitWebMessage('t', 'x')).rejects.toThrow('web channel not ready');
  });

  it('deliver is a no-op (no throw) when called before setup', async () => {
    const adapter = createWebAdapter();
    await expect(
      adapter.deliver(WEB_PLATFORM_ID, 't', { kind: 'chat', content: { text: 'x' } }),
    ).resolves.toBeUndefined();
  });

  it('rejects new browser messages after stopAccepting but still publishes final outbound rows', async () => {
    const adapter = createWebAdapter();
    await adapter.setup(fakeSetup());
    const spy = vi.spyOn(chronicleSseHub, 'broadcast');

    await adapter.stopAccepting?.();
    await expect(submitWebMessage('conv-stop', 'too late')).rejects.toThrow('web channel not ready');
    await adapter.deliver(WEB_PLATFORM_ID, 'conv-stop', { kind: 'chat', content: { text: 'final answer' } });

    expect(spy).toHaveBeenCalledWith('conv-stop', { role: 'assistant', content: 'final answer' });
    spy.mockRestore();
  });
});
