import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { CONTAINER_RUNTIME_BIN } from '../../core/container/container-runtime.js';
import { log } from '../../shared/log.js';
import { queueAdminNotice } from '../ops-alerts/index.js';
import {
  createNonOverlappingPeriodicTask,
  type NonOverlappingPeriodicTask,
} from '../../shared/runtime/non-overlapping-periodic-task.js';

const execFileAsync = promisify(execFile);
const INTERVAL_MS = 60 * 60_000;
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

interface Dependencies {
  readCheck: () => Promise<unknown>;
  enqueue?: (text: string, id: string) => void;
  stateFile: string;
}

async function readUpgradeCheck(serverContainer: string): Promise<unknown> {
  const { stdout } = await execFileAsync(
    CONTAINER_RUNTIME_BIN,
    ['exec', serverContainer, 'curl', '--max-time', '30', '-fsS', 'http://127.0.0.1:14242/admin/upgrade/check'],
    { timeout: 35_000, killSignal: 'SIGKILL' },
  );
  return JSON.parse(stdout) as unknown;
}

function newer(latest: string, current: string): boolean {
  const a = latest.split('.').map(Number);
  const b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export async function checkNmemUpdate(deps: Dependencies): Promise<'current' | 'already-notified' | 'queued'> {
  const value = await deps.readCheck();
  if (!value || typeof value !== 'object') throw new Error('Invalid nmem upgrade check');
  const check = value as Record<string, unknown>;
  const current = check.current_version;
  const latest = check.latest_version;
  if (
    typeof current !== 'string' ||
    !stableVersion.test(current) ||
    typeof latest !== 'string' ||
    !stableVersion.test(latest) ||
    typeof check.update_available !== 'boolean' ||
    check.registry_error
  )
    throw new Error('nmem upgrade check has no reliable stable version');
  if (!check.update_available || !newer(latest, current)) return 'current';

  const stateFile = deps.stateFile;
  let notified: string[] = [];
  try {
    const state: unknown = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!Array.isArray(state) || !state.every((v) => typeof v === 'string' && stableVersion.test(v))) {
      throw new Error('Invalid nmem update notification state');
    }
    notified = state as string[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (notified.includes(latest)) return 'already-notified';

  const text = [
    `Nowledge Mem 有新版本：${current} → ${latest}`,
    `服务器仍运行 ${current}，下载完成不会自动安装。`,
    `发布说明：https://github.com/wey-gu/mem-releases/releases/tag/v${latest}`,
    '无需图形界面，在 Oracle 通过命令更新：',
    `\`cd /home/ubuntu/nowledge-mem/docker && sudo ./nmemctl upgrade ${latest}\``,
  ].join('\n\n');
  (deps.enqueue ?? queueAdminNotice)(text, `nmem-update-${latest}`);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const temporary = `${stateFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify([...notified, latest]), { mode: 0o600 });
  fs.renameSync(temporary, stateFile);
  log.info('nmem update notification queued', { currentVersion: current, latestVersion: latest });
  return 'queued';
}

let task: NonOverlappingPeriodicTask | null = null;

export interface NmemUpdateNotifierOptions {
  dataDir: string;
  serverContainer: string;
}

export function startNmemUpdateNotifier(options: NmemUpdateNotifierOptions): void {
  if (task && !task.isStopped()) return;
  task = createNonOverlappingPeriodicTask({
    intervalMs: INTERVAL_MS,
    runImmediately: true,
    unrefTimer: true,
    tick: async () => {
      try {
        await checkNmemUpdate({
          readCheck: () => readUpgradeCheck(options.serverContainer),
          stateFile: path.join(options.dataDir, 'nmem-update-notifications.json'),
        });
        // eslint-disable-next-line no-catch-all/no-catch-all
      } catch (err) {
        log.warn('nmem update check failed; will retry next hour', { error: String(err) });
      }
    },
  });
  task.start();
  log.info('nmem update notifier started', { intervalMs: INTERVAL_MS });
}

export async function stopNmemUpdateNotifier(): Promise<void> {
  await task?.stop();
}
