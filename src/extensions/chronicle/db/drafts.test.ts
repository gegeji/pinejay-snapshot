import { lineDiff } from 'diff';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizeContainerWrite, HOST_ONLY_CHRONICLE_WRITE_OPS } from './access-policy.js';
import { getWritableDb } from './connection.js';
import { applyReadOp, applyWriteOp } from './dispatch.js';
import { computeDraftHunks, defaultDraftChangeKind } from './draft-diff.js';
import { draftContentSha256, listDraftVersions, previewDraftVersion, viewDraftChanges } from './draft-versions.js';
import { viewFragment } from './panel-reads.js';
import { addStatements, markFragmentNothingToRecord } from './statements.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import { viewDay } from './views.js';
import { clearDraftSkip, commitDraftVersion, setDraftSkip } from './writes-drafts.js';

const KEY = 'purewriter:article-1';
const V1 = '周六去了苏州。\n\n同行的还有示例丙。\n\n回来的路上一直在下雨。';

let dir: string;
let person: number;

function statement(fragmentId: number, excerpt: string, extra: Record<string, unknown> = {}) {
  return addStatements(
    [
      {
        fragment_id: fragmentId,
        excerpt,
        subject_id: person,
        subject_as: '示例丙',
        kind: 'happened',
        content: excerpt,
        holder_id: 'unknown',
        ...extra,
      },
    ],
    null,
    '编纂官',
  );
}

beforeEach(() => {
  dir = setupChronicleTestDb('drafts-').testDir;
  person = Number(
    getWritableDb()
      .prepare(
        `INSERT INTO entities (type, canonical_name, display_name, first_mentioned, last_updated)
         VALUES ('person', '示例丙', '示例丙', '2026-01-01', '2026-01-01')`,
      )
      .run().lastInsertRowid,
  );
});

afterEach(() => teardownChronicleTestDb(dir));

describe('computeDraftHunks', () => {
  it('gives the same result every time on a heavily rewritten block', () => {
    const before = Array.from({ length: 2000 }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7) % 2000))).join('');
    const after = Array.from({ length: 2000 }, (_, i) => String.fromCharCode(0x6000 + ((i * 11) % 2000))).join('');
    const started = Date.now();
    const first = computeDraftHunks(before, after);
    expect(computeDraftHunks(before, after)).toEqual(first);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('never splits an emoji in a long block', () => {
    const hunks = computeDraftHunks(
      `${'字'.repeat(4000)}😀${'字'.repeat(4000)}`,
      `${'字'.repeat(4000)}😁${'字'.repeat(4000)}`,
    );
    expect(hunks[0]!.oldText).toBe('😀');
    expect(hunks[0]!.newText).toBe('😁');
  });

  it('skips the line search when a long rewrite cannot fit the edit budget', () => {
    const before = Array.from({ length: 4000 }, (_, i) => `第 ${i} 行的原文内容。`).join('\n');
    const after = Array.from({ length: 4000 }, (_, i) => `第 ${i} 行改过的内容，多了几个字。`).join('\n');
    using search = vi.spyOn(lineDiff, 'diff').mockImplementation(() => {
      throw new Error('Unexpected line search on a full rewrite');
    });

    const hunks = computeDraftHunks(before, after);
    const prefix = '第 0 行';
    expect(search).not.toHaveBeenCalled();
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({
      oldStart: prefix.length,
      newStart: prefix.length,
      oldEnd: before.length - 1,
      newEnd: after.length - 1,
      oldText: before.slice(prefix.length, -1),
      newText: after.slice(prefix.length, -1),
      contextBefore: prefix,
      contextAfter: '。',
    });
  });

  it('counts a shared line only as often as it occurs in both drafts', () => {
    const before = '甲\n'.repeat(4000);
    const after = '甲\n' + '乙\n'.repeat(3999);
    using search = vi.spyOn(lineDiff, 'diff');
    const hunks = computeDraftHunks(before, after);
    expect(search).not.toHaveBeenCalled();
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.oldStart).toBe(2);
  });

  it('keeps two small changes separate across thousands of identical lines', () => {
    const shared = '同一行\n'.repeat(3000);
    const before = `甲\n${shared}乙\n`;
    const after = `丙\n${shared}丁\n`;
    const hunks = computeDraftHunks(before, after);
    const last = '甲\n'.length + shared.length;
    expect(hunks.map(({ oldStart, newStart, oldText, newText }) => [oldStart, newStart, oldText, newText])).toEqual([
      [0, 0, '甲', '丙'],
      [last, last, '乙', '丁'],
    ]);
  });

  it('preserves separate edits when repeated insertions exactly fit the line budget', () => {
    const inserted = '新增\n'.repeat(2000);
    const hunks = computeDraftHunks('甲\n乙\n', `${inserted}甲\n${inserted}乙\n`);
    expect(hunks.map(({ oldStart, newText }) => [oldStart, newText])).toEqual([
      [0, inserted],
      [2, inserted],
    ]);
  });

  it('reports separate edits on one line and keeps their offsets', () => {
    const before = '今天去了美术馆看展览，然后吃了一碗面，最后回家了。';
    const after = '今天去了图书馆看展览，然后吃了一碗面，最后回到家了。';
    const hunks = computeDraftHunks(before, after);
    expect(hunks).toHaveLength(2);
    for (const h of hunks) {
      expect(before.slice(h.oldStart, h.oldEnd)).toBe(h.oldText);
      expect(after.slice(h.newStart, h.newEnd)).toBe(h.newText);
    }
  });

  it('defaults by the size and shape of the change', () => {
    expect(defaultDraftChangeKind({ oldText: '，', newText: '。' })).toBe('typo');
    expect(defaultDraftChangeKind({ oldText: ' ', newText: '' })).toBe('typo');
    expect(defaultDraftChangeKind({ oldText: '姓', newText: '就' })).toBeNull();
    expect(defaultDraftChangeKind({ oldText: '【', newText: '（' })).toBe('typo');
    expect(defaultDraftChangeKind({ oldText: '[', newText: '(' })).toBe('typo');
    expect(defaultDraftChangeKind({ oldText: '¥', newText: '€' })).toBeNull();
    expect(defaultDraftChangeKind({ oldText: '−', newText: '+' })).toBeNull();
    expect(defaultDraftChangeKind({ oldText: '1.5', newText: '15' })).toBe('correction');
    expect(defaultDraftChangeKind({ oldText: '5%', newText: '5' })).toBeNull();
    expect(defaultDraftChangeKind({ oldText: '小李', newText: '小王' })).toBeNull();
    expect(defaultDraftChangeKind({ oldText: '', newText: '后来想起一件事。' })).toBe('addition');
    expect(defaultDraftChangeKind({ oldText: '同行的还有两个人', newText: '只有我一个人去' })).toBe('correction');
  });

  it('gives the same key to the same change after a refresh', () => {
    const key = (text: string) => computeDraftHunks('甲乙丙', text)[0]?.key;
    expect(key('甲丁丙')).toBe(key('甲丁丙'));
  });
});

describe('commitDraftVersion', () => {
  it('creates a new fragment per version and leaves the old one untouched', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const text = V1.replace('苏州', '杭州');
    const db = getWritableDb();
    const key = previewDraftVersion(db, KEY, text).changes[0]!.key;
    const second = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [key]: 'correction' } },
      'user',
    );
    const raw = (id: number) =>
      (db.prepare('SELECT raw_text FROM fragments WHERE id = ?').get(id) as { raw_text: string }).raw_text;
    expect(second.version).toBe(2);
    expect(raw(first.fragmentId)).toBe(V1);
    expect(raw(second.fragmentId)).toBe(text);
    const versions = listDraftVersions(db, KEY);
    expect(versions[0]).toMatchObject({
      previous_fragment_id: first.fragmentId,
      content_sha256: draftContentSha256(text),
    });
  });

  it('treats the same content as already committed', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const again = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    expect(again).toMatchObject({ skipped: true, fragmentId: first.fragmentId, version: 1 });
    expect(listDraftVersions(getWritableDb(), KEY)).toHaveLength(1);
  });

  it('commits text that returns to an earlier wording as a new version', () => {
    commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    commitDraftVersion({ documentKey: KEY, rawText: V1 + '补一句。', baseVersion: 1 }, 'user');
    expect(commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 2 }, 'user').version).toBe(3);
  });

  it('refuses a stale review without writing', () => {
    commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    commitDraftVersion({ documentKey: KEY, rawText: V1 + '一', baseVersion: 1 }, 'user');
    expect(() => commitDraftVersion({ documentKey: KEY, rawText: V1 + '二', baseVersion: 1 }, 'user')).toThrow(
      'DRAFT_STALE',
    );
    expect(listDraftVersions(getWritableDb(), KEY)).toHaveLength(2);
  });

  it('needs a choice for a change that a statement cites', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '同行的还有示例丙');
    const text = V1.replace('示例丙', '示例丁');
    const preview = previewDraftVersion(getWritableDb(), KEY, text);
    expect(preview.changes[0]).toMatchObject({ defaultKind: null, statements: [{ id: ids[0] }] });
    expect(() => commitDraftVersion({ documentKey: KEY, rawText: text, baseVersion: 1 }, 'user')).toThrow(
      'classification',
    );
    const done = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [preview.changes[0]!.key]: 'correction' } },
      'user',
    );
    expect(done.version).toBe(2);
  });

  it('needs a choice for a one or two character change nothing cites', () => {
    commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const text = V1.replace('苏州', '杭州');
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    expect(change).toMatchObject({ defaultKind: null, statements: [] });
    expect(() => commitDraftVersion({ documentKey: KEY, rawText: text, baseVersion: 1 }, 'user')).toThrow(
      'needs a classification',
    );
  });

  it('leaves a typo-only version for the compiler while an earlier version waits', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '我去了北京。', baseVersion: 0 }, 'user');
    const text = '我去了上海。';
    const key = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!.key;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [key]: 'typo' } },
      'user',
    );
    const status = () =>
      (
        getWritableDb().prepare('SELECT statement_status FROM fragments WHERE id = ?').get(fragmentId) as {
          statement_status: string | null;
        }
      ).statement_status;
    expect(status()).toBeNull();
    const { ids } = statement(first.fragmentId, '我去了北京');
    expect(viewDraftChanges([String(fragmentId)], getWritableDb()).changes[0]).toMatchObject({
      kind: 'typo',
      statement_ids: ids,
    });
    expect(status()).toBeNull();
  });

  it('marks a typo-only version as having nothing to extract', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    markFragmentNothingToRecord(first.fragmentId, '示例', 'user');
    const text = V1.replace('苏州', '苏洲');
    const key = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!.key;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [key]: 'typo' } },
      'user',
    );
    const row = getWritableDb()
      .prepare('SELECT statement_status, statement_note FROM fragments WHERE id = ?')
      .get(fragmentId) as {
      statement_status: string;
      statement_note: string;
    };
    expect(row.statement_status).toBe('nothing_to_record');
    expect(row.statement_note).toContain('错字');
  });
});

describe('which changes a statement cites', () => {
  it('counts an insertion inside the cited words, which can reverse them', () => {
    const text = '我去过北京。';
    const first = commitDraftVersion({ documentKey: KEY, rawText: text, baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '我去过北京');
    const preview = previewDraftVersion(getWritableDb(), KEY, '我没去过北京。');
    expect(preview.changes[0]).toMatchObject({ defaultKind: null, statements: [{ id: ids[0] }] });
  });

  it('counts words added right against the cited words in the same sentence', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '我去过北京。', baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '去过北京');
    const preview = previewDraftVersion(getWritableDb(), KEY, '我没去过北京。');
    expect(preview.changes[0]).toMatchObject({ defaultKind: null, statements: [{ id: ids[0] }] });
  });

  it('follows a moved paragraph', () => {
    const v1 = '第一段讲别的。\n\n今天去了北京看展。\n\n最后一段。';
    const first = commitDraftVersion({ documentKey: KEY, rawText: v1, baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '今天去了北京看展');
    const v2 = '第一段讲别的。\n\n最后一段。\n\n今天去了北京看展。';
    const moved = previewDraftVersion(getWritableDb(), KEY, v2);
    const classifications = Object.fromEntries(
      moved.changes.map((c) => [c.key, c.statements.length ? 'correction' : 'addition']),
    );
    commitDraftVersion({ documentKey: KEY, rawText: v2, baseVersion: 1, classifications }, 'user');
    const preview = previewDraftVersion(getWritableDb(), KEY, v2.replace('北京', '上海'));
    expect(preview.changes[0]).toMatchObject({ defaultKind: null, statements: [{ id: ids[0] }] });
  });

  it('stays with the statement when the same phrase also appears elsewhere', () => {
    const first = commitDraftVersion(
      { documentKey: KEY, rawText: '我去过北京。小王去过北京。结束。', baseVersion: 0 },
      'user',
    );
    const { ids } = statement(first.fragmentId, '去过北京', { span_start: 1 });
    const v2 = '我去过北泉。小王去过北京。结束。';
    const typo = previewDraftVersion(getWritableDb(), KEY, v2).changes[0]!;
    commitDraftVersion(
      { documentKey: KEY, rawText: v2, baseVersion: 1, classifications: { [typo.key]: 'typo' } },
      'user',
    );
    expect(previewDraftVersion(getWritableDb(), KEY, '我去过上海。小王去过北京。结束。').changes[0]).toMatchObject({
      defaultKind: null,
      statements: [{ id: ids[0] }],
    });
    expect(
      previewDraftVersion(getWritableDb(), KEY, '我去过北泉。小王去过上海。结束。').changes[0]!.statements,
    ).toEqual([]);
  });

  it('stays on a short word when another copy of it exists', () => {
    const v1 = '他吃了面。朋友说他走了。';
    const first = commitDraftVersion({ documentKey: KEY, rawText: v1, baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '他', { span_start: 0 });
    const v2 = '他吃了饭。朋友说他走了。';
    const change = previewDraftVersion(getWritableDb(), KEY, v2).changes[0]!;
    expect(change.statements).toEqual([]);
    commitDraftVersion(
      { documentKey: KEY, rawText: v2, baseVersion: 1, classifications: { [change.key]: 'typo' } },
      'user',
    );
    const next = previewDraftVersion(getWritableDb(), KEY, '她吃了饭。朋友说他走了。').changes[0]!;
    expect(next.statements.map((s) => s.id)).toEqual(ids);
  });

  it('stays put when one change covers both copies of the phrase', () => {
    const first = commitDraftVersion(
      { documentKey: KEY, rawText: '我去过北京。小王去过北京。结束。', baseVersion: 0 },
      'user',
    );
    const { ids } = statement(first.fragmentId, '去过北京', { span_start: 1 });
    const v2 = '我去过北泉。小王去过北京！结束。';
    const preview = previewDraftVersion(getWritableDb(), KEY, v2);
    const classifications = Object.fromEntries(preview.changes.map((c) => [c.key, 'typo']));
    commitDraftVersion({ documentKey: KEY, rawText: v2, baseVersion: 1, classifications }, 'user');
    expect(previewDraftVersion(getWritableDb(), KEY, '我去过上海。小王去过北京！结束。').changes[0]).toMatchObject({
      defaultKind: null,
      statements: [{ id: ids[0] }],
    });
  });

  it('does not count an insertion next to the cited words', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '第一句。第二句。', baseVersion: 0 }, 'user');
    statement(first.fragmentId, '第一句');
    expect(previewDraftVersion(getWritableDb(), KEY, '第一句。补充。第二句。').changes[0]!.statements).toEqual([]);
  });

  it('follows a statement through a version that changed its words', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '今天去了北经看展。', baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '今天去了北经看展');
    commitDraftVersion(
      {
        documentKey: KEY,
        rawText: '今天去了北京看展。',
        baseVersion: 1,
        classifications: { [previewDraftVersion(getWritableDb(), KEY, '今天去了北京看展。').changes[0]!.key]: 'typo' },
      },
      'user',
    );
    const preview = previewDraftVersion(getWritableDb(), KEY, '今天去了上海看展。');
    expect(preview.changes[0]).toMatchObject({ defaultKind: null, statements: [{ id: ids[0] }] });
  });

  it('stops counting a statement once another has corrected it', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '同行的还有示例丙。', baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '同行的还有示例丙');
    const text2 = '同行的还有示例丁。';
    const change = previewDraftVersion(getWritableDb(), KEY, text2).changes[0]!;
    const second = commitDraftVersion(
      { documentKey: KEY, rawText: text2, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    const fresh = statement(second.fragmentId, '同行的还有示例丁', { corrects: ids[0] }).ids;
    const next = previewDraftVersion(getWritableDb(), KEY, '同行的还有示例戊。').changes[0]!;
    expect(next.statements.map((s) => s.id)).toEqual(fresh);
  });
});

describe('extracting from a later version', () => {
  it('refuses an excerpt that reaches into unchanged sentences', () => {
    commitDraftVersion({ documentKey: KEY, rawText: '旧的一句话在这里。', baseVersion: 0 }, 'user');
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: '旧的一句话在这里。新加的一句话。', baseVersion: 1 },
      'user',
    );
    expect(() => statement(fragmentId, '旧的一句话在这里。新加的一句话')).toThrow('outside the changed words');
    expect(statement(fragmentId, '新加的一句话').ids).toHaveLength(1);
  });

  it('stops at an English sentence and a semicolon too', () => {
    commitDraftVersion({ documentKey: KEY, rawText: 'I went to Paris. I saw Tom；我很高兴。', baseVersion: 0 }, 'user');
    const text = 'I went to Rome. I saw Tom；我很高兴。';
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, 'I went to Rome. I saw Tom')).toThrow('outside the changed words');
    expect(statement(fragmentId, 'I went to Rome').ids).toHaveLength(1);
  });

  it('does not treat text with no sentence ends as one long sentence', () => {
    const long = '字'.repeat(300);
    commitDraftVersion({ documentKey: KEY, rawText: `${long}甲${long}`, baseVersion: 0 }, 'user');
    const text = `${long}乙${long}`;
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, `${'字'.repeat(200)}乙`)).toThrow('outside the changed words');
    expect(statement(fragmentId, `${'字'.repeat(10)}乙`, { span_start: 300 - 10 }).ids).toHaveLength(1);
  });

  it('lets a correction that only removes words restate the sentence', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '我没去过北京。', baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '我没去过北京');
    const text = '我去过北京。';
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, '我去过北京')).toThrow('set corrects');
    expect(statement(fragmentId, '我去过北京', { corrects: ids[0] }).ids).toHaveLength(1);
  });

  it('lets a correction remove the first word of a later sentence or line', () => {
    for (const [v1, cited, v2, excerpt] of [
      ['昨天下雨。没去过北京。回家了。', '没去过北京', '昨天下雨。去过北京。回家了。', '去过北京'],
      ['第一行\n不是我去的北京\n第三行', '不是我去的北京', '第一行\n是我去的北京\n第三行', '是我去的北京'],
      ['等了很久……没去成。', '没去成', '等了很久……去成。', '去成'],
    ] as const) {
      const key = `purewriter:${v1.length}-${excerpt.length}`;
      const first = commitDraftVersion({ documentKey: key, rawText: v1, baseVersion: 0 }, 'user');
      const { ids } = statement(first.fragmentId, cited);
      const change = previewDraftVersion(getWritableDb(), key, v2).changes[0]!;
      const { fragmentId } = commitDraftVersion(
        { documentKey: key, rawText: v2, baseVersion: 1, classifications: { [change.key]: 'correction' } },
        'user',
      );
      expect(() => statement(fragmentId, excerpt)).toThrow('set corrects');
      expect(statement(fragmentId, excerpt, { corrects: ids[0] }).ids).toHaveLength(1);
    }
  });

  it('does not reopen the next line when a whole line is removed', () => {
    const v1 = '周一下雨\n周二晴天\n周三去了苏州\n周四回家';
    const first = commitDraftVersion({ documentKey: KEY, rawText: v1, baseVersion: 0 }, 'user');
    statement(first.fragmentId, '周三去了苏州');
    const v2 = '周一下雨\n周三去了苏州\n周四回家';
    const change = previewDraftVersion(getWritableDb(), KEY, v2).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: v2, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, '周三去了苏州')).toThrow('outside the changed words');
  });

  it('does not reopen the line before when the last line is removed', () => {
    const v1 = '周一下雨\n周三去了苏州\n周四回家';
    const first = commitDraftVersion({ documentKey: KEY, rawText: v1, baseVersion: 0 }, 'user');
    statement(first.fragmentId, '周三去了苏州');
    const v2 = '周一下雨\n周三去了苏州';
    const change = previewDraftVersion(getWritableDb(), KEY, v2).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: v2, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, '周三去了苏州')).toThrow('outside the changed words');
  });

  it('does not ask about the last line when a new line follows it', () => {
    const v1 = '周一下雨\n周三去了苏州';
    const first = commitDraftVersion({ documentKey: KEY, rawText: v1, baseVersion: 0 }, 'user');
    statement(first.fragmentId, '周三去了苏州');
    const change = previewDraftVersion(getWritableDb(), KEY, `${v1}\n周四回家`).changes[0]!;
    expect(change.statements).toEqual([]);
  });

  it('accepts a closing quote after the end of the sentence', () => {
    commitDraftVersion({ documentKey: KEY, rawText: '他说：“好的。”', baseVersion: 0 }, 'user');
    const text = '他说：“不行。”';
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(statement(fragmentId, '他说：“不行。”').ids).toHaveLength(1);
  });

  it('lets a statement quote the rest of the changed sentence', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '同行的还有示例丙。', baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '示例丙');
    const text = '同行的还有示例丁。';
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(statement(fragmentId, '同行的还有示例丁', { corrects: ids[0] }).ids).toHaveLength(1);
  });

  it('makes a correction cover every statement citing the change', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '示例丙去了苏州。', baseVersion: 0 }, 'user');
    const a = statement(first.fragmentId, '示例丙去了').ids[0]!;
    const b = statement(first.fragmentId, '去了苏州').ids[0]!;
    const text = '示例丙到过苏州。';
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, '示例丙到过苏州', { corrects: a })).toThrow('set corrects to all');
    expect(statement(fragmentId, '示例丙到过苏州', { corrects: [a, b] }).ids).toHaveLength(1);
  });

  it('checks every change an excerpt touches for a citation', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: '示例丙去了苏州。', baseVersion: 0 }, 'user');
    statement(first.fragmentId, '示例丙');
    const text = '示例丁和朋友们一起高高兴兴地去了苏州。';
    const preview = previewDraftVersion(getWritableDb(), KEY, text);
    const classifications = Object.fromEntries(
      preview.changes.map((c) => [c.key, c.statements.length ? 'correction' : 'addition']),
    );
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications },
      'user',
    );
    expect(() => statement(fragmentId, '示例丁和朋友们一起高高兴兴地去了苏州')).toThrow('set corrects');
  });

  it('does not treat the words around a deletion as changed', () => {
    commitDraftVersion({ documentKey: KEY, rawText: '第一句。要删的句子。第三句。', baseVersion: 0 }, 'user');
    const text = '第一句。第三句。';
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, '第三句')).toThrow('outside the changed words');
  });

  it('asks for corrects against a statement written after the version was committed', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const text = V1.replace('示例丙', '示例丁');
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const second = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    const { ids } = statement(first.fragmentId, '同行的还有示例丙');
    expect(() => statement(second.fragmentId, '示例丁')).toThrow('set corrects');
    expect(statement(second.fragmentId, '示例丁', { corrects: ids[0] }).ids).toHaveLength(1);
  });

  it('does not ask for corrects against a withdrawn statement', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '同行的还有示例丙');
    const text = V1.replace('示例丙', '示例丁');
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const second = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    getWritableDb().prepare(`UPDATE statements SET retracted_at = '2026-01-01T00:00:00Z' WHERE id = ?`).run(ids[0]);
    expect(statement(second.fragmentId, '示例丁').ids).toHaveLength(1);
  });

  it('rejects statements outside the changed words and accepts an addition', () => {
    commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const text = `${V1}\n\n后来听说示例丙是请假来的。`;
    const { fragmentId } = commitDraftVersion({ documentKey: KEY, rawText: text, baseVersion: 1 }, 'user');
    expect(() => statement(fragmentId, '周六去了苏州')).toThrow('outside the changed words');
    expect(statement(fragmentId, '后来听说示例丙是请假来的').ids).toHaveLength(1);
  });

  it('requires corrects when the correction changes cited words', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const { ids } = statement(first.fragmentId, '同行的还有示例丙');
    const text = V1.replace('同行的还有示例丙', '同行的还有示例丁和示例戊');
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'correction' } },
      'user',
    );
    expect(() => statement(fragmentId, '示例丁和示例戊')).toThrow('set corrects');
    expect(statement(fragmentId, '示例丁和示例戊', { corrects: ids[0] }).ids).toHaveLength(1);
    const old = getWritableDb().prepare('SELECT raw_text FROM fragments WHERE id = ?').get(first.fragmentId) as {
      raw_text: string;
    };
    expect(old.raw_text).toBe(V1);
  });

  it('dates new statements on the day the version was submitted', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const db = getWritableDb();
    db.prepare(`UPDATE fragments SET conversation_date = '2026-01-01' WHERE id = ?`).run(first.fragmentId);
    const text = `${V1}\n补充的一句话。`;
    const { fragmentId } = commitDraftVersion({ documentKey: KEY, rawText: text, baseVersion: 1 }, 'user');
    db.prepare(`UPDATE fragments SET conversation_date = '2026-02-02' WHERE id = ?`).run(fragmentId);
    const { ids } = statement(fragmentId, '补充的一句话');
    const row = db.prepare('SELECT said_at FROM statements WHERE id = ?').get(ids[0]) as { said_at: string };
    expect(row.said_at).toBe('2026-02-02');
  });
});

describe('reads', () => {
  it('lists and searches only the newest version, while old ones stay readable', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const second = commitDraftVersion({ documentKey: KEY, rawText: `${V1}补`, baseVersion: 1 }, 'user');
    const listed = applyReadOp({ op: 'list-fragments', argv: [] });
    if (!listed.ok) throw new Error(listed.error);
    const ids = (listed.payload as { rows: Array<Record<string, unknown>> }).rows.map((r) => Number(r.id));
    expect(ids).toContain(second.fragmentId);
    expect(ids).not.toContain(first.fragmentId);
    expect(
      (viewFragment({ fragment_id: first.fragmentId }) as unknown as { fragment: { raw_text: string } }).fragment
        .raw_text,
    ).toBe(V1);
    expect(
      (
        viewFragment({ fragment_id: first.fragmentId }) as unknown as {
          draft: { version: number; latest_version: number };
        }
      ).draft,
    ).toMatchObject({
      version: 1,
      latest_version: 2,
    });
  });

  it('shows one fragment for a same-day resubmission with the statements of both', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const a = statement(first.fragmentId, '周六去了苏州').ids[0];
    const text = `${V1}\n补充的一句话。`;
    const second = commitDraftVersion({ documentKey: KEY, rawText: text, baseVersion: 1 }, 'user');
    const b = statement(second.fragmentId, '补充的一句话').ids[0];
    const date = (
      getWritableDb().prepare('SELECT conversation_date AS d FROM fragments WHERE id = ?').get(first.fragmentId) as {
        d: string;
      }
    ).d;
    const day = viewDay({ date }) as unknown as { fragments: Array<{ id: number; statements: Array<{ id: number }> }> };
    expect(day.fragments.map((f) => f.id)).toEqual([second.fragmentId]);
    expect(day.fragments[0]!.statements.map((s) => s.id).sort()).toEqual([a, b].sort());
  });

  it('keeps what was said on an earlier day and marks that it has a later version', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    getWritableDb().prepare(`UPDATE fragments SET conversation_date = '2026-01-01' WHERE id = ?`).run(first.fragmentId);
    commitDraftVersion({ documentKey: KEY, rawText: `${V1}补`, baseVersion: 1 }, 'user');
    const day = viewDay({ date: '2026-01-01' }) as unknown as { fragments: Array<{ id: number; version: unknown }> };
    expect(day.fragments.map((f) => f.id)).toEqual([first.fragmentId]);
    expect(day.fragments[0]!.version).toEqual({ version: 1, total: 2 });
  });

  it('mentions no version for a fragment with only one', () => {
    const { fragmentId } = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const message = Number(
      getWritableDb()
        .prepare(
          `INSERT INTO fragments (raw_text, conversation_date, is_self, created_at) VALUES ('一条消息', '2026-01-01', 1, '2026-01-01T00:00:00Z')`,
        )
        .run().lastInsertRowid,
    );
    const date = (
      getWritableDb().prepare('SELECT conversation_date AS d FROM fragments WHERE id = ?').get(fragmentId) as {
        d: string;
      }
    ).d;
    for (const d of [date, '2026-01-01']) {
      const day = viewDay({ date: d }) as unknown as { fragments: Array<{ version: unknown }> };
      expect(day.fragments[0]!.version).toBeNull();
    }
    expect((viewFragment({ fragment_id: message }) as unknown as { draft: unknown }).draft).toBeNull();
  });

  it('lists every version on the fragment view', () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const second = commitDraftVersion({ documentKey: KEY, rawText: `${V1}补`, baseVersion: 1 }, 'user');
    const view = viewFragment({ fragment_id: first.fragmentId }) as unknown as {
      draft: { versions: Array<{ version: number; fragment_id: number }> };
    };
    expect(view.draft.versions.map((v) => [v.version, v.fragment_id])).toEqual([
      [2, second.fragmentId],
      [1, first.fragmentId],
    ]);
  });

  it("counts a document's statements on its newest version", () => {
    const first = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    statement(first.fragmentId, '周六去了苏州');
    const text = V1.replace('苏州', '苏洲');
    const change = previewDraftVersion(getWritableDb(), KEY, text).changes[0]!;
    const { fragmentId } = commitDraftVersion(
      { documentKey: KEY, rawText: text, baseVersion: 1, classifications: { [change.key]: 'typo' } },
      'user',
    );
    const listed = applyReadOp({ op: 'list-fragments', argv: [] });
    if (!listed.ok) throw new Error(listed.error);
    const row = (listed.payload as { rows: Array<Record<string, unknown>> }).rows.find(
      (r) => Number(r.id) === fragmentId,
    )!;
    expect(row.statement_count).toBe(1);
  });

  it('tells the compiler what to extract', () => {
    commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'user');
    const { fragmentId } = commitDraftVersion({ documentKey: KEY, rawText: `${V1}\n补充。`, baseVersion: 1 }, 'user');
    const view = applyReadOp({ op: 'view-draft-changes', argv: [String(fragmentId)] });
    if (!view.ok) throw new Error(view.error);
    expect((view.payload as unknown as { changes: Array<{ kind: string }> }).changes.map((c) => c.kind)).toEqual([
      'addition',
    ]);
  });
});

describe('who may write', () => {
  it('keeps every draft write away from agent groups', () => {
    for (const op of ['commit-draft-version', 'set-draft-skip', 'clear-draft-skip']) {
      expect(HOST_ONLY_CHRONICLE_WRITE_OPS.has(op)).toBe(true);
      for (const group of [
        'chronicle_agent',
        'chronicle_compiler',
        'chronicle_auditor',
        'chronicle_adjudicator',
        'chronicle_web_agent',
      ]) {
        expect(authorizeContainerWrite({ op, agentGroupId: group, route: 'bridge' }).ok).toBe(false);
      }
    }
  });

  it('writes an audit row with the operator', () => {
    const { fragmentId } = commitDraftVersion({ documentKey: KEY, rawText: V1, baseVersion: 0 }, 'owner-session');
    const row = getWritableDb()
      .prepare(`SELECT actor FROM audit_log WHERE table_name = 'draft_versions' AND row_id = ?`)
      .get(String(fragmentId)) as { actor: string };
    expect(row.actor).toBe('owner-session');
  });

  it('goes through the writer op table', () => {
    const result = applyWriteOp({
      op: 'commit-draft-version',
      argv: [],
      fields: { document_key: KEY, raw_text: V1, base_version: 0 },
      actor: 'user',
    });
    expect(result).toMatchObject({ ok: true, stdout: expect.stringContaining('version 1') });
  });

  it('skips until the content changes', () => {
    setDraftSkip(KEY, draftContentSha256(V1), 'user');
    clearDraftSkip(KEY, 'user');
    expect(getWritableDb().prepare('SELECT COUNT(*) AS n FROM draft_skips').get()).toEqual({ n: 0 });
  });
});
