import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile, rename, rm, mkdir, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import type { BrowserContext } from 'playwright';
import { hasXLogin, type XStorageState } from '../extensions/x-browser/session.js';
import { writeXState } from '../extensions/x-browser/state.js';
import {
  launchLoginBrowser,
  nativeBrowserArgs,
  nativeBrowserEnv,
  NATIVE_LOGIN_BROWSER,
  operatorBrowserDesktop,
  xHandleFrom,
} from '../extensions/server-login/browser.js';
import { prepareClaudeDesktop, waitForDesktopKeyring } from '../extensions/server-login/claude-desktop.js';
import { startLoginChild, stopBrowser } from '../extensions/server-login/children.js';

const directory = process.argv[2];
const children: ChildProcess[] = [];
let browser: BrowserContext | undefined;
let nativeBrowser: ChildProcess | undefined;
let desktopApp: ChildProcess | undefined;
let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (desktopApp) await stopBrowser(desktopApp);
  if (nativeBrowser) await stopBrowser(nativeBrowser);
  await browser?.close().catch(() => undefined);
  for (const child of children) child.kill('SIGTERM');
  if (!['claude-code', 'claude-code-token', 'browser', 'claude-desktop'].includes(process.argv[3]))
    await rm(directory, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGTERM', () => {
  void stop();
});
process.on('SIGINT', () => {
  void stop();
});

function child(command: string, args: string[], env: NodeJS.ProcessEnv, essential = true): ChildProcess {
  return startLoginChild(children, stop, command, args, env, essential);
}
async function waitSocket(socketPath: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (stopping) throw new Error('stopped');
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.connect(socketPath);
      socket.setTimeout(200);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
      socket.once('timeout', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('socket_timeout');
}
function xauthority(display: string, cookie: Buffer): Buffer {
  const field = (value: Buffer) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(value.length);
    return Buffer.concat([size, value]);
  };
  return Buffer.concat([
    Buffer.from([255, 255]),
    field(Buffer.alloc(0)),
    field(Buffer.from(display)),
    field(Buffer.from('MIT-MAGIC-COOKIE-1')),
    field(cookie),
  ]);
}
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function xPage(context: BrowserContext) {
  return context.pages().find((p) => {
    try {
      return new URL(p.url()).hostname === 'x.com';
    } catch {
      return false;
    }
  });
}
async function readXAccount(context: BrowserContext): Promise<string> {
  try {
    const page = xPage(context);
    if (!page) return '';
    const text = await page.locator('[data-testid="SideNav_AccountSwitcher_Button"]').innerText({ timeout: 1000 });
    return xHandleFrom(text);
  } catch {
    return '';
  }
}

async function main(): Promise<void> {
  const config = (
    ['claude-code', 'claude-code-token', 'browser', 'claude-desktop'].includes(process.argv[3])
      ? { purpose: process.argv[3] }
      : JSON.parse(process.argv[3])
  ) as {
    purpose: 'x' | 'claude' | 'claude-code' | 'claude-code-token' | 'browser' | 'claude-desktop';
    storageState?: string;
    proxy?: string;
  };
  const hostUser = process.argv[4];
  const acl = async (target: string, permissions: string) => {
    if (!/^[a-z_][a-z0-9_-]*$/.test(hostUser ?? '')) throw new Error('login_host_invalid');
    await promisify(execFile)('/usr/bin/setfacl', ['-m', `u:${hostUser}:${permissions}`, target]);
  };
  const ordinary =
    config.purpose === 'claude-code' ||
    config.purpose === 'claude-code-token' ||
    config.purpose === 'browser' ||
    config.purpose === 'claude-desktop';
  if (ordinary) await acl(directory, 'rx');
  if (config.purpose === 'claude-code' || config.purpose === 'claude-code-token') {
    let desktop: Awaited<ReturnType<typeof operatorBrowserDesktop>> | undefined;
    const until = Date.now() + 40_000;
    while (!desktop && !stopping && Date.now() < until) {
      try {
        desktop = await operatorBrowserDesktop();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    if (!desktop) throw new Error('login_browser_unavailable');
    const profile = path.join(homedir(), '.local/share/pinejay/browser/profile');
    const env = nativeBrowserEnv(profile, { ...process.env, DISPLAY: desktop.display, XAUTHORITY: desktop.authority });
    const opener = path.join(directory, 'open-browser');
    await writeFile(
      opener,
      `#!/bin/sh\nexec ${quote(NATIVE_LOGIN_BROWSER)} ${nativeBrowserArgs(profile, undefined).map(quote).join(' ')} "$@"\n`,
      { mode: 0o700 },
    );
    const entry = config.purpose === 'claude-code' ? 'claude-code-login-main.js' : 'claude-code-token-main.js';
    child(
      'xterm',
      [
        '-hold',
        '-fa',
        'Monospace',
        '-fs',
        '12',
        '-geometry',
        '100x12',
        '-title',
        config.purpose === 'claude-code' ? 'Server Claude Code sign-in' : 'Server Claude long-lived token',
        '-e',
        process.execPath,
        fileURLToPath(new URL(`./${entry}`, import.meta.url)),
        directory,
      ],
      { ...env, BROWSER: opener },
    );
    await writeFile(path.join(directory, 'ready.tmp'), JSON.stringify({ socketPath: desktop.socketPath }), {
      mode: 0o600,
    });
    await acl(path.join(directory, 'ready.tmp'), 'r');
    await rename(path.join(directory, 'ready.tmp'), path.join(directory, 'ready.json'));
    return;
  }
  const authority = path.join(directory, 'Xauthority');
  const cookie = randomBytes(16);
  await writeFile(authority, xauthority('', cookie), { mode: 0o600 });
  const xvfb = spawn(
    'Xvfb',
    ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp', '-auth', authority],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] },
  );
  children.push(xvfb);
  const displayNumber = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('display_timeout')), 8_000);
    xvfb.once('error', reject);
    xvfb.once('exit', () => reject(new Error('display_failed')));
    const stream = xvfb.stdio[3] as NodeJS.ReadableStream;
    let data = '';
    stream.on('data', (chunk: Buffer) => {
      data += chunk.toString();
      if (/^\d+\n/.test(data)) {
        clearTimeout(timeout);
        resolve(data.trim());
      }
    });
  });
  xvfb.on('exit', () => {
    void stop();
  });
  await writeFile(authority, xauthority(displayNumber, cookie), { mode: 0o600 });
  const env = { ...process.env, DISPLAY: `:${displayNumber}`, XAUTHORITY: authority };
  child('openbox', [], env);
  const vncSocket = path.join(directory, 'vnc.sock');
  child(
    'x11vnc',
    [
      '-norc',
      '-display',
      env.DISPLAY,
      '-auth',
      authority,
      '-unixsock',
      vncSocket,
      '-rfbport',
      '0',
      '-rfbportv6',
      '0',
      '-no6',
      '-forever',
      '-shared',
      '-nopw',
      '-quiet',
    ],
    env,
  );
  await waitSocket(vncSocket);
  const webSocket = path.join(directory, 'web.sock');
  child('websockify', ['--web=/usr/share/novnc', `--unix-listen=${webSocket}`, `--unix-target=${vncSocket}`], env);
  await waitSocket(webSocket);
  if (ordinary) await acl(webSocket, 'rw');
  if (config.purpose === 'claude-desktop') {
    const bus = path.join(directory, 'bus');
    child('dbus-daemon', ['--session', '--nofork', `--address=unix:path=${bus}`], env);
    await waitSocket(bus);
    const desktop = await prepareClaudeDesktop(directory, homedir(), {
      ...env,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}`,
    });
    await promisify(execFile)(
      'dbus-update-activation-environment',
      [
        'DISPLAY',
        'XAUTHORITY',
        'XDG_RUNTIME_DIR',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_DATA_DIRS',
        'XDG_CURRENT_DESKTOP',
      ],
      { env: desktop.env },
    );
    child('gnome-keyring-daemon', ['--foreground', '--components=secrets'], desktop.env);
    await waitForDesktopKeyring(desktop.env);
    desktopApp = child(desktop.binary, ['--ozone-platform=x11', '--password-store=gnome-libsecret'], desktop.env);
    await writeFile(
      path.join(directory, 'ready.tmp'),
      JSON.stringify({ socketPath: webSocket, display: env.DISPLAY }),
      { mode: 0o600 },
    );
    await acl(path.join(directory, 'ready.tmp'), 'r');
    await rename(path.join(directory, 'ready.tmp'), path.join(directory, 'ready.json'));
    return;
  }
  const profile =
    config.purpose === 'browser'
      ? path.join(homedir(), '.local/share/pinejay/browser/profile')
      : path.join(directory, 'profile');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await chmod(profile, 0o700);
  browser = await launchLoginBrowser(config.purpose, profile, config.proxy, env, (command, args, childEnv) => {
    nativeBrowser = child(command, args, childEnv, config.purpose === 'browser');
    return nativeBrowser;
  });
  if (browser) {
    browser.on('close', () => {
      if (!stopping) void stop();
    });
    const page = browser.pages()[0] ?? (await browser.newPage());
    await page.goto('https://x.com/i/flow/login', {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
  }
  if (config.purpose === 'claude') {
    const opener = path.join(directory, 'open-browser');
    await writeFile(
      opener,
      `#!/bin/sh\nexec ${quote(NATIVE_LOGIN_BROWSER)} ${nativeBrowserArgs(profile, config.proxy).map(quote).join(' ')} "$@"\n`,
      { mode: 0o700 },
    );
    child(
      'xterm',
      [
        '-fa',
        'Monospace',
        '-fs',
        '12',
        '-geometry',
        '100x26',
        '-title',
        'Claude setup-token',
        '-e',
        process.execPath,
        fileURLToPath(new URL('./claude-token-main.js', import.meta.url)),
        directory,
      ],
      {
        ...nativeBrowserEnv(profile, env),
        BROWSER: opener,
        ...(config.proxy
          ? {
              HTTPS_PROXY: config.proxy,
              HTTP_PROXY: config.proxy,
              NO_PROXY: 'localhost,127.0.0.1,::1',
            }
          : {}),
      },
    );
  }
  await writeFile(path.join(directory, 'ready.tmp'), JSON.stringify({ socketPath: webSocket, display: env.DISPLAY }), {
    mode: 0o600,
  });
  if (ordinary) await acl(path.join(directory, 'ready.tmp'), 'r');
  await rename(path.join(directory, 'ready.tmp'), path.join(directory, 'ready.json'));
  let published = '';
  let publishedAt = 0;
  while (!stopping) {
    if (config.purpose === 'x' && browser && Date.now() - publishedAt >= 5000) {
      publishedAt = Date.now();
      const handle = await readXAccount(browser);
      if (handle !== published) {
        try {
          if (handle) {
            await writeFile(path.join(directory, 'account.tmp'), handle, { mode: 0o600 });
            await rename(path.join(directory, 'account.tmp'), path.join(directory, 'account'));
          } else await rm(path.join(directory, 'account'), { force: true });
          published = handle;
        } catch {}
      }
    }
    const requested = await readFile(path.join(directory, 'save-request')).then(
      () => true,
      () => false,
    );
    if (requested) {
      await rm(path.join(directory, 'save-request'), { force: true });
      let ok = false;
      if (config.purpose === 'x' && config.storageState && browser) {
        try {
          const state = await browser.storageState();
          const xpage = xPage(browser);
          if (
            hasXLogin(state as XStorageState) &&
            xpage &&
            (await xpage.locator('[data-testid="SideNav_AccountSwitcher_Button"]').isVisible())
          ) {
            writeXState(config.storageState, state);
            ok = true;
          }
        } catch {}
      }
      await writeFile(path.join(directory, 'save-result.tmp'), ok ? 'ok' : 'failed', { mode: 0o600 });
      await rename(path.join(directory, 'save-result.tmp'), path.join(directory, 'save-result'));
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
void main().catch(() => {
  void stop();
});
