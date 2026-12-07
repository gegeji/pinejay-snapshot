import type {
  ProposeSuggestedJobInput,
  ProposeSuggestedJobResult,
  SuggestedJobDb,
  SuggestedJobRow,
  SuggestedJobStatus,
  SuggestedJobStore,
} from '../../shared/contracts/host-capabilities.js';

export type { ProposeSuggestedJobInput, ProposeSuggestedJobResult, SuggestedJobRow, SuggestedJobStatus };

export const MAX_PENDING_SUGGESTED_JOBS = 5;

export function proposeSuggestedJob(db: SuggestedJobDb, input: ProposeSuggestedJobInput): ProposeSuggestedJobResult {
  const existing = db.prepare('SELECT id, status FROM suggested_jobs WHERE dedup_key = ?').get(input.dedupKey) as
    { id: string; status: SuggestedJobStatus } | undefined;
  if (existing) {
    if (existing.status === 'dismissed') return { outcome: 'dismissed-previously', id: existing.id };
    return { outcome: 'duplicate', id: existing.id, status: existing.status };
  }

  const pendingCount = (
    db.prepare("SELECT COUNT(*) AS n FROM suggested_jobs WHERE status = 'pending'").get() as { n: number }
  ).n;
  if (pendingCount >= MAX_PENDING_SUGGESTED_JOBS) {
    return { outcome: 'cap-reached', pendingCount };
  }

  db.prepare(
    `INSERT INTO suggested_jobs
       (id, blueprint_id, prompt, recurrence, dedup_key, status, platform_id, channel_type, thread_id, created_at)
     VALUES
       (@id, @blueprintId, @prompt, @recurrence, @dedupKey, 'pending', @platformId, @channelType, @threadId, datetime('now'))`,
  ).run(input);

  return { outcome: 'proposed', id: input.id };
}

export function listSuggestedJobs(db: SuggestedJobDb, status?: SuggestedJobStatus): SuggestedJobRow[] {
  if (status) {
    return db
      .prepare('SELECT * FROM suggested_jobs WHERE status = ? ORDER BY created_at ASC')
      .all(status) as SuggestedJobRow[];
  }
  return db.prepare('SELECT * FROM suggested_jobs ORDER BY created_at ASC').all() as SuggestedJobRow[];
}

export function getSuggestedJob(db: SuggestedJobDb, id: string): SuggestedJobRow | undefined {
  return db.prepare('SELECT * FROM suggested_jobs WHERE id = ?').get(id) as SuggestedJobRow | undefined;
}

export function resolveSuggestedJob(
  db: SuggestedJobDb,
  id: string,
  status: 'accepted' | 'dismissed',
  resolvedTaskId: string | null = null,
): number {
  return db
    .prepare(
      `UPDATE suggested_jobs SET status = ?, resolved_at = datetime('now'), resolved_task_id = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(status, resolvedTaskId, id).changes;
}

export const suggestedJobStore: SuggestedJobStore = {
  propose: proposeSuggestedJob,
  get: getSuggestedJob,
  accept(db, suggestionId, task, insertTask) {
    const suggestion = getSuggestedJob(db, suggestionId);
    if (!suggestion || suggestion.status !== 'pending') return false;
    insertTask({
      id: task.taskId,
      processAfter: task.processAfter,
      recurrence: suggestion.recurrence,
      platformId: suggestion.platform_id,
      channelType: suggestion.channel_type,
      threadId: suggestion.thread_id,
      content: JSON.stringify({ prompt: suggestion.prompt, script: null }),
    });
    resolveSuggestedJob(db, suggestionId, 'accepted', task.taskId);
    return true;
  },
  dismiss: (db, suggestionId) => resolveSuggestedJob(db, suggestionId, 'dismissed'),
};
