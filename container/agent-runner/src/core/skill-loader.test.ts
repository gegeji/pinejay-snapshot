import { describe, it, expect } from 'bun:test';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { recordSkillUsage, resolveSkillSearchPaths, mergeSkillManifest } from './skill-loader.js';

describe('recordSkillUsage', () => {
  it('appends a JSONL line with ts + slug + session_id', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'));
    recordSkillUsage({ slug: 'foo', sessionId: 'abc', groupDir: tmp, now: () => '2026-05-17T14:32:00Z' });
    const content = fs.readFileSync(path.join(tmp, '.skill-usage.jsonl'), 'utf8');
    expect(content).toBe(`{"ts":"2026-05-17T14:32:00Z","slug":"foo","session_id":"abc"}\n`);
  });

  it('append-only — multiple calls produce one line each', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-'));
    recordSkillUsage({ slug: 'a', sessionId: 's', groupDir: tmp, now: () => '2026-05-17T14:32:00Z' });
    recordSkillUsage({ slug: 'b', sessionId: 's', groupDir: tmp, now: () => '2026-05-17T14:32:01Z' });
    const lines = fs.readFileSync(path.join(tmp, '.skill-usage.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
  });

  it('does not throw when write fails (best-effort)', () => {
    expect(() =>
      recordSkillUsage({
        slug: 'x',
        sessionId: 's',
        groupDir: '/nonexistent/path/that/does/not/exist',
        now: () => '2026-05-17T14:32:00Z',
      }),
    ).not.toThrow();
  });
});

describe('resolveSkillSearchPaths', () => {
  it('returns shared and group paths', () => {
    const r = resolveSkillSearchPaths('/workspace/agent');
    expect(r).toContain('/app/host-plugin/skills');
    expect(r).toContain('/workspace/agent/skills');
  });
});

describe('mergeSkillManifest', () => {
  it('group skill overrides shared skill with same slug', () => {
    const shared = [
      { slug: 'a', path: '/shared/a/SKILL.md' },
      { slug: 'b', path: '/shared/b/SKILL.md' },
    ];
    const group = [
      { slug: 'a', path: '/group/a/SKILL.md' },
      { slug: 'c', path: '/group/c/SKILL.md' },
    ];
    const merged = mergeSkillManifest({ shared, group });
    const a = merged.find((s) => s.slug === 'a')!;
    expect(a.path).toBe('/group/a/SKILL.md');
    expect(merged.find((s) => s.slug === 'b')?.path).toBe('/shared/b/SKILL.md');
    expect(merged.find((s) => s.slug === 'c')?.path).toBe('/group/c/SKILL.md');
  });
});
