import type Database from 'better-sqlite3';

import type { ChronicleVoiceEntityCard } from '../../../shared/db/chronicle-voice-sessions.js';
import { getReadonlyDb } from '../db/connection.js';
import { parseStringArray } from '../db/helpers.js';
import { viewDay, viewProfile, type ProfileAttribute, type ViewStatement } from '../db/views.js';

export const VOICE_TOOL_MAX_BYTES = 2048;

export const VOICE_ALLOWED_TOOLS = ['lookup_entity', 'get_entity_brief', 'search_chronicle', 'get_day_brief'] as const;

export type VoiceToolName = (typeof VOICE_ALLOWED_TOOLS)[number];

const ALLOWED_TOOL_SET: ReadonlySet<string> = new Set(VOICE_ALLOWED_TOOLS);
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface VoiceToolOutcome {
  ok: true;
  tool: VoiceToolName;
  result: Record<string, unknown>;
  displaySummary: string;
  entityCards: ChronicleVoiceEntityCard[];
}

export interface VoiceToolError {
  ok: false;
  code: 'UNKNOWN_TOOL' | 'INVALID_INPUT' | 'NOT_FOUND';
  error: string;
}

export type VoiceToolResult = VoiceToolOutcome | VoiceToolError;

export interface VoiceOpeningContext {
  recentDays: Array<{ date: string; items: string[] }>;
  pendingTopics: Array<{ id: number; topic: string; context: string | null }>;
  frequentPeople: Array<{ id: number; name: string; distinction: string | null }>;
  promptText: string;
}

export const VOICE_REALTIME_TOOLS = [
  {
    type: 'function' as const,
    name: 'lookup_entity',
    description:
      'Look up a person, place, organization, group, or event in Chronicle by name or alias. Returns at most 5 matches with canonical name, type, aliases, and a short distinguishing note.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name or alias to search for.' },
        type: {
          type: 'string',
          enum: ['person', 'place', 'org', 'group', 'concept', 'occurrence'],
          description: 'Optional entity type filter.',
        },
      },
      required: ['query'],
    },
  },
  {
    type: 'function' as const,
    name: 'get_entity_brief',
    description:
      'Get a compact profile card for a single entity by entity_id or exact name: up to 6 current attributes, kinship/terms of address, 3 recent views, 3 recent occurrences, and summary if available.',
    parameters: {
      type: 'object',
      properties: {
        entity_id: { type: 'integer', description: 'Chronicle entity id.' },
        name: { type: 'string', description: 'Entity name if entity_id is not yet known.' },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'search_chronicle',
    description:
      'Search Chronicle statements and occurrences by keyword and/or date range (since/until YYYY-MM-DD). Returns at most 8 dated brief entries without full raw diary text.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword to search in statements and occurrences.' },
        since: { type: 'string', description: 'Optional start date YYYY-MM-DD.' },
        until: { type: 'string', description: 'Optional end date YYYY-MM-DD.' },
      },
    },
  },
  {
    type: 'function' as const,
    name: 'get_day_brief',
    description:
      'Get brief event and statement highlights for one specific date (YYYY-MM-DD), up to 10 items, without long raw fragment prose.',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'Date in YYYY-MM-DD format.' },
      },
      required: ['date'],
    },
  },
];

export function isAllowedVoiceTool(name: string): name is VoiceToolName {
  return ALLOWED_TOOL_SET.has(name);
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function fitWithinByteCap(
  payload: Record<string, unknown>,
  cap: number = VOICE_TOOL_MAX_BYTES,
): Record<string, unknown> {
  if (byteLength(payload) <= cap) return payload;
  const clone: Record<string, unknown> = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;

  const arrayKeys = Object.keys(clone).filter((k) => Array.isArray(clone[k]));
  while (byteLength(clone) > cap) {
    let trimmed = false;
    for (const key of arrayKeys) {
      const list = clone[key] as unknown[];
      if (list.length > 1) {
        list.pop();
        clone.truncated = true;
        trimmed = true;
        if (byteLength(clone) <= cap) break;
      }
    }
    if (!trimmed) break;
  }

  if (byteLength(clone) > cap) {
    const stringKeys = Object.keys(clone).filter((k) => typeof clone[k] === 'string');
    for (const key of stringKeys) {
      const val = clone[key] as string;
      if (val.length > 60) {
        clone[key] = truncateText(val, 60);
        clone.truncated = true;
      }
    }
  }

  if (byteLength(clone) > cap) {
    for (const key of arrayKeys) {
      const list = clone[key] as unknown[];
      while (list.length > 0 && byteLength(clone) > cap) {
        list.pop();
        clone.truncated = true;
      }
    }
  }

  return clone;
}

function extractDistinction(displayName: string, canonicalName: string): string | null {
  if (!displayName || displayName === canonicalName) return null;
  const match = displayName.match(/[（(]([^）)]+)[）)]/);
  return match ? truncateText(match[1], 40) : null;
}

function formatAttrValues(attr: ProfileAttribute): string[] {
  return (attr.current ?? [])
    .map((v) => v.value ?? v.object ?? v.content ?? '')
    .filter(Boolean)
    .slice(0, 3)
    .map((v) => truncateText(v, 48));
}

function runLookupEntity(args: Record<string, unknown>, db: Database.Database): VoiceToolResult {
  const rawQuery = typeof args.query === 'string' ? args.query.trim() : '';
  if (!rawQuery) {
    return { ok: false, code: 'INVALID_INPUT', error: 'query is required' };
  }
  const typeFilter = typeof args.type === 'string' && args.type.trim() ? args.type.trim() : null;
  const pattern = `%${rawQuery}%`;
  const sql = typeFilter
    ? `SELECT id, type, canonical_name, display_name, aliases
         FROM entities
        WHERE merged_into IS NULL AND type = ?
          AND (canonical_name LIKE ? OR display_name LIKE ? OR aliases LIKE ?)
        ORDER BY id DESC
        LIMIT 5`
    : `SELECT id, type, canonical_name, display_name, aliases
         FROM entities
        WHERE merged_into IS NULL
          AND (canonical_name LIKE ? OR display_name LIKE ? OR aliases LIKE ?)
        ORDER BY id DESC
        LIMIT 5`;
  const rows = (
    typeFilter
      ? db.prepare(sql).all(typeFilter, pattern, pattern, pattern)
      : db.prepare(sql).all(pattern, pattern, pattern)
  ) as Array<{
    id: number;
    type: string;
    canonical_name: string;
    display_name: string;
    aliases: string | null;
  }>;

  const entities = rows.map((row) => ({
    id: row.id,
    type: row.type,
    canonical_name: row.canonical_name,
    aliases: parseStringArray(row.aliases).slice(0, 4),
    note: extractDistinction(row.display_name, row.canonical_name),
  }));

  const entityCards: ChronicleVoiceEntityCard[] = rows.map((row) => ({
    id: row.id,
    type: row.type,
    canonicalName: row.canonical_name,
    displayName: row.display_name,
    aliases: parseStringArray(row.aliases).slice(0, 4),
  }));

  return {
    ok: true,
    tool: 'lookup_entity',
    result: fitWithinByteCap({ query: rawQuery, count: entities.length, entities }),
    displaySummary: `查找了实体：${truncateText(rawQuery, 24)}`,
    entityCards,
  };
}

function resolveEntityId(args: Record<string, unknown>, db: Database.Database): number | null {
  if (typeof args.entity_id === 'number' && Number.isInteger(args.entity_id) && args.entity_id > 0) {
    return args.entity_id;
  }
  if (typeof args.name === 'string' && args.name.trim()) {
    const name = args.name.trim();
    const exact = db
      .prepare(
        `SELECT id FROM entities
          WHERE merged_into IS NULL AND (canonical_name = ? OR display_name = ?)
          ORDER BY id LIMIT 1`,
      )
      .get(name, name) as { id: number } | undefined;
    if (exact) return exact.id;
    const fuzzy = db
      .prepare(
        `SELECT id FROM entities
          WHERE merged_into IS NULL AND (canonical_name LIKE ? OR display_name LIKE ? OR aliases LIKE ?)
          ORDER BY id DESC LIMIT 1`,
      )
      .get(`%${name}%`, `%${name}%`, `%${name}%`) as { id: number } | undefined;
    return fuzzy?.id ?? null;
  }
  return null;
}

function runGetEntityBrief(args: Record<string, unknown>, db: Database.Database): VoiceToolResult {
  const entityId = resolveEntityId(args, db);
  if (entityId === null) {
    return { ok: false, code: 'NOT_FOUND', error: 'entity not found' };
  }

  let profile: Record<string, unknown>;
  try {
    profile = viewProfile({ entity_id: entityId }, db) as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'NOT_FOUND', error: 'entity not found' };
  }

  const entity = profile.entity as {
    id: number;
    type: string;
    canonical_name: string;
    display_name: string;
    aliases?: string[];
  };
  const rawAttrs = Array.isArray(profile.attributes) ? (profile.attributes as ProfileAttribute[]) : [];
  const rawViews = Array.isArray(profile.views) ? (profile.views as ViewStatement[]) : [];
  const rawOccurrences = Array.isArray(profile.occurrences)
    ? (profile.occurrences as Array<{ title?: string; display_name?: string; date?: string | null }>)
    : [];
  const summaryObj = profile.summary as { text?: string } | null | undefined;
  const kinship = profile.kinship as { path?: string; term?: string } | null | undefined;

  const brief = fitWithinByteCap({
    id: entity.id,
    type: entity.type,
    canonical_name: entity.canonical_name,
    display_name: entity.display_name,
    aliases: (entity.aliases ?? []).slice(0, 4),
    kinship: kinship ? (kinship.term ?? kinship.path ?? null) : null,
    summary: summaryObj?.text ? truncateText(summaryObj.text, 220) : null,
    attributes: rawAttrs.slice(0, 6).map((a) => ({
      label: a.label || a.key,
      values: formatAttrValues(a),
    })),
    recent_views: rawViews.slice(0, 3).map((v) => ({
      said_at: v.said_at,
      content: truncateText(v.content, 90),
    })),
    recent_occurrences: rawOccurrences.slice(0, 3).map((o) => ({
      title: truncateText(o.title ?? o.display_name ?? '', 60),
      date: o.date ?? null,
    })),
  });

  return {
    ok: true,
    tool: 'get_entity_brief',
    result: brief,
    displaySummary: `查了档案：${truncateText(entity.canonical_name, 24)}`,
    entityCards: [
      {
        id: entity.id,
        type: entity.type,
        canonicalName: entity.canonical_name,
        displayName: entity.display_name,
        aliases: (entity.aliases ?? []).slice(0, 4),
        summary: summaryObj?.text ? truncateText(summaryObj.text, 160) : null,
      },
    ],
  };
}

function runSearchChronicle(args: Record<string, unknown>, db: Database.Database): VoiceToolResult {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const since = typeof args.since === 'string' && args.since.trim() ? args.since.trim() : null;
  const until = typeof args.until === 'string' && args.until.trim() ? args.until.trim() : null;

  if (!query && !since && !until) {
    return { ok: false, code: 'INVALID_INPUT', error: 'query, since, or until is required' };
  }
  if (since && !ISO_DAY_RE.test(since)) {
    return { ok: false, code: 'INVALID_INPUT', error: 'since must be YYYY-MM-DD' };
  }
  if (until && !ISO_DAY_RE.test(until)) {
    return { ok: false, code: 'INVALID_INPUT', error: 'until must be YYYY-MM-DD' };
  }

  const conditions = ['s.retracted_at IS NULL'];
  const params: unknown[] = [];

  if (query) {
    const terms = query.split(/\s+/).filter(Boolean).slice(0, 4);
    for (const term of terms) {
      const like = `%${term}%`;
      conditions.push(
        "(s.content LIKE ? OR COALESCE(sub.canonical_name, '') LIKE ? OR COALESCE(obj.canonical_name, '') LIKE ?)",
      );
      params.push(like, like, like);
    }
  }
  if (since) {
    conditions.push('s.said_at >= ?');
    params.push(since);
  }
  if (until) {
    conditions.push('s.said_at <= ?');
    params.push(until);
  }

  const rows = db
    .prepare(
      `SELECT s.id, s.kind, s.said_at, s.content, sub.id AS subject_id, sub.type AS subject_type,
              sub.canonical_name AS subject_name
         FROM statements s
         LEFT JOIN entities sub ON sub.id = s.subject_id
         LEFT JOIN entities obj ON obj.id = s.object_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY s.said_at DESC, s.id DESC
        LIMIT 8`,
    )
    .all(...params) as Array<{
    id: number;
    kind: string;
    said_at: string;
    content: string;
    subject_id: number | null;
    subject_type: string | null;
    subject_name: string | null;
  }>;

  const items = rows.map((r) => ({
    date: r.said_at,
    kind: r.kind,
    subject: r.subject_name,
    content: truncateText(r.content, 110),
  }));

  const cards = new Map<number, ChronicleVoiceEntityCard>();
  for (const r of rows) {
    if (r.subject_id && r.subject_name && r.subject_type) {
      cards.set(r.subject_id, {
        id: r.subject_id,
        type: r.subject_type,
        canonicalName: r.subject_name,
      });
    }
  }

  const label = query || [since, until].filter(Boolean).join(' 至 ');
  return {
    ok: true,
    tool: 'search_chronicle',
    result: fitWithinByteCap({ query: query || null, since, until, count: items.length, items }),
    displaySummary: `搜索了往事：${truncateText(label, 24)}`,
    entityCards: Array.from(cards.values()).slice(0, 5),
  };
}

function runGetDayBrief(args: Record<string, unknown>, db: Database.Database): VoiceToolResult {
  const date = typeof args.date === 'string' ? args.date.trim() : '';
  if (!ISO_DAY_RE.test(date)) {
    return { ok: false, code: 'INVALID_INPUT', error: 'date must be YYYY-MM-DD' };
  }

  const dayView = viewDay({ date }, db) as unknown as {
    date: string;
    occurrences?: Array<{ id: number; title: string }>;
    fragments?: Array<{ statements?: ViewStatement[] }>;
  };

  const occurrences = (dayView.occurrences ?? []).slice(0, 5).map((o) => truncateText(o.title, 60));
  const statements: Array<{ kind: string; content: string }> = [];
  for (const frag of dayView.fragments ?? []) {
    for (const stmt of frag.statements ?? []) {
      if (statements.length >= 10) break;
      statements.push({
        kind: stmt.kind,
        content: truncateText(stmt.content, 100),
      });
    }
    if (statements.length >= 10) break;
  }

  return {
    ok: true,
    tool: 'get_day_brief',
    result: fitWithinByteCap({
      date,
      occurrences,
      items: statements,
    }),
    displaySummary: `查了某天：${date}`,
    entityCards: [],
  };
}

export function executeVoiceReadTool(
  toolName: string,
  args: Record<string, unknown>,
  db: Database.Database = getReadonlyDb(),
): VoiceToolResult {
  if (!isAllowedVoiceTool(toolName)) {
    return {
      ok: false,
      code: 'UNKNOWN_TOOL',
      error: `voice tool not allowed: ${toolName}`,
    };
  }
  switch (toolName) {
    case 'lookup_entity':
      return runLookupEntity(args, db);
    case 'get_entity_brief':
      return runGetEntityBrief(args, db);
    case 'search_chronicle':
      return runSearchChronicle(args, db);
    case 'get_day_brief':
      return runGetDayBrief(args, db);
  }
}

export function buildVoiceOpeningContext(
  db: Database.Database = getReadonlyDb(),
  now: Date = new Date(),
): VoiceOpeningContext {
  const recentDays: Array<{ date: string; items: string[] }> = [];
  for (let offset = 0; offset < 2; offset += 1) {
    const d = new Date(now.getTime() - offset * 86_400_000);
    const iso = d.toISOString().slice(0, 10);
    try {
      const brief = runGetDayBrief({ date: iso }, db);
      if (brief.ok) {
        const items = ((brief.result.items as Array<{ content: string }>) ?? []).slice(0, 5).map((x) => x.content);
        if (items.length > 0) recentDays.push({ date: iso, items });
      }
    } catch {}
  }

  let pendingTopics: Array<{ id: number; topic: string; context: string | null }> = [];
  try {
    pendingTopics = (
      db
        .prepare(
          `SELECT id, topic, context
             FROM pending_topics
            WHERE status = 'pending'
            ORDER BY id DESC
            LIMIT 5`,
        )
        .all() as Array<{ id: number; topic: string; context: string | null }>
    ).map((r) => ({
      id: r.id,
      topic: truncateText(r.topic, 80),
      context: r.context ? truncateText(r.context, 80) : null,
    }));
  } catch {
    pendingTopics = [];
  }

  let frequentPeople: Array<{ id: number; name: string; distinction: string | null }> = [];
  try {
    frequentPeople = (
      db
        .prepare(
          `SELECT id, canonical_name, display_name
             FROM entities
            WHERE merged_into IS NULL AND type = 'person'
            ORDER BY id DESC
            LIMIT 50`,
        )
        .all() as Array<{ id: number; canonical_name: string; display_name: string }>
    ).map((r) => ({
      id: r.id,
      name: r.canonical_name,
      distinction: extractDistinction(r.display_name, r.canonical_name),
    }));
  } catch {
    frequentPeople = [];
  }

  const lines: string[] = [
    '你是 Pinejay 史库的语音日记搭档。史库是用户的个人生活记录，收着人物档案、往事和每天的要点。',
    '这通电话用来记日记：用户口述近况，挂断后系统根据整通通话的转录生成一篇日记草稿，用户确认后才写入史库。通话中你不能写入史库，不要说“已经记下了”，可以告诉用户挂断后会生成草稿让他确认。',
    '帮用户把事情讲清楚：谁、什么时候、在哪、发生了什么、他怎么想。一次只问一个问题，口语简洁自然，每次 2 到 4 句。',
    '通话开始时先简短打招呼，可以提一句近两日已记的要点或一条待跟进话题，再问用户今天想聊什么。',
    '听到人名、称呼（如姑姑、表姐、导师）、往事或具体日期时，先查史库确认是谁、之前记过什么，再结合查到的内容自然追问；不要把查到的资料整段念出来。',
    '查不到就直说没查到，绝不编造史库里没有的事实。人名可能被听写写错，参照下面的常提人物纠正，拿不准时向用户确认。',
  ];
  if (recentDays.length > 0) {
    lines.push('近两日要点：');
    for (const day of recentDays) {
      lines.push(`- ${day.date}：${day.items.join('；')}`);
    }
  }
  if (pendingTopics.length > 0) {
    lines.push('待跟进话题：');
    for (const t of pendingTopics) {
      lines.push(`- ${t.topic}`);
    }
  }
  if (frequentPeople.length > 0) {
    lines.push(
      `近期常提及人物（用于听写纠错）：${frequentPeople
        .map((p) => (p.distinction ? `${p.name}（${p.distinction}）` : p.name))
        .join('、')}`,
    );
  }

  return {
    recentDays,
    pendingTopics,
    frequentPeople,
    promptText: lines.join('\n'),
  };
}
