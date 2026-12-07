import { describe, it, expect } from 'vitest';
import fs from 'fs';

describe('curation_rules template structure', () => {
  const txt = fs.readFileSync('config/curation_rules.template.md', 'utf-8');

  it('has the three required sections in order', () => {
    const a = txt.indexOf('## 手写规则');
    const b = txt.indexOf('## 反馈自动追加');
    const c = txt.indexOf('## Hermes 综合归档');
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
  });

  it('preserves all 5 sub-sections under 手写规则 in the correct order', () => {
    const manual = txt.slice(txt.indexOf('## 手写规则'), txt.indexOf('## 反馈自动追加'));

    expect(manual).toContain('### 全局规则');
    expect(manual).toContain('### AI 频道专项');
    expect(manual).toContain('### Deep 频道专项');
    expect(manual).toContain('### News 频道专项');
    expect(manual).toContain('### Email 摘要专项');

    const order = ['### 全局规则', '### AI 频道专项', '### Deep 频道专项', '### News 频道专项', '### Email 摘要专项'];

    let lastIndex = -1;
    for (const heading of order) {
      const currentIndex = manual.indexOf(heading);
      expect(currentIndex).toBeGreaterThan(lastIndex);
      lastIndex = currentIndex;
    }
  });
});
