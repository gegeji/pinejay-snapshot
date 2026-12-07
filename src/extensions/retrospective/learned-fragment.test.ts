import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import { renderLearnedFragment } from './learned-fragment.js';
import { acceptSuggestion, createSuggestion, rejectSuggestion, type SuggestionCategory } from './suggestions.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const GROUP = 'g-learned';
const HOST = { kind: 'host', id: 'retrospective' } as const;
const ADMIN = { kind: 'user', id: 'telegram:42' } as const;

function add(category: SuggestionCategory, body: string, opts: { scope?: string; at?: string; accept?: boolean } = {}) {
  const { suggestion } = createSuggestion({
    agentGroupId: GROUP,
    runId: null,
    category,
    body,
    scope: opts.scope,
    skill: category === 'procedure' ? { name: 'p', description: 'd', body: 'b' } : null,
    actor: HOST,
    now: new Date(opts.at ?? '2026-10-01T10:00:00.000Z'),
  });
  if (opts.accept !== false) acceptSuggestion({ id: suggestion.id, expectedVersion: 1, actor: ADMIN });
  return suggestion;
}

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({ id: GROUP, name: 'L', folder: GROUP, created_at: '2026-06-01T00:00:00Z' });
});

afterEach(() => {
  closeDb();
});

describe('renderLearnedFragment', () => {
  it('returns null when the group has no active entry', () => {
    expect(renderLearnedFragment({ id: GROUP })).toBeNull();
    add('fact', 'pending', { accept: false });
    const rejected = add('preference', 'rejected', { accept: false });
    rejectSuggestion({ id: rejected.id, expectedVersion: 1, actor: ADMIN });
    add('procedure', 'a skill');
    expect(renderLearnedFragment({ id: GROUP })).toBeNull();
  });

  it('groups active facts, preferences and behavior with scope and source date', () => {
    add('behavior', 'Answer briefly\n  in chat.', { scope: 'casual chat', at: '2026-09-30T12:00:00.000Z' });
    add('fact', 'The speaker is 示例巳.', { at: '2026-09-28T12:00:00.000Z' });
    add('preference', '以后都用简体回答', { scope: '所有回复', at: '2026-09-29T12:00:00.000Z' });
    expect(renderLearnedFragment({ id: GROUP })).toBe(
      [
        '## Confirmed learnings',
        '',
        'The user confirmed each entry below. Apply an entry only within its stated scope.',
        '',
        '### Facts',
        '',
        '- The speaker is 示例巳. (from 2026-09-28)',
        '',
        '### Preferences',
        '',
        '- 以后都用简体回答 (scope: 所有回复; from 2026-09-29)',
        '',
        '### Behavior',
        '',
        '- Answer briefly in chat. (scope: casual chat; from 2026-09-30)',
        '',
      ].join('\n'),
    );
  });
});
