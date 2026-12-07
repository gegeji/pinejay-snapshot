import { describe, expect, it } from 'vitest';

import { systemdUserBusEnvironment } from './systemd-user-bus.js';

const directory = (uid: number) => () => ({ isDirectory: () => true, uid });

describe('systemdUserBusEnvironment', () => {
  it('fills the runtime directory of a lingering user reached through sudo', () => {
    expect(systemdUserBusEnvironment({ HOME: '/data/nanoclaw' }, 993, directory(993))).toEqual({
      HOME: '/data/nanoclaw',
      XDG_RUNTIME_DIR: '/run/user/993',
    });
  });

  it('keeps a runtime directory the session already set', () => {
    const env = { XDG_RUNTIME_DIR: '/run/user/1000' };
    expect(systemdUserBusEnvironment(env, 993, directory(993))).toBe(env);
  });

  it('changes nothing without an owned /run/user directory', () => {
    const env = { HOME: '/Users/dev' };
    expect(systemdUserBusEnvironment(env, 501, () => undefined)).toBe(env);
    expect(systemdUserBusEnvironment(env, 993, directory(0))).toBe(env);
    expect(systemdUserBusEnvironment(env, 993, () => ({ isDirectory: () => false, uid: 993 }))).toBe(env);
    expect(systemdUserBusEnvironment(env, undefined, directory(993))).toBe(env);
  });
});
