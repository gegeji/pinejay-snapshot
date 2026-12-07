import { describe, test, expect } from 'vitest';
import { MSG_IN, MSG_OUT } from './protocol.js';
import BRIDGE_JS from './assets/bridge.js?raw';

describe('widget protocol', () => {
  test('MSG_IN includes content and semantic-state message types', () => {
    expect(MSG_IN.SET_CONTENT).toBe('set-content');
    expect(MSG_IN.RUN_SCRIPTS).toBe('run-scripts');
    expect(MSG_IN.SET_THEME).toBe('set-theme');
    expect(MSG_IN.SET_STATE).toBe('set-state');
    expect(MSG_IN.APPLY_PATCH).toBe('apply-patch');
    expect(MSG_IN.AGENT_REQUEST_STATUS).toBe('agent-request-status');
  });
  test('MSG_OUT includes interaction and semantic-state message types', () => {
    expect(MSG_OUT.SEND_PROMPT).toBe('send-prompt');
    expect(MSG_OUT.OPEN_LINK).toBe('open-link');
    expect(MSG_OUT.WIDGET_RESIZE).toBe('widget-resize');
    expect(MSG_OUT.REQUEST_UPDATE).toBe('request-update');
    expect(MSG_OUT.STATE_CHANGE).toBe('state-change');
    expect(MSG_OUT.WIDGET_READY).toBe('widget-ready');
    expect(MSG_OUT.WIDGET_RENDER_ERROR).toBe('widget-render-error');
  });
  test('all literal values are distinct', () => {
    const all = [...Object.values(MSG_IN), ...Object.values(MSG_OUT)];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('INV-W5: BRIDGE_JS → MSG single-direction consistency', () => {
  const found = new Set<string>();
  const re = /type:\s*['"]([a-z-]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(BRIDGE_JS)) !== null) found.add(m[1]);
  const re2 = /d\.type\s*===\s*['"]([a-z-]+)['"]/g;
  while ((m = re2.exec(BRIDGE_JS)) !== null) found.add(m[1]);

  test('BRIDGE_JS exposes at least the minimum bidirectional message set', () => {
    expect(found.size).toBeGreaterThanOrEqual(6);
  });
  test('every BRIDGE_JS literal exists in MSG_IN or MSG_OUT', () => {
    const knownIn = new Set(Object.values(MSG_IN));
    const knownOut = new Set(Object.values(MSG_OUT));
    for (const lit of found) {
      const ok = knownIn.has(lit as never) || knownOut.has(lit as never);
      expect(ok, `BRIDGE_JS literal "${lit}" is not declared in MSG_IN/MSG_OUT`).toBe(true);
    }
  });
  test('stateful-widget literals are wired into both bridge directions', () => {
    expect(found.has('set-state')).toBe(true);
    expect(found.has('apply-patch')).toBe(true);
    expect(found.has('request-update')).toBe(true);
    expect(found.has('state-change')).toBe(true);
  });

  test('render readiness waits for authored images and rejects broken images', () => {
    expect(BRIDGE_JS).toContain("root.querySelectorAll('img')");
    expect(BRIDGE_JS).toContain('widget image failed to load');
    expect(BRIDGE_JS.indexOf('return imagesReady')).toBeLessThan(BRIDGE_JS.indexOf("type: 'widget-ready'"));
    expect(BRIDGE_JS).toContain('window.nanoclawWaitUntilReady');
    expect(BRIDGE_JS.indexOf('return authorReady')).toBeLessThan(BRIDGE_JS.indexOf("type: 'widget-ready'"));
  });
});
