import { storageRoots } from './storage/roots.js';
import { storageCredentialPath } from './storage/roots-config.js';
import os from 'os';
import path from 'path';

import { readSetting } from './config-store/settings-reader.js';
import { defaultEnvFile, readEnvFile } from './env.js';
import { isRehearsalMode, rehearsalKnowledgeBasePath } from './runtime/rehearsal-mode.js';
import { CAPABILITY_NAMES, RETIRED_CAPABILITY_NAMES, type CapabilityName } from './contracts/shared/capabilities.js';

export { isRehearsalMode };

export function hostCredentialsFile(): string {
  return defaultEnvFile();
}
import { isValidTimezone } from './contracts/shared/timezone.js';

const envConfig = readEnvFile([
  'CREDENTIAL_PROXY_PORT',
  'CREDENTIAL_PROXY_BIND_HOST',
  'CREDENTIAL_PROXY_CONTAINER_HOST',
  'NANOCLAW_AI_EGRESS_PROXY',
  'NANOCLAW_UNAVAILABLE_CAPABILITIES',
  'MYKNOWLEDGEBASE_PATH',
  'NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE',
  'NANOCLAW_RUNTIME_BOARD',
  'NANOCLAW_USAGE_ACCOUNTING_CUTOVER_AT',
  'NANOCLAW_RUNTIME_BOARD_PORT',
  'NANOCLAW_RUNTIME_BOARD_BIND_HOST',
  'NANOCLAW_DASHBOARD_AUTH_SECRET',
  'NANOCLAW_DASHBOARD_PUBLIC_ORIGIN',
  'NANOCLAW_DASHBOARD_PUBLIC_PORT',
  'NANOCLAW_PANEL_LOCAL_BROWSER_AUTH',
  'TZ',
]);

const PROJECT_ROOT = process.cwd();
const HOME_DIR = process.env.HOME || os.homedir();

export const MOUNT_ALLOWLIST_PATH = storageCredentialPath('mount-allowlist.json', HOME_DIR);
export const WEBHOOK_ROUTES_PATH = storageCredentialPath('webhook-routes.json', HOME_DIR);
export const STORE_DIR = path.resolve(PROJECT_ROOT, 'store');

const runtimeRoots = storageRoots();
export const GROUPS_DIR = runtimeRoots.workspaceRoot;
export const DATA_DIR = runtimeRoots.stateRoot;

export const CHRONICLE_DB_PATH = path.resolve(DATA_DIR, 'chronicle', 'chronicle.db');

export const CONTAINER_IMAGE = process.env.CONTAINER_IMAGE || 'nanoclaw-agent:latest';
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  return Math.max(1, parseInt(raw || String(fallback), 10) || fallback);
}
export const CREDENTIAL_PROXY_PORT = parsePositiveInt(
  process.env.CREDENTIAL_PROXY_PORT || envConfig.CREDENTIAL_PROXY_PORT,
  3001,
);
export const CREDENTIAL_PROXY_BIND_HOST: string | undefined =
  process.env.CREDENTIAL_PROXY_BIND_HOST || envConfig.CREDENTIAL_PROXY_BIND_HOST || undefined;
export const CREDENTIAL_PROXY_CONTAINER_HOST =
  process.env.CREDENTIAL_PROXY_CONTAINER_HOST || envConfig.CREDENTIAL_PROXY_CONTAINER_HOST;
export const AI_EGRESS_PROXY: string | undefined =
  process.env.NANOCLAW_AI_EGRESS_PROXY || envConfig.NANOCLAW_AI_EGRESS_PROXY || undefined;

function parseUnavailableCapabilities(raw: string | undefined): ReadonlySet<CapabilityName> {
  const names = new Set<CapabilityName>();
  for (const part of (raw ?? '').split(',')) {
    const name = part.trim();
    if (!name) continue;
    if (RETIRED_CAPABILITY_NAMES.includes(name)) continue;
    if (!(CAPABILITY_NAMES as readonly string[]).includes(name)) {
      throw new Error(
        `NANOCLAW_UNAVAILABLE_CAPABILITIES contains unknown capability "${name}"; expected a comma list of ${CAPABILITY_NAMES.join(', ')}`,
      );
    }
    names.add(name as CapabilityName);
  }
  return Object.freeze(names);
}

export const UNAVAILABLE_CAPABILITIES: ReadonlySet<CapabilityName> = parseUnavailableCapabilities(
  process.env.NANOCLAW_UNAVAILABLE_CAPABILITIES ?? envConfig.NANOCLAW_UNAVAILABLE_CAPABILITIES,
);
export const RUNTIME_BOARD_ENABLED = (process.env.NANOCLAW_RUNTIME_BOARD ?? envConfig.NANOCLAW_RUNTIME_BOARD) !== '0';
const usageAccountingCutoverRaw =
  process.env.NANOCLAW_USAGE_ACCOUNTING_CUTOVER_AT ??
  envConfig.NANOCLAW_USAGE_ACCOUNTING_CUTOVER_AT ??
  '2026-09-08T18:08:18.000Z';
const usageAccountingCutoverDate = new Date(usageAccountingCutoverRaw);
if (Number.isNaN(usageAccountingCutoverDate.getTime())) {
  throw new Error(`NANOCLAW_USAGE_ACCOUNTING_CUTOVER_AT must be an ISO timestamp: ${usageAccountingCutoverRaw}`);
}
export const USAGE_ACCOUNTING_CUTOVER_AT = usageAccountingCutoverDate.toISOString();
export const RUNTIME_BOARD_PORT = parsePositiveInt(
  process.env.NANOCLAW_RUNTIME_BOARD_PORT || envConfig.NANOCLAW_RUNTIME_BOARD_PORT,
  3010,
);

export interface ProviderModelDefaults {
  codex: string | null;
  claude: string | null;
}

export function getProviderModelDefaults(): ProviderModelDefaults {
  const legacy = readEnvFile(['CODEX_MODEL', 'ANTHROPIC_MODEL']);
  return {
    codex: readSetting('CODEX_MODEL', process.env.CODEX_MODEL || legacy.CODEX_MODEL) || null,
    claude: readSetting('ANTHROPIC_MODEL', process.env.ANTHROPIC_MODEL || legacy.ANTHROPIC_MODEL) || null,
  };
}
export const RUNTIME_BOARD_BIND_HOST =
  process.env.NANOCLAW_RUNTIME_BOARD_BIND_HOST || envConfig.NANOCLAW_RUNTIME_BOARD_BIND_HOST || '127.0.0.1';

export const DASHBOARD_AUTH_SECRET =
  process.env.NANOCLAW_DASHBOARD_AUTH_SECRET || envConfig.NANOCLAW_DASHBOARD_AUTH_SECRET || '';
export const DASHBOARD_PUBLIC_ORIGIN =
  process.env.NANOCLAW_DASHBOARD_PUBLIC_ORIGIN || envConfig.NANOCLAW_DASHBOARD_PUBLIC_ORIGIN || '';
export const DASHBOARD_PUBLIC_PORT =
  process.env.NANOCLAW_DASHBOARD_PUBLIC_PORT || envConfig.NANOCLAW_DASHBOARD_PUBLIC_PORT || '';
export const PANEL_LOCAL_BROWSER_AUTH =
  process.env.NANOCLAW_PANEL_LOCAL_BROWSER_AUTH || envConfig.NANOCLAW_PANEL_LOCAL_BROWSER_AUTH || '';

function resolveConfigTimezone(): string {
  const candidates = [process.env.TZ, envConfig.TZ, Intl.DateTimeFormat().resolvedOptions().timeZone];
  for (const tz of candidates) {
    if (tz && isValidTimezone(tz)) return tz;
  }
  return 'UTC';
}
export const TIMEZONE = resolveConfigTimezone();

export function getMyKnowledgeBasePath(): string {
  const rehearsal = rehearsalKnowledgeBasePath();
  if (rehearsal) return rehearsal;
  const fromEnv = process.env.MYKNOWLEDGEBASE_PATH ?? envConfig.MYKNOWLEDGEBASE_PATH;
  if (fromEnv === '') return '';
  if (fromEnv) return fromEnv;
  const home = process.env.HOME;
  if (!home) return '';
  return `${home}/MyKnowledgeBase`;
}

export type KnowledgeBaseMountScope = 'full' | 'epub-language';

export function getKnowledgeBaseMountScope(): KnowledgeBaseMountScope {
  const raw = (
    process.env.NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE ??
    envConfig.NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE ??
    ''
  ).trim();
  if (raw === '' || raw === 'full') return 'full';
  if (raw === 'epub-language') return 'epub-language';
  throw new Error(`NANOCLAW_KNOWLEDGE_BASE_MOUNT_SCOPE must be "full" or "epub-language", got "${raw}"`);
}

export function getViewpointsPath(): string {
  const base = getMyKnowledgeBasePath();
  if (!base) return '';
  return path.join(base, 'language', 'viewpoints');
}
