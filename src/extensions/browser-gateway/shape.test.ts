import { describe, expect, it } from 'vitest';

import { shapeBrowserGatewayOutput } from './shape.js';
import type { BrowserGatewayPolicy } from './types.js';

const twitterPolicy: BrowserGatewayPolicy = {
  site: 'twitter',
  command: 'search',
  preferredTool: 'auto',
  toolFallbacks: ['autocli', 'opencli'],
  riskLevel: 'login_read',
  loginRequired: true,
  defaultItems: 2,
  maxItems: 2,
  maxChars: 12,
  foregroundAllowed: false,
  browserActionsAllowed: false,
  redactionProfile: 'twitter_read',
};

describe('browser gateway output shaping', () => {
  it('normalizes array stdout into bounded items', () => {
    const shaped = shapeBrowserGatewayOutput({
      policy: twitterPolicy,
      source: 'autocli',
      argsSummary: { query: 'llm' },
      stdout: JSON.stringify([
        { text: 'first tweet body is long', url: 'https://x.com/a/status/1', cookie: 'secret' },
        { text: 'second', url: 'https://x.com/a/status/2' },
        { text: 'third', url: 'https://x.com/a/status/3' },
      ]),
      foreground: false,
    });

    expect(shaped.ok).toBe(true);
    expect(shaped.source).toBe('autocli');
    expect(shaped.items).toHaveLength(2);
    expect(JSON.stringify(shaped)).not.toContain('secret');
    expect(JSON.stringify(shaped)).toContain('[truncated');
    expect(shaped.truncated).toBe(true);
    expect(shaped.foreground_used).toBe(false);
  });

  it('returns text body for non-JSON stdout', () => {
    const shaped = shapeBrowserGatewayOutput({
      policy: { ...twitterPolicy, site: 'web', command: 'read', redactionProfile: 'default' },
      source: 'opencli',
      argsSummary: { url: 'https://example.com' },
      stdout: 'hello world from article',
      foreground: false,
    });

    expect(shaped.body).toBe('hello world \n[truncated 12 chars]');
  });

  it('scans the text body for value-shaped secrets under the default profile', () => {
    const shaped = shapeBrowserGatewayOutput({
      policy: { ...twitterPolicy, site: 'web', command: 'read', redactionProfile: 'default', maxChars: 5000 },
      source: 'opencli',
      argsSummary: { url: 'https://example.com' },
      stdout: 'page text with sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA embedded',
      foreground: false,
    });

    expect(shaped.body).not.toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  });

  it('scans the text body for value-shaped secrets under network_shape_only too', () => {
    const shaped = shapeBrowserGatewayOutput({
      policy: {
        ...twitterPolicy,
        site: 'browser',
        command: 'get-html',
        redactionProfile: 'network_shape_only',
        maxChars: 5000,
      },
      source: 'opencli',
      argsSummary: {},
      stdout: '<div>sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA</div>',
      foreground: false,
    });

    expect(shaped.body).not.toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  });

  it('uses network_shape_only profile for L2 network-shape commands', () => {
    const shaped = shapeBrowserGatewayOutput({
      policy: {
        ...twitterPolicy,
        site: 'web',
        command: 'network-shape',
        riskLevel: 'browser_read',
        maxChars: 9999,
        loginRequired: false,
        redactionProfile: 'network_shape_only',
      },
      source: 'opencli',
      argsSummary: { url: 'https://example.com' },
      stdout: JSON.stringify([
        {
          method: 'GET',
          url: 'https://example.com/x',
          status: 200,
          headers: { 'set-cookie': 'secret' },
          body: 'large body',
        },
      ]),
      foreground: false,
    });

    expect(JSON.stringify(shaped)).not.toContain('secret');
    expect(JSON.stringify(shaped)).not.toContain('large body');
    expect(shaped.items?.[0]).toEqual({ method: 'GET', url: 'https://example.com/x', status: 200 });
  });

  it('marks foreground_used when the gateway has consumed a grant', () => {
    const shaped = shapeBrowserGatewayOutput({
      policy: twitterPolicy,
      source: 'autocli',
      argsSummary: {},
      stdout: JSON.stringify([]),
      foreground: true,
    });

    expect(shaped.foreground_used).toBe(true);
  });
});
