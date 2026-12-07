#!/usr/bin/env tsx
/**
 * Run on the Oracle server after the snapshot has been transferred: map the
 * Mac path prefixes that persisted into configuration onto server paths, and
 * recompute every group's mounts for the server's knowledge-base scope.
 *
 * What it rewrites, and through which entry point:
 *  - each group's additional mounts, through `setAgentGroupAdditionalMounts`,
 *    so the change is a configuration revision and the spawn-time mount policy
 *    reads the same list instead of undoing it. Under the `epub-language` scope
 *    Book groups keep only `kb/epub` and `kb/language`; the root and `talk`
 *    mounts are dropped everywhere;
 *  - installation settings holding Mac paths, through `writeDesiredSettings` and
 *    `activateDesiredSettings`, except IGNORED_SETTING_KEYS.
 * Old revisions keep their Mac paths as history.
 *
 * What it only reports: the storage-roots.json and mount-allowlist.json this
 * server needs (printed for the operator to install, and compared with what is
 * installed), groups that end up with no knowledge-base mount (by owner
 * decision), mounts and settings still holding an unmapped Mac path, other
 * configuration fields and CLAUDE.local.md files mentioning a mapped prefix.
 *
 * Report-only unless --apply. Every write carries an operation id such as
 * `oracle-migration:mounts:<group>`, and groups already in the target shape are
 * skipped, so a rerun after an interruption finishes the work without
 * duplicating it.
 *
 * Usage (from the server checkout, host stopped):
 *   pnpm exec tsx scripts/migration-rewrite-paths.ts --data-root /data/nanoclaw \
 *     --map /Users/example/.nanoclaw/state=/data/nanoclaw/state \
 *     --map /Users/example/projects/MyKnowledgeBase=/data/nanoclaw/knowledge-base [--apply] [--json]
 *   [--kb-path <dir>] defaults to <data-root>/knowledge-base.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  DATA_DIR,
  getKnowledgeBaseMountScope,
  getMyKnowledgeBasePath,
  type KnowledgeBaseMountScope,
  MOUNT_ALLOWLIST_PATH,
} from '../src/shared/config.js';
import {
  activateDesiredSettings,
  getActiveSettings,
  getCategoryReaderMode,
  getInstallationConfigHead,
  writeDesiredSettings,
} from '../src/shared/config-store/installation-config-revisions.js';
import { settingDefinition } from '../src/shared/config-store/installation-settings.js';
import { getAllAgentGroups } from '../src/shared/db/agent-groups.js';
import { closeDb } from '../src/shared/db/connection.js';
import { getCurrentGroupConfig, getCurrentGroupConfigRevisionId } from '../src/shared/groups-host/config-revisions.js';
import type { AdditionalMountConfig } from '../src/shared/groups-host/group-config-contract.js';
import { saveGroupConfig } from '../src/shared/groups-host/group-config-save.js';
import { acquireHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { readRequiredInstallId } from '../src/shared/installation/install-id.js';
import { computeGroupMounts, isKnowledgeBaseMount } from '../src/extensions/qa-template/mount-policy.js';
import {
  computeConfigHash,
  readStorageRootsConfig,
  STORAGE_ROOTS_FORMAT_VERSION,
  type StorageRootsConfig,
} from '../src/shared/storage/roots-config.js';
import { openCentralDb } from './lib/central-db.js';

export const TARGET_SCOPE: KnowledgeBaseMountScope = 'epub-language';

export interface PathMap {
  from: string;
  to: string;
}

export function parsePathMaps(values: string[]): PathMap[] {
  return values.map((value) => {
    const index = value.indexOf('=');
    const from = index > 0 ? value.slice(0, index) : '';
    const to = index > 0 ? value.slice(index + 1) : '';
    if (!path.isAbsolute(from) || !path.isAbsolute(to)) {
      throw new Error(`--map expects <absolute old prefix>=<absolute new prefix>, got ${value}`);
    }
    return { from: path.resolve(from), to: path.resolve(to) };
  });
}

export function mapPath(value: string, maps: PathMap[]): string {
  const ordered = [...maps].sort((a, b) => b.from.length - a.from.length);
  for (const map of ordered) {
    if (value === map.from) return map.to;
    if (value.startsWith(`${map.from}/`)) return `${map.to}${value.slice(map.from.length)}`;
  }
  return value;
}

export function looksLikeMacPath(value: string): boolean {
  return /^\/(Users|Volumes|Applications|opt\/homebrew)\//.test(value);
}

export interface GroupMountChange {
  agentGroupId: string;
  archived: boolean;
  before: AdditionalMountConfig[];
  after: AdditionalMountConfig[];
  changed: boolean;
  losesKnowledgeBase: boolean;
  unmappedMounts: string[];
  otherFieldsWithOldPaths: string[];
}

export interface SettingChange {
  key: string;
  before: string;
  after: string;
  readerMode: string;
}

export interface RewritePlan {
  groups: GroupMountChange[];
  settings: {
    changes: SettingChange[];
    unmapped: Array<{ key: string; value: string }>;
    expectedDesiredRevisionId: string | null;
    next: Record<string, string> | null;
  };
  claudeLocalFiles: string[];
}

function fieldsMentioning(config: Record<string, unknown>, maps: PathMap[]): string[] {
  return Object.entries(config)
    .filter(([key]) => key !== 'additionalMounts')
    .filter(([, value]) => {
      const text = JSON.stringify(value) ?? '';
      return maps.some((map) => text.includes(map.from)) || /"\/Users\//.test(text);
    })
    .map(([key]) => key)
    .sort();
}

export function planGroupMounts(maps: PathMap[], kbPath: string): GroupMountChange[] {
  const changes: GroupMountChange[] = [];
  for (const group of getAllAgentGroups()) {
    const active = getCurrentGroupConfig(group.id)?.config;
    if (!active) continue;
    const before = active.additionalMounts;
    const mapped = before.map((mount) => ({ ...mount, hostPath: mapPath(mount.hostPath, maps) }));
    const after = computeGroupMounts({ groupId: group.id, existingMounts: mapped, kbPath, scope: TARGET_SCOPE });
    const same = (mounts: AdditionalMountConfig[]) => JSON.stringify(mounts) === JSON.stringify(after);
    changes.push({
      agentGroupId: group.id,
      archived: Boolean((group as { archived_at?: string | null }).archived_at),
      before,
      after,
      changed: !same(before),
      losesKnowledgeBase:
        mapped.some((mount) => isKnowledgeBaseMount(mount, kbPath)) &&
        !after.some((mount) => isKnowledgeBaseMount(mount, kbPath)),
      unmappedMounts: after.filter((mount) => looksLikeMacPath(mount.hostPath)).map((mount) => mount.hostPath),
      otherFieldsWithOldPaths: active ? fieldsMentioning(active as unknown as Record<string, unknown>, maps) : [],
    });
  }
  return changes;
}

export const IGNORED_SETTING_KEYS: ReadonlySet<string> = new Set([
  'NANOCLAW_X_USER_DATA_DIR',
  'NANOCLAW_CHROMIUM_PATH',
]);

export function planSettings(maps: PathMap[]): RewritePlan['settings'] {
  const active = getActiveSettings();
  const expectedDesiredRevisionId = getInstallationConfigHead()?.desired_revision_id ?? null;
  if (!active) return { changes: [], unmapped: [], expectedDesiredRevisionId, next: null };
  const next: Record<string, string> = {};
  const changes: SettingChange[] = [];
  const unmapped: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries(active)) {
    if (IGNORED_SETTING_KEYS.has(key)) {
      next[key] = value;
      continue;
    }
    const mapped = mapPath(value, maps);
    next[key] = mapped;
    if (mapped !== value) {
      const category = settingDefinition(key)?.category;
      changes.push({
        key,
        before: value,
        after: mapped,
        readerMode: category ? getCategoryReaderMode(category) : 'unknown',
      });
    }
    if (looksLikeMacPath(mapped)) unmapped.push({ key, value: mapped });
  }
  return { changes, unmapped, expectedDesiredRevisionId, next: changes.length > 0 ? next : null };
}

export function findClaudeLocalFiles(workspaceRoot: string, maps: PathMap[]): string[] {
  if (!fs.existsSync(workspaceRoot)) return [];
  return fs
    .readdirSync(workspaceRoot)
    .flatMap((folder) => [
      path.join(workspaceRoot, folder, '.agent-instructions', 'CLAUDE.local.md'),
      path.join(workspaceRoot, folder, 'CLAUDE.local.md'),
      path.join(workspaceRoot, folder, 'AGENT_MEMORY.md'),
    ])
    .filter((file) => {
      try {
        const text = fs.readFileSync(file, 'utf8');
        return maps.some((map) => text.includes(map.from)) || /\/Users\//.test(text);
      } catch {
        return false;
      }
    })
    .sort();
}

export function expectedStorageRoots(options: {
  codeRoot: string;
  dataRoot: string;
  installId: string;
}): StorageRootsConfig {
  const base = {
    formatVersion: STORAGE_ROOTS_FORMAT_VERSION,
    installId: options.installId,
    codeRoot: path.resolve(options.codeRoot),
    configRoot: path.join(options.dataRoot, 'config'),
    stateRoot: path.join(options.dataRoot, 'state'),
    workspaceRoot: path.join(options.dataRoot, 'workspaces'),
    cacheRoot: path.join(options.dataRoot, 'cache'),
  };
  return { ...base, configHash: computeConfigHash(base) };
}

export function expectedMountAllowlist(groups: GroupMountChange[], maps: PathMap[], kbPath: string) {
  const roots = new Set<string>([path.resolve(kbPath)]);
  for (const group of groups) {
    for (const mount of group.after) {
      const map = maps.find(
        (candidate) => mount.hostPath === candidate.to || mount.hostPath.startsWith(`${candidate.to}/`),
      );
      if (map && !isKnowledgeBaseMount(mount, kbPath)) roots.add(map.to);
    }
  }
  return {
    allowedRoots: [...roots].sort().map((root) => ({ path: root, allowReadWrite: true })),
    blockedPatterns: [],
    nonMainReadOnly: false,
  };
}

export interface ApplyResult {
  mountsWritten: string[];
  mountFailures: Array<{ agentGroupId: string; error: string }>;
  settingsRevisionId: string | null;
}

export function applyRewrite(plan: RewritePlan, authority: { assertOwned(): void }): ApplyResult {
  const result: ApplyResult = { mountsWritten: [], mountFailures: [], settingsRevisionId: null };
  for (const group of plan.groups.filter((candidate) => candidate.changed)) {
    try {
      saveGroupConfig({
        agentGroupId: group.agentGroupId,
        patch: { additionalMounts: group.after },
        actor: 'operator',
        source: 'oracle-migration',
        reason: `map Mac paths to server paths; knowledge-base scope ${TARGET_SCOPE}`,
        operationId: `oracle-migration:mounts:${group.agentGroupId}`,
        expectedRevisionId: getCurrentGroupConfigRevisionId(group.agentGroupId),
      });
      result.mountsWritten.push(group.agentGroupId);
    } catch (err) {
      result.mountFailures.push({
        agentGroupId: group.agentGroupId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (plan.settings.next) {
    authority.assertOwned();
    const written = writeDesiredSettings({
      settings: plan.settings.next,
      actor: 'operator',
      source: 'oracle-migration',
      reason: 'map Mac paths in installation settings to server paths',
      operationId: 'oracle-migration:settings',
      expectedDesiredRevisionId: plan.settings.expectedDesiredRevisionId,
    });
    activateDesiredSettings({
      expectedDesiredRevisionId: written.revision.id,
      operationId: 'oracle-migration:settings:activate',
    });
    result.settingsRevisionId = written.revision.id;
  }
  return result;
}

function renderPlan(plan: RewritePlan, kbPath: string): string {
  const lines: string[] = [];
  const changed = plan.groups.filter((group) => group.changed);
  lines.push(
    `Group mounts: ${changed.length} of ${plan.groups.length} groups change (knowledge base ${kbPath}, scope ${TARGET_SCOPE})`,
  );
  for (const group of changed) {
    lines.push(`  ${group.agentGroupId}${group.archived ? ' (archived)' : ''}`);
    for (const mount of group.before)
      lines.push(`    - ${mount.containerPath} <- ${mount.hostPath}${mount.readonly ? ' (ro)' : ''}`);
    for (const mount of group.after)
      lines.push(`    + ${mount.containerPath} <- ${mount.hostPath}${mount.readonly ? ' (ro)' : ''}`);
  }
  const decisions = plan.groups.filter((group) => group.losesKnowledgeBase);
  lines.push(`No knowledge-base mount on this server: ${decisions.length} group(s)`);
  for (const group of decisions) lines.push(`  ${group.agentGroupId}${group.archived ? ' (archived)' : ''}`);
  const unmapped = plan.groups.filter((group) => group.unmappedMounts.length > 0);
  if (unmapped.length > 0) {
    lines.push('Mounts still on a Mac path (spawn will reject them):');
    for (const group of unmapped) lines.push(`  ${group.agentGroupId}: ${group.unmappedMounts.join(', ')}`);
  }
  const otherFields = plan.groups.filter((group) => group.otherFieldsWithOldPaths.length > 0);
  if (otherFields.length > 0) {
    lines.push('Other configuration fields mentioning a Mac path (not rewritten):');
    for (const group of otherFields) lines.push(`  ${group.agentGroupId}: ${group.otherFieldsWithOldPaths.join(', ')}`);
  }
  lines.push(`Installation settings: ${plan.settings.changes.length} change(s)`);
  for (const change of plan.settings.changes) {
    lines.push(`  ${change.key}: ${change.before} -> ${change.after} (reader mode ${change.readerMode})`);
    if (change.readerMode === 'legacy')
      lines.push('    legacy reader mode: the server environment value is what is read; set it there too');
  }
  for (const entry of plan.settings.unmapped) lines.push(`  still a Mac path: ${entry.key}=${entry.value}`);
  if (plan.claudeLocalFiles.length > 0) {
    lines.push(
      'CLAUDE.local.md files mentioning a Mac path (edit by hand):',
      ...plan.claudeLocalFiles.map((f) => `  ${f}`),
    );
  }
  return lines.join('\n');
}

function valuesAfter(argv: string[], flag: string): string[] {
  return argv.flatMap((value, index) => (value === flag && argv[index + 1] ? [argv[index + 1]] : []));
}

function main(argv: string[]): void {
  const APPLY = argv.includes('--apply');
  const dataRoot = valuesAfter(argv, '--data-root')[0];
  if (!dataRoot || !path.isAbsolute(dataRoot)) throw new Error('--data-root <absolute dir> is required');
  const maps = parsePathMaps(valuesAfter(argv, '--map'));
  if (maps.length === 0) throw new Error('At least one --map <old>=<new> is required');
  const kbPath = path.resolve(valuesAfter(argv, '--kb-path')[0] ?? path.join(dataRoot, 'knowledge-base'));

  const stateRoot = path.join(dataRoot, 'state');
  const roots = expectedStorageRoots({
    codeRoot: process.cwd(),
    dataRoot: path.resolve(dataRoot),
    installId: readRequiredInstallId(path.join(stateRoot, 'install-id')),
  });
  console.log(
    `storage-roots.json to install at ~/.config/nanoclaw/storage-roots.json:\n${JSON.stringify(roots, null, 2)}\n`,
  );

  const installed = readStorageRootsConfig();
  if (!installed || installed.configHash !== roots.configHash || path.resolve(DATA_DIR) !== roots.stateRoot) {
    console.log('The installed storage-roots.json does not match. Install the file above, then re-run.');
    process.exitCode = APPLY ? 1 : 0;
    return;
  }
  if (getKnowledgeBaseMountScope() !== TARGET_SCOPE || path.resolve(getMyKnowledgeBasePath() || '/') !== kbPath) {
    console.log(
      `WARNING: set NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE=${TARGET_SCOPE} and MYKNOWLEDGEBASE_PATH=${kbPath} in the host ` +
        'environment before starting it, or the spawn-time mount policy will compute different mounts.\n',
    );
  }

  const maintenanceLease = APPLY ? acquireHostMaintenanceLease(process.cwd()) : null;
  try {
    maintenanceLease?.assertOwned();
    openCentralDb({ readonly: !APPLY });
    const groups = planGroupMounts(maps, kbPath);
    const plan: RewritePlan = {
      groups,
      settings: planSettings(maps),
      claudeLocalFiles: findClaudeLocalFiles(roots.workspaceRoot, maps),
    };
    const allowlist = expectedMountAllowlist(groups, maps, kbPath);

    if (argv.includes('--json')) console.log(JSON.stringify({ plan, allowlist }, null, 2));
    else console.log(renderPlan(plan, kbPath));

    const installedAllowlist = fs.existsSync(MOUNT_ALLOWLIST_PATH)
      ? fs.readFileSync(MOUNT_ALLOWLIST_PATH, 'utf8')
      : null;
    console.log(`\nmount-allowlist.json to install at ${MOUNT_ALLOWLIST_PATH}:\n${JSON.stringify(allowlist, null, 2)}`);
    if (!installedAllowlist || JSON.stringify(JSON.parse(installedAllowlist)) !== JSON.stringify(allowlist)) {
      console.log('The installed mount-allowlist.json differs; mounts outside it are rejected at spawn.');
    }

    if (!APPLY) {
      console.log('\nReport only. Re-run with --apply (host stopped) to write.');
      return;
    }
    if (!maintenanceLease) throw new Error('Host maintenance lease is required for --apply');
    maintenanceLease.assertOwned();
    const result = applyRewrite(plan, maintenanceLease);
    console.log(
      `\nApplied: ${result.mountsWritten.length} group mount revision(s); settings revision ${result.settingsRevisionId ?? 'unchanged'}`,
    );
    for (const failure of result.mountFailures) console.error(`  FAILED ${failure.agentGroupId}: ${failure.error}`);
    if (result.mountFailures.length > 0) process.exitCode = 1;
  } finally {
    closeDb();
    if (maintenanceLease && !maintenanceLease.release()) {
      throw new Error('Host maintenance lock ownership changed before release');
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('migration-rewrite-paths.ts')) {
  main(process.argv.slice(2));
}
