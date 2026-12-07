import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const html = fs.readFileSync(path.resolve(import.meta.dirname, '../index.html'), 'utf8');

describe('index.html page shell', () => {
  it('puts the skeleton inside #root so React replaces it on mount', () => {
    const root = html.slice(html.indexOf('<div id="root">'), html.indexOf('<script type="module"'));
    expect(root).toContain('class="ps-rail"');
    expect(root).toContain('class="ps-tabs"');
    expect(root).toContain('class="ps-desk"');
    expect(root).toContain('class="ps-phone"');
  });

  it('lists the six tab bar entries and five rail icons', () => {
    const tabs = html.match(/<div class="ps-tab">/g) ?? [];
    expect(tabs).toHaveLength(6);
    const rail = html.slice(html.indexOf('class="ps-rail"'), html.indexOf('class="ps-col"'));
    expect(rail.match(/<svg/g)).toHaveLength(5);
  });

  it('themes the shell with the data-theme attribute the guard script sets', () => {
    expect(html).toContain("[data-theme='dark'] .ps");
    expect(html).toContain('#181825');
    expect(html).toContain('#282839');
    expect(html).toContain("setAttribute('data-theme', resolved)");
  });

  it('switches layouts at the same 768px breakpoint as the real navigation', () => {
    expect(html).toContain('@media (max-width: 767.98px)');
  });

  it('does not depend on the script bundle', () => {
    const shellEnd = html.indexOf('<script type="module"');
    expect(html.slice(0, shellEnd)).not.toMatch(/src="\/src\//);
  });
});
