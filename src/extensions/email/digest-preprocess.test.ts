import { describe, expect, it } from 'vitest';

import {
  analyzeEmailDigestHints,
  formatDigestPreprocessContext,
  possibleDuplicateGroups,
  preprocessEmailDigestRows,
} from './digest-preprocess.js';
import { splitEmailDigestBatches } from './digest.js';
import type { EmailItem } from './queries.js';

function email(overrides: Partial<EmailItem> = {}): EmailItem {
  return {
    id: 1,
    account: 'personal@example.test',
    account_label: 'Personal',
    message_id: 'message-1',
    from_email: 'sender@example.test',
    from_name: 'Sender',
    subject: 'Subject',
    body: 'Body',
    received_at: '2026-06-02T01:00:00.000Z',
    fetched_at: '2026-06-02T01:05:00.000Z',
    importance: 'normal',
    starred: false,
    summarized_at: null,
    urgent_pushed_at: null,
    disposition: null,
    disposition_at: null,
    disposition_reason: null,
    disposition_actor: null,
    ...overrides,
  };
}

describe('email digest preprocessing', () => {
  it('suppresses expired campus facility notices before agent summarization', () => {
    const result = preprocessEmailDigestRows(
      [
        email({
          id: 10,
          from_name: 'Example University Campus Facility Management',
          subject: '示例宿舍楼消防联动测试',
          body: '5 月 26 日示例宿舍楼（A1 - A4）消防联动测试，9:30–11:30 A1 / A2。',
          received_at: '2026-05-26T00:30:00.000Z',
        }),
      ],
      new Date('2026-06-02T10:00:00.000Z'),
    );

    expect(result.deliverableRows).toHaveLength(0);
    expect(result.suppressed).toEqual([
      expect.objectContaining({
        id: 10,
        reason: 'expired_event',
        detail: expect.stringContaining('2026-05-26'),
      }),
    ]);
  });

  it('suppresses repeated YouTrack issue/version updates but keeps the first copy', () => {
    const result = preprocessEmailDigestRows(
      [
        email({
          id: 1,
          from_email: 'youtrack@example.test',
          subject: 'VIM-1693 Add support for autocmd',
          body: 'Fix version has been changed to 2.33.0.',
        }),
        email({
          id: 2,
          from_email: 'youtrack@example.test',
          subject: 'VIM-1693 Add support for autocmd',
          body: 'Fix version has been changed to 2.33.0.',
        }),
      ],
      new Date('2026-06-02T10:00:00.000Z'),
    );

    expect(result.deliverableRows.map((row) => row.id)).toEqual([1]);
    expect(result.suppressed).toEqual([
      expect.objectContaining({
        id: 2,
        reason: 'duplicate_notice',
      }),
    ]);
  });

  it('flags impossible citation direction when an older paper is listed as a candidate citing work', () => {
    const hints = analyzeEmailDigestHints(
      email({
        subject: 'Citation alert: Through the Lens of Hubness',
        body: [
          '《Through the Lens of Hubness: A Revisit on Graph-Based Approximate Nearest Neighbor Search》 2026',
          '《VBASE: Unifying Online Vector Similarity Search and Relational Queries》 2023',
        ].join('\n'),
      }),
      new Date('2026-06-02T10:00:00.000Z'),
    );

    expect(hints).toEqual([
      expect.objectContaining({
        kind: 'citation_direction_impossible',
        severity: 'block',
        message: expect.stringContaining('不能作为 2026 年论文的新增引用来源'),
      }),
    ]);
  });

  it('suppresses an expired English workshop invitation (2026-06-04 incident)', () => {
    const result = preprocessEmailDigestRows(
      [
        email({
          id: 22761,
          from_email: 'events@university.example',
          subject: '[Invitation] Example University Joint Workshop on Frontier AI Research - May 28',
          body: 'We are excited to invite you to the Joint Workshop on Frontier AI Research tomorrow!\nTime: Thursday, May 28, 2026, 10:00 - 12:00.\nKindly scan the QR code to complete your registration.',
          received_at: '2026-05-27T04:01:44.000Z',
        }),
      ],
      new Date('2026-06-04T06:00:00.000Z'),
    );

    expect(result.deliverableRows).toHaveLength(0);
    expect(result.suppressed).toEqual([
      expect.objectContaining({ id: 22761, reason: 'expired_event', detail: expect.stringContaining('2026-05-28') }),
    ]);
  });

  it('flags a deliverable batch as backlog when its mail predates the digest window', () => {
    const result = preprocessEmailDigestRows(
      [
        email({
          id: 1,
          subject: 'Daily papers of 28 May 2026',
          body: 'A roundup with no event date.',
          received_at: '2026-05-28T01:00:00.000Z',
        }),
      ],
      new Date('2026-06-04T06:00:00.000Z'),
    );

    expect(result.deliverableRows.map((row) => row.id)).toEqual([1]);
    expect(result.backlog.isBacklog).toBe(true);
    expect(result.backlog.count).toBe(1);
    expect(result.backlog.oldestAgeDays).toBe(7);

    const context = formatDigestPreprocessContext(result);
    expect(context).toContain('积压补发');
    expect(context).toContain('7 天前');
  });

  it('does not flag a fresh same-window batch as backlog', () => {
    const result = preprocessEmailDigestRows(
      [email({ id: 1, received_at: '2026-06-04T03:00:00.000Z' })],
      new Date('2026-06-04T06:00:00.000Z'),
    );

    expect(result.backlog.isBacklog).toBe(false);
    expect(result.backlog.count).toBe(0);
    expect(formatDigestPreprocessContext(result)).not.toContain('积压补发');
  });

  it('marks repeated Scholar paper titles as merge hints rather than separate paper cards', () => {
    const result = preprocessEmailDigestRows(
      [
        email({
          id: 1,
          subject: 'Google Scholar Alert - vector database',
          body: '[PDF] VecBench: A Controllable Benchmark for Filtered Vector Search\nA Author - 2026',
        }),
        email({
          id: 2,
          subject: 'Google Scholar Alert - vector search',
          body: '[PDF] VecBench: A Controllable Benchmark for Filtered Vector Search\nA Author - 2026',
        }),
      ],
      new Date('2026-06-02T10:00:00.000Z'),
    );

    expect(result.hintsByEmailId.get(1)).toEqual([
      expect.objectContaining({ kind: 'paper_duplicate', severity: 'info' }),
    ]);
    expect(result.hintsByEmailId.get(2)).toEqual([
      expect.objectContaining({ kind: 'paper_duplicate', severity: 'info' }),
    ]);
  });
});

describe('possible cross-account duplicates', () => {
  const row = (id: number, account: string, subject: string, received_at: string, from_email = 'news@example.com') =>
    ({ id, account, subject, received_at, from_email, body: '' }) as EmailItem;

  it('groups different-account copies with the same sender and forwarded subject received close together', () => {
    expect(
      possibleDuplicateGroups([
        row(1, 'gmail', 'Weekly update', '2026-10-05T01:00:00Z'),
        row(2, 'qq', 'Fwd: Weekly update', '2026-10-05T01:05:00Z'),
        row(3, 'qq', '转发：Weekly update', '2026-10-05T03:00:00Z'),
        row(4, 'gmail', 'Weekly update', '2026-10-05T01:02:00Z', 'other@example.com'),
        row(5, 'qq', 'Other subject', '2026-10-05T01:01:00Z'),
        row(6, 'qq', 'Same account', '2026-10-05T01:00:00Z'),
        row(7, 'qq', 'Same account', '2026-10-05T01:01:00Z'),
      ]),
    ).toEqual([[1, 2]]);
  });

  it('hints each member with the others and keeps the group in one batch', () => {
    const rows = [
      ...Array.from({ length: 24 }, (_, i) =>
        row(100 + i, 'gmail', `Mail ${i}`, '2026-10-05T00:00:00Z', `s${i}@x.com`),
      ),
      row(1, 'gmail', 'Weekly update', '2026-10-05T01:00:00Z'),
      row(2, 'qq', 'Fwd: Weekly update', '2026-10-05T01:05:00Z'),
    ];
    const result = preprocessEmailDigestRows(rows, new Date('2026-10-05T02:00:00Z'));
    expect(result.duplicateGroups).toEqual([[1, 2]]);
    expect(result.hintsByEmailId.get(1)?.find((hint) => hint.kind === 'possible_duplicate')?.message).toContain('#2');
    expect(formatDigestPreprocessContext(result)).toContain('possible_duplicate');
    expect(
      splitEmailDigestBatches(result.deliverableRows, result.duplicateGroups).map((batch) => batch.map((r) => r.id)),
    ).toEqual([rows.slice(0, 24).map((r) => r.id), [1, 2]]);
  });
});

describe('possible duplicate group bounds', () => {
  const row = (id: number, account: string, minute: number, body = '') =>
    ({
      id,
      account,
      subject: 'Invoice',
      received_at: new Date(Date.UTC(2026, 9, 5, 1, minute)).toISOString(),
      from_email: 'billing@example.com',
      body,
    }) as EmailItem;

  it('takes one email per account within ten minutes of the first member', () => {
    expect(possibleDuplicateGroups([row(1, 'gmail', 0), row(2, 'qq', 3), row(3, 'outlook', 9)])).toEqual([[1, 2, 3]]);
    expect(
      possibleDuplicateGroups([row(1, 'gmail', 0), row(2, 'qq', 8), row(3, 'gmail', 16), row(4, 'qq', 24)]),
    ).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(possibleDuplicateGroups([row(1, 'gmail', 0), row(2, 'gmail', 2), row(3, 'qq', 4)])).toEqual([[1, 3]]);
  });

  it('splits a group back into single emails when it exceeds the batch body budget', () => {
    const rows = [row(1, 'gmail', 0, 'a'.repeat(900_000)), row(2, 'qq', 1, 'b'.repeat(900_000))];
    expect(splitEmailDigestBatches(rows, possibleDuplicateGroups(rows)).map((batch) => batch.map((r) => r.id))).toEqual(
      [[1], [2]],
    );
  });
});
