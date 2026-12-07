import { describe, expect, it } from 'vitest';

import { wordbankPath } from './extension.js';

describe('wordbankPath', () => {
  it('is the language/wordbank subtree of the knowledge base, and empty without one', () => {
    expect(wordbankPath({ knowledgeBasePath: () => '/data/nanoclaw/knowledge-base' })).toBe(
      '/data/nanoclaw/knowledge-base/language/wordbank',
    );
    expect(wordbankPath({ knowledgeBasePath: () => '' })).toBe('');
  });
});
