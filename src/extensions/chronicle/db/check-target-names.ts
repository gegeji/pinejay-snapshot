import type { Database } from 'better-sqlite3';

export interface TargetRef {
  kind: 'entity' | 'event' | 'fragment';
  id: number;
  name: string | null;
  type: string | null;
}

export interface TargetNames {
  refs: TargetRef[];
  relation?: string;
}

const RECORD_TABLE_KIND: Record<string, 'entity' | 'event'> = { entities: 'entity', events: 'event' };

const toId = (raw: string | undefined): number | null => (raw && /^\d+$/.test(raw) ? Number(raw) : null);

function idsOf(targetType: string, targetId: string): Array<{ kind: 'entity' | 'event' | 'fragment'; id: number }> {
  const parts = targetId.split(':');
  const one = (kind: 'entity' | 'event' | 'fragment', raw: string | undefined) => {
    const id = toId(raw);
    return id === null ? [] : [{ kind, id }];
  };
  switch (targetType) {
    case 'entity':
      return one('entity', targetId);
    case 'event':
      return one('event', targetId);
    case 'fragment':
      return one('fragment', targetId);
    case 'entity_pair':
      return [...one('entity', parts[0]), ...one('entity', parts[1])];
    case 'event_pair':
      return [...one('event', parts[0]), ...one('event', parts[1])];
    case 'entity_life_event':
      return [...one('entity', parts[0]), ...one('event', parts[1])];
    case 'record': {
      const kind = RECORD_TABLE_KIND[parts[0] ?? ''];
      return kind ? one(kind, parts[1]) : [];
    }
    default:
      return [];
  }
}

function hasTable(db: Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function resolveTargetNames(
  db: Database,
  targets: Array<{ targetType: string; targetId: string }>,
): Map<string, TargetNames> {
  const entityIds = new Set<number>();
  const eventIds = new Set<number>();
  const statementIds = new Set<number>();
  for (const t of targets) {
    if (t.targetType === 'statement' && toId(t.targetId) !== null) statementIds.add(Number(t.targetId));
    for (const r of idsOf(t.targetType, t.targetId))
      if (r.kind === 'entity') entityIds.add(r.id);
      else if (r.kind === 'event') eventIds.add(r.id);
  }

  const statements = new Map<number, { fragment: number; content: string }>();
  if (statementIds.size > 0 && hasTable(db, 'statements')) {
    const rows = db
      .prepare(`SELECT id, fragment_id, content FROM statements WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...statementIds])) as Array<{ id: number; fragment_id: number; content: string }>;
    for (const r of rows) statements.set(r.id, { fragment: r.fragment_id, content: r.content });
  }

  const entities = new Map<number, { name: string; type: string }>();
  if (entityIds.size > 0 && hasTable(db, 'entities')) {
    const rows = db
      .prepare(`SELECT id, display_name, type FROM entities WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...entityIds])) as Array<{ id: number; display_name: string; type: string }>;
    for (const r of rows) entities.set(r.id, { name: r.display_name, type: r.type });
  }
  const events = new Map<number, string>();
  if (eventIds.size > 0 && hasTable(db, 'legacy_event_map')) {
    const rows = db
      .prepare(
        `SELECT event_id AS id, MAX(title) AS title FROM legacy_event_map
          WHERE event_id IN (SELECT value FROM json_each(?)) AND title IS NOT NULL GROUP BY event_id`,
      )
      .all(JSON.stringify([...eventIds])) as Array<{ id: number; title: string }>;
    for (const r of rows) events.set(r.id, r.title);
  }

  const ref = (kind: 'entity' | 'event' | 'fragment', id: number): TargetRef =>
    kind === 'entity'
      ? { kind, id, name: entities.get(id)?.name ?? null, type: entities.get(id)?.type ?? null }
      : kind === 'event'
        ? { kind, id, name: events.get(id) ?? null, type: null }
        : { kind, id, name: null, type: null };

  const out = new Map<string, TargetNames>();
  for (const t of targets) {
    const key = `${t.targetType}|${t.targetId}`;
    if (out.has(key)) continue;
    if (t.targetType === 'statement') {
      const st = statements.get(Number(t.targetId));
      if (st) out.set(key, { refs: [{ kind: 'fragment', id: st.fragment, name: st.content, type: 'statement' }] });
      continue;
    }
    const refs = idsOf(t.targetType, t.targetId).map((r) => ref(r.kind, r.id));
    if (refs.length > 0) out.set(key, { refs });
  }
  return out;
}

export function withTargetNames<T extends Record<string, unknown>>(
  db: Database,
  rows: T[],
): Array<T & { target_names: string | null }> {
  const names = resolveTargetNames(
    db,
    rows.map((r) => ({ targetType: String(r.target_type), targetId: String(r.target_id) })),
  );
  return rows.map((r) => {
    const n = names.get(`${String(r.target_type)}|${String(r.target_id)}`);
    return { ...r, target_names: n ? JSON.stringify(n) : null };
  });
}
