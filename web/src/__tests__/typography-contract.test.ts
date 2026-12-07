import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(process.cwd(), 'web/src/index.css'), 'utf8');
const html = readFileSync(resolve(process.cwd(), 'web/index.html'), 'utf8');
const flatCss = css.replace(/\s+/g, ' ');

describe('CJK typography contract', () => {
  it('uses simplified Chinese document semantics and a system Latin face before PingFang', () => {
    expect(html).toContain('<html lang="zh-CN">');
    const latin = String.raw`-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial,`;
    const stack = (cjk: string) =>
      new RegExp(String.raw`--font-sans:\s*` + latin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + String.raw`\s*` + cjk);
    expect(flatCss).toMatch(
      stack(String.raw`'PingFang SC', 'Hiragino Sans GB', 'Noto Sans SC', 'Microsoft YaHei', sans-serif;`),
    );
    expect(flatCss).toMatch(
      stack(String.raw`'PingFang HK', 'Noto Sans HK', 'Noto Sans TC', 'Microsoft JhengHei', sans-serif;`),
    );
    expect(flatCss).toMatch(
      stack(String.raw`'Hiragino Sans', 'Hiragino Kaku Gothic ProN', 'Noto Sans JP', 'Yu Gothic', Meiryo, sans-serif;`),
    );
    expect(css).not.toContain('Figtree');
  });

  it('maps every Tailwind weight name to W3, W5 or W6 only', () => {
    for (const name of ['thin', 'extralight', 'light', 'normal']) {
      expect(css).toContain(`--font-weight-${name}: 400`);
    }
    expect(css).toContain('--font-weight-medium: 500');
    for (const name of ['semibold', 'bold', 'extrabold', 'black']) {
      expect(css).toContain(`--font-weight-${name}: 600`);
    }
    expect(css).not.toMatch(/font:\s*(?:620|700)\b/);
  });

  it('disables synthetic weights and pins semantic bold to W6', () => {
    expect(css).toContain('font-synthesis: none');
    expect(css).toMatch(/b,\s*\nstrong\s*\{\s*font-weight:\s*600/);
  });
});
