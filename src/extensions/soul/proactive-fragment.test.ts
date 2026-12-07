import { describe, expect, it } from 'vitest';

import { SOUL_AGENT_GROUP_ID } from './instruction-fragment.js';
import { renderSoulProactive } from './proactive-fragment.js';

describe('Soul proactive fragment', () => {
  it('renders for Soul only, and only while checks are on', () => {
    expect(renderSoulProactive({ id: SOUL_AGENT_GROUP_ID }, true)).toContain('Background checks and follow-ups');
    expect(renderSoulProactive({ id: SOUL_AGENT_GROUP_ID }, false)).toBeNull();
    expect(renderSoulProactive({ id: 'qa_agent' }, true)).toBeNull();
  });

  it('states the corrections, the follow-up source and the answer about what was looked at', () => {
    const text = renderSoulProactive({ id: SOUL_AGENT_GROUP_ID }, true)!;
    expect(text).toContain('send one correction that names the email that changed it');
    expect(text).toContain('`quiet: true`');
    expect(text).toContain('write where it came from');
    expect(text).toContain('wake-judgements/YYYY-MM-DD.md');
    expect(text).toContain('`memory_search`');
    expect(text).toContain('`judgement` block');
    expect(text).toContain('outside your conversation with the user');
    expect(text).toContain('`basis`');
    expect(text).toContain('Write a link as the bare address');
    expect(text).toContain('or the user asked you to keep an eye on something');
  });
});
