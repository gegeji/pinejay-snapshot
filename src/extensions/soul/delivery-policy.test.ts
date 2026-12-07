import { describe, expect, it } from 'vitest';

import type { DeliveryPolicyMessage, DeliveryPolicySession } from '../../shared/contracts/delivery-policy.js';
import { soulDeliveryPolicy, withCollapsedBasis } from './delivery-policy.js';

const session = (agent_group_id: string): DeliveryPolicySession => ({
  id: 'sess',
  agent_group_id,
  messaging_group_id: null,
  thread_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-11-18T00:00:00Z',
});

const message = (content: Record<string, unknown>): DeliveryPolicyMessage => ({
  id: 'out-1',
  kind: 'chat',
  platform_id: 'telegram:42',
  channel_type: 'telegram',
  thread_id: null,
  in_reply_to: 'task-1',
  content,
});

const sent = {
  text: '报告截止提前到 12 月 4 日中午。\n\n查了什么：课程平台 12 月 1 日的通知',
  body: '报告截止提前到 12 月 4 日中午。',
  basis: '查了什么：课程平台 12 月 1 日的通知',
};

describe('Soul delivery policy', () => {
  it('puts the basis in a collapsed block, with body and basis one after the other as the fallback', () => {
    const content = withCollapsedBasis(sent);
    expect(content.reading_rich_html).toBe(
      '报告截止提前到 12 月 4 日中午。<blockquote expandable>查了什么：课程平台 12 月 1 日的通知</blockquote>',
    );
    expect(content.text).toBe(sent.text);
    expect(content.reading_markdown_v2).toContain('查了什么：');
    expect(content.reading_markdown_v2).not.toContain('**>');
    expect(content.inline_keyboard).toEqual([]);
    expect(content).not.toHaveProperty('basis');
    expect(content).not.toHaveProperty('body');
  });

  it('keeps Soul text literal in the rich form', () => {
    const content = withCollapsedBasis({ text: '<b>x</b>\n\n*y*', body: '<b>x</b>', basis: '*y*' });
    expect(content.reading_rich_html).toBe('&lt;b&gt;x&lt;/b&gt;<blockquote expandable>*y*</blockquote>');
  });

  it('leaves a message without a basis, and edits, as they are', () => {
    expect(withCollapsedBasis({ text: 'plain' })).toEqual({ text: 'plain' });
    const edit = { ...sent, operation: 'edit', messageId: '9' };
    expect(withCollapsedBasis(edit)).toBe(edit);
  });

  it('turns previews off and collapses the basis for Soul only', async () => {
    const soul = await soulDeliveryPolicy.afterContentParsed({
      message: message(sent),
      session: session('soul_agent'),
      state: null,
    });
    expect(soul.message.content).toMatchObject({ link_preview: false });
    expect(soul.message.content.reading_rich_html).toContain('<blockquote expandable>');
    const other = await soulDeliveryPolicy.afterContentParsed({
      message: message(sent),
      session: session('qa_agent'),
      state: null,
    });
    expect(other.message.content).toEqual(sent);
  });
});
