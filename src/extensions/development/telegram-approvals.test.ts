import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelCallbackContext } from '../../shared/contracts/channel-callback.js';
import type { HostCommandContext } from '../../shared/contracts/host-command.js';
import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { WorkStore } from './store.js';
import { TelegramApprovals, renderApprovalNotice } from './telegram-approvals.js';
import type { WorkItem } from './types.js';

let dir: string;
let store: WorkStore;
let item: WorkItem;
let engine: TelegramApprovals;
let messages: HostExtensionCapabilities['messages'];
let rows: Map<string, { content: string; status: string; platformMessageId?: string }>;
let dirty = vi.fn<(view: string) => void>();
let target: {
  agentGroupId: string;
  sessionId: string;
  channelType: string;
  platformId: string;
  threadId: string | null;
};
function createEngine() {
  return new TelegramApprovals({
    capabilities: { messages, board: { markDirty: dirty } },
    openStore: () => new WorkStore(path.join(dir, 'items.sqlite')),
    stateFile: () => path.join(dir, 'notices.json'),
    isAdmin: (user) => user === 'telegram:1',
    target: () => target,
  });
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-approval-'));
  store = new WorkStore(path.join(dir, 'items.sqlite'));
  item = store.create({
    title: '审批方案',
    kind: 'feature',
    module: 'workflow',
    purpose: '人工审批',
    impact: '共享审批状态',
    description: '完整方案',
    acceptance: ['两端互斥'],
  });
  item = store.design(
    item.id,
    {
      size: 'small',
      brief: '网站和 Telegram 共用一次决定；无待决问题。',
      scope: ['src/development'],
      plan: '批准后执行',
      topic: 'approval',
    },
    'review',
  );
  rows = new Map();
  messages = {
    queued: vi.fn((_g, _s, id) => rows.has(id)),
    send: vi.fn((_g, _s, message) => {
      rows.set(message.id, { content: message.content, status: 'pending' });
    }),
    receipt: vi.fn((_g, _s, ids: string[]) =>
      ids.map((id) => ({
        messageId: id,
        status: rows.get(id)?.status ?? 'missing',
        platformMessageId: rows.get(id)?.platformMessageId,
      })),
    ),
    cancel: vi.fn((_g, _s, id) => {
      const row = rows.get(id);
      if (row && row.status !== 'delivered') row.status = 'cancelled';
      return 'cancelled';
    }),
  } as unknown as HostExtensionCapabilities['messages'];
  dirty = vi.fn();
  target = {
    agentGroupId: 'admin_agent',
    sessionId: 'admin-session',
    channelType: 'telegram',
    platformId: 'telegram:-100',
    threadId: null,
  };
  engine = createEngine();
});
afterEach(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
function deliver() {
  engine.sync();
  Object.assign(rows.get(`work-approval:${item.approval!.id}`)!, {
    status: 'delivered',
    platformMessageId: 'telegram:-100:42',
  });
}
function callback(action = 'a', user = 1): ChannelCallbackContext {
  return {
    callback: {
      id: 'platform-callback',
      data: `wfa:${item.approval!.id}:${action}`,
      from: { id: user },
      message: { message_id: 42, chat: { id: -100 } },
    },
    toast: vi.fn(),
    replaceKeyboard: vi.fn(),
    editMessageText: vi.fn(),
  } as unknown as ChannelCallbackContext;
}
function command(reason: string) {
  return {
    userId: 'telegram:1',
    args: reason,
    event: { channelType: 'telegram', platformId: 'telegram:-100', threadId: null },
    reply: vi.fn(),
  } as unknown as HostCommandContext;
}
function edits() {
  return [...rows.values()].map((row) => JSON.parse(row.content)).filter((row) => row.operation === 'edit');
}

describe('shared website and Telegram approvals', () => {
  it('accepts a no-topic callback for an SDK channel-level binding', async () => {
    target.threadId = target.platformId;
    deliver();
    await engine.callback(callback());
    expect(store.get(item.id).item.approval?.status).toBe('approved');
  });
  it('accepts an SDK channel-level reason command for a null-thread binding', async () => {
    deliver();
    await engine.callback(callback('r'));
    const ctx = command('需要修改方案');
    ctx.event.threadId = target.platformId;
    engine.reasonCommand(ctx);
    await engine.callback(callback('x'));
    expect(store.get(item.id).item.approval).toMatchObject({ status: 'rejected', reason: '需要修改方案' });
  });
  it.each([
    ['telegram:-100:7', undefined],
    [null, 7],
    ['telegram:-100:7', 8],
  ])('keeps topic boundaries for binding %s and callback topic %s', async (binding, topic) => {
    target.threadId = binding;
    deliver();
    const ctx = callback();
    ctx.callback.message.message_thread_id = topic;
    await engine.callback(ctx);
    expect(store.get(item.id).item.approval?.status).toBe('pending');
    expect(ctx.toast).toHaveBeenCalledWith(expect.stringContaining('只有 Telegram admin'), true);
  });
  it('persists one notification across retries and restarts, with the complete plan paginated', () => {
    item = store.design(item.id, { ...item.design!, plan: '甲'.repeat(8000) }, 'long plan');
    deliver();
    engine.sync();
    createEngine().sync();
    expect(messages.send).toHaveBeenCalledTimes(1);
    const first = renderApprovalNotice({ item, page: 0 });
    expect(first.text.length).toBeLessThan(4096);
    expect(first.text).toContain('网站和 Telegram 共用一次决定');
    expect(first.text).not.toContain('甲');
    expect(first.inline_keyboard.flat().map((button) => button.text)).toEqual(['拒绝', '批准实施', '看完整方案']);
    const last = renderApprovalNotice({ item, page: 999 });
    expect(last.inline_keyboard.flat().map((button) => button.text)).toContain('批准实施');
    for (const button of last.inline_keyboard.flat())
      expect(Buffer.byteLength(button.callback_data!)).toBeLessThanOrEqual(64);
  });
  it('website approval queues removal of Telegram controls and rejects a stale Telegram rejection', async () => {
    deliver();
    const ctx = callback('r');
    await engine.callback(ctx);
    store.decideApproval(item.id, item.approval!.id, 'approved', 'website-owner');
    engine.sync();
    expect(edits().at(-1).inline_keyboard).toEqual([]);
    const late = callback('x');
    await engine.callback(late);
    expect(late.replaceKeyboard).toHaveBeenCalledWith({ inline_keyboard: [] }, expect.stringContaining('已批准'));
    expect(store.get(item.id).item.approval).toMatchObject({ status: 'approved', decidedBy: 'website-owner' });
  });
  it('Telegram approval retains platform provenance and prevents a website decision', async () => {
    deliver();
    const ctx = callback();
    await engine.callback(ctx);
    expect(store.get(item.id).item.approval).toMatchObject({
      status: 'approved',
      origin: {
        channel: 'telegram',
        userId: 'telegram:1',
        chatId: -100,
        messageId: 42,
        callbackId: 'platform-callback',
      },
    });
    expect(store.approvals()).toEqual([]);
    expect(() => store.decideApproval(item.id, item.approval!.id, 'rejected', 'website-owner')).toThrow();
    expect(ctx.replaceKeyboard).toHaveBeenCalledWith({ inline_keyboard: [] }, '已批准实施');
    expect(dirty).toHaveBeenLastCalledWith('development-approvals');
  });
  it('denies ordinary/scoped users, forwarded buttons, wrong chats and topics', async () => {
    deliver();
    const cases = [callback('a', 2), callback(), callback(), callback()];
    cases[1].callback.message.message_id = 99;
    cases[2].callback.message.chat.id = -200;
    cases[3].callback.message.message_thread_id = 7;
    for (const ctx of cases) {
      await engine.callback(ctx);
      expect(ctx.toast).toHaveBeenCalled();
    }
    expect(store.get(item.id).item.approval!.status).toBe('pending');
  });
  it('matches Telegram numeric callback topics to the binding SDK topic identifier', async () => {
    target.threadId = 'telegram:-100:7';
    deliver();
    const ctx = callback();
    ctx.callback.message.message_thread_id = 7;
    await engine.callback(ctx);
    expect(store.get(item.id).item.approval!.status).toBe('approved');
  });
  it('requires a rejection button confirmation; text only saves the optional reason', async () => {
    deliver();
    await engine.callback(callback('x'));
    expect(store.get(item.id).item.approval!.status).toBe('pending');
    await engine.callback(callback('r'));
    engine.reasonCommand(command('先补充验收条件'));
    expect(store.get(item.id).item.approval!.status).toBe('pending');
    expect(edits()).toHaveLength(0);
    await engine.callback(callback('x'));
    expect(store.get(item.id).item.approval).toMatchObject({ status: 'rejected', reason: '先补充验收条件' });
    expect(store.get(item.id).item.authorizedBy).toBeNull();
  });
  it('withdraws an obsolete design and cannot approve a replacement from its old message', async () => {
    deliver();
    const newer = store.design(item.id, { ...item.design!, plan: 'new scope' }, 'revision');
    engine.sync();
    await engine.callback(callback());
    expect(store.get(item.id).item.approval!.id).toBe(newer.approval!.id);
    expect(store.get(item.id).item.approval!.status).toBe('pending');
    expect(edits().at(-1).inline_keyboard).toEqual([]);
  });
  it('retries withdrawal after a send finishes in flight, including across restart', () => {
    engine.sync();
    store.decideApproval(item.id, item.approval!.id, 'rejected', 'website-owner');
    engine.sync();
    expect(messages.cancel).toHaveBeenCalled();
    Object.assign(rows.get(`work-approval:${item.approval!.id}`)!, { status: 'delivered', platformMessageId: '42' });
    createEngine().sync();
    expect(edits()).toHaveLength(1);
    expect(edits()[0].inline_keyboard).toEqual([]);
  });
  it('a late pagination edit cannot restore controls after a website decision', async () => {
    deliver();
    const ctx = callback('p0');
    vi.mocked(ctx.editMessageText!).mockImplementation(async () => {
      store.decideApproval(item.id, item.approval!.id, 'approved', 'website-owner');
      engine.sync();
      for (const [id, row] of rows) if (id.includes(':edit:')) row.status = 'delivered';
      engine.sync();
      return undefined;
    });
    await engine.callback(ctx);
    expect(ctx.replaceKeyboard).toHaveBeenCalledWith({ inline_keyboard: [] }, expect.stringContaining('已批准'));
    expect(edits()).toHaveLength(2);
    expect(edits().every((edit) => edit.inline_keyboard.length === 0)).toBe(true);
  });
});

describe('approval chapter presentation', () => {
  it('opens with the key points and decides from every page, the full plan behind it', () => {
    item.design = {
      ...item.design!,
      planContent:
        '## Fields\n\n**Bold** and `code`\n\n## Validation\n\n| Check | Result |\n|---|---|\n| Test | Pass |',
    };
    const labels = (page: { inline_keyboard: Array<Array<{ text: string }>> }) =>
      page.inline_keyboard.flat().map((b) => b.text);
    const first = renderApprovalNotice({ item, page: 0 }, null, 'https://example.com/runtime/development/approvals');
    expect(first.text.startsWith('要你决定：')).toBe(true);
    expect(first.text).not.toContain(item.id);
    expect(first.text).not.toContain(item.title);
    expect(first.text).toContain('网站和 Telegram 共用一次决定');
    expect(first.text).not.toContain('Bold');
    expect(labels(first)).toEqual(['拒绝', '批准实施', '看完整方案', '在网页查看']);
    const summary = renderApprovalNotice({ item, page: 1 });
    expect(summary.text).toContain('两端互斥');
    expect(summary.text).toContain('第 3 页　Fields');
    expect(summary.text).toContain('第 4 页　Validation');
    expect(labels(summary)).toEqual(['上一页：要点', '下一页：Fields', '拒绝', '批准实施']);
    const middle = renderApprovalNotice({ item, page: 2 });
    expect(middle.reading_rich_html).toContain('<b>Bold</b>');
    expect(middle.text).not.toContain('**');
    expect(labels(middle)).toContain('下一页：Validation');
    expect(labels(middle)).toContain('批准实施');
    const last = renderApprovalNotice({ item, page: 3 });
    expect(last.text).toContain('│ Check：Test；Result：Pass');
    expect(labels(last)).toEqual(['上一页：Fields', '回到要点', '拒绝', '批准实施']);
    expect(renderApprovalNotice({ item, page: 3 }, '已批准实施').inline_keyboard).toEqual([]);
  });
  it('offers the full plan from every key page when the key points run long', () => {
    item.design = { ...item.design!, brief: '要点很长。'.repeat(500), planContent: '## Fields\n\nplan' };
    item.acceptance = Array.from({ length: 12 }, (_, index) => ({
      id: `c${index + 1}`,
      text: '验收条件说明'.repeat(10),
      check: 'code' as const,
      state: 'open' as const,
    }));
    const first = renderApprovalNotice({ item, page: 0 });
    const labels = first.inline_keyboard.flat().map((b) => b.text);
    expect(labels).toContain('下一页：要点（续）');
    expect(labels).toContain('看完整方案');
    expect(labels).toContain('批准实施');
  });
  it('does not cut a long first sentence: the headline is generic and the whole brief follows', () => {
    const long = '把基础镜像升到最新的补丁版本并重建所有容器'.repeat(6);
    item.design = { ...item.design!, brief: `${long}，之后再看日志` };
    const first = renderApprovalNotice({ item, page: 0 });
    expect(first.text.startsWith('要你决定这份方案\n')).toBe(true);
    expect(first.text).toContain(`${long}，之后再看日志`);
    expect(first.text).not.toContain('…');
    expect(first.reading_rich_html.startsWith('<b>要你决定这份方案</b>')).toBe(true);
    item.design = { ...item.design!, brief: long };
    expect(renderApprovalNotice({ item, page: 0 }).text).toContain(long);
    item.design = { ...item.design!, brief: '要不要升级。细节在这里。' };
    const short = renderApprovalNotice({ item, page: 0 });
    expect(short.text.startsWith('要你决定：要不要升级\n')).toBe(true);
    expect(short.text).toContain('细节在这里。');
  });
  it('labels pages without an ellipsis', () => {
    item.design = { ...item.design!, planContent: '## ' + '很长的章节标题'.repeat(8) + '\n\nplan' };
    const labels = renderApprovalNotice({ item, page: 1 })
      .inline_keyboard.flat()
      .map((b) => b.text);
    for (const label of labels) expect(label).not.toContain('…');
  });
  it('opens a request from before briefs with the opening page of its first chapter', () => {
    item.design = {
      ...item.design!,
      brief: undefined,
      planContent: '## Fields\n\n' + '字段说明。'.repeat(400) + '\n\n## Validation\n\nchecks',
    };
    const first = renderApprovalNotice({ item, page: 0 });
    expect(first.text).toContain('Fields');
    expect(Array.from(first.text).length).toBeLessThan(1400);
    expect(first.inline_keyboard.flat().map((b) => b.text)).toContain('批准实施');
  });
  it('reserves visible page length for the item header, including long code pages', () => {
    item.design = {
      ...item.design!,
      brief: 'Demo '.repeat(60) + '。',
      planContent: '## Code\n\n```js\n' + 'const example = 1;\n'.repeat(1000) + '```',
    };
    let index = 0;
    while (true) {
      const page = renderApprovalNotice({ item, page: index++ });
      expect(Array.from(page.text).length).toBeLessThanOrEqual(1800);
      expect(Array.from(page.reading_rich_html).length).toBeLessThan(32768);
      const labels = page.inline_keyboard.flat().map((b) => b.text);
      expect(labels).toContain('批准实施');
      if (!labels.some((text) => text.startsWith('下一页') || text === '看完整方案')) break;
      expect(index).toBeLessThan(100);
    }
  });
});
