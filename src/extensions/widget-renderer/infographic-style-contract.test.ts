import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';

import { findWidgetThemeViolation } from './theme-validation.js';
import { findWidgetVisualContractViolation } from './visual-contract-validation.js';

const repoFile = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('widget infographic style references', () => {
  test('editorial specimen is token-safe and keeps all authored copy selectable', () => {
    const html = repoFile('container/skills/widget-author/examples/editorial-specimen-policy-map.html');

    expect(findWidgetThemeViolation(html)).toBeNull();
    expect(findWidgetVisualContractViolation(html)).toBeNull();
    expect(html).toContain('data-nanoclaw-contract="1"');
    expect(html).toContain('data-nanoclaw-kind="infographic"');
    expect(html).toContain('data-nanoclaw-style="editorial-specimen"');
    expect(html.match(/data-nanoclaw-role="dominant-visual"/g)).toHaveLength(1);
    expect(html.match(/data-nanoclaw-role="inspection-lens"/g)).toHaveLength(3);
    expect(html).toContain('日本行政一页政策地图的风格解剖');
    expect(html).toContain('高密度网格');
    expect(html).not.toMatch(/<(?:img|canvas)\b/i);
    expect(html).not.toMatch(/<(?:style|script)\b/i);
  });

  test('preserves alma-container as an explicitly named historical reference', () => {
    const html = repoFile('container/skills/widget-author/examples/alma-container-policy-map.html');
    const skill = repoFile('container/skills/widget-author/SKILL.md');

    expect(findWidgetThemeViolation(html)).toBeNull();
    expect(findWidgetVisualContractViolation(html)).toMatch(/frozen historical reference/);
    expect(html).toContain('data-nanoclaw-style="alma-container"');
    expect(skill).toContain('Never generate `alma-container`');
    expect(skill).toContain('Frozen history: `alma-container`');
    expect(skill).not.toContain('## Legacy module: `alma-container`');
    expect(skill).not.toContain('| Flowchart | Boxes + arrows');
    expect(skill).toContain('examples/editorial-specimen-policy-map.html');
  });

  test('the skill points at no deleted example', () => {
    const skill = repoFile('container/skills/widget-author/SKILL.md');
    for (const match of skill.matchAll(/examples\/([\w.-]+\.html)/g)) {
      expect(() => repoFile(`container/skills/widget-author/examples/${match[1]}`), match[1]).not.toThrow();
    }
  });
});
