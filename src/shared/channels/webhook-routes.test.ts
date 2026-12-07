import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { WEBHOOK_SECRET_PLACEHOLDER, loadWebhookRoutes, validateWebhookRoutes } from './webhook-routes.js';

describe('validateWebhookRoutes', () => {
  it('accepts a well-formed route', () => {
    const routes = validateWebhookRoutes({
      routes: {
        'github-ci': {
          secret: 'a-real-secret-1234',
          events: ['push'],
          prompt: 'New push: {__raw__}',
          target: { channelType: 'telegram', platformId: '-100123' },
        },
      },
    });
    expect(routes.size).toBe(1);
    expect(routes.get('github-ci')?.secret).toBe('a-real-secret-1234');
  });

  it('accepts a minimal route (secret + target only)', () => {
    const routes = validateWebhookRoutes({
      routes: { minimal: { secret: 'x'.repeat(20), target: { channelType: 'wechat', platformId: 'user-1' } } },
    });
    expect(routes.size).toBe(1);
  });

  it('rejects a route with an empty secret', () => {
    const routes = validateWebhookRoutes({
      routes: { bad: { secret: '', target: { channelType: 'telegram', platformId: '-1' } } },
    });
    expect(routes.size).toBe(0);
  });

  it('rejects a route with a whitespace-only secret', () => {
    const routes = validateWebhookRoutes({
      routes: { bad: { secret: '   ', target: { channelType: 'telegram', platformId: '-1' } } },
    });
    expect(routes.size).toBe(0);
  });

  it('rejects a route with a missing secret field', () => {
    const routes = validateWebhookRoutes({
      routes: { bad: { target: { channelType: 'telegram', platformId: '-1' } } },
    });
    expect(routes.size).toBe(0);
  });

  it('rejects a route still carrying the documentation placeholder secret', () => {
    const routes = validateWebhookRoutes({
      routes: { bad: { secret: WEBHOOK_SECRET_PLACEHOLDER, target: { channelType: 'telegram', platformId: '-1' } } },
    });
    expect(routes.size).toBe(0);
  });

  it('rejects a route with an invalid name (not URL-safe)', () => {
    const routes = validateWebhookRoutes({
      routes: { 'has a space': { secret: 'x'.repeat(20), target: { channelType: 'telegram', platformId: '-1' } } },
    });
    expect(routes.size).toBe(0);
  });

  it('rejects a route missing target', () => {
    const routes = validateWebhookRoutes({ routes: { bad: { secret: 'x'.repeat(20) } } });
    expect(routes.size).toBe(0);
  });

  it('rejects a route with target missing platformId', () => {
    const routes = validateWebhookRoutes({
      routes: { bad: { secret: 'x'.repeat(20), target: { channelType: 'telegram' } } },
    });
    expect(routes.size).toBe(0);
  });

  it('rejects a route whose events field is not an array of strings', () => {
    const routes = validateWebhookRoutes({
      routes: {
        bad: { secret: 'x'.repeat(20), target: { channelType: 'telegram', platformId: '-1' }, events: 'push' },
      },
    });
    expect(routes.size).toBe(0);
  });

  it('one bad route does not take down other valid routes in the same file', () => {
    const routes = validateWebhookRoutes({
      routes: {
        good: { secret: 'x'.repeat(20), target: { channelType: 'telegram', platformId: '-1' } },
        bad: { secret: '', target: { channelType: 'telegram', platformId: '-2' } },
      },
    });
    expect(routes.size).toBe(1);
    expect(routes.has('good')).toBe(true);
    expect(routes.has('bad')).toBe(false);
  });

  it('rejects a top-level shape with no "routes" key', () => {
    expect(validateWebhookRoutes({ foo: 'bar' }).size).toBe(0);
    expect(validateWebhookRoutes(null).size).toBe(0);
    expect(validateWebhookRoutes('not an object').size).toBe(0);
  });
});

describe('loadWebhookRoutes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-webhook-routes-'));
  const tmpPath = path.join(tmpDir, 'webhook-routes.json');

  afterEach(() => {
    if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath);
  });

  afterAll(() => {
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true });
  });

  it('returns null when the config file does not exist', () => {
    expect(loadWebhookRoutes(path.join(tmpDir, 'does-not-exist.json'))).toBeNull();
  });

  it('returns null (does not throw) on invalid JSON', () => {
    fs.writeFileSync(tmpPath, '{ not valid json');
    expect(loadWebhookRoutes(tmpPath)).toBeNull();
  });

  it('loads and validates a real file end-to-end', () => {
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({
        routes: {
          ci: { secret: 'real-secret-value', target: { channelType: 'telegram', platformId: '-100' } },
        },
      }),
    );
    const routes = loadWebhookRoutes(tmpPath);
    expect(routes).not.toBeNull();
    expect(routes?.size).toBe(1);
    expect(routes?.get('ci')?.target.channelType).toBe('telegram');
  });
});
