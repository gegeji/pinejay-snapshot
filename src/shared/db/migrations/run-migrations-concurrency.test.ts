import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { migrations } from './index.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('runMigrations process concurrency', () => {
  it('rechecks a pending migration under the writer lock', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-race-'));
    temporaryDirectories.push(directory);
    const dbPath = path.join(directory, 'central.db');
    const barrierPath = path.join(directory, 'barrier');
    const target = 'telegram-pairings';

    const seedDb = new Database(dbPath);
    seedDb.exec(`
      CREATE TABLE schema_version (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_schema_version_name ON schema_version(name);
    `);
    const insert = seedDb.prepare('INSERT INTO schema_version (version, name, applied) VALUES (?, ?, ?)');
    migrations
      .filter((migration) => migration.name !== target)
      .forEach((migration, index) => insert.run(index + 1, migration.name, new Date().toISOString()));
    seedDb.close();

    const migrationIndexUrl = pathToFileURL(path.resolve('src/shared/db/migrations/index.ts')).href;
    const childScript = `
      import fs from 'fs';
      import Database from 'better-sqlite3';
      import { runMigrations } from ${JSON.stringify(migrationIndexUrl)};
      const [dbPath, barrierPath, childId] = process.argv.slice(1);
      const db = new Database(dbPath);
      db.pragma('busy_timeout = 5000');
      const originalPrepare = db.prepare.bind(db);
      db.prepare = (sql) => {
        const statement = originalPrepare(sql);
        if (sql !== 'SELECT name FROM schema_version') return statement;
        const originalAll = statement.all.bind(statement);
        statement.all = (...args) => {
          const rows = originalAll(...args);
          fs.writeFileSync(barrierPath + '.' + childId + '.snapshot', 'snapshot');
          while (!fs.existsSync(barrierPath + '.snapshot-go')) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          }
          return rows;
        };
        return statement;
      };
      fs.writeFileSync(barrierPath + '.' + childId + '.ready', 'ready');
      while (!fs.existsSync(barrierPath + '.go')) await new Promise((resolve) => setTimeout(resolve, 5));
      runMigrations(db);
      db.close();
    `;
    const children = ['a', 'b'].map(
      (childId) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', '--input-type=module', '--eval', childScript, dbPath, barrierPath, childId],
            { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'] },
          );
          let stderr = '';
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.on('error', reject);
          child.on('exit', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`migration child ${childId} exited ${code}: ${stderr}`));
          });
        }),
    );

    const deadline = Date.now() + 10_000;
    while (!['a', 'b'].every((childId) => fs.existsSync(`${barrierPath}.${childId}.ready`))) {
      if (Date.now() > deadline) throw new Error('migration children did not reach the start barrier');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const gateDb = new Database(dbPath);
    gateDb.exec('BEGIN IMMEDIATE');
    fs.writeFileSync(`${barrierPath}.go`, 'go');
    while (!['a', 'b'].every((childId) => fs.existsSync(`${barrierPath}.${childId}.snapshot`))) {
      if (Date.now() > deadline) throw new Error('migration children did not take the pending snapshot');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    fs.writeFileSync(`${barrierPath}.snapshot-go`, 'go');
    gateDb.exec('COMMIT');
    gateDb.close();

    await Promise.all(children);

    const verifyDb = new Database(dbPath, { readonly: true });
    expect(verifyDb.prepare('SELECT COUNT(*) AS count FROM schema_version WHERE name = ?').get(target)).toEqual({
      count: 1,
    });
    verifyDb.close();
  }, 20_000);
});
