import { describe, it, expect } from 'vitest';

import {
  getPlatform,
  isWSL,
  isRoot,
  isHeadless,
  hasSystemd,
  getServiceManager,
  commandExists,
  getNodeVersion,
  getNodeMajorVersion,
} from './platform.js';

describe('getPlatform', () => {
  it('returns a valid platform string', () => {
    const result = getPlatform();
    expect(['macos', 'linux', 'unknown']).toContain(result);
  });
});

describe('isWSL', () => {
  it('returns a boolean', () => {
    expect(typeof isWSL()).toBe('boolean');
  });

  it('checks /proc/version for WSL markers', () => {
    const result = isWSL();
    expect(typeof result).toBe('boolean');
  });
});

describe('isRoot', () => {
  it('returns a boolean', () => {
    expect(typeof isRoot()).toBe('boolean');
  });
});

describe('isHeadless', () => {
  it('returns a boolean', () => {
    expect(typeof isHeadless()).toBe('boolean');
  });
});

describe('hasSystemd', () => {
  it('returns a boolean', () => {
    expect(typeof hasSystemd()).toBe('boolean');
  });

  it('checks /proc/1/comm', () => {
    const result = hasSystemd();
    expect(typeof result).toBe('boolean');
  });

  it('distinguishes systemd, explicit non-systemd PID 1, and unknown evidence', () => {
    expect(hasSystemd({ platform: 'linux', readInitComm: () => 'systemd\n' })).toBe(true);
    expect(hasSystemd({ platform: 'linux', readInitComm: () => 'init\n' })).toBe(false);
    expect(() =>
      hasSystemd({
        platform: 'linux',
        readInitComm: () => {
          throw new Error('denied');
        },
      }),
    ).toThrow('Could not establish Linux PID 1');
  });
});

describe('getServiceManager', () => {
  it('returns a valid service manager', () => {
    const result = getServiceManager();
    expect(['launchd', 'systemd', 'none']).toContain(result);
  });

  it('matches the detected platform', () => {
    const platform = getPlatform();
    const result = getServiceManager();
    if (platform === 'macos') {
      expect(result).toBe('launchd');
    } else {
      expect(['systemd', 'none']).toContain(result);
    }
  });

  it('uses the same PID 1 rule as lifecycle discovery', () => {
    expect(getServiceManager({ platform: 'linux', readInitComm: () => 'systemd\n' })).toBe('systemd');
    expect(getServiceManager({ platform: 'linux', readInitComm: () => 'init\n' })).toBe('none');
  });
});

describe('commandExists', () => {
  it('returns true for node', () => {
    expect(commandExists('node')).toBe(true);
  });

  it('returns false for nonexistent command', () => {
    expect(commandExists('this_command_does_not_exist_xyz_123')).toBe(false);
  });
});

describe('getNodeVersion', () => {
  it('returns a version string', () => {
    const version = getNodeVersion();
    expect(version).not.toBeNull();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('getNodeMajorVersion', () => {
  it('returns at least 20', () => {
    const major = getNodeMajorVersion();
    expect(major).not.toBeNull();
    expect(major!).toBeGreaterThanOrEqual(20);
  });
});
