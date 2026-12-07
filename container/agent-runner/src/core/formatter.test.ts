import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './db/connection.js';
import { getPendingMessages } from './db/messages-in.js';
import { writeMessageOut } from './db/messages-out.js';
import {
  categorizeMessage,
  formatMessages,
  formatSingleChat,
  isClearCommand,
  isRunnerCommand,
  parseResumeCommand,
  stripInternalTags,
  __setWorkspaceRootForTest,
} from './formatter.js';
import type { MessageInRow } from './db/messages-in.js';
import { formatLocalTime } from '@shared/timezone.js';

import { TIMEZONE } from './timezone.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

function insertMessage(id: string, kind: string, content: object, opts?: { timestamp?: string }) {
  const timestamp = opts?.timestamp ?? new Date().toISOString();
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, content)
       VALUES (?, ?, ?, 'pending', ?)`,
    )
    .run(id, kind, timestamp, JSON.stringify(content));
}

describe('context timezone header', () => {
  it('prepends <context timezone="..."/> to formatted output', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'hello' });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain(`<context timezone="${TIMEZONE}"`);
  });

  it('includes the header even when the message list is empty', () => {
    const result = formatMessages([]);
    expect(result).toContain(`<context timezone="${TIMEZONE}"`);
  });

  it('header comes before the first <message> block when multiple are present', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'one' });
    insertMessage('m2', 'chat', { sender: 'Bob', text: 'two' });
    const result = formatMessages(getPendingMessages());
    const ctxIdx = result.indexOf('<context');
    const firstMsgIdx = result.indexOf('<message ');
    expect(ctxIdx).toBeGreaterThanOrEqual(0);
    expect(firstMsgIdx).toBeGreaterThan(ctxIdx);
  });
});

describe('language-learning slash skills', () => {
  it('treats /word and /ask Telegram messages as passthrough runner commands', () => {
    const rows = [
      ['skill-word', 1, '/word slump property market'],
      ['skill-ask', 2, '/ask'],
    ] as const;

    for (const [id, seq, text] of rows) {
      getInboundDb()
        .prepare(
          `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content)
           VALUES (?, ?, 'chat-sdk', ?, 'pending', 'telegram:-1000000000001', 'telegram', 'telegram:-1000000000001:388', ?)`,
        )
        .run(
          id,
          seq,
          new Date().toISOString(),
          JSON.stringify({
            schema: 'nanoclaw.inbound.v1',
            platform: {
              channel_type: 'telegram',
              platform_id: 'telegram:-1000000000001',
              thread_id: 'telegram:-1000000000001:388',
            },
            sender: { user_id: 'telegram:reader', display_name: 'Reader', is_bot: false },
            text,
          }),
        );
    }

    const pending = getPendingMessages();
    expect(pending.map((msg) => categorizeMessage(msg).command)).toEqual(['/word', '/ask']);
    expect(pending.map((msg) => categorizeMessage(msg).category)).toEqual(['passthrough', 'passthrough']);
    expect(pending.every((msg) => isRunnerCommand(msg))).toBe(true);
  });
});

describe('/resume command parsing', () => {
  it('parses list, selector, and Telegram bot-address forms as runner commands', () => {
    const rows = [
      ['resume-list', '/resume'],
      ['resume-index', '/resume 2'],
      ['resume-bot', '/resume@NanoClawBot abc123'],
    ] as const;
    for (const [id, text] of rows) insertMessage(id, 'chat-sdk', { text });

    const pending = getPendingMessages();
    expect(pending.map(parseResumeCommand)).toEqual([{ selector: null }, { selector: '2' }, { selector: 'abc123' }]);
    expect(pending.every(isRunnerCommand)).toBe(true);
  });

  it('does not accept similarly prefixed text as a resume command', () => {
    insertMessage('not-resume', 'chat', { text: '/resume-later' });
    expect(parseResumeCommand(getPendingMessages()[0])).toBeNull();
  });
});

describe('multi-message chat batches', () => {
  it('does NOT wrap multiple chat messages in an outer <messages> envelope', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'one' });
    insertMessage('m2', 'chat', { sender: 'Bob', text: 'two' });
    const result = formatMessages(getPendingMessages());
    expect(result).not.toContain('<messages>');
    expect(result).not.toContain('</messages>');
  });

  it('emits one <message> block per inbound row, in order', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'first' });
    insertMessage('m2', 'chat', { sender: 'Bob', text: 'second' });
    insertMessage('m3', 'chat', { sender: 'Carol', text: 'third' });
    const result = formatMessages(getPendingMessages());
    const matches = result.match(/<message /g) ?? [];
    expect(matches.length).toBe(3);
    const firstIdx = result.indexOf('first');
    const secondIdx = result.indexOf('second');
    const thirdIdx = result.indexOf('third');
    expect(firstIdx).toBeGreaterThan(0);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(thirdIdx).toBeGreaterThan(secondIdx);
  });
});

describe('timestamp formatting', () => {
  it('renders time via formatLocalTime (user TZ)', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'hi' }, { timestamp: '2026-06-15T12:00:00.000Z' });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain('2026');
    expect(result).toMatch(/Jun/);
  });

  it('uses 12-hour AM/PM format', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'hi' }, { timestamp: '2026-06-15T15:30:00.000Z' });
    const result = formatMessages(getPendingMessages());
    expect(result).toMatch(/(AM|PM)/);
  });
});

describe('scheduled task formatting', () => {
  it('includes local due time for scheduled tasks', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, process_after, content)
         VALUES (?, 'task', ?, 'pending', ?, ?)`,
      )
      .run('task-1', '2026-05-02 16:02:31', '2026-05-02T16:00:00.000Z', JSON.stringify({ prompt: 'do work' }));

    const result = formatMessages(getPendingMessages());
    expect(result).toContain('Local due time:');
    expect(result).toContain('2026');
    expect(result).toContain('do work');
  });

  it('exposes task content kind before instructions', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, process_after, content)
         VALUES (?, 'task', ?, 'pending', ?, ?)`,
      )
      .run(
        'task-kind-1',
        '2026-05-08 01:00:00',
        '2026-05-08T01:00:00.000Z',
        JSON.stringify({ kind: 'hourly_score', prompt: '' }),
      );

    const result = formatMessages(getPendingMessages());
    const kindIdx = result.indexOf('kind: hourly_score');
    const scheduledIdx = result.indexOf('[SCHEDULED TASK]');
    const instructionsIdx = result.indexOf('Instructions:');

    expect(kindIdx).toBeGreaterThan(-1);
    expect(scheduledIdx).toBeGreaterThan(kindIdx);
    expect(instructionsIdx).toBeGreaterThan(kindIdx);
  });
});

describe('quiet follow-up tasks', () => {
  beforeEach(() => {
    initTestSessionDb();
  });
  afterEach(() => {
    closeSessionDb();
  });

  it('tell the agent its final text is not sent, and leave other tasks as they were', () => {
    const insert = getInboundDb().prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, content)
       VALUES (?, 'task', '2026-05-08 01:00:00', 'pending', '2026-05-08T01:00:00.000Z', ?)`,
    );
    insert.run('quiet-1', JSON.stringify({ prompt: 'check the deadline', proactive: 'follow-up' }));
    expect(formatMessages(getPendingMessages())).toContain('Quiet follow-up: your final text is not sent.');
    getInboundDb().prepare('DELETE FROM messages_in').run();
    insert.run('plain-1', JSON.stringify({ prompt: 'remind me' }));
    expect(formatMessages(getPendingMessages())).not.toContain('Quiet follow-up');
  });
});

describe('task timestamps', () => {
  it('falls back to creation time for legacy rows without process_after', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, process_after, content)
         VALUES (?, 'task', ?, 'pending', NULL, ?)`,
      )
      .run('t1', '2026-01-05T12:00:00.000Z', JSON.stringify({ prompt: 'do the thing' }));

    const result = formatMessages(getPendingMessages());
    expect(result).toContain(`Local due time: ${formatLocalTime('2026-01-05T12:00:00.000Z', TIMEZONE)}`);
  });

  it('renders the scheduled due time plus a distinct current run time', () => {
    const created = '2026-01-04T12:00:00.000Z';
    const scheduled = '2026-01-05T12:00:00.000Z';
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, process_after, content)
         VALUES (?, 'task', ?, 'pending', ?, ?)`,
      )
      .run('t2', created, scheduled, JSON.stringify({ prompt: "prepare today's brief" }));

    const nowIso = new Date().toISOString();
    const result = formatMessages(getPendingMessages());

    expect(result).toContain(`Local due time: ${formatLocalTime(scheduled, TIMEZONE)}`);
    expect(result).not.toContain(`Local due time: ${formatLocalTime(created, TIMEZONE)}`);
    expect(result).toContain(`Current time: ${formatLocalTime(nowIso, TIMEZONE)}`);
  });
});

describe('unrecognized message kind', () => {
  it('surfaces the row content instead of silently dropping it', () => {
    insertMessage('unknown-1', 'kanban_task', { text: 'wake up and check the board' });

    const result = formatMessages(getPendingMessages());

    expect(result).not.toBe(`<context timezone="${TIMEZONE}" />\n`);
    expect(result).toContain('UNRECOGNIZED MESSAGE KIND: kanban_task');
    expect(result).toContain('wake up and check the board');
  });
});

describe('reply_to + quoted_message rendering', () => {
  it('renders reply_to attribute and quoted_message when all fields present', () => {
    insertMessage('m1', 'chat', {
      sender: 'Alice',
      text: 'Yes, on my way!',
      replyTo: { id: '42', sender: 'Bob', text: 'Are you coming tonight?' },
    });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain('reply_to="42"');
    expect(result).toContain('<quoted_message from="Bob">Are you coming tonight?</quoted_message>');
    expect(result).toContain('Yes, on my way!</message>');
  });

  it('omits reply_to and quoted_message when no reply context', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'plain' });
    const result = formatMessages(getPendingMessages());
    expect(result).not.toContain('reply_to');
    expect(result).not.toContain('quoted_message');
  });

  it('renders reply_to but omits quoted_message when original content is missing', () => {
    insertMessage('m1', 'chat', {
      sender: 'Alice',
      text: 'ack',
      replyTo: { id: '42', sender: 'Bob' },
    });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain('reply_to="42"');
    expect(result).not.toContain('quoted_message');
  });

  it('XML-escapes reply context', () => {
    insertMessage('m1', 'chat', {
      sender: 'Alice',
      text: 'reply',
      replyTo: { id: '1', sender: 'A & B', text: '<script>alert("xss")</script>' },
    });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain('from="A &amp; B"');
    expect(result).toContain('&lt;script&gt;');
    expect(result).toContain('&quot;xss&quot;');
  });

  it('renders canonical resolved reply and available image path', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmt-reply-'));
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(ws, 'inbox', 'm1'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'inbox', 'm1', 'photo.jpg'), 'x');
    __setWorkspaceRootForTest(ws);
    try {
      insertMessage('m1', 'chat-sdk', {
        schema: 'nanoclaw.inbound.v1',
        platform: {
          channel_type: 'telegram',
          platform_id: 'telegram:-100',
          thread_id: 'telegram:-100:9',
          message_id: '-100:114',
          timestamp: '2026-05-03T02:27:37.000Z',
        },
        sender: { user_id: 'telegram:853', display_name: 'Wen Xia', is_bot: false },
        text: '我引用的消息是对',
        reply: {
          status: 'resolved',
          platform_message_id: '-100:93',
          sender: 'Claw',
          text: '乔治城保护矛盾',
          source: 'cache',
        },
        attachments: [{ type: 'image', status: 'available', name: 'photo.jpg', local_path: 'inbox/m1/photo.jpg' }],
        diagnostics: [],
      });

      const result = formatMessages(getPendingMessages());

      expect(result).toContain('reply_to="-100:93"');
      expect(result).toContain('<quoted_message from="Claw">乔治城保护矛盾</quoted_message>');
      expect(result).toContain('inbox/m1/photo.jpg');
    } finally {
      __setWorkspaceRootForTest(null);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('strips reply_to and quote-unavailable note for topic_root status', () => {
    insertMessage('m1', 'chat-sdk', {
      schema: 'nanoclaw.inbound.v1',
      platform: {
        channel_type: 'telegram',
        platform_id: 'telegram:-100',
        thread_id: 'telegram:-100:9',
        message_id: '-100:116',
        timestamp: '2026-05-03T02:43:05.000Z',
      },
      sender: { user_id: 'telegram:853', display_name: 'Wen Xia', is_bot: false },
      text: '你知道我说的chek hom是什么问题吗',
      reply: {
        status: 'topic_root',
        platform_message_id: '-100:9',
        sender: 'Wen',
        text: null,
        reason: 'topic root only',
      },
      attachments: [],
      diagnostics: [],
    });

    const result = formatMessages(getPendingMessages());

    expect(result).not.toContain('reply_to="-100:9"');
    expect(result).not.toContain('[quoted message unavailable');
    expect(result).toContain('你知道我说的chek hom是什么问题吗');
  });

  it('renders unresolved reply with unavailability note (genuine missing quote)', () => {
    insertMessage('m1', 'chat-sdk', {
      schema: 'nanoclaw.inbound.v1',
      platform: {
        channel_type: 'telegram',
        platform_id: 'telegram:-100',
        thread_id: 'telegram:-100:9',
        message_id: '-100:120',
        timestamp: '2026-05-03T02:50:00.000Z',
      },
      sender: { user_id: 'telegram:853', display_name: 'Wen Xia', is_bot: false },
      text: '继续这个',
      reply: {
        status: 'unresolved',
        platform_message_id: '-100:99',
        sender: 'Wen',
        text: null,
        reason: 'Quoted message text was not available in raw payload or local cache',
      },
      attachments: [],
      diagnostics: [],
    });

    const result = formatMessages(getPendingMessages());

    expect(result).toContain('reply_to="-100:99"');
    expect(result).toContain(
      '[quoted message unavailable: Quoted message text was not available in raw payload or local cache]',
    );
  });

  it('renders canonical unavailable attachment reason', () => {
    insertMessage('m1', 'chat-sdk', {
      schema: 'nanoclaw.inbound.v1',
      sender: { user_id: 'telegram:853', display_name: 'Wen Xia', is_bot: false },
      text: '图打不开',
      attachments: [
        { type: 'image', status: 'unavailable', name: 'photo.jpg', reason: 'attachment data fetch unavailable' },
      ],
      diagnostics: [],
    });

    const result = formatMessages(getPendingMessages());

    expect(result).toContain('[image: photo.jpg — unavailable: attachment data fetch unavailable]');
  });
});

describe('XML escaping', () => {
  it('escapes <, >, &, " in sender and body', () => {
    insertMessage('m1', 'chat', {
      sender: 'A & B <Co>',
      text: '<script>alert("xss")</script>',
    });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain('sender="A &amp; B &lt;Co&gt;"');
    expect(result).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });
});

describe('attachments', () => {
  it('renders saved image attachments with workspace paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmt-attach-saved-'));
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(ws, 'inbox', 'm1'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'inbox', 'm1', 'photo.jpg'), 'x');
    __setWorkspaceRootForTest(ws);
    try {
      insertMessage('m1', 'chat-sdk', {
        sender: 'Alice',
        text: '看这张',
        attachments: [{ type: 'image', name: 'photo.jpg', localPath: 'inbox/m1/photo.jpg', width: 590, height: 1280 }],
      });

      const result = formatMessages(getPendingMessages());

      expect(result).toContain('看这张');
      expect(result).toContain('saved to');
      expect(result).toContain('inbox/m1/photo.jpg');
    } finally {
      __setWorkspaceRootForTest(null);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('stripInternalTags', () => {
  it('strips single-line internal tags and trims', () => {
    expect(stripInternalTags('hello <internal>secret</internal> world')).toBe('hello  world');
  });

  it('strips multi-line internal tags', () => {
    expect(stripInternalTags('hello <internal>\nsecret\nstuff\n</internal> world')).toBe('hello  world');
  });

  it('strips multiple internal tag blocks', () => {
    expect(stripInternalTags('<internal>a</internal>hello<internal>b</internal>')).toBe('hello');
  });

  it('returns empty string when input is only internal tags', () => {
    expect(stripInternalTags('<internal>only this</internal>')).toBe('');
  });

  it('returns input unchanged when there are no internal tags', () => {
    expect(stripInternalTags('hello world')).toBe('hello world');
  });

  it('preserves content that surrounds internal tags', () => {
    expect(stripInternalTags('<internal>thinking</internal>The answer is 42')).toBe('The answer is 42');
  });
});

describe('formatSingleChat — prefetched_urls', () => {
  function chatRow(content: Record<string, unknown>): MessageInRow {
    return {
      id: 'm1',
      seq: 42,
      kind: 'chat',
      timestamp: '2026-05-07T00:00:00Z',
      status: 'pending',
      process_after: null,
      recurrence: null,
      series_id: null,
      tries: 0,
      trigger: 1,
      channel_type: 'telegram',
      platform_id: 'tg:1',
      thread_id: null,
      content: JSON.stringify(content),
      turn_id: null,
      system_prompt_addendum: null,
    };
  }

  it('renders <prefetched_link/> siblings between reply and text', () => {
    const got = formatSingleChat(
      chatRow({
        schema: 'nanoclaw.inbound.v1',
        platform: {
          channel_type: 'telegram',
          platform_id: 'tg:1',
          thread_id: null,
          message_id: 'p1',
          timestamp: '2026-05-07T00:00:00Z',
        },
        sender: { user_id: 'u', display_name: 'alice', is_bot: false },
        text: 'see this',
        reply: {
          kind: 'resolved',
          platform_message_id: 'p0',
          sender: 'bob',
          text: 'orig',
          timestamp: '2026-05-07T00:00:00Z',
        },
        attachments: [],
        diagnostics: [],
        prefetched_urls: [
          {
            url: 'https://x.com/u/status/1',
            title: 'Hello',
            source: 'jina',
            size_bytes: 3200,
            hash: 'abc123def4567890',
          },
        ],
      }),
    );
    const replyIdx = got.indexOf('<quoted_message');
    const linkIdx = got.indexOf('<prefetched_link');
    const textIdx = got.indexOf('see this');
    expect(replyIdx).toBeGreaterThan(-1);
    expect(linkIdx).toBeGreaterThan(replyIdx);
    expect(textIdx).toBeGreaterThan(linkIdx);
    expect(got).toContain('url="https://x.com/u/status/1"');
    expect(got).toContain('title="Hello"');
    expect(got).toContain('source="jina"');
    expect(got).toContain('size="3.1KB"');
    expect(got).toContain('hash="abc123def4567890"');
    expect(got).toContain('/>');
  });

  it('omits title attribute when title is absent', () => {
    const got = formatSingleChat(
      chatRow({
        schema: 'nanoclaw.inbound.v1',
        platform: {
          channel_type: 'telegram',
          platform_id: 'tg:1',
          thread_id: null,
          message_id: 'p1',
          timestamp: '2026-05-07T00:00:00Z',
        },
        sender: { user_id: 'u', display_name: 'a', is_bot: false },
        text: 'x',
        attachments: [],
        diagnostics: [],
        prefetched_urls: [
          {
            url: 'https://x.com/u/status/1',
            source: 'jina',
            size_bytes: 100,
            hash: 'aa',
          },
        ],
      }),
    );
    expect(got).toContain('<prefetched_link');
    expect(got).not.toContain('title=');
  });

  it('renders multiple prefetched_link siblings in order', () => {
    const got = formatSingleChat(
      chatRow({
        schema: 'nanoclaw.inbound.v1',
        platform: {
          channel_type: 'telegram',
          platform_id: 'tg:1',
          thread_id: null,
          message_id: 'p1',
          timestamp: '2026-05-07T00:00:00Z',
        },
        sender: { user_id: 'u', display_name: 'a', is_bot: false },
        text: 'two links',
        attachments: [],
        diagnostics: [],
        prefetched_urls: [
          { url: 'https://x.com/u/status/1', source: 'jina', size_bytes: 100, hash: 'aaa' },
          { url: 'https://mp.weixin.qq.com/s/x', source: 'wechat_ua', size_bytes: 200, hash: 'bbb' },
        ],
      }),
    );
    const idx1 = got.indexOf('hash="aaa"');
    const idx2 = got.indexOf('hash="bbb"');
    expect(idx1).toBeGreaterThan(-1);
    expect(idx2).toBeGreaterThan(idx1);
  });

  it('renders unchanged when prefetched_urls is absent', () => {
    const got = formatSingleChat(
      chatRow({
        schema: 'nanoclaw.inbound.v1',
        platform: {
          channel_type: 'telegram',
          platform_id: 'tg:1',
          thread_id: null,
          message_id: 'p1',
          timestamp: '2026-05-07T00:00:00Z',
        },
        sender: { user_id: 'u', display_name: 'a', is_bot: false },
        text: 'plain',
        attachments: [],
        diagnostics: [],
      }),
    );
    expect(got).not.toContain('<prefetched_link');
  });

  it('XML-escapes attribute values', () => {
    const got = formatSingleChat(
      chatRow({
        schema: 'nanoclaw.inbound.v1',
        platform: {
          channel_type: 'telegram',
          platform_id: 'tg:1',
          thread_id: null,
          message_id: 'p1',
          timestamp: '2026-05-07T00:00:00Z',
        },
        sender: { user_id: 'u', display_name: 'a', is_bot: false },
        text: 'x',
        attachments: [],
        diagnostics: [],
        prefetched_urls: [
          {
            url: 'https://x.com/u/status/1?a=1&b=2',
            title: 'A & B "quote"',
            source: 'jina',
            size_bytes: 100,
            hash: 'aa',
          },
        ],
      }),
    );
    expect(got).toContain('a=1&amp;b=2');
    expect(got).toContain('A &amp; B &quot;quote&quot;');
  });
});

function formatMessageForTest(opts: { content: string }): string {
  return formatSingleChat({
    id: 'm1',
    seq: 1,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    channel_type: 'telegram',
    platform_id: 'tg:1',
    thread_id: null,
    content: opts.content,
  } as MessageInRow);
}

describe('formatAttachments: expired detection', () => {
  it('renders "saved to" when local_path exists on disk', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmt-attach-'));
    const workspaceShim = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(workspaceShim, 'inbox', 'm1'), { recursive: true });
    fs.writeFileSync(path.join(workspaceShim, 'inbox', 'm1', 'photo.jpg'), 'x');
    __setWorkspaceRootForTest(workspaceShim);
    try {
      const out = formatMessageForTest({
        content: JSON.stringify({
          text: 'see attached',
          attachments: [{ type: 'image', name: 'photo.jpg', local_path: 'inbox/m1/photo.jpg' }],
        }),
      });
      expect(out).toContain('saved to');
      expect(out).toContain('photo.jpg');
      expect(out).not.toContain('expired');
    } finally {
      __setWorkspaceRootForTest(null);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renders "expired" when local_path no longer exists', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmt-attach-'));
    const workspaceShim = path.join(tmp, 'workspace');
    fs.mkdirSync(workspaceShim, { recursive: true });
    __setWorkspaceRootForTest(workspaceShim);
    try {
      const out = formatMessageForTest({
        content: JSON.stringify({
          text: 'see attached',
          attachments: [{ type: 'image', name: 'gone.jpg', local_path: 'inbox/m1/gone.jpg' }],
        }),
      });
      expect(out).toContain('expired');
      expect(out).toContain('gone.jpg');
    } finally {
      __setWorkspaceRootForTest(null);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('grounding gate prepends system_prompt_addendum', () => {
  function insertWithAddendum(id: string, kind: string, content: object, addendum: string | null) {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content, system_prompt_addendum)
         VALUES (?, ?, ?, 'pending', ?, ?)`,
      )
      .run(id, kind, new Date().toISOString(), JSON.stringify(content), addendum);
  }

  it('prepends grounded_facts block before chat body when addendum is populated', () => {
    insertWithAddendum(
      'm1',
      'chat-sdk',
      { sender: 'owner', text: '阿公昨天去医院了' },
      '<grounded_facts>{"entities":[{"id":16,"canonical_name":"示例午"}]}</grounded_facts>',
    );
    const out = formatMessages(getPendingMessages());
    expect(out).toContain('<grounded_facts>');
    expect(out).toContain('示例午');
    expect(out.indexOf('<grounded_facts>')).toBeLessThan(out.indexOf('阿公昨天去医院了'));
  });

  it('omits the block when addendum is null', () => {
    insertWithAddendum('m2', 'chat-sdk', { sender: 'owner', text: 'hi' }, null);
    const out = formatMessages(getPendingMessages());
    expect(out).not.toContain('<grounded_facts');
  });

  it('omits the block for the empty marker <grounded_facts/>', () => {
    insertWithAddendum('m3', 'chat-sdk', { sender: 'owner', text: 'hello' }, '<grounded_facts/>');
    const out = formatMessages(getPendingMessages());
    expect(out).not.toContain('<grounded_facts');
  });
});

describe('isClearCommand — exact first-token match', () => {
  function chatRow(text: string): MessageInRow {
    return {
      id: 'c1',
      seq: 1,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      status: 'pending',
      process_after: null,
      recurrence: null,
      series_id: null,
      tries: 0,
      trigger: 1,
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: JSON.stringify({ sender: 'Alice', text }),
    } as MessageInRow;
  }

  it('matches /clear, with args and with a Telegram @botname suffix', () => {
    expect(isClearCommand(chatRow('/clear'))).toBe(true);
    expect(isClearCommand(chatRow('  /Clear  '))).toBe(true);
    expect(isClearCommand(chatRow('/clear please'))).toBe(true);
    expect(isClearCommand(chatRow('/clear@nanoclaw_bot'))).toBe(true);
  });

  it('does not match commands that merely start with /clear', () => {
    for (const text of ['/clearlogs', '/cleared', '/clear-cache', '/clearly not a command']) {
      expect(isClearCommand(chatRow(text))).toBe(false);
    }
  });
});

describe('batch from= resolution', () => {
  function insertRouted(id: string, channelType: string, platformId: string, text: string) {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content, channel_type, platform_id)
         VALUES (?, 'chat', ?, 'pending', ?, ?, ?)`,
      )
      .run(id, new Date().toISOString(), JSON.stringify({ sender: 'Alice', text }), channelType, platformId);
  }

  it('labels every row in a multi-message batch, channels and agents alike', () => {
    getInboundDb().exec(`
      INSERT INTO destinations VALUES ('family', 'Family', 'channel', 'telegram', '-100200', NULL);
      INSERT INTO destinations VALUES ('work', 'Work', 'channel', 'telegram', '-100300', NULL);
      INSERT INTO destinations VALUES ('peer', 'Peer', 'agent', NULL, NULL, 'ag-peer');
    `);
    insertRouted('r1', 'telegram', '-100200', 'first');
    insertRouted('r2', 'telegram', '-100300', 'second');
    insertRouted('r3', 'agent', 'ag-peer', 'third');

    const out = formatMessages(getPendingMessages());
    expect(out).toContain('from="family"');
    expect(out).toContain('from="work"');
    expect(out).toContain('from="peer"');
    expect(out).not.toContain('from="unknown:');
  });

  it('falls back to the raw channel:platform marker when no destination matches', () => {
    insertRouted('r4', 'telegram', '-999', 'orphan');
    const out = formatMessages(getPendingMessages());
    expect(out).toContain('from="unknown:telegram:-999"');
  });
});

describe('late ask_user_question answers', () => {
  it('renders the selection with the original card when it is still in outbound.db', () => {
    writeMessageOut({
      id: 'msg-card-1',
      kind: 'chat-sdk',
      content: JSON.stringify({
        type: 'ask_question',
        questionId: 'msg-card-1',
        title: '确认记录',
        question: '2026-03-02 12:30，碳水，30 g',
        options: [
          { label: '是，记录', selectedLabel: '是，记录', value: 'record' },
          { label: '否，修改', selectedLabel: '否，修改', value: 'revise' },
        ],
      }),
    });
    insertMessage('qr-1', 'system', {
      type: 'question_response',
      questionId: 'msg-card-1',
      selectedOption: 'revise',
      userId: 'u-1',
    });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain('[QUESTION RESPONSE]');
    expect(result).toContain('questionId: msg-card-1');
    expect(result).toContain('selected value: revise');
    expect(result).toContain('selected option: 否，修改');
    expect(result).toContain('clicked at: ');
    expect(result).toContain('card sent at: ');
    expect(result).toContain('card title: 确认记录');
    expect(result).toContain('2026-03-02 12:30，碳水，30 g');
    expect(result).not.toContain('Action: unknown');
  });

  it('still names the questionId and selection when the card is not found', () => {
    insertMessage('qr-2', 'system', { type: 'question_response', questionId: 'msg-gone', selectedOption: 'record' });
    const result = formatMessages(getPendingMessages());
    expect(result).toContain('questionId: msg-gone');
    expect(result).toContain('selected value: record');
    expect(result).toContain('card: not found in this session');
  });
});
