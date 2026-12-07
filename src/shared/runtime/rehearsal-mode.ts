import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readStorageRootsConfig, type StorageRootsConfig } from '../storage/roots-config.js';

export const REHEARSAL_HOME_DIRNAME = '.pinejay-rehearsal';
const LEGACY_REHEARSAL_HOME_DIRNAME = '.nanoclaw-rehearsal';
const DATA_ROOTS = ['configRoot', 'stateRoot', 'workspaceRoot', 'cacheRoot'] as const;
type RehearsalDataRoots = Pick<StorageRootsConfig, (typeof DATA_ROOTS)[number]>;

function resolvedPath(target: string): string {
  const absolute = path.resolve(target);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    try {
      if (fs.lstatSync(absolute).isSymbolicLink()) {
        return resolvedPath(path.resolve(path.dirname(absolute), fs.readlinkSync(absolute)));
      }
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
    }
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(resolvedPath(parent), path.basename(absolute));
  }
}

export function rehearsalBasePath(roots: RehearsalDataRoots, home: string = os.homedir()): string {
  const realHome = resolvedPath(home);
  const name = [REHEARSAL_HOME_DIRNAME, LEGACY_REHEARSAL_HOME_DIRNAME].find((candidate) =>
    [home, realHome].some((h) => isWithin(path.join(h, candidate), path.resolve(roots.configRoot))),
  );
  if (!name) throw new Error(`configRoot ${roots.configRoot} is outside the rehearsal directories`);
  const base = path.join(home, name);
  const expected = path.join(realHome, name);
  if (resolvedPath(base) !== expected) throw new Error(`${base} redirects outside its rehearsal directory`);
  for (const key of DATA_ROOTS) {
    const root = roots[key];
    if (
      ![base, expected].some((parent) => isWithin(parent, path.resolve(root))) ||
      !isWithin(expected, resolvedPath(root))
    ) {
      throw new Error(`${key} ${root} is outside ${base}; a rehearsal must not write into a real installation`);
    }
  }
  return base;
}

export const REHEARSAL_ALLOWED_ENV_KEYS: readonly string[] = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'ZENMUX_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'CODEX_MODEL',
  'ANTIGRAVITY_MODEL',
  'INSTALL_GEMINI_SDK',
  'NANOCLAW_CHROMIUM_PATH',
  'GOOGLE_TTS_API_KEY',
  'GOOGLE_TTS_SERVICE_ACCOUNT_FILE',
  'WIDGET_HOSTNAME',
  'TZ',
];

const FORBIDDEN_ENV_KEYS: readonly string[] = [
  'TELEGRAM_BOT_TOKEN',
  'WECHAT_ENABLED',
  'NMEM_API_URL',
  'NMEM_API_KEY',
  'NANOCLAW_DASHBOARD_PUBLIC_ORIGIN',
  'NANOCLAW_DASHBOARD_PUBLIC_PORT',
  'WIDGET_PUBLIC_URL',
  'NANOCLAW_AI_EGRESS_PROXY',
  'MYKNOWLEDGEBASE_PATH',
  'EUDIC_API_TOKEN',
  'NANOCLAW_RUNTIME_BOARD_BIND_HOST',
];
const FORBIDDEN_ENV_PREFIXES: readonly string[] = ['QWEATHER_'];

export function isForbiddenInRehearsal(key: string): boolean {
  return FORBIDDEN_ENV_KEYS.includes(key) || FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

let declared: StorageRootsConfig | null | undefined;

const TEST_PIN = Symbol.for('nanoclaw.rehearsal-roots.test-pin');
type PinHolder = { [TEST_PIN]?: { roots: StorageRootsConfig | null } };

function declaredRoots(): StorageRootsConfig | null {
  const pin = (globalThis as PinHolder)[TEST_PIN];
  if (pin) return pin.roots;
  if (declared === undefined) declared = readStorageRootsConfig();
  return declared;
}

export function isRehearsalMode(): boolean {
  return declaredRoots()?.mode === 'rehearsal';
}

export function rehearsalRoots(): StorageRootsConfig | null {
  const roots = declaredRoots();
  return roots?.mode === 'rehearsal' ? roots : null;
}

export function rehearsalKnowledgeBasePath(): string | null {
  const configRoot = rehearsalConfigRoot();
  return configRoot ? path.join(path.dirname(configRoot), 'knowledge-base') : null;
}

export function unmarkedRehearsalRefusal(home: string = os.homedir()): string | null {
  const roots = declaredRoots();
  if (!roots || roots.mode === 'rehearsal') return null;
  const bases = [REHEARSAL_HOME_DIRNAME, LEGACY_REHEARSAL_HOME_DIRNAME].flatMap((name) => [
    path.join(home, name),
    path.join(resolvedPath(home), name),
  ]);
  const inside = DATA_ROOTS.filter((name) =>
    bases.some((base) => isWithin(base, path.resolve(roots[name])) || isWithin(base, resolvedPath(roots[name]))),
  );
  return inside.length > 0
    ? `storage-roots.json places ${inside.join(', ')} in a rehearsal directory without "mode": "rehearsal"`
    : null;
}

export function rehearsalConfigRoot(): string | null {
  const roots = declaredRoots();
  return roots?.mode === 'rehearsal' ? path.resolve(roots.configRoot) : null;
}

export function _testOnly_setRehearsalRoots(roots: StorageRootsConfig | null | undefined): void {
  const holder = globalThis as PinHolder;
  if (roots === undefined) delete holder[TEST_PIN];
  else holder[TEST_PIN] = { roots };
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function rehearsalStartupRefusals(input: {
  roots: RehearsalDataRoots;
  envFileKeys: Record<string, string>;
  processEnv: NodeJS.ProcessEnv;
  home?: string;
}): string[] {
  const refusals: string[] = [];
  try {
    rehearsalBasePath(input.roots, input.home);
  } catch (error) {
    refusals.push((error as Error).message);
  }
  const configOverride = input.processEnv.NANOCLAW_CONFIG_ROOT;
  if (configOverride && path.resolve(configOverride) !== path.resolve(input.roots.configRoot)) {
    refusals.push(`NANOCLAW_CONFIG_ROOT points at ${configOverride}, not the rehearsal config root`);
  }
  for (const key of Object.keys(input.envFileKeys)) {
    if (isForbiddenInRehearsal(key)) refusals.push(`credentials file carries ${key}`);
  }
  for (const key of Object.keys(input.processEnv)) {
    if (isForbiddenInRehearsal(key) && input.processEnv[key]) refusals.push(`process environment carries ${key}`);
  }
  return refusals;
}
