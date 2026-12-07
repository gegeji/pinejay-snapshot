import { readFileSync } from 'node:fs';

import { describe, test, expect } from 'vitest';
import * as C from './constants.js';

describe('widget-renderer constants', () => {
  test('offers only the light and dark themes, light first and by default', () => {
    expect(C.WIDGET_THEMES).toEqual(['light', 'dark']);
    expect(C.DEFAULT_WIDGET_THEME).toBe('light');
  });
  test('maps former flavor names onto light and dark', () => {
    expect(C.normalizeWidgetTheme('latte')).toBe('light');
    for (const flavor of ['frappe', 'macchiato', 'mocha']) expect(C.normalizeWidgetTheme(flavor)).toBe('dark');
    expect(C.normalizeWidgetTheme('light')).toBe('light');
    expect(C.normalizeWidgetTheme('dark')).toBe('dark');
    for (const other of ['', 'Mocha', 'toString', 'constructor', null, 3])
      expect(C.normalizeWidgetTheme(other)).toBeNull();
    expect(C.widgetThemeNames('light')).toEqual(['light', 'latte']);
    expect(C.widgetThemeNames('dark')).toEqual(['dark', 'frappe', 'macchiato', 'mocha']);
  });
  test('stream timing matches Alma defaults', () => {
    expect(C.STREAM_DEBOUNCE_MS).toBe(150);
    expect(C.RUN_SCRIPTS_DELAY_MS).toBe(50);
    expect(C.POLL_INTERVAL_MS).toBe(150);
  });
  test('iframe height bounds', () => {
    expect(C.IFRAME_MIN_HEIGHT).toBe(50);
    expect(C.IFRAME_MAX_HEIGHT).toBe(4000);
  });
  test('resize report cadence matches the values bridge.js actually uses', () => {
    const bridge = readFileSync(new URL('./assets/bridge.js', import.meta.url), 'utf8');
    expect(bridge).toContain(`setInterval(report, ${C.RESIZE_INTERVAL_MS})`);
    expect(bridge).toContain(`}, ${C.RESIZE_TIMEOUT_MS});`);
  });
  test('default port', () => {
    expect(C.DEFAULT_WIDGET_PORT).toBe(3200);
    expect(C.DEFAULT_WIDGET_HOSTNAME).toBe('127.0.0.1');
  });
});
