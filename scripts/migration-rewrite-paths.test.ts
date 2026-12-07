import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  activateDesiredSettings,
  getActiveSettings,
  writeDesiredSettings,
} from '../src/shared/config-store/installation-config-revisions.js';
import { createAgentGroup } from '../src/shared/db/agent-groups.js';
import { closeDb, getDb, initTestDb } from '../src/shared/db/connection.js';
import { getGroupConfig } from '../src/shared/groups-host/group-config.js';
import { seedGroupConfig } from '../src/shared/groups-host/group-config-test-support.js';
import { runMigrations } from '../src/shared/db/migrations/index.js';
import { getCurrentGroupConfig } from '../src/shared/groups-host/config-revisions.js';
import {
  applyRewrite,
  expectedMountAllowlist,
  expectedStorageRoots,
  findClaudeLocalFiles,
  mapPath,
  parsePathMaps,
  planGroupMounts,
  planSettings,
  type RewritePlan,
} from './migration-rewrite-paths.js';

const MAC_KB = '/Users/example/projects/MyKnowledgeBase';
const KB = '/data/nanoclaw/knowledge-base';
const maps = parsePathMaps([
  `${MAC_KB}=${KB}`,
  '/Users/example/projects=/data/projects',
  '/Users/example/.nanoclaw/state=/data/nanoclaw/state',
]);
const macBookMounts = [
  { hostPath: MAC_KB, containerPath: 'kb', readonly: true },
  { hostPath: `${MAC_KB}/epub`, containerPath: 'kb/epub', readonly: false },
  { hostPath: `${MAC_KB}/talk`, containerPath: 'kb/talk', readonly: false },
  { hostPath: `${MAC_KB}/language`, containerPath: 'kb/language', readonly: false },
];

describe('path mapping', () => {
  it('uses the longest prefix on a segment boundary', () => {
    expect(mapPath(`${MAC_KB}/epub`, maps)).toBe(`${KB}/epub`);
    expect(mapPath('/Users/example/projects/other', maps)).toBe('/data/projects/other');
    expect(mapPath('/Users/example/.nanoclaw/state-old/x', maps)).toBe('/Users/example/.nanoclaw/state-old/x');
    expect(mapPath('/Users/example/.nanoclaw/state', maps)).toBe('/data/nanoclaw/state');
  });

  it('rejects relative or malformed maps', () => {
    expect(() => parsePathMaps(['relative=/data'])).toThrow();
    expect(() => parsePathMaps(['/only-old'])).toThrow();
  });

  it('prints storage roots whose hash matches the loader', () => {
    const roots = expectedStorageRoots({ codeRoot: '/opt/nanoclaw', dataRoot: '/data/nanoclaw', installId: 'id-1' });
    expect(roots).toMatchObject({
      codeRoot: '/opt/nanoclaw',
      stateRoot: '/data/nanoclaw/state',
      workspaceRoot: '/data/nanoclaw/workspaces',
      configRoot: '/data/nanoclaw/config',
      cacheRoot: '/data/nanoclaw/cache',
    });
    expect(roots.configHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('rewrite against a central database', () => {
  beforeEach(() => {
    runMigrations(initTestDb());
    const group = (id: string, mounts: unknown[]) => {
      createAgentGroup({ id, name: id, folder: id, created_at: '2026-09-17' });
      seedGroupConfig(id, { additionalMounts: mounts as never });
    };
    group('qa_book_nexus', macBookMounts);
    group('course_art_introduction', [{ hostPath: MAC_KB, containerPath: 'kb', readonly: true }]);
    group('qa_agent', [
      { hostPath: MAC_KB, containerPath: 'kb', readonly: true },
      { hostPath: `${MAC_KB}/talk`, containerPath: 'kb/talk', readonly: false },
      { hostPath: '/Users/example/projects/papers', containerPath: 'papers', readonly: true },
      { hostPath: '/Users/example/Desktop/unmapped', containerPath: 'desk', readonly: true },
    ]);
    group('plain', []);
    getDb().prepare(`UPDATE agent_groups SET archived_at = '2026-09-01' WHERE id = 'course_art_introduction'`).run();

    const written = writeDesiredSettings({
      settings: {
        NANOCLAW_X_USER_DATA_DIR: '/Users/example/.nanoclaw/state/x-browser-profile',
        NANOCLAW_CHROMIUM_PATH: '/Applications/Chromium.app/Contents/MacOS/Chromium',
        CODEX_MODEL: 'gpt-5.6',
      },
      actor: 'test',
      source: 'test',
      operationId: 'seed-settings',
      expectedDesiredRevisionId: null,
    });
    activateDesiredSettings({ expectedDesiredRevisionId: written.revision.id, operationId: 'seed-activate' });
  });
  afterEach(() => closeDb());

  const courseMounts = [
    { hostPath: `${KB}/epub`, containerPath: 'kb/epub', readonly: true },
    { hostPath: `${KB}/language`, containerPath: 'kb/language', readonly: true },
  ];

  function plan(): RewritePlan {
    return { groups: planGroupMounts(maps, KB), settings: planSettings(maps), claudeLocalFiles: [] };
  }

  it('reports Book mounts reduced to epub and language and lists groups that lose the knowledge base', () => {
    const current = plan();
    const byId = Object.fromEntries(current.groups.map((group) => [group.agentGroupId, group]));

    expect(byId.qa_book_nexus.after).toEqual([
      { hostPath: `${KB}/epub`, containerPath: 'kb/epub', readonly: false },
      { hostPath: `${KB}/language`, containerPath: 'kb/language', readonly: false },
    ]);
    expect(byId.qa_book_nexus.losesKnowledgeBase).toBe(false);
    expect(byId.course_art_introduction).toMatchObject({
      after: courseMounts,
      losesKnowledgeBase: false,
      archived: true,
    });
    expect(byId.qa_agent.after.map((mount) => mount.hostPath)).toEqual([
      '/data/projects/papers',
      '/Users/example/Desktop/unmapped',
    ]);
    expect(byId.qa_agent).toMatchObject({
      losesKnowledgeBase: true,
      unmappedMounts: ['/Users/example/Desktop/unmapped'],
    });
    expect(byId.plain.changed).toBe(false);

    expect(current.settings.changes).toEqual([]);
    expect(current.settings.unmapped).toEqual([]);
    expect(current.settings.next).toBeNull();

    expect(expectedMountAllowlist(current.groups, maps, KB).allowedRoots).toEqual([
      { path: '/data/nanoclaw/knowledge-base', allowReadWrite: true },
      { path: '/data/projects', allowReadWrite: true },
    ]);
  });

  it('applies through configuration revisions and is a no-op on rerun', () => {
    const authority = { assertOwned: vi.fn() };
    const original = plan();
    const first = applyRewrite(original, authority);

    expect(first.mountFailures).toEqual([]);
    expect(first.mountsWritten.sort()).toEqual(['course_art_introduction', 'qa_agent', 'qa_book_nexus']);
    expect(getCurrentGroupConfig('qa_book_nexus')?.config.additionalMounts.map((m) => m.containerPath)).toEqual([
      'kb/epub',
      'kb/language',
    ]);
    expect(getGroupConfig('course_art_introduction')!.additionalMounts).toEqual(courseMounts);
    const written = getDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM group_config_revisions WHERE operation_id = 'oracle-migration:mounts:qa_book_nexus'`,
      )
      .get() as { n: number };
    expect(written.n).toBe(1);
    expect(first.settingsRevisionId).toBeNull();
    expect(getActiveSettings()).toMatchObject({
      NANOCLAW_X_USER_DATA_DIR: '/Users/example/.nanoclaw/state/x-browser-profile',
    });

    const rerun = plan();
    expect(rerun.groups.filter((group) => group.changed)).toEqual([]);
    expect(rerun.settings.next).toBeNull();
    const second = applyRewrite(rerun, authority);
    expect(second).toEqual({ mountsWritten: [], mountFailures: [], settingsRevisionId: null });

    const revisionCount = () =>
      (getDb().prepare('SELECT COUNT(*) AS n FROM group_config_revisions').get() as { n: number }).n;
    const before = revisionCount();
    const replay = applyRewrite(original, authority);
    expect(replay.mountFailures).toEqual([]);
    expect(replay.settingsRevisionId).toBe(first.settingsRevisionId);
    expect(revisionCount()).toBe(before);
  });

  it('finds CLAUDE.local.md files that still mention a Mac path', () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-rewrite-claude-local-'));
    try {
      fs.mkdirSync(path.join(workspace, 'system_intelligence'));
      fs.writeFileSync(path.join(workspace, 'system_intelligence', 'CLAUDE.local.md'), `see ${MAC_KB}/notes`);
      fs.mkdirSync(path.join(workspace, 'clean'));
      fs.writeFileSync(path.join(workspace, 'clean', 'CLAUDE.local.md'), 'nothing');
      expect(findClaudeLocalFiles(workspace, maps)).toEqual([
        path.join(workspace, 'system_intelligence', 'CLAUDE.local.md'),
      ]);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});
