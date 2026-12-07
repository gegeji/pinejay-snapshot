import Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import { sessionDir } from '../../core/session/session-manager.js';
import { STALE_RUNTIME_LEARNING_SUPPRESSION_ID } from './delivery-policy.js';
import {
  attachTurnFigures,
  parseTutorReply,
  parseVisibleText,
  queryCourseSections,
  type CourseConversationFigure,
  type CourseConversationMessage,
  type CourseSentFile,
  type CourseSessionRow,
  type LearnedSectionSummary,
  type OutboundRow,
  type QueryDeps,
} from './course-read.js';
import {
  compareCourseKeys,
  decodeCourseCursor,
  encodeCourseCursor,
  type CourseCursor,
} from './course-stream-cursor.js';

export const COURSE_STREAM_DEFAULT_LIMIT = 100;
export const COURSE_STREAM_MAX_LIMIT = 500;
export const COURSE_STREAM_OVERLAP_MS = 15_000;

export type CourseStreamOrigin = 'telegram' | 'web';

interface CourseStreamItemBase {
  id: string;
  at: string;
  sessionId: string;
  sectionId: string | null;
}

export type CourseStreamItem =
  | (CourseStreamItemBase & {
      kind: 'learner_message';
      origin: CourseStreamOrigin | null;
      text: string;
      voiceScene: CourseConversationMessage['voiceScene'];
    })
  | (CourseStreamItemBase & {
      kind: 'tutor_message';
      text: string;
      voiceScene: CourseConversationMessage['voiceScene'];
      figures: CourseConversationFigure[];
      files: CourseSentFile[];
    })
  | (CourseStreamItemBase & {
      kind: 'practice_card';
      activityId: string;
      move: string;
      title: string;
      prompt: string;
      options: string[];
    })
  | (CourseStreamItemBase & { kind: 'practice_answer'; activityId: string; label: string; origin: CourseStreamOrigin })
  | (CourseStreamItemBase & { kind: 'selection'; label: string; origin: CourseStreamOrigin });

export interface CourseStreamResponse {
  courseKey: string;
  items: CourseStreamItem[];
  cursor: string | null;
  hasMore: boolean;
  readErrors: Array<{ source: string; message: string }>;
}

export type CourseStreamResult =
  { status: 200; body: CourseStreamResponse } | { status: 400 | 404; body: { error: string } };

interface Candidate {
  item: CourseStreamItem;
  key: CourseCursor;
  sourceIds: string[];
}

function toIso(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function originOf(content: string, channelType: string | null): CourseStreamOrigin | null {
  try {
    const parsed = JSON.parse(content) as { origin?: unknown };
    if (parsed.origin === 'web') return 'web';
  } catch {}
  return channelType === 'telegram' ? 'telegram' : null;
}

function selectionOrigin(requestId: string | null): CourseStreamOrigin {
  return requestId?.startsWith('web:') ? 'web' : 'telegram';
}

function openReadonly(file: string): Database.Database | null {
  try {
    return new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
}

const ISO = (column: string) => `strftime('%Y-%m-%dT%H:%M:%fZ', ${column})`;

function sectionPlacer(sections: LearnedSectionSummary[]) {
  const bySource = new Map<string, string>();
  for (const section of sections) {
    if (section.sourceMessageId && !bySource.has(section.sourceMessageId))
      bySource.set(section.sourceMessageId, section.id);
  }
  const byTime = sections
    .map((section) => ({ id: section.id, at: toIso(section.createdAt) ?? '' }))
    .filter((entry) => entry.at)
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return (sourceIds: string[], at: string): string | null => {
    for (const id of sourceIds) {
      const hit = bySource.get(id);
      if (hit) return hit;
    }
    let found: string | null = null;
    for (const entry of byTime) {
      if (entry.at <= at) found = entry.id;
      else break;
    }
    return found;
  };
}

function readSession(
  session: CourseSessionRow,
  dir: string,
  sinceIso: string | null,
  out: Candidate[],
  errors: Array<{ source: string; message: string }>,
): { deliveredAt: Map<string, string>; suppressed: Set<string> } {
  const deliveredAt = new Map<string, string>();
  const suppressed = new Set<string>();
  const inbound = openReadonly(`${dir}/inbound.db`);
  if (!inbound) return { deliveredAt, suppressed };
  try {
    const sinceClause = sinceIso ? `AND ${ISO('timestamp')} >= ?` : '';
    const rows = inbound
      .prepare(
        `SELECT id, kind, timestamp, content, channel_type
           FROM messages_in
          WHERE kind IN ('chat', 'chat-sdk') ${sinceClause}
          ORDER BY seq ASC`,
      )
      .all(...(sinceIso ? [sinceIso] : [])) as Array<{
      id: string;
      kind: string;
      timestamp: string;
      content: string;
      channel_type: string | null;
    }>;
    for (const row of rows) {
      const visible = parseVisibleText(row.content);
      const at = toIso(row.timestamp);
      if (!visible || visible.synthetic || !at) continue;
      out.push({
        key: { at, id: row.id },
        sourceIds: [row.id],
        item: {
          kind: 'learner_message',
          id: row.id,
          at,
          sessionId: session.id,
          sectionId: null,
          origin: originOf(row.content, row.channel_type),
          text: visible.text,
          voiceScene: visible.voiceScene,
        },
      });
    }
    try {
      const delivered = inbound
        .prepare(
          `SELECT message_out_id, delivered_at, platform_message_id FROM delivered
            WHERE status = 'delivered' ${sinceIso ? `AND ${ISO('delivered_at')} >= ?` : ''}`,
        )
        .all(...(sinceIso ? [sinceIso] : [])) as Array<{
        message_out_id: string;
        delivered_at: string;
        platform_message_id: string | null;
      }>;
      for (const row of delivered) {
        if (row.platform_message_id === STALE_RUNTIME_LEARNING_SUPPRESSION_ID) {
          suppressed.add(row.message_out_id);
          continue;
        }
        const at = toIso(row.delivered_at);
        if (at) deliveredAt.set(row.message_out_id, at);
      }
    } catch {}
  } catch (err) {
    errors.push({
      source: `session:${session.id}:inbound.db`,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    inbound.close();
  }
  return { deliveredAt, suppressed };
}

function readTutorMessages(
  session: CourseSessionRow,
  dir: string,
  deliveredAt: Map<string, string>,
  suppressed: Set<string>,
  out: Candidate[],
  errors: Array<{ source: string; message: string }>,
): void {
  if (deliveredAt.size === 0) return;
  const outbound = openReadonly(`${dir}/outbound.db`);
  if (!outbound) return;
  try {
    const ids = [...deliveredAt.keys()];
    const rows: OutboundRow[] = [];
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      rows.push(
        ...(outbound
          .prepare(
            `SELECT id, seq, timestamp, kind, content, in_reply_to FROM messages_out
              WHERE kind IN ('chat', 'chat-sdk') AND id IN (${chunk.map(() => '?').join(',')})`,
          )
          .all(...chunk) as OutboundRow[]),
      );
    }
    const figuresByRow = new Map<string, CourseConversationFigure[]>();
    const inboundStamp = openReadonly(`${dir}/inbound.db`);
    try {
      const turns = new Set(rows.map((row) => row.in_reply_to).filter((id): id is string => !!id));
      for (const turnId of turns) {
        const turnRows: Array<CourseConversationMessage & { seq: number }> = (
          outbound
            .prepare(
              `SELECT id, seq, timestamp, kind, content, in_reply_to FROM messages_out
                WHERE kind IN ('chat', 'chat-sdk') AND in_reply_to = ?
                ORDER BY timestamp ASC, seq ASC, id ASC`,
            )
            .all(turnId) as OutboundRow[]
        ).flatMap((row) => {
          const visible = parseTutorReply(row.content);
          if (!visible || visible.synthetic || suppressed.has(row.id)) return [];
          return [
            {
              id: row.id,
              role: 'tutor' as const,
              kind: row.kind,
              createdAt: row.timestamp,
              text: visible.text,
              voiceScene: visible.voiceScene,
              seq: row.seq,
            },
          ];
        });
        const stamp = inboundStamp?.prepare('SELECT timestamp FROM messages_in WHERE id = ?').get(turnId) as
          { timestamp: string } | undefined;
        attachTurnFigures(outbound, turnRows, turnId, stamp?.timestamp ?? null);
        for (const row of turnRows) if (row.figures) figuresByRow.set(row.id, row.figures);
      }
    } finally {
      inboundStamp?.close();
    }
    for (const row of rows) {
      const visible = parseTutorReply(row.content);
      const at = deliveredAt.get(row.id);
      if (!visible || visible.synthetic || !at) continue;
      out.push({
        key: { at, id: row.id },
        sourceIds: row.in_reply_to ? [row.in_reply_to] : [],
        item: {
          kind: 'tutor_message',
          id: row.id,
          at,
          sessionId: session.id,
          sectionId: null,
          text: visible.text,
          voiceScene: visible.voiceScene,
          figures: figuresByRow.get(row.id) ?? [],
          files: visible.files,
        },
      });
    }
  } catch (err) {
    errors.push({
      source: `session:${session.id}:outbound.db`,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    outbound.close();
  }
}

function readLearningRows(
  central: Database.Database,
  courseKey: string,
  sinceIso: string | null,
  deliveredAt: Map<string, string>,
  out: Candidate[],
): void {
  const since = sinceIso ? `AND ${ISO('a.consumed_at')} >= ?` : '';
  const args = sinceIso ? [courseKey, sinceIso] : [courseKey];
  const selections = central
    .prepare(
      `SELECT a.token, a.selected_label, a.callback_query_id, a.consumed_at, h.id AS handoff_id, h.session_id
         FROM learning_handoff_actions a
         JOIN learning_handoffs h ON h.id = a.handoff_id
        WHERE h.agent_group_id = ? AND a.status = 'completed' AND a.consumed_at IS NOT NULL ${since}`,
    )
    .all(...args) as Array<{
    token: string;
    selected_label: string;
    callback_query_id: string | null;
    consumed_at: string;
    handoff_id: string;
    session_id: string;
  }>;
  for (const row of selections) {
    const at = toIso(row.consumed_at);
    if (!at) continue;
    const id = `selection:${row.token}`;
    out.push({
      key: { at, id },
      sourceIds: [`ln-${row.handoff_id}-${row.token}`],
      item: {
        kind: 'selection',
        id,
        at,
        sessionId: row.session_id,
        sectionId: null,
        label: row.selected_label,
        origin: selectionOrigin(row.callback_query_id),
      },
    });
  }

  const answers = central
    .prepare(
      `SELECT a.token, a.selected_label, a.callback_query_id, a.consumed_at, x.id AS activity_id, x.session_id
         FROM learning_actions a
         JOIN learning_activities x ON x.id = a.activity_id
        WHERE x.agent_group_id = ? AND a.status = 'completed' AND a.consumed_at IS NOT NULL ${since}`,
    )
    .all(...args) as Array<{
    token: string;
    selected_label: string;
    callback_query_id: string | null;
    consumed_at: string;
    activity_id: string;
    session_id: string;
  }>;
  for (const row of answers) {
    const at = toIso(row.consumed_at);
    if (!at) continue;
    const id = `answer:${row.token}`;
    out.push({
      key: { at, id },
      sourceIds: [`lr-${row.activity_id}-${row.token}`],
      item: {
        kind: 'practice_answer',
        id,
        at,
        sessionId: row.session_id,
        sectionId: null,
        activityId: row.activity_id,
        label: row.selected_label,
        origin: selectionOrigin(row.callback_query_id),
      },
    });
  }

  const cards = central
    .prepare(
      `SELECT id, session_id, move, manifest_json, message_out_id FROM learning_activities
        WHERE agent_group_id = ?`,
    )
    .all(courseKey) as Array<{
    id: string;
    session_id: string;
    move: string;
    manifest_json: string;
    message_out_id: string;
  }>;
  for (const card of cards) {
    const at = deliveredAt.get(card.message_out_id);
    if (!at) continue;
    let manifest: { title?: unknown; prompt?: unknown } = {};
    try {
      manifest = JSON.parse(card.manifest_json) as typeof manifest;
    } catch {}
    const options = (
      central.prepare('SELECT label FROM learning_actions WHERE activity_id = ? ORDER BY rowid').all(card.id) as Array<{
        label: string;
      }>
    ).map((row) => row.label);
    out.push({
      key: { at, id: `card:${card.id}` },
      sourceIds: [],
      item: {
        kind: 'practice_card',
        id: `card:${card.id}`,
        at,
        sessionId: card.session_id,
        sectionId: null,
        activityId: card.id,
        move: card.move,
        title: typeof manifest.title === 'string' ? manifest.title : '',
        prompt: typeof manifest.prompt === 'string' ? manifest.prompt : '',
        options,
      },
    });
  }
}

export function queryCourseStream(
  courseKey: string,
  params: { cursor?: string | null; limit?: number | null },
  deps: QueryDeps = {},
): CourseStreamResult {
  const rawCursor = params.cursor ?? '';
  const cursor = rawCursor ? decodeCourseCursor(rawCursor) : null;
  if (rawCursor && !cursor) return { status: 400, body: { error: 'invalid_cursor' } };
  const limit = Math.min(
    Math.max(Math.trunc(params.limit ?? COURSE_STREAM_DEFAULT_LIMIT) || 0, 1),
    COURSE_STREAM_MAX_LIMIT,
  );

  const course = queryCourseSections(courseKey, deps);
  if (!course) return { status: 404, body: { error: 'course_not_found' } };
  const central = deps.db ?? getDb();
  const sinceIso = cursor ? new Date(Date.parse(cursor.at) - COURSE_STREAM_OVERLAP_MS).toISOString() : null;

  const candidates: Candidate[] = [];
  const errors: Array<{ source: string; message: string }> = course.readErrors.map((error) => ({
    source: error.source,
    message: error.message,
  }));
  const deliveredAll = new Map<string, string>();
  for (const session of course.sessions) {
    const dir = (deps.sessionDirFor ?? sessionDir)(session.agent_group_id, session.id);
    const { deliveredAt, suppressed } = readSession(session, dir, sinceIso, candidates, errors);
    for (const [id, at] of deliveredAt) deliveredAll.set(id, at);
    readTutorMessages(session, dir, deliveredAt, suppressed, candidates, errors);
  }
  readLearningRows(central, courseKey, sinceIso, deliveredAll, candidates);

  const place = sectionPlacer(course.sections);
  for (const candidate of candidates) candidate.item.sectionId = place(candidate.sourceIds, candidate.item.at);
  candidates.sort((a, b) => compareCourseKeys(a.key, b.key));

  const seen = new Set<string>();
  const unique = candidates.filter((candidate) => {
    if (seen.has(candidate.item.id)) return false;
    seen.add(candidate.item.id);
    return true;
  });
  const overlap = cursor ? unique.filter((candidate) => compareCourseKeys(candidate.key, cursor) <= 0) : [];
  const fresh = cursor ? unique.filter((candidate) => compareCourseKeys(candidate.key, cursor) > 0) : unique;
  const page = fresh.slice(0, limit);
  const last = page.at(-1);
  return {
    status: 200,
    body: {
      courseKey,
      items: [...overlap, ...page].map((candidate) => candidate.item),
      cursor: last ? encodeCourseCursor(last.key.at, last.key.id) : rawCursor || null,
      hasMore: fresh.length > page.length,
      readErrors: errors,
    },
  };
}
