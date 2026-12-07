import { createHash, randomUUID } from 'node:crypto';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { isCanonicalInstallId } from '../installation/install-id.js';

export interface HostProcessIdentity {
  formatVersion: 2;
  installId: string;
  pid: number;
  pidStartedAt: string;
  startNonce: string;
  maintenanceProcessGroupId?: number;
  maintenanceBaselinePids?: number[];
  maintenanceProjectRoot?: string;
  maintenanceBaselineProjectPids?: number[];
  maintenanceCapabilitySha256?: string;
  maintenanceBaselineCapabilityPids?: number[];
}

export type ProcessStartObservation =
  { status: 'running'; pidStartedAt: string } | { status: 'missing' } | { status: 'unknown'; error: string };

export type ProcessIdentityMatch =
  | { status: 'running' }
  | { status: 'reused'; actualPidStartedAt: string }
  | { status: 'missing' }
  | { status: 'unknown'; error: string };

export type ProcessGroupObservation =
  { status: 'running'; pids?: number[] } | { status: 'missing' } | { status: 'unknown'; error: string };

export type ProcessGroupIdObservation =
  { status: 'running'; processGroupId: number } | { status: 'missing' } | { status: 'unknown'; error: string };

export interface ProcessTableEntry {
  pid: number;
  parentPid: number;
  processGroupId: number;
  pidStartedAt: string;
  stopped: boolean;
  zombie: boolean;
}

export type ProcessTableObservation =
  { status: 'running'; processes: ProcessTableEntry[] } | { status: 'unknown'; error: string };

interface PsResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface ProcessIdentityDependencies {
  runPs?: (pid: number) => PsResult;
  runProcessGroupIdPs?: (pid: number) => PsResult;
  runProcessGroupMembersPs?: (processGroupId: number) => PsResult;
  runProcessTablePs?: () => PsResult;
  listProcessCwds?: () => Array<{ pid: number; cwd: string }>;
  listProcessesWithCapability?: (expectedSha256: string, notBefore?: string) => number[];
  signalZero?: (pid: number) => void;
  randomUuid?: () => string;
  pid?: number;
}

export const MAINTENANCE_CAPABILITY_ENV = 'NANOCLAW_MAINTENANCE_CAPABILITY';

export function hashMaintenanceCapability(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const environmentRetryWait = new Int32Array(new SharedArrayBuffer(4));

function linuxProcessState(processDir: string): string | undefined {
  const stat = fs.readFileSync(path.join(processDir, 'stat'), 'utf8');
  const commandEnd = stat.lastIndexOf(')');
  return commandEnd < 0 ? undefined : stat.slice(commandEnd + 2, commandEnd + 3);
}

function readLinuxProcessEnvironment(
  processDir: string,
  procOwner: (processDir: string) => number,
  uid: number,
): Buffer | undefined {
  const file = path.join(processDir, 'environ');
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.readFileSync(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EACCES' && code !== 'EPERM') throw error;
      if (!stillOwnedBy(procOwner, processDir, uid) || linuxProcessState(processDir) === 'Z') return undefined;
      if (attempt >= 2) throw error;
      Atomics.wait(environmentRetryWait, 0, 0, 5);
    }
  }
}

export function linuxProcessesWithCapability(
  expectedSha256: string,
  notBefore?: string,
  dependencies: ProcessIdentityDependencies & { procRoot?: string; procOwner?: (processDir: string) => number } = {},
): number[] {
  const getuid = process.getuid;
  if (!getuid) throw new Error('Current user identity is unavailable');
  const uid = getuid.call(process);
  const prefix = Buffer.from(`${MAINTENANCE_CAPABILITY_ENV}=`, 'utf8');
  const result: number[] = [];
  const procRoot = dependencies.procRoot ?? '/proc';
  const procOwner = dependencies.procOwner ?? ((processDir: string) => fs.statSync(processDir).uid);
  for (const name of fs.readdirSync(procRoot)) {
    if (!/^[0-9]+$/.test(name)) continue;
    const pid = Number(name);
    const processDir = path.join(procRoot, name);
    try {
      if (procOwner(processDir) !== uid) continue;
      const state = linuxProcessState(processDir);
      if (state === undefined || state === 'Z') continue;
      if (notBefore !== undefined) {
        const start = observeProcessStart(pid, dependencies);
        if (start.status === 'running' && Date.parse(start.pidStartedAt) < Date.parse(notBefore)) continue;
      }
      const environment = readLinuxProcessEnvironment(processDir, procOwner, uid);
      if (!environment) continue;
      for (const entry of environment.toString('utf8').split('\0')) {
        const encoded = Buffer.from(entry, 'utf8');
        if (encoded.subarray(0, prefix.length).equals(prefix)) {
          const value = entry.slice(prefix.length);
          if (hashMaintenanceCapability(value) === expectedSha256) result.push(pid);
          break;
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      if (!stillOwnedBy(procOwner, processDir, uid)) continue;
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Cannot inspect same-user process ${pid}`);
    }
  }
  return result;
}

function stillOwnedBy(procOwner: (processDir: string) => number, processDir: string, uid: number): boolean {
  try {
    return procOwner(processDir) === uid;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return false;
    return true;
  }
}

function darwinProcessesWithCapability(expectedSha256: string): number[] {
  const getuid = process.getuid;
  if (!getuid) throw new Error('Current user identity is unavailable');
  const uid = getuid.call(process);
  const listing = spawnSync('/bin/ps', ['-axo', 'uid=,pid=,stat='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  if (listing.error || listing.status !== 0) throw new Error('Cannot enumerate same-user processes');
  const pids: number[] = [];
  for (const line of listing.stdout.split(/\r?\n/)) {
    const match = /^\s*([0-9]+)\s+([0-9]+)\s+(\S+)/.exec(line);
    if (!match || Number(match[1]) !== uid || match[3].startsWith('Z')) continue;
    const pid = Number(match[2]);
    const environment = spawnSync('/bin/ps', ['eww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024,
    });
    if (environment.error || environment.status !== 0) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue;
      }
      throw new Error(`Cannot inspect same-user process ${pid}`);
    }
    const marker = new RegExp(`(?:^|\\s)${MAINTENANCE_CAPABILITY_ENV}=([0-9a-f]{64})(?:\\s|$)`).exec(
      environment.stdout,
    );
    if (marker && hashMaintenanceCapability(marker[1]) === expectedSha256) pids.push(pid);
  }
  return pids;
}

function defaultListProcessesWithCapability(expectedSha256: string, notBefore?: string): number[] {
  if (process.platform === 'linux' && fs.existsSync('/proc')) {
    return linuxProcessesWithCapability(expectedSha256, notBefore);
  }
  if (process.platform === 'darwin') return darwinProcessesWithCapability(expectedSha256);
  throw new Error(`Maintenance capability observation is unsupported on ${process.platform}`);
}

const MONTHS = new Map([
  ['Jan', 0],
  ['Feb', 1],
  ['Mar', 2],
  ['Apr', 3],
  ['May', 4],
  ['Jun', 5],
  ['Jul', 6],
  ['Aug', 7],
  ['Sep', 8],
  ['Oct', 9],
  ['Nov', 10],
  ['Dec', 11],
]);
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function parsePsLstart(source: string): string | null {
  const match = source
    .trim()
    .match(
      /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +([0-9]{1,2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([0-9]{4})$/,
    );
  if (!match) return null;
  const [, weekday, monthName, daySource, hourSource, minuteSource, secondSource, yearSource] = match;
  const month = MONTHS.get(monthName);
  const day = Number(daySource);
  const hour = Number(hourSource);
  const minute = Number(minuteSource);
  const second = Number(secondSource);
  const year = Number(yearSource);
  if (month === undefined || year < 1970 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const timestamp = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (
    timestamp.getUTCFullYear() !== year ||
    timestamp.getUTCMonth() !== month ||
    timestamp.getUTCDate() !== day ||
    WEEKDAYS[timestamp.getUTCDay()] !== weekday
  ) {
    return null;
  }
  return timestamp.toISOString();
}

function defaultRunPs(pid: number): PsResult {
  const ps = process.platform === 'darwin' ? '/bin/ps' : 'ps';
  const result = spawnSync(ps, ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

function runPs(args: string[], options: { detached?: boolean } = {}): PsResult {
  const ps = process.platform === 'darwin' ? '/bin/ps' : 'ps';
  // Node supports detached spawnSync at runtime (and our real process-group
  // tests exercise it), but the current @types/node declaration omits the field
  // from its synchronous option interface.
  const spawnOptions: SpawnSyncOptionsWithStringEncoding & { detached?: boolean } = {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
    detached: options.detached,
    timeout: 5000,
    killSignal: 'SIGKILL',
  };
  const result = spawnSync(ps, args, spawnOptions);
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

function defaultListProcessCwds(): Array<{ pid: number; cwd: string }> {
  if (process.platform === 'linux' && fs.existsSync('/proc')) {
    const rows: Array<{ pid: number; cwd: string }> = [];
    for (const name of fs.readdirSync('/proc')) {
      if (!/^[0-9]+$/.test(name)) continue;
      try {
        rows.push({ pid: Number(name), cwd: fs.readlinkSync(path.join('/proc', name, 'cwd')) });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') throw error;
      }
    }
    return rows;
  }

  const result = spawnSync('/usr/sbin/lsof', ['-d', 'cwd', '-Fn'], {
    encoding: 'utf8',
    cwd: '/',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  if (result.error || result.status !== 0) {
    throw result.error ?? new Error(result.stderr.trim() || `lsof exited with ${String(result.status)}`);
  }
  const rows: Array<{ pid: number; cwd: string }> = [];
  let pid: number | undefined;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (/^p[0-9]+$/.test(line)) {
      pid = Number(line.slice(1));
    } else if (line.startsWith('n') && pid !== undefined) {
      rows.push({ pid, cwd: line.slice(1) });
    }
  }
  return rows;
}

function defaultRunProcessGroupIdPs(pid: number): PsResult {
  return runPs(['-p', String(pid), '-o', 'pgid=']);
}

function defaultRunProcessGroupMembersPs(_processGroupId: number): PsResult {
  return runPs(['-axo', 'pgid=,pid=,stat='], { detached: true });
}

function defaultRunProcessTablePs(): PsResult {
  return runPs(['-axo', 'pid=,ppid=,pgid=,stat=,lstart='], { detached: true });
}

function defaultSignalZero(pid: number): void {
  process.kill(pid, 0);
}

export function observeProcessStart(
  pid: number,
  dependencies: ProcessIdentityDependencies = {},
): ProcessStartObservation {
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'unknown', error: `Invalid PID: ${pid}` };
  const runPs = dependencies.runPs ?? defaultRunPs;
  let result: PsResult;
  try {
    result = runPs(pid);
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  if (!result.error && result.status === 0) {
    const pidStartedAt = parsePsLstart(result.stdout);
    if (pidStartedAt) return { status: 'running', pidStartedAt };
    return { status: 'unknown', error: `ps returned an invalid process start time for PID ${pid}` };
  }

  const signalZero = dependencies.signalZero ?? defaultSignalZero;
  try {
    signalZero(pid);
    return {
      status: 'unknown',
      error: result.error?.message || result.stderr.trim() || `ps failed for live PID ${pid}`,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return { status: 'missing' };
    return {
      status: 'unknown',
      error: result.error?.message || result.stderr.trim() || `Cannot verify PID ${pid}: ${code ?? String(error)}`,
    };
  }
}

export function observeProcessGroupId(
  pid: number,
  dependencies: ProcessIdentityDependencies = {},
): ProcessGroupIdObservation {
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'unknown', error: `Invalid PID: ${pid}` };
  const run = dependencies.runProcessGroupIdPs ?? defaultRunProcessGroupIdPs;
  let result: PsResult;
  try {
    result = run(pid);
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  if (!result.error && result.status === 0) {
    const source = result.stdout.trim();
    if (/^[0-9]+$/.test(source) && Number(source) > 0) {
      return { status: 'running', processGroupId: Number(source) };
    }
    return { status: 'unknown', error: `ps returned an invalid process group for PID ${pid}` };
  }
  const start = observeProcessStart(pid, dependencies);
  if (start.status === 'missing') return start;
  return {
    status: 'unknown',
    error: result.error?.message || result.stderr.trim() || `Cannot verify process group for PID ${pid}`,
  };
}

export function observeProcessTable(dependencies: ProcessIdentityDependencies = {}): ProcessTableObservation {
  let result: PsResult;
  try {
    result = (dependencies.runProcessTablePs ?? defaultRunProcessTablePs)();
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  if (result.error || result.status !== 0) {
    return {
      status: 'unknown',
      error: result.error?.message || result.stderr.trim() || 'ps could not enumerate process parentage',
    };
  }
  const processes: ProcessTableEntry[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^\s*([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pidStartedAt = parsePsLstart(match[5]);
    if (!pidStartedAt) {
      return { status: 'unknown', error: `ps returned an invalid start time for PID ${match[1]}` };
    }
    processes.push({
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      processGroupId: Number(match[3]),
      stopped: match[4].startsWith('T'),
      zombie: match[4].startsWith('Z'),
      pidStartedAt,
    });
  }
  if (processes.length === 0) {
    return { status: 'unknown', error: 'ps returned no process parentage rows' };
  }
  return { status: 'running', processes };
}

export interface TrackedProcessIdentity {
  pid: number;
  pidStartedAt: string;
}

export class MaintenanceDescendantTracker {
  readonly #tracked = new Map<number, string>();

  constructor(root: TrackedProcessIdentity) {
    this.#tracked.set(root.pid, root.pidStartedAt);
  }

  sample(dependencies: ProcessIdentityDependencies = {}): TrackedProcessIdentity[] {
    const observation = observeProcessTable(dependencies);
    if (observation.status === 'unknown') {
      throw new Error(`Cannot track maintenance command descendants: ${observation.error}`);
    }
    const byPid = new Map(observation.processes.map((entry) => [entry.pid, entry]));
    let discovered = true;
    while (discovered) {
      discovered = false;
      for (const entry of observation.processes) {
        if (entry.zombie) continue;
        const parentStartedAt = this.#tracked.get(entry.parentPid);
        const parent = byPid.get(entry.parentPid);
        if (!parentStartedAt || !parent || parent.pidStartedAt !== parentStartedAt) continue;
        const prior = this.#tracked.get(entry.pid);
        if (prior === entry.pidStartedAt) continue;
        this.#tracked.set(entry.pid, entry.pidStartedAt);
        discovered = true;
      }
    }
    return [...this.#tracked]
      .filter(([pid, pidStartedAt]) => {
        const entry = byPid.get(pid);
        return entry !== undefined && !entry.zombie && entry.pidStartedAt === pidStartedAt;
      })
      .map(([pid, pidStartedAt]) => ({ pid, pidStartedAt }));
  }
}

export function observeProcessGroup(
  processGroupId: number,
  dependencies: ProcessIdentityDependencies = {},
): ProcessGroupObservation {
  const result = observeProcessGroupExcept(processGroupId, [], dependencies);
  return result.status === 'running' ? { status: 'running' } : result;
}

export function observeProcessGroupExcept(
  processGroupId: number,
  ignoredPids: readonly number[],
  dependencies: ProcessIdentityDependencies = {},
): ProcessGroupObservation {
  if (!Number.isInteger(processGroupId) || processGroupId <= 0) {
    return { status: 'unknown', error: `Invalid process group: ${processGroupId}` };
  }
  if (ignoredPids.some((pid) => !Number.isInteger(pid) || pid <= 0)) {
    return { status: 'unknown', error: 'Ignored process-group PIDs must be positive integers' };
  }
  const ignored = new Set(ignoredPids);
  const run = dependencies.runProcessGroupMembersPs ?? defaultRunProcessGroupMembersPs;
  let result: PsResult;
  try {
    result = run(processGroupId);
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  if (result.error || result.status !== 0) {
    return {
      status: 'unknown',
      error: result.error?.message || result.stderr.trim() || 'ps could not enumerate process groups',
    };
  }
  const livePids: number[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*([0-9]+)\s+([0-9]+)\s+(\S+)/);
    if (!match || Number(match[1]) !== processGroupId) continue;
    if (ignored.has(Number(match[2]))) continue;
    if (!match[3].startsWith('Z')) livePids.push(Number(match[2]));
  }
  if (livePids.length > 0) return { status: 'running', pids: livePids };
  return { status: 'missing' };
}

export function observeProcessesUnderRoot(
  projectRoot: string,
  ignoredPids: readonly number[],
  dependencies: ProcessIdentityDependencies = {},
): ProcessGroupObservation {
  if (!path.isAbsolute(projectRoot)) return { status: 'unknown', error: 'Maintenance project root must be absolute' };
  if (ignoredPids.some((pid) => !Number.isInteger(pid) || pid <= 0)) {
    return { status: 'unknown', error: 'Ignored project-root PIDs must be positive integers' };
  }
  let rows: Array<{ pid: number; cwd: string }>;
  try {
    rows = (dependencies.listProcessCwds ?? defaultListProcessCwds)();
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  const canonicalPath = (value: string): string => {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return path.resolve(value);
    }
  };
  const root = canonicalPath(projectRoot);
  const prefix = `${root}${path.sep}`;
  const ignored = new Set(ignoredPids);
  const pids = rows
    .filter((row) => Number.isInteger(row.pid) && row.pid > 0 && !ignored.has(row.pid))
    .filter((row) => {
      const cwd = canonicalPath(row.cwd);
      return cwd === root || cwd.startsWith(prefix);
    })
    .map((row) => row.pid)
    .sort((left, right) => left - right);
  return pids.length > 0 ? { status: 'running', pids: [...new Set(pids)] } : { status: 'missing' };
}

export function observeProcessesWithMaintenanceCapability(
  expectedSha256: string,
  ignoredPids: readonly number[],
  dependencies: ProcessIdentityDependencies = {},
  notBefore?: string,
): ProcessGroupObservation {
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
    return { status: 'unknown', error: 'Maintenance capability digest is invalid' };
  }
  if (ignoredPids.some((pid) => !Number.isInteger(pid) || pid <= 0)) {
    return { status: 'unknown', error: 'Ignored capability PIDs must be positive integers' };
  }
  let observed: number[];
  try {
    observed = (dependencies.listProcessesWithCapability ?? defaultListProcessesWithCapability)(
      expectedSha256,
      notBefore,
    );
  } catch (error) {
    return { status: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }
  const ignored = new Set(ignoredPids);
  const pids = [...new Set(observed)]
    .filter((pid) => Number.isInteger(pid) && pid > 0 && !ignored.has(pid))
    .sort((left, right) => left - right);
  return pids.length > 0 ? { status: 'running', pids } : { status: 'missing' };
}

export function matchProcessIdentity(
  identity: HostProcessIdentity,
  dependencies: ProcessIdentityDependencies = {},
): ProcessIdentityMatch {
  const observation = observeProcessStart(identity.pid, dependencies);
  const ownerMatch: ProcessIdentityMatch =
    observation.status !== 'running'
      ? observation
      : observation.pidStartedAt === identity.pidStartedAt
        ? { status: 'running' }
        : { status: 'reused', actualPidStartedAt: observation.pidStartedAt };
  if (ownerMatch.status === 'running') return ownerMatch;

  if (identity.maintenanceProcessGroupId !== undefined) {
    const group = observeProcessGroup(identity.maintenanceProcessGroupId, dependencies);
    if (group.status === 'running') return { status: 'running' };
    if (group.status === 'unknown') return group;
    return { status: 'missing' };
  }
  if (identity.maintenanceProjectRoot !== undefined) {
    const rooted = observeProcessesUnderRoot(
      identity.maintenanceProjectRoot,
      identity.maintenanceBaselineProjectPids ?? [],
      dependencies,
    );
    if (rooted.status === 'running') return { status: 'running' };
    if (rooted.status === 'unknown') return rooted;
  }
  if (identity.maintenanceCapabilitySha256 !== undefined) {
    const capable = observeProcessesWithMaintenanceCapability(
      identity.maintenanceCapabilitySha256,
      identity.maintenanceBaselineCapabilityPids ?? [],
      dependencies,
      identity.pidStartedAt,
    );
    if (capable.status === 'running') return { status: 'running' };
    if (capable.status === 'unknown') return capable;
  }
  return ownerMatch;
}

export function createHostProcessIdentity(
  installId: string,
  dependencies: ProcessIdentityDependencies = {},
): HostProcessIdentity {
  if (!isCanonicalInstallId(installId)) throw new Error('Host install id must be a canonical lowercase UUID');
  const pid = dependencies.pid ?? process.pid;
  const observation = observeProcessStart(pid, dependencies);
  if (observation.status !== 'running') {
    throw new Error(`Cannot establish operating-system start time for host PID ${pid}: ${observation.status}`);
  }
  const startNonce = (dependencies.randomUuid ?? randomUUID)().toLowerCase();
  if (!isCanonicalInstallId(startNonce)) throw new Error('Host start nonce must be a canonical lowercase UUID');
  return { formatVersion: 2, installId, pid, pidStartedAt: observation.pidStartedAt, startNonce };
}

export function isHostProcessIdentity(value: unknown): value is HostProcessIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as Partial<HostProcessIdentity>;
  return (
    identity.formatVersion === 2 &&
    isCanonicalInstallId(identity.installId) &&
    Number.isInteger(identity.pid) &&
    (identity.pid ?? 0) > 0 &&
    typeof identity.pidStartedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(identity.pidStartedAt) &&
    Number.isFinite(Date.parse(identity.pidStartedAt)) &&
    new Date(identity.pidStartedAt).toISOString() === identity.pidStartedAt &&
    isCanonicalInstallId(identity.startNonce) &&
    (identity.maintenanceProcessGroupId === undefined ||
      (Number.isInteger(identity.maintenanceProcessGroupId) && (identity.maintenanceProcessGroupId ?? 0) > 0)) &&
    (identity.maintenanceBaselinePids === undefined ||
      (identity.maintenanceProcessGroupId !== undefined &&
        Array.isArray(identity.maintenanceBaselinePids) &&
        identity.maintenanceBaselinePids.length > 0 &&
        identity.maintenanceBaselinePids.includes(identity.pid ?? 0) &&
        identity.maintenanceBaselinePids.every(
          (pid, index, pids) => Number.isInteger(pid) && pid > 0 && (index === 0 || pids[index - 1]! < pid),
        ))) &&
    (identity.maintenanceProjectRoot === undefined || path.isAbsolute(identity.maintenanceProjectRoot)) &&
    (identity.maintenanceBaselineProjectPids === undefined ||
      (identity.maintenanceProjectRoot !== undefined &&
        Array.isArray(identity.maintenanceBaselineProjectPids) &&
        identity.maintenanceBaselineProjectPids.every(
          (pid, index, pids) => Number.isInteger(pid) && pid > 0 && (index === 0 || pids[index - 1]! < pid),
        ))) &&
    (identity.maintenanceCapabilitySha256 === undefined ||
      /^[0-9a-f]{64}$/.test(identity.maintenanceCapabilitySha256)) &&
    (identity.maintenanceBaselineCapabilityPids === undefined ||
      (identity.maintenanceCapabilitySha256 !== undefined &&
        Array.isArray(identity.maintenanceBaselineCapabilityPids) &&
        identity.maintenanceBaselineCapabilityPids.length > 0 &&
        identity.maintenanceBaselineCapabilityPids.includes(identity.pid ?? 0) &&
        identity.maintenanceBaselineCapabilityPids.every(
          (pid, index, pids) => Number.isInteger(pid) && pid > 0 && (index === 0 || pids[index - 1]! < pid),
        ))) &&
    ((identity.maintenanceProcessGroupId === undefined &&
      identity.maintenanceBaselinePids === undefined &&
      identity.maintenanceProjectRoot === undefined &&
      identity.maintenanceBaselineProjectPids === undefined &&
      identity.maintenanceCapabilitySha256 === undefined &&
      identity.maintenanceBaselineCapabilityPids === undefined) ||
      (identity.maintenanceProcessGroupId !== undefined &&
        identity.maintenanceBaselinePids !== undefined &&
        identity.maintenanceProjectRoot !== undefined &&
        identity.maintenanceBaselineProjectPids !== undefined &&
        identity.maintenanceCapabilitySha256 !== undefined &&
        identity.maintenanceBaselineCapabilityPids !== undefined))
  );
}

export function sameHostProcessIdentity(left: HostProcessIdentity, right: HostProcessIdentity): boolean {
  return (
    left.formatVersion === right.formatVersion &&
    left.installId === right.installId &&
    left.pid === right.pid &&
    left.pidStartedAt === right.pidStartedAt &&
    left.startNonce === right.startNonce &&
    left.maintenanceProcessGroupId === right.maintenanceProcessGroupId &&
    JSON.stringify(left.maintenanceBaselinePids) === JSON.stringify(right.maintenanceBaselinePids) &&
    left.maintenanceProjectRoot === right.maintenanceProjectRoot &&
    JSON.stringify(left.maintenanceBaselineProjectPids) === JSON.stringify(right.maintenanceBaselineProjectPids) &&
    left.maintenanceCapabilitySha256 === right.maintenanceCapabilitySha256 &&
    JSON.stringify(left.maintenanceBaselineCapabilityPids) === JSON.stringify(right.maintenanceBaselineCapabilityPids)
  );
}
