import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { terminalHealth, launchTerminal } from './terminal.js';

const mocks = vi.hoisted(() => ({ exec: vi.fn(), readFile: vi.fn() }));
vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.exec }) };
});
vi.mock('node:fs/promises', () => ({ readFile: mocks.readFile }));
const platform = process.platform;
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.resetAllMocks();
});

describe('terminal status identity', () => {
  function helper(identity: string) {
    mocks.exec.mockResolvedValueOnce({
      stdout: JSON.stringify({ state: 'running', identity, windows: 1, panes: 2, deadPanes: 0 }),
    });
  }

  it('distinguishes sessions replaced in the same second within the same tmux server', async () => {
    const prefix = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:12:34';
    helper(`${prefix}:0`);
    const original = await terminalHealth();
    helper(`${prefix}:1`);
    const replacement = await terminalHealth();
    expect(original).toMatchObject({ state: 'running', identity: `${prefix}:0` });
    expect(replacement).toMatchObject({ state: 'running', identity: `${prefix}:1` });
    expect(replacement).not.toEqual(original);
    expect(mocks.exec).toHaveBeenCalledWith('sudo', ['-n', '/usr/local/libexec/pinejay-terminal-status'], {
      timeout: 3000,
      maxBuffer: 4096,
    });
  });

  it.each(['', ':$1', ':x', ':1:2'])('rejects a missing or unsanitized session ID %s', async (suffix) => {
    helper(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:12:34${suffix}`);
    expect(await terminalHealth()).toEqual({ state: 'unknown' });
  });
});

it.each(['claude-code', 'claude-code-token'] as const)(
  'shares the persistent browser endpoint and stops only %s',
  async (purpose) => {
    mocks.exec.mockResolvedValue({ stdout: 'active' });
    mocks.readFile.mockResolvedValue(JSON.stringify({ socketPath: '/run/pinejay-browser/web.sock' }));
    const runtime = await launchTerminal(purpose);
    expect(runtime.endpoint).toEqual({ socketPath: '/run/pinejay-browser/web.sock' });
    await runtime.stop();
    const unit = purpose === 'claude-code' ? 'pinejay-claude-code-login.service' : 'pinejay-claude-code-token.service';
    expect(mocks.exec).toHaveBeenCalledWith('sudo', ['-n', '/usr/bin/systemctl', 'stop', unit], { timeout: 20_000 });
    expect(mocks.exec.mock.calls.some(([, args]) => args.includes('pinejay-browser.service'))).toBe(false);
  },
);

it('opens and stops only the fixed desktop unit, and refuses a different socket', async () => {
  mocks.exec.mockResolvedValue({ stdout: 'active' });
  mocks.readFile.mockResolvedValue(JSON.stringify({ socketPath: '/run/pinejay-claude-desktop/web.sock' }));
  const runtime = await launchTerminal('claude-desktop');
  expect(runtime.endpoint).toEqual({ socketPath: '/run/pinejay-claude-desktop/web.sock' });
  await runtime.stop();
  expect(mocks.exec).toHaveBeenCalledWith(
    'sudo',
    ['-n', '/usr/bin/systemctl', 'stop', 'pinejay-claude-desktop.service'],
    { timeout: 20_000 },
  );
  mocks.readFile.mockResolvedValue(JSON.stringify({ socketPath: '/run/pinejay-browser/web.sock' }));
  await expect(launchTerminal('claude-desktop')).rejects.toThrow('login_terminal_unavailable');
});
