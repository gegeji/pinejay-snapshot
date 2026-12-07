import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSpawnSync = vi.fn();
vi.mock('child_process', () => ({
  spawnSync: (...args: unknown[]) => mockSpawnSync(...args),
  execSync: vi.fn(),
}));

import { runtimeStatus } from './container.js';
import { CONTAINER_RUNTIME_BIN } from '../src/core/container/container-runtime.js';

describe('runtimeStatus', () => {
  const isApple = CONTAINER_RUNTIME_BIN === 'container';

  beforeEach(() => {
    mockSpawnSync.mockReset();
  });

  it('probes with `system status` on Apple Container and `info` on Docker', () => {
    mockSpawnSync.mockReturnValue({ status: 0, stdout: '', stderr: '' });
    runtimeStatus();
    expect(mockSpawnSync).toHaveBeenCalledWith(CONTAINER_RUNTIME_BIN, isApple ? ['system', 'status'] : ['info'], {
      encoding: 'utf-8',
    });
  });

  it('reports ok when the probe exits 0', () => {
    mockSpawnSync.mockReturnValue({ status: 0, stdout: 'ok', stderr: '' });
    expect(runtimeStatus()).toBe('ok');
  });

  it('reports no-permission on a permission-denied error, case-insensitively', () => {
    mockSpawnSync.mockReturnValue({ status: 1, stdout: '', stderr: 'Permission Denied talking to socket' });
    expect(runtimeStatus()).toBe('no-permission');
  });

  it('reports no-daemon when Docker daemon is not reachable', () => {
    mockSpawnSync.mockReturnValue({
      status: 1,
      stdout: '',
      stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
    });
    expect(runtimeStatus()).toBe('no-daemon');
  });

  it('reports no-daemon when Apple Container apiserver is offline', () => {
    mockSpawnSync.mockReturnValue({ status: 1, stdout: '', stderr: 'apiserver is not running' });
    expect(runtimeStatus()).toBe('no-daemon');
  });

  it('reports no-daemon on a missing socket file', () => {
    mockSpawnSync.mockReturnValue({ status: 1, stdout: '', stderr: 'no such file or directory' });
    expect(runtimeStatus()).toBe('no-daemon');
  });

  it('falls back to other for an unrecognized failure', () => {
    mockSpawnSync.mockReturnValue({ status: 1, stdout: '', stderr: 'something unexpected happened' });
    expect(runtimeStatus()).toBe('other');
  });

  it('checks both stdout and stderr for the classification patterns', () => {
    mockSpawnSync.mockReturnValue({ status: 1, stdout: 'apiserver is not running', stderr: '' });
    expect(runtimeStatus()).toBe('no-daemon');
  });
});
