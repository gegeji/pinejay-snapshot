import { describe, expect, it } from 'vitest';

import { chapterOutline, countFigures } from './handbookOutline';

describe('countFigures', () => {
  it('counts numbered figure fences only, so a later layer continues the chapter figure numbers', () => {
    const markdown = [
      '```mermaid',
      'flowchart LR',
      '```',
      '```bash',
      'echo hi',
      '```',
      '````markdown',
      '```mermaid',
      '```',
      '````',
      '```figure-tables',
      'tables: []',
      '```',
    ].join('\n');
    expect(countFigures(markdown)).toBe(2);
  });
});

describe('chapterOutline', () => {
  it('numbers ## sections from 1 and nests ### under them, skipping fenced lines', () => {
    const entries = chapterOutline('## 甲\n\n### 甲一\n\n```bash\n## 注释\n```\n\n## 乙\n', true);
    expect(entries.map((entry) => [entry.number, entry.title, entry.children.map((child) => child.title)])).toEqual([
      [1, '甲', ['甲一']],
      [2, '乙', []],
    ]);
  });
});
