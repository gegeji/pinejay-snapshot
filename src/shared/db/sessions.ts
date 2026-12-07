import type { PendingApproval, PendingQuestion, Session } from '../types.js';
import type { NormalizedOption } from '../types.js';
import { getDb, hasTable } from './connection.js';
import {
  cancelOptionCopy,
  channelOptionCopy,
  decodeTemplateTarget,
  LOGICAL_CHANNEL_CANCEL_TARGET,
  LOGICAL_CHANNEL_UNBIND_TARGET,
  templateOptionCopy,
  UNBIND_OPTION_COPY,
} from '../contracts/shared/logical-channel-binding-card.js';

export function createSession(session: Session): void {
  getDb()
    .prepare(
      `INSERT INTO sessions (
         id, agent_group_id, messaging_group_id, thread_id, logical_channel_id,
         runtime_route_id, status, container_status, last_active, created_at
       )
       VALUES (
         @id, @agent_group_id, @messaging_group_id, @thread_id, @logical_channel_id,
         @runtime_route_id, @status, @container_status, @last_active, @created_at
       )`,
    )
    .run({ logical_channel_id: null, runtime_route_id: null, ...session });
}

export function getSession(id: string): Session | undefined {
  return getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Session | undefined;
}

export function findSession(messagingGroupId: string, threadId: string | null): Session | undefined {
  if (threadId) {
    return getDb()
      .prepare('SELECT * FROM sessions WHERE messaging_group_id = ? AND thread_id = ? AND status = ?')
      .get(messagingGroupId, threadId, 'active') as Session | undefined;
  }
  return getDb()
    .prepare('SELECT * FROM sessions WHERE messaging_group_id = ? AND thread_id IS NULL AND status = ?')
    .get(messagingGroupId, 'active') as Session | undefined;
}

export function findSessionForAgent(
  agentGroupId: string,
  messagingGroupId: string,
  threadId: string | null,
): Session | undefined {
  if (threadId) {
    return getDb()
      .prepare(
        "SELECT * FROM sessions WHERE agent_group_id = ? AND messaging_group_id = ? AND thread_id = ? AND status = 'active'",
      )
      .get(agentGroupId, messagingGroupId, threadId) as Session | undefined;
  }
  return getDb()
    .prepare(
      "SELECT * FROM sessions WHERE agent_group_id = ? AND messaging_group_id = ? AND thread_id IS NULL AND status = 'active'",
    )
    .get(agentGroupId, messagingGroupId) as Session | undefined;
}

export function findSessionForLogicalChannel(agentGroupId: string, logicalChannelId: string): Session | undefined {
  return getDb()
    .prepare(
      `SELECT * FROM sessions
        WHERE agent_group_id = ? AND logical_channel_id = ? AND status = 'active'
        ORDER BY created_at DESC
        LIMIT 1`,
    )
    .get(agentGroupId, logicalChannelId) as Session | undefined;
}

export function findSessionByAgentGroup(agentGroupId: string): Session | undefined {
  return getDb()
    .prepare(
      `SELECT * FROM sessions
        WHERE agent_group_id = ?
          AND status = 'active'
          AND NOT (messaging_group_id IS NULL AND logical_channel_id IS NULL AND thread_id IS NOT NULL)
        ORDER BY (messaging_group_id IS NULL AND logical_channel_id IS NULL) ASC, created_at DESC
        LIMIT 1`,
    )
    .get(agentGroupId) as Session | undefined;
}

export function findBackendSession(agentGroupId: string): Session | undefined {
  return getDb()
    .prepare(
      `SELECT * FROM sessions
        WHERE agent_group_id = ?
          AND messaging_group_id IS NULL
          AND logical_channel_id IS NULL
          AND thread_id IS NULL
          AND status = 'active'
        ORDER BY created_at DESC
        LIMIT 1`,
    )
    .get(agentGroupId) as Session | undefined;
}

export function getSessionsByAgentGroup(agentGroupId: string): Session[] {
  return getDb().prepare('SELECT * FROM sessions WHERE agent_group_id = ?').all(agentGroupId) as Session[];
}

export function getActiveSessions(): Session[] {
  return getDb().prepare("SELECT * FROM sessions WHERE status = 'active'").all() as Session[];
}

export function getAllSessions(): Session[] {
  return getDb().prepare('SELECT * FROM sessions').all() as Session[];
}

export function getRunningSessions(): Session[] {
  return getDb().prepare("SELECT * FROM sessions WHERE container_status IN ('running', 'idle')").all() as Session[];
}

export function reconcileStaleContainerStatus(): number {
  const res = getDb()
    .prepare("UPDATE sessions SET container_status = 'stopped' WHERE container_status IN ('running', 'idle')")
    .run();
  return res.changes;
}

export function updateSession(
  id: string,
  updates: Partial<Pick<Session, 'status' | 'container_status' | 'last_active' | 'runtime_route_id'>>,
): void {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }
  if (fields.length === 0) return;

  getDb()
    .prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = @id`)
    .run(values);
}

export function updateSessionOrigin(id: string, messagingGroupId: string | null, threadId: string | null): void {
  getDb()
    .prepare('UPDATE sessions SET messaging_group_id = ?, thread_id = ? WHERE id = ?')
    .run(messagingGroupId, threadId, id);
}

export function deleteSession(id: string): void {
  getDb().prepare('DELETE FROM sessions WHERE id = ?').run(id);
}

export function advanceSessionReviewAnalysis(id: string, seq: number): void {
  getDb()
    .prepare(
      `UPDATE sessions
       SET review_analyzed_seq = CASE
             WHEN review_analyzed_seq IS NULL OR review_analyzed_seq < ? THEN ?
             ELSE review_analyzed_seq
           END,
           review_last_seq = CASE
             WHEN review_last_seq IS NULL OR review_last_seq < ? THEN ?
             ELSE review_last_seq
           END
       WHERE id = ?
         AND (review_analyzed_seq IS NULL OR review_analyzed_seq < ?
              OR review_last_seq IS NULL OR review_last_seq < ?)`,
    )
    .run(seq, seq, seq, seq, id, seq, seq);
}

export function createPendingQuestion(pq: PendingQuestion): void {
  getDb()
    .prepare(
      `INSERT INTO pending_questions (question_id, session_id, message_out_id, platform_id, channel_type, thread_id, title, options_json, created_at)
       VALUES (@question_id, @session_id, @message_out_id, @platform_id, @channel_type, @thread_id, @title, @options_json, @created_at)`,
    )
    .run({
      question_id: pq.question_id,
      session_id: pq.session_id,
      message_out_id: pq.message_out_id,
      platform_id: pq.platform_id,
      channel_type: pq.channel_type,
      thread_id: pq.thread_id,
      title: pq.title,
      options_json: JSON.stringify(pq.options),
      created_at: pq.created_at,
    });
}

export function getPendingQuestion(questionId: string): PendingQuestion | undefined {
  const row = getDb().prepare('SELECT * FROM pending_questions WHERE question_id = ?').get(questionId) as
    (Omit<PendingQuestion, 'options'> & { options_json: string }) | undefined;
  if (!row) return undefined;
  const { options_json, ...rest } = row;
  return { ...rest, options: JSON.parse(options_json) };
}

export function deletePendingQuestion(questionId: string): void {
  getDb().prepare('DELETE FROM pending_questions WHERE question_id = ?').run(questionId);
}

export function createPendingApproval(
  pa: Partial<PendingApproval> &
    Pick<
      PendingApproval,
      'approval_id' | 'request_id' | 'action' | 'payload' | 'created_at' | 'title' | 'options_json'
    >,
): void {
  getDb()
    .prepare(
      `INSERT INTO pending_approvals
         (approval_id, session_id, request_id, action, payload, created_at,
          agent_group_id, channel_type, platform_id, platform_message_id, expires_at, status,
          title, question, options_json)
       VALUES
         (@approval_id, @session_id, @request_id, @action, @payload, @created_at,
          @agent_group_id, @channel_type, @platform_id, @platform_message_id, @expires_at, @status,
          @title, @question, @options_json)`,
    )
    .run({
      session_id: null,
      agent_group_id: null,
      channel_type: null,
      platform_id: null,
      platform_message_id: null,
      expires_at: null,
      status: 'pending',
      question: '',
      ...pa,
    });
}

export function getPendingApproval(approvalId: string): PendingApproval | undefined {
  return getDb().prepare('SELECT * FROM pending_approvals WHERE approval_id = ?').get(approvalId) as
    PendingApproval | undefined;
}

export function updatePendingApprovalStatus(approvalId: string, status: PendingApproval['status']): void {
  getDb().prepare('UPDATE pending_approvals SET status = ? WHERE approval_id = ?').run(status, approvalId);
}

export function deletePendingApproval(approvalId: string): void {
  getDb().prepare('DELETE FROM pending_approvals WHERE approval_id = ?').run(approvalId);
}

export function getPendingApprovalsByAction(action: string): PendingApproval[] {
  return getDb().prepare('SELECT * FROM pending_approvals WHERE action = ?').all(action) as PendingApproval[];
}

export function getAskQuestionRender(
  id: string,
): { title: string; question?: string; options: NormalizedOption[] } | undefined {
  const q = getPendingQuestion(id);
  if (q) return { title: q.title, options: q.options };
  const db = getDb();
  const a = db.prepare('SELECT title, question, options_json FROM pending_approvals WHERE approval_id = ?').get(id) as
    { title: string; question: string; options_json: string } | undefined;
  if (a?.title) return { title: a.title, question: a.question, options: JSON.parse(a.options_json) };

  if (hasTable(db, 'pending_channel_approvals')) {
    const c = db
      .prepare('SELECT title, question, options_json FROM pending_channel_approvals WHERE messaging_group_id = ?')
      .get(id) as { title: string; question: string; options_json: string } | undefined;
    if (c?.title) return { title: c.title, question: c.question, options: JSON.parse(c.options_json) };
  }

  if (hasTable(db, 'pending_sender_approvals')) {
    const s = db.prepare('SELECT title, question, options_json FROM pending_sender_approvals WHERE id = ?').get(id) as
      { title: string; question: string; options_json: string } | undefined;
    if (s?.title) return { title: s.title, question: s.question, options: JSON.parse(s.options_json) };
  }

  if (!hasTable(db, 'pending_logical_channel_bindings')) return undefined;
  const lcb = db.prepare('SELECT options_json FROM pending_logical_channel_bindings WHERE id = ?').get(id) as
    { options_json: string } | undefined;
  if (!lcb) return undefined;

  const optionMap = JSON.parse(lcb.options_json) as Record<string, string>;
  const manageMode = Object.values(optionMap).some(
    (target) => decodeTemplateTarget(target)?.rebind === true || target === LOGICAL_CHANNEL_UNBIND_TARGET,
  );
  const options: NormalizedOption[] = Object.entries(optionMap).map(([value, target]) => {
    const template = decodeTemplateTarget(target);
    if (template) return { ...templateOptionCopy(template.template, template.rebind), value };
    if (target === LOGICAL_CHANNEL_UNBIND_TARGET) return { ...UNBIND_OPTION_COPY, value };
    if (target === LOGICAL_CHANNEL_CANCEL_TARGET) return { ...cancelOptionCopy(manageMode), value };
    const channel = db.prepare('SELECT name FROM logical_channels WHERE id = ?').get(target) as
      { name: string } | undefined;
    return { ...channelOptionCopy(channel?.name ?? target), value };
  });
  const templateMode = Object.values(optionMap).some((target) => target.startsWith('template:'));
  return {
    title: manageMode ? 'Manage topic type' : templateMode ? 'Choose topic type' : 'Logical channel binding needed',
    options,
  };
}
