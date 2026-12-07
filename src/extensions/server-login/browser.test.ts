import type { ChildProcess } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchLoginBrowser, operatorBrowserDesktop, xHandleFrom } from './browser.js';

vi.mock('playwright', () => ({
  chromium: {
    executablePath: () => '/opt/chromium/chrome',
    launchPersistentContext: vi.fn(),
  },
}));
vi.mock('node:fs/promises', () => ({ lstat: vi.fn(), readFile: vi.fn() }));
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

describe('operator browser startup', () => {
  const env = { DISPLAY: ':1' };
  function native() {
    return vi.fn(() => ({ exitCode: null, signalCode: null, killed: false }) as ChildProcess);
  }

  it('reuses the running operator display and the fixed viewer endpoint', async () => {
    vi.mocked(readFile).mockResolvedValueOnce(
      JSON.stringify({ socketPath: '/run/pinejay-browser/web.sock', display: ':4' }),
    );
    expect(await operatorBrowserDesktop()).toEqual({
      socketPath: '/run/pinejay-browser/web.sock',
      display: ':4',
      authority: '/run/pinejay-browser/Xauthority',
    });
  });

  it('attaches to a browser started before display metadata was added, without restarting it', async () => {
    vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify({ socketPath: '/run/pinejay-browser/web.sock' }));
    vi.mocked(readFile).mockResolvedValueOnce(Buffer.from([255, 255, 0, 0, 0, 1, 52]));
    expect((await operatorBrowserDesktop()).display).toBe(':4');
  });

  it('refuses a ready record that points outside the fixed browser endpoint', async () => {
    vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify({ socketPath: '/tmp/other.sock', display: ':4' }));
    await expect(operatorBrowserDesktop()).rejects.toThrow('login_browser_unavailable');
  });

  it('opens the daily browser on the supplied durable profile without login or automation', async () => {
    const spawn = native();
    vi.mocked(lstat).mockResolvedValue({} as never);
    await launchLoginBrowser('browser', '/home/operator/.local/share/pinejay/browser/profile', undefined, env, spawn);
    const [, args] = spawn.mock.calls[0] as unknown as [string, string[]];
    expect(args).toContain('--user-data-dir=/home/operator/.local/share/pinejay/browser/profile');
    expect(args).toContain('about:blank');
    expect(args.join(' ')).not.toMatch(/claude.ai|remote-debugging|enable-automation|no-sandbox|proxy-server/);
    expect(chromium.launchPersistentContext).not.toHaveBeenCalled();
  });

  it('opens Claude without an automation connection, keeping proxy and localhost callback access', async () => {
    const spawn = native();
    vi.mocked(lstat).mockResolvedValue({} as never);
    expect(
      await launchLoginBrowser('claude', '/run/login/profile', 'http://127.0.0.1:7890', env, spawn),
    ).toBeUndefined();
    expect(chromium.launchPersistentContext).not.toHaveBeenCalled();
    const [command, args, childEnv] = spawn.mock.calls[0] as unknown as [string, string[], NodeJS.ProcessEnv];
    expect(command).toBe('/usr/bin/google-chrome-stable');
    expect(childEnv).toMatchObject({
      ...env,
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/login/profile/no-session-bus',
    });
    expect(args).toContain('--proxy-server=http://127.0.0.1:7890');
    expect(args).toContain('--proxy-bypass-list=localhost;127.0.0.1;[::1]');
    expect(args).toContain('--user-data-dir=/run/login/profile');
    expect(args).toContain('--no-first-run');
    expect(args).toContain('--no-default-browser-check');
    expect(args).toContain('https://claude.ai/login');
    expect(args.join(' ')).not.toMatch(/remote-debugging|enable-automation|no-sandbox/);
  });

  it('uses the normal stable browser with direct egress when no proxy is configured', async () => {
    const spawn = native();
    vi.mocked(lstat).mockResolvedValue({} as never);
    await launchLoginBrowser('claude', '/run/login/profile', undefined, env, spawn);
    const [command, args] = spawn.mock.calls[0] as unknown as [string, string[]];
    expect(command).toBe('/usr/bin/google-chrome-stable');
    expect(args.join(' ')).not.toMatch(/proxy-server|remote-debugging|enable-automation|no-sandbox|user-agent/);
  });

  it('waits for the profile endpoint before the CLI opener may reuse it', async () => {
    vi.useFakeTimers();
    vi.mocked(lstat)
      .mockRejectedValueOnce(new Error('ENOENT'))
      .mockResolvedValue({} as never);
    let ready = false;
    const start = launchLoginBrowser('claude', '/run/login/profile', undefined, env, native()).then(() => {
      ready = true;
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await start;
    expect(ready).toBe(true);
  });

  it('fails a missing profile endpoint within the startup deadline', async () => {
    vi.useFakeTimers();
    vi.mocked(lstat).mockRejectedValue(new Error('ENOENT'));
    const result = expect(launchLoginBrowser('claude', '/run/login/profile', undefined, env, native())).rejects.toThrow(
      'login_browser_timeout',
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
  });

  it('detects native browser exit while waiting', async () => {
    const spawn = vi.fn(() => ({ exitCode: 1, signalCode: null, killed: false }) as ChildProcess);
    await expect(launchLoginBrowser('claude', '/run/login/profile', undefined, env, spawn)).rejects.toThrow(
      'login_browser_exited',
    );
  });

  it('keeps the X context available for validated storageState saving', async () => {
    const context = { storageState: vi.fn() };
    vi.mocked(chromium.launchPersistentContext).mockResolvedValue(context as never);
    const spawn = native();
    expect(await launchLoginBrowser('x', '/run/login/profile', undefined, env, spawn)).toBe(context);
    expect(spawn).not.toHaveBeenCalled();
    expect(chromium.launchPersistentContext).toHaveBeenCalledWith(
      '/run/login/profile',
      expect.objectContaining({ chromiumSandbox: true, headless: false }),
    );
  });

  it('reads the handle from the account menu text and returns nothing when there is none', () => {
    expect(xHandleFrom('Synthetic Name\n@synthetic_user\n···')).toBe('@synthetic_user');
    expect(xHandleFrom('Synthetic Name')).toBe('');
    expect(xHandleFrom('')).toBe('');
  });
});
