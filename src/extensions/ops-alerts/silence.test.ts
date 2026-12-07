import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAuditEventsForTarget } from '../../shared/db/audit-events.js';
import { closeDb, getDb } from '../../shared/db/connection.js';
import { getIssueAck } from '../../shared/db/issue-acks.js';
import type { Session } from '../../shared/types.js';
import type { ApprovalHandlerContext } from '../../shared/contracts/approval-handler.js';
import { handleOpsAlertSilence, OPS_ALERT_SILENCE_OPTIONS, type OpsAlertSilencePayload } from './silence.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const NOW = new Date('2026-08-05T12:00:00.000Z');

const backendSession: Session = {
  id: 'sess-admin',
  agent_group_id: 'admin_agent',
  messaging_group_id: null,
  thread_id: null,
  logical_channel_id: null,
  status: 'active',
  container_status: 'idle',
  last_active: null,
  created_at: '2026-08-01T00:00:00.000Z',
};

function ctx(overrides: Partial<ApprovalHandlerContext> = {}): ApprovalHandlerContext {
  const payload: OpsAlertSilencePayload = {
    issueKey: 'issue-v1-deadbeef00000000cafe',
    kind: 'schedule.task-failed-after-max-retries',
    agentGroupId: 'feed_intel',
  };
  return {
    session: backendSession,
    payload,
    selectedOption: 'silence_24h',
    userId: 'telegram:12345',
    notify: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  initMigratedTestDb();
});

afterEach(() => {
  vi.useRealTimers();
  closeDb();
});

describe('handleOpsAlertSilence', () => {
  it('registers all three card values as handled', () => {
    expect(OPS_ALERT_SILENCE_OPTIONS.map((o) => (typeof o === 'string' ? o : o.value))).toEqual([
      'silence_24h',
      'silence_7d',
      'mark_resolved',
    ]);
  });

  it('silence_24h: computes until = now + 24h, sets the ack, and returns wake:false', async () => {
    const result = await handleOpsAlertSilence(ctx({ selectedOption: 'silence_24h' }));

    expect(result).toMatchObject({ wake: false, auditStatus: 'succeeded' });
    const ack = getIssueAck('issue-v1-deadbeef00000000cafe');
    expect(ack?.until).toBe('2026-08-06T12:00:00.000Z');
    expect(ack?.reason).toBe('操作员静默 24 小时');
  });

  it('silence_7d: computes until = now + 7d, sets the ack, and returns wake:false', async () => {
    const result = await handleOpsAlertSilence(ctx({ selectedOption: 'silence_7d' }));

    expect(result).toMatchObject({ wake: false, auditStatus: 'succeeded' });
    const ack = getIssueAck('issue-v1-deadbeef00000000cafe');
    expect(ack?.until).toBe('2026-08-12T12:00:00.000Z');
    expect(ack?.reason).toBe('操作员静默 7 天');
  });

  it('mark_resolved: writes a 7-day ack with a distinguishing reason, not a longer/permanent window', async () => {
    const result = await handleOpsAlertSilence(ctx({ selectedOption: 'mark_resolved' }));

    expect(result).toMatchObject({ wake: false, auditStatus: 'succeeded' });
    const ack = getIssueAck('issue-v1-deadbeef00000000cafe');
    expect(ack?.until).toBe('2026-08-12T12:00:00.000Z');
    expect(ack?.reason).not.toBe('操作员静默 7 天');
    expect(ack?.reason).toContain('标记为已处理');
  });

  it('records an issue-ack-set audit row matching write-routes.ts issue-ack-set shape, in addition to (not instead of) the caller-level approval_response row', async () => {
    await handleOpsAlertSilence(
      ctx({
        selectedOption: 'silence_7d',
        userId: 'telegram:999',
        payload: {
          issueKey: 'issue-v1-abc123',
          kind: 'agent.sdk-error',
          agentGroupId: 'talk_agent',
        },
      }),
    );

    const events = getAuditEventsForTarget('issue', 'issue-v1-abc123');
    expect(events).toHaveLength(1);
    const [row] = events;
    expect(row).toMatchObject({
      actor_kind: 'user',
      actor_id: 'telegram:999',
      action: 'runtime_board.issue.ack_set',
      status: 'succeeded',
      target_kind: 'issue',
      target_id: 'issue-v1-abc123',
      redaction_level: 'standard',
    });
    expect(row!.summary).toContain('issue-v1-abc123');
    expect(row!.summary).toContain('2026-08-12T12:00:00.000Z');
    const metadata = JSON.parse(row!.metadata_json) as Record<string, unknown>;
    expect(metadata).toMatchObject({ kind: 'agent.sdk-error', agentGroupId: 'talk_agent', decision: 'silence_7d' });
  });

  it('does not call ctx.notify — the backend session has no chat turn to notify into', async () => {
    const notify = vi.fn();
    await handleOpsAlertSilence(ctx({ notify }));
    expect(notify).not.toHaveBeenCalled();
  });

  it('missing issueKey: returns wake:false + failed, without touching issue_acks', async () => {
    const result = await handleOpsAlertSilence(ctx({ payload: { kind: 'x', agentGroupId: null } }));

    expect(result).toMatchObject({ wake: false, auditStatus: 'failed' });
    expect(getIssueAck('issue-v1-deadbeef00000000cafe')).toBeUndefined();
  });

  it('unsupported decision: returns wake:false + failed, without touching issue_acks', async () => {
    const result = await handleOpsAlertSilence(ctx({ selectedOption: 'not-a-real-option' }));

    expect(result).toMatchObject({ wake: false, auditStatus: 'failed' });
    expect(getIssueAck('issue-v1-deadbeef00000000cafe')).toBeUndefined();
  });

  it('a throwing issue_acks write still returns wake:false + failed, never propagates', async () => {
    getDb().exec('DROP TABLE issue_acks');

    const result = await handleOpsAlertSilence(ctx({ selectedOption: 'silence_24h' }));

    expect(result).toMatchObject({ wake: false, auditStatus: 'failed' });
    expect(String((result as { auditSummary?: string }).auditSummary)).toContain('issue-v1-deadbeef00000000cafe');
  });

  it('a throwing audit write keeps the persisted ack, reports success, and stays wake:false', async () => {
    getDb().exec('DROP TABLE audit_events');

    const result = await handleOpsAlertSilence(ctx({ selectedOption: 'silence_24h' }));

    expect(result).toMatchObject({ wake: false, auditStatus: 'succeeded' });
    expect(getIssueAck('issue-v1-deadbeef00000000cafe')?.until).toBe('2026-08-06T12:00:00.000Z');
  });
});
