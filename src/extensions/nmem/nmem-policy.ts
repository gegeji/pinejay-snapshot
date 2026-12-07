import type { Session } from '../../shared/types.js';
import { getDb, hasTable } from '../../shared/db/connection.js';
import { getMessagingGroup } from '../../shared/db/messaging-groups.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import type { MessagingGroup } from '../../shared/types.js';
import { CHRONICLE_SERVICE_GROUP_IDS } from '../chronicle/db/access-policy.js';

export type {
  NmemCapability,
  NmemCapabilityMode,
  NmemMode,
  NmemPolicy,
  NmemPolicyResolution,
  NmemPolicySource,
  NmemScopeSetting,
  NmemScopeType,
} from '../../shared/contracts/shared/nmem-wire.js';
import type {
  NmemCapability,
  NmemCapabilityMode,
  NmemMode,
  NmemPolicy,
  NmemPolicyResolution,
  NmemPolicySource,
  NmemScopeSetting,
  NmemScopeType,
} from '../../shared/contracts/shared/nmem-wire.js';

const DEFAULT_SCOPE_ID = '';
const VALID_SCOPE_TYPES = new Set<NmemScopeType>(['default', 'logical_channel', 'messaging_group']);
const VALID_MODES = new Set<NmemMode>(['inherit', 'enabled', 'disabled']);
const VALID_CAPABILITY_MODES = new Set<NmemCapabilityMode>(['inherit', 'observe', 'contribute', 'curate', 'admin']);
const CAPABILITY_RANK: Record<NmemCapability, number> = {
  observe: 0,
  contribute: 1,
  curate: 2,
  admin: 3,
};

export function normalizeNmemScope(
  scopeType: string,
  scopeId?: string | null,
): { scopeType: NmemScopeType; scopeId: string } {
  if (!VALID_SCOPE_TYPES.has(scopeType as NmemScopeType)) {
    throw new Error('--scope-type must be one of: default, logical_channel, messaging_group');
  }
  const normalizedScopeType = scopeType as NmemScopeType;
  const normalizedScopeId = normalizedScopeType === 'default' ? DEFAULT_SCOPE_ID : (scopeId ?? '').trim();
  if (normalizedScopeType !== 'default' && !normalizedScopeId) {
    throw new Error('--scope-id is required unless --scope-type default');
  }
  return { scopeType: normalizedScopeType, scopeId: normalizedScopeId };
}

export function normalizeNmemMode(value: unknown, label: string): NmemMode | undefined {
  if (value === undefined) return undefined;
  const mode = String(value) as NmemMode;
  if (!VALID_MODES.has(mode)) {
    throw new Error(`${label} must be one of: inherit, enabled, disabled`);
  }
  return mode;
}

export function normalizeNmemCapabilityMode(
  value: unknown,
  label = '--capability-mode',
): NmemCapabilityMode | undefined {
  if (value === undefined) return undefined;
  const mode = String(value) as NmemCapabilityMode;
  if (!VALID_CAPABILITY_MODES.has(mode)) {
    throw new Error(`${label} must be one of: inherit, observe, contribute, curate, admin`);
  }
  return mode;
}

export function nmemCapabilityAtLeast(actual: NmemCapability, required: NmemCapability): boolean {
  return CAPABILITY_RANK[actual] >= CAPABILITY_RANK[required];
}

export function listNmemScopeSettings(): NmemScopeSetting[] {
  const db = getDb();
  if (!hasTable(db, 'nmem_scope_settings')) return [];
  return db
    .prepare(
      `SELECT scope_type, scope_id, export_mode, working_memory_mode, write_mode, capability_mode, space, created_at, updated_at
         FROM nmem_scope_settings
        ORDER BY
          CASE scope_type
            WHEN 'default' THEN 0
            WHEN 'logical_channel' THEN 1
            ELSE 2
          END,
          scope_id`,
    )
    .all() as NmemScopeSetting[];
}

export function getNmemScopeSetting(scopeType: NmemScopeType, scopeId: string): NmemScopeSetting | undefined {
  const db = getDb();
  if (!hasTable(db, 'nmem_scope_settings')) return undefined;
  return db
    .prepare(
      `SELECT scope_type, scope_id, export_mode, working_memory_mode, write_mode, capability_mode, space, created_at, updated_at
         FROM nmem_scope_settings
        WHERE scope_type = ? AND scope_id = ?`,
    )
    .get(scopeType, scopeId) as NmemScopeSetting | undefined;
}

export function upsertNmemScopeSetting(input: {
  scopeType: NmemScopeType;
  scopeId: string;
  exportMode?: NmemMode;
  workingMemoryMode?: NmemMode;
  writeMode?: NmemMode;
  capabilityMode?: NmemCapabilityMode;
  space?: string | null;
}): NmemScopeSetting {
  const db = getDb();
  if (!hasTable(db, 'nmem_scope_settings')) {
    throw new Error('nmem_scope_settings table is missing; run migrations first');
  }
  const existing = getNmemScopeSetting(input.scopeType, input.scopeId);
  const now = new Date().toISOString();
  const exportMode = input.exportMode ?? existing?.export_mode ?? 'inherit';
  const workingMemoryMode = input.workingMemoryMode ?? existing?.working_memory_mode ?? 'inherit';
  const writeMode = input.writeMode ?? existing?.write_mode ?? 'inherit';
  const capabilityMode = input.capabilityMode ?? existing?.capability_mode ?? 'inherit';
  const space = input.space !== undefined ? normalizeSpace(input.space) : (existing?.space ?? null);

  db.prepare(
    `INSERT INTO nmem_scope_settings (
       scope_type, scope_id, export_mode, working_memory_mode, write_mode, capability_mode, space, created_at, updated_at
     )
     VALUES (@scope_type, @scope_id, @export_mode, @working_memory_mode, @write_mode, @capability_mode, @space, @now, @now)
     ON CONFLICT(scope_type, scope_id) DO UPDATE SET
       export_mode = excluded.export_mode,
       working_memory_mode = excluded.working_memory_mode,
       write_mode = excluded.write_mode,
       capability_mode = excluded.capability_mode,
       space = excluded.space,
       updated_at = excluded.updated_at`,
  ).run({
    scope_type: input.scopeType,
    scope_id: input.scopeId,
    export_mode: exportMode,
    working_memory_mode: workingMemoryMode,
    write_mode: writeMode,
    capability_mode: capabilityMode,
    space,
    now,
  });

  return getNmemScopeSetting(input.scopeType, input.scopeId)!;
}

export function deleteNmemScopeSetting(scopeType: NmemScopeType, scopeId: string): boolean {
  const db = getDb();
  if (!hasTable(db, 'nmem_scope_settings')) return false;
  return (
    db.prepare('DELETE FROM nmem_scope_settings WHERE scope_type = ? AND scope_id = ?').run(scopeType, scopeId)
      .changes > 0
  );
}

type NmemPolicySession = Pick<Session, 'agent_group_id' | 'logical_channel_id' | 'messaging_group_id'>;

export function resolveNmemPolicy(session: NmemPolicySession): NmemPolicy {
  return resolveNmemPolicyDetails(session).policy;
}

function toolAccessSealed(agentGroupId: string): boolean {
  return getGroupConfig(agentGroupId)?.toolAccess !== undefined;
}

export function resolveNmemPolicyDetails(session: NmemPolicySession): NmemPolicyResolution {
  if (toolAccessSealed(session.agent_group_id)) {
    const space = resolveSpace(readSettingsForSession(session));
    return {
      policy: {
        exportEnabled: false,
        workingMemoryEnabled: false,
        writeEnabled: false,
        capability: 'observe',
        space: space.value,
        chronicleSurface: false,
      },
      sources: {
        export: 'system:tool-access',
        workingMemory: 'system:tool-access',
        capability: 'system:tool-access',
        space: space.source,
      },
    };
  }
  const messagingGroup = safeGetMessagingGroup(session.messaging_group_id);
  const chronicleSurface = isChronicleNmemSurface(session, messagingGroup);
  const scoped = readSettingsForSession(session);
  const settings = scoped.map((entry) => entry.setting);

  const workingMemoryEnabled = chronicleSurface
    ? false
    : modeEnabled(
        settings.map((s) => s?.working_memory_mode),
        !!session.messaging_group_id,
      );
  const workingMemorySource: NmemPolicySource = chronicleSurface
    ? 'system:chronicle'
    : (modeSource(scoped, 'working_memory_mode') ?? 'built_in');

  const exportEnabled = isChronicleExportBlockedSurface(session, messagingGroup)
    ? false
    : modeEnabled(
        settings.map((s) => s?.export_mode),
        !!session.messaging_group_id,
      );
  const exportSource: NmemPolicySource = isChronicleExportBlockedSurface(session, messagingGroup)
    ? 'system:chronicle'
    : (modeSource(scoped, 'export_mode') ?? 'built_in');

  const capabilityResolved = resolveCapability(session, scoped);
  const capability = capabilityResolved.value;
  const writeEnabled = nmemCapabilityAtLeast(capability, 'contribute');
  const spaceResolved = resolveSpace(scoped);

  return {
    policy: {
      exportEnabled,
      workingMemoryEnabled,
      writeEnabled,
      capability,
      space: spaceResolved.value,
      chronicleSurface,
    },
    sources: {
      export: exportSource,
      workingMemory: workingMemorySource,
      capability: capabilityResolved.source,
      space: spaceResolved.source,
    },
  };
}

interface ScopedSetting {
  setting: NmemScopeSetting | undefined;
  source: NmemPolicySource;
}

function resolveCapability(
  session: NmemPolicySession,
  settings: ScopedSetting[],
): { value: NmemCapability; source: NmemPolicySource } {
  for (const entry of settings) {
    const mode = entry.setting?.capability_mode;
    if (mode && mode !== 'inherit') return { value: mode, source: entry.source };
  }

  if (session.logical_channel_id === 'talk_review') return { value: 'curate', source: 'built_in' };
  for (const entry of settings) {
    if (entry.setting?.write_mode === 'enabled') return { value: 'contribute', source: entry.source };
    if (entry.setting?.write_mode === 'disabled') return { value: 'observe', source: entry.source };
  }
  return { value: 'contribute', source: 'built_in' };
}

export function isChronicleNmemSurface(session: NmemPolicySession, messagingGroup?: MessagingGroup): boolean {
  if (session.logical_channel_id === 'chronicle') return true;
  if (CHRONICLE_SERVICE_GROUP_IDS.includes(session.agent_group_id)) return true;
  return messagingGroup?.channel_type === 'web' && messagingGroup.platform_id === 'chronicle-panel';
}

export function isChronicleExportBlockedSurface(session: NmemPolicySession, messagingGroup?: MessagingGroup): boolean {
  if (session.agent_group_id === 'chronicle_web_agent') return true;
  return messagingGroup?.channel_type === 'web' && messagingGroup.platform_id === 'chronicle-panel';
}

function readSettingsForSession(session: NmemPolicySession): ScopedSetting[] {
  const db = getDb();
  if (!hasTable(db, 'nmem_scope_settings')) return [];
  const settings: ScopedSetting[] = [];
  if (session.logical_channel_id) {
    settings.push({
      setting: getNmemScopeSetting('logical_channel', session.logical_channel_id),
      source: `logical_channel:${session.logical_channel_id}`,
    });
  }
  if (session.messaging_group_id) {
    settings.push({
      setting: getNmemScopeSetting('messaging_group', session.messaging_group_id),
      source: `messaging_group:${session.messaging_group_id}`,
    });
  }
  settings.push({ setting: getNmemScopeSetting('default', DEFAULT_SCOPE_ID), source: 'default:' });
  return settings;
}

function modeSource(settings: ScopedSetting[], field: 'export_mode' | 'working_memory_mode'): NmemPolicySource | null {
  for (const entry of settings) {
    const mode = entry.setting?.[field];
    if (mode === 'enabled' || mode === 'disabled') return entry.source;
  }
  return null;
}

function modeEnabled(modes: Array<NmemMode | undefined>, builtInDefault: boolean): boolean {
  for (const mode of modes) {
    if (mode === 'enabled') return true;
    if (mode === 'disabled') return false;
  }
  return builtInDefault;
}

function resolveSpace(settings: ScopedSetting[]): { value: string | null; source: NmemPolicySource } {
  for (const entry of settings) {
    const space = normalizeSpace(entry.setting?.space ?? null);
    if (space) return { value: space, source: entry.source };
  }
  return { value: null, source: 'built_in' };
}

function normalizeSpace(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function safeGetMessagingGroup(id: string | null): MessagingGroup | undefined {
  if (!id) return undefined;
  try {
    return getMessagingGroup(id);
  } catch {
    return undefined;
  }
}
