import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { configureConnectionForTest, getWritableDb, _resetConnectionForTest } from './connection.js';
import { applyInitSchema, applyMigrations } from './schema.js';

export interface ChronicleTestDb {
  testDir: string;
  dbPath: string;
}

let migratedImage: Buffer | null = null;

function migratedChronicleImage(): Buffer {
  if (migratedImage) return migratedImage;
  const buildDir = mkdtempSync(path.join(tmpdir(), 'chronicle-template-'));
  try {
    configureConnectionForTest({ dbPath: path.join(buildDir, 'chronicle.db') });
    const db = getWritableDb();
    applyInitSchema(db);
    applyMigrations(db);
    migratedImage = db.serialize();
  } finally {
    _resetConnectionForTest();
    rmSync(buildDir, { recursive: true, force: true });
  }
  return migratedImage;
}

export function writeMigratedChronicleDb(dbPath: string): void {
  writeFileSync(dbPath, migratedChronicleImage());
}

export function openMigratedChronicleDb(dbPath: string): void {
  writeMigratedChronicleDb(dbPath);
  configureConnectionForTest({ dbPath });
  getWritableDb();
}

export function setupChronicleTestDb(prefix: string): ChronicleTestDb {
  const testDir = mkdtempSync(path.join(tmpdir(), prefix));
  const dbPath = path.join(testDir, 'chronicle.db');
  openMigratedChronicleDb(dbPath);
  return { testDir, dbPath };
}

export function teardownChronicleTestDb(testDir: string): void {
  _resetConnectionForTest();
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
}
