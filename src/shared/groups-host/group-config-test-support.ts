import { randomUUID } from 'node:crypto';

import { getCurrentGroupConfigRevisionId } from './config-revisions.js';
import { saveGroupConfig, type GroupConfigPatch } from './group-config-save.js';
import type { RuntimeRoutesConfig } from './runtime-routes.js';

export function seedGroupConfig(agentGroupId: string, patch: GroupConfigPatch): void {
  saveGroupConfig({
    agentGroupId,
    patch,
    actor: 'test',
    source: 'test',
    reason: 'test fixture',
    operationId: `test:${agentGroupId}:${randomUUID()}`,
    expectedRevisionId: getCurrentGroupConfigRevisionId(agentGroupId),
  });
}

export function primaryRoute(
  channel: RuntimeRoutesConfig['routes'][string]['channel'],
  model: string,
): RuntimeRoutesConfig {
  return { defaultRoute: 'primary', routes: { primary: { channel, model } } };
}
