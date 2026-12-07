import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../src/shared/config.js';
import { initDb, closeDb, getDb } from '../../src/shared/db/connection.js';
import { runMigrations } from '../../src/shared/db/migrations/index.js';
import { createAgentGroup, getAgentGroupByFolder } from '../../src/shared/db/agent-groups.js';
import {
  createMessagingGroup,
  getMessagingGroupByPlatform,
  createMessagingGroupAgent,
} from '../../src/shared/db/messaging-groups.js';
import { upsertUser } from '../../src/core/permissions/db/users.js';
import { grantRole, isOwner } from '../../src/core/permissions/db/user-roles.js';
import { addMember } from '../../src/core/permissions/db/agent-group-members.js';
import { upsertUserDm } from '../../src/core/permissions/db/user-dms.js';
import { getCurrentGroupConfigRevisionId } from '../../src/shared/groups-host/config-revisions.js';
import { getGroupConfig } from '../../src/shared/groups-host/group-config.js';
import { saveGroupConfig } from '../../src/shared/groups-host/group-config-save.js';
import type { ContainerConfig } from '../../src/core/container/container-config.js';
import type {
  AgentGroup,
  MessagingGroup,
  MessagingGroupAgent,
  UnknownSenderPolicy,
  User,
} from '../../src/shared/types.js';

import { splitUserId, userIdFromJid } from './jid.js';

export interface SeedOptions {
  v1Root: string;
  v2DbPath?: string;
  dryRun?: boolean;
}

export interface SeedStats {
  agentGroups: { inserted: number; skipped: number };
  messagingGroups: { inserted: number; skipped: number };
  wirings: { inserted: number; skipped: number };
  users: { inserted: number };
  roles: { inserted: number; skipped: number };
  members: { inserted: number };
  userDms: { inserted: number };
  containerConfigs: { written: number };
  warnings: string[];
}

export function runSeed(opts: SeedOptions): SeedStats {
  const v1Data = path.join(opts.v1Root, '.nanoclaw-migrations', 'v1-data');
  if (!fs.existsSync(v1Data)) {
    throw new Error(`v1 data directory not found: ${v1Data} (run the extract step first)`);
  }

  const dbPath = opts.v2DbPath ?? path.join(DATA_DIR, 'v2.db');
  initDb(dbPath);
  runMigrations(getDb());

  try {
    return seed(v1Data, opts.dryRun === true);
  } finally {
    closeDb();
  }
}

interface V1GroupRow {
  jid: string;
  name: string;
  folder: string;
  trigger_pattern: string;
  added_at: string;
  container_config: unknown | null;
  requires_trigger: number;
  is_main: boolean;
  inferred_channel_type: string;
  inferred_is_group: number;
}

interface V1Owner {
  userId: string | null;
  user_id?: string | null;
  source: string;
  confidence: string;
}

interface V1AllowlistEntry {
  allow: '*' | string[];
}
interface V1Allowlist {
  default?: V1AllowlistEntry;
  chats?: Record<string, V1AllowlistEntry>;
}

interface V1AdditionalMount {
  hostPath: string;
  containerPath?: string;
  readonly?: boolean;
}
interface V1ContainerConfig {
  additionalMounts?: V1AdditionalMount[];
  timeout?: number;
}

function seed(v1Data: string, dryRun: boolean): SeedStats {
  const stats: SeedStats = {
    agentGroups: { inserted: 0, skipped: 0 },
    messagingGroups: { inserted: 0, skipped: 0 },
    wirings: { inserted: 0, skipped: 0 },
    users: { inserted: 0 },
    roles: { inserted: 0, skipped: 0 },
    members: { inserted: 0 },
    userDms: { inserted: 0 },
    containerConfigs: { written: 0 },
    warnings: [],
  };

  const v1Groups = readJson<V1GroupRow[]>(path.join(v1Data, 'registered-groups.json'));
  const ownerFile = readJson<V1Owner>(path.join(v1Data, 'owner.json'));
  const env = readJson<Record<string, string>>(path.join(v1Data, 'env.json'));
  const allowlist = readJson<V1Allowlist>(path.join(v1Data, 'sender-allowlist.json'));

  const ownerUserId = ownerFile.userId ?? ownerFile.user_id ?? null;

  const channelsInstalled = readInstalledChannels();
  const requiredChannels = new Set<string>();
  for (const g of v1Groups) {
    if (g.inferred_channel_type === 'unknown') {
      stats.warnings.push(
        `Skipped group '${g.folder}': JID '${g.jid}' has inferred_channel_type='unknown' ` +
          `(unrecognized or unsupported platform), so no messaging group or wiring is seeded for it. ` +
          `Set a supported channel type in registered-groups.json and re-run to migrate it.`,
      );
      continue;
    }
    requiredChannels.add(g.inferred_channel_type);
  }
  const missing = [...requiredChannels].filter((c) => !channelsInstalled.has(c));
  if (missing.length > 0) {
    throw new Error(
      `Channel adapters not installed: ${missing.join(', ')}. ` +
        `Install them via /add-<name> skills in this worktree before seeding.`,
    );
  }

  if (dryRun) {
    stats.warnings.push(
      `DRY RUN — no writes. Would insert ${v1Groups.length} groups, owner=${ownerUserId ?? 'unresolved'}.`,
    );
    return stats;
  }

  const folderToAgentGroupId = new Map<string, string>();
  for (const g of v1Groups) {
    if (folderToAgentGroupId.has(g.folder)) continue;

    const existing = getAgentGroupByFolder(g.folder);
    if (existing) {
      folderToAgentGroupId.set(g.folder, existing.id);
      stats.agentGroups.skipped++;
    } else {
      const row: AgentGroup = {
        id: shortId('ag'),
        name: g.name,
        folder: g.folder,
        created_at: nowIso(),
      };
      createAgentGroup(row);
      folderToAgentGroupId.set(g.folder, row.id);
      stats.agentGroups.inserted++;
    }

    const agentGroupId = folderToAgentGroupId.get(g.folder)!;
    if (g.container_config && typeof g.container_config === 'object' && !getGroupConfig(agentGroupId)) {
      try {
        saveGroupConfig({
          agentGroupId,
          patch: { additionalMounts: translateContainerConfig(g.container_config).additionalMounts },
          actor: 'seed-v2',
          source: 'seed-v2',
          reason: 'v1 container_config',
          operationId: `seed-v2:${agentGroupId}`,
          expectedRevisionId: getCurrentGroupConfigRevisionId(agentGroupId),
        });
        stats.containerConfigs.written++;
      } catch (err) {
        stats.warnings.push(`Could not write the configuration for ${g.folder}: ${(err as Error).message}`);
      }
    }
  }

  const jidToMgId = new Map<string, string>();
  for (const g of v1Groups) {
    if (g.inferred_channel_type === 'unknown') continue;
    const agId = folderToAgentGroupId.get(g.folder);
    if (!agId) continue;

    let mg = getMessagingGroupByPlatform(g.inferred_channel_type, g.jid);
    if (!mg) {
      const row: MessagingGroup = {
        id: shortId('mg'),
        channel_type: g.inferred_channel_type,
        platform_id: g.jid,
        name: g.name,
        is_group: g.inferred_is_group,
        unknown_sender_policy: 'strict' satisfies UnknownSenderPolicy,
        created_at: nowIso(),
      };
      createMessagingGroup(row);
      stats.messagingGroups.inserted++;
      mg = row;
    } else {
      stats.messagingGroups.skipped++;
    }
    jidToMgId.set(g.jid, mg.id);

    const existingWiring = getDb()
      .prepare('SELECT id FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ?')
      .get(mg.id, agId) as { id: string } | undefined;
    if (existingWiring) {
      stats.wirings.skipped++;
      continue;
    }

    createMessagingGroupAgent(buildWiring(mg.id, agId, g, env));
    stats.wirings.inserted++;
  }

  if (ownerUserId) {
    const { kind, handle } = splitUserId(ownerUserId);
    const user: User = {
      id: ownerUserId,
      kind,
      display_name: 'Owner',
      created_at: nowIso(),
    };
    upsertUser(user);
    stats.users.inserted++;

    if (!isOwner(ownerUserId)) {
      grantRole({
        user_id: ownerUserId,
        role: 'owner',
        agent_group_id: null,
        granted_by: null,
        granted_at: nowIso(),
      });
      stats.roles.inserted++;
    } else {
      stats.roles.skipped++;
    }

    const ownerChannel = kind === 'phone' ? 'whatsapp' : kind;
    const directMgId =
      findMessagingGroupForUser(ownerUserId, jidToMgId) ?? jidToMgId.get(handle) ?? findDmMessagingGroup(ownerChannel);
    if (directMgId) {
      upsertUserDm({
        user_id: ownerUserId,
        channel_type: ownerChannel,
        messaging_group_id: directMgId,
        resolved_at: nowIso(),
      });
      stats.userDms.inserted++;
    } else {
      stats.warnings.push(
        `Could not resolve DM channel for owner ${ownerUserId} on channel '${ownerChannel}'. ` +
          `The owner must DM the bot once so the DM channel gets cached.`,
      );
    }

    for (const agId of folderToAgentGroupId.values()) {
      addMember({
        user_id: ownerUserId,
        agent_group_id: agId,
        added_by: null,
        added_at: nowIso(),
      });
      stats.members.inserted++;
    }
  } else {
    stats.warnings.push(
      'No owner resolved — run the extract step again with OWNER_USER_ID set, or hand-edit owner.json before re-seeding.',
    );
  }

  if (allowlist?.chats) {
    for (const [jid, entry] of Object.entries(allowlist.chats)) {
      if (!entry || entry.allow === '*' || !Array.isArray(entry.allow)) continue;
      const agId = findAgentGroupForJid(jid, v1Groups, folderToAgentGroupId);
      if (!agId) continue;

      for (const allowedJid of entry.allow) {
        const memberId = userIdFromJid(allowedJid);
        const { kind } = splitUserId(memberId);
        upsertUser({
          id: memberId,
          kind,
          display_name: null,
          created_at: nowIso(),
        });
        stats.users.inserted++;

        addMember({
          user_id: memberId,
          agent_group_id: agId,
          added_by: ownerUserId,
          added_at: nowIso(),
        });
        stats.members.inserted++;
      }
    }
  }

  return stats;
}

function buildWiring(
  messagingGroupId: string,
  agentGroupId: string,
  g: V1GroupRow,
  env: Record<string, string>,
): MessagingGroupAgent {
  const assistantName = env.ASSISTANT_NAME ?? 'Andy';
  const defaultTrigger = `@${assistantName}`;

  let engage_mode: 'pattern' | 'mention' | 'mention-sticky' = 'mention';
  let engage_pattern: string | null = null;

  const pattern = typeof g.trigger_pattern === 'string' && g.trigger_pattern.length > 0 ? g.trigger_pattern : null;

  if (pattern) {
    engage_mode = 'pattern';
    engage_pattern = pattern;
  } else if (g.requires_trigger === 0) {
    engage_mode = 'pattern';
    engage_pattern = '.';
  } else {
    engage_mode = 'mention';
    engage_pattern = null;
    void defaultTrigger;
  }

  return {
    id: shortId('mga'),
    messaging_group_id: messagingGroupId,
    agent_group_id: agentGroupId,
    engage_mode,
    engage_pattern,
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: nowIso(),
  };
}

function translateContainerConfig(v1: unknown): ContainerConfig {
  const c = (v1 ?? {}) as V1ContainerConfig;
  const mounts = (c.additionalMounts ?? []).map((m) => ({
    hostPath: m.hostPath,
    containerPath: m.containerPath ?? `/workspace/extra/${path.basename(m.hostPath)}`,
    readonly: m.readonly ?? true,
  }));
  return {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: mounts,
    skills: 'all',
  };
}

function readInstalledChannels(): Set<string> {
  const channelsDir = path.join(process.cwd(), 'src', 'core', 'channels');
  const installed = new Set<string>();
  if (!fs.existsSync(channelsDir)) return installed;
  const infra = new Set(['adapter', 'ask-question', 'channel-registry', 'chat-sdk-bridge', 'cli', 'index']);
  for (const entry of fs.readdirSync(channelsDir)) {
    if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
    const name = entry.slice(0, -3);
    if (infra.has(name)) continue;
    installed.add(name);
  }
  installed.add('cli');
  return installed;
}

function findAgentGroupForJid(
  jid: string,
  v1Groups: V1GroupRow[],
  folderToAgentGroupId: Map<string, string>,
): string | null {
  const match = v1Groups.find((g) => g.jid === jid);
  if (!match) return null;
  return folderToAgentGroupId.get(match.folder) ?? null;
}

function findMessagingGroupForUser(userId: string, jidToMgId: Map<string, string>): string | undefined {
  for (const [jid, mgId] of jidToMgId) {
    if (userIdFromJid(jid) === userId) return mgId;
  }
  return undefined;
}

function findDmMessagingGroup(channelType: string): string | undefined {
  const row = getDb()
    .prepare('SELECT id FROM messaging_groups WHERE channel_type = ? AND is_group = 0 ORDER BY created_at LIMIT 1')
    .get(channelType) as { id: string } | undefined;
  return row?.id;
}

function readJson<T>(p: string): T {
  return JSON.parse(fs.readFileSync(p, 'utf-8')) as T;
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function nowIso(): string {
  return new Date().toISOString();
}
