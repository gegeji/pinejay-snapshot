import type Database from 'better-sqlite3';

import { log } from '../../log.js';
import { correctUsageHistory, legacyClaudeRowCount } from '../usage-history-correction.js';
import { sessionRecordEvidence, sessionsDirBeside } from '../usage-history-evidence.js';
import type { Migration } from './index.js';

export const migration123CorrectHistoricalClaudeUsage: Migration = {
  version: 123,
  name: 'usage-history-correction',
  up(db: Database.Database) {
    const sessionsDir = sessionsDirBeside(db.name);
    const legacyRows = legacyClaudeRowCount(db);
    if (!sessionsDir && legacyRows > 0) {
      throw new Error(
        `usage-history-correction: ${legacyRows} historical Claude rows need the session records, but no v2-sessions directory was found beside ${db.name || '(unnamed database)'}`,
      );
    }
    const evidence = sessionsDir ? sessionRecordEvidence(sessionsDir) : null;
    const result = correctUsageHistory(db, { evidence });
    const unreadableFiles = evidence?.unreadable?.() ?? [];
    log.info('Usage history corrected', { ...result, sessionsDir });
    if (unreadableFiles.length > 0) {
      log.warn('Usage history correction could not read session records; their rows keep their values', {
        files: unreadableFiles,
        rows: result.unreadable,
      });
    }
  },
};
