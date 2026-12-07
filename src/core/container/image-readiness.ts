import { execFileSync } from 'child_process';

import { CONTAINER_IMAGE } from '../../shared/config.js';
import { getAllAgentGroupImageTags } from '../../shared/db/agent-group-images.js';
import { getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import { CONTAINER_RUNTIME_BIN } from './container-runtime.js';

export function containerImageExists(image: string): boolean {
  try {
    execFileSync(CONTAINER_RUNTIME_BIN, ['image', 'inspect', image], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch (error) {
    const failure = error as { stderr?: Buffer | string; message?: string };
    const detail = `${failure.stderr ?? ''}\n${failure.message ?? ''}`;
    if (/no such image|image[^\n]*not found|notFound[^\n]*image/i.test(detail)) return false;
    throw error;
  }
}

export async function ensureAgentImagesReady(rebuild: (agentGroupId: string) => Promise<void>): Promise<void> {
  const missing = (image: string, repairCommand: string, agentGroupId?: string): void => {
    recordRuntimeEvent({
      severity: 'error',
      agentGroupId,
      summary: `容器镜像缺失：${image}；修复：${repairCommand}`,
      detail: { kind: 'container.image-missing', image, runtime: CONTAINER_RUNTIME_BIN, repairCommand },
    });
  };
  if (!containerImageExists(CONTAINER_IMAGE)) {
    const repairCommand = 'bash container/build.sh';
    missing(CONTAINER_IMAGE, repairCommand);
    throw new Error(
      `Required base image ${CONTAINER_IMAGE} is missing. Build it with ${repairCommand} before starting Host (CONTAINER_IMAGE must match the built tag).`,
    );
  }
  const activeGroups = new Set(
    getAllAgentGroups()
      .filter((group) => !group.archived_at)
      .map((group) => group.id),
  );
  for (const config of getAllAgentGroupImageTags()) {
    if (!activeGroups.has(config.agent_group_id)) continue;
    if (!config.image_tag || config.image_tag === CONTAINER_IMAGE || containerImageExists(config.image_tag)) continue;
    missing(config.image_tag, 'bash start.sh', config.agent_group_id);
    await rebuild(config.agent_group_id);
    if (!containerImageExists(config.image_tag)) {
      throw new Error(`Rebuild did not restore required image ${config.image_tag} for ${config.agent_group_id}`);
    }
  }
}
