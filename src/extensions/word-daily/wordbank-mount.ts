import fs from 'fs';
import path from 'path';

import type { ContainerConfigContribution, ContainerMountContribution } from '../../shared/contracts/host-service.js';

export const WORDBANK_CONTAINER_PATH = '/workspace/extra/kb/language/wordbank';

function resolveRealHostPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function innermostMount(mounts: readonly ContainerMountContribution[]): ContainerMountContribution | null {
  let best: ContainerMountContribution | null = null;
  for (const m of mounts) {
    const holds =
      m.containerPath === WORDBANK_CONTAINER_PATH || WORDBANK_CONTAINER_PATH.startsWith(m.containerPath + '/');
    if (holds && (!best || m.containerPath.length >= best.containerPath.length)) best = m;
  }
  return best;
}

function needsWordbankMount(mounts: readonly ContainerMountContribution[], wordbankHostPath: string): boolean {
  const inner = innermostMount(mounts);
  if (!inner) return true;
  if (inner.containerPath === WORDBANK_CONTAINER_PATH) {
    if (inner.readonly) return false;
    throw new Error(
      `A writable mount at ${WORDBANK_CONTAINER_PATH} would let the agent write the wordbank past the Host; make it read-only or remove it`,
    );
  }
  if (!inner.readonly) return true;
  const rel = WORDBANK_CONTAINER_PATH.slice(inner.containerPath.length).replace(/^\/+/, '');
  return resolveRealHostPath(path.join(inner.hostPath, rel)) !== resolveRealHostPath(wordbankHostPath);
}

export function createWordbankContainerConfig(wordbankPath: () => string): ContainerConfigContribution {
  return {
    name: 'wordbank',
    mounts: ({ sharedDataAllowed, mounts }) => {
      const hostPath = wordbankPath();
      if (!sharedDataAllowed || !hostPath || !needsWordbankMount(mounts, hostPath)) return [];
      fs.mkdirSync(hostPath, { recursive: true });
      return [{ hostPath, containerPath: WORDBANK_CONTAINER_PATH, readonly: true }];
    },
  };
}
