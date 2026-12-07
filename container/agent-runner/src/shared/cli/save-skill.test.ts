import { describe, it, expect } from 'bun:test';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { saveSkill, listSkills } from './save-skill.js';

function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'save-skill-test-'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('saveSkill', () => {
  it('rejects slug with uppercase / underscore / space', () => {
    const root = tmpRoot();
    for (const slug of ['MySkill', 'my_skill', 'my skill']) {
      const result = saveSkill({ root, slug, description: 'd', body: 'b', reason: 'r' });
      expect(result.ok).toBe(false);
      expect(result.message).toContain('error');
    }
  });

  it('rejects empty description / body / reason', () => {
    const root = tmpRoot();
    expect(saveSkill({ root, slug: 'foo', description: '', body: 'b', reason: 'r' }).ok).toBe(false);
    expect(saveSkill({ root, slug: 'foo', description: 'd', body: '', reason: 'r' }).ok).toBe(false);
    expect(saveSkill({ root, slug: 'foo', description: 'd', body: 'b', reason: '' }).ok).toBe(false);
  });

  it('rejects a multi-line description', () => {
    const root = tmpRoot();
    const result = saveSkill({ root, slug: 'foo', description: 'line1\nline2', body: 'b', reason: 'r' });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('single line');
  });

  it('creates v1 SKILL.md with created_by: user (not review_fork)', () => {
    const root = tmpRoot();
    const result = saveSkill({
      root,
      slug: 'daily-standup-recap',
      description: 'Summarize the daily standup thread into action items',
      body: '# Daily standup recap\n',
      reason: 'User asked to save this workflow after the third time teaching it',
      session: 'sess1',
      now: '2026-07-01T14:32:00Z',
    });
    expect(result.ok).toBe(true);
    expect(result.version).toBe(1);
    const md = fs.readFileSync(path.join(root, 'daily-standup-recap/SKILL.md'), 'utf8');
    expect(md).toContain('version: 1');
    expect(md).toContain('created_by: user');
    expect(md).toContain('created_at: 2026-07-01T14:32:00Z');
    expect(md).toContain('# Daily standup recap');
    expect(fs.existsSync(path.join(root, 'daily-standup-recap/.history'))).toBe(false);
  });

  it('on edit, copies previous SKILL.md to .history/v<N>.md, bumps version, preserves created_by', () => {
    const root = tmpRoot();
    saveSkill({
      root,
      slug: 'foo',
      description: 'd1',
      body: 'body 1',
      reason: 'first',
      session: 's1',
      now: '2026-07-01T00:00:00Z',
    });
    const result = saveSkill({
      root,
      slug: 'foo',
      description: 'd2',
      body: 'body 2',
      reason: 'second',
      session: 's2',
      now: '2026-07-02T00:00:00Z',
    });
    expect(result.version).toBe(2);
    const current = fs.readFileSync(path.join(root, 'foo/SKILL.md'), 'utf8');
    expect(current).toContain('version: 2');
    expect(current).toContain('body 2');
    expect(current).toContain('created_by: user');
    expect(current).toContain('created_at: 2026-07-01T00:00:00Z');
    const v1 = fs.readFileSync(path.join(root, 'foo/.history/v1.md'), 'utf8');
    expect(v1).toContain('body 1');
    expect(v1).toContain('version: 1');
  });

  it('never flips created_by back to review_fork when editing a review_fork-created skill', () => {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, 'from-curator'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'from-curator/SKILL.md'),
      `---
name: from-curator
description: made by review-fork
created_by: review_fork
created_at: 2026-06-01T00:00:00Z
version: 1
history:
  - {v: 1, ts: 2026-06-01T00:00:00Z, session: rf1, reason: "auto-packaged"}
---
body
`,
    );
    const result = saveSkill({
      root,
      slug: 'from-curator',
      description: 'user tweaked it via /learn',
      body: 'new body',
      reason: 'user asked to tweak wording',
      session: 's2',
      now: '2026-07-02T00:00:00Z',
    });
    expect(result.ok).toBe(true);
    const md = fs.readFileSync(path.join(root, 'from-curator/SKILL.md'), 'utf8');
    expect(md).toContain('created_by: review_fork');
  });

  it('treats a corrupted SKILL.md (no version field) as a new skill', () => {
    const root = tmpRoot();
    fs.mkdirSync(path.join(root, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(root, 'broken/SKILL.md'), 'no frontmatter here, just body text\n');
    const result = saveSkill({
      root,
      slug: 'broken',
      description: 'repaired via /learn',
      body: 'fixed body',
      reason: 'frontmatter was missing',
      now: '2026-07-02T00:00:00Z',
    });
    expect(result.ok).toBe(true);
    expect(result.version).toBe(1);
  });

  it('defaults session to NANOCLAW_SESSION_ID when not passed explicitly', () => {
    const root = tmpRoot();
    const prev = process.env.NANOCLAW_SESSION_ID;
    process.env.NANOCLAW_SESSION_ID = 'env-session-123';
    try {
      saveSkill({ root, slug: 'foo', description: 'd', body: 'b', reason: 'r', now: '2026-07-02T00:00:00Z' });
      const md = fs.readFileSync(path.join(root, 'foo/SKILL.md'), 'utf8');
      expect(md).toContain('session: env-session-123');
    } finally {
      if (prev === undefined) delete process.env.NANOCLAW_SESSION_ID;
      else process.env.NANOCLAW_SESSION_ID = prev;
    }
  });
});

describe('listSkills', () => {
  it('returns an empty array when the root does not exist yet', () => {
    const root = path.join(tmpRoot(), 'does-not-exist');
    expect(listSkills(root)).toEqual([]);
  });

  it('lists saved skills sorted by slug, skipping dirs without SKILL.md', () => {
    const root = tmpRoot();
    saveSkill({ root, slug: 'zeta', description: 'z desc', body: 'b', reason: 'r', now: '2026-07-01T00:00:00Z' });
    saveSkill({ root, slug: 'alpha', description: 'a desc', body: 'b', reason: 'r', now: '2026-07-01T00:00:00Z' });
    fs.mkdirSync(path.join(root, 'empty-dir'));
    const skills = listSkills(root);
    expect(skills.map((s) => s.slug)).toEqual(['alpha', 'zeta']);
    expect(skills[0].description).toBe('a desc');
    expect(skills[0].created_by).toBe('user');
    expect(skills[0].version).toBe(1);
  });
});
