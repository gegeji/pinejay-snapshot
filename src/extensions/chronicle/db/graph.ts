import type { Database } from 'better-sqlite3';

import { getReadonlyDb } from './connection.js';
import { ChronicleInvalidInputError } from './helpers.js';
import { endedBy, intervalsOverlap, USER_ENTITY_ID } from './statements.js';
import type { MultiSectionResult } from './queries.js';
import type { QueryTable } from './types.js';

export const GRAPH_MAX_HOPS = 3;
export const GRAPH_CONNECT_MAX_HOPS = 5;
const DEFAULT_MAX_NODES = 60;
const DEFAULT_MAX_EDGES = 150;
const HARD_MAX_NODES = 200;
const HARD_MAX_EDGES = 500;
const CONNECT_VISIT_LIMIT = 5000;

export const GRAPH_VIEWS_SQL = `
DROP VIEW IF EXISTS graph_edges;
DROP VIEW IF EXISTS graph_nodes;

CREATE VIEW graph_nodes AS
  SELECT 'entity' AS node_type, id AS node_id, display_name AS label, type AS node_kind
    FROM entities WHERE merged_into IS NULL;

CREATE VIEW graph_edges AS
  SELECT 'entity' AS from_type, COALESCE(es.merged_into, s.subject_id) AS from_id,
         'entity' AS to_type, COALESCE(eo.merged_into, s.object_id) AS to_id,
         COALESCE(s.attribute, 'statement') AS edge_kind, 'statement' AS source,
         s.id AS statement_id, s.fragment_id AS fragment_id, s.holder_id AS holder_id,
         s.hedged AS hedged, s.valid_from AS valid_from, s.valid_to AS valid_to,
         s.kind AS statement_kind, s.ended AS ended, s.said_at AS said_at
    FROM statements s
    JOIN entities es ON es.id = s.subject_id
    JOIN entities eo ON eo.id = s.object_id
   WHERE s.object_id IS NOT NULL AND s.retracted_at IS NULL AND s.rank <> 'deprecated'
  UNION ALL
  SELECT 'entity', COALESCE(ea.merged_into, l.entity_a), 'entity', COALESCE(eb.merged_into, l.entity_b),
         'identity_' || l.status, 'identity', NULL, NULL, NULL, 0, NULL, NULL, NULL, 0, NULL
    FROM entity_identity_links l
    JOIN entities ea ON ea.id = l.entity_a
    JOIN entities eb ON eb.id = l.entity_b
   WHERE l.status <> 'different'
  UNION ALL
  SELECT 'entity', COALESCE(ec.merged_into, p.occurrence_id), 'entity', COALESCE(ep.merged_into, p.parent_id),
         'part_of_occurrence', 'occurrence_parent', NULL, NULL, NULL, 0, NULL, NULL, NULL, 0, NULL
    FROM occurrence_parents p
    JOIN entities ec ON ec.id = p.occurrence_id
    JOIN entities ep ON ep.id = p.parent_id;
`;

export function applyGraphViews(db: Database): void {
  db.exec(GRAPH_VIEWS_SQL);
}

interface NodeRef {
  type: 'entity';
  id: number;
}
const key = (n: NodeRef): string => `${n.type}:${n.id}`;

function parseNode(raw: unknown, name: string): NodeRef {
  if (typeof raw === 'string') {
    const m = /^entity:(\d+)$/.exec(raw);
    if (m) return { type: 'entity', id: Number(m[1]) };
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    if (o.type === 'entity' && Number.isInteger(o.id) && (o.id as number) > 0) {
      return { type: 'entity', id: o.id as number };
    }
  }
  throw new ChronicleInvalidInputError(`${name} must be "entity:<id>"`);
}

function resolveNode(db: Database, node: NodeRef, name: string): NodeRef {
  let id = node.id;
  for (let hop = 0; hop < 10; hop++) {
    const row = db.prepare(`SELECT merged_into FROM entities WHERE id = ?`).get(id) as
      { merged_into: number | null } | undefined;
    if (!row) throw new ChronicleInvalidInputError(`${name}: ${key(node)} does not exist`);
    if (row.merged_into === null) return { type: 'entity', id };
    id = row.merged_into;
  }
  throw new ChronicleInvalidInputError(`${name}: ${key(node)} has a merge chain that does not end`);
}

function boundedInt(raw: unknown, name: string, dflt: number, max: number): number {
  if (raw === undefined) return dflt;
  if (!Number.isInteger(raw) || (raw as number) < 1) {
    throw new ChronicleInvalidInputError(`${name} must be a positive integer`);
  }
  return Math.min(raw as number, max);
}

interface EdgeRow {
  from_type: string;
  from_id: number;
  to_type: string;
  to_id: number;
  edge_kind: string;
  source: string;
  statement_id: number | null;
  fragment_id: number | null;
  holder_id: number | null;
  hedged: number;
  valid_from: string | null;
  valid_to: string | null;
  statement_kind: string | null;
  ended: number;
  said_at: string | null;
}

interface WalkOptions {
  edgeKinds: Set<string> | null;
  asOf: string | null;
  exclude: Set<string>;
}

const defaultExcluded = (): string[] => [`entity:${USER_ENTITY_ID}`];

function parseWalkOptions(o: Record<string, unknown>): WalkOptions {
  let edgeKinds: Set<string> | null = null;
  if (o.edge_kinds !== undefined) {
    if (!Array.isArray(o.edge_kinds) || !o.edge_kinds.every((k) => typeof k === 'string')) {
      throw new ChronicleInvalidInputError('edge_kinds must be an array of strings');
    }
    edgeKinds = new Set(o.edge_kinds as string[]);
  }
  let asOf: string | null = null;
  if (o.as_of !== undefined) {
    if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) {
      throw new ChronicleInvalidInputError('as_of must be YYYY-MM-DD');
    }
    asOf = o.as_of;
  }
  let exclude = new Set(defaultExcluded());
  if (o.exclude_nodes !== undefined) {
    if (!Array.isArray(o.exclude_nodes)) throw new ChronicleInvalidInputError('exclude_nodes must be an array');
    exclude = new Set(o.exclude_nodes.map((n, i) => key(parseNode(n, `exclude_nodes[${i}]`))));
  }
  return { edgeKinds, asOf, exclude };
}

function edgesTouching(db: Database, frontier: NodeRef[], opts: WalkOptions): EdgeRow[] {
  if (frontier.length === 0) return [];
  const keys = JSON.stringify(frontier.map(key));
  const rows = db
    .prepare(
      `SELECT * FROM graph_edges
        WHERE (from_type || ':' || from_id) IN (SELECT value FROM json_each($keys))
           OR (to_type || ':' || to_id) IN (SELECT value FROM json_each($keys))
        ORDER BY from_type, from_id, to_type, to_id, edge_kind, COALESCE(statement_id, 0)`,
    )
    .all({ keys }) as EdgeRow[];
  return rows.filter((e) => {
    if (opts.exclude.has(`${e.from_type}:${e.from_id}`) || opts.exclude.has(`${e.to_type}:${e.to_id}`)) return false;
    if (opts.edgeKinds && !opts.edgeKinds.has(e.edge_kind)) return false;
    if (!opts.asOf) return true;
    if (endedBy(e, opts.asOf)) return false;
    if (e.valid_from || e.valid_to) return intervalsOverlap(e, { valid_from: opts.asOf, valid_to: opts.asOf });
    return true;
  });
}

function nodeLabels(db: Database, nodes: NodeRef[]): Map<string, { label: string; node_kind: string }> {
  const out = new Map<string, { label: string; node_kind: string }>();
  if (nodes.length === 0) return out;
  const rows = db
    .prepare(
      `SELECT node_type, node_id, label, node_kind FROM graph_nodes
        WHERE (node_type || ':' || node_id) IN (SELECT value FROM json_each($keys))`,
    )
    .all({ keys: JSON.stringify(nodes.map(key)) }) as Array<{
    node_type: string;
    node_id: number;
    label: string;
    node_kind: string;
  }>;
  for (const r of rows) out.set(`${r.node_type}:${r.node_id}`, { label: r.label, node_kind: r.node_kind });
  return out;
}

const EDGE_COLUMNS = [
  'hop',
  'from',
  'to',
  'edge_kind',
  'source',
  'statement_id',
  'fragment_id',
  'holder_id',
  'hedged',
  'valid_from',
  'valid_to',
  'ended',
  'statement_kind',
];

function edgeRecord(e: EdgeRow, hop: number): Record<string, unknown> {
  return {
    hop,
    from: `${e.from_type}:${e.from_id}`,
    to: `${e.to_type}:${e.to_id}`,
    edge_kind: e.edge_kind,
    source: e.source,
    statement_id: e.statement_id,
    fragment_id: e.fragment_id,
    holder_id: e.holder_id,
    hedged: e.hedged,
    valid_from: e.valid_from,
    valid_to: e.valid_to,
    ended: e.ended,
    statement_kind: e.statement_kind,
  };
}

/**
 * graph-expand {seed, hops?, edge_kinds?, as_of?, max_nodes?, max_edges?, exclude_nodes?}
 *
 * Breadth-first from the seed, both directions, one SQL read per hop. A hop
 * that would exceed max_nodes or max_edges is cut at the cap and the result
 * says so (`truncated`), because a silently short neighbourhood reads as a
 * clean one.
 */
export function graphExpand(raw: unknown, db: Database = getReadonlyDb()): MultiSectionResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ChronicleInvalidInputError('graph-expand argument must be a JSON object');
  }
  const o = raw as Record<string, unknown>;
  const requestedSeed = parseNode(o.seed, 'seed');
  const seed = resolveNode(db, requestedSeed, 'seed');
  const hops = boundedInt(o.hops, 'hops', 1, GRAPH_MAX_HOPS);
  const maxNodes = boundedInt(o.max_nodes, 'max_nodes', DEFAULT_MAX_NODES, HARD_MAX_NODES);
  const maxEdges = boundedInt(o.max_edges, 'max_edges', DEFAULT_MAX_EDGES, HARD_MAX_EDGES);
  const opts = parseWalkOptions(o);
  opts.exclude.delete(key(seed));

  const seen = new Map<string, { node: NodeRef; hop: number }>([[key(seed), { node: seed, hop: 0 }]]);
  const seenEdge = new Set<string>();
  const edges: Array<Record<string, unknown>> = [];
  let frontier: NodeRef[] = [seed];
  let truncated: string | null = null;

  for (let hop = 1; hop <= hops && frontier.length > 0 && !truncated; hop++) {
    const next: NodeRef[] = [];
    for (const e of edgesTouching(db, frontier, opts)) {
      const ek = `${e.from_type}:${e.from_id}>${e.to_type}:${e.to_id}>${e.edge_kind}>${e.statement_id ?? ''}`;
      if (seenEdge.has(ek)) continue;
      if (edges.length >= maxEdges) {
        truncated = 'max_edges';
        break;
      }
      const ends: NodeRef[] = [
        { type: e.from_type as NodeRef['type'], id: e.from_id },
        { type: e.to_type as NodeRef['type'], id: e.to_id },
      ];
      const fresh = ends.filter((n, i) => !seen.has(key(n)) && ends.findIndex((m) => key(m) === key(n)) === i);
      if (seen.size + fresh.length > maxNodes) {
        truncated = 'max_nodes';
        break;
      }
      seenEdge.add(ek);
      edges.push(edgeRecord(e, hop));
      for (const n of fresh) {
        seen.set(key(n), { node: n, hop });
        next.push(n);
      }
    }
    frontier = next;
  }

  const returnedAt = new Map<string, number>();
  for (const e of edges) {
    returnedAt.set(e.from as string, (returnedAt.get(e.from as string) ?? 0) + 1);
    returnedAt.set(e.to as string, (returnedAt.get(e.to as string) ?? 0) + 1);
  }
  const degree = new Map<string, number>();
  const counted = new Set<string>();
  for (const e of edgesTouching(
    db,
    [...seen.values()].map((v) => v.node),
    opts,
  )) {
    const ek = `${e.from_type}:${e.from_id}>${e.to_type}:${e.to_id}>${e.edge_kind}>${e.statement_id ?? ''}`;
    if (counted.has(ek)) continue;
    counted.add(ek);
    for (const n of [`${e.from_type}:${e.from_id}`, `${e.to_type}:${e.to_id}`]) {
      if (seen.has(n)) degree.set(n, (degree.get(n) ?? 0) + 1);
    }
  }
  const unexpanded = [...seen.keys()]
    .map((k) => ({ node: k, hop: seen.get(k)!.hop, unexpanded_edges: (degree.get(k) ?? 0) - (returnedAt.get(k) ?? 0) }))
    .filter((r) => r.unexpanded_edges > 0)
    .sort((a, b) => b.unexpanded_edges - a.unexpanded_edges || a.node.localeCompare(b.node))
    .slice(0, 20);

  const labels = nodeLabels(
    db,
    [...seen.values()].map((v) => v.node),
  );
  const nodes: QueryTable = {
    columns: ['node', 'hop', 'label', 'node_kind'],
    rows: [...seen.entries()].map(([k, v]) => ({
      node: k,
      hop: v.hop,
      label: labels.get(k)?.label ?? null,
      node_kind: labels.get(k)?.node_kind ?? null,
    })),
  };
  return {
    sections: [
      { heading: 'nodes', table: nodes },
      { heading: 'edges', table: { columns: EDGE_COLUMNS, rows: edges } },
      { heading: 'unexpanded', table: { columns: ['node', 'hop', 'unexpanded_edges'], rows: unexpanded } },
      {
        heading: 'meta',
        table: {
          columns: ['seed', 'seed_requested', 'hops', 'nodes', 'edges', 'truncated', 'excluded'],
          rows: [
            {
              seed: key(seed),
              seed_requested: key(requestedSeed),
              hops,
              nodes: nodes.rows.length,
              edges: edges.length,
              truncated,
              excluded: [...opts.exclude].sort().join(','),
            },
          ],
        },
      },
    ],
  };
}

/**
 * graph-connect {from, to, max_hops?, edge_kinds?, as_of?, exclude_nodes?}
 *
 * Shortest path by edge count, either direction along each edge. Returns the
 * edges in path order; `found` is 0 when no path exists within max_hops or the
 * search hit its visit guard (`truncated`).
 */
export function graphConnect(raw: unknown, db: Database = getReadonlyDb()): MultiSectionResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ChronicleInvalidInputError('graph-connect argument must be a JSON object');
  }
  const o = raw as Record<string, unknown>;
  const from = resolveNode(db, parseNode(o.from, 'from'), 'from');
  const to = resolveNode(db, parseNode(o.to, 'to'), 'to');
  const maxHops = boundedInt(o.max_hops, 'max_hops', 4, GRAPH_CONNECT_MAX_HOPS);
  const opts = parseWalkOptions(o);
  opts.exclude.delete(key(from));
  opts.exclude.delete(key(to));

  const parent = new Map<string, { via: EdgeRow; prev: string } | null>([[key(from), null]]);
  let frontier: NodeRef[] = [from];
  let found = key(from) === key(to);
  let truncated = false;

  for (let hop = 1; hop <= maxHops && frontier.length > 0 && !found && !truncated; hop++) {
    const next: NodeRef[] = [];
    for (const e of edgesTouching(db, frontier, opts)) {
      const a = `${e.from_type}:${e.from_id}`;
      const b = `${e.to_type}:${e.to_id}`;
      const [known, fresh] = parent.has(a) ? [a, b] : [b, a];
      if (!parent.has(known) || parent.has(fresh)) continue;
      parent.set(fresh, { via: e, prev: known });
      const [t, id] = fresh.split(':');
      next.push({ type: t as NodeRef['type'], id: Number(id) });
      if (fresh === key(to)) {
        found = true;
        break;
      }
      if (parent.size > CONNECT_VISIT_LIMIT) {
        truncated = true;
        break;
      }
    }
    frontier = next;
  }

  const path: EdgeRow[] = [];
  if (found) {
    let at = key(to);
    for (let step = parent.get(at); step; step = parent.get(at)) {
      path.unshift(step.via);
      at = step.prev;
    }
  }
  return {
    sections: [
      { heading: 'path', table: { columns: EDGE_COLUMNS, rows: path.map((e, i) => edgeRecord(e, i + 1)) } },
      {
        heading: 'meta',
        table: {
          columns: ['from', 'to', 'max_hops', 'found', 'length', 'truncated', 'excluded'],
          rows: [
            {
              from: key(from),
              to: key(to),
              max_hops: maxHops,
              found: found ? 1 : 0,
              length: path.length,
              truncated: truncated ? 1 : 0,
              excluded: [...opts.exclude].sort().join(','),
            },
          ],
        },
      },
    ],
  };
}

function jsonArg(raw: string | undefined, name: string): unknown {
  if (!raw) throw new ChronicleInvalidInputError(`${name} is required`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new ChronicleInvalidInputError(`${name} must be JSON`);
  }
}

export const GRAPH_QUERY_OPS: Record<string, (argv: string[]) => MultiSectionResult> = {
  'graph-expand': (argv) => graphExpand(jsonArg(argv[0], 'graph-expand argument')),
  'graph-connect': (argv) => graphConnect(jsonArg(argv[0], 'graph-connect argument')),
};
