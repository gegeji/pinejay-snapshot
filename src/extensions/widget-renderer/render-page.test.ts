import { describe, test, expect } from 'vitest';
import { runInNewContext } from 'node:vm';
import { buildRenderPage } from './render-page.js';

const widget = {
  id: 'widget_abc',
  title: 'Demo',
  html: '<p>hello</p>',
  isStreaming: false,
  theme: 'light' as const,
};

describe('buildRenderPage standard mode', () => {
  const page = buildRenderPage(widget, 'standard');

  test('is an HTML document', () => {
    expect(page).toMatch(/^<!doctype html>/i);
    expect(page).toContain('</html>');
  });
  test('shows widget title', () => {
    expect(page).toContain('Demo');
  });
  test('has a light and a dark theme switcher only', () => {
    expect(page).toContain('class="theme-seg"');
    expect([...page.matchAll(/data-theme-option="(\w+)"/g)].map((match) => match[1])).toEqual(['light', 'dark']);
    expect(page).toContain('>浅色</button>');
    expect(page).toContain('>深色</button>');
    expect(page).not.toMatch(/data-flavor=|Mocha|Latte/);
  });
  test('draws the switch as a panel segmented control in both themes', () => {
    expect(page).toMatch(
      /\.theme-seg \{[^}]*padding: 3px;[^}]*border: 1px solid var\(--panel-border\);[^}]*border-radius: 10px;[^}]*background: var\(--panel-bg-sidebar\);/,
    );
    expect(page).toMatch(
      /\.theme-btn\[aria-pressed="true"\] \{[^}]*background: var\(--panel-bg-surface\);[^}]*font-weight: 500;/,
    );
    expect(page).toMatch(
      /:root\[data-theme='dark'\] \.theme-btn\[aria-pressed="true"\] \{ background: var\(--panel-border\);/,
    );
    expect(page).toMatch(/\.theme-btn \{[^}]*color: var\(--panel-text-muted\);[^}]*font-size: 13px;/);
    expect(page).toMatch(/\.theme-btn\[aria-pressed="true"\] \{[^}]*box-shadow: 0 1px 2px #18181b14;/);
    const narrow = page.match(
      /@media \(max-width: 640px\) \{\s*\.theme-btn \{[^}]*\}\s*\.theme-btn\[aria-pressed="true"\] \{[^}]*\}/,
    )?.[0];
    expect(narrow).toMatch(/\.theme-btn \{ font-size: 12px; line-height: 18px; padding: 3px 10px; \}/);
    expect(narrow).toMatch(/\.theme-btn\[aria-pressed="true"\] \{ box-shadow: none; \}/);
    expect(page).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  });
  test.each([
    ['latte', 'light'],
    ['frappe', 'dark'],
    ['macchiato', 'dark'],
    ['mocha', 'dark'],
    ['dark', 'dark'],
  ])('a stored %s preference opens in the %s theme and is stored as the new name', (saved, expected) => {
    const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((match) => match[1])
      .find((source) => source.includes('nanoclaw-widget-theme'));
    expect(script).toBeTruthy();
    const store = new Map([['nanoclaw-widget-theme', saved]]);
    const attributes = new Map<string, string>();
    const buttons = ['light', 'dark'].map((option) => {
      const own = new Map([['data-theme-option', option]]);
      return {
        getAttribute: (name: string) => own.get(name) ?? null,
        setAttribute: (name: string, value: string) => own.set(name, value),
        addEventListener() {},
        own,
      };
    });
    runInNewContext(script!, {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
      window: { matchMedia: () => ({ matches: false }) },
      document: {
        documentElement: {
          setAttribute: (name: string, value: string) => attributes.set(name, value),
          getAttribute: (name: string) => attributes.get(name),
        },
        getElementById: () => null,
        querySelectorAll: () => buttons,
      },
    });
    expect(attributes.get('data-theme')).toBe(expected);
    expect(store.get('nanoclaw-widget-theme')).toBe(expected);
    expect(buttons.find((button) => button.own.get('data-theme-option') === expected)?.own.get('aria-pressed')).toBe(
      'true',
    );
  });
  test('contains iframe with sandbox="allow-scripts"', () => {
    expect(page).toMatch(/<iframe[^>]*sandbox="allow-scripts"/);
  });
  test('contains polling loop pointing to the widget id', () => {
    expect(page).toContain('/api/widgets/widget_abc/html');
    expect(page).toContain('150');
  });
  test('viewport-height content converges instead of growing on every resize report', () => {
    const iframe = { style: { height: '600px' }, addEventListener() {} };
    let onMessage: (event: unknown) => void = () => {};
    const pollScript = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((match) => match[1])
      .find((script) => script.includes("d.type === 'widget-resize'"));
    expect(pollScript).toBeTruthy();
    runInNewContext(pollScript!, {
      document: { getElementById: () => iframe },
      window: {
        addEventListener: (_type: string, listener: typeof onMessage) => {
          onMessage = listener;
        },
      },
    });
    for (let i = 0; i < 20; i++) {
      onMessage({
        source: undefined,
        data: { type: 'widget-resize', height: parseInt(iframe.style.height), width: 590 },
      });
    }
    expect(iframe.style.height).toBe('600px');
  });
  test('listens for postMessage and forwards send-prompt', () => {
    expect(page).toContain("'send-prompt'");
    expect(page).toContain('/api/widgets/widget_abc/send-prompt');
  });
  test('shows durable Agent activity and polls the server-owned status', () => {
    expect(page).toContain('send-prompt-toast');
    expect(page).toContain('Agent 正在研究并回复你的上一个请求');
    expect(page).toContain('/api/widgets/widget_abc/prompt-status');
    expect(page).toContain("applyStatus('pending', true)");
    expect(page).toContain('Agent 正在处理上一个请求');
    expect(page).toContain("type: 'agent-request-status'");
  });
  test('hydrates state on iframe load and again on the widget-ready signal, not a fixed repeat window', () => {
    expect(page).toContain('/api/widgets/widget_abc/state');
    expect(page).toContain("iframe.addEventListener('load', hydrate)");
    expect(page).toContain("(e.data || {}).type === 'widget-ready') hydrate()");
    expect(page).not.toMatch(/setInterval\(function\(\) \{ hydrate\(\)/);
  });
});

describe('buildRenderPage standard mode', () => {
  test('carries no product credit', () => {
    expect(buildRenderPage(widget, 'standard')).not.toContain('powered by');
  });
});

describe('buildRenderPage rasterize mode', () => {
  const page = buildRenderPage(widget, 'rasterize');

  test('omits chrome (header, theme switcher)', () => {
    expect(page).not.toContain('class="theme-seg"');
    expect(page).not.toContain('powered by NanoClaw');
  });
  test('still contains iframe + polling', () => {
    expect(page).toMatch(/<iframe[^>]*sandbox="allow-scripts"/);
    expect(page).toContain('/api/widgets/widget_abc/html');
  });
});
