import type { SweepPhaseContribution } from '../../shared/contracts/sweep-extension.js';

import { isRehearsalMode } from '../../shared/runtime/rehearsal-mode.js';

import { exportSessionToNmem } from './nmem-export.js';

export const nmemSweepPhaseContribution: SweepPhaseContribution = {
  componentId: 'nmem',
  phases: [
    {
      id: 'nmem-chat-export',
      point: 'before-wake',
      mode: 'background',
      start: (ctx) =>
        ctx.outDb && !isRehearsalMode() ? exportSessionToNmem(ctx.session, ctx.inDb, ctx.outDb) : undefined,
    },
  ],
};
