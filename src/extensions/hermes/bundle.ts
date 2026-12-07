import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { readSectionSync } from '../feedback/curation-rules-io.js';
import { readSessionDigest, renderSessionIndex, type SessionDigest } from './session-digest.js';
import type { HermesInputCounts } from './types.js';

export interface BuildHermesWeeklyBundleInput {
  now: Date;
  chronicleDbPath: string;
  userProfilePath: string;
  feedDbPath: string;
  timezone: string;
  curationRulesPath?: string;
  sessionDigestDir?: string;
  reviewLedger?: { markdown: string; count: number };
}

export interface HermesWeeklyBundle {
  markdown: string;
  counts: HermesInputCounts;
  gammaSources: number;
  window: WeeklyWindow;
  weekday: string;
  digest: SessionDigest | { missing: string };
}

export interface WeeklyWindow {
  startDate: string;
  endDate: string;
}

export function nestHeadings(text: string): string {
  return text.replace(/^#{1,2}(?= )/gm, '###');
}

export function buildHermesWeeklyBundle(input: BuildHermesWeeklyBundleInput): HermesWeeklyBundle {
  const window = buildWeeklyWindow(input.now, input.timezone);
  const chronicle = readChronicle(input.chronicleDbPath, window);
  const profile = readTextOrOmission(input.userProfilePath);
  const feed = readFeed(input.feedDbPath, window);
  const feedbackTable = readFeedbackTable(input.feedDbPath, input.now);
  const gammaPatterns = readGammaSourcePatterns(input.feedDbPath, input.now);
  const autoSection = readAutoSection(input.curationRulesPath);
  const sessions = readSessions(input.sessionDigestDir, input.now);
  const lookback = readLookback(input.chronicleDbPath, window);
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: input.timezone, weekday: 'long' }).format(input.now);

  const markdown = [
    '# Hermes Weekly Bundle',
    '',
    `run_weekday: ${weekday} (${input.timezone})${weekday === 'Sunday' ? ' — weekly run: lookback items are accepted today' : ''}`,
    '',
    `generated_at: ${input.now.toISOString()}`,
    `timezone: ${input.timezone}`,
    `window_start_date: ${window.startDate}`,
    `window_end_date: ${window.endDate}`,
    '',
    '## Counts',
    '',
    `- chronicle_statements: ${chronicle.statements.length}`,
    `- chronicle_occurrences: ${chronicle.occurrences.length}`,
    `- feed_briefings: ${feed.briefings.length}`,
    '',
    '## Chronicle',
    '',
    nestHeadings(chronicle.markdown),
    '',
    '## User Profile',
    '',
    nestHeadings(profile),
    '',
    '## Feed Context',
    '',
    nestHeadings(feed.markdown),
    '',
    '## Feedback 表回顾 (过去 7 天)',
    '',
    nestHeadings(feedbackTable),
    '',
    '## γ 负反馈来源聚合 (过去 30 天, ≥5 条)',
    '',
    nestHeadings(gammaPatterns.markdown),
    '',
    '## 反馈自动追加 节当前内容',
    '',
    nestHeadings(autoSection),
    '',
    '## Review Ledger (last 60 days)',
    '',
    nestHeadings(input.reviewLedger?.markdown ?? '- Omission: review ledger not provided'),
    '',
    '## Chronicle Look-back',
    '',
    nestHeadings(lookback),
    '',
    '## Sessions (nMem, last 7 days)',
    '',
    sessions.markdown,
    '',
  ].join('\n');

  return {
    markdown,
    counts: {
      chronicle_statements: chronicle.statements.length,
      chronicle_occurrences: chronicle.occurrences.length,
      feed_briefings: feed.briefings.length,
      session_threads: sessions.threads,
      review_items: input.reviewLedger?.count ?? 0,
    },
    gammaSources: gammaPatterns.sources,
    window,
    weekday,
    digest: sessions.digest,
  };
}

function readChronicle(
  dbPath: string,
  window: WeeklyWindow,
): { statements: unknown[]; occurrences: unknown[]; markdown: string } {
  return withReadonlyDb(
    dbPath,
    () => ({ statements: [], occurrences: [], markdown: `- Omission: ${path.basename(dbPath)} missing` }),
    (db) => {
      const statements = readRows(
        db,
        `SELECT s.id, s.content, s.kind, s.said_at, s.valid_from, s.valid_to,
                s.holder_id, holder.display_name AS holder, s.rank, s.fragment_id, s.occurrence_id
           FROM statements s LEFT JOIN entities holder ON holder.id = s.holder_id
          WHERE s.said_at BETWEEN ? AND ? AND s.retracted_at IS NULL
          ORDER BY s.said_at DESC, s.id DESC
          LIMIT 20`,
        [window.startDate, window.endDate],
      );
      const occurrences = readRows(
        db,
        `SELECT id, display_name AS title, canonical_name, first_mentioned AS created_at
           FROM entities WHERE type = 'occurrence' AND merged_into IS NULL
            AND substr(first_mentioned, 1, 10) BETWEEN ? AND ?
          ORDER BY first_mentioned DESC, id DESC
          LIMIT 20`,
        [window.startDate, window.endDate],
      );
      return {
        statements: statements.rows,
        occurrences: occurrences.rows,
        markdown: `### Statements said this week\n\n${statements.markdown}\n\n### Occurrences created this week\n\n${occurrences.markdown}`,
      };
    },
  );
}

function readSessions(
  dir: string | undefined,
  now: Date,
): { threads: number; markdown: string; digest: SessionDigest | { missing: string } } {
  if (!dir) {
    const missing = 'session digest directory not configured';
    return { threads: 0, markdown: `- Omission: ${missing}`, digest: { missing } };
  }
  try {
    const digest = readSessionDigest(dir, now);
    return {
      threads: 'missing' in digest ? 0 : digest.threads.length,
      markdown: renderSessionIndex(digest),
      digest,
    };
  } catch (err) {
    const missing = `session digest unreadable: ${err instanceof Error ? err.message : String(err)}`;
    return { threads: 0, markdown: `- Omission: ${missing}`, digest: { missing } };
  }
}

function readLookback(dbPath: string, window: WeeklyWindow): string {
  return withReadonlyDb(
    dbPath,
    () => `- Omission: ${path.basename(dbPath)} missing`,
    (db) => {
      const lastYear = readRows(
        db,
        `SELECT e.id, e.display_name AS title,
                COALESCE((SELECT MIN(s.valid_from) FROM statements s
                           WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL), '') AS happened
           FROM entities e
          WHERE e.type = 'occurrence' AND e.merged_into IS NULL
            AND substr(COALESCE((SELECT MIN(s.valid_from) FROM statements s
                                  WHERE s.occurrence_id = e.id AND s.retracted_at IS NULL), ''), 1, 10) BETWEEN ? AND ?
          ORDER BY happened, e.id
          LIMIT 20`,
        [shiftYear(window.startDate, -1), shiftYear(window.endDate, -1)],
      );
      const links = readRows(
        db,
        `SELECT l.kind, a.id AS said_id, substr(a.said_at, 1, 10) AS said_on, a.content AS said,
                b.id AS earlier_id, substr(b.said_at, 1, 10) AS earlier_on, b.content AS earlier
           FROM statement_links l
           JOIN statements a ON a.id = l.from_id
           JOIN statements b ON b.id = l.to_id
          WHERE l.kind IN ('retells', 'corrects')
            AND substr(a.said_at, 1, 10) BETWEEN ? AND ?
            AND a.retracted_at IS NULL AND b.retracted_at IS NULL
          ORDER BY a.said_at DESC, l.id DESC
          LIMIT 20`,
        [window.startDate, window.endDate],
      );
      const dormant = readRows(
        db,
        `WITH mentions AS (
           SELECT subject_id AS entity_id, said_at FROM statements WHERE retracted_at IS NULL
           UNION ALL
           SELECT object_id, said_at FROM statements WHERE retracted_at IS NULL AND object_id IS NOT NULL
         )
         SELECT ent.id, ent.display_name, COUNT(*) AS statement_count, MAX(m.said_at) AS last_said_at
           FROM entities ent JOIN mentions m ON m.entity_id = ent.id
          WHERE ent.id != 1 AND ent.merged_into IS NULL AND ent.type = 'person'
          GROUP BY ent.id
         HAVING COUNT(*) >= 2 AND substr(MAX(m.said_at), 1, 10) < ?
          ORDER BY statement_count DESC
          LIMIT 15`,
        [subtractCalendarDays(window.endDate, 30)],
      );
      return [
        '### Same week last year',
        '',
        lastYear.markdown,
        '',
        '### Retold or corrected this week',
        '',
        links.markdown,
        '',
        '### People not mentioned for 30 days',
        '',
        dormant.markdown,
      ].join('\n');
    },
  );
}

function shiftYear(dateText: string, years: number): string {
  const [year, month, day] = dateText.split('-').map(Number);
  const date = new Date(Date.UTC(year + years, month - 1, day));
  return date.toISOString().slice(0, 10);
}

function readFeed(dbPath: string, window: WeeklyWindow): { briefings: unknown[]; markdown: string } {
  return withReadonlyDb(
    dbPath,
    () => ({ briefings: [], markdown: `- Omission: ${path.basename(dbPath)} missing` }),
    (db) => {
      const briefings = readRows(
        db,
        `SELECT briefing_date, sent_at, item_count, exploration_count, silent, substr(content_md, 1, 1200) AS content_md
           FROM feed_briefings
          WHERE briefing_date BETWEEN ? AND ?
          ORDER BY sent_at DESC, briefing_date DESC, content_md DESC
          LIMIT 7`,
        [window.startDate, window.endDate],
      );
      return { briefings: briefings.rows, markdown: briefings.markdown };
    },
  );
}

function readFeedbackTable(dbPath: string, now: Date): string {
  return withReadonlyDb(
    dbPath,
    () => `- Omission: ${path.basename(dbPath)} missing`,
    (db) => {
      const cutoff = new Date(now.getTime() - 7 * 86_400_000).toISOString();
      let rows: Array<{
        source: string;
        kind: string;
        derived_rule_id: string | null;
        ts: string;
        raw_text: string | null;
        item_ids: string | null;
      }>;
      try {
        rows = db
          .prepare(
            `SELECT source, kind, derived_rule_id, ts, raw_text, item_ids
               FROM feedback
              WHERE ts > ?
                AND undone_at IS NULL
              ORDER BY ts DESC`,
          )
          .all(cutoff) as typeof rows;
      } catch (err) {
        return `- Query error: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (rows.length === 0) return '(no feedback in the last 7 days)';
      return rows
        .map((row) => {
          const ruleId = row.derived_rule_id ?? '(no rule)';
          const text = row.raw_text ? ` — ${row.raw_text.slice(0, 80)}` : '';
          const attribution = resolveFeedbackAttribution(db, row.item_ids);
          return `- ${row.source} ${row.kind}${attribution} ${ruleId} ${row.ts}${text}`;
        })
        .join('\n');
    },
  );
}

function readGammaSourcePatterns(dbPath: string, now: Date): { markdown: string; sources: number } {
  const PATTERN_THRESHOLD = 5;
  return withReadonlyDb(
    dbPath,
    () => ({ markdown: `- Omission: ${path.basename(dbPath)} missing`, sources: 0 }),
    (db) => {
      const cutoff = new Date(now.getTime() - 30 * 86_400_000).toISOString();
      let rows: Array<{ id: number; item_ids: string | null }>;
      try {
        rows = db
          .prepare(
            `SELECT id, item_ids
               FROM feedback
              WHERE source = 'gamma' AND kind = 'negative' AND undone_at IS NULL AND ts > ?
              ORDER BY ts DESC`,
          )
          .all(cutoff) as typeof rows;
      } catch (err) {
        return { markdown: `- Query error: ${err instanceof Error ? err.message : String(err)}`, sources: 0 };
      }
      if (rows.length === 0) return { markdown: '(no γ negative feedback in the last 30 days)', sources: 0 };

      let resolveSource: ReturnType<Database.Database['prepare']>;
      try {
        resolveSource = db.prepare(
          `SELECT fs.id AS source_id, fs.display_name AS name
             FROM feed_items fi
             LEFT JOIN feed_sources fs ON fs.id = fi.source_id
            WHERE fi.id = ?
            LIMIT 1`,
        );
      } catch (err) {
        return { markdown: `- Query error: ${err instanceof Error ? err.message : String(err)}`, sources: 0 };
      }
      const bySource = new Map<string, { name: string; feedbackIds: number[] }>();
      for (const row of rows) {
        let firstId: number | undefined;
        try {
          const ids = JSON.parse(row.item_ids ?? 'null') as unknown;
          if (Array.isArray(ids) && typeof ids[0] === 'number') firstId = ids[0];
        } catch {
          continue;
        }
        if (firstId === undefined) continue;
        let src: { source_id: number | null; name: string | null } | undefined;
        try {
          src = resolveSource.get(firstId) as typeof src;
        } catch {
          continue;
        }
        if (!src || src.source_id === null) continue;
        const key = String(src.source_id);
        const entry = bySource.get(key) ?? { name: src.name ?? `source#${src.source_id}`, feedbackIds: [] };
        entry.feedbackIds.push(row.id);
        bySource.set(key, entry);
      }

      const candidates = [...bySource.values()]
        .filter((e) => e.feedbackIds.length >= PATTERN_THRESHOLD)
        .sort((a, b) => b.feedbackIds.length - a.feedbackIds.length);
      if (candidates.length === 0) {
        return { markdown: `(no source reached ${PATTERN_THRESHOLD}+ γ negatives in 30 days)`, sources: 0 };
      }
      const markdown = candidates
        .map(
          (c) => `- source=${c.name}: ${c.feedbackIds.length} 条 γ 负反馈 (feedback ids: ${c.feedbackIds.join(',')})`,
        )
        .join('\n');
      return { markdown, sources: candidates.length };
    },
  );
}

function resolveFeedbackAttribution(db: Database.Database, itemIdsJson: string | null): string {
  if (!itemIdsJson) return '';
  let firstId: number | undefined;
  try {
    const ids = JSON.parse(itemIdsJson) as unknown;
    if (Array.isArray(ids) && typeof ids[0] === 'number') firstId = ids[0];
  } catch {
    return '';
  }
  if (firstId === undefined) return '';
  try {
    const row = db
      .prepare(
        `SELECT fs.display_name AS source_name,
                fi.title AS title,
                (SELECT recommendation FROM feed_scores
                  WHERE item_id = fi.id AND tier = 1
                  ORDER BY scored_at DESC, id DESC LIMIT 1) AS recommendation
           FROM feed_items fi
           LEFT JOIN feed_sources fs ON fs.id = fi.source_id
          WHERE fi.id = ?
          LIMIT 1`,
      )
      .get(firstId) as { source_name: string | null; title: string | null; recommendation: string | null } | undefined;
    if (!row) return '';
    const sourceName = row.source_name?.trim();
    const label = (row.recommendation?.trim() || row.title?.trim() || '').slice(0, 60);
    const sourcePart = sourceName ? ` source=${sourceName}` : '';
    const itemPart = label ? ` item="${label}"` : '';
    return `${sourcePart}${itemPart}`;
  } catch {
    return '';
  }
}

function readAutoSection(curationRulesPath: string | undefined): string {
  if (!curationRulesPath) return '- Omission: curationRulesPath not provided';
  if (!fs.existsSync(curationRulesPath)) {
    return `- Omission: ${path.basename(curationRulesPath)} missing`;
  }
  try {
    const body = readSectionSync(curationRulesPath, '反馈自动追加').trim();
    return body.length === 0 ? '(empty)' : body;
  } catch (err) {
    return `- Read error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function readTextOrOmission(filePath: string): string {
  if (!fs.existsSync(filePath)) return `- Omission: ${path.basename(filePath)} missing`;
  return fs.readFileSync(filePath, 'utf8').slice(0, 8000);
}

function withReadonlyDb<T>(dbPath: string, onMissing: () => T, fn: (db: Database.Database) => T): T {
  if (!fs.existsSync(dbPath)) return onMissing();
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function readRows(db: Database.Database, sql: string, params: unknown[] = []): { rows: unknown[]; markdown: string } {
  try {
    const rows = db.prepare(sql).all(...params);
    return { rows, markdown: renderRows(rows) };
  } catch (err) {
    return { rows: [], markdown: `- Query error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function renderRows(rows: unknown[]): string {
  if (rows.length === 0) return '- None';
  return rows.map((row) => `- ${JSON.stringify(row)}`).join('\n');
}

function buildWeeklyWindow(now: Date, timezone: string): WeeklyWindow {
  const endDate = formatDateInTimezone(now, timezone);
  return {
    startDate: subtractCalendarDays(endDate, 6),
    endDate,
  };
}

function subtractCalendarDays(dateText: string, days: number): string {
  const [year, month, day] = dateText.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

function formatDateInTimezone(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
