import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../../shared/db/connection.js';
import { getAuditEvents } from '../../shared/db/audit-events.js';
import type { Session } from '../../shared/types.js';
import { handleRecordAuditEvent } from './record-action.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const session: Session = {
  id: 'sess-1',
  agent_group_id: 'system_hermes',
  messaging_group_id: 'mg-1',
  thread_id: null,
  logical_channel_id: null,
  status: 'active',
  container_status: 'running',
  last_active: null,
  created_at: '2026-05-08T00:00:00.000Z',
};

beforeEach(() => {
  initMigratedTestDb();
});

afterEach(() => closeDb());

describe('record_audit_event delivery action', () => {
  it('mirrors a container event while overriding trusted session context', async () => {
    await handleRecordAuditEvent(
      {
        action: 'record_audit_event',
        message_id: 'msg-1',
        event: {
          actor_kind: 'agent',
          actor_id: 'fake-agent',
          action: 'patch_file',
          status: 'succeeded',
          target_kind: 'file',
          target_path: 'hermes_insights.md',
          session_id: 'fake-session',
          agent_group_id: 'fake-group',
          messaging_group_id: 'fake-mg',
          causation_id: 'fake-cause',
          summary: 'patched insight',
          metadata_json: { patch_id: 'patch-1' },
        },
      },
      session,
      { messageId: 'msg-host' },
    );

    const [event] = getAuditEvents({ limit: 1 });
    expect(event.actor_kind).toBe('agent');
    expect(event.actor_id).toBe('system_hermes');
    expect(event.session_id).toBe('sess-1');
    expect(event.agent_group_id).toBe('system_hermes');
    expect(event.messaging_group_id).toBe('mg-1');
    expect(event.action).toBe('patch_file');
    expect(event.target_path).toBe('hermes_insights.md');
    expect(event.causation_id).toBe('msg-host');
    expect(JSON.parse(event.metadata_json)).toMatchObject({
      patch_id: 'patch-1',
      submitted_causation_id: 'fake-cause',
    });
  });

  it('accepts object metadata and serialized metadata_json objects', async () => {
    await handleRecordAuditEvent(
      {
        action: 'record_audit_event',
        event: {
          action: 'patch_file',
          status: 'succeeded',
          target_kind: 'file',
          target_path: 'hermes_insights.md',
          metadata: { source: 'metadata-field' },
          metadata_json: JSON.stringify({ source: 'metadata-json-field' }),
        },
      },
      session,
      { messageId: 'msg-host' },
    );

    await handleRecordAuditEvent(
      {
        action: 'record_audit_event',
        event: {
          action: 'patch_file',
          status: 'succeeded',
          target_kind: 'file',
          target_path: 'hermes_insights.md',
          metadata_json: JSON.stringify({ source: 'serialized-json' }),
        },
      },
      session,
      { messageId: 'msg-host-2' },
    );

    const events = getAuditEvents({ limit: 2 });
    expect(JSON.parse(events[1].metadata_json)).toEqual({ source: 'metadata-field' });
    expect(JSON.parse(events[0].metadata_json)).toEqual({ source: 'serialized-json' });
  });

  it('records diagnostic metadata when metadata_json string is invalid', async () => {
    await handleRecordAuditEvent(
      {
        action: 'record_audit_event',
        event: {
          action: 'patch_file',
          status: 'succeeded',
          target_kind: 'file',
          target_path: 'hermes_insights.md',
          metadata_json: 'not-json',
        },
      },
      session,
      { messageId: 'msg-host' },
    );

    const [event] = getAuditEvents({ limit: 1 });
    expect(JSON.parse(event.metadata_json)).toEqual({
      __audit_metadata_error: 'invalid metadata_json',
      submitted_metadata_json: 'not-json',
    });
  });

  it('records rejected audit submission when required fields are missing', async () => {
    await handleRecordAuditEvent({ action: 'record_audit_event', event: { action: 'patch_file' } }, session, {
      messageId: 'msg-host',
    });

    const [event] = getAuditEvents({ limit: 1 });
    expect(event.actor_kind).toBe('system');
    expect(event.actor_id).toBe('delivery');
    expect(event.status).toBe('rejected');
    expect(event.action).toBe('record_audit_event');
    expect(event.target_kind).toBe('audit_event');
    expect(event.session_id).toBe('sess-1');
    expect(event.agent_group_id).toBe('system_hermes');
    expect(event.messaging_group_id).toBe('mg-1');
    expect(event.summary).toContain('missing target_kind');
    expect(JSON.parse(event.metadata_json)).toEqual({
      submitted_event: { action: 'patch_file' },
    });
  });
});
