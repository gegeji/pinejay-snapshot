import { describe, expect, it } from 'vitest';

import { classifyExecutorError } from './error-classification.js';

describe('classifyExecutorError', () => {
  it('returns CLI_NOT_INSTALLED for ENOENT', () => {
    const err = Object.assign(new Error('spawn autocli ENOENT'), { code: 'ENOENT' });
    expect(classifyExecutorError(err, '').code).toBe('CLI_NOT_INSTALLED');
  });

  it('returns AUTH_REQUIRED when the CLI signals a missing login', () => {
    const err = Object.assign(new Error('command failed'), { code: 2 });
    expect(classifyExecutorError(err, 'Error: login required for site\n').code).toBe('AUTH_REQUIRED');
    expect(classifyExecutorError(err, 'You are not signed in to twitter\n').code).toBe('AUTH_REQUIRED');
  });

  it('returns BROWSER_BRIDGE_UNAVAILABLE when the extension is offline', () => {
    expect(classifyExecutorError(new Error('x'), 'OpenCLI Chrome extension is not connected\n').code).toBe(
      'BROWSER_BRIDGE_UNAVAILABLE',
    );
    expect(classifyExecutorError(new Error('x'), 'browser bridge unavailable\n').code).toBe(
      'BROWSER_BRIDGE_UNAVAILABLE',
    );
    expect(classifyExecutorError(new Error('x'), '🌐 [browser] Chrome is not running\n').code).toBe(
      'BROWSER_BRIDGE_UNAVAILABLE',
    );
    expect(classifyExecutorError(new Error('x'), '✖  Browser Bridge extension not connected\n').code).toBe(
      'BROWSER_BRIDGE_UNAVAILABLE',
    );
    expect(classifyExecutorError(new Error('x'), 'socket connection was closed unexpectedly\n').code).toBe(
      'BROWSER_BRIDGE_UNAVAILABLE',
    );
    expect(classifyExecutorError(new Error('x'), 'Error: WebSocket connection closed\n').code).toBe(
      'BROWSER_BRIDGE_UNAVAILABLE',
    );
  });

  it('returns NEEDS_FOREGROUND_APPROVAL when the CLI asks for foreground interaction', () => {
    expect(classifyExecutorError(new Error('x'), 'captcha required — please complete in foreground\n').code).toBe(
      'NEEDS_FOREGROUND_APPROVAL',
    );
    expect(classifyExecutorError(new Error('x'), 'foreground interaction required for this operation\n').code).toBe(
      'NEEDS_FOREGROUND_APPROVAL',
    );
    expect(classifyExecutorError(new Error('x'), 'Please verify manually before continuing\n').code).toBe(
      'NEEDS_FOREGROUND_APPROVAL',
    );
  });

  it('returns RATE_LIMITED on 429-like signals', () => {
    expect(classifyExecutorError(new Error('x'), 'HTTP 429 Too Many Requests\n').code).toBe('RATE_LIMITED');
    expect(classifyExecutorError(new Error('x'), 'rate limit exceeded; try again later\n').code).toBe('RATE_LIMITED');
  });

  it('returns SITE_CHANGED when the adapter cannot parse the page', () => {
    expect(classifyExecutorError(new Error('x'), 'adapter selector failed: timeline_container not found\n').code).toBe(
      'SITE_CHANGED',
    );
    expect(classifyExecutorError(new Error('x'), 'site layout has changed; adapter outdated\n').code).toBe(
      'SITE_CHANGED',
    );
  });

  it('falls back to CLI_FAILED for unrecognized stderr', () => {
    expect(classifyExecutorError(new Error('x'), 'random crash\n').code).toBe('CLI_FAILED');
  });
});
