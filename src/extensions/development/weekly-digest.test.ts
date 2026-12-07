import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostExtensionCapabilities } from '../../shared/contracts/host-capabilities.js';
import { assertReadable } from '../../shared/notifications/readability.js';
import { WeeklyDigest, digestWeek, readDigestReply } from './weekly-digest.js';
import { WorkStore } from './store.js';

const MONDAY_MORNING = '2026-11-02T02:00:00Z';
const zone = 'Asia/Shanghai';
let dir: string;
let rows: Map<string, { content: string }>;
let capabilities: Pick<HostExtensionCapabilities, 'messages' | 'agent' | 'sessions'>;
let runTask: ReturnType<typeof vi.fn>;
let stopTask: ReturnType<typeof vi.fn>;
let notify: ReturnType<typeof vi.fn>;
let listTasks: ReturnType<typeof vi.fn>;
let live: boolean;
let rehearsal: boolean;
const target = {
  agentGroupId: 'admin_agent',
  sessionId: 'admin-session',
  channelType: 'telegram',
  platformId: 'telegram:-100',
  threadId: null,
};
const open = () => new WorkStore(path.join(dir, 'items.sqlite'));
const digest = () =>
  new WeeklyDigest({
    capabilities,
    openStore: open,
    stateFile: () => path.join(dir, 'digest.json'),
    target: () => target,
    isAdmin: (userId) => userId === 'telegram:1',
    itemsUrl: () => 'https://panel.test/runtime/development',
    deployed: () => live,
    timezone: () => zone,
    rehearsal: () => rehearsal,
  });

function register(title: string, acceptance: unknown[] = ['works']): string {
  const store = open();
  try {
    return store.create({
      title,
      kind: 'bug',
      module: 'mail',
      purpose: 'p',
      impact: 'i',
      description: 'd',
      acceptance: acceptance as never,
    }).id;
  } finally {
    store.close();
  }
}
function design(id: string) {
  const store = open();
  try {
    store.design(id, { size: 'small', scope: ['src/'], plan: 'p', topic: 't' }, 'r');
  } finally {
    store.close();
  }
}
function sent(): Array<{ id: string; kind: string; content: string }> {
  return vi.mocked(capabilities.messages.send).mock.calls.map((call) => call[2] as never);
}
function text(index = 0): string {
  return JSON.parse(sent()[index].content).text;
}
function run(engine: WeeklyDigest) {
  const request = runTask.mock.calls[0][1] as { id: string };
  return { id: request.id, session: 'inspector-session', bundle: () => engine.bundle(request.id, 'inspector-session') };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-20T00:00:00Z'));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-digest-'));
  rows = new Map();
  live = true;
  rehearsal = false;
  runTask = vi.fn(() => ({ sessionId: 'inspector-session', taskId: 'task-1', created: true }));
  stopTask = vi.fn();
  notify = vi.fn(async () => ({ messageId: 'x', created: true }));
  listTasks = vi.fn(() => [{ status: 'processing' }]);
  capabilities = {
    messages: {
      queued: vi.fn((_g, _s, id: string) => rows.has(id)),
      send: vi.fn((_g, _s, message: { id: string; content: string }) => {
        rows.set(message.id, { content: message.content });
      }),
      receipt: vi.fn(() => [
        { messageId: 'work-digest:2026-11-02', platformMessageId: 'telegram:-100:55', status: 'delivered' },
      ]),
      cancel: vi.fn(),
    },
    agent: { runTask, stopTask, notify },
    sessions: { query: { listTasks } },
  } as unknown as typeof capabilities;
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('when the digest is due', () => {
  it('is due from Monday 9:00 local time to the end of Tuesday, once per week', () => {
    expect(digestWeek(Date.parse('2026-11-02T00:59:00Z'), zone)).toEqual({ key: '2026-11-02', due: false });
    expect(digestWeek(Date.parse('2026-11-02T01:00:00Z'), zone)).toEqual({ key: '2026-11-02', due: true });
    expect(digestWeek(Date.parse('2026-11-03T15:00:00Z'), zone)).toEqual({ key: '2026-11-02', due: true });
    expect(digestWeek(Date.parse('2026-11-04T01:00:00Z'), zone)).toEqual({ key: '2026-11-02', due: false });
    expect(digestWeek(Date.parse('2026-11-08T17:00:00Z'), zone).key).toBe('2026-11-09');
  });

  it('waits before Monday morning and after Tuesday', () => {
    register('邮件摘要漏掉最新的邮件');
    vi.setSystemTime(new Date('2026-11-02T00:30:00Z'));
    digest().sync();
    vi.setSystemTime(new Date('2026-11-04T08:00:00Z'));
    digest().sync();
    expect(runTask).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
  });
});

describe('what the week holds', () => {
  it('counts only items registered in the past 7 days that are still proposed', () => {
    vi.setSystemTime(new Date('2026-10-24T00:00:00Z'));
    register('太旧的一件');
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    const fresh = register('本周新登记');
    const designed = register('已经设计过');
    design(designed);
    vi.setSystemTime(new Date(MONDAY_MORNING));
    const engine = digest();
    engine.sync();
    const bundle = run(engine).bundle();
    expect(bundle?.total).toBe(1);
    expect(bundle?.items.map((item) => item.id)).toEqual([fresh]);
  });

  it('does not list a deferred item as newly registered', () => {
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    const fresh = register('本周新登记');
    const deferred = register('分诊后先搁置');
    const store = open();
    try {
      store.transition(deferred, 'deferred', '等面板改完再看', undefined, undefined, '2026-12-01');
    } finally {
      store.close();
    }
    vi.setSystemTime(new Date(MONDAY_MORNING));
    const engine = digest();
    engine.sync();
    const bundle = run(engine).bundle();
    expect(bundle?.total).toBe(1);
    expect(bundle?.items.map((item) => item.id)).toEqual([fresh]);
  });

  it('lists at most five items', () => {
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    const ids = Array.from({ length: 8 }, (_, index) => register(`问题 ${index}`));
    vi.setSystemTime(new Date(MONDAY_MORNING));
    const engine = digest();
    engine.sync();
    const { id } = run(engine);
    const picks = ids.slice(0, 6).map((item) => ({ item, text: '一句话' }));
    expect(() => engine.submit(id, 'inspector-session', { picks })).toThrow(/1 to 5/);
    engine.submit(id, 'inspector-session', { picks: picks.slice(0, 5) });
    expect(text()).toContain('本周发现 8 个新问题，5 个值得你看');
    expect(text().match(/^\d\. /gm)).toHaveLength(5);
  });

  it('sends nothing for an empty week, even if an item arrives later in it', () => {
    vi.setSystemTime(new Date(MONDAY_MORNING));
    digest().sync();
    register('周一之后才登记');
    vi.setSystemTime(new Date('2026-11-03T02:00:00Z'));
    digest().sync();
    expect(runTask).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
  });

  it('sends nothing in a rehearsal installation', () => {
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    register('本周新登记');
    vi.setSystemTime(new Date(MONDAY_MORNING));
    rehearsal = true;
    digest().sync();
    expect(runTask).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
  });
});

describe('the message', () => {
  function weekWith(count: number): string[] {
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    const ids = Array.from({ length: count }, (_, index) => register(`问题 ${index}`));
    vi.setSystemTime(new Date(MONDAY_MORNING));
    return ids;
  }

  it('shows the inspector wording, a reply hint and the link, and is not sent again after a restart', () => {
    const ids = weekWith(3);
    const engine = digest();
    engine.sync();
    engine.submit(run(engine).id, 'inspector-session', {
      picks: [
        { item: ids[1], text: '邮件摘要偶尔漏掉最新的邮件' },
        { item: ids[0], text: '天气推送有时重复' },
      ],
    });
    expect(text()).toBe(
      [
        '本周发现 3 个新问题，2 个值得你看',
        '1. 邮件摘要偶尔漏掉最新的邮件',
        '2. 天气推送有时重复',
        '',
        '回复“做第 2 个”就开始。',
      ].join('\n'),
    );
    assertReadable(text(), { maxLength: 600 });
    const message = sent()[0];
    expect(message).toMatchObject({ id: 'work-digest:2026-11-02', kind: 'chat' });
    expect(JSON.parse(message.content).inline_keyboard).toEqual([
      [{ text: '查看全部', url: 'https://panel.test/runtime/development' }],
    ]);

    engine.sync();
    digest().sync();
    expect(sent()).toHaveLength(1);
    expect(runTask).toHaveBeenCalledTimes(1);

    rows.clear();
    digest().sync();
    digest().sync();
    expect(sent()).toHaveLength(2);
    expect(sent()[1].id).toBe(message.id);
  });

  it('sends only the count and the link when the wording is not fit for a phone', () => {
    const ids = weekWith(2);
    const engine = digest();
    engine.sync();
    engine.submit(run(engine).id, 'inspector-session', {
      picks: [{ item: ids[0], text: '修复 src/core/router.ts 里的 DEV-12345 问题' }],
    });
    expect(text()).toBe('本周发现 2 个新问题\n在开发事项页查看。');
    expect(text()).not.toContain('router');
    expect(text()).not.toContain('问题 0');
    expect(sent()).toHaveLength(1);
  });

  it('refuses a result naming an item it was not given, so the inspector can repair it', () => {
    weekWith(1);
    const engine = digest();
    engine.sync();
    expect(() =>
      engine.submit(run(engine).id, 'inspector-session', { picks: [{ item: 'OTHER-1', text: '一句话' }] }),
    ).toThrow(/id from the items/);
    expect(() => engine.submit(run(engine).id, 'someone-else', { picks: [] })).toThrow(/Unknown digest run/);
    expect(sent()).toHaveLength(0);
  });

  it('falls back to the count and the link when the inspector does not answer in time', () => {
    weekWith(4);
    const engine = digest();
    engine.sync();
    vi.setSystemTime(new Date(Date.parse(MONDAY_MORNING) + 5 * 60_000));
    engine.sync();
    expect(sent()).toHaveLength(0);
    vi.setSystemTime(new Date(Date.parse(MONDAY_MORNING) + 11 * 60_000));
    engine.sync();
    expect(stopTask).toHaveBeenCalledWith('problem_inspector', 'inspector-session', 'task-1');
    expect(text()).toBe('本周发现 4 个新问题\n在开发事项页查看。');
    engine.sync();
    expect(sent()).toHaveLength(1);
  });

  it('falls back when the task ended without a result, or could not be started', () => {
    weekWith(2);
    const ended = digest();
    ended.sync();
    listTasks.mockReturnValue([{ status: 'failed' }]);
    ended.sync();
    expect(text()).toBe('本周发现 2 个新问题\n在开发事项页查看。');

    rows.clear();
    vi.mocked(capabilities.messages.send).mockClear();
    fs.rmSync(path.join(dir, 'digest.json'));
    runTask.mockImplementation(() => {
      throw new Error('no such agent group');
    });
    digest().sync();
    expect(text()).toBe('本周发现 2 个新问题\n在开发事项页查看。');
  });

  it('adds one line for live changes whose production check has gone unrecorded for over a day', () => {
    vi.setSystemTime(new Date('2026-10-25T00:00:00Z'));
    register('等生产核对', [
      'works',
      { text: 'sent', check: 'production', via: '/api/runtime-board/events?kinds=a.b' },
    ]);
    register('也在等', ['works', { text: 'sent', check: 'production', via: '/api/runtime-board/events?kinds=a.b' }]);
    vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
    register('刚登记的');
    vi.setSystemTime(new Date(MONDAY_MORNING));
    const engine = digest();
    engine.sync();
    vi.setSystemTime(new Date(Date.parse(MONDAY_MORNING) + 11 * 60_000));
    engine.sync();
    expect(text()).toBe('本周发现 1 个新问题\n在开发事项页查看。\n另有 2 项已上线的改动还没核对完。');
  });

  it('leaves the production line out when nothing is waiting or nothing is live', () => {
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    register('登记了生产条件', [
      'works',
      { text: 'sent', check: 'production', via: '/api/runtime-board/events?kinds=a.b' },
    ]);
    register('没有生产条件');
    vi.setSystemTime(new Date(MONDAY_MORNING));
    live = false;
    const engine = digest();
    engine.sync();
    vi.setSystemTime(new Date(Date.parse(MONDAY_MORNING) + 11 * 60_000));
    engine.sync();
    expect(text()).toBe('本周发现 2 个新问题\n在开发事项页查看。');
  });
});

describe('replying to pick an item', () => {
  const reply = (words: string, userId = 'telegram:1', quoted = 'telegram:-100:55', session = 'admin-session') =>
    ({
      branch: 'reply-target',
      text: words,
      userId,
      quotedPlatformMessageId: quoted,
      event: { channelType: 'telegram', platformId: 'telegram:-100', threadId: null, message: { id: `m-${words}` } },
      deliveryAddress: { platformId: 'telegram:-100', channelType: 'telegram', threadId: null },
      session: { id: session, agent_group_id: 'admin_agent' },
    }) as unknown as Parameters<WeeklyDigest['interceptReply']>[0];

  function sentDigest() {
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    const ids = [register('问题 0'), register('问题 1'), register('问题 2')];
    vi.setSystemTime(new Date(MONDAY_MORNING));
    const engine = digest();
    engine.sync();
    engine.submit(run(engine).id, 'inspector-session', {
      picks: [
        { item: ids[2], text: '第一件' },
        { item: ids[0], text: '第二件' },
      ],
    });
    return { engine, ids };
  }

  it('reads one clear pick, and tells apart several, unclear and unrelated replies', () => {
    for (const [words, number] of [
      ['做第 2 个', 2],
      ['好，做第二个吧', 2],
      ['开始第3件', 3],
      ['做第十个', 10],
    ] as const)
      expect(readDigestReply(words)).toEqual({ kind: 'pick', number });
    for (const words of [
      '做第 2、3 个',
      '开始第 1 个和第 4 个',
      '做第 1 个，第 2 个',
      '做第2个和3个',
      '做第 2、3、4 个',
      '做第 2 个，3 也做',
    ])
      expect(readDigestReply(words)).toEqual({ kind: 'several' });
    for (const words of [
      '做第 2 个吗',
      '要不要做第 2 个',
      '是否做第 2 个？',
      '做第 2 个?',
      '不要做第 2 个',
      '第 2 个',
      '先看看再做第 2 个',
      '做第 2 个的时候小心',
    ])
      expect(readDigestReply(words)).toEqual({ kind: 'unclear' });
    for (const words of ['谢谢', '这周怎么这么多', '第一次看到这个'])
      expect(readDigestReply(words)).toEqual({ kind: 'other' });
  });

  it('hands the item and the user words to the admin agent, and changes no item', async () => {
    const { engine, ids } = sentDigest();
    expect(await engine.interceptReply(reply('做第 2 个'))).toEqual({ handled: true });
    expect(notify).toHaveBeenCalledTimes(1);
    const [group, session, message, options] = notify.mock.calls[0] as unknown as [
      string,
      string,
      { id: string; kind: string; content: string; authenticatedActorUserId: string },
      unknown,
    ];
    expect([group, session]).toEqual(['admin_agent', 'admin-session']);
    expect(options).toBeUndefined();
    expect(message).toMatchObject({
      id: 'work-digest-pick:m-做第 2 个',
      kind: 'chat',
      authenticatedActorUserId: 'telegram:1',
    });
    const body = JSON.parse(message.content).text as string;
    expect(body).toContain(ids[0]);
    expect(body).toContain('做第 2 个');
    const store = open();
    try {
      expect(store.get(ids[0]).item.status).toBe('proposed');
    } finally {
      store.close();
    }
  });

  it('answers a reply that cannot be understood or is out of range, and starts nothing', async () => {
    const { engine } = sentDigest();
    vi.mocked(capabilities.messages.send).mockClear();
    expect(await engine.interceptReply(reply('第 2 个'))).toEqual({ handled: true });
    expect(await engine.interceptReply(reply('做第 3 个'))).toEqual({ handled: true });
    expect(await engine.interceptReply(reply('做第 1、2 个'))).toEqual({ handled: true });
    expect(await engine.interceptReply(reply('做第 2 个吗'))).toEqual({ handled: true });
    expect(notify).not.toHaveBeenCalled();
    expect(text(0)).toBe('没看懂要做哪一个，回复‘做第 2 个’这样的话就行。');
    expect(text(1)).toBe('这份汇总只有 2 件，回复‘做第 2 个’这样的话就行。');
    expect(text(2)).toBe('一次只能开始一个，回复‘做第 2 个’这样的话就行。');
    expect(text(3)).toBe('没看懂要做哪一个，回复‘做第 2 个’这样的话就行。');
  });

  it('leaves a reply that does not pick a number to the agent', async () => {
    const { engine } = sentDigest();
    vi.mocked(capabilities.messages.send).mockClear();
    expect(await engine.interceptReply(reply('谢谢，这个为什么会重复？'))).toEqual({
      handled: false,
    });
    expect(await engine.interceptReply(reply('能多讲讲天气那条吗'))).toEqual({ handled: false });
    expect(notify).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
  });

  it('leaves other people, other messages and other chats to the agent', async () => {
    const { engine } = sentDigest();
    vi.mocked(capabilities.messages.send).mockClear();
    expect(await engine.interceptReply(reply('做第 2 个', 'telegram:2'))).toEqual({ handled: false });
    expect(await engine.interceptReply(reply('做第 2 个', 'telegram:1', 'telegram:-100:90'))).toEqual({
      handled: false,
    });
    expect(await engine.interceptReply(reply('做第 2 个', 'telegram:1', 'telegram:-100:55', 'other-session'))).toEqual({
      handled: false,
    });
    expect(await engine.interceptReply(reply('   '))).toEqual({ handled: false });
    expect(notify).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(0);
  });

  it('does not number a digest that carries only the count', async () => {
    vi.setSystemTime(new Date('2026-10-30T00:00:00Z'));
    register('问题');
    vi.setSystemTime(new Date(MONDAY_MORNING));
    const engine = digest();
    engine.sync();
    vi.setSystemTime(new Date(Date.parse(MONDAY_MORNING) + 11 * 60_000));
    engine.sync();
    expect(await engine.interceptReply(reply('做第 1 个'))).toEqual({ handled: false });
  });

  it('lets the reply through as an ordinary message when the hand-over fails', async () => {
    const { engine } = sentDigest();
    notify.mockRejectedValue(new Error('down'));
    expect(await engine.interceptReply(reply('做第 1 个'))).toEqual({ handled: false });
  });
});
