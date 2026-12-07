import { describe, expect, it } from 'vitest';

import { redactForBrowserGateway, redactNetworkShapeOnly, truncateText } from './redaction.js';

describe('browser gateway redaction', () => {
  it('removes credential-like keys recursively', () => {
    const redacted = redactForBrowserGateway({
      cookie: 'session=secret',
      Authorization: 'Bearer token',
      nested: {
        setCookie: 'abc',
        localStorage: { token: 'secret' },
        sessionStorage: { token: 'secret' },
        safe: 'visible',
      },
    });

    expect(redacted).toEqual({
      cookie: '[redacted]',
      Authorization: '[redacted]',
      nested: {
        setCookie: '[redacted]',
        localStorage: '[redacted]',
        sessionStorage: '[redacted]',
        safe: 'visible',
      },
    });
  });

  it('truncates long strings with a stable marker', () => {
    expect(truncateText('abcdef', 4)).toBe('abcd\n[truncated 2 chars]');
    expect(truncateText('abc', 4)).toBe('abc');
  });

  it('network-shape-only profile strips raw headers and bodies but keeps method/url/status', () => {
    const before = {
      method: 'GET',
      url: 'https://api.example.com/v1/data',
      status: 200,
      headers: { 'set-cookie': 'session=x', 'x-trace': 'visible' },
      requestHeaders: { authorization: 'Bearer xyz' },
      body: '<html>...</html>',
      requestBody: '{"q":"x"}',
    };

    expect(redactNetworkShapeOnly(before)).toEqual({
      method: 'GET',
      url: 'https://api.example.com/v1/data',
      status: 200,
    });
  });

  it('redacts a secret-shaped value under a non-credential key name (by-value layer)', () => {
    const redacted = redactForBrowserGateway({
      pageText: 'contact support with key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ please',
      note: 'plain, unremarkable text',
    }) as Record<string, string>;
    expect(redacted.pageText).not.toContain('sk-ant-');
    expect(redacted.pageText).toContain('[secret-redacted]');
    expect(redacted.note).toBe('plain, unremarkable text');
  });

  it('does not weaken key-based redaction — credential keys still blank regardless of value shape', () => {
    const redacted = redactForBrowserGateway({ cookie: 'not-secret-shaped-at-all' }) as Record<string, string>;
    expect(redacted.cookie).toBe('[redacted]');
  });

  it('network-shape-only profile also value-scans the kept url field', () => {
    const before = {
      method: 'GET',
      url: 'https://api.example.com/v1/data?api_key=AKIAABCDEFGHIJKLMNOP', // gitleaks:allow -- Synthetic fixture or example; no live credential.
      status: 200,
    };
    const redacted = redactNetworkShapeOnly(before) as Record<string, string>;
    expect(redacted.url).not.toContain('AKIAABCDEFGHIJKLMNOP'); // gitleaks:allow -- Synthetic fixture or example; no live credential.
    expect(redacted.url).toContain('[secret-redacted]');
  });
});
