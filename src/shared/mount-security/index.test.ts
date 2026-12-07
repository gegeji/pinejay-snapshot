import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({ allowlistPath: '' }));

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../config.js');
  return {
    ...actual,
    get MOUNT_ALLOWLIST_PATH() {
      return mockState.allowlistPath;
    },
  };
});

vi.mock('../log.js', () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../db/runtime-events.js', () => ({ recordRuntimeEvent: vi.fn() }));

import { loadMountAllowlist, validateAdditionalMounts, validateMount } from './index.js';

let tempDir: string;
let configFile: string;
let projectsDir: string;
let repoDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-mount-security-'));
  configFile = path.join(tempDir, 'mount-allowlist.json');
  projectsDir = path.join(tempDir, 'projects');
  repoDir = path.join(projectsDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  mockState.allowlistPath = configFile;
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function writeAllowlist(value: unknown): void {
  fs.writeFileSync(configFile, `${JSON.stringify(value, null, 2)}\n`);
}

function makeDir(...segments: string[]): string {
  const dir = path.join(projectsDir, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe('loadMountAllowlist', () => {
  it("translates setup's readOnly:false into a read-write grant", () => {
    writeAllowlist({
      allowedRoots: [{ path: projectsDir, readOnly: false }],
      blockedPatterns: [],
      nonMainReadOnly: true,
    });

    expect(loadMountAllowlist()?.allowedRoots[0]?.allowReadWrite).toBe(true);
    expect(validateMount({ hostPath: repoDir, readonly: false })).toMatchObject({
      allowed: true,
      effectiveReadonly: false,
    });
  });

  it('keeps readOnly:true as a read-only grant', () => {
    writeAllowlist({ allowedRoots: [{ path: projectsDir, readOnly: true }], blockedPatterns: [] });

    expect(loadMountAllowlist()?.allowedRoots[0]?.allowReadWrite).toBe(false);
    expect(validateMount({ hostPath: repoDir, readonly: false })).toMatchObject({
      allowed: true,
      effectiveReadonly: true,
    });
  });

  it('preserves the legacy allowReadWrite key when both spellings exist', () => {
    writeAllowlist({
      allowedRoots: [{ path: projectsDir, allowReadWrite: false, readOnly: false }],
      blockedPatterns: [],
    });

    expect(loadMountAllowlist()?.allowedRoots[0]?.allowReadWrite).toBe(false);
  });

  it('recovers immediately after an invalid file is repaired', () => {
    fs.writeFileSync(configFile, 'not valid json {');
    expect(loadMountAllowlist()).toBeNull();

    writeAllowlist({ allowedRoots: [{ path: projectsDir, readOnly: false }], blockedPatterns: [] });
    expect(loadMountAllowlist()?.allowedRoots).toHaveLength(1);
  });

  it('does not cache a missing file', () => {
    expect(loadMountAllowlist()).toBeNull();
    writeAllowlist({ allowedRoots: [{ path: projectsDir, readOnly: false }], blockedPatterns: [] });
    expect(loadMountAllowlist()?.allowedRoots).toHaveLength(1);
  });
});

describe('validateMount', () => {
  beforeEach(() => {
    writeAllowlist({ allowedRoots: [{ path: projectsDir, readOnly: false }], blockedPatterns: [] });
  });

  it('accepts a plain read-write mount under an allowed root', () => {
    const result = validateMount({ hostPath: makeDir('kb'), containerPath: 'kb', readonly: false });
    expect(result).toMatchObject({ allowed: true, resolvedContainerPath: 'kb', effectiveReadonly: false });
  });

  it('rejects a container path carrying a --mount option delimiter', () => {
    const result = validateMount({ hostPath: makeDir('kb'), containerPath: 'kb,readonly', readonly: false });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('Invalid container path');
  });

  it('rejects a host path with a comma instead of truncating the source option', () => {
    const result = validateMount({ hostPath: makeDir('notes,drafts'), containerPath: 'notes' });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('comma');
  });

  it('rejects traversal, absolute, and colon-bearing container paths', () => {
    const hostPath = makeDir('kb');
    expect(validateMount({ hostPath, containerPath: '../escape' }).allowed).toBe(false);
    expect(validateMount({ hostPath, containerPath: '/etc' }).allowed).toBe(false);
    expect(validateMount({ hostPath, containerPath: 'kb:rw' }).allowed).toBe(false);
  });

  it('refuses a path outside every allowed root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mount-outside-'));
    try {
      expect(validateMount({ hostPath: outside }).allowed).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('validateAdditionalMounts', () => {
  beforeEach(() => {
    writeAllowlist({ allowedRoots: [{ path: projectsDir, readOnly: false }], blockedPatterns: [] });
  });

  it('drops a second mount that resolves to a target another mount already claimed', () => {
    const first = makeDir('a', 'docs');
    const second = makeDir('b', 'docs');
    const mounts = validateAdditionalMounts([{ hostPath: first }, { hostPath: second }], 'test-group');
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).toMatchObject({ hostPath: fs.realpathSync(first), containerPath: '/workspace/extra/docs' });
  });

  it('keeps distinct targets', () => {
    const mounts = validateAdditionalMounts(
      [{ hostPath: makeDir('alpha') }, { hostPath: makeDir('beta') }],
      'test-group',
    );
    expect(mounts.map((mount) => mount.containerPath)).toEqual(['/workspace/extra/alpha', '/workspace/extra/beta']);
  });
});
