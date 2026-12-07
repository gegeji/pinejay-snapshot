import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type Database from 'better-sqlite3';

import { closeDb, initTestDb } from './connection.js';
import {
  applyGroupConfigCutover,
  planGroupConfigCutover,
  removeGroupContainerJsonFiles,
  setCutoverWorkspaceRoot,
} from './group-config-cutover.js';
import { migration139MoveContainerJsonIntoGroupConfig } from './migrations/139-group-config-single-source.js';
import { migrations, runMigrations } from './migrations/index.js';
import { getGroupConfig } from '../groups-host/group-config.js';
import { createUrlPrefetchHook } from '../../extensions/x-browser/inbound-prefetch.js';

vi.mock('../../extensions/x-browser/url-prefetch.js', () => ({
  prefetchUrls: async (text: string) =>
    text.includes('https://x.com/')
      ? [{ url: 'https://x.com/a/status/1', title: 't', source: 'x', content: 'body' }]
      : [],
}));

afterEach(() => closeDb());

function preCutoverDb() {
  const db = initTestDb();
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied TEXT NOT NULL)',
  );
  for (const m of migrations.filter((x) => x.name !== 'group-config-single-source')) m.up(db);
  const now = '2026-11-20T00:00:00.000Z';
  const group = db.prepare(
    "INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, 'codex', ?)",
  );
  const config = db.prepare(
    `INSERT INTO container_configs (agent_group_id, provider, model, effort, image_tag, cli_scope, runtime_routes, updated_at)
     VALUES (?, 'codex', 'claude-x', ?, ?, ?, ?, ?)`,
  );
  const routes = (r: unknown) => JSON.stringify(r);
  group.run('legacy', 'Legacy', 'legacy', now);
  config.run(
    'legacy',
    'high',
    'img:legacy',
    'global',
    routes({
      defaultRoute: 'primary',
      routes: {
        primary: { runtime: 'codex', model: 'gpt-a', auth: { mode: 'oauth' }, serviceTier: 'fast' },
        backup: { runtime: 'claude', model: 'claude-a', auth: { mode: 'api-key', outlet: 'anthropic' } },
      },
    }),
    now,
  );
  group.run('rev', 'Revision', 'rev', now);
  config.run(
    'rev',
    'low',
    null,
    'group',
    routes({
      defaultRoute: 'gem',
      routes: {
        gem: { runtime: 'gemini', model: 'g', auth: { mode: 'api-key', outlet: 'x' } },
        keep: { runtime: 'claude', model: 'claude-b', auth: { mode: 'oauth' } },
      },
    }),
    now,
  );
  db.prepare(
    `INSERT INTO group_config_revisions (id, agent_group_id, revision_number, config_json, config_sha256, schema_version, actor, source, operation_id, created_at)
     VALUES ('r1', 'rev', 1, ?, 'x', 1, 't', 't', 'op', ?)`,
  ).run(
    JSON.stringify({
      mcpServers: {},
      packages: { apt: ['jq'], npm: [] },
      additionalMounts: [],
      skills: 'all',
      effort: 'xhigh',
      provider: 'codex',
    }),
    now,
  );
  db.prepare(
    "INSERT INTO group_config_heads (agent_group_id, desired_revision_id, active_revision_id, reader_mode, updated_at) VALUES ('rev', 'r1', 'r1', 'revision', ?)",
  ).run(now);
  const session = db.prepare(
    "INSERT INTO sessions (id, agent_group_id, thread_id, agent_provider, runtime_route_id, status, container_status, created_at) VALUES (?, ?, ?, 'claude', ?, 'active', 'stopped', ?)",
  );
  session.run('s-gem', 'rev', 't-gem', 'gem', now);
  session.run('s-keep', 'rev', 't-keep', 'keep', now);
  return db;
}

describe('group configuration cutover', () => {
  it('keeps what each read mode spawned on, converts routes to channels and deletes the rest', () => {
    const db = preCutoverDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-'));
    fs.mkdirSync(path.join(workspace, 'legacy'));
    fs.writeFileSync(
      path.join(workspace, 'legacy', 'container.json'),
      JSON.stringify({ urlPrefetch: false, provider: 'x' }),
    );

    const plan = planGroupConfigCutover(db, workspace);
    const legacy = plan.groups.find((g) => g.agentGroupId === 'legacy')!;
    const rev = plan.groups.find((g) => g.agentGroupId === 'rev')!;
    expect(legacy.config).toMatchObject({
      effort: 'high',
      cliScope: 'global',
      urlPrefetch: false,
      runtimeRoutes: {
        defaultRoute: 'primary',
        routes: {
          primary: { channel: 'codex-oauth', model: 'gpt-a', serviceTier: 'fast' },
          backup: { channel: 'claude-api-key', model: 'claude-a', outlet: 'anthropic' },
        },
      },
    });
    expect(legacy.config).not.toHaveProperty('provider');
    expect(legacy.config).not.toHaveProperty('model');
    expect(rev.config).toMatchObject({ effort: 'xhigh', packages: { apt: ['jq'] } });
    expect(rev.config).not.toHaveProperty('provider');
    expect(rev.deletedRoutes.map((d) => d.routeId)).toEqual(['gem']);
    expect(rev.defaultRouteAfter).toBe('keep');
    expect(rev.rowValuesDropped.map((d) => d.field)).toContain('effort');
    expect(plan.pinsToClear).toEqual([{ sessionId: 's-gem', agentGroupId: 'rev', routeId: 'gem' }]);

    applyGroupConfigCutover(db, workspace);
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map((t) => t.name);
    expect(tables).not.toContain('container_configs');
    expect(tables).not.toContain('group_config_activation_receipts');
    const cols = (t: string) =>
      (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols('agent_groups')).not.toContain('agent_provider');
    expect(cols('sessions')).not.toContain('agent_provider');
    expect(cols('group_config_heads')).toEqual(['agent_group_id', 'current_revision_id', 'updated_at']);
    const current = db
      .prepare(
        "SELECT r.config_json, r.schema_version FROM group_config_heads h JOIN group_config_revisions r ON r.id = h.current_revision_id WHERE h.agent_group_id = 'rev'",
      )
      .get() as { config_json: string; schema_version: number };
    expect(current.schema_version).toBe(2);
    expect(JSON.parse(current.config_json).runtimeRoutes).toEqual({
      defaultRoute: 'keep',
      routes: { keep: { channel: 'claude-oauth', model: 'claude-b' } },
    });
    expect(db.prepare('SELECT runtime_route_id FROM sessions ORDER BY id').all()).toEqual([
      { runtime_route_id: null },
      { runtime_route_id: 'keep' },
    ]);
    expect(db.prepare('SELECT agent_group_id, image_tag FROM agent_group_images').all()).toEqual([
      { agent_group_id: 'legacy', image_tag: 'img:legacy' },
    ]);
  });

  it('deletes an api-key route without an outlet and leaves a group with no convertible route unconfigured', () => {
    const db = preCutoverDb();
    addLegacyGroup(db, 'orphan', {
      defaultRoute: 'only',
      routes: { only: { runtime: 'codex', model: 'gpt-b', auth: { mode: 'api-key' } } },
    });

    const orphan = planGroupConfigCutover(db, null).groups.find((g) => g.agentGroupId === 'orphan')!;
    expect(orphan.deletedRoutes.map((d) => d.routeId)).toEqual(['only']);
    expect(orphan.defaultRouteAfter).toBeNull();
    expect(orphan.config).not.toHaveProperty('runtimeRoutes');

    applyGroupConfigCutover(db, null);
    const current = db
      .prepare(
        "SELECT r.config_json FROM group_config_heads h JOIN group_config_revisions r ON r.id = h.current_revision_id WHERE h.agent_group_id = 'orphan'",
      )
      .get() as { config_json: string };
    expect(JSON.parse(current.config_json)).not.toHaveProperty('runtimeRoutes');
  });

  it('removes each migrated group container.json and nothing else in the group folder', () => {
    const db = preCutoverDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-'));
    for (const folder of ['legacy', 'rev']) {
      fs.mkdirSync(path.join(workspace, folder));
      fs.writeFileSync(path.join(workspace, folder, 'container.json'), '{}');
      fs.writeFileSync(path.join(workspace, folder, 'CLAUDE.md'), 'keep');
    }
    removeGroupContainerJsonFiles(workspace, applyGroupConfigCutover(db, workspace));
    for (const folder of ['legacy', 'rev']) {
      expect(fs.existsSync(path.join(workspace, folder, 'container.json'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, folder, 'CLAUDE.md'), 'utf8')).toBe('keep');
    }
  });

  it('deletes outlets outside the anthropic and openai families with their pool rows, fallbacks and routes', () => {
    const db = preCutoverDb();
    const outlet = db.prepare(
      `INSERT INTO api_outlets (id, name, upstream, auth_env_var, protocol_family, fallback_outlet_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, '2026-11-20')`,
    );
    outlet.run('vertex', 'vertex', 'https://example.test/vertex', 'VERTEX_KEY', 'google', null);
    outlet.run('oa', 'oa', 'https://example.test/openai', 'OA_KEY', 'openai', 'vertex');
    db.prepare(
      "INSERT INTO api_outlet_credentials (id, outlet_id, env_var, created_at) VALUES ('c1', 'vertex', 'VERTEX_KEY_2', '2026-11-20')",
    ).run();
    addLegacyGroup(db, 'viaVertex', {
      defaultRoute: 'main',
      routes: {
        main: { runtime: 'codex', model: 'gpt-c', auth: { mode: 'api-key', outlet: 'vertex' } },
        ok: { runtime: 'codex', model: 'gpt-d', auth: { mode: 'api-key', outlet: 'oa' } },
      },
    });

    const plan = planGroupConfigCutover(db, null);
    expect(plan.deletedOutlets.map((o) => o.id)).toEqual(['vertex', 'zenmux-vertex']);
    expect(plan.deletedOutlets[0]).toMatchObject({
      protocolFamily: 'google',
      authEnvVar: 'VERTEX_KEY',
      credentialEnvVars: ['VERTEX_KEY_2'],
      fallbackOf: ['oa'],
      routes: [{ agentGroupId: 'viaVertex', routeId: 'main' }],
    });
    const group = plan.groups.find((g) => g.agentGroupId === 'viaVertex')!;
    expect(group.deletedRoutes.map((d) => d.routeId)).toEqual(['main']);
    expect(group.defaultRouteAfter).toBe('ok');

    applyGroupConfigCutover(db, null);
    expect(db.prepare("SELECT id FROM api_outlets WHERE id IN ('vertex', 'zenmux-vertex', 'oa')").all()).toEqual([
      { id: 'oa' },
    ]);
    expect(db.prepare("SELECT fallback_outlet_id FROM api_outlets WHERE id = 'oa'").get()).toEqual({
      fallback_outlet_id: null,
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM api_outlet_credentials WHERE outlet_id = 'vertex'").get()).toEqual({
      n: 0,
    });
  });

  it('refuses to migrate existing groups without the workspace root', () => {
    const db = preCutoverDb();
    setCutoverWorkspaceRoot('');
    expect(() => migration139MoveContainerJsonIntoGroupConfig.up(db)).toThrow(/workspace root/);
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='container_configs'").get(),
    ).toBeDefined();
  });

  it('carries a revision-mode group container.json urlPrefetch into its revision, so prefetch keeps running', async () => {
    const db = preCutoverDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-'));
    fs.mkdirSync(path.join(workspace, 'rev'));
    fs.writeFileSync(
      path.join(workspace, 'rev', 'container.json'),
      JSON.stringify({ urlPrefetch: true, codexTurnTimeoutMs: 480000 }),
    );
    recordAppliedBeforeCutover(db);
    setCutoverWorkspaceRoot(workspace);

    const rev = planGroupConfigCutover(db, workspace).groups.find((g) => g.agentGroupId === 'rev')!;
    expect(rev.fileKeys).toEqual([
      { key: 'urlPrefetch', value: true, action: 'imported' },
      { key: 'codexTurnTimeoutMs', value: 480000, action: 'kept-revision', revisionValue: null },
    ]);

    runMigrations(db);
    expect(getGroupConfig('rev')?.urlPrefetch).toBe(true);
    expect(getGroupConfig('rev')?.codexTurnTimeoutMs).toBeUndefined();
    const hook = createUrlPrefetchHook();
    const out = await hook.handle(
      { text: 'look https://x.com/a/status/1', documents: [], hints: {} } as never,
      { agentGroupId: 'rev' } as never,
    );
    expect(out?.documents).toHaveLength(1);
    expect(fs.existsSync(path.join(workspace, 'rev', 'container.json'))).toBe(false);
  });

  it('keeps the group container.json files when the migration transaction rolls back', () => {
    const db = preCutoverDb();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-'));
    fs.mkdirSync(path.join(workspace, 'legacy'));
    fs.writeFileSync(path.join(workspace, 'legacy', 'container.json'), JSON.stringify({ urlPrefetch: true }));
    recordAppliedBeforeCutover(db);
    setCutoverWorkspaceRoot(workspace);
    db.exec(`CREATE TRIGGER fail_cutover_commit BEFORE INSERT ON schema_version
             WHEN NEW.name = 'group-config-single-source' BEGIN SELECT RAISE(ABORT, 'forced'); END`);

    expect(() => runMigrations(db)).toThrow(/forced/);
    expect(fs.existsSync(path.join(workspace, 'legacy', 'container.json'))).toBe(true);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'container_configs'").get()).toBeDefined();

    db.exec('DROP TRIGGER fail_cutover_commit');
    runMigrations(db);
    expect(getGroupConfig('legacy')?.urlPrefetch).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'legacy', 'container.json'))).toBe(false);
  });
});

function addLegacyGroup(db: Database.Database, id: string, routes: unknown): void {
  const now = '2026-11-20T00:00:00.000Z';
  db.prepare(
    "INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, 'codex', ?)",
  ).run(id, id, id, now);
  db.prepare(
    `INSERT INTO container_configs (agent_group_id, provider, effort, runtime_routes, updated_at)
     VALUES (?, 'codex', NULL, ?, ?)`,
  ).run(id, JSON.stringify(routes), now);
}

function recordAppliedBeforeCutover(db: Database.Database): void {
  const insert = db.prepare('INSERT OR IGNORE INTO schema_version (version, name, applied) VALUES (?, ?, ?)');
  migrations
    .filter((m) => m.name !== 'group-config-single-source')
    .forEach((m, i) => insert.run(i + 1, m.name, '2026-11-20T00:00:00.000Z'));
}
