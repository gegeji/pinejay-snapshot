import type Database from 'better-sqlite3';

import type { WikiPageEntityView } from '../../shared/contracts/shared/wiki-wire.js';
import { wikiDb } from './db.js';
import { touchPage, WikiInputError } from './store.js';

export const MAX_PAGE_ENTITIES = 12;
const MAX_NOTE = 120;
const LINKABLE = new Set(['person', 'group', 'organization', 'occurrence']);

export interface LinkedEntity {
  readonly id: number;
  readonly type: string;
  readonly displayName: string;
  readonly live: boolean;
}

export type EntityLookup = (ids: readonly number[]) => Map<number, LinkedEntity | null>;

interface EntityRow {
  page_id: string;
  entity_id: number;
  note: string;
  display_name: string;
  position: number;
}

function activePageId(db: Database.Database, pageId: unknown): string {
  const row =
    typeof pageId === 'string'
      ? (db.prepare(`SELECT id FROM pages WHERE id = ? AND status = 'active'`).get(pageId) as
          { id: string } | undefined)
      : undefined;
  if (!row) throw new WikiInputError('page-not-found', `No page ${String(pageId)}`);
  return row.id;
}

export function setPageEntities(
  db: Database.Database,
  input: { pageId: unknown; entities: unknown },
  lookup: EntityLookup | null,
  now: Date,
): { count: number } {
  if (!lookup) throw new WikiInputError('basis-rejected', 'Chronicle is not available on this install');
  if (!Array.isArray(input.entities) || input.entities.length > MAX_PAGE_ENTITIES) {
    throw new WikiInputError('invalid', `entities is a list of up to ${MAX_PAGE_ENTITIES} { entityId, note }`);
  }
  const entries = (input.entities as { entityId?: unknown; note?: unknown }[]).map((entry, index) => {
    const id = entry?.entityId;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      throw new WikiInputError('invalid', `entities[${index}].entityId is a Chronicle entity id`);
    }
    const note = typeof entry.note === 'string' ? entry.note.trim() : '';
    if (!note || note.length > MAX_NOTE) {
      throw new WikiInputError(
        'invalid',
        `entities[${index}].note is one sentence of up to ${MAX_NOTE} characters on the concrete link`,
      );
    }
    return { id, note };
  });
  const answers = lookup(entries.map((entry) => entry.id));
  const resolved = entries.map((entry, index) => {
    const answer = answers.get(entry.id);
    if (!answer)
      throw new WikiInputError('source-not-found', `entities[${index}]: Chronicle has no entity ${entry.id}`);
    if (!LINKABLE.has(answer.type)) {
      throw new WikiInputError(
        'invalid',
        `entities[${index}]: entity ${entry.id} is a ${answer.type}; only people, groups, organisations and occurrences are linked`,
      );
    }
    return { id: answer.id, note: entry.note, displayName: answer.displayName };
  });
  const seen = new Set<number>();
  return db.transaction(() => {
    const pageId = activePageId(db, input.pageId);
    db.prepare('DELETE FROM page_entities WHERE page_id = ?').run(pageId);
    const insert = db.prepare(
      `INSERT INTO page_entities (page_id, entity_id, note, display_name, position, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    let position = 0;
    for (const entry of resolved) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      insert.run(pageId, entry.id, entry.note, entry.displayName, position, now.toISOString());
      position += 1;
    }
    touchPage(db, pageId, now.toISOString());
    return { count: seen.size };
  })();
}

export function registeredPageEntities(
  db: Database.Database,
  pageId: string,
): { entityId: number; note: string; name: string }[] {
  return (db.prepare('SELECT * FROM page_entities WHERE page_id = ? ORDER BY position').all(pageId) as EntityRow[]).map(
    (row) => ({ entityId: row.entity_id, note: row.note, name: row.display_name }),
  );
}

export function pageEntitiesView(
  db: Database.Database,
  pageId: string,
  lookup: EntityLookup | null,
): WikiPageEntityView[] {
  if (!lookup) return [];
  const rows = db.prepare('SELECT * FROM page_entities WHERE page_id = ? ORDER BY position').all(pageId) as EntityRow[];
  if (rows.length === 0) return [];
  const answers = lookup(rows.map((row) => row.entity_id));
  const shown = new Set<number>();
  const views: WikiPageEntityView[] = [];
  for (const row of rows) {
    const answer = answers.get(row.entity_id);
    if (!answer || !answer.live || !LINKABLE.has(answer.type) || shown.has(answer.id)) continue;
    shown.add(answer.id);
    views.push({
      entityId: answer.id,
      kind: answer.type === 'occurrence' ? 'occurrence' : 'entity',
      type: answer.type as WikiPageEntityView['type'],
      name: answer.displayName,
      note: row.note,
    });
  }
  return views;
}

export interface WikiTopicForChronicle {
  readonly entityId: number;
  readonly pageId: string;
  readonly title: string;
  readonly note: string;
  readonly updatedAt: string;
}

export function wikiTopicsForEntities(ids: readonly number[]): WikiTopicForChronicle[] {
  if (ids.length === 0) return [];
  const rows = wikiDb()
    .prepare(
      `SELECT pe.entity_id, p.id AS page_id, p.title, pe.note, p.updated_at
       FROM page_entities pe JOIN pages p ON p.id = pe.page_id
       WHERE p.status = 'active' AND pe.entity_id IN (SELECT value FROM json_each(?))
       ORDER BY p.updated_at DESC, p.id`,
    )
    .all(JSON.stringify([...new Set(ids)])) as {
    entity_id: number;
    page_id: string;
    title: string;
    note: string;
    updated_at: string;
  }[];
  const seen = new Set<string>();
  const topics: WikiTopicForChronicle[] = [];
  for (const row of rows) {
    if (seen.has(row.page_id)) continue;
    seen.add(row.page_id);
    topics.push({
      entityId: row.entity_id,
      pageId: row.page_id,
      title: row.title,
      note: row.note,
      updatedAt: row.updated_at,
    });
  }
  return topics;
}
