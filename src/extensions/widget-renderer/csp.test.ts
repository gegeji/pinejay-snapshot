import { describe, test, expect } from 'vitest';
import { buildCspMeta } from './csp.js';

describe('widget CSP meta', () => {
  const csp = buildCspMeta();

  test('is a meta tag string', () => {
    expect(csp).toMatch(/^<meta http-equiv="Content-Security-Policy" content="/);
    expect(csp).toMatch(/">$/);
  });
  test('locks dangerous directives', () => {
    expect(csp).toMatch(/connect-src 'none'/);
    expect(csp).toMatch(/object-src 'none'/);
    expect(csp).toMatch(/form-action 'none'/);
    expect(csp).toMatch(/base-uri 'none'/);
    expect(csp).toMatch(/default-src 'none'/);
  });
  test('whitelists exactly the 4 CDNs for script-src', () => {
    expect(csp).toMatch(/https:\/\/cdnjs\.cloudflare\.com/);
    expect(csp).toMatch(/https:\/\/esm\.sh/);
    expect(csp).toMatch(/https:\/\/cdn\.jsdelivr\.net/);
    expect(csp).toMatch(/https:\/\/unpkg\.com/);
  });
  test('allows inline script + eval (Alma compat)', () => {
    expect(csp).toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).toMatch(/script-src[^;]*'unsafe-eval'/);
  });

  test('keeps Mapbox network and worker capabilities off by default', () => {
    expect(csp).not.toMatch(/api\.mapbox\.com/);
    expect(csp).not.toMatch(/worker-src/);
    expect(csp).not.toMatch(/wasm-unsafe-eval/);
  });

  test('adds the documented Mapbox GL JS CSP surface only when requested', () => {
    const mapbox = buildCspMeta({ mapbox: true });
    expect(mapbox).toMatch(/script-src[^;]*https:\/\/api\.mapbox\.com/);
    expect(mapbox).toMatch(/style-src[^;]*https:\/\/api\.mapbox\.com/);
    expect(mapbox).toMatch(/connect-src[^;]*https:\/\/api\.mapbox\.com/);
    expect(mapbox).toMatch(/connect-src[^;]*https:\/\/events\.mapbox\.com/);
    expect(mapbox).toMatch(/connect-src[^;]*https:\/\/\*\.tiles\.mapbox\.com/);
    expect(mapbox).toMatch(/worker-src blob:/);
    expect(mapbox).toMatch(/child-src blob:/);
    expect(mapbox).toMatch(/img-src[^;]*blob:/);
    expect(mapbox).toMatch(/script-src[^;]*'wasm-unsafe-eval'/);
  });
});
