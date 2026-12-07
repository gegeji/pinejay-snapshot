import { describe, expect, test, vi } from 'vitest';

import {
  findWidgetFontByFamily,
  findWidgetFontById,
  materializeWidgetFonts,
  resolveWidgetFontAsset,
  widgetFontStylesheetPath,
  WIDGET_FONTS,
} from './font-library.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

describe('WIDGET_FONTS catalog', () => {
  test('every entry has required fields', () => {
    for (const font of WIDGET_FONTS) {
      expect(font.id).toMatch(/^[a-z0-9-]+$/);
      expect(font.family).toBeTruthy();
      expect(font.package).toBeTruthy();
      expect(font.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(font.license).toBeTruthy();
      expect(font.faces.length).toBeGreaterThan(0);
      for (const face of font.faces) {
        expect(face.weight).toBeGreaterThan(0);
        expect(['normal', 'italic']).toContain(face.style);
        expect(face.css).toBeTruthy();
      }
    }
  });

  test('ids are unique', () => {
    const ids = WIDGET_FONTS.map((font) => font.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('families are unique', () => {
    const families = WIDGET_FONTS.map((font) => font.family.toLowerCase());
    expect(new Set(families).size).toBe(families.length);
  });
});

describe('findWidgetFontById', () => {
  test('finds noto-serif-sc', () => {
    const font = findWidgetFontById('noto-serif-sc');
    expect(font?.family).toBe('Noto Serif SC');
  });

  test('returns undefined for unknown id', () => {
    expect(findWidgetFontById('nonexistent')).toBeUndefined();
  });
});

describe('findWidgetFontByFamily', () => {
  test('finds by exact family name', () => {
    const font = findWidgetFontByFamily('LXGW WenKai');
    expect(font?.id).toBe('lxgw-wenkai');
  });

  test('is case-insensitive', () => {
    const font = findWidgetFontByFamily('lxgw wenkai');
    expect(font?.id).toBe('lxgw-wenkai');
  });

  test('trims whitespace', () => {
    const font = findWidgetFontByFamily('  Newsreader  ');
    expect(font?.id).toBe('newsreader');
  });

  test('returns undefined for unknown family', () => {
    expect(findWidgetFontByFamily('Comic Sans MS')).toBeUndefined();
  });
});

describe('widgetFontStylesheetPath', () => {
  test('returns a /assets/fonts/ path', () => {
    const font = findWidgetFontById('noto-serif-sc')!;
    const url = widgetFontStylesheetPath(font);
    expect(url).toBe('/assets/fonts/noto-serif-sc/5.3.1/font.css');
  });
});

describe('resolveWidgetFontAsset', () => {
  test('resolves a stylesheet path', () => {
    const resolved = resolveWidgetFontAsset('/tmp/fonts', '/assets/fonts/noto-serif-sc/5.3.0/font.css');
    expect(resolved).toBe('/tmp/fonts/noto-serif-sc/5.3.0/font.css');
  });

  test('resolves a woff2 file', () => {
    const resolved = resolveWidgetFontAsset(
      '/tmp/fonts',
      '/assets/fonts/lxgw-wenkai/1.7.0/400-lxgwwenkai-regular-subset-10.woff2',
    );
    expect(resolved).toBe('/tmp/fonts/lxgw-wenkai/1.7.0/400-lxgwwenkai-regular-subset-10.woff2');
  });

  test('rejects non-font paths', () => {
    expect(resolveWidgetFontAsset('/tmp/fonts', '/api/widgets')).toBeNull();
  });

  test('rejects malformed segments', () => {
    expect(resolveWidgetFontAsset('/tmp/fonts', '/assets/fonts/../../../etc/passwd')).toBeNull();
    expect(resolveWidgetFontAsset('/tmp/fonts', '/assets/fonts/id/1.0/../../other.woff2')).toBeNull();
  });

  test('rejects non-woff2 and non-css files', () => {
    expect(resolveWidgetFontAsset('/tmp/fonts', '/assets/fonts/id/1.0/shell.sh')).toBeNull();
  });
});

describe('materializeWidgetFonts', () => {
  test('writes every catalog version', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'font-test-'));
    try {
      const { written } = await materializeWidgetFonts(temp);
      expect(written.length).toBe(WIDGET_FONTS.length);
      for (const font of WIDGET_FONTS) {
        const stylesheet = path.join(temp, font.id, font.version, 'font.css');
        expect(
          await fs.access(stylesheet).then(
            () => true,
            () => false,
          ),
        ).toBe(true);
        const css = await fs.readFile(stylesheet, 'utf8');
        expect(css).toMatch(/@font-face/);
        expect(css).toMatch(new RegExp(`font-family:'${font.family.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
      }
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  });

  test('is idempotent: does not rewrite existing versions', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'font-test-'));
    try {
      await materializeWidgetFonts(temp);
      const first = await fs.stat(path.join(temp, 'noto-serif-sc', '5.3.1', 'font.css'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      const { written } = await materializeWidgetFonts(temp);
      expect(written.length).toBe(0);
      const second = await fs.stat(path.join(temp, 'noto-serif-sc', '5.3.1', 'font.css'));
      expect(second.mtimeMs).toBe(first.mtimeMs);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  });

  test('each woff2 is copied', async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'font-test-'));
    try {
      await materializeWidgetFonts(temp, [findWidgetFontById('lxgw-wenkai')!]);
      const dir = path.join(temp, 'lxgw-wenkai', '1.7.0');
      const files = await fs.readdir(dir);
      const woff2 = files.filter((name) => name.endsWith('.woff2'));
      expect(woff2.length).toBeGreaterThan(100);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  });
});
