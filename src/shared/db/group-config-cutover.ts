import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type Database from 'better-sqlite3';

export const CUTOVER_SCHEMA_VERSION = 2;

let workspaceRoot: string | null = null;

export function setCutoverWorkspaceRoot(root: string): void {
  workspaceRoot = root;
}

export function cutoverWorkspaceRoot(): string | null {
  return workspaceRoot;
}

const FILE_ONLY_KEYS = ['urlPrefetch', 'harnessPolicy', 'turnInactivityTimeoutMs', 'codexTurnTimeoutMs'] as const;
const HOST_READ_FILE_KEYS: ReadonlySet<string> = new Set(['urlPrefetch']);

export interface FileKeyOutcome {
  key: string;
  value: unknown;
  action: 'imported' | 'same' | 'kept-revision';
  revisionValue?: unknown;
}
export const STORED_CONFIG_KEYS = [
  'mcpServers',
  'nmemCapability',
  'packages',
  'additionalMounts',
  'skills',
  'mcpTools',
  'assistantName',
  'maxMessagesPerPrompt',
  'effort',
  'urlPrefetch',
  'harnessPolicy',
  'turnInactivityTimeoutMs',
  'codexTurnTimeoutMs',
  'mcpServerToolAllow',
  'codexReasoningEffort',
] as const;
const CHANNELS = new Set(['codex-oauth', 'codex-api-key', 'claude-oauth', 'claude-api-key']);
const SUPPORTED_OUTLET_FAMILIES = ['anthropic', 'openai'];

export interface DeletedRoute {
  routeId: string;
  runtime: string | null;
  authMode: string | null;
  outlet: string | null;
  model: string | null;
  reason: string;
}

export interface DeletedOutlet {
  id: string;
  protocolFamily: string;
  upstream: string;
  authEnvVar: string;
  credentialEnvVars: string[];
  fallbackOf: string[];
  routes: Array<{ agentGroupId: string; routeId: string }>;
}

export interface GroupCutoverPlan {
  agentGroupId: string;
  name: string;
  folder: string;
  readerMode: 'legacy' | 'revision';
  revisionModeWithoutActive: boolean;
  config: Record<string, unknown>;
  routesBefore: number;
  deletedRoutes: DeletedRoute[];
  defaultRouteBefore: string | null;
  defaultRouteAfter: string | null;
  fileKeys: FileKeyOutcome[];
  rowValuesDropped: Array<{ field: string; row: unknown; kept: unknown }>;
  keysDropped: string[];
  imageTag: string | null;
  pinsToClear: number;
}

export interface CutoverPlan {
  groups: GroupCutoverPlan[];
  pinsToClear: Array<{ sessionId: string; agentGroupId: string; routeId: string }>;
  deletedOutlets: DeletedOutlet[];
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function columns(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
}

function json<T>(raw: string | null | undefined, fallback: T): T {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

type Row = Record<string, string | number | null>;

function configFromRow(row: Row): Record<string, unknown> {
  const config: Record<string, unknown> = {
    mcpServers: json(row.mcp_servers as string, {}),
    packages: { apt: json(row.packages_apt as string, []), npm: json(row.packages_npm as string, []) },
    additionalMounts: json(row.additional_mounts as string, []),
    skills: json(row.skills as string, 'all'),
  };
  if (row.mcp_tools != null) config.mcpTools = json(row.mcp_tools as string, []);
  if (row.assistant_name != null) config.assistantName = row.assistant_name;
  if (row.max_messages_per_prompt != null) config.maxMessagesPerPrompt = row.max_messages_per_prompt;
  if (row.effort != null) config.effort = row.effort;
  return config;
}

function convertRoute(
  routeId: string,
  raw: unknown,
  unsupportedOutlets: Map<string, DeletedOutlet>,
): { route?: Record<string, unknown>; deleted?: DeletedRoute } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const auth = (r.auth && typeof r.auth === 'object' ? r.auth : {}) as Record<string, unknown>;
  const runtime = typeof r.runtime === 'string' ? r.runtime.trim().toLowerCase() : null;
  const mode = typeof auth.mode === 'string' ? auth.mode.trim() : null;
  const outlet = typeof auth.outlet === 'string' && auth.outlet.trim() ? auth.outlet.trim() : null;
  const model = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : null;
  const deleted = (reason: string): { deleted: DeletedRoute } => ({
    deleted: { routeId, runtime, authMode: mode, outlet, model, reason },
  });
  const channel = `${runtime}-${mode}`;
  if (!CHANNELS.has(channel)) return deleted('not one of the four channels');
  if (!model) return deleted('no model');
  if (mode === 'api-key' && !outlet) return deleted('api-key without outlet');
  const dropped = mode === 'api-key' && outlet ? unsupportedOutlets.get(outlet) : undefined;
  if (dropped) return deleted(`outlet ${dropped.id} has protocol family ${dropped.protocolFamily}`);
  const route: Record<string, unknown> = { channel, model };
  if (mode === 'api-key') route.outlet = outlet;
  if (runtime === 'codex' && (r.serviceTier === 'fast' || r.serviceTier === 'default'))
    route.serviceTier = r.serviceTier;
  return { route };
}

export function readFileOnlyKeys(workspaceRoot: string | null, folder: string): Record<string, unknown> {
  if (!workspaceRoot) return {};
  const file = path.join(workspaceRoot, folder, 'container.json');
  if (!fs.existsSync(file)) return {};
  const raw = json<Record<string, unknown>>(fs.readFileSync(file, 'utf8'), {});
  const out: Record<string, unknown> = {};
  for (const key of FILE_ONLY_KEYS) if (raw[key] !== undefined) out[key] = raw[key];
  return out;
}

export function planGroupConfigCutover(db: Database.Database, workspaceRoot: string | null): CutoverPlan {
  const groups = db.prepare('SELECT id, name, folder FROM agent_groups ORDER BY id').all() as Array<{
    id: string;
    name: string;
    folder: string;
  }>;
  const rows = new Map(
    tableExists(db, 'container_configs')
      ? (db.prepare('SELECT * FROM container_configs').all() as Row[]).map((r) => [r.agent_group_id as string, r])
      : [],
  );
  const headCols = tableExists(db, 'group_config_heads') ? columns(db, 'group_config_heads') : new Set<string>();
  const heads = new Map(
    headCols.has('reader_mode')
      ? (db.prepare('SELECT * FROM group_config_heads').all() as Row[]).map((h) => [h.agent_group_id as string, h])
      : [],
  );
  const revision = db.prepare('SELECT config_json FROM group_config_revisions WHERE id = ?');
  const unsupportedOutlets = planDeletedOutlets(db);

  const plans: GroupCutoverPlan[] = [];
  const validRoutes = new Map<string, Set<string>>();
  for (const group of groups) {
    const row = rows.get(group.id) ?? {};
    const head = heads.get(group.id);
    const readerMode = head?.reader_mode === 'revision' ? 'revision' : 'legacy';
    const active = head?.active_revision_id
      ? (revision.get(head.active_revision_id) as { config_json: string } | undefined)
      : undefined;
    const revisionModeWithoutActive = readerMode === 'revision' && !active;

    let base: Record<string, unknown>;
    const fileValues = readFileOnlyKeys(workspaceRoot, group.folder);
    const fileKeys: FileKeyOutcome[] = [];
    const rowValuesDropped: GroupCutoverPlan['rowValuesDropped'] = [];
    if (readerMode === 'revision' && active) {
      base = json<Record<string, unknown>>(active.config_json, {});
      const fromRow = configFromRow(row);
      for (const [field, value] of Object.entries(fromRow)) {
        if (field === 'assistantName' && base[field] === undefined) continue;
        if (canonical(value) !== canonical(base[field]))
          rowValuesDropped.push({ field, row: value, kept: base[field] ?? null });
      }
      for (const [key, value] of Object.entries(fileValues)) {
        if (canonical(value) === canonical(base[key])) fileKeys.push({ key, value, action: 'same' });
        else if (HOST_READ_FILE_KEYS.has(key)) {
          base[key] = value;
          fileKeys.push({ key, value, action: 'imported' });
        } else fileKeys.push({ key, value, action: 'kept-revision', revisionValue: base[key] ?? null });
      }
    } else {
      base = { ...configFromRow(row), ...fileValues };
      for (const [key, value] of Object.entries(fileValues)) fileKeys.push({ key, value, action: 'imported' });
    }
    const config: Record<string, unknown> = {};
    const keysDropped: string[] = [];
    for (const [key, value] of Object.entries(base)) {
      if ((STORED_CONFIG_KEYS as readonly string[]).includes(key)) config[key] = value;
      else if (value !== undefined) keysDropped.push(key);
    }
    config.cliScope = (row.cli_scope as string | null) ?? 'group';

    const storedRoutes = json<{ defaultRoute?: unknown; routes?: Record<string, unknown> }>(
      row.runtime_routes as string,
      {},
    );
    const routesIn = storedRoutes.routes && typeof storedRoutes.routes === 'object' ? storedRoutes.routes : {};
    const defaultBefore = typeof storedRoutes.defaultRoute === 'string' ? storedRoutes.defaultRoute : null;
    const routesOut: Record<string, unknown> = {};
    const deletedRoutes: DeletedRoute[] = [];
    for (const [routeId, raw] of Object.entries(routesIn)) {
      const named = routeOutlet(raw);
      if (named) unsupportedOutlets.get(named)?.routes.push({ agentGroupId: group.id, routeId });
      const converted = convertRoute(routeId, raw, unsupportedOutlets);
      if (converted.route) routesOut[routeId] = converted.route;
      else if (converted.deleted) deletedRoutes.push(converted.deleted);
    }
    const ids = Object.keys(routesOut);
    const defaultAfter = defaultBefore && routesOut[defaultBefore] ? defaultBefore : (ids[0] ?? null);
    if (defaultAfter) config.runtimeRoutes = { defaultRoute: defaultAfter, routes: routesOut };
    validRoutes.set(group.id, new Set(ids));

    plans.push({
      agentGroupId: group.id,
      name: group.name,
      folder: group.folder,
      readerMode,
      revisionModeWithoutActive,
      config,
      routesBefore: Object.keys(routesIn).length,
      deletedRoutes,
      defaultRouteBefore: defaultBefore,
      defaultRouteAfter: defaultAfter,
      fileKeys,
      rowValuesDropped,
      keysDropped,
      imageTag: (row.image_tag as string | null) ?? null,
      pinsToClear: 0,
    });
  }

  const pins = db
    .prepare('SELECT id, agent_group_id, runtime_route_id FROM sessions WHERE runtime_route_id IS NOT NULL')
    .all() as Array<{ id: string; agent_group_id: string; runtime_route_id: string }>;
  const pinsToClear = pins
    .filter((p) => !validRoutes.get(p.agent_group_id)?.has(p.runtime_route_id))
    .map((p) => ({ sessionId: p.id, agentGroupId: p.agent_group_id, routeId: p.runtime_route_id }));
  for (const plan of plans) plan.pinsToClear = pinsToClear.filter((p) => p.agentGroupId === plan.agentGroupId).length;
  return { groups: plans, pinsToClear, deletedOutlets: [...unsupportedOutlets.values()] };
}

function routeOutlet(raw: unknown): string | null {
  const auth = (raw as { auth?: { outlet?: unknown } } | null)?.auth;
  return typeof auth?.outlet === 'string' && auth.outlet.trim() ? auth.outlet.trim() : null;
}

function planDeletedOutlets(db: Database.Database): Map<string, DeletedOutlet> {
  const out = new Map<string, DeletedOutlet>();
  if (!tableExists(db, 'api_outlets')) return out;
  const placeholders = SUPPORTED_OUTLET_FAMILIES.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT id, protocol_family, upstream, auth_env_var FROM api_outlets WHERE protocol_family NOT IN (${placeholders}) ORDER BY id`,
    )
    .all(...SUPPORTED_OUTLET_FAMILIES) as Array<{
    id: string;
    protocol_family: string;
    upstream: string;
    auth_env_var: string;
  }>;
  const credentials = tableExists(db, 'api_outlet_credentials')
    ? db.prepare('SELECT env_var FROM api_outlet_credentials WHERE outlet_id = ? ORDER BY created_at, id')
    : null;
  const fallbacks = db.prepare('SELECT id FROM api_outlets WHERE fallback_outlet_id = ? ORDER BY id');
  for (const row of rows) {
    out.set(row.id, {
      id: row.id,
      protocolFamily: row.protocol_family,
      upstream: row.upstream,
      authEnvVar: row.auth_env_var,
      credentialEnvVars: credentials
        ? (credentials.all(row.id) as Array<{ env_var: string }>).map((c) => c.env_var)
        : [],
      fallbackOf: (fallbacks.all(row.id) as Array<{ id: string }>).map((f) => f.id).filter((id) => id !== row.id),
      routes: [],
    });
  }
  return out;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function applyGroupConfigCutover(db: Database.Database, workspaceRoot: string | null): CutoverPlan {
  const plan = planGroupConfigCutover(db, workspaceRoot);
  const now = new Date().toISOString();

  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_group_images (
      agent_group_id TEXT PRIMARY KEY REFERENCES agent_groups(id) ON DELETE CASCADE,
      image_tag      TEXT NOT NULL,
      built_at       TEXT NOT NULL
    );
    CREATE TABLE group_config_heads_next (
      agent_group_id      TEXT PRIMARY KEY REFERENCES agent_groups(id) ON DELETE CASCADE,
      current_revision_id TEXT NOT NULL REFERENCES group_config_revisions(id),
      updated_at          TEXT NOT NULL
    );
  `);
  const nextNumber = db.prepare(
    'SELECT COALESCE(MAX(revision_number), 0) + 1 AS n FROM group_config_revisions WHERE agent_group_id = ?',
  );
  const insertRevision = db.prepare(
    `INSERT INTO group_config_revisions
       (id, agent_group_id, revision_number, config_json, config_sha256, schema_version, actor, source, reason, operation_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'migration-139', 'migration', 'store the group configuration once', ?, ?)`,
  );
  const insertHead = db.prepare(
    'INSERT INTO group_config_heads_next (agent_group_id, current_revision_id, updated_at) VALUES (?, ?, ?)',
  );
  const insertImage = db.prepare(
    'INSERT INTO agent_group_images (agent_group_id, image_tag, built_at) VALUES (?, ?, ?)',
  );
  for (const group of plan.groups) {
    const configJson = canonical(group.config);
    const id = crypto.randomUUID();
    const number = (nextNumber.get(group.agentGroupId) as { n: number }).n;
    insertRevision.run(
      id,
      group.agentGroupId,
      number,
      configJson,
      crypto.createHash('sha256').update(configJson).digest('hex'),
      CUTOVER_SCHEMA_VERSION,
      `migration-139:${group.agentGroupId}`,
      now,
    );
    insertHead.run(group.agentGroupId, id, now);
    if (group.imageTag) insertImage.run(group.agentGroupId, group.imageTag, now);
  }
  const clearPin = db.prepare('UPDATE sessions SET runtime_route_id = NULL WHERE id = ?');
  for (const pin of plan.pinsToClear) clearPin.run(pin.sessionId);
  for (const outlet of plan.deletedOutlets) {
    if (tableExists(db, 'api_outlet_credentials'))
      db.prepare('DELETE FROM api_outlet_credentials WHERE outlet_id = ?').run(outlet.id);
    db.prepare('UPDATE api_outlets SET fallback_outlet_id = NULL WHERE fallback_outlet_id = ?').run(outlet.id);
    db.prepare('DELETE FROM api_outlets WHERE id = ?').run(outlet.id);
  }

  db.exec(`
    DROP TABLE IF EXISTS group_config_activation_receipts;
    DROP TABLE IF EXISTS group_config_heads;
    ALTER TABLE group_config_heads_next RENAME TO group_config_heads;
    DROP TABLE IF EXISTS container_configs;
  `);
  if (columns(db, 'agent_groups').has('agent_provider')) db.exec('ALTER TABLE agent_groups DROP COLUMN agent_provider');
  if (columns(db, 'sessions').has('agent_provider')) db.exec('ALTER TABLE sessions DROP COLUMN agent_provider');
  return plan;
}

export function removeGroupContainerJsonFiles(workspaceRoot: string | null, plan: CutoverPlan): void {
  if (!workspaceRoot) return;
  for (const group of plan.groups) {
    fs.rmSync(path.join(workspaceRoot, group.folder, 'container.json'), { force: true });
  }
}
