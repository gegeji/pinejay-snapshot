import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

import { queryRuntimeBoardIssues } from '../../core/runtime-board/query-issues.js';
import type { SoulJudgement } from '../../shared/contracts/shared/agent-runs-wire.js';
import { getDb } from '../../shared/db/connection.js';
import { getSessionsByAgentGroup } from '../../shared/db/sessions.js';
import { log } from '../../shared/log.js';
import { chronicleDbPath, getReadonlyDb } from '../chronicle/db/connection.js';
import { NmemEndpointNotConfiguredError } from '../nmem/container-config.js';
import { nmemBin, nmemCliEnv } from '../nmem/nmem-cli.js';
import { SOUL_AGENT_GROUP_ID } from './instruction-fragment.js';
import type { FiringIssue, HandedReview, ListedThread, NewFragment, WaitingItem } from './wake-sources.js';

const run = promisify(execFile);
const THREAD_LIST_LIMIT = 100;

export async function listNmemThreads(processEnv: () => NodeJS.ProcessEnv): Promise<ListedThread[]> {
  let env: Record<string, string>;
  try {
    env = nmemCliEnv();
  } catch (err) {
    if (err instanceof NmemEndpointNotConfiguredError) return [];
    throw err;
  }
  const { stdout } = await run(nmemBin(), ['--json', 't', 'list', '--limit', String(THREAD_LIST_LIMIT)], {
    env: { ...processEnv(), ...env },
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout) as { threads?: Array<Partial<ListedThread>> };
  return (parsed.threads ?? []).flatMap((thread) =>
    typeof thread.id === 'string' && typeof thread.messages === 'number'
      ? [
          {
            id: thread.id,
            title: typeof thread.title === 'string' ? thread.title : '',
            messages: thread.messages,
            source: typeof thread.source === 'string' ? thread.source : '',
          },
        ]
      : [],
  );
}

export function isSoulThread(threadId: string): boolean {
  const base = threadId.split('#')[0]!;
  return getSessionsByAgentGroup(SOUL_AGENT_GROUP_ID).some(
    (session) => threadId.includes(session.id) || base === session.id,
  );
}

function chronicleDb() {
  return fs.existsSync(chronicleDbPath()) ? getReadonlyDb() : null;
}

export function maxFragmentId(): number | null {
  const db = chronicleDb();
  if (!db) return null;
  return (db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM fragments').get() as { id: number }).id;
}

function fragmentOrigin(row: {
  is_self: number;
  is_hearsay: number;
  is_archival: number;
  is_ai_generated: number;
}): string {
  if (row.is_ai_generated) return 'AI-written';
  if (row.is_archival) return 'archive';
  if (row.is_hearsay) return 'hearsay';
  return row.is_self ? 'the user' : 'other';
}

export function fragmentsAfter(afterId: number, limit: number): { fragments: NewFragment[]; total: number } | null {
  const db = chronicleDb();
  if (!db) return null;
  const total = (db.prepare('SELECT COUNT(*) AS n FROM fragments WHERE id > ?').get(afterId) as { n: number }).n;
  if (total === 0) return { fragments: [], total };
  const rows = db
    .prepare(
      `SELECT id, raw_text, conversation_date, is_self, is_hearsay, is_archival, is_ai_generated
         FROM fragments WHERE id > ? ORDER BY id LIMIT ?`,
    )
    .all(afterId, limit) as Array<{
    id: number;
    raw_text: string;
    conversation_date: string | null;
    is_self: number;
    is_hearsay: number;
    is_archival: number;
    is_ai_generated: number;
  }>;
  return {
    total,
    fragments: rows.map((row) => ({
      id: row.id,
      date: row.conversation_date,
      origin: fragmentOrigin(row),
      excerpt: row.raw_text,
    })),
  };
}

export function firingIssues(): FiringIssue[] {
  return queryRuntimeBoardIssues(new URLSearchParams({ states: 'firing' }), { allIssues: true }).issues.map(
    (issue) => ({
      issueKey: issue.issueKey,
      title: issue.title,
      firstSeenAt: issue.firstSeenAt,
      occurrenceCount: issue.occurrenceCount,
      nextStep: issue.nextStep,
    }),
  );
}

export function waitingForUser(): WaitingItem[] {
  const approvals = (
    getDb()
      .prepare(
        `SELECT approval_id, title, action, created_at FROM pending_approvals
          WHERE status = 'pending' ORDER BY created_at`,
      )
      .all() as Array<{ approval_id: string; title: string; action: string; created_at: string }>
  ).map((row): WaitingItem => ({
    id: row.approval_id,
    kind: 'approval',
    text: row.title || row.action,
    since: row.created_at,
  }));
  const db = chronicleDb();
  const checks = db
    ? (
        db
          .prepare(`SELECT id, question, created_at FROM clarification_requests WHERE status = 'asked' ORDER BY id`)
          .all() as Array<{ id: number; question: string; created_at: string }>
      ).map((row): WaitingItem => ({ id: String(row.id), kind: 'check', text: row.question, since: row.created_at }))
    : [];
  return [...approvals, ...checks];
}

export const HERMES_REVIEW_HANDED_KIND = 'hermes.review-handed';

export function maxHandedReviewEventId(): number {
  return (
    getDb()
      .prepare('SELECT COALESCE(MAX(rowid), 0) AS id FROM runtime_events WHERE kind = ?')
      .get(HERMES_REVIEW_HANDED_KIND) as {
      id: number;
    }
  ).id;
}

export function handedReviewsAfter(afterId: number): HandedReview[] {
  const rows = getDb()
    .prepare('SELECT rowid AS id, detail_json FROM runtime_events WHERE kind = ? AND rowid > ? ORDER BY rowid LIMIT 20')
    .all(HERMES_REVIEW_HANDED_KIND, afterId) as Array<{ id: number; detail_json: string }>;
  return rows.flatMap((row) => {
    try {
      const detail = JSON.parse(row.detail_json) as { item?: unknown; text?: unknown };
      return typeof detail.item === 'string' && typeof detail.text === 'string'
        ? [{ eventId: row.id, itemId: detail.item, text: detail.text }]
        : [{ eventId: row.id, itemId: String(detail.item ?? row.id), text: '' }];
    } catch {
      log.warn('Hermes review hand-off event unreadable', { id: row.id });
      return [{ eventId: row.id, itemId: String(row.id), text: '' }];
    }
  });
}

export function wakeJudgement(taskId: string): SoulJudgement | null {
  const row = getDb()
    .prepare(
      `SELECT detail_json FROM runtime_events
        WHERE task_id = ? AND kind = 'soul.judgement' ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId) as { detail_json: string } | undefined;
  if (!row) return null;
  try {
    const judgement = (JSON.parse(row.detail_json) as { judgement?: SoulJudgement }).judgement;
    return judgement ?? null;
  } catch {
    return null;
  }
}
