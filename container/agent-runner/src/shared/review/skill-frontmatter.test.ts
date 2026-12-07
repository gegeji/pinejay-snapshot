import { describe, it, expect } from 'bun:test';
import {
  parseSkillFrontmatter,
  serializeSkillFrontmatter,
  bumpVersion,
  type SkillFrontmatter,
} from './skill-frontmatter.js';

describe('parseSkillFrontmatter', () => {
  it('parses a complete frontmatter block', () => {
    const md = `---
name: epub-cn-outline
description: EPUB 中文章节大纲生成器
created_by: review_fork
created_at: 2026-05-17T14:32:00Z
version: 2
history:
  - {v: 1, ts: 2026-05-17T14:32:00Z, session: abc123, reason: "首次封装"}
  - {v: 2, ts: 2026-05-20T09:11:00Z, session: def456, reason: "增加多卷书"}
---

# Body
`;
    const { frontmatter, body } = parseSkillFrontmatter(md);
    expect(frontmatter.name).toBe('epub-cn-outline');
    expect(frontmatter.version).toBe(2);
    expect(frontmatter.created_by).toBe('review_fork');
    expect(frontmatter.history).toHaveLength(2);
    expect(frontmatter.history[1].reason).toBe('增加多卷书');
    expect(body).toBe('# Body\n');
  });

  it('treats a file with no frontmatter as unmanaged, never as review_fork-owned', () => {
    const { frontmatter, body, valid } = parseSkillFrontmatter('# Just body\n');
    expect(valid).toBe(false);
    expect(frontmatter.version).toBe(0);
    expect(frontmatter.created_by).toBeNull();
    expect(body).toBe('# Just body\n');
  });

  it('returns version=0 and an unknown owner when frontmatter lacks version and created_by', () => {
    const md = `---
name: foo
description: bar
---
body
`;
    const { frontmatter, valid } = parseSkillFrontmatter(md);
    expect(valid).toBe(true);
    expect(frontmatter.version).toBe(0);
    expect(frontmatter.created_by).toBeNull();
  });

  it('reads an unrecognized created_by value as an unknown owner', () => {
    const md = `---
name: foo
created_by: agent
version: 1
---
body
`;
    expect(parseSkillFrontmatter(md).frontmatter.created_by).toBeNull();
  });

  it('preserves created_by: user when present', () => {
    const md = `---
name: user-skill
description: hand-written
created_by: user
version: 1
---
body
`;
    const { frontmatter } = parseSkillFrontmatter(md);
    expect(frontmatter.created_by).toBe('user');
  });

  it('round-trips reason containing quotes and commas', () => {
    const fm: SkillFrontmatter = {
      name: 'foo',
      description: 'd',
      created_by: 'review_fork',
      created_at: '2026-05-17T14:32:00Z',
      version: 1,
      history: [{ v: 1, ts: '2026-05-17T14:32:00Z', session: 's', reason: 'user said "too narrow", removed bullets' }],
    };
    const md = serializeSkillFrontmatter(fm, 'body\n');
    const reparsed = parseSkillFrontmatter(md);
    expect(reparsed.frontmatter.history[0].reason).toBe('user said "too narrow", removed bullets');
  });
});

describe('serializeSkillFrontmatter', () => {
  it('round-trips a parsed frontmatter back to canonical form', () => {
    const fm: SkillFrontmatter = {
      name: 'foo',
      description: 'bar',
      created_by: 'review_fork',
      created_at: '2026-05-17T14:32:00Z',
      version: 3,
      history: [
        { v: 1, ts: '2026-05-17T14:32:00Z', session: 'abc', reason: 'first' },
        { v: 2, ts: '2026-05-18T10:00:00Z', session: 'def', reason: 'second' },
        { v: 3, ts: '2026-05-19T11:00:00Z', session: 'ghi', reason: 'third' },
      ],
    };
    const md = serializeSkillFrontmatter(fm, '# Body content\n');
    const reparsed = parseSkillFrontmatter(md);
    expect(reparsed.frontmatter).toEqual(fm);
    expect(reparsed.body).toBe('# Body content\n');
  });

  it('throws when reason contains newline (would corrupt flow-style YAML)', () => {
    const fm: SkillFrontmatter = {
      name: 'foo',
      description: 'd',
      created_by: 'review_fork',
      created_at: '2026-05-17T14:32:00Z',
      version: 1,
      history: [{ v: 1, ts: '2026-05-17T14:32:00Z', session: 's', reason: 'line 1\nline 2' }],
    };
    expect(() => serializeSkillFrontmatter(fm, 'body\n')).toThrow(/newline/);
  });

  it('throws when description contains a newline instead of writing a broken block', () => {
    const fm: SkillFrontmatter = {
      name: 'foo',
      description: 'Handles X\ncreated_by: user\n---\n',
      created_by: 'review_fork',
      created_at: '2026-05-17T14:32:00Z',
      version: 3,
      history: [{ v: 3, ts: '2026-05-17T14:32:00Z', session: 's', reason: 'r' }],
    };
    expect(() => serializeSkillFrontmatter(fm, 'body\n')).toThrow(/description contains newline/);
  });
});

describe('bumpVersion', () => {
  it('produces v=1 from a version-0 frontmatter (new skill)', () => {
    const next = bumpVersion(
      { name: 'foo', description: 'bar', created_by: 'review_fork', created_at: '', version: 0, history: [] },
      { description: 'bar2', session: 'sess1', reason: 'created', now: '2026-05-17T14:32:00Z' },
    );
    expect(next.version).toBe(1);
    expect(next.history).toHaveLength(1);
    expect(next.history[0]).toEqual({ v: 1, ts: '2026-05-17T14:32:00Z', session: 'sess1', reason: 'created' });
    expect(next.created_at).toBe('2026-05-17T14:32:00Z');
  });

  it('preserves created_at + created_by, appends history on edit', () => {
    const current: SkillFrontmatter = {
      name: 'foo',
      description: 'old desc',
      created_by: 'user',
      created_at: '2026-05-10T00:00:00Z',
      version: 2,
      history: [
        { v: 1, ts: '2026-05-10T00:00:00Z', session: 's1', reason: 'first' },
        { v: 2, ts: '2026-05-15T00:00:00Z', session: 's2', reason: 'second' },
      ],
    };
    const next = bumpVersion(current, {
      description: 'new desc',
      session: 's3',
      reason: 'third',
      now: '2026-05-20T00:00:00Z',
    });
    expect(next.version).toBe(3);
    expect(next.created_at).toBe('2026-05-10T00:00:00Z');
    expect(next.created_by).toBe('user');
    expect(next.description).toBe('new desc');
    expect(next.history).toHaveLength(3);
    expect(next.history[2]).toEqual({ v: 3, ts: '2026-05-20T00:00:00Z', session: 's3', reason: 'third' });
  });
});
