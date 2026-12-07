import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalJson } from '../util/canonical-json.js';
import { assertNotAccountDeclaration } from './test-guard.js';

export const STORAGE_ROOTS_FORMAT_VERSION = 1;

export interface StorageRootsConfig {
  formatVersion: number;
  installId: string;
  codeRoot: string;
  configRoot: string;
  stateRoot: string;
  workspaceRoot: string;
  cacheRoot: string;
  /**
   * Absent on a real installation. `rehearsal` marks a Mac copy of production
   * data that must never reach the outside world; see src/shared/runtime/rehearsal-mode.ts.
   * Covered by `configHash` like every other field, so it cannot be dropped by
   * a hand edit without the file failing to load.
   */
  mode?: 'rehearsal';
  /**
   * Rehearsal only: another checkout the rehearsal Host is built and started
   * from, such as an independent verification checkout. `codeRoot` keeps
   * naming the canonical checkout, so the work registry and deploy decisions
   * that key on it do not move with the rehearsal.
   */
  rehearsalCheckout?: string;
  /** SHA-256 over the canonical form of every other field. */
  configHash: string;
}

export interface StorageActivationMarker {
  formatVersion: number;
  installId: string;
  activatedConfigHash: string;
  activatedAt: string;
  oldestSupportedForkVersion: string;
}

export class StorageRootsConfigError extends Error {
  readonly name = 'StorageRootsConfigError';
}

function entryExists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new StorageRootsConfigError(`cannot inspect ${file}: ${(error as Error).message}`);
  }
}

function selectMacPath(current: string, legacy: string): string {
  const hasCurrent = entryExists(current);
  const hasLegacy = entryExists(legacy);
  if (hasCurrent && hasLegacy) {
    throw new StorageRootsConfigError(`Both ${current} and ${legacy} exist; finish the installation cutover first`);
  }
  return hasLegacy ? legacy : current;
}

export function storageConfigDir(home: string = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  const legacy = path.join(home, '.config', 'nanoclaw');
  if (platform !== 'darwin') return legacy;
  const selected = selectMacPath(
    path.join(home, '.config', 'pinejay', 'storage-roots.json'),
    path.join(legacy, 'storage-roots.json'),
  );
  return path.dirname(selected);
}

export function storageCredentialPath(
  filename: string,
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (!filename || filename === '.' || filename === '..' || path.basename(filename) !== filename) {
    throw new StorageRootsConfigError('Expected a configuration filename, not a path');
  }
  const dir = storageConfigDir(home, platform);
  if (platform !== 'darwin') return path.join(dir, filename);
  if (readStorageRootsConfig(home, platform)) return path.join(dir, filename);
  return selectMacPath(
    path.join(home, '.config', 'pinejay', filename),
    path.join(home, '.config', 'nanoclaw', filename),
  );
}

export function storageHomeDir(home: string = os.homedir(), platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'darwin') return path.join(home, '.nanoclaw');
  const dir = storageConfigDir(home, platform);
  if (readStorageRootsConfig(home, platform))
    return path.join(home, path.basename(dir) === 'pinejay' ? '.pinejay' : '.nanoclaw');
  return selectMacPath(path.join(home, '.pinejay'), path.join(home, '.nanoclaw'));
}

export function storageRootsPath(home?: string, platform?: NodeJS.Platform): string {
  return path.join(storageConfigDir(home, platform), 'storage-roots.json');
}

export function storageRootsPreviousPath(home?: string): string {
  return path.join(storageConfigDir(home), 'storage-roots.previous.json');
}

export function storageActivationPath(home?: string): string {
  return storageCredentialPath('storage-activated.json', home);
}

export function computeConfigHash(config: Omit<StorageRootsConfig, 'configHash'>): string {
  return crypto.createHash('sha256').update(canonicalJson(config), 'utf8').digest('hex');
}

function parseConfig(text: string, source: string): StorageRootsConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new StorageRootsConfigError(`${source} is not valid JSON: ${(error as Error).message}`);
  }
  if (raw === null || typeof raw !== 'object') {
    throw new StorageRootsConfigError(`${source} is not an object`);
  }
  const config = raw as Partial<StorageRootsConfig>;

  if (config.formatVersion !== STORAGE_ROOTS_FORMAT_VERSION) {
    throw new StorageRootsConfigError(
      `${source} has formatVersion ${String(config.formatVersion)}, expected ${STORAGE_ROOTS_FORMAT_VERSION}`,
    );
  }
  const required: (keyof StorageRootsConfig)[] = [
    'installId',
    'codeRoot',
    'configRoot',
    'stateRoot',
    'workspaceRoot',
    'cacheRoot',
    'configHash',
  ];
  for (const key of required) {
    if (typeof config[key] !== 'string' || (config[key] as string).trim() === '') {
      throw new StorageRootsConfigError(`${source} is missing ${key}`);
    }
  }

  if (config.mode !== undefined && config.mode !== 'rehearsal') {
    throw new StorageRootsConfigError(`${source} has unknown mode ${JSON.stringify(config.mode)}`);
  }

  if (config.rehearsalCheckout !== undefined) {
    if (config.mode !== 'rehearsal') {
      throw new StorageRootsConfigError(`${source} has rehearsalCheckout without "mode": "rehearsal"`);
    }
    if (typeof config.rehearsalCheckout !== 'string' || !path.isAbsolute(config.rehearsalCheckout)) {
      throw new StorageRootsConfigError(`${source} rehearsalCheckout must be an absolute path`);
    }
  }

  const { configHash, ...rest } = config as StorageRootsConfig;
  const expected = computeConfigHash(rest);
  if (configHash !== expected) {
    throw new StorageRootsConfigError(
      `${source} configHash does not match its contents (recorded ${configHash}, computed ${expected})`,
    );
  }
  return config as StorageRootsConfig;
}

export function checkoutsServed(config: StorageRootsConfig): string[] {
  const checkouts = [physicalPath(config.codeRoot)];
  if (config.mode === 'rehearsal' && config.rehearsalCheckout) checkouts.push(physicalPath(config.rehearsalCheckout));
  return checkouts;
}

export function physicalPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function readStorageRootsConfig(home?: string, platform?: NodeJS.Platform): StorageRootsConfig | null {
  const file = storageRootsPath(home, platform);
  assertNotAccountDeclaration(file);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !entryExists(file)) return null;
    throw new StorageRootsConfigError(`cannot read ${file}: ${(error as Error).message}`);
  }
  return parseConfig(text, file);
}

export function writeStorageRootsConfig(
  config: Omit<StorageRootsConfig, 'configHash'>,
  home?: string,
  options: { createOnly?: boolean } = {},
): StorageRootsConfig {
  const dir = storageConfigDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const complete: StorageRootsConfig = { ...config, configHash: computeConfigHash(config) };
  const target = storageRootsPath(home);
  const partial = path.join(dir, `.storage-roots.${process.pid}.partial`);

  fs.writeFileSync(partial, `${JSON.stringify(complete, null, 2)}\n`, { mode: 0o600 });
  try {
    parseConfig(fs.readFileSync(partial, 'utf8'), partial);
  } catch (error) {
    fs.rmSync(partial, { force: true });
    throw error;
  }

  if (options.createOnly) {
    try {
      fs.linkSync(partial, target);
    } finally {
      fs.rmSync(partial, { force: true });
    }
    return complete;
  }
  if (fs.existsSync(target)) {
    fs.copyFileSync(target, storageRootsPreviousPath(home));
  }
  fs.renameSync(partial, target);
  return complete;
}

export function readActivationMarker(home?: string): StorageActivationMarker | null {
  const file = storageActivationPath(home);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new StorageRootsConfigError(`cannot read ${file}: ${(error as Error).message}`);
  }
  const marker = JSON.parse(text) as Partial<StorageActivationMarker>;
  if (marker.formatVersion !== STORAGE_ROOTS_FORMAT_VERSION) {
    throw new StorageRootsConfigError(`${file} has an unsupported formatVersion`);
  }
  for (const key of ['installId', 'activatedConfigHash', 'activatedAt', 'oldestSupportedForkVersion'] as const) {
    if (typeof marker[key] !== 'string' || (marker[key] as string).trim() === '') {
      throw new StorageRootsConfigError(`${file} is missing ${key}`);
    }
  }
  return marker as StorageActivationMarker;
}

export function compareForkVersions(a: string, b: string): number {
  const parts = (v: string): number[] =>
    (
      v
        .replace(/^nano-/, '')
        .split('.')
        .map((n) => Number.parseInt(n, 10)) as number[]
    ).map((n) => (Number.isFinite(n) ? n : 0));
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function activationFloorRefusal(currentForkVersion: string, home?: string): string | null {
  const marker = readActivationMarker(home);
  if (!marker) return null;
  if (compareForkVersions(currentForkVersion, marker.oldestSupportedForkVersion) < 0) {
    return (
      `this build is ${currentForkVersion}, but storage was activated on ` +
      `${marker.activatedAt} with a floor of ${marker.oldestSupportedForkVersion}. ` +
      `An older build would recreate runtime data inside the checkout and split the installation.`
    );
  }
  return null;
}
