import { DATA_DIR } from '../src/shared/config.js';
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';

import { STORE_DIR } from '../src/shared/config.js';
import { CONTAINER_RUNTIME_BIN } from '../src/core/container/container-runtime.js';
import { log } from '../src/shared/log.js';
import { runtimeStatus } from './container.js';
import { commandExists, getPlatform, isHeadless, isWSL } from './platform.js';
import { emitStatus } from './status.js';

export async function run(_args: string[]): Promise<void> {
  const projectRoot = process.cwd();

  log.info('Starting environment check');

  const platform = getPlatform();
  const wsl = isWSL();
  const headless = isHeadless();

  let containerRuntime: 'running' | 'installed_not_running' | 'not_found' = 'not_found';
  if (commandExists(CONTAINER_RUNTIME_BIN)) {
    containerRuntime = runtimeStatus() === 'ok' ? 'running' : 'installed_not_running';
  }

  const hasEnv = fs.existsSync(path.join(projectRoot, '.env'));

  const authDir = path.join(projectRoot, 'store', 'auth');
  const hasAuth = fs.existsSync(authDir) && fs.readdirSync(authDir).length > 0;

  let hasRegisteredGroups = false;
  if (fs.existsSync(path.join(DATA_DIR, 'registered_groups.json'))) {
    hasRegisteredGroups = true;
  } else {
    const dbPath = path.join(STORE_DIR, 'messages.db');
    if (fs.existsSync(dbPath)) {
      try {
        const db = new Database(dbPath, { readonly: true });
        const row = db.prepare('SELECT COUNT(*) as count FROM registered_groups').get() as { count: number };
        if (row.count > 0) hasRegisteredGroups = true;
        db.close();
      } catch {}
    }
  }

  const homedir = (await import('os')).homedir();
  const openClawPath = fs.existsSync(path.join(homedir, '.openclaw'))
    ? path.join(homedir, '.openclaw')
    : fs.existsSync(path.join(homedir, '.clawdbot'))
      ? path.join(homedir, '.clawdbot')
      : null;

  log.info('Environment check complete', {
    platform,
    wsl,
    containerRuntime,
    containerRuntimeBin: CONTAINER_RUNTIME_BIN,
    hasEnv,
    hasAuth,
    hasRegisteredGroups,
    openClawPath,
  });

  emitStatus('CHECK_ENVIRONMENT', {
    PLATFORM: platform,
    IS_WSL: wsl,
    IS_HEADLESS: headless,
    CONTAINER_RUNTIME_BIN,
    DOCKER: containerRuntime,
    HAS_ENV: hasEnv,
    HAS_AUTH: hasAuth,
    HAS_REGISTERED_GROUPS: hasRegisteredGroups,
    OPENCLAW_PATH: openClawPath ?? 'none',
    STATUS: 'success',
    LOG: 'logs/setup.log',
  });
}
