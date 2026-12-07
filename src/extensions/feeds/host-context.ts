import path from 'node:path';

import type { HostExtensionSettings } from '../../shared/contracts/host-extension.js';
import { extensionSlot, type HostInstall } from '../../shared/contracts/host-install.js';

export interface FeedsHostContext {
  readonly install: HostInstall;
  readonly settings: HostExtensionSettings;
}

export const feedsHost = extensionSlot<FeedsHostContext>('feeds');

type FeedsPeer = 'email' | 'feedback';
let peerEnabled: (id: FeedsPeer) => boolean = () => true;

export function installFeedsPeers(enabled: (id: FeedsPeer) => boolean): void {
  peerEnabled = enabled;
}

export function feedsPeerEnabled(id: FeedsPeer): boolean {
  return peerEnabled(id);
}

export function feedDbPath(install: HostInstall): string {
  return path.resolve(install.dataDir, 'feed.db');
}
