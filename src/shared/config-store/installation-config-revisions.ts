import crypto from 'node:crypto';

import { getDb } from '../db/connection.js';
import { canonicalJsonIgnoringUndefined } from '../util/canonical-json.js';

import { type InstallationSettings, normalizeSettings } from './installation-settings.js';

export const INSTALLATION_CONFIG_SCHEMA_VERSION = 1;
export const INSTALLATION_CONFIG_VALIDATOR_VERSION = 1;

export type InstallationConfigReaderMode = 'legacy' | 'revision';

export interface InstallationConfigRevisionRow {
  id: string;
  revision_number: number;
  config_json: string;
  config_sha256: string;
  schema_version: number;
  actor: string;
  source: string;
  reason: string | null;
  operation_id: string;
  created_at: string;
}

export interface InstallationConfigHeadRow {
  desired_revision_id: string | null;
  active_revision_id: string | null;
  reader_mode: InstallationConfigReaderMode;
  updated_at: string;
}

export type InstallationConfigConflictReason =
  'stale-desired-revision' | 'operation-payload-mismatch' | 'desired-moved-during-validation';

export class InstallationConfigConflictError extends Error {
  constructor(
    readonly reason: InstallationConfigConflictReason,
    message: string,
  ) {
    super(message);
    this.name = 'InstallationConfigConflictError';
  }
}

export function hashSettings(settings: InstallationSettings): string {
  return crypto.createHash('sha256').update(canonicalJsonIgnoringUndefined(settings)).digest('hex');
}

function ensureHead(now: string): void {
  getDb()
    .prepare(
      `INSERT INTO installation_config_head (id, desired_revision_id, active_revision_id, reader_mode, updated_at)
       VALUES (1, NULL, NULL, 'legacy', ?)
       ON CONFLICT(id) DO NOTHING`,
    )
    .run(now);
}

export function getInstallationConfigHead(): InstallationConfigHeadRow | null {
  return (
    (getDb()
      .prepare(
        `SELECT desired_revision_id, active_revision_id, reader_mode, updated_at
         FROM installation_config_head WHERE id = 1`,
      )
      .get() as InstallationConfigHeadRow | undefined) ?? null
  );
}

export function getInstallationConfigRevision(id: string): InstallationConfigRevisionRow | null {
  return (
    (getDb().prepare(`SELECT * FROM installation_config_revisions WHERE id = ?`).get(id) as
      InstallationConfigRevisionRow | undefined) ?? null
  );
}

export interface WriteDesiredSettingsInput {
  settings: Record<string, string | undefined>;
  actor: string;
  source: string;
  operationId: string;
  expectedDesiredRevisionId: string | null;
  reason?: string;
}

export interface WriteDesiredSettingsResult {
  outcome: 'created' | 'replayed';
  revision: InstallationConfigRevisionRow;
}

export function writeDesiredSettings(input: WriteDesiredSettingsInput): WriteDesiredSettingsResult {
  const normalized = normalizeSettings(input.settings);
  const configJson = JSON.stringify(normalized);
  const configSha256 = hashSettings(normalized);
  const now = new Date().toISOString();

  const run = getDb().transaction((): WriteDesiredSettingsResult => {
    ensureHead(now);

    const replayed = getDb()
      .prepare(`SELECT * FROM installation_config_revisions WHERE operation_id = ?`)
      .get(input.operationId) as InstallationConfigRevisionRow | undefined;
    if (replayed) {
      if (replayed.config_sha256 !== configSha256) {
        throw new InstallationConfigConflictError(
          'operation-payload-mismatch',
          `operation ${input.operationId} already created revision ${replayed.id} with a different payload`,
        );
      }
      return { outcome: 'replayed', revision: replayed };
    }

    const head = getInstallationConfigHead();
    const currentDesired = head?.desired_revision_id ?? null;
    if (currentDesired !== input.expectedDesiredRevisionId) {
      throw new InstallationConfigConflictError(
        'stale-desired-revision',
        `desired revision is ${String(currentDesired)}, caller expected ${String(input.expectedDesiredRevisionId)}`,
      );
    }

    const nextNumber =
      ((
        getDb().prepare(`SELECT MAX(revision_number) AS n FROM installation_config_revisions`).get() as
          { n: number | null } | undefined
      )?.n ?? 0) + 1;

    const revision: InstallationConfigRevisionRow = {
      id: crypto.randomUUID(),
      revision_number: nextNumber,
      config_json: configJson,
      config_sha256: configSha256,
      schema_version: INSTALLATION_CONFIG_SCHEMA_VERSION,
      actor: input.actor,
      source: input.source,
      reason: input.reason ?? null,
      operation_id: input.operationId,
      created_at: now,
    };

    getDb()
      .prepare(
        `INSERT INTO installation_config_revisions
           (id, revision_number, config_json, config_sha256, schema_version, actor, source, reason, operation_id, created_at)
         VALUES (@id, @revision_number, @config_json, @config_sha256, @schema_version, @actor, @source, @reason, @operation_id, @created_at)`,
      )
      .run(revision);
    getDb()
      .prepare(`UPDATE installation_config_head SET desired_revision_id = ?, updated_at = ? WHERE id = 1`)
      .run(revision.id, now);

    return { outcome: 'created', revision };
  });

  return run.immediate();
}

export interface ActivateDesiredSettingsResult {
  outcome: 'activated' | 'already-active';
  revision: InstallationConfigRevisionRow;
}

export function activateDesiredSettings(input: {
  expectedDesiredRevisionId: string;
  operationId: string;
}): ActivateDesiredSettingsResult {
  const revision = getInstallationConfigRevision(input.expectedDesiredRevisionId);
  if (!revision) throw new Error(`unknown installation config revision ${input.expectedDesiredRevisionId}`);

  const stored = JSON.parse(revision.config_json) as Record<string, unknown>;
  const invalid = Object.entries(stored)
    .filter(([, value]) => typeof value !== 'string')
    .map(([key]) => key);
  if (invalid.length > 0) {
    throw new Error(`installation config revision ${revision.id} has non-string values: ${invalid.join(', ')}`);
  }

  const now = new Date().toISOString();
  const run = getDb().transaction((): ActivateDesiredSettingsResult => {
    const head = getInstallationConfigHead();
    if (head?.active_revision_id === revision.id) return { outcome: 'already-active', revision };
    if (head?.desired_revision_id !== revision.id) {
      throw new InstallationConfigConflictError(
        'desired-moved-during-validation',
        `desired revision is ${String(head?.desired_revision_id)}, expected ${revision.id}`,
      );
    }

    getDb()
      .prepare(
        `INSERT INTO installation_config_activation_receipts (revision_id, validator_version, validated_at, operation_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(revision_id) DO NOTHING`,
      )
      .run(revision.id, INSTALLATION_CONFIG_VALIDATOR_VERSION, now, input.operationId);
    getDb()
      .prepare(`UPDATE installation_config_head SET active_revision_id = ?, updated_at = ? WHERE id = 1`)
      .run(revision.id, now);

    return { outcome: 'activated', revision };
  });

  return run.immediate();
}

export function getActiveSettings(): InstallationSettings | null {
  const head = getInstallationConfigHead();
  if (!head?.active_revision_id) return null;
  const revision = getInstallationConfigRevision(head.active_revision_id);
  if (!revision) return null;
  return JSON.parse(revision.config_json) as InstallationSettings;
}

export function getInstallationReaderMode(): InstallationConfigReaderMode {
  return getInstallationConfigHead()?.reader_mode ?? 'legacy';
}

export function setInstallationReaderMode(mode: InstallationConfigReaderMode): void {
  const now = new Date().toISOString();
  ensureHead(now);
  getDb().prepare(`UPDATE installation_config_head SET reader_mode = ?, updated_at = ? WHERE id = 1`).run(mode, now);
}

export interface CategoryReaderMode {
  category: string;
  reader_mode: InstallationConfigReaderMode;
  switched_against_revision_id: string | null;
  updated_at: string;
}

export function getCategoryReaderMode(category: string): InstallationConfigReaderMode {
  const row = getDb()
    .prepare(`SELECT reader_mode FROM installation_config_category_modes WHERE category = ?`)
    .get(category) as { reader_mode: InstallationConfigReaderMode } | undefined;
  return row?.reader_mode ?? getInstallationReaderMode();
}

export function listCategoryReaderModes(): CategoryReaderMode[] {
  return getDb()
    .prepare(`SELECT * FROM installation_config_category_modes ORDER BY category`)
    .all() as CategoryReaderMode[];
}

export function setCategoryReaderMode(
  category: string,
  mode: InstallationConfigReaderMode,
  switchedAgainstRevisionId: string | null,
): void {
  if (mode === 'revision' && !switchedAgainstRevisionId) {
    throw new Error(`switching ${category} to revision mode requires the revision id it was checked against`);
  }
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO installation_config_category_modes (category, reader_mode, switched_against_revision_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(category) DO UPDATE SET
         reader_mode = excluded.reader_mode,
         switched_against_revision_id = excluded.switched_against_revision_id,
         updated_at = excluded.updated_at`,
    )
    .run(category, mode, mode === 'revision' ? switchedAgainstRevisionId : null, now);
}
