import { describe, it, expect, vi, afterEach } from 'vitest';
import { LoginSessions, type LoginRuntime } from './session.js';

function runtime(): LoginRuntime {
  return {
    endpoint: { socketPath: '/run/private/web.sock' },
    saveX: vi.fn(async () => {}),
    extend: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    exited: new Promise(() => {}),
  };
}
afterEach(() => vi.useRealTimers());
describe('operator login lifecycle', () => {
  it('keeps Desktop beside all other tools, detaches on Host shutdown and stops only its explicit session', async () => {
    vi.useFakeTimers();
    const desktop = { ...runtime(), detach: vi.fn() };
    const browser = runtime();
    const sessions = new LoginSessions(async (purpose) => (purpose === 'claude-desktop' ? desktop : browser), 1000);
    const d = await sessions.start('claude-desktop');
    const b = await sessions.start('browser');
    expect(await sessions.start('claude-desktop')).toEqual(d);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(sessions.get(d.id)?.expiresAt).toBeNull();
    expect(desktop.stop).not.toHaveBeenCalled();
    await sessions.close();
    expect(desktop.detach).toHaveBeenCalledOnce();
    const next = new LoginSessions(async () => desktop);
    const reconnected = await next.start('claude-desktop');
    expect(reconnected.id).not.toBe(d.id);
    await expect(next.stop(d.id)).rejects.toThrow('login_not_found');
    await next.stop(reconnected.id);
    expect(desktop.stop).toHaveBeenCalledOnce();
    expect(browser.stop).not.toHaveBeenCalled();
    expect(b.id).not.toBe(d.id);
  });
  it('keeps both daily tools across expiry and detaches them independently of temporary authorization', async () => {
    vi.useFakeTimers();
    const browser = { ...runtime(), detach: vi.fn() };
    const terminal = { ...runtime(), detach: vi.fn() };
    const login = runtime();
    const launch = vi.fn(async (purpose) =>
      purpose === 'browser' ? browser : purpose === 'terminal' ? terminal : login,
    );
    const sessions = new LoginSessions(launch, 1000);
    const b = await sessions.start('browser');
    const t = await sessions.start('terminal');
    await sessions.start('claude-code');
    expect(await sessions.start('browser')).toEqual(b);
    expect(sessions.list()).toHaveLength(3);
    expect(sessions.endpoint(b.id)).toEqual(browser.endpoint);
    await vi.advanceTimersByTimeAsync(12 * 60 * 60_000);
    expect(login.stop).toHaveBeenCalledTimes(1);
    expect(sessions.get(b.id)?.expiresAt).toBeNull();
    expect(sessions.get(t.id)?.expiresAt).toBeNull();
    await sessions.stop(t.id);
    expect(terminal.stop).toHaveBeenCalledTimes(1);
    expect(browser.stop).not.toHaveBeenCalled();
    await expect(sessions.stop(t.id)).rejects.toThrow('login_not_found');
    await sessions.close();
    expect(browser.detach).toHaveBeenCalledTimes(1);
    expect(browser.stop).not.toHaveBeenCalled();
  });
  it('opens either daily tool while temporary authorization is active and closes only its target', async () => {
    const login = runtime();
    const browser = runtime();
    const terminal = runtime();
    const sessions = new LoginSessions(async (purpose) =>
      purpose === 'browser' ? browser : purpose === 'terminal' ? terminal : login,
    );
    const l = await sessions.start('claude-code');
    const b = await sessions.start('browser');
    const t = await sessions.start('terminal');
    await sessions.stop(b.id);
    expect(browser.stop).toHaveBeenCalledTimes(1);
    expect(sessions.get(l.id)).toEqual(l);
    expect(sessions.get(t.id)).toEqual(t);
    await sessions.close();
  });
  it('cleans up an exited login independently while terminal shutdown is still pending', async () => {
    let ready!: (r: LoginRuntime) => void;
    let stopped!: () => void;
    let exited!: () => void;
    const terminal = runtime();
    terminal.stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          stopped = resolve;
        }),
    );
    const login = runtime();
    login.exited = new Promise<void>((resolve) => {
      exited = resolve;
    });
    const launch = vi
      .fn()
      .mockResolvedValueOnce(terminal)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            ready = resolve;
          }),
      );
    const sessions = new LoginSessions(launch);
    const status = await sessions.start('terminal');
    const pending = sessions.start('claude-code');
    const stopping = sessions.stop(status.id);
    ready(login);
    await pending;
    exited();
    await Promise.resolve();
    await Promise.resolve();
    expect(login.stop).toHaveBeenCalledTimes(1);
    expect(sessions.status()).toBeNull();
    stopped();
    await stopping;
    await sessions.close();
  });
  it('ends the targeted terminal while a temporary login is still starting', async () => {
    let ready!: (r: LoginRuntime) => void;
    const terminal = runtime();
    const login = runtime();
    const launch = vi
      .fn()
      .mockResolvedValueOnce(terminal)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            ready = resolve;
          }),
      );
    const sessions = new LoginSessions(launch);
    const status = await sessions.start('terminal');
    const pending = sessions.start('claude-code');
    await sessions.stop(status.id);
    expect(terminal.stop).toHaveBeenCalledTimes(1);
    expect(sessions.terminalStatus()).toBeNull();
    ready(login);
    expect((await pending).purpose).toBe('claude-code');
    expect(login.stop).not.toHaveBeenCalled();
    await sessions.close();
  });
  it('allows account sign-in beside persistent terminal tasks and returns to that terminal', async () => {
    vi.useFakeTimers();
    const terminal = { ...runtime(), detach: vi.fn() };
    const login = runtime();
    const launch = vi.fn().mockResolvedValueOnce(terminal).mockResolvedValueOnce(login);
    const sessions = new LoginSessions(launch, 1000);
    const status = await sessions.start('terminal');
    expect(await sessions.start('terminal')).toEqual(status);
    expect(launch).toHaveBeenCalledTimes(1);
    await sessions.start('claude-code');
    expect(sessions.status()?.purpose).toBe('claude-code');
    expect(sessions.endpoint(status.id)).toEqual(terminal.endpoint);
    await vi.advanceTimersByTimeAsync(1001);
    expect(login.stop).toHaveBeenCalledTimes(1);
    expect(sessions.status()).toEqual(status);
    expect(terminal.stop).not.toHaveBeenCalled();
    await sessions.close();
    expect(terminal.detach).toHaveBeenCalledTimes(1);
  });
  it('keeps a terminal beyond the login deadline and stops it only on explicit request', async () => {
    vi.useFakeTimers();
    const terminal = runtime();
    const sessions = new LoginSessions(async () => terminal, 1000);
    const status = await sessions.start('terminal');
    expect(status.expiresAt).toBeNull();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(sessions.status()?.id).toBe(status.id);
    expect(terminal.stop).not.toHaveBeenCalled();
    await sessions.stop();
    expect(terminal.stop).toHaveBeenCalledTimes(1);
    expect(sessions.status()).toBeNull();
  });
  it('detaches from a terminal on Host shutdown and reattaches the same running service', async () => {
    const terminal = { ...runtime(), detach: vi.fn() };
    const sessions = new LoginSessions(async () => terminal);
    await sessions.start('terminal');
    await sessions.close();
    expect(terminal.stop).not.toHaveBeenCalled();
    expect(terminal.detach).toHaveBeenCalledTimes(1);
    expect(sessions.status()).toBeNull();
    const next = new LoginSessions(async () => terminal);
    await next.start('terminal');
    expect(next.status()?.purpose).toBe('terminal');
    await next.stop();
    expect(terminal.stop).toHaveBeenCalledTimes(1);
  });
  it('preserves a terminal if Host shutdown arrives during startup', async () => {
    let ready!: (r: LoginRuntime) => void;
    const terminal = { ...runtime(), detach: vi.fn() };
    const sessions = new LoginSessions(
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    const start = sessions.start('terminal');
    const rejected = expect(start).rejects.toThrow('login_unavailable');
    const close = sessions.close();
    ready(terminal);
    await rejected;
    await close;
    expect(terminal.detach).toHaveBeenCalledTimes(1);
    expect(terminal.stop).not.toHaveBeenCalled();
  });
  it('explicit cancellation during terminal startup still stops the service', async () => {
    let ready!: (r: LoginRuntime) => void;
    const terminal = { ...runtime(), detach: vi.fn() };
    const sessions = new LoginSessions(
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    const start = sessions.start('terminal');
    const rejected = expect(start).rejects.toThrow('login_unavailable');
    const stop = sessions.stop();
    ready(terminal);
    await rejected;
    await stop;
    expect(terminal.stop).toHaveBeenCalledTimes(1);
    expect(terminal.detach).not.toHaveBeenCalled();
  });
  it('rejects a second launch while startup is pending', async () => {
    let ready!: (r: LoginRuntime) => void;
    const sessions = new LoginSessions(
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    const first = sessions.start('x');
    await expect(sessions.start('claude')).rejects.toThrow('login_busy');
    ready(runtime());
    const status = await first;
    expect(sessions.endpoint('wrong')).toBeNull();
    expect(sessions.endpoint(status.id)).toEqual({ socketPath: '/run/private/web.sock' });
    const viewer = new URL(status.viewerUrl, 'https://nano.example');
    expect(new URL(viewer.searchParams.get('path')!, viewer).pathname).toBe(
      `/api/server-login/view/${status.id}/websockify`,
    );
    await sessions.close();
  });
  it('releases a failed launch so a retry works', async () => {
    const launch = vi.fn().mockRejectedValueOnce(new Error('missing dependency')).mockResolvedValueOnce(runtime());
    const sessions = new LoginSessions(launch);
    await expect(sessions.start('x')).rejects.toThrow('missing dependency');
    expect((await sessions.start('claude')).purpose).toBe('claude');
    await sessions.close();
  });
  it('keeps the window open after failed login verification; successful save closes it', async () => {
    const desktop = runtime();
    const sessions = new LoginSessions(async () => desktop);
    const status = await sessions.start('x');
    vi.mocked(desktop.saveX).mockRejectedValueOnce(new Error('login_x_not_authenticated'));
    await expect(sessions.saveX(status.id)).rejects.toThrow('login_x_not_authenticated');
    expect(sessions.status()).not.toBeNull();
    await sessions.saveX(status.id);
    expect(sessions.status()).toBeNull();
    expect(desktop.stop).toHaveBeenCalledTimes(1);
  });
  it('shutdown during launch cannot leave a desktop running', async () => {
    let ready!: (r: LoginRuntime) => void;
    const sessions = new LoginSessions(
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    const desktop = runtime();
    const start = sessions.start('x');
    const rejection = expect(start).rejects.toThrow('login_unavailable');
    const close = sessions.close();
    ready(desktop);
    await rejection;
    await close;
    expect(desktop.stop).toHaveBeenCalledTimes(1);
    expect(sessions.status()).toBeNull();
  });
  it('expires without user activity and stops only once', async () => {
    vi.useFakeTimers();
    const desktop = runtime();
    const sessions = new LoginSessions(async () => desktop, 1000);
    await sessions.start('claude');
    await vi.advanceTimersByTimeAsync(1001);
    await sessions.stop();
    expect(sessions.status()).toBeNull();
    expect(desktop.stop).toHaveBeenCalledTimes(1);
  });
  it('cancel during startup stops the pending desktop and permits another launch', async () => {
    let ready!: (r: LoginRuntime) => void;
    const desktop = runtime();
    const launch = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            ready = resolve;
          }),
      )
      .mockResolvedValue(runtime());
    const sessions = new LoginSessions(launch);
    const first = sessions.start('x');
    const rejection = expect(first).rejects.toThrow('login_unavailable');
    const stop = sessions.stop();
    ready(desktop);
    await rejection;
    await stop;
    expect(desktop.stop).toHaveBeenCalledTimes(1);
    expect((await sessions.start('claude')).purpose).toBe('claude');
    await sessions.close();
  });
  it('a late save never closes a newer desktop and duplicate saves are rejected', async () => {
    let saved!: () => void;
    const old = runtime();
    old.saveX = () =>
      new Promise((resolve) => {
        saved = resolve;
      });
    const next = runtime();
    const sessions = new LoginSessions(vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(next));
    const first = await sessions.start('x');
    const save = sessions.saveX(first.id);
    await expect(sessions.saveX(first.id)).rejects.toThrow('login_busy');
    await sessions.stop();
    const second = await sessions.start('claude');
    saved();
    await save;
    expect(sessions.status()?.id).toBe(second.id);
    expect(next.stop).not.toHaveBeenCalled();
    await sessions.close();
  });
  it('extends the window by one lifetime per call, moves its stop time and never passes four lifetimes', async () => {
    vi.useFakeTimers();
    const login = runtime();
    const sessions = new LoginSessions(async () => login, 1000);
    const created = Date.now();
    const status = await sessions.start('x');
    expect(status.canExtend).toBe(true);
    await vi.advanceTimersByTimeAsync(900);
    expect(sessions.extend(status.id).expiresAt).toBe(new Date(created + 2000).toISOString());
    await vi.advanceTimersByTimeAsync(500);
    expect(login.stop).not.toHaveBeenCalled();
    sessions.extend(status.id);
    expect(sessions.extend(status.id).canExtend).toBe(false);
    expect(sessions.get(status.id)?.expiresAt).toBe(new Date(created + 4000).toISOString());
    expect(() => sessions.extend(status.id)).toThrow('login_extend_limit');
    await vi.advanceTimersByTimeAsync(2000);
    expect(login.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1100);
    expect(login.stop).toHaveBeenCalledTimes(1);
    expect(() => sessions.extend(status.id)).toThrow('login_not_found');
  });
  it('cannot extend a tool without an expiry or a window that is not current', async () => {
    const sessions = new LoginSessions(async () => runtime());
    const terminal = await sessions.start('terminal');
    expect(terminal.canExtend).toBe(false);
    expect(() => sessions.extend(terminal.id)).toThrow('login_not_found');
    expect(() => sessions.extend('0'.repeat(48))).toThrow('login_not_found');
    await sessions.close();
  });
  it('reports the signed-in X handle while it can be read and drops it when it cannot', async () => {
    vi.useFakeTimers();
    let handle: string | null = null;
    const login = { ...runtime(), account: vi.fn(async () => handle) };
    const sessions = new LoginSessions(async () => login);
    const status = await sessions.start('x');
    expect(status.account).toBeUndefined();
    handle = '@synthetic_user';
    await vi.advanceTimersByTimeAsync(3100);
    expect(sessions.get(status.id)?.account).toBe('@synthetic_user');
    handle = null;
    await vi.advanceTimersByTimeAsync(3100);
    expect(sessions.get(status.id)?.account).toBeUndefined();
    login.account.mockRejectedValue(new Error('unreadable'));
    await vi.advanceTimersByTimeAsync(3100);
    expect(sessions.get(status.id)?.account).toBeUndefined();
    await sessions.stop(status.id);
    const reads = login.account.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(login.account.mock.calls.length).toBe(reads);
  });
  it('moves the runtime limit to each new expiry and keeps the Host timer when that fails', async () => {
    vi.useFakeTimers();
    const login = runtime();
    const sessions = new LoginSessions(async () => login, 1000);
    const created = Date.now();
    const status = await sessions.start('x');
    sessions.extend(status.id);
    expect(login.extend).toHaveBeenLastCalledWith(created + 2000);
    vi.mocked(login.extend!).mockRejectedValueOnce(new Error('private detail'));
    expect(sessions.extend(status.id).expiresAt).toBe(new Date(created + 3000).toISOString());
    await vi.advanceTimersByTimeAsync(3100);
    expect(login.stop).toHaveBeenCalledTimes(1);
  });
  it('does not offer extension for a runtime without a limit hook', async () => {
    const { extend: _unused, ...withoutHook } = runtime();
    const sessions = new LoginSessions(async () => withoutHook);
    const status = await sessions.start('claude-code');
    expect(status.canExtend).toBe(false);
    expect(() => sessions.extend(status.id)).toThrow('login_extend_limit');
    await sessions.close();
  });
});
