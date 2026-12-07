import { describe, test, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import { injectWidgetShell, sanitizeUserHtml } from './inject.js';
import { PANEL_THEME_CSS } from './panel-theme.js';
import { ISOTYPE_ICONS } from './style-sets/isotype-icons.js';

describe('injectWidgetShell', () => {
  const user = '<h1>Hi</h1>';
  const shell = injectWidgetShell(user, 'light');

  test('returns a complete HTML document string', () => {
    expect(shell).toMatch(/^<!doctype html>/i);
    expect(shell).toContain('</html>');
  });
  test('prepends CSP meta', () => {
    expect(shell).toMatch(/<meta http-equiv="Content-Security-Policy"/);
  });
  test('embeds the 3 css assets and runs morphdom without an authenticated iframe request', () => {
    expect(shell).toContain('--background');
    expect(shell).toContain('.card');
    expect(shell).toContain('.c-blue-500');
    expect(shell).toContain("'send-prompt'");
    expect(shell).not.toContain('src="/assets/morphdom/morphdom-umd.min.js"');
    const runtime = shell.match(/<script data-nanoclaw-runtime="morphdom">([\s\S]*?)<\/script>/)?.[1];
    expect(runtime).toBeTruthy();
    const browserGlobals: Record<string, unknown> = {};
    runInNewContext(runtime!, browserGlobals);
    expect(typeof browserGlobals.morphdom).toBe('function');
    expect(shell).not.toContain('cdn.jsdelivr.net/npm/morphdom');
  });
  test('preserves script attributes when finalized content re-runs', () => {
    expect(shell).toContain('old.attributes.length');
    expect(shell).toContain('s.setAttribute(old.attributes[j].name, old.attributes[j].value)');
  });
  test('wraps user html in #content div', () => {
    expect(shell).toContain('<div id="content"><h1>Hi</h1></div>');
  });
  test('applies the requested theme', () => {
    const dark = injectWidgetShell(user, 'dark');
    expect(dark).toMatch(/data-theme="dark"/);
    expect(shell).toMatch(/data-theme="light"/);
  });
  test('preserves the JP, TC, SC font order before system fallbacks', () => {
    const expectedOrder = [
      'NanoClaw Hiragino Sans',
      "'Hiragino Sans'",
      'Hiragino Sans TC',
      'Hiragino Sans GB',
      'Source Han Sans VF',
      'Source Han Sans',
      'system-ui',
      '-apple-system',
      'BlinkMacSystemFont',
      'sans-serif',
    ];
    let previous = -1;
    for (const font of expectedOrder) {
      const current = shell.indexOf(font, previous + 1);
      expect(current).toBeGreaterThan(previous);
      previous = current;
    }
  });
  test('pins semantic HTML and CJK text to the binary W3/W6 contract', () => {
    expect(shell).toContain('<html lang="zh-CN"');
    expect(shell).toContain('--font-weight-regular: 400');
    expect(shell).toContain('--font-weight-bold: 600');
    expect(shell).toMatch(/strong\s*\{[^}]*font-weight:\s*var\(--font-weight-bold\)/);
    expect(shell).not.toMatch(/font-weight:\s*(?:500|700)\b/);
  });
  test('pins the Japanese Hiragino faces to W3 at 400 and W6 at 600', () => {
    expect(shell).toMatch(/font-weight:\s*400;\s*src:\s*local\('HiraginoSans-W3'\)/);
    expect(shell).toMatch(/font-weight:\s*600;\s*src:\s*local\('HiraginoSans-W6'\)/);
  });
  test('keeps Mapbox map text on the host font stack', () => {
    expect(shell).toMatch(/#content \.mapboxgl-map\s*\{\s*font-family:\s*var\(--font-sans\)/);
  });
  test('inlines the panel light and dark tokens ahead of the widget role mapping', () => {
    expect(shell).toContain(PANEL_THEME_CSS);
    const endOfPanelTheme = shell.indexOf(PANEL_THEME_CSS) + PANEL_THEME_CSS.length;
    expect(shell.indexOf('--background: var(--panel-bg-canvas)')).toBeGreaterThanOrEqual(endOfPanelTheme);
    expect(shell).toContain('--primary: var(--panel-accent-text)');
    expect(shell).not.toMatch(/data-theme='(?:latte|frappe|macchiato|mocha)'/);
  });
  test('shell color tokens never contain a live oklch() color function', () => {
    expect(shell).not.toMatch(/--(?:panel|ctp)-[\w-]+:\s*oklch\(/);
  });
  test('shell includes #content width:100% guard', () => {
    expect(shell).toContain('#content');
    expect(shell).toMatch(/#content\s*\{[^}]*width:\s*100%/);
  });
});

describe('Mapbox widget capability', () => {
  test('injects a public token and conditional CSP only for an explicit marker', () => {
    const shell = injectWidgetShell('<div data-nanoclaw-mapbox></div>', 'light', {
      mapboxPublicToken: 'pk.browser-safe',
    });
    expect(shell).toContain('window.nanoclawMapboxToken="pk.browser-safe"');
    expect(shell).toContain('https://api.mapbox.com');
    expect(shell).toContain('worker-src blob:');
  });

  test('does not expose Mapbox capability or a secret token to ordinary widgets', () => {
    const ordinary = injectWidgetShell('<div>plain</div>', 'light', { mapboxPublicToken: 'pk.browser-safe' });
    expect(ordinary).toContain('window.nanoclawMapboxToken=null');
    expect(ordinary).not.toContain('https://api.mapbox.com');

    const secret = injectWidgetShell('<div data-nanoclaw-mapbox></div>', 'light', {
      mapboxPublicToken: 'sk.never-browser',
    });
    expect(secret).toContain('window.nanoclawMapboxToken=null');
    expect(secret).not.toContain('sk.never-browser');
  });
});

describe('sanitizeUserHtml — widget-author SKILL hard-rule #5 defense', () => {
  test('remaps the legacy pinned MathJax CDN script to the local asset', () => {
    const out = sanitizeUserHtml('<script src="https://cdn.jsdelivr.net/npm/mathjax@3.2.2/es5/tex-svg.js"></script>');
    expect(out).toContain('src="/assets/mathjax/tex-svg.js"');
    expect(out).not.toContain('cdn.jsdelivr.net/npm/mathjax');
  });

  test('strips DOCTYPE, html, head, body wrapper tags but keeps inner content', () => {
    const full =
      '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"></head>' +
      '<body><div class="x">hi</div></body></html>';
    const out = sanitizeUserHtml(full);
    expect(out).not.toMatch(/<!doctype/i);
    expect(out).not.toMatch(/<\/?html\b/i);
    expect(out).not.toMatch(/<\/?head\b/i);
    expect(out).not.toMatch(/<\/?body\b/i);
    expect(out).toContain('<div class="x">hi</div>');
    expect(out).toContain('<meta charset="UTF-8">');
  });

  test('rewrites top-level body { ... } selectors to #content inside <style>', () => {
    const html =
      '<style>body { display: flex; padding: 40px 24px; min-height: 100vh; }' +
      '.timeline { width: 100%; }</style><div class="timeline"></div>';
    const out = sanitizeUserHtml(html);
    expect(out).toMatch(/#content\s*\{\s*display:\s*flex/);
    expect(out).not.toMatch(/(^|[},])\s*body\s*\{/);
    expect(out).toContain('.timeline { width: 100%; }');
  });

  test('rewrites comma-separated and chained body selectors', () => {
    const css = '<style>body, html { margin: 0 } body.dark > .x { color: red }</style>';
    const out = sanitizeUserHtml(css);
    expect(out).toContain('#content, html');
    expect(out).toContain('#content.dark > .x');
  });

  test('does NOT mangle class names that merely contain "body"', () => {
    const css = '<style>.somebody { color: blue } .nobody-here { display: none }</style>';
    const out = sanitizeUserHtml(css);
    expect(out).toContain('.somebody { color: blue }');
    expect(out).toContain('.nobody-here { display: none }');
  });

  test('leaves a fragment-only emit untouched', () => {
    const fragment = '<div class="card"><h2>Title</h2></div>';
    expect(sanitizeUserHtml(fragment)).toBe(fragment);
  });

  test('end-to-end: a full-document agent emit produces a shell with no stray body styling on the shell body', () => {
    const agentFull =
      '<!DOCTYPE html><html><head><style>' +
      'body { display: flex; align-items: center; justify-content: center; ' +
      'min-height: 100vh; padding: 40px 24px; }' +
      '</style></head><body><div class="timeline">x</div></body></html>';
    const shell = injectWidgetShell(agentFull, 'light');
    expect(shell).toContain('<div class="timeline">x</div>');
    expect(shell).not.toMatch(/\sbody\s*\{\s*display:\s*flex/);
    expect(shell).toMatch(/#content\s*\{\s*display:\s*flex/);
    expect(shell).not.toMatch(/<!doctype html><html>/i);
  });
});

describe('the Isotype icon sprite', () => {
  test('is embedded outside the content when the widget refers to an icon, or when asked for', () => {
    const icon = '<svg width="32" height="32"><use href="#iso-person"/></svg>';
    for (const shell of [
      injectWidgetShell('', 'light', { capabilityHtml: icon }),
      injectWidgetShell('', 'light', { isotypeSprite: true }),
    ]) {
      for (const entry of ISOTYPE_ICONS) expect(shell).toContain(`<symbol id="iso-${entry.name}" viewBox="0 0 48 48">`);
      expect(shell.indexOf('<symbol id="iso-person"')).toBeLessThan(shell.indexOf('<div id="content">'));
    }
    expect(injectWidgetShell('<p>no icons</p>', 'light')).not.toContain('<symbol id="iso-');
  });
});
