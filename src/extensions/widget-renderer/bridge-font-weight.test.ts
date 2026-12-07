import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { injectWidgetShell } from './inject.js';
import { buildRenderPage } from './render-page.js';

const BRIDGE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets', 'bridge.js'), 'utf-8');

interface BridgeWindow {
  eval(code: string): unknown;
  postMessage(message: unknown, target: string): void;
  addEventListener(type: 'message', listener: (event: { data?: { type?: string; message?: string } }) => void): void;
  document: {
    getElementById(id: string): { innerHTML: string } | null;
  };
}
type JsdomConstructor = new (html: string, options: object) => { window: BridgeWindow };

async function renderThroughBridge(html: string, snap: boolean): Promise<{ type: string; message?: string }> {
  const specifier = 'jsdom';
  const { JSDOM } = (await import(specifier)) as { JSDOM: JsdomConstructor };
  const dom = new JSDOM('<!doctype html><body><div id="content"></div></body>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const outcome = new Promise<{ type: string; message?: string }>((resolve) => {
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (data?.type === 'widget-ready' || data?.type === 'widget-render-error')
        resolve({ type: data.type, message: data.message });
    });
  });
  Object.assign(window as object, { morphdom: () => {}, nanoclawSnapFontWeights: snap });
  Object.defineProperty(window.document as object, 'fonts', {
    value: { forEach: () => {}, load: () => Promise.resolve([]), ready: Promise.resolve() },
  });
  window.document.getElementById('content')!.innerHTML = html;
  window.eval(BRIDGE);
  window.postMessage({ type: 'run-scripts' }, '*');
  return outcome;
}

const bold = '<p style="font-family: system-ui; font-weight: 700">文字</p>';

describe('system-font weights in the bridge', () => {
  it('keeps the strict error for a draft under review', async () => {
    const result = await renderThroughBridge(bold, false);
    expect(result.type).toBe('widget-render-error');
    expect(result.message).toMatch(/no supported 700 weight/);
  });

  it('renders a published widget, drawing the unsupported weight at the nearest supported one', async () => {
    const result = await renderThroughBridge(bold, true);
    expect(result.type).toBe('widget-ready');
    const light = await renderThroughBridge('<p style="font-family: system-ui; font-weight: 300">文字</p>', true);
    expect(light.type).toBe('widget-ready');
  });
});

describe('who gets the lenient check', () => {
  const widget = { id: 'w1', title: 't', theme: 'light', html: '<p>x</p>' } as unknown as Parameters<
    typeof buildRenderPage
  >[0];
  const flag = (html: string) => /nanoclawSnapFontWeights=(true|false)/.exec(html.replaceAll('&quot;', '"'))?.[1];

  it('is on for the standard viewer and the published image, off for review captures', () => {
    expect(flag(buildRenderPage(widget, 'rasterize'))).toBe('true');
    expect(flag(buildRenderPage(widget, 'standard'))).toBe('true');
    expect(flag(buildRenderPage(widget, 'review'))).toBe('false');
    expect(flag(buildRenderPage(widget, 'snapshot'))).toBe('false');
  });

  it('is off unless asked for', () => {
    expect(injectWidgetShell('', 'light')).toContain('nanoclawSnapFontWeights=false');
    expect(injectWidgetShell('', 'light', { snapSystemFontWeights: true })).toContain('nanoclawSnapFontWeights=true');
  });
});
