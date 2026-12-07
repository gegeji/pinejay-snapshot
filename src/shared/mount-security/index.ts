import fs from 'fs';
import os from 'os';
import path from 'path';
import { MOUNT_ALLOWLIST_PATH } from '../config.js';
import { recordRuntimeEvent } from '../db/runtime-events.js';
import { log } from '../log.js';

export interface AdditionalMount {
  hostPath: string;
  containerPath?: string;
  readonly?: boolean;
}

export interface MountAllowlist {
  allowedRoots: AllowedRoot[];
  blockedPatterns: string[];
}

export interface AllowedRoot {
  path: string;
  allowReadWrite: boolean;
  description?: string;
}

let allowlistCache: { path: string; mtimeMs: number; allowlist: MountAllowlist } | null = null;

const DEFAULT_BLOCKED_PATTERNS = [
  '.ssh',
  '.gnupg',
  '.gpg',
  '.aws',
  '.azure',
  '.gcloud',
  '.kube',
  '.docker',
  'credentials',
  '.env',
  '.netrc',
  '.npmrc',
  '.pypirc',
  'id_rsa',
  'id_ed25519',
  'private_key',
  '.secret',
];

export function loadMountAllowlist(): MountAllowlist | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(MOUNT_ALLOWLIST_PATH);
  } catch {
    log.warn(
      'Mount allowlist not found - additional mounts will be BLOCKED. Create the file to enable additional mounts.',
      { path: MOUNT_ALLOWLIST_PATH },
    );
    return null;
  }

  if (
    allowlistCache !== null &&
    allowlistCache.path === MOUNT_ALLOWLIST_PATH &&
    allowlistCache.mtimeMs === stat.mtimeMs
  ) {
    return allowlistCache.allowlist;
  }

  try {
    const content = fs.readFileSync(MOUNT_ALLOWLIST_PATH, 'utf-8');
    const raw = JSON.parse(content) as Record<string, unknown>;

    if (!Array.isArray(raw.allowedRoots)) {
      throw new Error('allowedRoots must be an array');
    }

    if (!Array.isArray(raw.blockedPatterns)) {
      throw new Error('blockedPatterns must be an array');
    }

    const allowedRoots = raw.allowedRoots.map((entry, index): AllowedRoot => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`allowedRoots[${index}] must be an object`);
      }
      const root = entry as Record<string, unknown>;
      if (typeof root.path !== 'string' || root.path.length === 0) {
        throw new Error(`allowedRoots[${index}].path must be a non-empty string`);
      }

      // setup/mounts.ts and /manage-mounts write `readOnly`; older hand-written
      // configs use `allowReadWrite`. Honor both, with the explicit legacy key
      // winning when both are present. No permission key defaults fail-safe RO.
      const allowReadWrite =
        typeof root.allowReadWrite === 'boolean'
          ? root.allowReadWrite
          : typeof root.readOnly === 'boolean'
            ? !root.readOnly
            : false;
      return {
        path: root.path,
        allowReadWrite,
        ...(typeof root.description === 'string' ? { description: root.description } : {}),
      };
    });

    if (!(raw.blockedPatterns as unknown[]).every((pattern) => typeof pattern === 'string')) {
      throw new Error('blockedPatterns entries must be strings');
    }

    const blockedPatterns = [...new Set([...DEFAULT_BLOCKED_PATTERNS, ...(raw.blockedPatterns as string[])])];
    const allowlist: MountAllowlist = { allowedRoots, blockedPatterns };

    allowlistCache = { path: MOUNT_ALLOWLIST_PATH, mtimeMs: stat.mtimeMs, allowlist };
    log.info('Mount allowlist loaded successfully', {
      path: MOUNT_ALLOWLIST_PATH,
      allowedRoots: allowlist.allowedRoots.length,
      blockedPatterns: allowlist.blockedPatterns.length,
    });

    return allowlist;
  } catch (err) {
    allowlistCache = null;
    log.error('Failed to load mount allowlist - additional mounts will be BLOCKED', {
      path: MOUNT_ALLOWLIST_PATH,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function expandPath(p: string): string {
  const homeDir = process.env.HOME || os.homedir();
  if (p.startsWith('~/')) {
    return path.join(homeDir, p.slice(2));
  }
  if (p === '~') {
    return homeDir;
  }
  return path.resolve(p);
}

function getRealPath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function matchesBlockedPattern(realPath: string, blockedPatterns: string[]): string | null {
  for (const pattern of blockedPatterns) {
    if (realPath.includes(pattern)) {
      return pattern;
    }
  }

  return null;
}

function findAllowedRoot(realPath: string, allowedRoots: AllowedRoot[]): AllowedRoot | null {
  for (const root of allowedRoots) {
    const expandedRoot = expandPath(root.path);
    const realRoot = getRealPath(expandedRoot);

    if (realRoot === null) {
      continue;
    }

    const relative = path.relative(realRoot, realPath);
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      return root;
    }
  }

  return null;
}

function isValidContainerPath(containerPath: string): boolean {
  if (containerPath.includes('..')) {
    return false;
  }

  if (containerPath.startsWith('/')) {
    return false;
  }

  if (!containerPath || containerPath.trim() === '') {
    return false;
  }

  if (containerPath.includes(':') || containerPath.includes(',')) {
    return false;
  }

  return true;
}

function isValidHostPathForMountArgs(realPath: string): boolean {
  return !realPath.includes(',');
}

export interface MountValidationResult {
  allowed: boolean;
  reason: string;
  realHostPath?: string;
  resolvedContainerPath?: string;
  effectiveReadonly?: boolean;
}

export function validateMount(mount: AdditionalMount): MountValidationResult {
  const allowlist = loadMountAllowlist();

  if (allowlist === null) {
    return {
      allowed: false,
      reason: `No mount allowlist configured at ${MOUNT_ALLOWLIST_PATH}`,
    };
  }

  const containerPath = mount.containerPath || path.basename(mount.hostPath);

  if (!isValidContainerPath(containerPath)) {
    return {
      allowed: false,
      reason: `Invalid container path: "${containerPath}" - must be relative, non-empty, and not contain ".."`,
    };
  }

  const expandedPath = expandPath(mount.hostPath);
  const realPath = getRealPath(expandedPath);

  if (realPath === null) {
    return {
      allowed: false,
      reason: `Host path does not exist: "${mount.hostPath}" (expanded: "${expandedPath}")`,
    };
  }

  if (!isValidHostPathForMountArgs(realPath)) {
    return {
      allowed: false,
      reason: `Host path contains a comma, which cannot be passed in a --mount option list: "${realPath}"`,
    };
  }

  const blockedMatch = matchesBlockedPattern(realPath, allowlist.blockedPatterns);
  if (blockedMatch !== null) {
    return {
      allowed: false,
      reason: `Path matches blocked pattern "${blockedMatch}": "${realPath}"`,
    };
  }

  const allowedRoot = findAllowedRoot(realPath, allowlist.allowedRoots);
  if (allowedRoot === null) {
    return {
      allowed: false,
      reason: `Path "${realPath}" is not under any allowed root. Allowed roots: ${allowlist.allowedRoots
        .map((r) => expandPath(r.path))
        .join(', ')}`,
    };
  }

  const requestedReadWrite = mount.readonly === false;
  let effectiveReadonly = true;

  if (requestedReadWrite) {
    if (!allowedRoot.allowReadWrite) {
      log.info('Mount forced to read-only - root does not allow read-write', {
        mount: mount.hostPath,
        root: allowedRoot.path,
      });
    } else {
      effectiveReadonly = false;
    }
  }

  return {
    allowed: true,
    reason: `Allowed under root "${allowedRoot.path}"${allowedRoot.description ? ` (${allowedRoot.description})` : ''}`,
    realHostPath: realPath,
    resolvedContainerPath: containerPath,
    effectiveReadonly,
  };
}

export function validateAdditionalMounts(
  mounts: AdditionalMount[],
  groupName: string,
): Array<{
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}> {
  const validatedMounts: Array<{
    hostPath: string;
    containerPath: string;
    readonly: boolean;
  }> = [];

  const claimedTargets = new Set<string>();

  for (const mount of mounts) {
    const result = validateMount(mount);

    if (result.allowed && claimedTargets.has(result.resolvedContainerPath!)) {
      log.warn('Additional mount REJECTED', {
        group: groupName,
        requestedPath: mount.hostPath,
        containerPath: result.resolvedContainerPath,
        reason: `Container path "/workspace/extra/${result.resolvedContainerPath}" is already claimed by an earlier mount`,
      });
      continue;
    }

    if (result.allowed) {
      claimedTargets.add(result.resolvedContainerPath!);
      validatedMounts.push({
        hostPath: result.realHostPath!,
        containerPath: `/workspace/extra/${result.resolvedContainerPath}`,
        readonly: result.effectiveReadonly!,
      });

      log.debug('Mount validated successfully', {
        group: groupName,
        hostPath: result.realHostPath,
        containerPath: result.resolvedContainerPath,
        readonly: result.effectiveReadonly,
        reason: result.reason,
      });
    } else {
      log.warn('Additional mount REJECTED', {
        group: groupName,
        requestedPath: mount.hostPath,
        containerPath: mount.containerPath,
        reason: result.reason,
      });
      recordRuntimeEvent({
        severity: 'error',
        summary: `Mount denied: ${mount.hostPath}`,
        agentGroupId: groupName,
        detail: {
          kind: 'security.mount-denied',
          requestedPath: mount.hostPath,
          containerPath: mount.containerPath ?? '',
          reason: result.reason ?? 'unknown',
        },
      });
    }
  }

  return validatedMounts;
}
