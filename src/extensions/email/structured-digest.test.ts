import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

import { screenNewMailAsNormal } from './__tests__/screened-mail.js';
import { applyMigrations } from '../feeds/migrations/index.js';
import { insertEmailItems, selectEmailsByIds } from './queries.js';
import { finalizeDueEmailDigestWindows, handleEmitEmailDigest } from './delivery-handler.js';
import { buildEmailDigestCards } from './telegram-reader.js';
import {
  formatReadingText,
  readingPlainValue,
  initialReadingPosition,
  moveReadingPosition,
  renderReading,
} from '../../shared/util/reading-navigation.js';
import { emailLocalTime } from './structured-digest.js';
import { deliverEmailDigest } from './delivery.js';
import { readBoundEmailDocument } from './reading-store.js';
import { runEmailDigest, runUrgentEmailPush } from './digest.js';
import { checkEmailDigestForAgent, createEmailHttpHandler, emailItemsForAgent } from './http-service.js';
import { PermanentDeliveryError } from '../../core/delivery/delivery-errors.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { emailHost } from './host-context.js';

emailHost.set(hostInstall);

const setup = (n = 1) => {
  const db = new Database(':memory:');
  applyMigrations(db);
  screenNewMailAsNormal(db);
  insertEmailItems(
    db,
    Array.from({ length: n }, (_, i) => ({
      account: 'test',
      account_label: 'test',
      message_id: String(i),
      from_email: 'team@example.com',
      subject: 'Account confirmation',
      body: 'If you registered, confirm your email. No deadline is specified.',
      received_at: '2026-09-01T00:00:00Z',
      fetched_at: '2026-10-03T00:00:00Z',
    })),
  );
  return db;
};
const displayed = (email_id: number) => ({
  email_id,
  status: 'displayed' as const,
  category: 'action' as const,
  title: '账号确认',
  reason: '关系到账号启用',
  summary: '邮件要求确认注册邮箱。',
  action: '如果是你发起的注册，请回到原邮件确认。',
  deadline: null,
  evidence: [
    { field: 'summary' as const, quote: 'confirm your email' },
    { field: 'action' as const, quote: 'If you registered' },
  ],
});
const payload = (summaries: any[]) => ({
  logical_channel_id: 'email-digest',
  content_md: '邮件摘要',
  item_ids: summaries.map((s) => s.email_id),
  summaries,
});
describe('structured email delivery source coverage', () => {
  it('upgrades schema 16 without altering legacy email content and makes a new reliable urgent source directory', async () => {
    const db = setup(2);
    db.exec(
      'DROP TABLE email_digest_effects; DROP TABLE email_urgent_versions; DROP TABLE email_urgent_batches; DELETE FROM schema_version WHERE version=17;',
    );
    db.prepare("UPDATE email_items SET urgent_platform_message_id='123:99' WHERE id IN (1,2)").run();
    const before = selectEmailsByIds(db, [1, 2]);
    applyMigrations(db);
    applyMigrations(db);
    expect(selectEmailsByIds(db, [1, 2])).toEqual(before);
    const updates: any[] = [];
    await handleEmitEmailDigest(
      db,
      payload([displayed(2)]),
      {
        sendMessage: vi.fn(),
        updateMessage: async (_c, _m, _t, d) => {
          updates.push(d);
        },
      },
      'upgrade-urgent',
    );
    expect(updates[0].items.map((item: any) => [item.ordinal, item.sourceIds])).toEqual([
      [1, [1]],
      [2, [2]],
    ]);
    expect(selectEmailsByIds(db, [1])[0].summarized_at).toBeNull();
    db.close();
  });
  function deliveryHarness(db: Database.Database) {
    const rendered: any[] = [];
    const deps = {
      readerDb: db,
      getBinding: () => ({ channel_type: 'telegram', platform_id: 'telegram:123', thread_id: null }),
      getAdapter: () => ({
        deliver: async (_a: string, _b: string, _c: string | null, _d: string, content: string) => {
          rendered.push(JSON.parse(content));
          return '123:100';
        },
      }),
      cacheMessage: () => {},
      recordEvent: () => {},
    };
    return {
      rendered,
      sendMessage: vi.fn(async (channel, text, document, notificationSourceIds) => {
        await deliverEmailDigest(channel, text, { ...deps, document, notificationSourceIds });
      }),
      updateMessage: vi.fn(async (channel, messageId, text, document) => {
        await deliverEmailDigest(channel, text, { ...deps, document, updatePlatformMessageId: messageId });
      }),
    };
  }
  it('sends the reader overview as the first screen of a mixed urgent batch, so returning to it restores that screen', async () => {
    const db = setup(2);
    db.prepare("UPDATE email_items SET urgent_platform_message_id='123:99' WHERE id=1").run();
    const harness = deliveryHarness(db);
    await handleEmitEmailDigest(
      db,
      payload([
        { ...displayed(1), title: '急件甲' },
        { ...displayed(2), category: 'information', title: '普通乙' },
      ]),
      harness,
      'mixed-urgent',
    );
    const sent = harness.rendered.find((entry) => !entry.operation);
    const edited = harness.rendered.find((entry) => entry.operation === 'edit');
    expect(edited.text).not.toContain('普通乙');
    const bound = readBoundEmailDocument(db, sent.reading_document_id, 'telegram:123', '100', null)!;
    expect(bound.document.items.map((item) => [item.ordinal, item.sourceIds])).toEqual([
      [1, [1]],
      [2, [2]],
    ]);
    const firstScreen = renderReading(bound.document, bound.position);
    expect(bound.position.view).toBe('overview');
    expect(sent.text).toBe(formatReadingText(firstScreen.text, 'plain'));
    expect(sent.inline_keyboard).toEqual(firstScreen.keyboard);
    expect(sent.text).not.toContain('普通乙');
    const selected = moveReadingPosition(bound.document, bound.position, 'item', 2);
    expect(renderReading(bound.document, selected).text).toContain('普通乙');
    const returned = moveReadingPosition(bound.document, selected, 'overview', 0);
    expect(renderReading(bound.document, returned).text).toBe(firstScreen.text);
    db.close();
  });
  it('freezes the fast-alert order and reserves pending source positions through later versions', async () => {
    const db = setup(2);
    await runUrgentEmailPush(db, [2, 1], { logicalChannelId: 'email-digest', deliver: async () => '123:99' });
    const harness = deliveryHarness(db);
    const first = payload([
      { ...displayed(1), title: '已整理甲' },
      { email_id: 2, status: 'pending', reason: '缺少尾页' },
    ]);
    await handleEmitEmailDigest(db, first, harness, 'urgent-first');
    const oldId = harness.rendered[0].reading_document_id;
    const before = readBoundEmailDocument(db, oldId, 'telegram:123', '99', null)!.document;
    expect(before.items.map((item) => [item.ordinal, item.sourceIds])).toEqual([
      [1, [1]],
      [2, [2]],
    ]);
    expect(before.items[1].body).toContain('待补读');
    await handleEmitEmailDigest(db, first, harness, 'urgent-first');
    expect(harness.rendered).toHaveLength(1);
    await handleEmitEmailDigest(db, payload([{ ...displayed(2), title: '补读乙' }]), harness, 'urgent-later');
    const newId = harness.rendered[1].reading_document_id;
    const after = readBoundEmailDocument(db, newId, 'telegram:123', '99', null)!.document;
    expect(after.items.map((item) => [item.ordinal, item.sourceIds, item.title])).toEqual([
      [1, [1], '已整理甲'],
      [2, [2], '补读乙'],
    ]);
    expect(readBoundEmailDocument(db, oldId, 'telegram:123', '99', null)).toBeNull();
    expect(
      JSON.parse(
        (db.prepare('SELECT document_json FROM email_digest_readers WHERE id=?').get(oldId) as any).document_json,
      ),
    ).toEqual(before);
    expect(db.prepare('SELECT previous_document_id FROM email_urgent_versions WHERE document_id=?').get(newId)).toEqual(
      { previous_document_id: oldId },
    );
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(selectEmailsByIds(db, [1, 2]).every((row) => row.summarized_at)).toBe(true);
    db.close();
  });
  it('resumes a mixed multi-effect failure without repeating a successful new notification', async () => {
    const db = setup(3);
    db.prepare("UPDATE email_items SET urgent_platform_message_id='123:99' WHERE id=1").run();
    db.prepare("UPDATE email_items SET urgent_platform_message_id='123:98' WHERE id=2").run();
    const harness = deliveryHarness(db);
    const realUpdate = harness.updateMessage;
    let fail = true;
    const updateMessage = vi.fn(async (...args: Parameters<typeof realUpdate>) => {
      if (args[1] === '123:98' && fail) throw new Error('temporary edit failure');
      await realUpdate(...args);
    });
    const request = payload([displayed(1), displayed(2), displayed(3)]);
    await expect(handleEmitEmailDigest(db, request, { ...harness, updateMessage }, 'retry-effects')).rejects.toThrow(
      'temporary',
    );
    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    expect(selectEmailsByIds(db, [1, 2, 3]).every((row) => !row.summarized_at)).toBe(true);
    fail = false;
    await handleEmitEmailDigest(db, request, { ...harness, updateMessage }, 'retry-effects');
    await handleEmitEmailDigest(db, request, { ...harness, updateMessage }, 'retry-effects');
    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    expect(realUpdate.mock.calls.filter((call) => call[1] === '123:99')).toHaveLength(1);
    expect(realUpdate.mock.calls.filter((call) => call[1] === '123:98')).toHaveLength(1);
    expect(selectEmailsByIds(db, [1, 2, 3]).every((row) => row.summarized_at)).toBe(true);
    db.close();
  });
  it('retains ignored and pending coverage when an urgent operation has no displayed items', async () => {
    const db = setup(2);
    await runUrgentEmailPush(db, [1, 2], { logicalChannelId: 'email-digest', deliver: async () => '123:99' });
    const harness = deliveryHarness(db);
    const request = payload([
      { email_id: 1, status: 'ignored', reason: '无须处理' },
      { email_id: 2, status: 'pending', reason: '尾文尚未读取' },
    ]);
    await handleEmitEmailDigest(db, request, harness, 'urgent-zero-displayed');
    await handleEmitEmailDigest(db, request, harness, 'urgent-zero-displayed');
    expect(harness.updateMessage).toHaveBeenCalledTimes(1);
    expect(selectEmailsByIds(db, [1])[0].summarized_at).not.toBeNull();
    expect(selectEmailsByIds(db, [2])[0].summarized_at).toBeNull();
    expect(selectEmailsByIds(db, [1, 2]).map((row) => [row.disposition, row.disposition_reason])).toEqual([
      ['summarized', 'email_digest_operations.id=urgent-zero-displayed'],
      [null, null],
    ]);
    expect(selectEmailsByIds(db, [1])[0].disposition_at).toBe(selectEmailsByIds(db, [1])[0].summarized_at);
    await handleEmitEmailDigest(db, payload([displayed(2)]), harness, 'urgent-zero-later');
    const document = harness.updateMessage.mock.calls.at(-1)![3];
    expect(document.items[0]).toMatchObject({
      ordinal: 1,
      sourceIds: [1],
      body: expect.stringContaining('已忽略：无须处理'),
    });
    expect(document.items[1]).toMatchObject({ ordinal: 2, sourceIds: [2] });
    expect(harness.sendMessage).not.toHaveBeenCalled();
    db.close();
  });
  it('updates the original urgent notification without a new digest notification', async () => {
    const db = setup();
    db.prepare(
      "UPDATE email_items SET urgent_platform_message_id='123:99',urgent_pushed_at='2026-10-03T00:00:00Z' WHERE id=1",
    ).run();
    const sendMessage = vi.fn();
    const updateMessage = vi.fn();
    await handleEmitEmailDigest(db, payload([displayed(1)]), { sendMessage, updateMessage }, 'urgent-update');
    expect(updateMessage).toHaveBeenCalledWith(
      'email-digest',
      '123:99',
      expect.any(String),
      expect.objectContaining({ items: expect.any(Array) }),
    );
    expect(sendMessage).not.toHaveBeenCalled();
    expect(selectEmailsByIds(db, [1])[0].summarized_at).not.toBeNull();
    db.close();
  });
  it('updates an urgent notification whose evidence quotes an ordinary email merged into it', async () => {
    const db = setup(2);
    db.prepare(
      "UPDATE email_items SET urgent_platform_message_id='123:99',urgent_pushed_at='2026-10-03T00:00:00Z' WHERE id=1",
    ).run();
    db.prepare("UPDATE email_items SET subject='Follow-up',body='The issue has been resolved.' WHERE id=2").run();
    const sendMessage = vi.fn();
    const updateMessage = vi.fn();
    await handleEmitEmailDigest(
      db,
      payload([
        {
          ...displayed(1),
          evidence: [
            { field: 'summary' as const, quote: 'confirm your email' },
            { field: 'action' as const, quote: 'The issue has been resolved.' },
          ],
        },
        { email_id: 2, status: 'merged', merged_into: 1 },
      ]),
      { sendMessage, updateMessage },
      'urgent-merged-source',
    );
    const urgentDocument = updateMessage.mock.calls[0][3];
    expect(urgentDocument.items).toHaveLength(1);
    expect(urgentDocument.items[0]).toMatchObject({ ordinal: 1, sourceIds: [1, 2] });
    expect(urgentDocument.items[0].original).toContain('The issue has been resolved.');
    expect(sendMessage).not.toHaveBeenCalled();
    expect(selectEmailsByIds(db, [1, 2]).map((row) => row.disposition)).toEqual(['summarized', 'summarized']);
    db.close();
  });
  it('rebuilds an urgent batch in a later operation without losing the merged source an earlier item quoted', async () => {
    const db = setup(3);
    db.prepare(
      "UPDATE email_items SET urgent_platform_message_id='123:99',urgent_pushed_at='2026-10-03T00:00:00Z' WHERE id IN (1,3)",
    ).run();
    db.prepare("UPDATE email_items SET subject='Follow-up',body='The issue has been resolved.' WHERE id=2").run();
    const sendMessage = vi.fn();
    const updateMessage = vi.fn();
    await handleEmitEmailDigest(
      db,
      payload([
        {
          ...displayed(1),
          evidence: [
            { field: 'summary' as const, quote: 'confirm your email' },
            { field: 'action' as const, quote: 'The issue has been resolved.' },
          ],
        },
        { email_id: 2, status: 'merged', merged_into: 1 },
        { email_id: 3, status: 'pending', reason: '正文未读完' },
      ]),
      { sendMessage, updateMessage },
      'urgent-merged-first',
    );
    await handleEmitEmailDigest(db, payload([displayed(3)]), { sendMessage, updateMessage }, 'urgent-merged-later');
    const later = updateMessage.mock.calls[1][3];
    expect(later.items.map((item: { sourceIds: number[] }) => item.sourceIds)).toEqual([[1, 2], [3]]);
    expect(later.items[0].original).toContain('The issue has been resolved.');
    expect(selectEmailsByIds(db, [1, 2, 3]).map((row) => row.disposition)).toEqual([
      'summarized',
      'summarized',
      'summarized',
    ]);
    db.close();
  });
  it('rejects a title repeated as the entire summary', async () => {
    const db = setup();
    await expect(
      handleEmitEmailDigest(
        db,
        payload([{ ...displayed(1), summary: '账号确认' }]),
        { sendMessage: vi.fn() },
        'duplicate',
      ),
    ).rejects.toThrow('substantive');
    db.close();
  });
  it('keeps every merged original readable and paper contributions in their child details', async () => {
    const db = setup(2);
    db.prepare(
      "UPDATE email_items SET subject='Second source',from_email='other@example.com',body='Second complete original' WHERE id=2",
    ).run();
    const send = vi.fn();
    await handleEmitEmailDigest(
      db,
      payload([
        { ...displayed(1), papers: [{ title: '论文甲', contribution: '详细贡献独立可读' }] },
        { email_id: 2, status: 'merged', merged_into: 1 },
      ]),
      { sendMessage: send },
      'merged',
    );
    const item = send.mock.calls[0][2].items[0];
    expect(item.original).toContain('other@example.com');
    expect(item.original).toContain('Second complete original');
    expect(item.body).toContain('Second source');
    expect(item.body).not.toContain('详细贡献独立可读');
    expect(item.children[0].body).toContain('详细贡献独立可读');
    db.close();
  });
  it('keeps pending mail incomplete and sends it after later reading', async () => {
    const db = setup();
    const send = vi.fn();
    const deps = { sendMessage: send };
    await handleEmitEmailDigest(db, payload([{ email_id: 1, status: 'pending', reason: '需要补读' }]), deps, 'first');
    expect(send).not.toHaveBeenCalled();
    expect(selectEmailsByIds(db, [1])[0].summarized_at).toBeNull();
    await handleEmitEmailDigest(db, payload([displayed(1)]), deps, 'later');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2].items).toHaveLength(1);
    expect(selectEmailsByIds(db, [1])[0].summarized_at).not.toBeNull();
    db.close();
  });
  it('replays a delivered mixed displayed/pending operation without a second send', async () => {
    const db = setup(2);
    const send = vi.fn();
    const request = payload([displayed(1), { email_id: 2, status: 'pending', reason: '需要补读' }]);
    await handleEmitEmailDigest(db, request, { sendMessage: send }, 'mixed');
    await handleEmitEmailDigest(db, request, { sendMessage: send }, 'mixed');
    expect(send).toHaveBeenCalledTimes(1);
    expect(selectEmailsByIds(db, [2])[0].summarized_at).toBeNull();
    db.close();
  });
  it('shows backlog in overview and details and lets a single original return to summary', async () => {
    const db = setup();
    const send = vi.fn();
    await handleEmitEmailDigest(
      db,
      payload([displayed(1)]),
      { sendMessage: send, now: () => new Date('2026-10-03T00:00:00Z') },
      'backlog',
    );
    const document = send.mock.calls[0][2];
    expect(document.overview).toContain('积压补发');
    let position = moveReadingPosition(document, initialReadingPosition(), 'original', 0);
    const original = renderReading(document, position);
    expect(original.keyboard.flat().some((b) => b.text === '返回摘要')).toBe(true);
    position = moveReadingPosition(document, position, 'summary', 0);
    expect(renderReading(document, position).text).toContain('积压补发');
    expect(position).toMatchObject({ view: 'detail', content: 'body', page: 0 });
    db.close();
  });
  it('preserves title-only content beyond the historic 80-character title limit', () => {
    const title = '长'.repeat(100) + '标题尾部';
    const cards = buildEmailDigestCards(`1. ${title}`);
    expect(cards[1].title).toBe(title);
    expect(cards[1].body).not.toContain(title);
  });
});

describe('emit_email_digest evidence enforcement', () => {
  const threeEmails = () => {
    const db = setup(3);
    db.prepare(
      "UPDATE email_items SET subject='Second', body='Shares rose <https://example.com/a> 4% after the deal.' WHERE id=2",
    ).run();
    db.prepare("UPDATE email_items SET subject='Third', body='Merged source text about the deal.' WHERE id=3").run();
    return db;
  };
  const supportedByLink = {
    ...displayed(2),
    action: '无需处理',
    evidence: [{ field: 'summary' as const, quote: 'Shares rose 4% after the deal.' }],
  };
  const unsupported = (email_id: number) => ({
    ...displayed(email_id),
    action: '无需处理。',
    evidence: [{ field: 'summary' as const, quote: 'Shares fell 4% after the deal.' }],
  });

  it('tool-time check names the email and quote that failed, against the text read_email_items serves', () => {
    const db = threeEmails();
    expect(emailItemsForAgent(db, [2])[0].body).toContain('<https://example.com/a>');
    expect(
      checkEmailDigestForAgent(
        db,
        payload([displayed(1), supportedByLink, { email_id: 3, status: 'ignored', reason: '无关' }]),
      ),
    ).toEqual({ ok: true });
    const rejected = checkEmailDigestForAgent(
      db,
      payload([displayed(1), unsupported(2), { email_id: 3, status: 'ignored', reason: '无关' }]),
    );
    expect(rejected).toMatchObject({ ok: false, error: expect.stringContaining('not in the saved source') });
    const issues = (rejected as { issues: string[] }).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('email 2: evidence[0] (summary)');
    expect(issues[0]).toContain('Shares fell 4%');
    expect(checkEmailDigestForAgent(db, payload([{ ...displayed(1), reason: ' ' }]))).toMatchObject({
      ok: false,
      error: 'Email summary requires title, content, reason and action',
    });
    db.close();
  });

  it('tool-time check marks a batch that already went out, so the tool can skip it', () => {
    const db = threeEmails();
    db.prepare("UPDATE email_items SET disposition='summarized'").run();
    expect(
      checkEmailDigestForAgent(
        db,
        payload([displayed(1), supportedByLink, { email_id: 3, status: 'ignored', reason: '无关' }]),
      ),
    ).toEqual({
      ok: false,
      error: 'Every email in item_ids was already summarized, suppressed or skipped',
      issues: [],
      alreadyDisposed: true,
    });
    db.close();
  });

  it('serves the check over the email container service', async () => {
    const db = threeEmails();
    const server = http.createServer(
      createEmailHttpHandler(db, (bearer) =>
        bearer === 'bearer-feed-intel' ? { agentGroupId: 'feed_intel', sessionId: 'sess-feed' } : null,
      ),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/email/digest/check`, {
      method: 'POST',
      headers: { authorization: 'Bearer bearer-feed-intel' },
      body: JSON.stringify(payload([displayed(1), unsupported(2), { email_id: 3, status: 'merged', merged_into: 2 }])),
    });
    expect(await response.json()).toMatchObject({ ok: false, issues: [expect.stringContaining('email 2')] });
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('delivery keeps supported emails, downgrades the unsupported one with its merged source, and records an event', async () => {
    const db = threeEmails();
    const send = vi.fn();
    const recordEvent = vi.fn();
    await handleEmitEmailDigest(
      db,
      payload([displayed(1), unsupported(2), { email_id: 3, status: 'merged', merged_into: 2 }]),
      { sendMessage: send, recordEvent },
      'partial',
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][2].items.map((item: any) => item.sourceIds)).toEqual([[1]]);
    expect(selectEmailsByIds(db, [1])[0].summarized_at).not.toBeNull();
    expect(selectEmailsByIds(db, [2, 3]).map((row) => row.summarized_at)).toEqual([null, null]);
    expect(recordEvent).toHaveBeenCalledTimes(1);
    expect(recordEvent.mock.calls[0][0]).toMatchObject({
      severity: 'warn',
      detail: {
        kind: 'email.digest-evidence-downgraded',
        operationId: 'partial',
        emailIds: '2',
        downgradedCount: 1,
        coveredCount: 3,
        issues: expect.stringContaining('Shares fell 4%'),
      },
    });
    db.close();
  });

  it('delivery treats a structurally invalid digest as a permanent failure without sending', async () => {
    const db = threeEmails();
    const send = vi.fn();
    const attempt = handleEmitEmailDigest(
      db,
      payload([{ email_id: 1, status: 'displayed' }]),
      { sendMessage: send },
      'bad',
    );
    await expect(attempt).rejects.toBeInstanceOf(PermanentDeliveryError);
    await expect(attempt).rejects.toMatchObject({ reason: 'invalid-email-digest' });
    await expect(
      handleEmitEmailDigest(
        db,
        { logical_channel_id: 'email-digest', content_md: 'x', item_ids: [] },
        { sendMessage: send },
      ),
    ).rejects.toBeInstanceOf(PermanentDeliveryError);
    expect(send).not.toHaveBeenCalled();
    expect(selectEmailsByIds(db, [1])[0].summarized_at).toBeNull();
    db.close();
  });

  it('delivery treats a digest overlapping a delivered one as permanent, and a fully covered one as done', async () => {
    const db = threeEmails();
    const send = vi.fn();
    await handleEmitEmailDigest(db, payload([displayed(1)]), { sendMessage: send }, 'first');
    await expect(
      handleEmitEmailDigest(db, payload([displayed(1), supportedByLink]), { sendMessage: send }, 'overlap'),
    ).rejects.toBeInstanceOf(PermanentDeliveryError);
    await handleEmitEmailDigest(db, payload([displayed(1)]), { sendMessage: send }, 'repeat');
    expect(send).toHaveBeenCalledTimes(1);
    db.close();
  });
});

describe('structured email item format', () => {
  it('labels the category, bolds field names and shows the receive time in the Host time zone', async () => {
    const db = setup();
    const send = vi.fn();
    await handleEmitEmailDigest(db, payload([displayed(1)]), { sendMessage: send }, 'format');
    const item = send.mock.calls[0][2].items[0];
    expect(item.label).toBe('📌 待处理');
    expect(formatReadingText(item.body, 'html')).toContain('<b>发件人：</b> &lt;team@example.com&gt;');
    expect(formatReadingText(item.body, 'plain')).not.toContain('分类：');
    expect(emailLocalTime('2026-10-05T00:41:00Z', 'Asia/Shanghai')).toBe('10-05 08:41');
    expect(emailLocalTime('not a date', 'Asia/Shanghai')).toBe('not a date');
    db.close();
  });

  it('sends the Telegram reader as rich HTML and MarkdownV2 alongside plain text', async () => {
    const db = setup();
    const deliver = vi.fn(async (..._args: unknown[]) => '123:1');
    await deliverEmailDigest('email-digest', '邮件摘要', {
      getBinding: () => ({ channel_type: 'telegram', platform_id: 'telegram:123', thread_id: null }),
      getAdapter: () => ({ deliver }),
      readerDb: db,
      cacheMessage: () => {},
      recordEvent: () => {},
    });
    const content = JSON.parse(deliver.mock.calls[0][4] as string);
    expect(content.text).toBe(readingPlainValue(content.text));
    expect(content.reading_rich_html).toMatch(/^<b>/);
    expect(content.reading_markdown_v2).toMatch(/^\*/);
    db.close();
  });
});

describe('digest windows', () => {
  const windowNow = new Date('2026-10-05T01:10:00Z');
  const openWindow = async (db: Database.Database, key = '2026-10-05T09', now = windowNow) => {
    const enqueue = vi.fn(async (..._args: unknown[]) => 'task');
    await runEmailDigest(db, { logicalChannelId: 'email-digest', enqueueDigestTask: enqueue, now, windowKey: key });
    return enqueue.mock.calls.map(([request]) => (request as { emailIds: number[] }).emailIds);
  };
  const deps = () => ({ sendMessage: vi.fn(), updateMessage: vi.fn(), recordEvent: () => {} });

  it('keeps each batch and sends one combined digest when the last batch is written', async () => {
    const db = setup(30);
    const batches = await openWindow(db);
    expect(batches.map((ids) => ids.length)).toEqual([25, 5]);
    const harness = deps();
    await handleEmitEmailDigest(db, payload(batches[0].map(displayed)), harness, 'batch-1');
    expect(harness.sendMessage).not.toHaveBeenCalled();
    expect(selectEmailsByIds(db, batches[0]).every((row) => row.disposition === null)).toBe(true);
    await handleEmitEmailDigest(db, payload(batches[1].map(displayed)), harness, 'batch-2');
    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    const document = harness.sendMessage.mock.calls[0][2];
    expect(document.items).toHaveLength(30);
    expect(document.groups).toEqual([{ label: '📌 待处理', start: 1, end: 30 }]);
    expect(document.title).toBe('邮件摘要 · 10-05 上午');
    expect(selectEmailsByIds(db, [...batches[0], ...batches[1]]).every((row) => row.disposition === 'summarized')).toBe(
      true,
    );
    await handleEmitEmailDigest(db, payload(batches[1].map(displayed)), harness, 'batch-2');
    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('sends at the deadline with unwritten mail pending, and skips mail unwritten in two windows', async () => {
    const db = setup(30);
    const batches = await openWindow(db);
    const harness = deps();
    await handleEmitEmailDigest(db, payload(batches[0].map(displayed)), harness, 'batch-1');
    await finalizeDueEmailDigestWindows(db, harness, new Date('2026-10-05T01:40:00Z'));
    expect(harness.sendMessage).not.toHaveBeenCalled();
    await finalizeDueEmailDigestWindows(db, harness, new Date('2026-10-05T02:00:00Z'));
    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    const first = harness.sendMessage.mock.calls[0][2];
    expect(first.items).toHaveLength(25);
    expect(first.appendix.entries).toHaveLength(5);
    expect(formatReadingText(first.appendix.entries[0], 'plain')).toContain('待补读：本窗口截止时还没有整理完');
    expect(selectEmailsByIds(db, batches[1]).map((row) => [row.disposition, row.digest_pending_rounds])).toEqual(
      Array(5).fill([null, 1]),
    );

    const later = new Date('2026-10-05T06:10:00Z');
    expect(await openWindow(db, '2026-10-05T14', later)).toEqual([batches[1]]);
    await finalizeDueEmailDigestWindows(db, harness, new Date('2026-10-05T07:00:00Z'));
    const second = harness.sendMessage.mock.calls[1]?.[2];
    expect(second?.title).toBe('邮件摘要 · 10-05 下午（10-05 09:10 至 10-05 14:10）');
    expect(selectEmailsByIds(db, batches[1]).map((row) => row.disposition)).toEqual(Array(5).fill('skipped'));
    expect(formatReadingText(second.appendix.entries[0], 'plain')).toContain('连续两个窗口都没能整理完');
    db.close();
  });

  it('leaves mail of an earlier window that is still open to that window', async () => {
    const db = setup(3);
    const first = await openWindow(db);
    insertEmailItems(db, [
      {
        account: 'test',
        account_label: 'test',
        message_id: 'later',
        from_email: 'team@example.com',
        subject: 'Later mail',
        body: 'If you registered, confirm your email.',
        received_at: '2026-10-05T03:00:00Z',
        fetched_at: '2026-10-05T03:01:00Z',
      },
    ]);
    const second = await openWindow(db, '2026-10-05T14', new Date('2026-10-05T06:10:00Z'));
    expect(second.flat()).toEqual([4]);
    expect(first.flat()).toEqual([1, 2, 3]);
    db.close();
  });

  it("lists a merged email with the agent's reason in the skipped list", async () => {
    const db = setup(2);
    const batches = await openWindow(db);
    const harness = deps();
    await handleEmitEmailDigest(
      db,
      payload([
        displayed(batches[0][0]),
        { email_id: batches[0][1], status: 'merged', merged_into: batches[0][0], reason: 'QQ 转发到 Gmail 的同一封' },
      ]),
      harness,
      'merge',
    );
    const document = harness.sendMessage.mock.calls[0][2];
    expect(formatReadingText(document.appendix.entries[0], 'plain')).toBe(
      'Account confirmation\nteam@example.com · 并入第 1 项：QQ 转发到 Gmail 的同一封',
    );
    db.close();
  });

  it('keeps the earlier coverage when a batch repeats covered mail and still sends the rest of that batch', async () => {
    const db = setup(30);
    const batches = await openWindow(db);
    const recordEvent = vi.fn();
    const harness = { ...deps(), recordEvent };
    await handleEmitEmailDigest(db, payload(batches[0].slice(0, 10).map(displayed)), harness, 'part-1');
    const repeatedTitle = { ...displayed(batches[0][9]), title: '后一批的同一封' };
    await handleEmitEmailDigest(
      db,
      payload([repeatedTitle, ...batches[0].slice(10, 25).map(displayed)]),
      harness,
      'part-2',
    );
    await handleEmitEmailDigest(db, payload(batches[0].slice(0, 3).map(displayed)), harness, 'part-3');
    expect(db.prepare('SELECT operation_id FROM email_digest_batches ORDER BY accepted_at').pluck().all()).toEqual([
      'part-1',
      'part-2',
    ]);
    expect(harness.sendMessage).not.toHaveBeenCalled();
    await handleEmitEmailDigest(db, payload(batches[1].map(displayed)), harness, 'batch-2');

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    const document = harness.sendMessage.mock.calls[0][2];
    expect(document.items).toHaveLength(30);
    expect(document.appendix.entries).toEqual([]);
    expect(JSON.stringify(document.items)).toContain('账号确认');
    expect(JSON.stringify(document.items)).not.toContain('后一批的同一封');
    expect(selectEmailsByIds(db, [...batches[0], ...batches[1]]).every((row) => row.disposition === 'summarized')).toBe(
      true,
    );
    expect(recordEvent).not.toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    db.close();
  });

  it('leaves mail merged into a dropped repeat for the next window when the earlier batch did not show it', async () => {
    const db = setup(30);
    const batches = await openWindow(db);
    const harness = deps();
    const [target, merged] = batches[0];
    await handleEmitEmailDigest(
      db,
      payload([{ email_id: target, status: 'ignored', reason: '营销邮件' }, ...batches[0].slice(2, 10).map(displayed)]),
      harness,
      'part-1',
    );
    await handleEmitEmailDigest(
      db,
      payload([
        displayed(target),
        { email_id: merged, status: 'merged', merged_into: target, reason: '同一封的转发' },
        ...batches[0].slice(10, 25).map(displayed),
      ]),
      harness,
      'part-2',
    );
    await handleEmitEmailDigest(db, payload(batches[1].map(displayed)), harness, 'batch-2');

    expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    const document = harness.sendMessage.mock.calls[0][2];
    const appendix = document.appendix.entries.map((entry: Parameters<typeof formatReadingText>[0]) =>
      formatReadingText(entry, 'plain'),
    );
    expect(appendix.join('\n')).not.toContain('明确偏好');
    expect(appendix.some((text: string) => text.includes('待补读：本窗口截止时还没有整理完'))).toBe(true);
    expect(selectEmailsByIds(db, [target, merged]).map((row) => [row.disposition, row.digest_pending_rounds])).toEqual([
      ['summarized', 0],
      [null, 1],
    ]);
    db.close();
  });

  it('keeps mail merged into a dropped repeat merged when the earlier batch showed that email', async () => {
    const db = setup(3);
    const batches = await openWindow(db);
    const harness = deps();
    const [target, merged, other] = batches[0];
    await handleEmitEmailDigest(db, payload([displayed(target)]), harness, 'part-1');
    await handleEmitEmailDigest(
      db,
      payload([
        displayed(target),
        { email_id: merged, status: 'merged', merged_into: target, reason: '同一封的转发' },
        displayed(other),
      ]),
      harness,
      'part-2',
    );
    const document = harness.sendMessage.mock.calls[0][2];
    expect(formatReadingText(document.appendix.entries[0], 'plain')).toContain('并入第 1 项：同一封的转发');
    expect(selectEmailsByIds(db, batches[0]).every((row) => row.disposition === 'summarized')).toBe(true);
    db.close();
  });

  it('orders items by category and lists what the digest left out', async () => {
    const db = setup(3);
    const batches = await openWindow(db);
    const harness = deps();
    await handleEmitEmailDigest(
      db,
      payload([
        { ...displayed(batches[0][0]), category: 'information' as const, title: '了解一下' },
        displayed(batches[0][1]),
        { email_id: batches[0][2], status: 'ignored', reason: '营销邮件' },
      ]),
      harness,
      'mixed',
    );
    const document = harness.sendMessage.mock.calls[0][2];
    expect(document.items.map((item: { id: string; ordinal: number }) => [item.id, item.ordinal])).toEqual([
      [String(batches[0][1]), 1],
      [String(batches[0][0]), 2],
    ]);
    expect(document.groups).toEqual([
      { label: '📌 待处理', start: 1, end: 1 },
      { label: '📰 值得了解', start: 2, end: 2 },
    ]);
    expect(formatReadingText(document.appendix.entries[0], 'plain')).toBe(
      'Account confirmation\nteam@example.com · 略过：营销邮件',
    );
    db.close();
  });
});
