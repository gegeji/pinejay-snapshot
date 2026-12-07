import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getAuditEvents } from '../../shared/db/audit-events.js';
import { closeDb, createAgentGroup, getDb } from '../../shared/db/index.js';
import {
  acceptSuggestion,
  createSuggestion,
  expireSuggestions,
  getSuggestion,
  listSuggestions,
  normalizeSuggestionBody,
  rejectSuggestion,
  retireSuggestion,
  suggestionFingerprint,
  SuggestionTransitionError,
  type CreateSuggestionInput,
} from './suggestions.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const GROUP = 'g-retro';
const OTHER = 'g-other';
const HOST = { kind: 'host', id: 'retrospective' } as const;
const ADMIN = { kind: 'user', id: 'telegram:42', display: 'Admin' } as const;
const NOW = new Date('2026-10-03T08:00:00.000Z');

function suggest(overrides: Partial<CreateSuggestionInput> = {}) {
  return createSuggestion({
    agentGroupId: GROUP,
    runId: null,
    category: 'fact',
    body: 'The speaker is 示例巳, not 例丙乙.',
    actor: HOST,
    now: NOW,
    ...overrides,
  });
}

beforeEach(() => {
  initMigratedTestDb();
  const at = '2026-06-01T00:00:00.000Z';
  createAgentGroup({ id: GROUP, name: 'Retro', folder: GROUP, created_at: at });
  createAgentGroup({ id: OTHER, name: 'Other', folder: OTHER, created_at: at });
});

afterEach(() => {
  closeDb();
});

describe('fingerprint', () => {
  it('ignores case, width and whitespace but not category', () => {
    expect(normalizeSuggestionBody('  Use  ＡＢＣ\n\tplease ')).toBe('use abc please');
    expect(suggestionFingerprint('fact', 'Use ABC please')).toBe(suggestionFingerprint('fact', ' use  ａｂｃ please'));
    expect(suggestionFingerprint('fact', 'x')).not.toBe(suggestionFingerprint('preference', 'x'));
  });
});

describe('createSuggestion', () => {
  it('stores a suggested entry that expires in 14 days and audits its creation', () => {
    const result = suggest({ evidence: [{ sessionId: 's1', messageSeq: 3, quote: '示例巳' }], scope: 'this group' });
    expect(result.outcome).toBe('created');
    const s = result.suggestion;
    expect(s).toMatchObject({
      status: 'suggested',
      version: 1,
      repeatCount: 0,
      scope: 'this group',
      evidence: [{ sessionId: 's1', messageSeq: 3, quote: '示例巳' }],
      expiresAt: '2026-10-17T08:00:00.000Z',
    });
    const audit = getAuditEvents({ agentGroupId: GROUP });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'review_suggestion.suggested', target_id: s.id, actor_kind: 'host' });
  });

  it.each(['suggested', 'active', 'rejected', 'expired'] as const)(
    'counts a literal repeat of a %s entry instead of inserting',
    (status) => {
      const first = suggest().suggestion;
      getDb().prepare('UPDATE review_suggestions SET status = ? WHERE id = ?').run(status, first.id);
      const again = suggest({ body: 'the speaker is 示例巳,   NOT 例丙乙.' });
      expect(again.outcome).toBe('duplicate');
      expect(again.suggestion.id).toBe(first.id);
      expect(again.suggestion.repeatCount).toBe(1);
      expect(listSuggestions(GROUP)).toHaveLength(1);
    },
  );

  it('allows the same text again after the entry was retired, and in another group', () => {
    const first = suggest().suggestion;
    getDb().prepare(`UPDATE review_suggestions SET status = 'retired' WHERE id = ?`).run(first.id);
    expect(suggest().outcome).toBe('created');
    expect(suggest({ agentGroupId: OTHER }).outcome).toBe('created');
  });
});

describe('transitions', () => {
  it('accepts at the expected version and records actor and before/after', () => {
    const s = suggest().suggestion;
    const { suggestion, retired } = acceptSuggestion({ id: s.id, expectedVersion: 1, actor: ADMIN, now: NOW });
    expect(suggestion).toMatchObject({ status: 'active', decidedBy: ADMIN.id, decidedAt: NOW.toISOString() });
    expect(retired).toEqual([]);
    const accept = getAuditEvents({ agentGroupId: GROUP }).find((e) => e.action === 'review_suggestion.active');
    expect(accept).toMatchObject({ actor_kind: 'user', actor_id: ADMIN.id, status: 'succeeded' });
    expect(JSON.parse(accept!.metadata_json)).toMatchObject({ before: 'suggested', after: 'active' });
  });

  it('refuses a stale version, a wrong group and an unknown id', () => {
    const s = suggest().suggestion;
    expect(() => acceptSuggestion({ id: s.id, expectedVersion: 2, actor: ADMIN })).toThrow(SuggestionTransitionError);
    expect(() => acceptSuggestion({ id: s.id, expectedVersion: 1, actor: ADMIN, agentGroupId: OTHER })).toThrow(
      SuggestionTransitionError,
    );
    expect(() => rejectSuggestion({ id: 'nope', expectedVersion: 1, actor: ADMIN })).toThrow(SuggestionTransitionError);
    expect(getSuggestion(s.id)?.status).toBe('suggested');
  });

  it('allows only the lifecycle moves', () => {
    const a = suggest({ body: 'a' }).suggestion;
    expect(() => retireSuggestion({ id: a.id, actor: ADMIN })).toThrow(/suggested to retired/);
    rejectSuggestion({ id: a.id, expectedVersion: 1, actor: ADMIN });
    expect(() => acceptSuggestion({ id: a.id, expectedVersion: 1, actor: ADMIN })).toThrow(/rejected to active/);

    const b = suggest({ body: 'b' }).suggestion;
    acceptSuggestion({ id: b.id, expectedVersion: 1, actor: ADMIN });
    expect(() => rejectSuggestion({ id: b.id, expectedVersion: 1, actor: ADMIN })).toThrow(/active to rejected/);
    expect(retireSuggestion({ id: b.id, actor: ADMIN }).status).toBe('retired');
    expect(() => retireSuggestion({ id: b.id, actor: ADMIN })).toThrow(/retired to retired/);
  });

  it('retires the active entry an accepted suggestion supersedes', () => {
    const old = suggest({ body: 'old' }).suggestion;
    acceptSuggestion({ id: old.id, expectedVersion: 1, actor: ADMIN });
    const replacement = suggest({ body: 'new', targetId: old.id }).suggestion;
    const { retired } = acceptSuggestion({ id: replacement.id, expectedVersion: 1, actor: ADMIN });
    expect(retired.map((entry) => entry.id)).toEqual([old.id]);
    expect(getSuggestion(old.id)?.status).toBe('retired');
  });

  it('does not touch a superseded target of another group', () => {
    const foreign = suggest({ agentGroupId: OTHER, body: 'foreign' }).suggestion;
    acceptSuggestion({ id: foreign.id, expectedVersion: 1, actor: ADMIN });
    const s = suggest({ body: 'mine', targetId: foreign.id }).suggestion;
    expect(acceptSuggestion({ id: s.id, expectedVersion: 1, actor: ADMIN }).retired).toEqual([]);
    expect(getSuggestion(foreign.id)?.status).toBe('active');
  });
});

describe('expireSuggestions', () => {
  it('lapses only suggested entries past their expiry, as the system actor', () => {
    const due = suggest({ body: 'due' }).suggestion;
    const accepted = suggest({ body: 'accepted' }).suggestion;
    acceptSuggestion({ id: accepted.id, expectedVersion: 1, actor: ADMIN });
    const fresh = suggest({ body: 'fresh', now: new Date('2026-10-10T00:00:00.000Z') }).suggestion;

    expect(expireSuggestions(new Date('2026-10-16T00:00:00.000Z'))).toEqual([]);
    const expired = expireSuggestions(new Date('2026-10-17T08:00:00.000Z'));
    expect(expired.map((entry) => entry.id)).toEqual([due.id]);
    expect(expired[0]).toMatchObject({ status: 'expired', decidedBy: null, decidedAt: null });
    expect(getSuggestion(accepted.id)?.status).toBe('active');
    expect(getSuggestion(fresh.id)?.status).toBe('suggested');
    const audit = getAuditEvents({ agentGroupId: GROUP }).find((e) => e.action === 'review_suggestion.expired');
    expect(audit).toMatchObject({ actor_kind: 'system', actor_id: 'retrospective-expiry' });
  });
});
