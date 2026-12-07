import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAgentGroup } from '../src/shared/db/agent-groups.js';
import { closeDb, getDb } from '../src/shared/db/connection.js';
import { createSession } from '../src/shared/db/sessions.js';
import { getDestinationByTarget } from '../src/core/destinations/agent-destinations.js';
import type { Session } from '../src/shared/types.js';
import { initMigratedTestDb } from '../src/shared/db/__tests__/migrated-test-db.js';

const TEST_DIR = '/tmp/nanoclaw-test-register-a2a-destination';

vi.mock('../src/shared/config.js', async () => {
  const actual = await vi.importActual('../src/shared/config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

const { registerA2aDestination } = await import('./register-a2a-destination.js');
const { initSessionFolder, inboundDbPath } = await import('../src/core/session/session-manager.js');
const Database = (await import('better-sqlite3')).default;

function maintenanceAuthority() {
  return { assertOwned: vi.fn() };
}

function now(): string {
  return new Date().toISOString();
}

describe('registerA2aDestination', () => {
  const FROM = 'ag-a2a-from';
  const TO = 'ag-a2a-to';

  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    initMigratedTestDb();

    createAgentGroup({ id: FROM, name: 'From Agent', folder: 'from-agent', created_at: now() });
    createAgentGroup({ id: TO, name: 'To Agent', folder: 'to-agent', created_at: now() });
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('reports missing-source / missing-target and writes nothing', () => {
    const missingSource = registerA2aDestination('nonexistent-from', TO, true);
    expect(missingSource.status).toBe('missing-source');
    expect(getDestinationByTarget('nonexistent-from', 'agent', TO)).toBeUndefined();

    const missingTarget = registerA2aDestination(FROM, 'nonexistent-to', true);
    expect(missingTarget.status).toBe('missing-target');
    expect(getDestinationByTarget(FROM, 'agent', 'nonexistent-to')).toBeUndefined();
  });

  it('defaults to dry-run: reports the plan but writes nothing', () => {
    const result = registerA2aDestination(FROM, TO, false);
    expect(result.status).toBe('dry-run');
    expect(result.localName).toBe('to-agent');
    expect(getDestinationByTarget(FROM, 'agent', TO)).toBeUndefined();
  });

  it('--apply creates the one-directional destination row (not the reverse)', () => {
    const authority = maintenanceAuthority();
    const result = registerA2aDestination(FROM, TO, true, authority);
    expect(result.status).toBe('applied');
    expect(authority.assertOwned).toHaveBeenCalledTimes(1);

    const forward = getDestinationByTarget(FROM, 'agent', TO);
    expect(forward?.target_id).toBe(TO);

    expect(getDestinationByTarget(TO, 'agent', FROM)).toBeUndefined();
  });

  it('is idempotent: re-running after --apply reports already-exists and does not duplicate', () => {
    const authority = maintenanceAuthority();
    registerA2aDestination(FROM, TO, true, authority);
    const second = registerA2aDestination(FROM, TO, true, authority);
    expect(second.status).toBe('already-exists');

    const rows = getDb()
      .prepare('SELECT COUNT(*) AS count FROM agent_destinations WHERE agent_group_id = ? AND target_id = ?')
      .get(FROM, TO) as { count: number };
    expect(rows.count).toBe(1);
  });

  it('projects the new destination into every active session of the source agent', () => {
    const activeSession: Session = {
      id: 'sess-a2a-active',
      agent_group_id: FROM,
      messaging_group_id: null,
      thread_id: null,
      logical_channel_id: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    };
    createSession(activeSession);
    initSessionFolder(FROM, activeSession.id);

    const authority = maintenanceAuthority();
    const result = registerA2aDestination(FROM, TO, true, authority);
    expect(result.status).toBe('applied');
    expect(result.projectedSessions).toEqual([activeSession.id]);
    expect(authority.assertOwned).toHaveBeenCalledTimes(2);

    const sessionDb = new Database(inboundDbPath(FROM, activeSession.id), { readonly: true });
    const projected = sessionDb
      .prepare("SELECT * FROM destinations WHERE type = 'agent' AND agent_group_id = ?")
      .get(TO);
    sessionDb.close();
    expect(projected).toBeDefined();
  });

  it('dedupes the local name against an existing destination in the same namespace', () => {
    const otherTarget = 'ag-a2a-other';
    createAgentGroup({
      id: otherTarget,
      name: 'To Agent',
      folder: 'to-agent-2',
      created_at: now(),
    });

    const authority = maintenanceAuthority();
    registerA2aDestination(FROM, otherTarget, true, authority);
    const result = registerA2aDestination(FROM, TO, true, authority);
    expect(result.status).toBe('applied');
    expect(result.localName).toBe('to-agent-2');
  });

  it('refuses a real write when no maintenance authority was supplied', () => {
    expect(() => registerA2aDestination(FROM, TO, true)).toThrow(
      'Host maintenance lease is required to register an A2A destination',
    );
    expect(getDestinationByTarget(FROM, 'agent', TO)).toBeUndefined();
  });
});
