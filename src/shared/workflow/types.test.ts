import { describe, expect, it } from 'vitest';

import { CANONICAL_BRANCH, emptyIntegrationsState, emptyTopicsState, isTopicStatus } from './types.js';

describe('workflow types', () => {
  it('defines the canonical runtime branch', () => {
    expect(CANONICAL_BRANCH).toBe('main');
  });

  it('creates empty state containers', () => {
    expect(emptyTopicsState()).toEqual({ topics: [] });
    expect(emptyIntegrationsState()).toEqual({ integrations: [] });
  });

  it('recognizes valid topic statuses', () => {
    expect(isTopicStatus('claimed')).toBe(true);
    expect(isTopicStatus('active')).toBe(true);
    expect(isTopicStatus('integrating')).toBe(true);
    expect(isTopicStatus('blocked')).toBe(true);
    expect(isTopicStatus('closed')).toBe(true);
    expect(isTopicStatus('paused')).toBe(false);
  });
});
