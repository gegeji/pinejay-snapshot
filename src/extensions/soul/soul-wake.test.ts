import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SoulJudgement } from '../../shared/contracts/shared/agent-runs-wire.js';
import type {
  AgentNotifyMessage,
  AgentNotifyOptions,
  InboundMessageStatus,
  RunTaskRequest,
  SessionReply,
  TaskRow,
} from '../../shared/contracts/host-capabilities.js';
import type { RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { closeFeedDb, openFeedDb } from '../feeds/db.js';
import { saveGateOutcome } from '../email/gate-store.js';
import { insertEmailItems, selectMaxEmailId } from '../email/queries.js';
import { createSoulWake, loadSoulWakeState, localStamp, type SoulConversation } from './soul-wake.js';
import {
  hermesReviewSource,
  lastingIssueSource,
  mailSource,
  nmemThreadSource,
  waitingSource,
  type FiringIssue,
  type HandedReview,
  type ListedThread,
  type WaitingItem,
  type WakeSource,
} from './wake-sources.js';

const TZ = 'Asia/Shanghai';
const PRIVATE_CHAT = { platformId: 'telegram:42', channelType: 'telegram', threadId: null };

let tmpDir: string;
let db: ReturnType<typeof openFeedDb>;
let tasks: RunTaskRequest[];
let events: RecordRuntimeEventInput[];
let statuses: Map<string, InboundMessageStatus['status']>;
let replies: Map<string, SessionReply[]>;
let judgements: Map<string, SoulJudgement>;
let notified: Array<{ sessionId: string; message: AgentNotifyMessage; options?: AgentNotifyOptions }>;
let privateSendsToday: number;
let resolved: number;
let liveTasks: TaskRow[];
let paused: string[];
let resumed: string[];
let switches: { on: boolean };
let conversation: SoulConversation;
let threads: ListedThread[];
let firing: FiringIssue[];
let waiting: WaitingItem[];
let handed: HandedReview[];
let seq = 0;

function addMail(input: { from?: string; subject: string; fetchedAt: string; urgent?: boolean }): number {
  seq += 1;
  insertEmailItems(db, [
    {
      account: 'school',
      account_label: 'School',
      message_id: `<m${seq}@example.test>`,
      from_email: input.from ?? 'office@course.example',
      subject: input.subject,
      body: 'Body.',
      received_at: input.fetchedAt,
      fetched_at: input.fetchedAt,
    },
  ]);
  const id = (db.prepare('SELECT MAX(id) AS id FROM email_items').get() as { id: number }).id;
  if (input.urgent) db.prepare('UPDATE email_items SET urgent_pushed_at = ? WHERE id = ?').run(input.fetchedAt, id);
  return id;
}

function screen(id: number, verdict: 'normal' | 'suspicious', deadlines: string[] = []): void {
  saveGateOutcome(
    db,
    id,
    {
      verdict,
      suspicionKinds: verdict === 'suspicious' ? ['addresses_assistant'] : [],
      category: 'school',
      deadlines,
      userAction: null,
      failure: null,
      durationMs: 1,
      usage: null,
    },
    { model: 'test', promptVersion: 1, judgedAt: '2026-11-18T00:00:00Z' },
  );
}

const stamp = localStamp(TZ);

function sources(): WakeSource[] {
  return [
    mailSource({ feedDb: () => db, maxEmailId: selectMaxEmailId, stamp }),
    nmemThreadSource({ listThreads: async () => threads, isOwnThread: (id) => id.startsWith('sess-soul') }),
    lastingIssueSource({ firing: () => firing, stamp }),
    waitingSource({ waiting: () => waiting, stamp }),
    hermesReviewSource({
      maxEventId: () => Math.max(0, ...handed.map((h) => h.eventId)),
      handedAfter: (after) => handed.filter((h) => h.eventId > after),
    }),
  ];
}

function wake() {
  return createSoulWake({
    enabled: () => switches.on,
    timezone: () => TZ,
    sources,
    conversation: () => conversation,
    agent: {
      runTask: (_group, request) => {
        tasks.push(request);
        return { sessionId: `sess-run-${request.id}`, taskId: request.id, created: true };
      },
      notify: async (_group, sessionId, message, options) => {
        notified.push({ sessionId, message, options });
        statuses.set(message.id, 'pending');
        return { messageId: message.id, created: true };
      },
      pauseTask: (_group, _session, id) => {
        paused.push(id);
        return 1;
      },
      resumeTask: (_group, _session, id) => {
        resumed.push(id);
        return 1;
      },
    },
    sessions: {
      resolve: () => {
        resolved += 1;
        return { sessionId: 'sess-soul-new', created: true };
      },
    },
    query: {
      inboundStatus: (_group, _session, ids) =>
        ids.map((messageId) => ({
          messageId,
          status: statuses.get(messageId) ?? (messageId.startsWith('soul-wake-record-') ? 'missing' : 'pending'),
        })),
      replies: (_group, _session, id) => replies.get(id) ?? [],
      proactiveSendsSince: () => privateSendsToday,
      listTasks: () => liveTasks,
    },
    judgement: (taskId) => judgements.get(taskId) ?? null,
    stateFile: () => path.join(tmpDir, 'state', 'soul-wakes.json'),
    mailChecksFile: () => path.join(tmpDir, 'state', 'mail-checks.json'),
    recordEvent: (event) => events.push(event),
  });
}

const at = (minutes: number) => new Date(Date.parse('2026-11-18T06:00:00Z') + minutes * 60_000);

const judged = (decision: 'sent' | 'not-sent'): SoulJudgement => ({
  decision,
  reason: decision === 'sent' ? 'sent' : 'not-urgent',
  note: 'n',
  basis: [],
  read: { 'nmem-thread': 1 },
  calls: [{ tool: 'thread_search', calls: 1, failed: 0 }],
});

function finish(decision: 'sent' | 'not-sent' = 'not-sent'): string {
  const id = tasks.at(-1)!.id;
  statuses.set(id, 'completed');
  judgements.set(id, judged(decision));
  return id;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-soul-wake-'));
  db = openFeedDb(path.join(tmpDir, 'feed.db'));
  tasks = [];
  events = [];
  statuses = new Map();
  replies = new Map();
  judgements = new Map();
  notified = [];
  privateSendsToday = 0;
  resolved = 0;
  liveTasks = [];
  paused = [];
  resumed = [];
  switches = { on: true };
  conversation = {
    sessionId: 'sess-soul',
    logicalChannelId: 'soul',
    privateChat: { route: PRIVATE_CHAT, messagingGroupId: 'mg-dm' },
  };
  threads = [];
  firing = [];
  waiting = [];
  handed = [];
});

afterEach(() => {
  closeFeedDb(db);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Soul wakes', () => {
  it('starts every source at what exists now, and wakes nothing without anything new', async () => {
    addMail({ subject: 'Old notice', fetchedAt: '2026-11-17T01:00:00Z' });
    threads = [{ id: 'codex-1', title: 'Old', messages: 4, source: 'codex' }];
    firing = [
      { issueKey: 'k1', title: 'Old problem', firstSeenAt: '2026-11-17T00:00:00Z', occurrenceCount: 9, nextStep: null },
    ];
    waiting = [{ id: 'a1', kind: 'approval', text: 'Old approval', since: '2026-11-17T00:00:00Z' }];
    handed = [{ eventId: 3, itemId: 'hr-1', text: 'old review' }];
    const w = wake();
    await w.tick(at(0));
    await w.tick(at(40));
    expect(tasks).toEqual([]);
  });

  it('hands a screened mail batch over once, as a silent task in a run of its own routed to the private chat', async () => {
    const w = wake();
    await w.tick(at(0));
    const a = addMail({ subject: 'Report deadline', fetchedAt: at(0).toISOString() });
    const b = addMail({ from: 'ads@shop.example', subject: 'Sale', fetchedAt: at(0).toISOString() });
    screen(a, 'normal', ['2026-12-05T23:59']);
    screen(b, 'normal');
    await w.tick(at(1));
    expect(tasks).toEqual([]);
    await w.tick(at(3));
    await w.tick(at(4));
    expect(tasks).toHaveLength(1);
    const [task] = tasks;
    expect(task).toMatchObject({
      id: 'soul-wake-1',
      session: { kind: 'isolated-run', runKey: 'soul-wake:soul-wake-1' },
      route: PRIVATE_CHAT,
      suppressResultText: true,
      dedupe: 'task-id',
      extraContent: {
        proactive: 'soul-wake',
        proactive_sent_today: 0,
        soul_wake_sources: [{ source: 'mail', count: 2, origins: { School: 2 } }],
      },
    });
    expect(task.prompt).toContain('[Soul check] Something new to look at: new mail.');
    expect(task.prompt).toContain('```judgement');
    expect(task.prompt).toContain('thread_search');
    expect(task.prompt).toContain(`- id ${a}, 2026-11-18 14:00, from office@course.example, subject "Report deadline"`);
  });

  it('runs one wake at a time and merges what gathered into the next one', async () => {
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'One', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    expect(tasks).toHaveLength(1);
    screen(addMail({ subject: 'Two', fetchedAt: at(5).toISOString() }), 'normal');
    waiting = [{ id: 'a9', kind: 'approval', text: 'Install a package', since: at(6).toISOString() }];
    await w.tick(at(10));
    expect(tasks).toHaveLength(1);
    finish();
    await w.tick(at(11));
    await w.tick(at(12));
    expect(tasks).toHaveLength(2);
    expect(tasks[1].extraContent).toMatchObject({
      soul_wake_sources: [
        { source: 'mail', count: 1 },
        { source: 'waiting-for-user', count: 1, origins: { approvals: 1 } },
      ],
    });
    expect(tasks[1].prompt).toContain('new mail, things waiting for the user');
  });

  it('lets sources other than mail wait half an hour after the last wake', async () => {
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'One', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    finish();
    await w.tick(at(4));
    handed = [{ eventId: 1, itemId: 'hr-2', text: 'You fixed the same build error three times.' }];
    await w.tick(at(20));
    expect(tasks).toHaveLength(1);
    await w.tick(at(33));
    expect(tasks).toHaveLength(2);
    expect(tasks[1].prompt).toContain('You fixed the same build error three times.');
    expect(tasks[1].extraContent).toMatchObject({ soul_wake_sources: [{ source: 'hermes-review', count: 1 }] });
  });

  it('wakes nothing from 23:00 to 08:00 and hands the night over in one wake after 08:00', async () => {
    const night = (h: number) => new Date(Date.parse('2026-11-18T15:00:00Z') + h * 3_600_000);
    const w = wake();
    await w.tick(night(0));
    screen(addMail({ subject: 'Night one', fetchedAt: night(1).toISOString() }), 'normal');
    firing = [
      {
        issueKey: 'k2',
        title: 'Delivery fails',
        firstSeenAt: night(2).toISOString(),
        occurrenceCount: 14,
        nextStep: 'retrying',
      },
    ];
    await w.tick(night(5));
    expect(tasks).toEqual([]);
    await w.tick(night(9.1));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].extraContent).toMatchObject({
      soul_wake_sources: [
        { source: 'mail', count: 1 },
        { source: 'lasting-issue', count: 1 },
      ],
    });
  });

  it('records each settled wake with its reasons, the judgement and messages sent; failures as warns', async () => {
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'One', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    const first = tasks[0].id;
    statuses.set(first, 'completed');
    replies.set(first, [{ id: 'out-1', timestamp: at(4).toISOString(), content: '{"text":"Hi"}' }]);
    await w.tick(at(4));
    expect(events).toEqual([]);
    judgements.set(first, judged('sent'));
    await w.tick(at(5));
    expect(events).toEqual([
      expect.objectContaining({
        severity: 'info',
        taskId: first,
        detail: {
          kind: 'soul.wake',
          sources: [{ source: 'mail', count: 1, origins: { School: 1 } }],
          decision: 'sent',
          judgement: judged('sent'),
          sent: 1,
        },
      }),
    ]);

    screen(addMail({ subject: 'Two', fetchedAt: at(10).toISOString() }), 'normal');
    await w.tick(at(13));
    const second = tasks[1].id;
    statuses.set(second, 'failed');
    await w.tick(at(14));
    expect(events[1]).toMatchObject({
      severity: 'warn',
      detail: { kind: 'soul.wake-failed', wake: second, sent: 0, reason: 'task-failed' },
    });
  });

  it('settles a finished wake without a judgement after waiting two minutes for it', async () => {
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'One', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    statuses.set(tasks[0].id, 'completed');
    await w.tick(at(4));
    await w.tick(at(5));
    expect(events).toEqual([]);
    await w.tick(at(6));
    expect(events[0]).toMatchObject({ detail: { kind: 'soul.wake', decision: 'not-sent', judgement: null, sent: 0 } });
  });

  it('skips with a warn when no private chat is bound, instead of retrying', async () => {
    conversation = { ...conversation, privateChat: null };
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'One', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    await w.tick(at(4));
    expect(tasks).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({ severity: 'warn', detail: expect.objectContaining({ reason: 'no-private-chat' }) }),
    ]);
  });

  it('stops at the next tick when switched off, pausing quiet follow-ups until it is back on', async () => {
    const w = wake();
    await w.tick(at(0));
    liveTasks = [
      { id: 'f1', content: JSON.stringify({ prompt: 'x', proactive: 'follow-up' }) } as TaskRow,
      { id: 'r1', content: JSON.stringify({ prompt: 'remind me' }) } as TaskRow,
    ];
    switches.on = false;
    await w.tick(at(1));
    expect(paused).toEqual(['f1']);
    expect(loadSoulWakeState(path.join(tmpDir, 'state', 'soul-wakes.json')).cursors).toEqual({});
    screen(addMail({ subject: 'While off', fetchedAt: at(2).toISOString() }), 'normal');
    switches.on = true;
    await w.tick(at(10));
    expect(resumed).toEqual(['f1']);
    await w.tick(at(15));
    expect(tasks).toEqual([]);
  });

  it('carries the mail checks over: their cursor, the check still running and its messages', async () => {
    fs.mkdirSync(path.join(tmpDir, 'state'), { recursive: true });
    const lastId = addMail({ subject: 'Handed over before', fetchedAt: '2026-11-18T05:00:00Z' });
    fs.writeFileSync(
      path.join(tmpDir, 'state', 'mail-checks.json'),
      JSON.stringify({
        version: 1,
        cursor: lastId,
        inflight: null,
        pending: [{ taskId: 'soul-mail-wake-1-1', sessionId: 'sess-old', emails: 1, createdAt: at(-10).toISOString() }],
        records: [],
        pausedFollowUps: [],
      }),
    );
    const w = wake();
    statuses.set('soul-mail-wake-1-1', 'completed');
    judgements.set('soul-mail-wake-1-1', judged('not-sent'));
    await w.tick(at(0));
    expect(events[0]).toMatchObject({
      taskId: 'soul-mail-wake-1-1',
      detail: { kind: 'soul.wake', sources: [{ source: 'mail', count: 1 }] },
    });
    await w.tick(at(5));
    expect(tasks).toEqual([]);
  });

  it("writes what a settled wake sent into Soul's conversation, once, without waking it", async () => {
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'Room change', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    const check = finish('sent');
    replies.set(check, [
      {
        id: 'out-7',
        timestamp: '2026-11-18T06:04:00.000Z',
        content: JSON.stringify({ text: 'Room moved', body: 'Room moved to B2.', basis: '查了什么：课程邮件' }),
      },
    ]);
    await w.tick(at(5));
    expect(notified).toHaveLength(1);
    const [record] = notified;
    expect(record.sessionId).toBe('sess-soul');
    expect(record.options).toEqual({ trigger: false, wake: false });
    expect(record.message).toMatchObject({ id: 'soul-wake-record-out-7', kind: 'chat', route: PRIVATE_CHAT });
    const content = JSON.parse(record.message.content) as Record<string, string>;
    expect(content).toMatchObject({ sender: 'Soul check', proactive_record: 'soul-wake', soul_wake: check });
    expect(content.text).toBe(
      '[Check 2026-11-18 14:04] You sent the user this message from a background check:\nRoom moved to B2.\n\nBasis:\n查了什么：课程邮件',
    );
    await w.tick(at(6));
    expect(notified).toHaveLength(1);
  });

  it("creates Soul's conversation for a record when the private chat is bound but no session exists yet", async () => {
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'One', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    conversation = { ...conversation, sessionId: null };
    const id = finish('sent');
    replies.set(id, [{ id: 'out-1', timestamp: at(4).toISOString(), content: '{"text":"Hi"}' }]);
    await w.tick(at(5));
    expect(resolved).toBe(1);
    expect(notified.map((n) => n.sessionId)).toEqual(['sess-soul-new']);
  });

  it('tells a new wake how many proactive messages went out today elsewhere', async () => {
    privateSendsToday = 2;
    const w = wake();
    await w.tick(at(0));
    screen(addMail({ subject: 'One', fetchedAt: at(0).toISOString() }), 'normal');
    await w.tick(at(3));
    expect(tasks[0].extraContent).toMatchObject({ proactive_sent_today: 2 });
    const id = finish('sent');
    replies.set(id, [{ id: 'out-1', timestamp: at(4).toISOString(), content: '{"text":"Hi"}' }]);
    screen(addMail({ subject: 'Two', fetchedAt: at(10).toISOString() }), 'normal');
    privateSendsToday = 3;
    await w.tick(at(13));
    expect(notified).toHaveLength(1);
    expect(tasks[1].extraContent).toMatchObject({ proactive_sent_today: 3 });
  });
});

describe('Soul wake sources', () => {
  it('lists nmem threads that are new or grew since the last read, leaving out Soul’s own, every half hour', async () => {
    threads = [
      { id: 'codex-1', title: 'Index build', messages: 4, source: 'codex' },
      { id: 'sess-soul#1', title: 'Soul chat', messages: 10, source: 'nanoclaw' },
    ];
    const source = nmemThreadSource({
      listThreads: async () => threads,
      isOwnThread: (id) => id.startsWith('sess-soul'),
    });
    const cursors = {};
    await source.start(cursors, at(0));
    threads = [
      { id: 'cc-9', title: 'Paper draft', messages: 3, source: 'claude-code' },
      { id: 'codex-1', title: 'Index build', messages: 6, source: 'codex' },
      { id: 'sess-soul#1', title: 'Soul chat', messages: 12, source: 'nanoclaw' },
      { id: 'other-1', title: 'Imported', messages: 2, source: 'chatgpt' },
    ];
    expect(await source.find(cursors, at(10))).toBeNull();
    const finding = (await source.find(cursors, at(31)))!;
    expect(finding.entry).toEqual({ source: 'nmem-threads', count: 2, origins: { 'Claude Code': 1, Codex: 1 } });
    expect(finding.section).toContain('- cc-9, Claude Code, new, 3 messages');
    expect(finding.section).toContain('- codex-1, Codex, 2 new messages');
    finding.advance(cursors);
    expect(await source.find(cursors, at(62))).toBeNull();
  });

  it('hands over a firing issue once it has fired for half an hour, and again only after it recovered', async () => {
    const source = lastingIssueSource({ firing: () => firing, stamp });
    const cursors: { issues?: string[] } = {};
    source.start(cursors, at(0));
    firing = [
      { issueKey: 'k1', title: 'Delivery fails', firstSeenAt: at(0).toISOString(), occurrenceCount: 3, nextStep: null },
    ];
    expect(await source.find(cursors, at(20))).toBeNull();
    const finding = (await source.find(cursors, at(31)))!;
    expect(finding.entry).toEqual({ source: 'lasting-issue', count: 1, origins: {} });
    finding.advance(cursors);
    expect(await source.find(cursors, at(60))).toBeNull();
    firing = [];
    expect(await source.find(cursors, at(61))).toBeNull();
    expect(cursors.issues).toEqual([]);
  });

  it('hands over only the listed lasting issues and picks up the rest on the next check', async () => {
    const source = lastingIssueSource({ firing: () => firing, stamp });
    const cursors = {};
    source.start(cursors, at(0));
    firing = Array.from({ length: 21 }, (_, i) => ({
      issueKey: String(i + 1),
      title: `Problem ${i + 1}`,
      firstSeenAt: at(0).toISOString(),
      occurrenceCount: 1,
      nextStep: null,
    }));
    const first = (await source.find(cursors, at(31)))!;
    expect(first.entry.count).toBe(20);
    expect(first.section.match(/^- Problem /gm)).toHaveLength(20);
    expect(first.section).not.toContain('Problem 21 (');
    first.advance(cursors);

    const second = (await source.find(cursors, at(62)))!;
    expect(second.entry.count).toBe(1);
    expect(second.section.match(/^- Problem /gm)).toHaveLength(1);
    expect(second.section).toContain('Problem 21 (');
    second.advance(cursors);
    expect(await source.find(cursors, at(93))).toBeNull();
  });

  it('wakes for new approvals and check requests together, listing the ones still waiting', async () => {
    waiting = [{ id: 'a1', kind: 'approval', text: 'Old', since: at(-100).toISOString() }];
    const source = waitingSource({ waiting: () => waiting, stamp });
    const cursors = {};
    source.start(cursors, at(0));
    waiting = [
      ...waiting,
      { id: 'a2', kind: 'approval', text: 'Install a package', since: at(1).toISOString() },
      { id: '17', kind: 'check', text: '这两个张三是同一个人吗？', since: at(2).toISOString() },
    ];
    const finding = (await source.find(cursors, at(3)))!;
    expect(finding.entry).toEqual({ source: 'waiting-for-user', count: 2, origins: { approvals: 1, checks: 1 } });
    expect(finding.section).toContain('2 new, 3 in all');
    expect(finding.section).toContain('approval a1, since 2026-11-18 12:20: "Old"');
    expect(finding.section).toContain('check request 17, since 2026-11-18 14:02, new');
    finding.advance(cursors);
    expect(await source.find(cursors, at(4))).toBeNull();
  });

  it('hands overflowing approvals and checks over in batches without counting unlisted items', async () => {
    const added = (id: number, kind: WaitingItem['kind']): WaitingItem => ({
      id: String(id),
      kind,
      text: 'Waiting',
      since: at(id).toISOString(),
    });
    waiting = Array.from({ length: 20 }, (_, i) => added(i, 'approval'));
    const source = waitingSource({ waiting: () => waiting, stamp });
    const cursors = {};
    source.start(cursors, at(20));
    waiting.push(...Array.from({ length: 20 }, (_, i) => added(i + 20, 'check')), added(40, 'approval'));

    const first = (await source.find(cursors, at(41)))!;
    expect(first.entry).toEqual({ source: 'waiting-for-user', count: 20, origins: { checks: 20 } });
    expect(first.section.match(/check request \d+,/g)).toHaveLength(20);
    expect(first.section).not.toContain('approval 40,');
    first.advance(cursors);

    const second = (await source.find(cursors, at(71)))!;
    expect(second.entry).toEqual({ source: 'waiting-for-user', count: 1, origins: { approvals: 1 } });
    expect(second.section).toContain('approval 40,');
    expect(second.section.match(/, new:/g)).toHaveLength(1);
    second.advance(cursors);
    expect(await source.find(cursors, at(101))).toBeNull();
  });
});
