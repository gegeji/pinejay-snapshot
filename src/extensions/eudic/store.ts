import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { getDb } from '../../shared/db/connection.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { seededShuffle } from '../../shared/util/seeded-shuffle.js';
import { parseEudicCsvWords, resolveExportFile } from './csv-export.js';
import type { EudicWord } from './types.js';

export interface EudicSnapshotPage {
  available: boolean;
  total: number;
  words: EudicWord[];
  importedAt: string;
  fingerprint: string;
  mode: 'newest' | 'shuffle';
  batch?: { index: number; count: number };
}

function wordKey(word: string): string {
  return word.normalize('NFKC').trim().toLocaleLowerCase('en-US');
}

export function importNewestEudicExport(): { imported: boolean; count: number; sourceRemoved: boolean } {
  const file = resolveExportFile();
  if (!file) return { imported: false, count: 0, sourceRemoved: false };

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { imported: false, count: 0, sourceRemoved: false };
    throw err;
  }
  const fingerprint = crypto.createHash('sha256').update(bytes).digest('hex');
  const stat = fs.statSync(file);
  const db = getDb();
  const previous = db.prepare('SELECT fingerprint, row_count FROM eudic_imports WHERE active = 1').get() as
    { fingerprint: string; row_count: number } | undefined;
  const existing = db
    .prepare('SELECT id, row_count FROM eudic_imports WHERE fingerprint = ? AND active = 1')
    .get(fingerprint) as { id: string; row_count: number } | undefined;
  const operationId = newId('op');
  const auditBase = {
    actorKind: 'host' as const,
    actorId: 'eudic-importer',
    action: 'wordbank.eudic.import',
    targetKind: 'eudic_snapshot',
    targetId: fingerprint.slice(0, 16),
    operationId,
    redactionLevel: 'standard' as const,
    beforeHash: previous?.fingerprint ?? null,
    afterHash: fingerprint,
  };
  recordAuditEvent({ ...auditBase, status: 'requested', summary: `Import Eudic snapshot ${path.basename(file)}.` });

  try {
    let count = existing?.row_count ?? 0;
    if (!existing) {
      const words = parseEudicCsvWords(bytes.toString('utf8'));
      if (words.length === 0) throw new Error('Eudic export contains no valid words');
      const importId = newId('eudic');
      const importedAt = new Date().toISOString();
      db.transaction(() => {
        db.prepare('UPDATE eudic_imports SET active = 0 WHERE active = 1').run();
        db.prepare(
          `INSERT INTO eudic_imports
             (id, fingerprint, source_name, source_size, source_mtime, row_count, active, imported_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
        ).run(
          importId,
          fingerprint,
          path.basename(file),
          stat.size,
          Math.trunc(stat.mtimeMs),
          words.length,
          importedAt,
        );
        const insert = db.prepare(
          `INSERT INTO eudic_words (import_id, ordinal, word_key, word, phon, definition, context)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        words.forEach((word, ordinal) =>
          insert.run(importId, ordinal, wordKey(word.word), word.word, word.phon, word.exp, word.context),
        );
        db.prepare('DELETE FROM eudic_words WHERE import_id <> ?').run(importId);
        db.prepare('DELETE FROM eudic_imports WHERE id <> ?').run(importId);
        const readable = db
          .prepare(
            `SELECT COUNT(*) AS n FROM eudic_words w
             JOIN eudic_imports i ON i.id = w.import_id WHERE i.active = 1`,
          )
          .get() as { n: number };
        if (readable.n !== words.length) {
          throw new Error(`Eudic snapshot verification failed: expected ${words.length}, got ${readable.n}`);
        }
      })();
      count = words.length;
    }

    if (existing) {
      const readable = db
        .prepare(
          `SELECT COUNT(*) AS n FROM eudic_words w
           JOIN eudic_imports i ON i.id = w.import_id WHERE i.active = 1`,
        )
        .get() as { n: number };
      if (readable.n !== count)
        throw new Error(`Eudic snapshot verification failed: expected ${count}, got ${readable.n}`);
    }
    recordAuditEvent({
      ...auditBase,
      status: 'succeeded',
      summary: `${existing ? 'Verified existing' : 'Imported'} Eudic snapshot with ${count} entries.`,
      metadata: {
        previous_row_count: previous?.row_count ?? 0,
        row_count: count,
        source_size: stat.size,
      },
    });
    const cleanupOperationId = newId('op');
    const cleanupBase = {
      actorKind: 'host' as const,
      actorId: 'eudic-importer',
      action: 'wordbank.eudic.source_cleanup',
      targetKind: 'file',
      targetId: path.basename(file),
      operationId: cleanupOperationId,
      causationId: operationId,
      redactionLevel: 'standard' as const,
    };
    try {
      recordAuditEvent({ ...cleanupBase, status: 'requested', summary: 'Remove verified Eudic import CSV.' });
      const currentStat = fs.statSync(file);
      const unchangedIdentity =
        currentStat.dev === stat.dev &&
        currentStat.ino === stat.ino &&
        currentStat.size === stat.size &&
        currentStat.mtimeMs === stat.mtimeMs;
      const currentFingerprint = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      if (!unchangedIdentity || currentFingerprint !== fingerprint) {
        throw new Error('Eudic source changed during import; kept the newer CSV');
      }
      fs.unlinkSync(file);
      recordAuditEvent({ ...cleanupBase, status: 'succeeded', summary: 'Removed verified Eudic import CSV.' });
      return { imported: !existing, count, sourceRemoved: true };
    } catch (err) {
      recordAuditEvent({
        ...cleanupBase,
        status: 'failed',
        summary: err instanceof Error ? err.message : String(err),
      });
      return { imported: !existing, count, sourceRemoved: false };
    }
  } catch (err) {
    recordAuditEvent({
      ...auditBase,
      status: 'failed',
      summary: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export function readEudicSnapshot(
  limit: number,
  opts: { offset?: number; shuffle?: boolean; batch?: number } = {},
): EudicSnapshotPage {
  const db = getDb();
  const active = db
    .prepare('SELECT id, fingerprint, row_count, imported_at FROM eudic_imports WHERE active = 1')
    .get() as { id: string; fingerprint: string; row_count: number; imported_at: string } | undefined;
  if (!active) return { available: false, total: 0, words: [], importedAt: '', fingerprint: '', mode: 'newest' };

  const rows = db
    .prepare(
      `SELECT word, phon, definition AS exp, context
       FROM eudic_words WHERE import_id = ? ORDER BY ordinal ASC`,
    )
    .all(active.id) as Array<{ word: string; phon: string; exp: string; context: string }>;
  const all: EudicWord[] = rows.map((row) => ({ ...row, star: 0, addTime: '' }));
  if (!opts.shuffle) {
    const offset = Math.max(0, opts.offset ?? 0);
    return {
      available: true,
      total: active.row_count,
      words: all.slice(offset, offset + limit),
      importedAt: active.imported_at,
      fingerprint: active.fingerprint,
      mode: 'newest',
    };
  }
  const shuffled = seededShuffle(all, active.fingerprint);
  const count = Math.max(1, Math.ceil(shuffled.length / limit));
  const index = (((opts.batch ?? 0) % count) + count) % count;
  return {
    available: true,
    total: active.row_count,
    words: shuffled.slice(index * limit, index * limit + limit),
    importedAt: active.imported_at,
    fingerprint: active.fingerprint,
    mode: 'shuffle',
    batch: { index, count },
  };
}

export function readAllEudicWords(): EudicWord[] {
  return readEudicSnapshot(Number.MAX_SAFE_INTEGER).words;
}
