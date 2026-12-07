import fs from 'fs';
import os from 'os';
import path from 'path';

import { DATA_DIR } from '../config.js';
import { log } from '../log.js';
import {
  listRunningNanoclawContainers,
  type RunningNanoclawContainer,
} from '../../core/container/container-runtime.js';
import { getActiveContainerCount, listActiveContainerSessions } from '../../core/container/container-runner.js';
import { getActiveSessionCountSince } from '../db/usage-turns.js';
import { isCanonicalInstallId } from '../installation/install-id.js';
import { queryUsageSummary } from '../../core/runtime-board/usage-ledger.js';
import type { RuntimeNowContainer, RuntimeNowSnapshot } from '../contracts/shared/runtime-board-wire.js';

export type { RuntimeNowContainer, RuntimeNowSnapshot };

const SESSIONS_ACTIVE_WINDOW_MS = 24 * 60 * 60 * 1000;
let pinnedInstallId: string | null = null;

export function configureRuntimeNowInstallId(installId: string): void {
  if (!isCanonicalInstallId(installId)) throw new Error(`Invalid runtime-now installation id: ${installId}`);
  if (pinnedInstallId && pinnedInstallId !== installId) {
    throw new Error('Runtime-now installation id cannot change during a Host process');
  }
  pinnedInstallId = installId;
}

export interface SampleRuntimeNowDeps {
  centralDbPath?: string;
  dataDir?: string;
  listContainersImpl?: () => RunningNanoclawContainer[] | Promise<RunningNanoclawContainer[]>;
  listActiveContainerSessionsImpl?: typeof listActiveContainerSessions;
  getActiveSessionCountSinceImpl?: typeof getActiveSessionCountSince;
  getActiveContainerCountImpl?: () => number;
  queryUsageSummaryImpl?: typeof queryUsageSummary;
}

export const RUNTIME_NOW_SAMPLE_THROTTLE_MS = 30_000;

export const DATA_DIR_SIZE_REFRESH_MS = 10 * 60_000;

const DEFAULT_CENTRAL_DB_PATH = path.join(DATA_DIR, 'v2.db');

const DEFAULT_RUNTIME_NOW_STATE_PATH = path.join(DATA_DIR, 'runtime-now.json');

function emptySnapshot(): RuntimeNowSnapshot {
  return {
    sampledAt: null,
    containers: { running: null, list: null },
    resources: { hostRssMb: null, cpuLoad1m: null, dbSizeMb: null, dataDirMb: null },
    sessions: { active: null, running: null },
    cost: { todayUsd: null, todayTokens: null },
  };
}

function safe<T>(label: string, fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (err) {
    log.warn(`runtime-now sampler: ${label} failed`, { err });
    return fallback;
  }
}

async function safeAsync<T>(label: string, fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    log.warn(`runtime-now sampler: ${label} failed`, { err });
    return fallback;
  }
}

function bytesToMb(bytes: number): number {
  return Math.round((bytes / (1024 * 1024)) * 100) / 100;
}

async function dirSizeBytes(dir: string, isRoot = true): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (!isRoot && (err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  let total = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      try {
        total += (await fs.promises.stat(full)).size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    } else if (entry.isDirectory()) {
      total += await dirSizeBytes(full, false);
    }
  }
  return total;
}

let dataDirSize: { atMs: number; dir: string; mb: number } | null = null;

async function dataDirSizeMb(dir: string, nowMs: number): Promise<number> {
  if (dataDirSize && dataDirSize.dir === dir && nowMs - dataDirSize.atMs < DATA_DIR_SIZE_REFRESH_MS) {
    return dataDirSize.mb;
  }
  const mb = bytesToMb(await dirSizeBytes(dir));
  dataDirSize = { atMs: nowMs, dir, mb };
  return mb;
}

async function sampleContainers(deps: SampleRuntimeNowDeps): Promise<RuntimeNowSnapshot['containers']> {
  const listContainers =
    deps.listContainersImpl ??
    (() => {
      if (!pinnedInstallId) throw new Error('Runtime-now installation id was not configured at Host startup');
      return listRunningNanoclawContainers(pinnedInstallId);
    });
  const listSessions = deps.listActiveContainerSessionsImpl ?? listActiveContainerSessions;
  return safeAsync<RuntimeNowSnapshot['containers']>(
    'containers',
    async () => {
      const running = await listContainers();
      const byName = new Map(listSessions().map((e) => [e.containerName, e]));
      const list: RuntimeNowContainer[] = running.map((c) => {
        const match = byName.get(c.name);
        return { name: c.name, sessionId: match?.sessionId ?? null, group: match?.agentGroupId ?? null };
      });
      return { running: list.length, list };
    },
    { running: null, list: null },
  );
}

async function sampleResources(nowMs: number, deps: SampleRuntimeNowDeps): Promise<RuntimeNowSnapshot['resources']> {
  const centralDbPath = deps.centralDbPath ?? DEFAULT_CENTRAL_DB_PATH;
  const dataDir = deps.dataDir ?? DATA_DIR;
  return {
    hostRssMb: safe('resources.hostRssMb', () => bytesToMb(process.memoryUsage().rss), null),
    cpuLoad1m: safe('resources.cpuLoad1m', () => Math.round(os.loadavg()[0] * 100) / 100, null),
    dbSizeMb: safe('resources.dbSizeMb', () => bytesToMb(fs.statSync(centralDbPath).size), null),
    dataDirMb: await safeAsync('resources.dataDirMb', () => dataDirSizeMb(dataDir, nowMs), null),
  };
}

function sampleSessions(nowMs: number, deps: SampleRuntimeNowDeps): RuntimeNowSnapshot['sessions'] {
  const countActiveSince = deps.getActiveSessionCountSinceImpl ?? getActiveSessionCountSince;
  const getRunningCount = deps.getActiveContainerCountImpl ?? getActiveContainerCount;
  return safe<RuntimeNowSnapshot['sessions']>(
    'sessions',
    () => ({
      active: countActiveSince(new Date(nowMs - SESSIONS_ACTIVE_WINDOW_MS).toISOString()),
      running: getRunningCount(),
    }),
    { active: null, running: null },
  );
}

function sampleCost(nowMs: number, deps: SampleRuntimeNowDeps): RuntimeNowSnapshot['cost'] {
  const queryUsage = deps.queryUsageSummaryImpl ?? queryUsageSummary;
  return safe<RuntimeNowSnapshot['cost']>(
    'cost',
    () => {
      const today = queryUsage({ nowMs }).today;
      return {
        todayUsd: today.costKnown ? today.costUsd : null,
        todayTokens: today.tokensIn + today.tokensOut,
      };
    },
    { todayUsd: null, todayTokens: null },
  );
}

export async function sampleRuntimeNow(
  opts: { now?: number } & SampleRuntimeNowDeps = {},
): Promise<RuntimeNowSnapshot> {
  const nowMs = opts.now ?? Date.now();
  const [containers, resources] = await Promise.all([sampleContainers(opts), sampleResources(nowMs, opts)]);
  return {
    sampledAt: new Date(nowMs).toISOString(),
    containers,
    resources,
    sessions: sampleSessions(nowMs, opts),
    cost: sampleCost(nowMs, opts),
  };
}

let latestSnapshot: RuntimeNowSnapshot | null = null;
let lastSampledAtMs = 0;
let sampling = false;

function writeRuntimeNowState(snapshot: RuntimeNowSnapshot, statePath: string): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf-8');
  fs.renameSync(tmpPath, statePath);
}

export async function maybeSampleRuntimeNow(
  opts: { now?: number; statePath?: string } & SampleRuntimeNowDeps = {},
): Promise<RuntimeNowSnapshot | null> {
  const nowMs = opts.now ?? Date.now();
  if (sampling || nowMs - lastSampledAtMs < RUNTIME_NOW_SAMPLE_THROTTLE_MS) return null;
  lastSampledAtMs = nowMs;
  sampling = true;
  try {
    const snapshot = await sampleRuntimeNow({ ...opts, now: nowMs });
    latestSnapshot = snapshot;
    try {
      writeRuntimeNowState(snapshot, opts.statePath ?? DEFAULT_RUNTIME_NOW_STATE_PATH);
    } catch (err) {
      log.warn('runtime-now sampler: disk fallback write failed', { err });
    }
    return snapshot;
  } finally {
    sampling = false;
  }
}

export function getRuntimeNowSnapshot(opts: { statePath?: string } = {}): RuntimeNowSnapshot {
  if (latestSnapshot) return latestSnapshot;
  try {
    const raw = fs.readFileSync(opts.statePath ?? DEFAULT_RUNTIME_NOW_STATE_PATH, 'utf-8');
    return JSON.parse(raw) as RuntimeNowSnapshot;
  } catch {
    return emptySnapshot();
  }
}

export function _testOnly_resetRuntimeNowSampler(): void {
  latestSnapshot = null;
  lastSampledAtMs = 0;
  sampling = false;
  dataDirSize = null;
  pinnedInstallId = null;
}
