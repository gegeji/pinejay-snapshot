import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { createNmemWebBoardRoute } from './board-route.js';
import { memoryPolicyCliResource } from './cli.js';
import { NmemPolicyWriteRouter } from './policy.js';

export const nmemWebHostExtension = defineHostExtension({
  id: 'nmem-web',
  setup(api) {
    const policyWriteRouter = new NmemPolicyWriteRouter();
    api.registerBoardRoute(createNmemWebBoardRoute(api.settings, policyWriteRouter));
    api.registerCliResource(memoryPolicyCliResource(policyWriteRouter, api.settings));
  },
});
