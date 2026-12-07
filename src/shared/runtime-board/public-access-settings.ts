import net from 'node:net';

import { DASHBOARD_PUBLIC_ORIGIN, DASHBOARD_PUBLIC_PORT, isRehearsalMode, RUNTIME_BOARD_PORT } from '../config.js';
import {
  activateDesiredSettings,
  getActiveSettings,
  getInstallationConfigHead,
  getInstallationConfigRevision,
  setCategoryReaderMode,
  writeDesiredSettings,
} from '../config-store/installation-config-revisions.js';
import { readSetting } from '../config-store/settings-reader.js';

export const PUBLIC_ORIGIN_KEY = 'NANOCLAW_DASHBOARD_PUBLIC_ORIGIN';
export const PUBLIC_PORT_KEY = 'NANOCLAW_DASHBOARD_PUBLIC_PORT';
export const PUBLIC_ACCESS_PATH = '/api/runtime-board/public-access';

export interface PublicAccessValues {
  origin: string;
  port: number;
}

export type PublicAccessInputError =
  'origin_invalid' | 'origin_not_https' | 'origin_not_bare' | 'origin_host_invalid' | 'port_invalid' | 'port_conflict';

export function validatePublicAccessInput(
  rawOrigin: unknown,
  rawPort: unknown,
  localPort: number,
): { ok: true; value: PublicAccessValues } | { ok: false; error: PublicAccessInputError } {
  const text = typeof rawOrigin === 'string' ? rawOrigin.trim() : '';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'origin_invalid' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'origin_not_https' };
  if (url.origin !== text.replace(/\/$/, '').toLowerCase() || url.username || url.password) {
    return { ok: false, error: 'origin_not_bare' };
  }
  const host = url.hostname;
  if (net.isIP(host) || host.startsWith('[') || !host.includes('.') || host.endsWith('.') || host === 'localhost') {
    return { ok: false, error: 'origin_host_invalid' };
  }
  const portText = typeof rawPort === 'number' ? String(rawPort) : typeof rawPort === 'string' ? rawPort.trim() : '';
  const port = Number(portText);
  if (!/^\d{1,5}$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'port_invalid' };
  }
  if (port === localPort) return { ok: false, error: 'port_conflict' };
  return { ok: true, value: { origin: url.origin, port } };
}

function envValues(): { origin: string; port: string } {
  return { origin: DASHBOARD_PUBLIC_ORIGIN.trim(), port: DASHBOARD_PUBLIC_PORT.trim() };
}

export function publicAccessFromEnvironment(): boolean {
  const env = envValues();
  return !!env.origin || !!env.port;
}

export function readPublicAccessRaw(): { origin: string; port: string } {
  const env = envValues();
  if (isRehearsalMode() || publicAccessFromEnvironment()) return env;
  return {
    origin: readSetting(PUBLIC_ORIGIN_KEY, '') ?? '',
    port: readSetting(PUBLIC_PORT_KEY, '') ?? '',
  };
}

let running: PublicAccessValues | null = null;
export function getRunningPublicAccess(): PublicAccessValues | null {
  return running;
}
export function setRunningPublicAccess(value: PublicAccessValues | null): void {
  running = value;
}

export type PublicAccessStatus = 'enabled' | 'disabled' | 'pending';

export interface PublicAccessState {
  status: PublicAccessStatus;
  running: PublicAccessValues | null;
  configured: PublicAccessValues | null;
  fromEnvironment: boolean;
  rehearsal: boolean;
  localPort: number;
  installDir: string;
}

export function readPublicAccessState(): PublicAccessState {
  const raw = readPublicAccessRaw();
  const checked = raw.origin && raw.port ? validatePublicAccessInput(raw.origin, raw.port, RUNTIME_BOARD_PORT) : null;
  const configured = checked?.ok ? checked.value : null;
  const same = !!running && !!configured && running.origin === configured.origin && running.port === configured.port;
  return {
    status: same ? 'enabled' : configured || running ? 'pending' : 'disabled',
    running,
    configured,
    fromEnvironment: publicAccessFromEnvironment(),
    rehearsal: isRehearsalMode(),
    localPort: RUNTIME_BOARD_PORT,
    installDir: process.cwd(),
  };
}

export function storePublicAccess(value: PublicAccessValues, actor: string, operationId: string): void {
  const head = getInstallationConfigHead();
  const desired = head?.desired_revision_id ? getInstallationConfigRevision(head.desired_revision_id) : null;
  const base = desired ? (JSON.parse(desired.config_json) as Record<string, string>) : (getActiveSettings() ?? {});
  const written = writeDesiredSettings({
    settings: { ...base, [PUBLIC_ORIGIN_KEY]: value.origin, [PUBLIC_PORT_KEY]: String(value.port) },
    actor,
    source: 'runtime-board',
    operationId,
    expectedDesiredRevisionId: head?.desired_revision_id ?? null,
    reason: 'enable public access from the panel',
  });
  activateDesiredSettings({ expectedDesiredRevisionId: written.revision.id, operationId });
  setCategoryReaderMode('access', 'revision', written.revision.id);
}
