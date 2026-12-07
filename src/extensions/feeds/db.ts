import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

import { feedDbPath, feedsHost } from './host-context.js';
import { applyMigrations } from './migrations/index.js';

function defaultPath(): string {
  return feedDbPath(feedsHost.get().install);
}

export function openFeedDb(filePath: string = defaultPath()): Database.Database {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const db = new Database(filePath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    applyMigrations(db);
    return db;
  } catch (startupError) {
    try {
      db.close();
    } catch (closeError) {
      throw new AggregateError(
        [startupError, closeError],
        `Feed database failed to initialize and its partial handle failed to close: ${filePath}`,
        { cause: closeError },
      );
    }
    throw startupError;
  }
}

export function closeFeedDb(db: Database.Database): void {
  db.close();
}

let singleton: Database.Database | undefined;
let acceptingStarts = true;

class FeedDbStartupStoppedError extends Error {
  constructor() {
    super('Feed database startup stopped because host shutdown has begun');
    this.name = 'FeedDbStartupStoppedError';
  }
}

export function startFeedDb(filePath?: string): Database.Database {
  if (!acceptingStarts) throw new FeedDbStartupStoppedError();
  singleton ??= openFeedDb(filePath);
  return singleton;
}

export function getFeedDb(): Database.Database {
  return startFeedDb();
}

export function shutdownFeedDb(): { closed: boolean } {
  acceptingStarts = false;
  if (!singleton) return { closed: false };
  const db = singleton;
  db.close();
  singleton = undefined;
  return { closed: true };
}

export function resetFeedDbForTest(): void {
  if (feedsHost.get().settings.get('NODE_ENV', { source: 'process' }) !== 'test')
    throw new Error('Feed database lifecycle reset is test-only');
  if (singleton) throw new Error('Cannot reset a live Feed database; shut it down first');
  acceptingStarts = true;
}
