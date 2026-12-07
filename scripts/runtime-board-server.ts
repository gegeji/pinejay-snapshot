import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DATA_DIR } from '../src/shared/config.js';
import { initDb } from '../src/shared/db/connection.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import { startRuntimeBoardServer } from '../src/core/runtime-board/server.js';

const dataDir = process.env.NANOCLAW_DATA_DIR ?? DATA_DIR;
mkdirSync(dataDir, { recursive: true });

const dbPath = join(dataDir, 'v2.db');
mkdirSync(resolve(dbPath, '..'), { recursive: true });

const db = initDb(dbPath);
runMigrations(db);

const port = Number(process.env.RUNTIME_BOARD_PORT ?? '3010');

const webDistDir = resolve(process.cwd(), 'web/dist');

startRuntimeBoardServer({ host: '127.0.0.1', port, webDistDir })
  .then(() => {
    console.log(`[runtime-board-test] listening on http://127.0.0.1:${port}`);
  })
  .catch((err: unknown) => {
    console.error('[runtime-board-test] failed to start', err);
    process.exit(1);
  });
