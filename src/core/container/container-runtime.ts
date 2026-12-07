import { execSync, execFileSync } from 'child_process';
import os from 'os';

import { CREDENTIAL_PROXY_CONTAINER_HOST } from '../../shared/config.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { isCanonicalInstallId } from '../../shared/installation/install-id.js';
import { log } from '../../shared/log.js';

export const CONTAINER_RUNTIME_BIN: string = os.platform() === 'darwin' ? 'container' : 'docker';

interface AsyncExecFileOptions {
  timeout: number;
  killSignal: NodeJS.Signals;
  maxBuffer: number;
}

async function execFileAsync(
  command: string,
  args: string[],
  options: AsyncExecFileOptions,
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  const { execFile } = await import('child_process');
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (err, stdout, stderr) => {
      if (err) {
        Object.assign(err, { stdout, stderr });
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function validateContainerName(name: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) {
    throw new Error(`Invalid container name: ${name}`);
  }
}

function validateInstallId(installId: string): void {
  if (!isCanonicalInstallId(installId)) {
    throw new Error(`Install id must be a canonical lowercase UUID: ${installId}`);
  }
}

function backingRuntimePattern(name: string): string {
  validateContainerName(name);
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `container-runtime-linux.*--uuid[[:space:]]+${escapedName}([[:space:]]|$)`;
}

export function isContainerNotFoundError(err: unknown): boolean {
  const candidate = err as { stderr?: Buffer | string; message?: string };
  const stderr = Buffer.isBuffer(candidate?.stderr)
    ? candidate.stderr.toString()
    : typeof candidate?.stderr === 'string'
      ? candidate.stderr
      : '';
  const message = typeof candidate?.message === 'string' ? candidate.message : '';
  const combined = `${stderr}\n${message}`;
  return /no such container/i.test(combined) || /notFound:.*container.*not found/is.test(combined);
}

function boundedCommandTimeout(timeoutMs: number, maximumMs: number, label: string): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${label} timeout must be a positive finite number: ${timeoutMs}`);
  }
  return Math.min(maximumMs, Math.max(1, Math.floor(timeoutMs)));
}

export function getContainerHostGateway(): string {
  if (os.platform() !== 'darwin') return '172.17.0.1';

  try {
    const output = execSync('container network ls --format json', {
      encoding: 'utf-8',
      timeout: 5000,
    });
    const networks: { id: string; status?: { ipv4Gateway?: string } }[] = JSON.parse(output);
    const defaultNet = networks.find((n) => n.id === 'default');
    if (defaultNet?.status?.ipv4Gateway) {
      log.debug('Detected Apple Container network gateway', { ip: defaultNet.status.ipv4Gateway });
      return defaultNet.status.ipv4Gateway;
    }
  } catch {}

  throw new Error(
    'Cannot detect Apple Container network gateway. ' +
      'Ensure Apple Container is running (container system start) or set ' +
      'CREDENTIAL_PROXY_CONTAINER_HOST manually.',
  );
}

export function hostGatewayArgs(): string[] {
  if (os.platform() === 'linux') {
    return ['--add-host=host.docker.internal:host-gateway'];
  }
  return [];
}

export function getCredentialProxyContainerHost(): string {
  const explicit = process.env.CREDENTIAL_PROXY_CONTAINER_HOST || CREDENTIAL_PROXY_CONTAINER_HOST;

  if (os.platform() === 'darwin') {
    try {
      const detected = getContainerHostGateway();
      if (explicit && explicit !== detected) {
        log.warn(
          'CREDENTIAL_PROXY_CONTAINER_HOST diverges from the live Apple Container gateway — ignoring the pinned value and using detection (the literal is a detection-failure fallback only)',
          { pinned: explicit, detected },
        );
      }
      return detected;
    } catch (err) {
      if (explicit) {
        log.warn('Apple Container gateway detection failed — falling back to pinned CREDENTIAL_PROXY_CONTAINER_HOST', {
          pinned: explicit,
          error: err instanceof Error ? err.message : String(err),
        });
        return explicit;
      }
      throw err;
    }
  }

  return explicit || 'host.docker.internal';
}

export function resolveCredentialProxyBindHost(explicit: string | undefined): string {
  return explicit && explicit.length > 0 ? explicit : '0.0.0.0';
}

export function hostUserArgs(
  uid: number | undefined = process.getuid?.(),
  gid: number | undefined = process.getgid?.(),
): string[] {
  if (uid == null || uid === 0 || uid === 1000) return [];
  return ['--user', `${uid}:${gid}`, '-e', 'HOME=/home/node'];
}

export function writableMountArgs(hostPath: string, containerPath: string): string[] {
  return ['--mount', `type=bind,source=${hostPath},target=${containerPath}`];
}

export function readonlyMountArgs(hostPath: string, containerPath: string): string[] {
  return ['--mount', `type=bind,source=${hostPath},target=${containerPath},readonly`];
}

export function stopContainer(name: string, timeoutMs = 5000): void {
  validateContainerName(name);
  execFileSync(CONTAINER_RUNTIME_BIN, ['stop', '-t', '1', name], {
    stdio: 'pipe',
    timeout: boundedCommandTimeout(timeoutMs, 5000, 'Container stop'),
    killSignal: 'SIGKILL',
  });
}

export async function stopContainerAsync(name: string, timeoutMs = 5000): Promise<void> {
  validateContainerName(name);
  await execFileAsync(CONTAINER_RUNTIME_BIN, ['stop', '-t', '1', name], {
    timeout: boundedCommandTimeout(timeoutMs, 5000, 'Container stop'),
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
  });
}

export function killRuntimeContainer(name: string, timeoutMs = 5000): void {
  validateContainerName(name);
  execFileSync(CONTAINER_RUNTIME_BIN, ['kill', name], {
    stdio: 'pipe',
    timeout: boundedCommandTimeout(timeoutMs, 5000, 'Container kill'),
    killSignal: 'SIGKILL',
  });
}

export function deleteRuntimeContainer(name: string, timeoutMs = 5000): void {
  validateContainerName(name);
  const args = CONTAINER_RUNTIME_BIN === 'container' ? ['delete', '--force', name] : ['rm', '-f', name];
  execFileSync(CONTAINER_RUNTIME_BIN, args, {
    stdio: 'pipe',
    timeout: boundedCommandTimeout(timeoutMs, 5000, 'Container delete'),
    killSignal: 'SIGKILL',
  });
}

/**
 * Return every runtime object carrying one installation's stable UUID label.
 *
 * Apple Container has no label filter and its default list omits stopped
 * objects, so the `--all` flag and local JSON filtering are both required.
 * Docker can apply the same exact label in the daemon-side `ps -a` query.
 * Listing and parse failures intentionally throw: absence cannot be inferred
 * from an unavailable control plane.
 */
export function listRuntimeContainerNamesForInstall(installId: string, timeoutMs = 5000): string[] {
  validateInstallId(installId);
  const timeout = boundedCommandTimeout(timeoutMs, 5000, 'Container list');
  const label = `nanoclaw-install=${installId}`;
  if (CONTAINER_RUNTIME_BIN === 'container') {
    const output = execFileSync(CONTAINER_RUNTIME_BIN, ['list', '--all', '--format', 'json'], {
      stdio: 'pipe',
      encoding: 'utf-8',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    const rows = parseAppleContainerList(output);
    const names: string[] = [];
    for (const row of rows) {
      if (row.configuration.labels?.['nanoclaw-install'] !== installId) continue;
      names.push(row.configuration.id);
    }
    return [...new Set(names)].sort();
  }

  const output = execFileSync(
    CONTAINER_RUNTIME_BIN,
    ['ps', '-a', '--filter', `label=${label}`, '--format', '{{.Names}}'],
    {
      stdio: 'pipe',
      encoding: 'utf-8',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
    },
  );
  const names = output.trim().split('\n').filter(Boolean);
  for (const name of names) validateContainerName(name);
  return [...new Set(names)].sort();
}

function listPidsMatching(pattern: string, timeoutMs: number, label: string, name: string): number[] {
  let output: Buffer;
  try {
    // `--` ends option parsing: a pattern that starts with `--name` is
    // otherwise rejected as an unknown option by both macOS and procps pgrep.
    output = execFileSync('pgrep', ['-f', '--', pattern], {
      stdio: 'pipe',
      timeout: boundedCommandTimeout(timeoutMs, 3000, label),
      killSignal: 'SIGKILL',
    });
  } catch (err) {
    if ((err as { status?: unknown }).status === 1) return [];
    throw err;
  }
  const pids = output
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => Number(line));
  if (pids.some((pid) => !Number.isInteger(pid) || pid <= 1)) {
    throw new Error(`${label} returned an invalid PID for ${name}`);
  }
  return [...new Set(pids)].sort((a, b) => a - b);
}

export function listBackingRuntimePids(name: string, timeoutMs = 3000): number[] {
  validateContainerName(name);
  if (CONTAINER_RUNTIME_BIN !== 'container') return [];
  return listPidsMatching(backingRuntimePattern(name), timeoutMs, 'Backing-runtime lookup', name);
}

export function listCreationWrapperPids(name: string, timeoutMs = 3000): number[] {
  validateContainerName(name);
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return listPidsMatching(
    `--name[[:space:]]+${escapedName}([[:space:]]|$)`,
    timeoutMs,
    'Creation-wrapper lookup',
    name,
  );
}

/**
 * Last-resort teardown for a container whose `container stop`/`kill`/`rm` all
 * hang. Returns true if it signalled at least one backing process.
 *
 * Apple Container's control plane can stop answering every command for a
 * container wedged at the guest vminitd level. Only SIGKILL of the host-side
 * backing process tears it down:
 *   container-runtime-linux start ... --uuid <containerName>
 * Apple Container reparents that process to launchd (PPID 1), so it is not a
 * child of `container run` and killing the run process leaves the container
 * alive.
 *
 * Apple Container only; a no-op on Docker, which has no such per-container
 * host-side helper.
 */
export function forceKillBackingRuntime(name: string, timeoutMs = 3000): boolean {
  if (CONTAINER_RUNTIME_BIN !== 'container') return false;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) return false;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
  try {
    const out = execFileSync('pgrep', ['-f', backingRuntimePattern(name)], {
      stdio: 'pipe',
      timeout: Math.min(3000, Math.max(1, Math.floor(timeoutMs))),
    })
      .toString()
      .trim();
    if (!out) return false;
    let killed = false;
    for (const line of out.split('\n')) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 1) {
        try {
          process.kill(pid, 'SIGKILL');
          killed = true;
        } catch {}
      }
    }
    return killed;
  } catch {
    return false;
  }
}

export async function forceKillBackingRuntimeAsync(name: string, timeoutMs = 3000): Promise<boolean> {
  if (CONTAINER_RUNTIME_BIN !== 'container') return false;
  try {
    validateContainerName(name);
  } catch {
    return false;
  }

  let stdout: string | Buffer;
  try {
    const result = await execFileAsync('pgrep', ['-f', backingRuntimePattern(name)], {
      timeout: boundedCommandTimeout(timeoutMs, 3000, 'Backing-runtime lookup'),
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch {
    return false;
  }

  const output = Buffer.isBuffer(stdout) ? stdout.toString() : stdout;
  let killed = false;
  for (const line of output.trim().split('\n')) {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      process.kill(pid, 'SIGKILL');
      killed = true;
    } catch {}
  }
  return killed;
}

export interface StopAttempt {
  alreadyStopped: boolean;
  err: Error | null;
}

export function tryStopContainer(name: string): StopAttempt {
  try {
    stopContainer(name);
    return { alreadyStopped: false, err: null };
  } catch (err) {
    if (isContainerNotFoundError(err)) {
      return { alreadyStopped: true, err: null };
    }
    return { alreadyStopped: false, err: err instanceof Error ? err : new Error(String(err)) };
  }
}

export function ensureContainerRuntimeRunning(): void {
  const isApple = CONTAINER_RUNTIME_BIN === 'container';
  const statusCmd = isApple ? `${CONTAINER_RUNTIME_BIN} system status` : `${CONTAINER_RUNTIME_BIN} info`;
  const startCmd = isApple ? `${CONTAINER_RUNTIME_BIN} system start` : null;
  try {
    execSync(statusCmd, { stdio: 'pipe', timeout: 10000 });
    log.debug('Container runtime already running');
    return;
  } catch (err) {
    if (!startCmd) {
      log.error('Failed to reach container runtime', { err });
      printRuntimeFatal();
      throw new Error('Container runtime is required but failed to start', { cause: err });
    }
    log.info('Starting container runtime');
    try {
      execSync(startCmd, { stdio: 'pipe', timeout: 30000 });
      log.info('Container runtime started');
    } catch (startErr) {
      log.error('Failed to start container runtime', { err: startErr });
      printRuntimeFatal();
      throw new Error('Container runtime is required but failed to start', { cause: startErr });
    }
  }
}

function printRuntimeFatal(): void {
  const isApple = CONTAINER_RUNTIME_BIN === 'container';
  console.error('\n╔════════════════════════════════════════════════════════════════╗');
  console.error('║  FATAL: Container runtime failed to start                      ║');
  console.error('║                                                                ║');
  console.error('║  Agents cannot run without a container runtime. To fix:        ║');
  if (isApple) {
    console.error('║  1. Ensure Apple Container is installed                        ║');
    console.error('║  2. Run: container system start                                ║');
  } else {
    console.error('║  1. Ensure Docker is installed and running                     ║');
    console.error('║  2. Run: docker info                                           ║');
  }
  console.error('║  3. Restart NanoClaw                                           ║');
  console.error('╚════════════════════════════════════════════════════════════════╝\n');
}

// Apple Container `container ls --format json` returns `status` as an object
// ({ state: 'running', networks, startedDate }), not a bare string.
type RuntimeContainerState = 'unknown' | 'stopped' | 'running' | 'stopping';
type RuntimeContainerStatus = RuntimeContainerState | { state?: RuntimeContainerState } | undefined;

const APPLE_CONTAINER_STATES = new Set<RuntimeContainerState>(['unknown', 'stopped', 'running', 'stopping']);

function parseAppleContainerState(value: unknown, description: string): RuntimeContainerState {
  if (typeof value !== 'string' || !APPLE_CONTAINER_STATES.has(value as RuntimeContainerState)) {
    throw new Error(`${description} must be one of unknown, stopped, running, stopping`);
  }
  return value as RuntimeContainerState;
}

type RuntimeListContainer = {
  status?: RuntimeContainerStatus;
  configuration: {
    id: string;
    labels?: Record<string, string>;
    mounts?: Array<{ source?: string; destination?: string }>;
  };
};

function parseAppleContainerList(output: string): RuntimeListContainer[] {
  const parsed: unknown = JSON.parse(output || '[]');
  if (!Array.isArray(parsed)) throw new Error('Apple Container list JSON must be an array');

  return parsed.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Apple Container list row ${index} must be an object`);
    }
    const row = value as Record<string, unknown>;
    const configuration = row.configuration;
    if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
      throw new Error(`Apple Container list row ${index} has no configuration object`);
    }
    const config = configuration as Record<string, unknown>;
    if (typeof config.id !== 'string') {
      throw new Error(`Apple Container list row ${index} has no string id`);
    }
    validateContainerName(config.id);

    let labels: Record<string, string> | undefined;
    if (config.labels !== undefined && config.labels !== null) {
      if (typeof config.labels !== 'object' || Array.isArray(config.labels)) {
        throw new Error(`Apple Container list row ${index} labels must be an object`);
      }
      labels = {};
      for (const [key, labelValue] of Object.entries(config.labels as Record<string, unknown>)) {
        if (typeof labelValue !== 'string') {
          throw new Error(`Apple Container list row ${index} label ${key} must be a string`);
        }
        labels[key] = labelValue;
      }
    }

    let mounts: Array<{ source?: string; destination?: string }> | undefined;
    if (config.mounts !== undefined && config.mounts !== null) {
      if (!Array.isArray(config.mounts)) throw new Error(`Apple Container list row ${index} mounts must be an array`);
      mounts = config.mounts.map((mount, mountIndex) => {
        if (!mount || typeof mount !== 'object' || Array.isArray(mount)) {
          throw new Error(`Apple Container list row ${index} mount ${mountIndex} must be an object`);
        }
        const candidate = mount as Record<string, unknown>;
        if (candidate.source !== undefined && typeof candidate.source !== 'string') {
          throw new Error(`Apple Container list row ${index} mount ${mountIndex} source must be a string`);
        }
        if (candidate.destination !== undefined && typeof candidate.destination !== 'string') {
          throw new Error(`Apple Container list row ${index} mount ${mountIndex} destination must be a string`);
        }
        return {
          ...(candidate.source === undefined ? {} : { source: candidate.source as string }),
          ...(candidate.destination === undefined ? {} : { destination: candidate.destination as string }),
        };
      });
    }

    let status: RuntimeContainerStatus;
    if (row.status === undefined) {
      status = undefined;
    } else if (typeof row.status === 'string') {
      status = parseAppleContainerState(row.status, `Apple Container list row ${index} status`);
    } else if (row.status && typeof row.status === 'object' && !Array.isArray(row.status)) {
      const state = (row.status as Record<string, unknown>).state;
      status =
        state === undefined
          ? {}
          : { state: parseAppleContainerState(state, `Apple Container list row ${index} status.state`) };
    } else {
      throw new Error(`Apple Container list row ${index} status must be a string or object`);
    }

    return {
      status,
      configuration: {
        id: config.id,
        ...(labels === undefined ? {} : { labels }),
        ...(mounts === undefined ? {} : { mounts }),
      },
    };
  });
}

function requireOwnedRuntimeState(container: RuntimeListContainer): RuntimeContainerState {
  const state = typeof container.status === 'string' ? container.status : container.status?.state;
  if (typeof state !== 'string' || state.length === 0) {
    throw new Error(`Owned Apple Container row ${container.configuration.id} has no usable status`);
  }
  return state;
}

function requireOwnedRuntimeMounts(container: RuntimeListContainer): Array<{ source?: string; destination?: string }> {
  const mounts = container.configuration.mounts;
  if (!mounts) {
    throw new Error(`Owned Apple Container row ${container.configuration.id} has no usable mounts array`);
  }
  for (const [index, mount] of mounts.entries()) {
    if (typeof mount.destination !== 'string' || mount.destination.length === 0) {
      throw new Error(
        `Owned Apple Container row ${container.configuration.id} mount ${index} has no usable destination`,
      );
    }
    if (mount.destination === '/workspace' && (typeof mount.source !== 'string' || mount.source.length === 0)) {
      throw new Error(`Owned Apple Container row ${container.configuration.id} has an unreadable /workspace source`);
    }
  }
  return mounts;
}

export interface OwnedDockerInspect {
  running: boolean;
  mounts: Array<{ source: string; destination: string }>;
}

export function parseOwnedDockerInspect(source: string, containerName: string, installId: string): OwnedDockerInspect {
  validateContainerName(containerName);
  validateInstallId(installId);
  const parsed: unknown = JSON.parse(source || '[]');
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error(`Docker inspect for ${containerName} must return exactly one row`);
  }
  const row = parsed[0];
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error(`Docker inspect for ${containerName} returned a non-object row`);
  }
  const value = row as Record<string, unknown>;
  if (value.Name !== `/${containerName}`) {
    throw new Error(`Docker inspect row does not match requested container ${containerName}`);
  }
  const config = value.Config;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Docker inspect for ${containerName} has no Config object`);
  }
  const labels = (config as Record<string, unknown>).Labels;
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
    throw new Error(`Docker inspect for ${containerName} has no Labels object`);
  }
  if ((labels as Record<string, unknown>)['nanoclaw-install'] !== installId) {
    throw new Error(`Docker inspect for ${containerName} no longer has the exact installation label`);
  }
  const state = value.State;
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error(`Docker inspect for ${containerName} has no State object`);
  }
  const running = (state as Record<string, unknown>).Running;
  if (typeof running !== 'boolean') {
    throw new Error(`Docker inspect for ${containerName} has no boolean State.Running`);
  }
  if (!Array.isArray(value.Mounts)) {
    throw new Error(`Docker inspect for ${containerName} has no Mounts array`);
  }
  const mounts = value.Mounts.map((mount, index) => {
    if (!mount || typeof mount !== 'object' || Array.isArray(mount)) {
      throw new Error(`Docker inspect for ${containerName} mount ${index} is not an object`);
    }
    const candidate = mount as Record<string, unknown>;
    if (typeof candidate.Source !== 'string' || candidate.Source.length === 0) {
      throw new Error(`Docker inspect for ${containerName} mount ${index} has no usable Source`);
    }
    if (typeof candidate.Destination !== 'string' || candidate.Destination.length === 0) {
      throw new Error(`Docker inspect for ${containerName} mount ${index} has no usable Destination`);
    }
    return { source: candidate.Source, destination: candidate.Destination };
  });
  return { running, mounts };
}

function normalizeFsPathForCompare(p: string): string {
  return p.replace(/\/+$/, '');
}

function finalizeStopResult(
  sessionPath: string,
  stopped: string[],
  stopFailures: Array<{ name: string; err: Error }>,
): string[] {
  if (stopped.length > 0) {
    log.warn('Stopped duplicate containers for session path', { sessionPath, names: stopped });
  }
  emitDuplicateStopFailures(sessionPath, stopFailures);
  if (stopFailures.length > 0) {
    throw new AggregateError(
      stopFailures.map((failure) => failure.err),
      `Could not stop every older container using session workspace ${sessionPath}`,
    );
  }
  return stopped;
}

export function stopContainersUsingSessionPath(sessionPath: string, installId: string, keepName?: string): string[] {
  validateInstallId(installId);
  const target = normalizeFsPathForCompare(sessionPath);
  const stopped: string[] = [];
  const stopFailures: Array<{ name: string; err: Error }> = [];

  try {
    if (CONTAINER_RUNTIME_BIN === 'container') {
      const output = execSync(`${CONTAINER_RUNTIME_BIN} list --all --format json`, {
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf-8',
        timeout: 5000,
        killSignal: 'SIGKILL',
      });
      const containers = parseAppleContainerList(output);
      for (const c of containers) {
        const name = c.configuration.id;
        const owned = c.configuration.labels?.['nanoclaw-install'] === installId;
        if (name === keepName || !owned) continue;
        const state = requireOwnedRuntimeState(c);
        if (state === 'stopped') continue;
        const usesSession = requireOwnedRuntimeMounts(c).some(
          (m) => m.destination === '/workspace' && m.source && normalizeFsPathForCompare(m.source) === target,
        );
        if (!usesSession) continue;
        if (state !== 'running') {
          throw new Error(`Owned Apple Container ${name} uses this session while status is ${state}`);
        }
        const attempt = tryStopContainer(name);
        if (attempt.err) {
          stopFailures.push({ name, err: attempt.err });
          continue;
        }
        if (!attempt.alreadyStopped) stopped.push(name);
      }
      return finalizeStopResult(sessionPath, stopped, stopFailures);
    }

    const names = execSync(
      `${CONTAINER_RUNTIME_BIN} ps --filter label=nanoclaw-install=${installId} --format '{{.Names}}'`,
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf-8',
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
    )
      .trim()
      .split('\n')
      .filter(Boolean);
    for (const name of names) {
      if (name === keepName) continue;
      const inspected = execSync(`${CONTAINER_RUNTIME_BIN} inspect ${name}`, {
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf-8',
        timeout: 5000,
        killSignal: 'SIGKILL',
      });
      const inspectedRow = parseOwnedDockerInspect(inspected, name, installId);
      if (!inspectedRow.running) continue;
      const usesSession = inspectedRow.mounts.some(
        (mount) => mount.destination === '/workspace' && normalizeFsPathForCompare(mount.source) === target,
      );
      if (!usesSession) continue;
      const attempt = tryStopContainer(name);
      if (attempt.err) {
        stopFailures.push({ name, err: attempt.err });
        continue;
      }
      if (!attempt.alreadyStopped) stopped.push(name);
    }
    return finalizeStopResult(sessionPath, stopped, stopFailures);
  } catch (err) {
    log.error('Failed to prove duplicate-session containers stopped; refusing a new writer', { sessionPath, err });
    throw new Error(`Duplicate-session container cleanup was not proved for ${sessionPath}`, { cause: err });
  }
}

function emitDuplicateStopFailures(sessionPath: string, failures: Array<{ name: string; err: Error }>): void {
  if (failures.length === 0) return;
  const severity = failures.length > 1 ? 'critical' : 'error';
  if (failures.length > 1) {
    log.error('CRITICAL: multiple duplicate containers failed to stop — multi-writer hazard', {
      sessionPath,
      failures: failures.map((f) => ({ name: f.name, err: f.err.message })),
    });
  }
  for (const { name, err } of failures) {
    recordRuntimeEvent({
      severity,
      summary:
        failures.length > 1 ? `Duplicate stop failed: ${name} (multi-writer hazard)` : `Duplicate stop failed: ${name}`,
      detail: {
        kind: 'container.killed',
        reason: 'manual',
        ageMs: 0,
        incarnationId: name,
      },
    });
    log.warn('Duplicate container stop failed', { sessionPath, name, err: err.message });
  }
}

export interface RunningNanoclawContainer {
  name: string;
}

export async function listNanoclawRuntimeContainerNames(installId: string, timeoutMs = 5000): Promise<string[]> {
  validateInstallId(installId);
  const timeout = boundedCommandTimeout(timeoutMs, 5000, 'Container list');
  if (CONTAINER_RUNTIME_BIN === 'container') {
    const result = await execFileAsync(CONTAINER_RUNTIME_BIN, ['list', '--all', '--format', 'json'], {
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    const output = Buffer.isBuffer(result.stdout) ? result.stdout.toString() : result.stdout;
    const containers = parseAppleContainerList(output);
    const names: string[] = [];
    for (const container of containers) {
      if (container.configuration.labels?.['nanoclaw-install'] !== installId) continue;
      names.push(container.configuration.id);
    }
    return [...new Set(names)].sort();
  }

  const result = await execFileAsync(
    CONTAINER_RUNTIME_BIN,
    ['ps', '-a', '--filter', `label=nanoclaw-install=${installId}`, '--format', '{{.Names}}'],
    {
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
    },
  );
  const output = Buffer.isBuffer(result.stdout) ? result.stdout.toString() : result.stdout;
  const names = output.trim().split('\n').filter(Boolean);
  for (const name of names) validateContainerName(name);
  return [...new Set(names)].sort();
}

export async function listRunningNanoclawContainers(installId: string): Promise<RunningNanoclawContainer[]> {
  validateInstallId(installId);
  if (CONTAINER_RUNTIME_BIN === 'container') {
    const result = await execFileAsync(CONTAINER_RUNTIME_BIN, ['list', '--all', '--format', 'json'], {
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    const output = Buffer.isBuffer(result.stdout) ? result.stdout.toString() : result.stdout;
    const containers = parseAppleContainerList(output);
    const names: string[] = [];
    for (const container of containers) {
      if (container.configuration.labels?.['nanoclaw-install'] !== installId) continue;
      if (requireOwnedRuntimeState(container) !== 'running') continue;
      names.push(container.configuration.id);
    }
    return [...new Set(names)].sort().map((name) => ({ name }));
  }

  const result = await execFileAsync(
    CONTAINER_RUNTIME_BIN,
    ['ps', '--filter', `label=nanoclaw-install=${installId}`, '--filter', 'status=running', '--format', '{{.Names}}'],
    { timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
  );
  const output = Buffer.isBuffer(result.stdout) ? result.stdout.toString() : result.stdout;
  const names = output.trim().split('\n').filter(Boolean);
  for (const name of names) validateContainerName(name);
  return [...new Set(names)].sort().map((name) => ({ name }));
}

export function listMountedHostPathsForInstall(installId: string, timeoutMs = 5000): string[] {
  validateInstallId(installId);
  const timeout = boundedCommandTimeout(timeoutMs, 5000, 'Container list');
  const sources = new Set<string>();

  if (CONTAINER_RUNTIME_BIN === 'container') {
    const output = execFileSync(CONTAINER_RUNTIME_BIN, ['list', '--all', '--format', 'json'], {
      stdio: 'pipe',
      encoding: 'utf-8',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    for (const container of parseAppleContainerList(output)) {
      if (container.configuration.labels?.['nanoclaw-install'] !== installId) continue;
      if (requireOwnedRuntimeState(container) === 'stopped') continue;
      for (const mount of requireOwnedRuntimeMounts(container)) {
        if (typeof mount.source === 'string' && mount.source.length > 0) {
          sources.add(normalizeFsPathForCompare(mount.source));
        }
      }
    }
    return [...sources].sort();
  }

  for (const name of listRuntimeContainerNamesForInstall(installId, timeout)) {
    const inspected = execFileSync(CONTAINER_RUNTIME_BIN, ['inspect', name], {
      stdio: 'pipe',
      encoding: 'utf-8',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    const row = parseOwnedDockerInspect(inspected, name, installId);
    if (!row.running) continue;
    for (const mount of row.mounts) sources.add(normalizeFsPathForCompare(mount.source));
  }
  return [...sources].sort();
}
