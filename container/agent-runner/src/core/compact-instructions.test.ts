import { describe, expect, it } from 'bun:test';

import { buildPostCompactReminder } from './compact-instructions.js';

describe('buildPostCompactReminder', () => {
  it('demands <message to> wrapping and lists names when destinations exist', () => {
    const out = buildPostCompactReminder(['casa', 'dev-channel']);

    expect(out).toContain('You MUST wrap all responses in <message to="name">');
    expect(out).toContain('`casa`');
    expect(out).toContain('`dev-channel`');
    expect(out).not.toContain('(none)');
  });

  it('instructs plain-text replies (no wrapping) when there are zero destinations', () => {
    const out = buildPostCompactReminder([]);

    expect(out).toContain('plain text');
    expect(out).toContain('do NOT wrap');
    expect(out).not.toContain('You MUST wrap');
    expect(out).not.toContain('(none)');
  });

  it('always points at the message attributes', () => {
    for (const names of [[], ['casa']]) {
      expect(buildPostCompactReminder(names)).toContain('<message from="..." sender="..." time="...">');
    }
  });
});
