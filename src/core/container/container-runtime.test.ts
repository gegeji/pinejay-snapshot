import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../shared/log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

vi.mock('../../shared/config.js', () => ({
  CREDENTIAL_PROXY_CONTAINER_HOST: undefined,
}));

const mockExecSync = vi.fn();
const mockExecFileSync = vi.fn();
const mockExecFile = vi.fn();
vi.mock('child_process', () => ({
  execSync: (...args: unknown[]) => mockExecSync(...args),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));

function stdoutOnce(stdout: string): void {
  mockExecFile.mockImplementationOnce(
    (
      _command: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => callback(null, stdout, ''),
  );
}

import {
  CONTAINER_RUNTIME_BIN,
  deleteRuntimeContainer,
  ensureContainerRuntimeRunning,
  getContainerHostGateway,
  getCredentialProxyContainerHost,
  hostGatewayArgs,
  forceKillBackingRuntime,
  isContainerNotFoundError,
  killRuntimeContainer,
  listBackingRuntimePids,
  listCreationWrapperPids,
  listNanoclawRuntimeContainerNames,
  listRunningNanoclawContainers,
  listRuntimeContainerNamesForInstall,
  parseOwnedDockerInspect,
  readonlyMountArgs,
  resolveCredentialProxyBindHost,
  stopContainer,
  stopContainersUsingSessionPath,
  tryStopContainer,
  writableMountArgs,
} from './container-runtime.js';
import { log } from '../../shared/log.js';

const INSTALL_ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}
function restorePlatform(): void {
  if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.CREDENTIAL_PROXY_CONTAINER_HOST;
});

afterEach(() => {
  restorePlatform();
});

describe('mount helpers', () => {
  it('renders readonly bind mounts with the apple-container --mount syntax', () => {
    expect(readonlyMountArgs('/host', '/container')).toEqual([
      '--mount',
      'type=bind,source=/host,target=/container,readonly',
    ]);
  });

  it('renders writable bind mounts with the same --mount syntax', () => {
    expect(writableMountArgs('/host', '/container')).toEqual(['--mount', 'type=bind,source=/host,target=/container']);
  });
});

describe('hostGatewayArgs', () => {
  it('returns the host-gateway shim for Linux Docker', () => {
    setPlatform('linux');
    expect(hostGatewayArgs()).toEqual(['--add-host=host.docker.internal:host-gateway']);
  });

  it('returns no args on macOS — gateway is resolved dynamically', () => {
    setPlatform('darwin');
    expect(hostGatewayArgs()).toEqual([]);
  });
});

describe('getCredentialProxyContainerHost', () => {
  it('treats live detection as authoritative on macOS, ignoring a divergent pinned literal', () => {
    setPlatform('darwin');
    process.env.CREDENTIAL_PROXY_CONTAINER_HOST = '192.0.2.14';
    mockExecSync.mockReturnValueOnce(JSON.stringify([{ id: 'default', status: { ipv4Gateway: '192.0.2.10' } }]));
    expect(getCredentialProxyContainerHost()).toBe('192.0.2.10');
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('diverges from the live Apple Container gateway'),
      expect.objectContaining({ pinned: '192.0.2.14', detected: '192.0.2.10' }),
    );
  });

  it('does not warn when the pinned literal matches the detected gateway on macOS', () => {
    setPlatform('darwin');
    process.env.CREDENTIAL_PROXY_CONTAINER_HOST = '192.0.2.10';
    mockExecSync.mockReturnValueOnce(JSON.stringify([{ id: 'default', status: { ipv4Gateway: '192.0.2.10' } }]));
    expect(getCredentialProxyContainerHost()).toBe('192.0.2.10');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('queries the apple-container default network gateway on macOS', () => {
    setPlatform('darwin');
    mockExecSync.mockReturnValueOnce(JSON.stringify([{ id: 'default', status: { ipv4Gateway: '192.0.2.10' } }]));
    expect(getCredentialProxyContainerHost()).toBe('192.0.2.10');
    expect(mockExecSync).toHaveBeenCalledWith(
      'container network ls --format json',
      expect.objectContaining({ encoding: 'utf-8' }),
    );
  });

  it('falls back to the pinned literal only when macOS detection fails', () => {
    setPlatform('darwin');
    process.env.CREDENTIAL_PROXY_CONTAINER_HOST = '192.0.2.14';
    mockExecSync.mockReturnValueOnce('[]');
    expect(getCredentialProxyContainerHost()).toBe('192.0.2.14');
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('detection failed'),
      expect.objectContaining({ pinned: '192.0.2.14' }),
    );
  });

  it('falls back to host.docker.internal on Linux Docker', () => {
    setPlatform('linux');
    expect(getCredentialProxyContainerHost()).toBe('host.docker.internal');
  });

  it('still honors an explicit override on Linux Docker', () => {
    setPlatform('linux');
    process.env.CREDENTIAL_PROXY_CONTAINER_HOST = '192.0.2.15';
    expect(getCredentialProxyContainerHost()).toBe('192.0.2.15');
  });
});

describe('resolveCredentialProxyBindHost', () => {
  it('returns the explicit value verbatim when set', () => {
    expect(resolveCredentialProxyBindHost('127.0.0.1')).toBe('127.0.0.1');
    expect(resolveCredentialProxyBindHost('0.0.0.0')).toBe('0.0.0.0');
    expect(resolveCredentialProxyBindHost('192.0.2.62')).toBe('192.0.2.62');
  });

  it('defaults to 0.0.0.0 when unset or empty', () => {
    expect(resolveCredentialProxyBindHost(undefined)).toBe('0.0.0.0');
    expect(resolveCredentialProxyBindHost('')).toBe('0.0.0.0');
  });
});

describe('getContainerHostGateway', () => {
  it('returns the docker0 bridge gateway on Linux without shelling out', () => {
    setPlatform('linux');
    expect(getContainerHostGateway()).toBe('172.17.0.1');
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('throws a helpful error when apple-container has no default network', () => {
    setPlatform('darwin');
    mockExecSync.mockReturnValueOnce('[]');
    expect(() => getContainerHostGateway()).toThrow(/Apple Container network gateway/);
  });
});

describe('stopContainer', () => {
  it('uses execFileSync so container names are never shell-evaluated', () => {
    stopContainer('nanoclaw-test-123');
    expect(mockExecFileSync).toHaveBeenCalledWith(CONTAINER_RUNTIME_BIN, ['stop', '-t', '1', 'nanoclaw-test-123'], {
      stdio: 'pipe',
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
  });

  it('rejects names with shell metacharacters before spawning', () => {
    expect(() => stopContainer('foo; rm -rf /')).toThrow('Invalid container name');
    expect(() => stopContainer('foo$(whoami)')).toThrow('Invalid container name');
    expect(() => stopContainer('foo`id`')).toThrow('Invalid container name');
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });
});

describe('strict install-owned runtime operations', () => {
  const installId = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';

  it('lists all Apple runtime objects and filters the JSON by the exact install-id label', () => {
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    mockExecFileSync.mockReturnValueOnce(
      JSON.stringify([
        {
          status: { state: 'running' },
          configuration: { id: 'nanoclaw-running', labels: { 'nanoclaw-install': installId } },
        },
        {
          status: { state: 'stopped' },
          configuration: { id: 'nanoclaw-stopped', labels: { 'nanoclaw-install': installId } },
        },
        {
          status: { state: 'running' },
          configuration: { id: 'nanoclaw-peer', labels: { 'nanoclaw-install': 'peer-install' } },
        },
        {
          status: { state: 'stopped' },
          configuration: { id: 'buildkit', labels: { 'com.apple.container.plugin': 'builder' } },
        },
      ]),
    );

    expect(listRuntimeContainerNamesForInstall(installId)).toEqual(['nanoclaw-running', 'nanoclaw-stopped']);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'container',
      ['list', '--all', '--format', 'json'],
      expect.objectContaining({ timeout: 5000, killSignal: 'SIGKILL' }),
    );
  });

  it('uses the same exact UUID and all-object view for asynchronous shutdown verification', async () => {
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    mockExecFile.mockImplementationOnce(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        callback(
          null,
          JSON.stringify([
            {
              configuration: { id: 'nanoclaw-owned', labels: { 'nanoclaw-install': installId } },
            },
            {
              configuration: {
                id: 'nanoclaw-peer',
                labels: { 'nanoclaw-install': '21be9cba-880c-4cae-9934-9452ed8f859d' },
              },
            },
          ]),
          '',
        );
      },
    );

    await expect(listNanoclawRuntimeContainerNames(installId, 1234)).resolves.toEqual(['nanoclaw-owned']);
    expect(mockExecFile).toHaveBeenCalledWith(
      'container',
      ['list', '--all', '--format', 'json'],
      expect.objectContaining({ timeout: 1234, killSignal: 'SIGKILL' }),
      expect.any(Function),
    );
  });

  it('lists only running containers carrying the exact installation UUID for the runtime board', async () => {
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    stdoutOnce(
      JSON.stringify([
        {
          status: { state: 'running' },
          configuration: { id: 'nanoclaw-owned', labels: { 'nanoclaw-install': installId } },
        },
        {
          status: { state: 'stopped' },
          configuration: { id: 'nanoclaw-stopped', labels: { 'nanoclaw-install': installId } },
        },
        {
          status: { state: 'running' },
          configuration: {
            id: 'nanoclaw-peer',
            labels: { 'nanoclaw-install': '21be9cba-880c-4cae-9934-9452ed8f859d' },
          },
        },
      ]),
    );

    await expect(listRunningNanoclawContainers(installId)).resolves.toEqual([{ name: 'nanoclaw-owned' }]);
  });

  it('rejects non-canonical installation labels before invoking the runtime', async () => {
    expect(() => listRuntimeContainerNamesForInstall('NanoClaw')).toThrow(/canonical lowercase UUID/);
    await expect(listNanoclawRuntimeContainerNames('NanoClaw')).rejects.toThrow(/canonical lowercase UUID/);
    await expect(listRunningNanoclawContainers('NanoClaw')).rejects.toThrow(/canonical lowercase UUID/);
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('uses Docker ps -a with the exact install label', () => {
    if (CONTAINER_RUNTIME_BIN !== 'docker') return;
    mockExecFileSync.mockReturnValueOnce('nanoclaw-b\nnanoclaw-a\n');

    expect(listRuntimeContainerNamesForInstall(installId)).toEqual(['nanoclaw-a', 'nanoclaw-b']);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'docker',
      ['ps', '-a', '--filter', `label=nanoclaw-install=${installId}`, '--format', '{{.Names}}'],
      expect.objectContaining({ timeout: 5000, killSignal: 'SIGKILL' }),
    );
  });

  it('throws on an unavailable or malformed runtime listing instead of returning an empty set', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw new Error('runtime unavailable');
    });
    expect(() => listRuntimeContainerNamesForInstall(installId)).toThrow('runtime unavailable');

    if (CONTAINER_RUNTIME_BIN === 'container') {
      mockExecFileSync.mockReturnValueOnce('{not-json');
      expect(() => listRuntimeContainerNamesForInstall(installId)).toThrow();
      mockExecFileSync.mockReturnValueOnce('{}');
      expect(() => listRuntimeContainerNamesForInstall(installId)).toThrow(/must be an array/);
      mockExecFileSync.mockReturnValueOnce(JSON.stringify([null]));
      expect(() => listRuntimeContainerNamesForInstall(installId)).toThrow(/row 0 must be an object/);
      mockExecFileSync.mockReturnValueOnce(JSON.stringify([{ status: { state: 'running' } }]));
      expect(() => listRuntimeContainerNamesForInstall(installId)).toThrow(/no configuration object/);
      mockExecFileSync.mockReturnValueOnce(
        JSON.stringify([{ configuration: { id: 'foreign', labels: { unrelated: 7 } } }]),
      );
      expect(() => listRuntimeContainerNamesForInstall(installId)).toThrow(/label unrelated must be a string/);
    }
  });

  it('fails closed when an asynchronous Apple row is malformed', async () => {
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    mockExecFile.mockImplementationOnce(
      (
        _command: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => callback(null, JSON.stringify([42]), ''),
    );

    await expect(listNanoclawRuntimeContainerNames(installId)).rejects.toThrow(/row 0 must be an object/);
  });

  it('fails closed when an owned running-state row has no usable status', async () => {
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    stdoutOnce(
      JSON.stringify([{ configuration: { id: 'nanoclaw-owned', labels: { 'nanoclaw-install': installId } } }]),
    );

    await expect(listRunningNanoclawContainers(installId)).rejects.toThrow(/has no usable status/);
  });

  it('uses shell-free bounded kill and delete commands for the selected runtime', () => {
    killRuntimeContainer('nanoclaw-owned');
    deleteRuntimeContainer('nanoclaw-owned');

    expect(mockExecFileSync).toHaveBeenNthCalledWith(
      1,
      CONTAINER_RUNTIME_BIN,
      ['kill', 'nanoclaw-owned'],
      expect.objectContaining({ timeout: 5000, killSignal: 'SIGKILL' }),
    );
    expect(mockExecFileSync).toHaveBeenNthCalledWith(
      2,
      CONTAINER_RUNTIME_BIN,
      CONTAINER_RUNTIME_BIN === 'container' ? ['delete', '--force', 'nanoclaw-owned'] : ['rm', '-f', 'nanoclaw-owned'],
      expect.objectContaining({ timeout: 5000, killSignal: 'SIGKILL' }),
    );
  });

  it('recognizes Apple Container notFound output without hiding other failures', () => {
    const missing = new Error('Command failed') as Error & { stderr: Buffer };
    missing.stderr = Buffer.from('internalError (cause: notFound: container with ID nanoclaw-a not found)');
    expect(isContainerNotFoundError(missing)).toBe(true);
    expect(isContainerNotFoundError(new Error('permission denied'))).toBe(false);
  });

  it('distinguishes pgrep no-match from an inability to inspect the backing runtime', () => {
    if (CONTAINER_RUNTIME_BIN !== 'container') {
      expect(listBackingRuntimePids('nanoclaw-owned')).toEqual([]);
      return;
    }

    mockExecFileSync.mockReturnValueOnce(Buffer.from('42\n17\n42\n'));
    expect(listBackingRuntimePids('nanoclaw-owned')).toEqual([17, 42]);

    const noMatch = Object.assign(new Error('pgrep exited 1'), { status: 1 });
    mockExecFileSync.mockImplementationOnce(() => {
      throw noMatch;
    });
    expect(listBackingRuntimePids('nanoclaw-owned')).toEqual([]);

    const unavailable = Object.assign(new Error('pgrep unavailable'), { status: 2 });
    mockExecFileSync.mockImplementationOnce(() => {
      throw unavailable;
    });
    expect(() => listBackingRuntimePids('nanoclaw-owned')).toThrow('pgrep unavailable');
  });
});

describe('listCreationWrapperPids', () => {
  it('matches a run wrapper by its exact --name argument on either runtime', () => {
    mockExecFileSync.mockReturnValueOnce(Buffer.from('77\n'));
    expect(listCreationWrapperPids('nc-a.b')).toEqual([77]);
    expect(mockExecFileSync).toHaveBeenLastCalledWith(
      'pgrep',
      ['-f', '--', '--name[[:space:]]+nc-a\\.b([[:space:]]|$)'],
      expect.objectContaining({ killSignal: 'SIGKILL' }),
    );

    mockExecFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('pgrep exited 1'), { status: 1 });
    });
    expect(listCreationWrapperPids('nc-a.b')).toEqual([]);

    mockExecFileSync.mockImplementationOnce(() => {
      throw Object.assign(new Error('pgrep unavailable'), { status: 2 });
    });
    expect(() => listCreationWrapperPids('nc-a.b')).toThrow('pgrep unavailable');
  });
});

describe('tryStopContainer', () => {
  it('reports a clean stop as not-already-stopped with no error', () => {
    mockExecFileSync.mockReturnValueOnce(Buffer.from(''));
    expect(tryStopContainer('nanoclaw-a')).toEqual({ alreadyStopped: false, err: null });
  });

  it('classifies "no such container" in stderr as already-stopped, not a failure', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      const err = new Error('Command failed') as Error & { stderr?: Buffer };
      err.stderr = Buffer.from('Error: no such container: nanoclaw-a');
      throw err;
    });
    expect(tryStopContainer('nanoclaw-a')).toEqual({ alreadyStopped: true, err: null });
  });

  it('classifies "no such container" carried only in the error message the same way', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      throw new Error('no such container: nanoclaw-a');
    });
    expect(tryStopContainer('nanoclaw-a')).toEqual({ alreadyStopped: true, err: null });
  });

  it('surfaces every other failure as a real error, not already-stopped', () => {
    mockExecFileSync.mockImplementationOnce(() => {
      const err = new Error('Command failed') as Error & { stderr?: Buffer };
      err.stderr = Buffer.from('Error: control plane wedged');
      throw err;
    });
    const result = tryStopContainer('nanoclaw-a');
    expect(result.alreadyStopped).toBe(false);
    expect(result.err).toBeInstanceOf(Error);
    expect(result.err?.message).toBe('Command failed');
  });
});

describe('forceKillBackingRuntime', () => {
  const isApple = CONTAINER_RUNTIME_BIN === 'container';

  it('is a no-op on Docker (no per-container host-side helper to kill)', () => {
    if (isApple) return;
    expect(forceKillBackingRuntime('nanoclaw-x')).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('SIGKILLs every backing container-runtime-linux pid matched by --uuid', () => {
    if (!isApple) return;
    mockExecFileSync.mockReturnValueOnce(Buffer.from('35884\n40021\n'));
    const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);
    const result = forceKillBackingRuntime('nanoclaw-v2-feed_intel-1');
    expect(mockExecFileSync).toHaveBeenCalledWith(
      'pgrep',
      ['-f', 'container-runtime-linux.*--uuid[[:space:]]+nanoclaw-v2-feed_intel-1([[:space:]]|$)'],
      { stdio: 'pipe', timeout: 3000 },
    );
    expect(killSpy).toHaveBeenCalledWith(35884, 'SIGKILL');
    expect(killSpy).toHaveBeenCalledWith(40021, 'SIGKILL');
    expect(result).toBe(true);
    killSpy.mockRestore();
  });

  it('rejects shell-metachar names before spawning pgrep', () => {
    if (!isApple) return;
    expect(forceKillBackingRuntime('foo; rm -rf /')).toBe(false);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('returns false when pgrep matches nothing (exit 1 throws)', () => {
    if (!isApple) return;
    mockExecFileSync.mockImplementationOnce(() => {
      throw new Error('Command failed: pgrep');
    });
    expect(forceKillBackingRuntime('nanoclaw-none')).toBe(false);
  });
});

describe('ensureContainerRuntimeRunning', () => {
  it('uses `system status` and starts the runtime on macOS when offline', () => {
    setPlatform('darwin');
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    mockExecSync
      .mockImplementationOnce(() => {
        throw new Error('apiserver not running');
      })
      .mockReturnValueOnce('');

    ensureContainerRuntimeRunning();

    expect(mockExecSync).toHaveBeenNthCalledWith(1, 'container system status', expect.anything());
    expect(mockExecSync).toHaveBeenNthCalledWith(2, 'container system start', expect.anything());
    expect(log.info).toHaveBeenCalledWith('Container runtime started');
  });

  it('throws after a docker info failure with no auto-start path on Linux', () => {
    setPlatform('linux');
    if (CONTAINER_RUNTIME_BIN !== 'docker') return;
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('Cannot connect to the Docker daemon');
    });
    expect(() => ensureContainerRuntimeRunning()).toThrow('Container runtime is required but failed to start');
  });
});

describe('stopContainersUsingSessionPath', () => {
  it('stops only running Apple containers whose /workspace mount is the same session directory', () => {
    setPlatform('darwin');
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    mockExecSync.mockReturnValueOnce(
      JSON.stringify([
        {
          status: { state: 'running' },
          configuration: {
            id: 'nanoclaw-v2-qa2_agent-old',
            labels: { 'nanoclaw-install': INSTALL_ID },
            mounts: [{ source: '/repo/data/v2-sessions/qa2_agent/sess-a', destination: '/workspace' }],
          },
        },
        {
          status: { state: 'running' },
          configuration: {
            id: 'nanoclaw-v2-qa2_agent-other-session',
            labels: { 'nanoclaw-install': INSTALL_ID },
            mounts: [{ source: '/repo/data/v2-sessions/qa2_agent/sess-b', destination: '/workspace' }],
          },
        },
        {
          status: { state: 'stopped' },
          configuration: {
            id: 'nanoclaw-v2-qa2_agent-stopped',
            labels: { 'nanoclaw-install': INSTALL_ID },
            mounts: [{ source: '/repo/data/v2-sessions/qa2_agent/sess-a', destination: '/workspace' }],
          },
        },
        {
          status: { state: 'running' },
          configuration: {
            id: 'nanoclaw-v2-peer-same-session',
            labels: { 'nanoclaw-install': '21be9cba-880c-4cae-9934-9452ed8f859d' },
            mounts: [{ source: '/repo/data/v2-sessions/qa2_agent/sess-a', destination: '/workspace' }],
          },
        },
      ]),
    );

    const stopped = stopContainersUsingSessionPath('/repo/data/v2-sessions/qa2_agent/sess-a', INSTALL_ID);

    expect(stopped).toEqual(['nanoclaw-v2-qa2_agent-old']);
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(mockExecFileSync).toHaveBeenCalledWith(
      CONTAINER_RUNTIME_BIN,
      ['stop', '-t', '1', 'nanoclaw-v2-qa2_agent-old'],
      { stdio: 'pipe', timeout: 5000, killSignal: 'SIGKILL' },
    );
  });

  it('bounds the `container ls` listing call with a timeout, matching stopContainer', () => {
    setPlatform('darwin');
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    mockExecSync.mockReturnValueOnce('[]');

    stopContainersUsingSessionPath('/repo/data/v2-sessions/qa2_agent/sess-a', INSTALL_ID);

    expect(mockExecSync).toHaveBeenCalledWith(
      `${CONTAINER_RUNTIME_BIN} list --all --format json`,
      expect.objectContaining({ timeout: 5000, killSignal: 'SIGKILL' }),
    );
  });

  it.each([
    {
      description: 'misses mounts for a running owned row',
      row: {
        status: { state: 'running' },
        configuration: {
          id: 'nanoclaw-owned-missing-mounts',
          labels: { 'nanoclaw-install': INSTALL_ID },
        },
      },
    },
    {
      description: 'reports an unknown state for a row using this session',
      row: {
        status: { state: 'unknown' },
        configuration: {
          id: 'nanoclaw-owned-unknown',
          labels: { 'nanoclaw-install': INSTALL_ID },
          mounts: [{ source: '/repo/data/v2-sessions/qa2_agent/sess-a', destination: '/workspace' }],
        },
      },
    },
    {
      description: 'reports a state outside Apple Container RuntimeStatus',
      row: {
        status: { state: 'runing' },
        configuration: {
          id: 'nanoclaw-owned-invalid-state',
          labels: { 'nanoclaw-install': INSTALL_ID },
          mounts: [{ source: '/repo/data/v2-sessions/qa2_agent/sess-a', destination: '/workspace' }],
        },
      },
    },
  ])('refuses a new session writer when the runtime $description', ({ row }) => {
    setPlatform('darwin');
    if (CONTAINER_RUNTIME_BIN !== 'container') return;
    mockExecSync.mockReturnValueOnce(JSON.stringify([row]));

    expect(() => stopContainersUsingSessionPath('/repo/data/v2-sessions/qa2_agent/sess-a', INSTALL_ID)).toThrow(
      /cleanup was not proved/,
    );
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });
});

describe('parseOwnedDockerInspect', () => {
  const name = 'nanoclaw-owned-docker';
  const valid = {
    Name: `/${name}`,
    Config: { Labels: { 'nanoclaw-install': INSTALL_ID } },
    State: { Running: true },
    Mounts: [{ Source: '/repo/session', Destination: '/workspace' }],
  };

  it('returns only a single exact-label container with fully readable mounts', () => {
    expect(parseOwnedDockerInspect(JSON.stringify([valid]), name, INSTALL_ID)).toEqual({
      running: true,
      mounts: [{ source: '/repo/session', destination: '/workspace' }],
    });
  });

  it.each([
    ['an empty result', []],
    ['a row without mounts', [{ ...valid, Mounts: undefined }]],
    ['a row without the exact label', [{ ...valid, Config: { Labels: {} } }]],
    ['a row for another name', [{ ...valid, Name: '/another-container' }]],
    ['a mount without Source', [{ ...valid, Mounts: [{ Destination: '/workspace' }] }]],
  ])('rejects %s instead of treating it as another session', (_description, rows) => {
    expect(() => parseOwnedDockerInspect(JSON.stringify(rows), name, INSTALL_ID)).toThrow();
  });
});
