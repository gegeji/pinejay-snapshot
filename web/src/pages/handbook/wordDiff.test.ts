import { describe, expect, it } from 'vitest';

import { buildDiffHunks, diffStats, hasChanges, tokenizeForWordDiff } from './wordDiff';

describe('tokenizeForWordDiff', () => {
  it('keeps latin words whole and splits CJK per character', () => {
    expect(tokenizeForWordDiff('host 编排,容器干活')).toEqual(['host', ' ', '编', '排', ',', '容', '器', '干', '活']);
  });

  it('keeps digit runs and whitespace runs as single tokens', () => {
    expect(tokenizeForWordDiff('retry  2026次')).toEqual(['retry', '  ', '2026', '次']);
  });
});

describe('buildDiffHunks', () => {
  it('marks only the changed words inside a replaced Chinese line', () => {
    const hunks = buildDiffHunks('容器只读挂载收件库\n', '容器只写自己的发件库\n');
    expect(hunks).toHaveLength(1);
    const change = hunks[0];
    if (change.kind !== 'change') throw new Error('expected a change hunk');
    expect(change.segments[0]).toEqual({ kind: 'same', text: '容器只' });
    expect(change.segments.some((s) => s.kind === 'del' && s.text.includes('读'))).toBe(true);
    expect(change.segments.some((s) => s.kind === 'add' && s.text.includes('写'))).toBe(true);
  });

  it('keeps unchanged runs as context hunks around a change', () => {
    const oldText = '第一段不变\n\n第二段旧词\n\n第三段不变\n';
    const newText = '第一段不变\n\n第二段新词\n\n第三段不变\n';
    const hunks = buildDiffHunks(oldText, newText);
    expect(hunks.map((h) => h.kind)).toEqual(['context', 'change', 'context']);
  });

  it('treats pure additions and identical texts correctly', () => {
    const added = buildDiffHunks('原有段落\n', '原有段落\n新增一段 with words\n');
    expect(hasChanges(added)).toBe(true);
    const stats = diffStats(added);
    expect(stats.deletedWords).toBe(0);
    expect(stats.addedWords).toBeGreaterThan(0);

    const same = buildDiffHunks('一样的\n', '一样的\n');
    expect(hasChanges(same)).toBe(false);
  });
});
