import type { Migration } from './index.js';

const PUNCTUATION = '[\\s，,、:：;；。.\\-]*';
const LEADING = [
  new RegExp(`^\\s*(?:message|msg)[\\s_-]?\\d+\\s*继续\\s*m\\d+${PUNCTUATION}`, 'i'),
  new RegExp(`^\\s*回应\\s*(?:message|msg)[\\s_-]?\\d+${PUNCTUATION}`, 'i'),
];

const fold = (text: string): string => text.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

function strip(summary: string): string {
  const text = fold(summary);
  for (const pattern of LEADING) {
    const match = pattern.exec(text);
    if (!match) continue;
    const rest = summary.slice(match[0].length).trim();
    return rest ? rest : summary;
  }
  return summary;
}

const SUMMARY_HOLDERS: ReadonlyArray<ReadonlyArray<string>> = [[], ['delivery'], ['update', 'delivery']];

function cleanedJson(raw: string): { json: string; original: string; cleaned: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  let original: string | null = null;
  let cleaned: string | null = null;
  for (const path of SUMMARY_HOLDERS) {
    let holder: unknown = value;
    for (const key of path)
      holder = typeof holder === 'object' && holder !== null ? (holder as Record<string, unknown>)[key] : null;
    if (typeof holder !== 'object' || holder === null || Array.isArray(holder)) continue;
    const record = holder as Record<string, unknown>;
    if (typeof record.summary !== 'string') continue;
    const next = strip(record.summary);
    if (next === record.summary) continue;
    original ??= record.summary;
    cleaned ??= next;
    record.summary = next;
  }
  return original === null || cleaned === null ? null : { json: JSON.stringify(value), original, cleaned };
}

export const migration132StripInternalRefsFromLearningSummaries: Migration = {
  version: 132,
  name: 'learning-summary-internal-refs',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS learning_summary_corrections (
        source_table     TEXT NOT NULL,
        source_id        TEXT NOT NULL,
        original_summary TEXT NOT NULL,
        cleaned_summary  TEXT NOT NULL,
        corrected_at     TEXT NOT NULL,
        PRIMARY KEY (source_table, source_id)
      );
    `);
    const record = db.prepare(
      `INSERT OR IGNORE INTO learning_summary_corrections
         (source_table, source_id, original_summary, cleaned_summary, corrected_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const now = new Date().toISOString();

    const ledger = db
      .prepare(`SELECT operation_id, delivery_json FROM learning_delivery_ledger WHERE delivery_json LIKE '%summary%'`)
      .all() as Array<{ operation_id: string; delivery_json: string }>;
    const setLedger = db.prepare('UPDATE learning_delivery_ledger SET delivery_json = ? WHERE operation_id = ?');
    for (const row of ledger) {
      const fixed = cleanedJson(row.delivery_json);
      if (!fixed) continue;
      record.run('learning_delivery_ledger', row.operation_id, fixed.original, fixed.cleaned, now);
      setLedger.run(fixed.json, row.operation_id);
    }

    const frontiers = db
      .prepare(
        `SELECT course_key, learner_key, last_delivery_json FROM learning_frontiers WHERE last_delivery_json LIKE '%summary%'`,
      )
      .all() as Array<{ course_key: string; learner_key: string; last_delivery_json: string }>;
    const setFrontier = db.prepare(
      'UPDATE learning_frontiers SET last_delivery_json = ? WHERE course_key = ? AND learner_key = ?',
    );
    for (const row of frontiers) {
      const fixed = cleanedJson(row.last_delivery_json);
      if (!fixed) continue;
      record.run('learning_frontiers', `${row.course_key}|${row.learner_key}`, fixed.original, fixed.cleaned, now);
      setFrontier.run(fixed.json, row.course_key, row.learner_key);
    }
  },
};
