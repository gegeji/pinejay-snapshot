import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { assertReadable } from '../../shared/notifications/readability.js';
import {
  ConditionReminders,
  renderConditionReminder,
  reportConditionProblem,
  SweepInterval,
  FileChanges,
} from './condition-reminders.js';
import { WorkStore } from './store.js';

const DAY = 86_400_000;
let dir: string;
let rows: Map<string, { content: string }>;
let messages: HostExtensionCapabilities['messages'];
let live: boolean;
let target: { agentGroupId: string; sessionId: string; channelType: string; platformId: string; threadId: null } | null;
const open = () => new WorkStore(path.join(dir, 'items.sqlite'));
const engine = () =>
  new ConditionReminders({
    capabilities: { messages },
    openStore: open,
    stateFile: () => path.join(dir, 'reminders.json'),
    target: () => target,
    deployed: () => live,
  });
const via = '/api/runtime-board/events?kinds=daily-phrase.sent';

function passedItem(notBefore: string): string {
  const store = open();
  try {
    const item = store.create({
      title: '每日词组迁成扩展',
      kind: 'debt',
      module: 'a',
      purpose: 'b',
      impact: 'c',
      description: 'd',
      acceptance: [
        'e',
        { text: '第二天 08:00 送达', check: 'user', label: 'Look at it', notBefore },
        { text: '生产送达回执', check: 'production', via },
      ],
    });
    const pending = store.design(item.id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
    store.decideApproval(item.id, pending.approval!.id, 'approved', 'owner');
    pass(store, item.id);
    return item.id;
  } finally {
    store.close();
  }
}
let sessions = 0;
function pass(store: WorkStore, id: string) {
  const report = {
    summary: 'done',
    changes: ['a'],
    evidence: ['b'],
    remaining: [],
    revision: 'a'.repeat(40),
    usage: { inputTokens: null, cachedTokens: null, outputTokens: null },
  };
  for (const [role, agent] of [
    ['implementation', 'impl'],
    ['verification', 'review'],
  ] as const) {
    const session = `claude-${Date.now()}-${agent}${(sessions += 1)}`;
    store.recordSession({ id: session, tool: 'claude', cwd: dir, branch: 'main' });
    store.finish(
      store.claim({ itemId: id, role, agent, session, topic: 't', worktree: dir }).id,
      role === 'verification' ? { ...report, verdict: 'pass', acceptanceEvidence: ['ok'] } : report,
    );
  }
  store.complete(id, report.revision);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'condition-reminders-'));
  rows = new Map();
  live = true;
  messages = {
    queued: vi.fn((_g, _s, id: string) => rows.has(id)),
    send: vi.fn((_g, _s, message: { id: string; content: string }) => {
      rows.set(message.id, { content: message.content });
    }),
    cancel: vi.fn(() => 'cancelled'),
  } as unknown as HostExtensionCapabilities['messages'];
  target = {
    agentGroupId: 'admin_agent',
    sessionId: 'admin-session',
    channelType: 'telegram',
    platformId: 'telegram:-100',
    threadId: null,
  };
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('asks the admin channel once per due user condition, across restarts', () => {
  const notBefore = '2026-10-02T00:00:00.000Z';
  const id = passedItem(notBefore);
  engine().sync();
  expect(messages.send).not.toHaveBeenCalled();

  vi.setSystemTime(Date.parse(notBefore) + DAY);
  const reminders = engine();
  reminders.sync();
  expect(messages.send).toHaveBeenCalledTimes(1);
  const [group, session, message] = vi.mocked(messages.send).mock.calls[0] as unknown as [
    string,
    string,
    { id: string; kind: string; platformId: string; content: string },
  ];
  expect([group, session]).toEqual(['admin_agent', 'admin-session']);
  expect(message).toMatchObject({ id: `work-condition-due:${id}:c2`, kind: 'chat', platformId: 'telegram:-100' });
  expect(JSON.parse(message.content).text).toContain('第二天 08:00 送达');

  reminders.sync();
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(1);

  rows.clear();
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(2);
  expect(vi.mocked(messages.send).mock.calls[1][2]).toMatchObject({ id: message.id });
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(2);
});

it('says nothing about production conditions', () => {
  const store = open();
  const item = store.create({
    title: '只有生产条件',
    kind: 'bug',
    module: 'a',
    purpose: 'b',
    impact: 'c',
    description: 'd',
    acceptance: ['e', { text: '生产送达回执', check: 'production', via }],
  });
  const pending = store.design(item.id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
  store.decideApproval(item.id, pending.approval!.id, 'approved', 'owner');
  pass(store, item.id);
  store.close();
  engine().sync();
  expect(messages.send).not.toHaveBeenCalled();
});

it('waits until the reviewed code is running', () => {
  const notBefore = '2026-10-02T00:00:00.000Z';
  passedItem(notBefore);
  vi.setSystemTime(Date.parse(notBefore) + DAY);
  live = false;
  engine().sync();
  expect(messages.send).not.toHaveBeenCalled();
  live = true;
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(1);
});

it('does not ask about a paused item until the pause lifts', () => {
  const notBefore = '2026-10-02T00:00:00.000Z';
  const id = passedItem(notBefore);
  vi.setSystemTime(Date.parse(notBefore) + DAY);
  let store = open();
  store.pause(id, { kind: 'waiting-user', reason: '暂停', by: 'owner' });
  store.close();
  engine().sync();
  expect(messages.send).not.toHaveBeenCalled();
  store = open();
  store.unpause(id, '继续');
  store.close();
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(1);
});

it('does not ask again after a new review of the same open condition', () => {
  const notBefore = '2026-10-02T00:00:00.000Z';
  const id = passedItem(notBefore);
  vi.setSystemTime(Date.parse(notBefore) + DAY);
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(1);

  let store = open();
  store.transition(id, 'ready', 'reproduced in production');
  store.close();
  engine().sync();
  expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'reminders.json'), 'utf8')).reminded)).toEqual([
    `${id}:c2`,
  ]);

  store = open();
  pass(store, id);
  store.close();
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(1);
});

it('folds per-round state from older versions without asking again, and drops production entries', () => {
  const notBefore = '2026-10-02T00:00:00.000Z';
  const id = passedItem(notBefore);
  vi.setSystemTime(Date.parse(notBefore) + DAY);
  const saved = (key: string, condition: string, check: string, round: number) => [
    key,
    {
      messageId: `work-condition-due:${id}:${condition}:${round}`,
      item: id,
      condition,
      check,
      token: 'a'.repeat(16),
      target,
    },
  ];
  fs.writeFileSync(
    path.join(dir, 'reminders.json'),
    JSON.stringify({
      reminded: Object.fromEntries([
        saved(`${id}:c2:1`, 'c2', 'user', 1),
        saved(`${id}:c2:2`, 'c2', 'user', 2),
        saved(`${id}:c3:2`, 'c3', 'production', 2),
      ]),
    }),
  );
  rows.set(`work-condition-due:${id}:c2:2`, { content: '{}' });
  engine().sync();
  expect(messages.send).not.toHaveBeenCalled();
  expect(messages.cancel).toHaveBeenCalledWith(
    'admin_agent',
    'admin-session',
    `work-condition-due:${id}:c3:2`,
    'no longer sent',
  );
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'reminders.json'), 'utf8')).reminded;
  expect(Object.keys(state)).toEqual([`${id}:c2`]);
  expect(state[`${id}:c2`].messageId).toBe(`work-condition-due:${id}:c2:2`);
});

it('waits for the admin channel and forgets conditions once resolved', () => {
  const notBefore = '2026-10-02T00:00:00.000Z';
  const id = passedItem(notBefore);
  vi.setSystemTime(Date.parse(notBefore) + DAY);
  target = null;
  engine().sync();
  expect(messages.send).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(dir, 'reminders.json'))).toBe(false);

  target = {
    agentGroupId: 'admin_agent',
    sessionId: 'admin-session',
    channelType: 'telegram',
    platformId: 'telegram:-100',
    threadId: null,
  };
  engine().sync();
  expect(messages.send).toHaveBeenCalledTimes(1);

  const store = open();
  store.confirmCondition(id, 'c2', 'operator');
  store.close();
  Object.assign(messages, { receipt: vi.fn(() => []) });
  engine().sync();
  expect(JSON.parse(fs.readFileSync(path.join(dir, 'reminders.json'), 'utf8'))).toEqual({ reminded: {} });
  expect(messages.send).toHaveBeenCalledTimes(1);
});

describe('user condition buttons', () => {
  function userItem(): string {
    const store = open();
    try {
      const item = store.create({
        title: '摘要按时段',
        kind: 'bug',
        module: 'a',
        purpose: 'b',
        impact: 'c',
        description: 'd',
        acceptance: ['e', { text: '读起来按时段', check: 'user', label: 'Look at it' }],
      });
      const pending = store.design(item.id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
      store.decideApproval(item.id, pending.approval!.id, 'approved', 'owner');
      pass(store, item.id);
      return item.id;
    } finally {
      store.close();
    }
  }
  let receipts: Map<string, { status: string; platformMessageId: string | null }>;
  beforeEach(() => {
    receipts = new Map();
    Object.assign(messages, {
      receipt: vi.fn((_g, _s, ids: string[]) =>
        ids.flatMap((id) => (receipts.has(id) ? [{ messageId: id, deliveredAt: null, ...receipts.get(id)! }] : [])),
      ),
      cancel: vi.fn(() => 'cancelled'),
    });
  });
  const buttons = () =>
    new ConditionReminders({
      capabilities: { messages },
      openStore: open,
      stateFile: () => path.join(dir, 'reminders.json'),
      target: () => target,
      isAdmin: (userId) => userId === 'telegram:1',
      itemUrl: (id) => `https://panel.test/runtime/development/${id}`,
      deployed: () => live,
    });
  function callback(data: string, from = 1, messageId = 77) {
    const ctx = {
      callback: { id: 'cb', data, from: { id: from }, message: { chat: { id: -100 }, message_id: messageId } },
      toast: vi.fn(async () => undefined),
      replaceKeyboard: vi.fn(async () => undefined),
    };
    return ctx as unknown as Parameters<ConditionReminders['callback']>[0] & typeof ctx;
  }

  it('confirms from the admin channel only through the delivered reminder', async () => {
    const id = userItem();
    buttons().sync();
    const [, , sent] = vi.mocked(messages.send).mock.calls[0] as unknown as [
      string,
      string,
      { id: string; content: string },
    ];
    const content = JSON.parse(sent.content);
    expect(content.inline_keyboard[1][0].url).toBe(`https://panel.test/runtime/development/${id}`);
    const data = content.inline_keyboard[0][0].callback_data as string;
    expect(data).toMatch(/^wfc:[a-f0-9]{16}:y$/);
    expect(content.inline_keyboard[0].map((button: { text: string }) => button.text)).toEqual(['没问题', '有问题']);
    expect(content.inline_keyboard[0][1].callback_data).toMatch(/^wfc:[a-f0-9]{16}:n$/);
    receipts.set(sent.id, { status: 'delivered', platformMessageId: 'telegram:-100:77' });

    const stranger = callback(data, 2);
    await buttons().callback(stranger);
    expect(stranger.toast).toHaveBeenCalledWith(expect.stringContaining('admin'), true);
    const otherMessage = callback(data, 1, 78);
    await buttons().callback(otherMessage);
    expect(otherMessage.toast).toHaveBeenCalledWith(expect.stringContaining('失效'), true);

    const admin = callback(data);
    await buttons().callback(admin);
    expect(admin.replaceKeyboard).toHaveBeenCalledWith({ inline_keyboard: [] }, '已确认，谢谢。');
    const store = open();
    try {
      expect(store.get(id).item).toMatchObject({ status: 'done' });
      expect(store.get(id).item.acceptance[1].evidence).toMatchObject({
        by: 'telegram:1',
        origin: { channel: 'telegram', messageId: 77 },
      });
    } finally {
      store.close();
    }
  });

  it('retires the Telegram button once the user decides on the website', () => {
    const id = userItem();
    buttons().sync();
    const sentId = (vi.mocked(messages.send).mock.calls[0][2] as { id: string }).id;
    receipts.set(sentId, { status: 'delivered', platformMessageId: 'telegram:-100:77' });
    const store = open();
    store.confirmCondition(id, 'c2', 'operator');
    store.close();
    buttons().sync();
    const edit = vi.mocked(messages.send).mock.calls.at(-1)![2] as { id: string; content: string };
    expect(JSON.parse(edit.content)).toMatchObject({
      operation: 'edit',
      messageId: 'telegram:-100:77',
      inline_keyboard: [],
    });
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'reminders.json'), 'utf8')).reminded)).toHaveLength(1);
    receipts.set(edit.id, { status: 'delivered', platformMessageId: 'telegram:-100:77' });
    buttons().sync();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'reminders.json'), 'utf8'))).toEqual({ reminded: {} });
  });

  describe('when the user says something is wrong', () => {
    function pressed() {
      const id = userItem();
      buttons().sync();
      const [, , sent] = vi.mocked(messages.send).mock.calls[0] as unknown as [
        string,
        string,
        { id: string; content: string },
      ];
      receipts.set(sent.id, { status: 'delivered', platformMessageId: 'telegram:-100:77' });
      const content = JSON.parse(sent.content);
      return { id, sent, problem: content.inline_keyboard[0][1].callback_data as string };
    }
    const reply = (text: string, userId = 'telegram:1', quoted = 'telegram:-100:77') =>
      ({
        branch: 'reply-target',
        text,
        userId,
        quotedPlatformMessageId: quoted,
        event: { channelType: 'telegram', platformId: 'telegram:-100', threadId: null },
        session: { id: 'admin-session' },
      }) as unknown as Parameters<ConditionReminders['interceptReply']>[0];

    it('asks for the reason in place, then records a reply to that message and pauses the item', async () => {
      const { id, sent, problem } = pressed();
      const engine = buttons();
      const ctx = Object.assign(callback(problem), { editMessageText: vi.fn(async () => undefined) });
      await engine.callback(ctx);
      const edit = (ctx.editMessageText.mock.calls as unknown as unknown[][])[0][0] as {
        text: string;
        reply_markup: { inline_keyboard: unknown[][] };
      };
      expect(edit.text).toBe('哪里不对？\n回复这条消息说一句就行，我记下来交给 agent 处理。');
      assertReadable(edit.text, { maxLength: 120 });
      expect(edit.reply_markup.inline_keyboard[0]).toHaveLength(1);

      expect(await engine.interceptReply(reply('预览一直不动', 'telegram:2'))).toEqual({ handled: false });
      expect(await engine.interceptReply(reply('预览一直不动', 'telegram:1', 'telegram:-100:90'))).toEqual({
        handled: false,
      });
      expect(await engine.interceptReply(reply('  '))).toEqual({ handled: false });

      expect(await engine.interceptReply(reply('预览一直不动'))).toEqual({ handled: true });
      const store = open();
      try {
        const { item } = store.get(id);
        expect(item.pause).toMatchObject({ kind: 'waiting-external', by: 'telegram:1' });
        expect(item.pause?.reason).toBe('用户反馈有问题：预览一直不动');
        expect(item.acceptance[1].state).toBe('open');
      } finally {
        store.close();
      }
      const closing = vi.mocked(messages.send).mock.calls.at(-1)![2] as { id: string; content: string };
      expect(closing.id).toBe(`${sent.id}:edit:reported`);
      expect(JSON.parse(closing.content)).toMatchObject({
        operation: 'edit',
        messageId: 'telegram:-100:77',
        inline_keyboard: [],
        text: '已记下你的反馈\n这件事先暂停，等 agent 处理。',
        reading_rich_html: '<b>已记下你的反馈</b><br>这件事先暂停，等 agent 处理。',
      });

      const sends = vi.mocked(messages.send).mock.calls.length;
      engine.sync();
      expect(vi.mocked(messages.send).mock.calls.length).toBe(sends);
      const late = callback(problem);
      await engine.callback(late);
      expect(late.toast).toHaveBeenCalledWith(expect.stringContaining('失效'), true);
    });

    it('retires the button when the problem is reported on the website, and asks again once after the pause', () => {
      const { id, sent } = pressed();
      const store = open();
      const condition = store.get(id).item.acceptance.find((c) => c.check === 'user')!;
      reportConditionProblem(store, id, condition.id, '预览一直不动', 'owner');
      store.close();
      buttons().sync();
      const closing = vi.mocked(messages.send).mock.calls.at(-1)![2] as { id: string; content: string };
      expect(closing.id).toBe(`${sent.id}:edit:reported`);
      expect(JSON.parse(closing.content)).toMatchObject({ operation: 'edit', inline_keyboard: [] });
      const afterReport = vi.mocked(messages.send).mock.calls.length;
      buttons().sync();
      expect(vi.mocked(messages.send).mock.calls.length).toBe(afterReport);

      const reopened = open();
      reopened.unpause(id, 'fixed');
      reopened.close();
      buttons().sync();
      buttons().sync();
      const calls = vi.mocked(messages.send).mock.calls;
      expect(calls.length).toBe(afterReport + 1);
      expect((calls.at(-1)![2] as unknown as { id: string }).id).toBe(`${sent.id}:r1`);
    });

    it('asks again once when the item comes back from the pause, and not twice', async () => {
      const { id, sent, problem } = pressed();
      const engine = buttons();
      await engine.callback(Object.assign(callback(problem), { editMessageText: vi.fn(async () => undefined) }));
      await engine.interceptReply(reply('预览一直不动'));
      const afterReport = vi.mocked(messages.send).mock.calls.length;

      engine.sync();
      buttons().sync();
      expect(vi.mocked(messages.send).mock.calls.length).toBe(afterReport);

      const store = open();
      store.unpause(id, 'fixed');
      store.close();
      buttons().sync();
      const calls = vi.mocked(messages.send).mock.calls;
      expect(calls.length).toBe(afterReport + 1);
      const again = calls.at(-1)![2] as unknown as { id: string; content: string };
      expect(again.id).toBe(`${sent.id}:r1`);
      const content = JSON.parse(again.content);
      expect(content.text).toContain('请你看一下');
      const data = content.inline_keyboard[0][0].callback_data as string;
      expect(data).not.toBe(problem.replace(/:n$/, ':y'));

      buttons().sync();
      buttons().sync();
      expect(vi.mocked(messages.send).mock.calls.length).toBe(afterReport + 1);

      receipts.set(again.id, { status: 'delivered', platformMessageId: 'telegram:-100:88' });
      const press = callback(data, 1, 88);
      await buttons().callback(press);
      expect(press.replaceKeyboard).toHaveBeenCalledWith({ inline_keyboard: [] }, '已确认，谢谢。');
      const old = callback(problem, 1, 77);
      await buttons().callback(old);
      expect(old.toast).toHaveBeenCalledWith(expect.stringContaining('失效'), true);
    });

    it('does not take the reason from a user who did not press the button', async () => {
      const { problem } = pressed();
      const engine = buttons();
      expect(await engine.interceptReply(reply('预览一直不动'))).toEqual({ handled: false });
      await engine.callback(Object.assign(callback(problem, 2), { editMessageText: vi.fn() }));
      expect(await engine.interceptReply(reply('预览一直不动'))).toEqual({ handled: false });
    });
  });
});

describe('reminder text', () => {
  it('reads as plain words, with a generic title for a condition registered without one', () => {
    const condition = {
      id: 'c5',
      text: '在和助手的私聊里问一个长问题，看回复过程是否正常。',
      check: 'user',
      state: 'open',
    } as const;
    const withTitle = renderConditionReminder(
      { ...condition, label: '私聊回复的实时预览' },
      'a'.repeat(16),
      'https://panel.test/x',
    );
    expect(withTitle.text).toBe('请你看一下：私聊回复的实时预览\n在和助手的私聊里问一个长问题，看回复过程是否正常。');
    expect(withTitle.inline_keyboard?.map((row) => row.map((button) => button.text))).toEqual([
      ['没问题', '有问题'],
      ['查看详情'],
    ]);
    assertReadable(withTitle.text, { maxLength: 300 });

    const legacy = renderConditionReminder(condition, 'a'.repeat(16));
    expect(legacy.reading_rich_html.startsWith('<b>请你看一下：请你确认一件事</b><br>')).toBe(true);
    expect(legacy.inline_keyboard).toHaveLength(1);
  });
});

describe('SweepInterval', () => {
  it('is due at once, then only after the interval', () => {
    const interval = new SweepInterval(1000);
    expect(interval.due(new Date(5000))).toBe(true);
    expect(interval.due(new Date(5999))).toBe(false);
    expect(interval.due(new Date(6000))).toBe(true);
  });
});

describe('FileChanges', () => {
  it('reports a change only when a file differs from the last look', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-changes-'));
    const file = path.join(dir, 'store');
    const changes = new FileChanges(() => [file, `${file}-wal`]);
    try {
      expect(changes.changed()).toBe(true);
      expect(changes.changed()).toBe(false);
      fs.writeFileSync(file, 'one');
      expect(changes.changed()).toBe(true);
      expect(changes.changed()).toBe(false);
      fs.writeFileSync(`${file}-wal`, 'two');
      expect(changes.changed()).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
