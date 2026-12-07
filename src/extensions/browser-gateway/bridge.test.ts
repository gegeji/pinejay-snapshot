import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chromeStateOfPgrepExit, healBrowserBridge } from './bridge.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { browserGatewaySettings } from './host-context.js';

browserGatewaySettings.set(hostExtensionSettings);

const realPlatform = process.platform;
function forceDarwin(): void {
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
}
function restorePlatform(): void {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
}

const noDelay = () => Promise.resolve();

beforeEach(() => {
  forceDarwin();
  delete process.env.NANOCLAW_BROWSER_GATEWAY_AUTOLAUNCH;
});

afterEach(() => {
  restorePlatform();
  delete process.env.NANOCLAW_BROWSER_GATEWAY_AUTOLAUNCH;
});

describe('healBrowserBridge', () => {
  it('does NOT relaunch a running Chrome and waits for the bridge to self-recover', async () => {
    const launchChrome = vi.fn(() => Promise.resolve());
    let polls = 0;
    const isBridgeConnected = vi.fn(() => {
      polls += 1;
      return Promise.resolve(polls >= 3);
    });

    const ok = await healBrowserBridge({
      isChromeRunning: () => Promise.resolve('running' as const),
      isBridgeConnected,
      launchChrome,
      delayMs: noDelay,
      pollAttempts: 30,
      pollIntervalMs: 1,
    });

    expect(ok).toBe(true);
    expect(launchChrome).not.toHaveBeenCalled();
    expect(isBridgeConnected).toHaveBeenCalledTimes(3);
  });

  it('returns false when the bridge never comes back within the poll cap', async () => {
    const isBridgeConnected = vi.fn(() => Promise.resolve(false));
    const ok = await healBrowserBridge({
      isChromeRunning: () => Promise.resolve('running' as const),
      isBridgeConnected,
      launchChrome: () => Promise.resolve(),
      delayMs: noDelay,
      pollAttempts: 5,
      pollIntervalMs: 1,
    });

    expect(ok).toBe(false);
    expect(isBridgeConnected).toHaveBeenCalledTimes(5);
  });

  it('launches Chrome when it is closed, then waits for the bridge', async () => {
    const launchChrome = vi.fn(() => Promise.resolve());
    let polls = 0;
    const isBridgeConnected = vi.fn(() => {
      polls += 1;
      return Promise.resolve(polls >= 2);
    });

    const ok = await healBrowserBridge({
      isChromeRunning: () => Promise.resolve('stopped' as const),
      isBridgeConnected,
      launchChrome,
      delayMs: noDelay,
      pollAttempts: 30,
      pollIntervalMs: 1,
    });

    expect(ok).toBe(true);
    expect(launchChrome).toHaveBeenCalledTimes(1);
  });

  it('does not launch Chrome when autolaunch is disabled and Chrome is closed', async () => {
    process.env.NANOCLAW_BROWSER_GATEWAY_AUTOLAUNCH = '0';
    const launchChrome = vi.fn(() => Promise.resolve());
    const isBridgeConnected = vi.fn(() => Promise.resolve(true));

    const ok = await healBrowserBridge({
      isChromeRunning: () => Promise.resolve('stopped' as const),
      isBridgeConnected,
      launchChrome,
      delayMs: noDelay,
    });

    expect(ok).toBe(false);
    expect(launchChrome).not.toHaveBeenCalled();
    expect(isBridgeConnected).not.toHaveBeenCalled();
  });

  it('still polls (no launch) when autolaunch is disabled but Chrome is up', async () => {
    process.env.NANOCLAW_BROWSER_GATEWAY_AUTOLAUNCH = '0';
    const launchChrome = vi.fn(() => Promise.resolve());
    let polls = 0;
    const isBridgeConnected = vi.fn(() => {
      polls += 1;
      return Promise.resolve(polls >= 2);
    });

    const ok = await healBrowserBridge({
      isChromeRunning: () => Promise.resolve('running' as const),
      isBridgeConnected,
      launchChrome,
      delayMs: noDelay,
      pollAttempts: 30,
      pollIntervalMs: 1,
    });

    expect(ok).toBe(true);
    expect(launchChrome).not.toHaveBeenCalled();
  });

  it('does not launch another Chrome when the running check cannot tell, and still waits for the bridge', async () => {
    const launchChrome = vi.fn(() => Promise.resolve());
    let polls = 0;
    const isBridgeConnected = vi.fn(() => {
      polls += 1;
      return Promise.resolve(polls >= 2);
    });

    const ok = await healBrowserBridge({
      isChromeRunning: () => Promise.resolve('unknown' as const),
      isBridgeConnected,
      launchChrome,
      delayMs: noDelay,
      pollAttempts: 30,
      pollIntervalMs: 1,
    });

    expect(ok).toBe(true);
    expect(launchChrome).not.toHaveBeenCalled();
  });

  it('reads the pgrep exit as running, stopped or unknown', () => {
    expect(chromeStateOfPgrepExit(0)).toBe('running');
    expect(chromeStateOfPgrepExit(1)).toBe('stopped');
    expect(chromeStateOfPgrepExit(2)).toBe('unknown');
    expect(chromeStateOfPgrepExit(3)).toBe('unknown');
    expect(chromeStateOfPgrepExit(null)).toBe('unknown');
  });

  it('returns false on non-darwin platforms (launch path is macOS-only)', async () => {
    restorePlatform();
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const isBridgeConnected = vi.fn(() => Promise.resolve(true));
    const ok = await healBrowserBridge({ isBridgeConnected, delayMs: noDelay });
    expect(ok).toBe(false);
    expect(isBridgeConnected).not.toHaveBeenCalled();
  });
});
