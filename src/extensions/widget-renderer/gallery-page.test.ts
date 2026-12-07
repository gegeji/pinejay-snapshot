import { runInNewContext } from 'node:vm';

import { describe, expect, test } from 'vitest';

import { buildGalleryPage, buildGalleryUnauthorizedPage } from './gallery-page.js';
import { PANEL_THEME_CSS } from './panel-theme.js';

const page = buildGalleryPage({ items: [], nextCursor: null, secret: 's' });

function themeAfterBootstrap(html: string, saved: string | null, systemDark: boolean): string | undefined {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((match) => match[1])
    .find((source) => source.includes('nanoclaw-widget-theme'));
  if (!script) throw new Error('gallery has no theme bootstrap');
  const attributes = new Map<string, string>();
  runInNewContext(script, {
    localStorage: { getItem: () => saved },
    window: { matchMedia: () => ({ matches: systemDark }) },
    document: { documentElement: { setAttribute: (name: string, value: string) => attributes.set(name, value) } },
  });
  return attributes.get('data-theme');
}

describe('widget gallery theme', () => {
  test('uses the panel tokens rather than its own color values', () => {
    expect(page).toContain(PANEL_THEME_CSS);
    expect(page).toContain('--bg: var(--panel-bg-canvas)');
    expect(page).toContain('<html data-theme="light">');
    expect(page).not.toMatch(/data-theme="(?:latte|frappe|macchiato|mocha)"|#eff1f5|#4c4f69/);
    expect(buildGalleryUnauthorizedPage()).toContain('background:var(--panel-bg-canvas)');
  });

  test.each([
    [null, false, 'light'],
    [null, true, 'dark'],
    ['dark', false, 'dark'],
    ['latte', true, 'light'],
    ['macchiato', false, 'dark'],
    ['unknown', true, 'dark'],
  ])('stored %s with system dark %s opens in %s', (saved, systemDark, expected) => {
    expect(themeAfterBootstrap(page, saved, systemDark)).toBe(expected);
  });
});

describe('widget gallery copy', () => {
  test('separates card facts by spacing, not by glyphs', () => {
    const html = buildGalleryPage({
      items: [
        { id: 'widget_' + '0'.repeat(32), title: 'Demo', createdAt: 0, status: 'draft', createdByAgentGroup: 'g' },
      ],
      nextCursor: 'cursor-5',
      secret: 's',
      agentGroupId: 'g',
    });
    const text = html.replace(/<style>[\s\S]*?<\/style>|<script>[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
    expect(text).not.toMatch(/[·→✓•]/);
    expect(text).toContain('分组：g');
    expect(html).toContain('>下一页</a>');
    expect(buildGalleryUnauthorizedPage()).not.toMatch(/[·→]/);
  });
});
