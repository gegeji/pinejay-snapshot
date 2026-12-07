import { afterEach, describe, expect, it } from 'vitest';

import {
  authorizeContainerRead,
  authorizeContainerWrite,
  CHRONICLE_ENTRY_READ_OPS,
  CONTAINER_WRITE_GRANTS,
  chronicleServiceGroupIds,
  setChronicleEntryReadGroups,
} from './access-policy.js';
import { READ_OP_NAMES } from './dispatch.js';

afterEach(() => setChronicleEntryReadGroups(() => new Set()));

describe('Chronicle reads for entry groups', () => {
  it('opens only existing read ops', () => {
    for (const op of CHRONICLE_ENTRY_READ_OPS) expect(READ_OP_NAMES.has(op), op).toBe(true);
  });

  it('lets a named entry group read its record and nothing else', () => {
    setChronicleEntryReadGroups(() => new Set(['soul_agent']));
    expect(
      authorizeContainerRead({ op: 'view-day', argv: ['{"date":"2026-03-01"}'], agentGroupId: 'soul_agent' }),
    ).toEqual({
      ok: true,
    });
    expect(authorizeContainerRead({ op: 'query-fragment-batches', argv: [], agentGroupId: 'soul_agent' }).ok).toBe(
      false,
    );
    expect(
      authorizeContainerRead({ op: 'query-sql', argv: ['SELECT * FROM agent_traces'], agentGroupId: 'soul_agent' }).ok,
    ).toBe(false);
    expect(chronicleServiceGroupIds()).toContain('soul_agent');
  });

  it('refuses every write from an entry group, on both routes and for unknown ops', () => {
    setChronicleEntryReadGroups(() => new Set(['soul_agent']));
    for (const op of [...Object.keys(CONTAINER_WRITE_GRANTS), 'add-fragment', 'no-such-op']) {
      for (const route of ['bridge', 'outbound'] as const) {
        expect(authorizeContainerWrite({ op, agentGroupId: 'soul_agent', route }).ok, `${op} ${route}`).toBe(false);
      }
    }
  });

  it('closes reads as soon as the setting is emptied', () => {
    setChronicleEntryReadGroups(() => new Set());
    expect(authorizeContainerRead({ op: 'view-day', argv: [], agentGroupId: 'soul_agent' }).ok).toBe(false);
    expect(chronicleServiceGroupIds()).not.toContain('soul_agent');
  });

  it('keeps groups outside Chronicle and the entry groups out', () => {
    setChronicleEntryReadGroups(() => new Set(['soul_agent']));
    expect(authorizeContainerRead({ op: 'view-day', argv: [], agentGroupId: 'qa_agent' }).ok).toBe(false);
    expect(chronicleServiceGroupIds()).not.toContain('qa_agent');
  });

  it('does not narrow a Chronicle group that is also named in the setting', () => {
    setChronicleEntryReadGroups(() => new Set(['chronicle_agent']));
    expect(authorizeContainerWrite({ op: 'add-fragment', agentGroupId: 'chronicle_agent', route: 'bridge' }).ok).toBe(
      true,
    );
    expect(authorizeContainerRead({ op: 'query-fragment-batches', argv: [], agentGroupId: 'chronicle_agent' }).ok).toBe(
      true,
    );
  });
});
