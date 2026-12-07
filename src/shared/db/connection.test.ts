import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { closeDb, initDb } from './connection.js';

describe('central database connection', () => {
  it('opens an existing database read-only without creating WAL sidecars', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'central-db-readonly-'));
    const dbPath = path.join(directory, 'central.db');
    try {
      const seed = new Database(dbPath);
      seed.exec(`CREATE TABLE evidence (value TEXT NOT NULL); INSERT INTO evidence VALUES ('kept')`);
      seed.close();

      const db = initDb(dbPath, { readonly: true });
      expect(db.prepare('SELECT value FROM evidence').pluck().get()).toBe('kept');
      closeDb();
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
      expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
    } finally {
      closeDb();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('initializes WAL when several new processes open the same empty database', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'central-db-open-'));
    const dbPath = path.join(directory, 'central.db');
    const barrierPath = path.join(directory, 'barrier');
    const connectionUrl = pathToFileURL(path.resolve('src/shared/db/connection.ts')).href;
    const script = `
      import fs from 'fs';
      import { initDb, closeDb } from ${JSON.stringify(connectionUrl)};
      const [dbPath, barrierPath, childId] = process.argv.slice(1);
      fs.writeFileSync(barrierPath + '.' + childId + '.ready', 'ready');
      while (!fs.existsSync(barrierPath + '.go')) await new Promise((resolve) => setTimeout(resolve, 5));
      initDb(dbPath);
      closeDb();
    `;
    const childIds = ['a', 'b', 'c', 'd'];
    const states = new Map<string, { exited: boolean; error?: Error }>();
    const children = childIds.map(
      (childId) =>
        new Promise<void>((resolve, reject) => {
          states.set(childId, { exited: false });
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', '--input-type=module', '--eval', script, dbPath, barrierPath, childId],
            { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'] },
          );
          let stderr = '';
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.on('error', (error) => {
            states.set(childId, { exited: true, error });
            reject(error);
          });
          child.on('exit', (code) => {
            const error = code === 0 ? undefined : new Error(`connection child ${childId} exited ${code}: ${stderr}`);
            states.set(childId, { exited: true, error });
            if (error) reject(error);
            else resolve();
          });
        }),
    );

    try {
      const deadline = Date.now() + 10_000;
      while (!childIds.every((childId) => fs.existsSync(`${barrierPath}.${childId}.ready`))) {
        const earlyFailure = [...states.values()].find((state) => state.exited && state.error)?.error;
        if (earlyFailure) throw earlyFailure;
        if (Date.now() > deadline) throw new Error('connection children did not reach the start barrier');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      fs.writeFileSync(`${barrierPath}.go`, 'go');
      await Promise.all(children);

      const verifyDb = new Database(dbPath, { readonly: true });
      expect(verifyDb.pragma('journal_mode', { simple: true })).toBe('wal');
      verifyDb.close();
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 20_000);
});
