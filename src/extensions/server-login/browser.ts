import type { ChildProcess } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type BrowserContext } from 'playwright';

export const NATIVE_LOGIN_BROWSER = '/usr/bin/google-chrome-stable';

export async function operatorBrowserDesktop(directory = '/run/pinejay-browser'): Promise<{
  socketPath: string;
  display: string;
  authority: string;
}> {
  const ready = JSON.parse(await readFile(path.join(directory, 'ready.json'), 'utf8')) as {
    socketPath?: string;
    display?: string;
  };
  if (ready.socketPath !== path.join(directory, 'web.sock')) throw new Error('login_browser_unavailable');
  const authority = path.join(directory, 'Xauthority');
  let display = ready.display;
  if (display === undefined) {
    const record = await readFile(authority);
    if (record.length < 6) throw new Error('login_browser_unavailable');
    const offset = 4 + record.readUInt16BE(2);
    if (offset + 2 > record.length) throw new Error('login_browser_unavailable');
    const length = record.readUInt16BE(offset);
    if (offset + 2 + length > record.length) throw new Error('login_browser_unavailable');
    display = `:${record.subarray(offset + 2, offset + 2 + length).toString('ascii')}`;
  }
  if (!/^:\d{1,5}$/.test(display)) throw new Error('login_browser_unavailable');
  return { socketPath: ready.socketPath, display, authority };
}

export function nativeBrowserArgs(profile: string, proxy: string | undefined): string[] {
  return [
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--start-maximized',
    ...(proxy ? [`--proxy-server=${proxy}`, '--proxy-bypass-list=localhost;127.0.0.1;[::1]'] : []),
  ];
}

export function nativeBrowserEnv(profile: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(profile, 'no-session-bus')}` };
}

export async function launchLoginBrowser(
  purpose: 'x' | 'claude' | 'browser',
  profile: string,
  proxy: string | undefined,
  env: NodeJS.ProcessEnv,
  spawnChild: (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess,
): Promise<BrowserContext | undefined> {
  if (purpose !== 'x') {
    const process = spawnChild(
      NATIVE_LOGIN_BROWSER,
      [...nativeBrowserArgs(profile, proxy), purpose === 'browser' ? 'about:blank' : 'https://claude.ai/login'],
      nativeBrowserEnv(profile, env),
    );
    for (let attempt = 0; attempt < 100; attempt++) {
      if (process.exitCode !== null || process.signalCode !== null || process.killed) {
        throw new Error('login_browser_exited');
      }
      if (
        await lstat(path.join(profile, 'SingletonSocket')).then(
          () => true,
          () => false,
        )
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('login_browser_timeout');
  }
  return chromium.launchPersistentContext(profile, {
    headless: false,
    chromiumSandbox: true,
    proxy: proxy ? { server: proxy, bypass: 'localhost,127.0.0.1,[::1]' } : undefined,
    env,
    viewport: null,
    args: ['--disable-dev-shm-usage', '--start-maximized'],
  });
}

export function xHandleFrom(text: string): string {
  return /@\w{1,15}/.exec(text)?.[0] ?? '';
}
