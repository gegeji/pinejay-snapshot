import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import type { LoginStatus } from './session.js';

export function debugOrigin(port: string): string {
  if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) throw new Error('login_debug_port');
  return `http://127.0.0.1:${Number(port)}`;
}

export function checkDebugSession(value: unknown, pinnedId?: string): LoginStatus & { expiresAt: string } {
  const s = value as LoginStatus | null;
  if (
    !s ||
    !/^[a-f0-9]{48}$/.test(s.id) ||
    !['x', 'claude'].includes(s.purpose) ||
    typeof s.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(s.expiresAt)) ||
    Date.parse(s.expiresAt) <= Date.now() ||
    (pinnedId !== undefined && s.id !== pinnedId)
  )
    throw new Error('login_debug_session_ended');
  const base = `/api/server-login/view/${s.id}/`;
  const expected = `${base}vnc.html?autoconnect=true&reconnect=true&reconnect_delay=2000&resize=scale&path=${encodeURIComponent(`${base}websockify`)}`;
  if (s.viewerUrl !== expected) throw new Error('login_debug_viewer');
  return s as LoginStatus & { expiresAt: string };
}

export async function readDebugCredential(file: string | undefined): Promise<string> {
  if (!file) throw new Error('login_debug_auth');
  const secret = (await readFile(file, 'utf8').catch(() => '')).trim();
  if (!/^npa_[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('login_debug_auth');
  return secret;
}

export type DebugCommand =
  | { action: 'status' }
  | { action: 'capture' }
  | { action: 'detach' }
  | { action: 'click'; x: number; y: number }
  | { action: 'key'; key: string };

export function debugCommand(line: string, interact: boolean): DebugCommand {
  if (['status', 'capture', 'detach'].includes(line)) return { action: line as 'status' | 'capture' | 'detach' };
  if (!interact) throw new Error('login_debug_read_only');
  const click = /^click (\d{1,4}) (\d{1,4})$/.exec(line);
  if (click) return { action: 'click', x: Number(click[1]), y: Number(click[2]) };
  const key = /^key (Tab|Shift\+Tab|Escape|Enter|ArrowUp|ArrowDown|Control\+Shift\+J|F12|Control\+r)$/.exec(line);
  if (key) return { action: 'key', key: key[1] };
  throw new Error('login_debug_command');
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(
      'Usage: pnpm exec tsx src/extensions/server-login/debug-client.ts [--port 3010] [--credential-file FILE] [--interact]\n' +
        'Requires an existing SSH loopback tunnel to the production panel port 3010 and an agent panel credential\n' +
        '(npa_..., from ncl panel-credentials issue) in FILE.\n' +
        'Commands: status, capture, detach. With --interact: click X Y, key KEY.\n' +
        'Captures may contain secrets. Detach before credentials or setup-token; captures are removed on exit.',
    );
    return;
  }
  let port = '3010';
  let interact = false;
  let credentialFile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) port = args[++i];
    else if (args[i] === '--credential-file' && args[i + 1]) credentialFile = args[++i];
    else if (args[i] === '--interact') interact = true;
    else throw new Error('login_debug_arguments');
  }
  const origin = debugOrigin(port);
  const authorization = `Bearer ${await readDebugCredential(credentialFile)}`;
  const request = async (route: string) => {
    const response = await fetch(origin + route, {
      headers: { authorization },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('login_debug_http');
    return response;
  };
  const readSession = async (id?: string) => {
    const value = (await (await request('/api/server-login')).json()) as { session?: unknown };
    return checkDebugSession(value.session, id);
  };
  const pinned = await readSession();
  const started = performance.now();
  const folder = await mkdtemp(path.join(tmpdir(), 'nanoclaw-login-debug-'));
  await chmod(folder, 0o700);
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let launching: ReturnType<typeof chromium.launch> | undefined;
  let closing: Promise<void> | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;
  let stopping = false;
  const input = createInterface({ input: process.stdin, terminal: false });
  const close = (): Promise<void> => {
    clearInterval(watchdog);
    clearTimeout(expiry);
    if (closing) return closing;
    stopping = true;
    input.close();
    process.stdin.pause();
    closing = (async () => {
      const launched = await launching?.catch(() => undefined);
      await launched?.close().catch(() => undefined);
      await rm(folder, { recursive: true, force: true });
    })();
    return closing;
  };
  const signal = () => {
    void close();
  };
  input.once('close', () => {
    if (!stopping) signal();
  });
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
  try {
    launching = chromium.launch();
    browser = await launching;
    if (stopping) return;
    const page = await browser.newPage({
      viewport: { width: 1440, height: 1050 },
      extraHTTPHeaders: { authorization },
    });
    if (stopping) return;
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.origin === origin && url.pathname.startsWith(`/api/server-login/view/${pinned.id}/`)
        ? route.continue()
        : route.abort();
    });
    if (stopping) return;
    expiry = setTimeout(signal, Math.max(1, Date.parse(pinned.expiresAt) - Date.now()));
    let polling = false;
    let connected = false;
    watchdog = setInterval(() => {
      if (polling || stopping) return;
      polling = true;
      void readSession(pinned.id)
        .then(async () => {
          if (connected && (await page.locator('html.noVNC_connected').count()) === 0) await close();
        })
        .catch(signal)
        .finally(() => {
          polling = false;
        });
    }, 2000);
    await page.goto(origin + pinned.viewerUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {
      throw new Error('login_debug_page_timeout');
    });
    console.log(JSON.stringify({ event: 'viewer_loaded', elapsedMs: Math.round(performance.now() - started) }));
    await page
      .locator('html.noVNC_connected')
      .waitFor({ timeout: 60000 })
      .catch(() => {
        throw new Error('login_debug_connect_timeout');
      });
    connected = true;
    console.log(
      JSON.stringify({
        event: 'connected',
        purpose: pinned.purpose,
        expiresAt: pinned.expiresAt,
        elapsedMs: Math.round(performance.now() - started),
        interact,
      }),
    );
    let captures = 0;
    for await (const line of input) {
      const t = performance.now();
      try {
        const cmd = debugCommand(line.trim(), interact);
        if (cmd.action === 'detach') break;
        const session = await readSession(pinned.id);
        if (cmd.action === 'status') {
          console.log(
            JSON.stringify({
              event: 'status',
              purpose: session.purpose,
              expiresAt: session.expiresAt,
              connected: (await page.locator('html.noVNC_connected').count()) > 0,
            }),
          );
        } else {
          const canvas = page.locator('canvas');
          if (cmd.action === 'capture') {
            const filename = path.join(folder, `capture-${++captures}.png`);
            await writeFile(filename, await canvas.screenshot({ timeout: 5000 }), { mode: 0o600, flag: 'wx' });
            console.log(
              JSON.stringify({ event: 'capture', path: filename, elapsedMs: Math.round(performance.now() - t) }),
            );
          } else if (cmd.action === 'click') {
            const box = await canvas.boundingBox();
            if (!box || cmd.x >= box.width || cmd.y >= box.height) throw new Error('login_debug_coordinates');
            await canvas.click({ position: { x: cmd.x, y: cmd.y }, timeout: 3000 });
            console.log(JSON.stringify({ event: 'input_sent', elapsedMs: Math.round(performance.now() - t) }));
          } else {
            await canvas.focus();
            await page.keyboard.press(cmd.key);
            console.log(JSON.stringify({ event: 'input_sent', elapsedMs: Math.round(performance.now() - t) }));
          }
        }
      } catch (error) {
        const code =
          error instanceof Error && /^login_debug_\w+$/.test(error.message) ? error.message : 'login_debug_failed';
        console.log(JSON.stringify({ event: 'error', code }));
        if (['login_debug_session_ended', 'login_debug_http', 'login_debug_failed'].includes(code)) break;
      }
    }
  } catch (error) {
    if (!stopping) throw error;
  } finally {
    await close();
    process.removeListener('SIGINT', signal);
    process.removeListener('SIGTERM', signal);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void run().catch((error) => {
    console.error(
      error instanceof Error && /^login_debug_\w+$/.test(error.message) ? error.message : 'login_debug_failed',
    );
    process.exitCode = 1;
  });
}
