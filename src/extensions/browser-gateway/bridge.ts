import { execFile } from 'node:child_process';

import { browserGatewaySettings } from './host-context.js';

const CHROME_APP = 'Google Chrome';
const POLL_ATTEMPTS = 20;
const POLL_INTERVAL_MS = 1500;

export type ChromeState = 'running' | 'stopped' | 'unknown';

export interface HealBridgeDeps {
  isChromeRunning?: () => Promise<ChromeState>;
  isBridgeConnected?: () => Promise<boolean>;
  launchChrome?: () => Promise<void>;
  delayMs?: (ms: number) => Promise<void>;
  pollAttempts?: number;
  pollIntervalMs?: number;
}

type RunResult = { ok: boolean; exitCode: number | null; stdout: string };

function run(bin: string, argv: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(bin, argv, { shell: false, timeout: timeoutMs, maxBuffer: 256 * 1024 }, (error, stdout) => {
      const exitCode = !error ? 0 : typeof error.code === 'number' && !error.killed ? error.code : null;
      resolve({ ok: !error, exitCode, stdout: stdout ?? '' });
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function chromeStateOfPgrepExit(exitCode: number | null): ChromeState {
  if (exitCode === 0) return 'running';
  if (exitCode === 1) return 'stopped';
  return 'unknown';
}

async function isChromeRunning(): Promise<ChromeState> {
  const { exitCode } = await run('pgrep', ['-x', CHROME_APP], 4000);
  return chromeStateOfPgrepExit(exitCode);
}

function opencliBin(): string {
  return browserGatewaySettings.get().get('OPENCLI_BIN', { source: 'process' }) || 'opencli';
}

async function isBridgeConnected(): Promise<boolean> {
  const { stdout } = await run(opencliBin(), ['doctor'], 8000);
  return /extension:\s*connected/i.test(stdout) && !/not connected/i.test(stdout);
}

async function launchChrome(): Promise<void> {
  await run('open', ['-a', CHROME_APP], 8000);
}

export async function healBrowserBridge(deps: HealBridgeDeps = {}): Promise<boolean> {
  if (process.platform !== 'darwin') return false;

  const chromeUp = deps.isChromeRunning ?? isChromeRunning;
  const connected = deps.isBridgeConnected ?? isBridgeConnected;
  const launch = deps.launchChrome ?? launchChrome;
  const sleep = deps.delayMs ?? delay;
  const attempts = deps.pollAttempts ?? POLL_ATTEMPTS;
  const intervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const allowLaunch =
    browserGatewaySettings.get().get('NANOCLAW_BROWSER_GATEWAY_AUTOLAUNCH', { source: 'process' }) !== '0';

  if ((await chromeUp()) === 'stopped') {
    if (!allowLaunch) return false;
    await launch();
  }

  for (let i = 0; i < attempts; i++) {
    await sleep(intervalMs);
    if (await connected()) return true;
  }
  return false;
}
