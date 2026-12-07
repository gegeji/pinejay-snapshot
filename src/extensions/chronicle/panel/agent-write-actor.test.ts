import http from 'http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChronicleAgentWriteHandler, type ChronicleWriteIdentity } from './agent-write-route.js';
import { _resetForTest as _resetWriterForTest } from '../chronicle-writer.js';
import { getWritableDb, _resetConnectionForTest } from '../db/connection.js';
import { openMigratedChronicleDb } from '../db/test-support.js';

const central = vi.hoisted(() => ({
  sessions: new Map<string, { id: string; agent_group_id: string; runtime_route_id: string | null }>(),
}));
vi.mock('../../../shared/db/sessions.js', () => ({ getSession: (id: string) => central.sessions.get(id) }));
vi.mock('../../../shared/groups-host/config-revisions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../shared/groups-host/config-revisions.js')>()),
  getCurrentGroupConfig: (_group: string) => ({
    revisionId: 'r1',
    revisionNumber: 1,
    savedAt: 't',
    savedBy: 'test',
    config: {
      mcpServers: {},
      packages: { apt: [], npm: [] },
      additionalMounts: [],
      skills: 'all',
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: {
          primary: { channel: 'codex-oauth', model: 'm' },
          'claude-session': { channel: 'claude-oauth', model: 'm' },
        },
      },
    },
  }),
}));
const events = vi.hoisted(() => [] as Array<{ detail: { kind: string } & Record<string, unknown> }>);
vi.mock('../../../shared/db/runtime-events.js', async (orig) => ({
  ...(await orig<typeof import('../../../shared/db/runtime-events.js')>()),
  recordRuntimeEvent: (input: { detail: { kind: string } & Record<string, unknown> }) => {
    events.push(input);
    return 'event';
  },
}));

describe('container write signature', () => {
  let server: http.Server;
  let base: string;
  let testDir: string;

  beforeEach(async () => {
    testDir = mkdtempSync(path.join(tmpdir(), 'chronicle-actor-'));
    openMigratedChronicleDb(path.join(testDir, 'chronicle.db'));
    const db = getWritableDb();
    db.prepare(
      `INSERT INTO fragments (id, raw_text, conversation_date, created_at) VALUES (1, '那天下雨', '2000-01-02', '2000-01-02T00:00:00Z')`,
    ).run();
    central.sessions.set('compiler-session', {
      id: 'compiler-session',
      agent_group_id: 'chronicle_compiler',
      runtime_route_id: 'primary',
    });
    events.length = 0;
    const identities: Record<string, ChronicleWriteIdentity> = {
      compiler: { agentGroupId: 'chronicle_compiler', sessionId: 'compiler-session' },
    };
    server = http.createServer(
      createChronicleAgentWriteHandler({
        resolveBearerIdentity: (bearer) => identities[bearer] ?? null,
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterEach(() => {
    server.close();
    _resetWriterForTest();
    _resetConnectionForTest();
    central.sessions.clear();
    rmSync(testDir, { recursive: true, force: true });
  });

  const overridden = () => events.filter((e) => e.detail.kind === 'chronicle.actor-overridden');

  it('records no claim when the writer rejects the write', async () => {
    const res = await fetch(`${base}/chronicle/write`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer compiler' },
      body: JSON.stringify({
        op: 'add-clarification-request',
        fields: { request_type: 'no_such_type', risk_level: 'low', question: '哪天？', source_fragment_ids: '[1]' },
        actor: '审计官',
      }),
    });
    expect(await res.json()).toMatchObject({ ok: false });
    expect(getWritableDb().prepare('SELECT COUNT(*) AS n FROM clarification_requests').get()).toEqual({ n: 0 });
    expect(overridden()).toEqual([]);
  });
});
