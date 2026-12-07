import { existsSync } from 'node:fs';
import { xStateRevision, writeXState } from './state.js';

import { log } from '../../shared/log.js';

export type PlaywrightModule = {
  chromium: {
    launch(options: XBrowserLaunchOptions): Promise<PlaywrightBrowser>;
    launchPersistentContext(userDataDir: string, options: XBrowserLaunchOptions): Promise<PlaywrightContext>;
  };
};

export type XBrowserLaunchOptions = {
  headless: boolean;
  channel?: string;
};

export type PlaywrightBrowser = {
  newContext(options: { storageState: string }): Promise<PlaywrightContext>;
  close(): Promise<void>;
};

export type PlaywrightContext = {
  newPage(): Promise<PlaywrightPage>;
  storageState?(): Promise<XStorageState>;
  close?: () => Promise<void>;
};

export type XStorageCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
};

export type XStorageState = {
  cookies: XStorageCookie[];
  origins: unknown[];
};

export type XBrowserSession = {
  context: PlaywrightContext;
  close(): Promise<void>;
};

export type PlaywrightPage = {
  on(event: 'response', handler: (response: PlaywrightResponse) => void): void;
  waitForResponse?(
    predicate: (response: PlaywrightResponse) => boolean,
    options: { timeout: number },
  ): Promise<PlaywrightResponse>;
  url?(): string;
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  mouse: {
    wheel(deltaX: number, deltaY: number): Promise<void>;
  };
  close?: () => Promise<void>;
};

export type PlaywrightResponse = {
  url(): string;
  status?(): number;
  json(): Promise<unknown>;
};

export async function loadPlaywright(): Promise<PlaywrightModule> {
  try {
    return (await import('playwright')) as unknown as PlaywrightModule;
  } catch (error) {
    throw new Error(
      'X GraphQL Playwright runner is not configured: install Playwright or inject a FetchXRunner. Expected package: playwright.',
      { cause: error },
    );
  }
}

export async function openXBrowserSession(
  playwright: PlaywrightModule,
  env: NodeJS.ProcessEnv,
): Promise<XBrowserSession> {
  const launchOptions = buildXBrowserLaunchOptions(env);
  const userDataDir = env.NANOCLAW_X_USER_DATA_DIR?.trim();
  if (userDataDir) {
    if (!existsSync(userDataDir)) {
      throw new Error(`X GraphQL Playwright runner user data dir does not exist: ${userDataDir}`);
    }
    const context = await playwright.chromium.launchPersistentContext(userDataDir, launchOptions);
    return {
      context,
      close: async () => {
        await context.close?.();
      },
    };
  }

  const storageState = env.NANOCLAW_X_STORAGE_STATE;
  if (!storageState) {
    throw new Error(
      'X GraphQL Playwright runner is not configured: set NANOCLAW_X_STORAGE_STATE to an authenticated X storage-state JSON file, or set NANOCLAW_X_USER_DATA_DIR to an authenticated browser profile.',
    );
  }
  if (!existsSync(storageState)) {
    throw new Error(`X GraphQL Playwright runner storage state file does not exist: ${storageState}`);
  }

  const browser = await playwright.chromium.launch(launchOptions);
  let revision: string;
  let context: PlaywrightContext;
  try {
    revision = xStateRevision(storageState);
    context = await browser.newContext({ storageState });
  } catch (error) {
    await browser.close();
    throw error;
  }
  return {
    context,
    close: async () => {
      try {
        await persistStorageState(context, storageState, revision);
        await context.close?.();
      } finally {
        await browser.close();
      }
    },
  };
}

function parseBooleanEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value == null || value === '') return defaultValue;
  return !['0', 'false', 'no', 'off'].includes(value.toLowerCase());
}

export function buildXBrowserLaunchOptions(env: NodeJS.ProcessEnv): XBrowserLaunchOptions {
  const channel = env.NANOCLAW_X_BROWSER_CHANNEL?.trim();
  return {
    headless: parseBooleanEnv(env.NANOCLAW_X_HEADLESS, true),
    ...(channel ? { channel } : {}),
  };
}

export function parsePositiveIntEnv(value: string | undefined, defaultValue: number): number {
  if (value == null || value === '') return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

export function formatPlaywrightLaunchError(error: unknown): Error {
  const message = formatUnknownError(error);
  if (isMissingPlaywrightBrowserError(message)) {
    return new Error(
      `X GraphQL Playwright runner could not launch Chromium because the browser executable is missing. Run pnpm exec playwright install chromium. Original error: ${message}`,
      { cause: error },
    );
  }

  return new Error(`X GraphQL Playwright runner could not launch Chromium: ${message}`, { cause: error });
}

function isMissingPlaywrightBrowserError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("executable doesn't exist") ||
    normalized.includes('browser executable') ||
    (normalized.includes('please run') && normalized.includes('playwright install'))
  );
}

export function formatUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function hasXLogin(state: Pick<XStorageState, 'cookies'>): boolean {
  return state.cookies.some(
    (cookie) => cookie.name === 'auth_token' && cookie.value !== '' && /(^|\.)(x|twitter)\.com$/.test(cookie.domain),
  );
}

async function persistStorageState(context: PlaywrightContext, file: string, revision: string): Promise<void> {
  if (!context.storageState) return;
  try {
    const state = await context.storageState();
    if (!hasXLogin(state)) return;
    writeXState(file, state, revision);
  } catch (error) {
    log.warn('x-browser: could not write back storage state', { file, err: formatUnknownError(error) });
  }
}
