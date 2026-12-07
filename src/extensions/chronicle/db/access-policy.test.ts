import { describe, expect, it } from 'vitest';

import {
  authorizeContainerRead,
  authorizeContainerWrite,
  CHRONICLE_SERVICE_GROUP_IDS,
  CHRONICLE_WRITER_ACTORS,
  CONTAINER_WRITE_GRANTS,
  HOST_ONLY_CHRONICLE_WRITE_OPS,
} from './access-policy.js';
import { WRITE_OP_NAMES } from './dispatch.js';

describe('chronicle access policy', () => {
  it('decides every registered write op exactly once', () => {
    const granted = Object.keys(CONTAINER_WRITE_GRANTS);
    const hostOnly = [...HOST_ONLY_CHRONICLE_WRITE_OPS];
    expect(granted.filter((op) => HOST_ONLY_CHRONICLE_WRITE_OPS.has(op))).toEqual([]);
    expect([...granted, ...hostOnly].sort()).toEqual([...WRITE_OP_NAMES].sort());
  });

  it('grants writes only to Chronicle groups, except session-bound turn telemetry', () => {
    for (const [op, grant] of Object.entries(CONTAINER_WRITE_GRANTS)) {
      if (grant.groups === 'any') {
        expect({ op, sessionSlot: grant.sessionSlot, routes: grant.routes }).toEqual({
          op,
          sessionSlot: expect.any(Number),
          routes: ['outbound'],
        });
        continue;
      }
      for (const group of grant.groups) expect(CHRONICLE_SERVICE_GROUP_IDS).toContain(group);
    }
  });

  it('names the Host signature of every group that holds a signed write grant', () => {
    for (const [op, grant] of Object.entries(CONTAINER_WRITE_GRANTS)) {
      if (grant.groups === 'any') {
        expect({ op, unsigned: grant.unsigned }).toEqual({ op, unsigned: true });
        continue;
      }
      for (const group of grant.groups) expect(CHRONICLE_WRITER_ACTORS[group], `${op}/${group}`).toBeTruthy();
    }
    for (const name of Object.values(CHRONICLE_WRITER_ACTORS)) expect(name).not.toMatch(/^(host|repair:|panel:)/);
  });

  it('gives the read-only web advisor no write at all', () => {
    for (const op of WRITE_OP_NAMES) {
      if (CONTAINER_WRITE_GRANTS[op]?.groups === 'any') continue;
      for (const route of ['bridge', 'outbound'] as const) {
        expect(authorizeContainerWrite({ op, agentGroupId: 'chronicle_web_agent', route }).ok).toBe(false);
      }
    }
  });

  it('accepts from the outbound queue only what the agent-runner itself writes', () => {
    const outbound = [...WRITE_OP_NAMES].filter(
      (op) => authorizeContainerWrite({ op, agentGroupId: 'chronicle_agent', route: 'outbound' }).ok,
    );
    expect(outbound.sort()).toEqual(['add-fragment-if-new', 'complete-trace']);
    const qa = [...WRITE_OP_NAMES].filter(
      (op) => authorizeContainerWrite({ op, agentGroupId: 'qa2_agent', route: 'outbound' }).ok,
    );
    expect(qa).toEqual(['complete-trace']);
  });

  it('keeps restore-statement to the Host for every container group and route', () => {
    for (const agentGroupId of [...CHRONICLE_SERVICE_GROUP_IDS, 'some_other_group'])
      for (const route of ['bridge', 'outbound'] as const)
        expect(authorizeContainerWrite({ op: 'restore-statement', agentGroupId, route })).toEqual({
          ok: false,
          reason: "chronicle write op 'restore-statement' is host-only",
        });
  });

  it('leaves unknown ops to the writer, which answers UNKNOWN_OP', () => {
    expect(authorizeContainerWrite({ op: 'bogus', agentGroupId: 'chronicle_agent', route: 'bridge' })).toEqual({
      ok: true,
    });
  });

  it.each([
    ['SELECT raw_prompt FROM agent_traces', false],
    ['select * from Agent_Traces_FTS where agent_traces_fts match "x"', false],
    ['SELECT * FROM [chronicle_read_log]', false],
    ['SELECT id, title FROM events WHERE title LIKE "%trace%"', true],
    ['SELECT name FROM sqlite_master', true],
  ])('query-sql %j allowed=%s', (sql, allowed) => {
    expect(authorizeContainerRead({ op: 'query-sql', argv: [sql], agentGroupId: 'chronicle_compiler' }).ok).toBe(
      allowed,
    );
  });

  it('refuses reads from groups outside Chronicle and trace ops from every group', () => {
    expect(authorizeContainerRead({ op: 'stats', argv: [], agentGroupId: 'talk_agent' }).ok).toBe(false);
    for (const group of CHRONICLE_SERVICE_GROUP_IDS) {
      expect(authorizeContainerRead({ op: 'query-traces', argv: [], agentGroupId: group }).ok).toBe(false);
      expect(authorizeContainerRead({ op: 'stats', argv: [], agentGroupId: group }).ok).toBe(true);
    }
  });
});
