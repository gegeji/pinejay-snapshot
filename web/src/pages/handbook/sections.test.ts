import { describe, it, expect } from 'vitest';

import { headingAnchorId, splitChapterTabs } from './sections';

describe('splitChapterTabs', () => {
  it('keeps the title and lead-in above the first marker and splits each layer with its key and label', () => {
    const { lead, tabs } = splitChapterTabs(
      '# 标题\n\n开场。\n\n<!-- tab: guide 使用指南 -->\n\n## 甲\n\n一\n\n<!-- tab: mechanism 机制原理 -->\n\n## 乙\n\n二\n',
    );
    expect(lead).toBe('# 标题\n\n开场。');
    expect(tabs).toEqual([
      { key: 'guide', label: '使用指南', body: '## 甲\n\n一' },
      { key: 'mechanism', label: '机制原理', body: '## 乙\n\n二' },
    ]);
  });

  it('does not treat a marker inside a fence as a layer', () => {
    const { tabs } = splitChapterTabs(
      '<!-- tab: guide 指南 -->\n\n````markdown\n```\n<!-- tab: fake 假 -->\n```\n````\n\n尾\n',
    );
    expect(tabs.map((tab) => tab.key)).toEqual(['guide']);
    expect(tabs[0].body).toContain('<!-- tab: fake 假 -->');
  });

  it('returns the whole chapter as lead when it has no markers', () => {
    const { lead, tabs } = splitChapterTabs('# 只有标题\n\n## 小节\n\n一段话。\n');
    expect(tabs).toEqual([]);
    expect(lead).toBe('# 只有标题\n\n## 小节\n\n一段话。');
  });
});

describe('headingAnchorId', () => {
  it('keeps CJK, lowercases ASCII and hyphenates spaces', () => {
    expect(headingAnchorId('数据怎么流过它')).toBe('数据怎么流过它');
    expect(headingAnchorId('Runtime Board 自身')).toBe('runtime-board-自身');
    expect(headingAnchorId('代码和存储在哪里?')).toBe('代码和存储在哪里');
  });
});
