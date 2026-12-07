import { describe, expect, it } from 'vitest';

import { canCloseHostStores, type HostStoreCloseReadiness } from './store-close.js';

const clean: HostStoreCloseReadiness = {
  inboundStoppedCleanly: true,
  acceptedWorkStoppedCleanly: true,
  backgroundStoppedCleanly: true,
  containersStoppedCleanly: true,
  deliveryStoppedCleanly: true,
  channelsStoppedCleanly: true,
  hostListenersStoppedCleanly: true,
};

describe('canCloseHostStores', () => {
  it('allows database close only when every database user stopped cleanly', () => {
    expect(canCloseHostStores(clean)).toBe(true);

    for (const key of Object.keys(clean) as Array<keyof HostStoreCloseReadiness>) {
      expect(canCloseHostStores({ ...clean, [key]: false }), key).toBe(false);
    }
  });
});
