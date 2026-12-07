import { getDb } from './connection.js';

export interface IssueAckRow {
  issue_key: string;
  until: string;
  reason: string | null;
  created_at: string;
}

export function setIssueAck(issueKey: string, until: string, reason: string | null, createdAt: string): void {
  getDb()
    .prepare(
      `INSERT INTO issue_acks (issue_key, until, reason, created_at)
       VALUES (@issueKey, @until, @reason, @createdAt)
       ON CONFLICT(issue_key) DO UPDATE SET until = @until, reason = @reason, created_at = @createdAt`,
    )
    .run({ issueKey, until, reason, createdAt });
}

export function clearIssueAck(issueKey: string): void {
  getDb().prepare('DELETE FROM issue_acks WHERE issue_key = ?').run(issueKey);
}

export function getIssueAck(issueKey: string): IssueAckRow | undefined {
  return getDb().prepare('SELECT * FROM issue_acks WHERE issue_key = ?').get(issueKey) as IssueAckRow | undefined;
}

export function getAllIssueAcks(): IssueAckRow[] {
  return getDb().prepare('SELECT * FROM issue_acks').all() as IssueAckRow[];
}
