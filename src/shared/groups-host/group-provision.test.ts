import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { closeDb } from '../db/connection.js';
import { getAgentGroup } from '../db/agent-groups.js';
import { getGroupConfig } from './group-config.js';
import { provisionAgentGroup } from './group-provision.js';
import { initGroupFilesystem } from './group-init.js';
import type { AgentGroup } from '../types.js';
import { initMigratedTestDb } from '../db/__tests__/migrated-test-db.js';

vi.mock('./group-init.js', () => ({ initGroupFilesystem: vi.fn() }));

const GROUP: AgentGroup = {
  id: 'ag1',
  name: 'Helper',
  folder: 'helper',
  created_at: '2026-07-02T00:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  initMigratedTestDb();
});

afterEach(() => closeDb());

describe('provisionAgentGroup', () => {
  it('writes the first configuration revision with the primary route and effort', () => {
    provisionAgentGroup(GROUP, { instructions: 'be kind', channel: 'codex-oauth', model: 'gpt-test', effort: 'high' });

    expect(getAgentGroup('ag1')).toBeDefined();
    expect(initGroupFilesystem).toHaveBeenCalledWith(GROUP, { instructions: 'be kind' });
    expect(getGroupConfig('ag1')).toMatchObject({
      runtimeRoutes: { defaultRoute: 'primary', routes: { primary: { channel: 'codex-oauth', model: 'gpt-test' } } },
      effort: 'high',
    });
  });

  it('materializes an explicit Codex route for the a2a path', () => {
    provisionAgentGroup(GROUP, { instructions: 'x', model: 'gpt-test' });

    expect(getAgentGroup('ag1')).toBeDefined();
    expect(initGroupFilesystem).toHaveBeenCalledWith(GROUP, { instructions: 'x' });
    expect(getGroupConfig('ag1')!.runtimeRoutes!.routes.primary.channel).toBe('codex-oauth');
  });

  it('passes no opts to initGroupFilesystem when there are no instructions', () => {
    provisionAgentGroup(GROUP, { channel: 'claude-oauth', model: 'claude-test' });
    expect(initGroupFilesystem).toHaveBeenCalledWith(GROUP, undefined);
    expect(getGroupConfig('ag1')!.runtimeRoutes!.routes.primary.channel).toBe('claude-oauth');
  });
});
