import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultEnvFile } from './env.js';
import { computeConfigHash } from './storage/roots-config.js';
import { _testOnly_setRehearsalRoots } from './runtime/rehearsal-mode.js';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  _testOnly_setRehearsalRoots(null);
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('credential file authority', () => {
  it.each([false, true])(
    'uses declared installation configuration even if credentials are absent (rehearsal=%s)',
    (rehearsal) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-roots-'));
      roots.push(home);
      _testOnly_setRehearsalRoots(null);
      vi.stubEnv('NANOCLAW_CONFIG_ROOT', undefined);
      const configRoot = rehearsal
        ? path.join(home, '.nanoclaw-rehearsal/config')
        : path.join(home, '.nanoclaw/config');
      const declaration = {
        formatVersion: 1,
        installId: 'test',
        codeRoot: process.cwd(),
        configRoot,
        stateRoot: path.join(home, 'state'),
        workspaceRoot: path.join(home, 'workspaces'),
        cacheRoot: path.join(home, 'cache'),
        ...(rehearsal ? { mode: 'rehearsal' as const } : {}),
      };
      const directory = path.join(home, '.config/nanoclaw');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(
        path.join(directory, 'storage-roots.json'),
        JSON.stringify({ ...declaration, configHash: computeConfigHash(declaration) }),
      );
      expect(defaultEnvFile(home)).toBe(path.join(configRoot, 'credentials.env'));
    },
  );
});
