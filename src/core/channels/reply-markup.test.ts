import { describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter } from '../../shared/channels/adapter.js';
import { editDeliveredReplyMarkup } from './reply-markup.js';

const route = { channelType: 'telegram', platformId: 'telegram:-100', threadId: 'telegram:-100:11' };
const markup = { buttons: [[{ text: '✓ Next', data: 'lhn:t' }]] };

describe('editing delivered buttons', () => {
  it('hands the edit to the adapter that owns the route', async () => {
    const editReplyMarkup = vi.fn(async () => undefined);
    const lookup = vi.fn((type: string) =>
      type === 'telegram' ? ({ editReplyMarkup } as unknown as ChannelAdapter) : undefined,
    );

    await expect(editDeliveredReplyMarkup(route, 'telegram:-100:555', markup, lookup)).resolves.toBe('edited');

    expect(editReplyMarkup).toHaveBeenCalledWith(
      'telegram:-100',
      'telegram:-100:11',
      'telegram:-100:555',
      markup.buttons,
    );
  });

  it('leaves a channel without the edit, an unknown channel and a route with no channel alone', async () => {
    const lookup = vi.fn((type: string) => (type === 'webhook' ? ({} as ChannelAdapter) : undefined));
    await expect(editDeliveredReplyMarkup({ ...route, channelType: 'webhook' }, 'x', markup, lookup)).resolves.toBe(
      'unsupported',
    );
    await expect(editDeliveredReplyMarkup({ ...route, channelType: 'nope' }, 'x', markup, lookup)).resolves.toBe(
      'unsupported',
    );
    await expect(
      editDeliveredReplyMarkup({ channelType: null, platformId: null, threadId: null }, 'x', markup, lookup),
    ).resolves.toBe('unsupported');
  });

  it('lets a platform refusal reach the caller', async () => {
    const lookup = () =>
      ({ editReplyMarkup: vi.fn().mockRejectedValue(new Error('message to edit not found')) }) as never;
    await expect(editDeliveredReplyMarkup(route, 'x', markup, lookup)).rejects.toThrow('message to edit not found');
  });
});
