import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GROUPS_DIR = path.join(os.tmpdir(), `nanoclaw-test-compose-tools-${process.pid}`, 'groups');

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, GROUPS_DIR };
});

const { createAgentGroup } = await import('../db/agent-groups.js');
const { closeDb, initTestDb } = await import('../db/connection.js');
const { runMigrations } = await import('../db/migrations/index.js');
const { seedGroupConfig } = await import('./group-config-test-support.js');
const { composeGroupClaudeMd } = await import('./claude-md-compose.js');

const GROUP = { id: 'grp_tools', name: 'Tools', folder: 'grp_tools', created_at: '2026-11-20T00:00:00.000Z' };

beforeEach(() => {
  runMigrations(initTestDb());
  createAgentGroup(GROUP);
});

afterEach(() => {
  closeDb();
  fs.rmSync(path.dirname(GROUPS_DIR), { recursive: true, force: true });
});

describe('composeGroupClaudeMd — tool allowlist', () => {
  it('lists only the guides of modules whose tools the stored allowlist keeps', () => {
    seedGroupConfig(GROUP.id, { mcpTools: ['send_message'] });
    composeGroupClaudeMd(GROUP);

    const fragments = fs.readdirSync(path.join(GROUPS_DIR, GROUP.folder, '.claude-fragments'));
    expect(fs.existsSync(path.join(GROUPS_DIR, GROUP.folder, 'container.json'))).toBe(false);
    expect(fragments).toContain('module-core.md');
    expect(fragments).not.toContain('module-scheduling.md');
  });

  it('keeps every guide when the stored configuration has no allowlist', () => {
    seedGroupConfig(GROUP.id, { effort: 'high' });
    composeGroupClaudeMd(GROUP);

    const fragments = fs.readdirSync(path.join(GROUPS_DIR, GROUP.folder, '.claude-fragments'));
    expect(fragments).toContain('module-scheduling.md');
  });
});
