import path from 'node:path';

import type { SidecarSpec } from '../../core/container/sidecar-container.js';

export const AGENTLY_CONTAINER_DIR = '/home/node/.local/share/agently-cli';

export function agentlyHostDir(dataDir: string): string {
  return path.join(dataDir, 'agently-cli');
}

export function agentlySidecarSpec(hostDir: string, args: readonly string[]): SidecarSpec {
  return {
    entrypoint: 'agently-cli',
    args,
    mounts: [{ hostPath: hostDir, containerPath: AGENTLY_CONTAINER_DIR, readonly: false }],
    env: { AGENTLY_CLI_CONFIG_DIR: AGENTLY_CONTAINER_DIR, AGENTLY_CLI_NO_UPDATE_NOTIFIER: '1' },
  };
}
