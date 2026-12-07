import { afterEach, expect, it, vi } from 'vitest';
import { seedGroupConfig } from '../../shared/groups-host/group-config-test-support.js';
import { closeDb } from '../../shared/db/index.js';
import { getGroupConfig } from '../../shared/groups-host/group-config.js';
import type { HostExtensionAPI } from '../../shared/contracts/host-extension.js';
import { bootstrapInspectionGroup } from './inspection-runner.js';
import { INSPECTION_GROUP } from './inspection-source.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';
afterEach(() => closeDb());
it('bootstraps an executable explicit route with no business tools, and repairs an interrupted or widened configuration', () => {
  initMigratedTestDb();
  const initGroupFolder = vi.fn();
  const settings = { get: (key: string) => (key === 'CODEX_MODEL' ? 'synthetic-model' : undefined) };
  const api = { agent: { initGroupFolder }, settings } as unknown as HostExtensionAPI;
  bootstrapInspectionGroup(api);
  const config = getGroupConfig(INSPECTION_GROUP)!;
  expect(config).toMatchObject({
    skills: [],
    mcpTools: [],
    mcpServers: {},
    additionalMounts: [],
    runtimeRoutes: {
      defaultRoute: 'primary',
      routes: { primary: { channel: 'codex-oauth', model: 'synthetic-model' } },
    },
  });
  expect(getGroupConfig(INSPECTION_GROUP)?.cliScope).toBe('disabled');
  seedGroupConfig(INSPECTION_GROUP, { mcpTools: null, skills: 'all', cliScope: 'global' });
  bootstrapInspectionGroup(api);
  expect(getGroupConfig(INSPECTION_GROUP)!).toMatchObject({
    skills: [],
    mcpTools: [],
    runtimeRoutes: { defaultRoute: 'primary' },
  });
  expect(getGroupConfig(INSPECTION_GROUP)?.cliScope).toBe('disabled');
  expect(initGroupFolder).toHaveBeenCalledTimes(2);
});
it('adds a work-review route on the terra model by default and follows the review model setting', () => {
  initMigratedTestDb();
  const values: Record<string, string> = { CODEX_MODEL: 'synthetic-model' };
  const api = {
    agent: { initGroupFolder: vi.fn() },
    settings: { get: (key: string) => values[key] },
  } as unknown as HostExtensionAPI;
  const routes = () => getGroupConfig(INSPECTION_GROUP)!.runtimeRoutes;
  bootstrapInspectionGroup(api);
  expect(routes()).toEqual({
    defaultRoute: 'primary',
    routes: {
      primary: { channel: 'codex-oauth', model: 'synthetic-model' },
      'work-review': { channel: 'codex-oauth', model: 'gpt-5.6-terra' },
    },
  });
  values.PINEJAY_WORK_REVIEW_MODEL = 'synthetic-review-model';
  bootstrapInspectionGroup(api);
  expect(routes()?.routes['work-review']).toMatchObject({ model: 'synthetic-review-model' });
  expect(routes()?.routes.primary).toMatchObject({ model: 'synthetic-model' });
});
