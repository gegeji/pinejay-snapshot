export interface HostStoreCloseReadiness {
  inboundStoppedCleanly: boolean;
  acceptedWorkStoppedCleanly: boolean;
  backgroundStoppedCleanly: boolean;
  containersStoppedCleanly: boolean;
  deliveryStoppedCleanly: boolean;
  channelsStoppedCleanly: boolean;
  hostListenersStoppedCleanly: boolean;
}

export function canCloseHostStores(state: HostStoreCloseReadiness): boolean {
  return (
    state.inboundStoppedCleanly &&
    state.acceptedWorkStoppedCleanly &&
    state.backgroundStoppedCleanly &&
    state.containersStoppedCleanly &&
    state.deliveryStoppedCleanly &&
    state.channelsStoppedCleanly &&
    state.hostListenersStoppedCleanly
  );
}
