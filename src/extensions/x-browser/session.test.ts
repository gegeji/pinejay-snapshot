import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildXBrowserLaunchOptions,
  formatPlaywrightLaunchError,
  hasXLogin,
  openXBrowserSession,
  type PlaywrightBrowser,
  type PlaywrightContext,
  type PlaywrightModule,
  type XStorageState,
} from './session.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-browser-session-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('formatPlaywrightLaunchError', () => {
  it('adds browser install guidance for missing Chromium executables', () => {
    const error = formatPlaywrightLaunchError(
      new Error(
        "Executable doesn't exist at /Users/example/Library/Caches/ms-playwright/chromium-123/chrome-mac/Chromium.app",
      ),
    );

    expect(error.message).toContain('pnpm exec playwright install chromium');
  });
});

describe('openXBrowserSession browser lifecycle (2026-07 leak fix)', () => {
  function fakePlaywright(browser: PlaywrightBrowser): PlaywrightModule {
    return {
      chromium: {
        launch: vi.fn().mockResolvedValue(browser),
        launchPersistentContext: vi.fn(),
      },
    };
  }

  it('closes the already-launched browser when newContext rejects, instead of orphaning it', async () => {
    const storageState = path.join(tmpDir, 'storage-state.json');
    fs.writeFileSync(storageState, 'not valid json, truncated by a partial write');

    const closeBrowser = vi.fn().mockResolvedValue(undefined);
    const browser: PlaywrightBrowser = {
      newContext: vi.fn().mockRejectedValue(new Error('Error reading storage state')),
      close: closeBrowser,
    };
    const playwright = fakePlaywright(browser);

    await expect(openXBrowserSession(playwright, { NANOCLAW_X_STORAGE_STATE: storageState })).rejects.toThrow(
      'Error reading storage state',
    );

    expect(closeBrowser).toHaveBeenCalledTimes(1);
  });

  it('still closes the browser on session.close() even when context.close() rejects', async () => {
    const storageState = path.join(tmpDir, 'storage-state.json');
    fs.writeFileSync(storageState, '{}');

    const closeBrowser = vi.fn().mockResolvedValue(undefined);
    const context: PlaywrightContext = {
      newPage: async () => {
        throw new Error('not exercised in this test');
      },
      close: vi.fn().mockRejectedValue(new Error('context already closed')),
    };
    const browser: PlaywrightBrowser = {
      newContext: vi.fn().mockResolvedValue(context),
      close: closeBrowser,
    };
    const playwright = fakePlaywright(browser);

    const session = await openXBrowserSession(playwright, { NANOCLAW_X_STORAGE_STATE: storageState });

    await expect(session.close()).rejects.toThrow('context already closed');
    expect(closeBrowser).toHaveBeenCalledTimes(1);
  });
});

describe('buildXBrowserLaunchOptions', () => {
  it('uses Playwright Chromium defaults when no browser channel is configured', () => {
    expect(buildXBrowserLaunchOptions({})).toEqual({ headless: true });
  });

  it('can launch through an installed browser channel such as Edge', () => {
    expect(
      buildXBrowserLaunchOptions({
        NANOCLAW_X_BROWSER_CHANNEL: 'msedge',
        NANOCLAW_X_HEADLESS: '0',
      }),
    ).toEqual({ channel: 'msedge', headless: false });
  });
});

function xState(authToken: string | null): XStorageState {
  const cookie = (name: string, value: string) => ({
    name,
    value,
    domain: '.x.com',
    path: '/',
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: 'None' as const,
  });
  return {
    cookies: [cookie('ct0', 'csrf'), ...(authToken === null ? [] : [cookie('auth_token', authToken)])],
    origins: [],
  };
}

describe('storage-state write-back', () => {
  async function openWith(state: XStorageState) {
    const file = path.join(tmpDir, 'storage-state.json');
    fs.writeFileSync(file, JSON.stringify(xState('old')), { mode: 0o600 });
    const context: PlaywrightContext = {
      newPage: async () => {
        throw new Error('not exercised in this test');
      },
      storageState: async () => state,
      close: vi.fn().mockResolvedValue(undefined),
    };
    const playwright: PlaywrightModule = {
      chromium: {
        launch: vi.fn().mockResolvedValue({ newContext: async () => context, close: async () => undefined }),
        launchPersistentContext: vi.fn(),
      },
    };
    const session = await openXBrowserSession(playwright, { NANOCLAW_X_STORAGE_STATE: file });
    await session.close();
    return file;
  }

  it('writes refreshed cookies back to the file with owner-only permissions', async () => {
    const file = await openWith(xState('new'));
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(xState('new'));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('keeps the last good login when X has logged the session out', async () => {
    const file = await openWith(xState(null));
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(xState('old'));
  });
});

describe('hasXLogin', () => {
  it('requires a non-empty auth_token on an X domain', () => {
    expect(hasXLogin(xState('token'))).toBe(true);
    expect(hasXLogin(xState(''))).toBe(false);
    expect(hasXLogin({ cookies: [{ ...xState('token').cookies[1], domain: '.example.com' }] })).toBe(false);
  });
});
