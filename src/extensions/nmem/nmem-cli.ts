import fs from 'fs';
import os from 'os';
import path from 'path';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { NmemEndpointNotConfiguredError, nmemConfiguredEndpoint } from './container-config.js';
import { nmemSettings } from './host-context.js';

let cachedBin: string | null = null;

function nmemEndpoint(settings: HostExtensionSettings = nmemSettings.get()): {
  url: string;
  apiKey: string | undefined;
} {
  const endpoint = nmemConfiguredEndpoint(settings);
  if (!endpoint) throw new NmemEndpointNotConfiguredError();
  return endpoint;
}

export function nmemApiUrl(settings?: HostExtensionSettings): string {
  return nmemEndpoint(settings).url;
}

export function nmemCliEnv(settings?: HostExtensionSettings): Record<string, string> {
  const { url, apiKey } = nmemEndpoint(settings);
  return apiKey ? { NMEM_API_URL: url, NMEM_API_KEY: apiKey } : { NMEM_API_URL: url };
}

export function nmemAuthHeaders(settings?: HostExtensionSettings): Record<string, string> {
  const { apiKey } = nmemEndpoint(settings);
  return apiKey ? { Authorization: `Bearer ${apiKey}`, 'X-NMEM-API-Key': apiKey } : {};
}

export function nmemBin(): string {
  if (cachedBin) return cachedBin;
  const pinned = nmemSettings.get().get('NMEM_BIN', { source: 'process' });
  if (pinned) return (cachedBin = pinned);
  const local = managedNmemBinPath();
  cachedBin = fs.existsSync(local) ? local : 'nmem';
  return cachedBin;
}

export function managedNmemBinPath(): string {
  return path.join(os.homedir(), '.local', 'bin', 'nmem');
}

export function nmemBinIsOperatorPinned(): boolean {
  return Boolean(nmemSettings.get().get('NMEM_BIN', { source: 'process' }));
}

export function resetNmemBinCache(): void {
  cachedBin = null;
}
