import Database from 'better-sqlite3';

import { initTestDb } from '../connection.js';
import { runMigrations } from '../migrations/index.js';

let migratedImage: Buffer | null = null;

export function migratedCentralDbImage(): Buffer {
  if (migratedImage) return migratedImage;
  const db = new Database(':memory:');
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    migratedImage = db.serialize();
  } finally {
    db.close();
  }
  return migratedImage;
}

export function initMigratedTestDb(): Database.Database {
  return initTestDb(migratedCentralDbImage());
}
