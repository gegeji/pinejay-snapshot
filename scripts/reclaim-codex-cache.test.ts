import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { buildReclaimPlan } from './reclaim-codex-cache.js';

let root: string;

function makeCodexHome(group: string, session: string, files: Record<string, number>): string {
  const codexDir = path.join(root, group, session, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  for (const [relative, bytes] of Object.entries(files)) {
    const full = path.join(codexDir, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, Buffer.alloc(bytes, 1));
  }
  return codexDir;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-reclaim-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('buildReclaimPlan', () => {
  it('plans only the three declared rebuildable directories', () => {
    makeCodexHome('feed_intel', 'sess-1', {
      'plugins/cache/openai-curated-remote/gmail/manifest.json': 1000,
      '.tmp/app-server-remote-plugin-sync-v1/plugins/.git/objects/pack/x.pack': 2000,
      'cache/remote_plugin_catalog/abc.json': 3000,
      'sessions/2026/08/rollout.jsonl': 4000,
      'logs_2.sqlite': 5000,
      'state_5.sqlite': 6000,
      'memories_1.sqlite': 70,
      'goals_1.sqlite': 80,
      'auth.json': 90,
      'config.toml': 100,
      installation_id: 10,
    });

    const plan = buildReclaimPlan(root, []);

    expect(plan.scannedHomes).toBe(1);
    expect(plan.sessions).toHaveLength(1);
    expect(plan.sessions[0]!.targets.map((t) => path.basename(t.dir)).sort()).toEqual(['.tmp', 'cache', 'plugins']);
    expect(plan.totalBytes).toBe(6000);
    expect(plan.totalBytes).toBeLessThan(4000 + 5000 + 6000);
  });

  it('skips a session whose session directory is bind-mounted', () => {
    makeCodexHome('feed_intel', 'sess-live', { 'plugins/cache/x': 1000 });
    const sessionPath = path.join(root, 'feed_intel', 'sess-live');

    const plan = buildReclaimPlan(root, [sessionPath]);

    expect(plan.skippedMounted).toBe(1);
    expect(plan.sessions).toHaveLength(0);
    expect(plan.totalBytes).toBe(0);
  });

  it('skips a session whose codex home alone is bind-mounted', () => {
    const codexDir = makeCodexHome('feed_intel', 'sess-codex-only', { 'plugins/cache/x': 1000 });

    const plan = buildReclaimPlan(root, [codexDir]);

    expect(plan.skippedMounted).toBe(1);
    expect(plan.sessions).toHaveLength(0);
  });

  it('does not treat a sibling with a shared name prefix as mounted', () => {
    makeCodexHome('feed_intel', 'sess-1', { 'plugins/cache/x': 1000 });
    const decoy = path.join(root, 'feed_intel', 'sess-1-other');

    const plan = buildReclaimPlan(root, [decoy]);

    expect(plan.skippedMounted).toBe(0);
    expect(plan.sessions).toHaveLength(1);
  });

  it('never counts a symlink, even one pointing outside the session', () => {
    const codexDir = makeCodexHome('feed_intel', 'sess-links', { 'plugins/cache/real': 500 });
    const outside = path.join(root, 'outside-target');
    fs.writeFileSync(outside, Buffer.alloc(9_000, 1));
    fs.symlinkSync(outside, path.join(codexDir, 'plugins', 'escape'));

    const plan = buildReclaimPlan(root, []);

    expect(plan.totalBytes).toBe(500);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('reports a codex home with nothing reclaimable as scanned but not planned', () => {
    makeCodexHome('qa_agent', 'sess-clean', { 'logs_2.sqlite': 1000, 'auth.json': 10 });

    const plan = buildReclaimPlan(root, []);

    expect(plan.scannedHomes).toBe(1);
    expect(plan.sessions).toHaveLength(0);
  });

  it('ignores session directories that never ran codex', () => {
    fs.mkdirSync(path.join(root, 'qa_agent', 'sess-claude'), { recursive: true });
    fs.writeFileSync(path.join(root, 'qa_agent', 'sess-claude', 'inbound.db'), Buffer.alloc(100, 1));

    const plan = buildReclaimPlan(root, []);

    expect(plan.scannedHomes).toBe(0);
    expect(plan.sessions).toHaveLength(0);
  });

  it('orders the plan by reclaimable size so the biggest offenders are visible first', () => {
    makeCodexHome('a', 'small', { 'cache/x': 100 });
    makeCodexHome('b', 'large', { '.tmp/y': 9000 });

    const plan = buildReclaimPlan(root, []);

    expect(plan.sessions.map((s) => s.sessionId)).toEqual(['large', 'small']);
  });
});
