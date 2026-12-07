import { describe, expect, it } from 'vitest';

import { InboundStartupAdmission } from './startup-admission.js';

describe('InboundStartupAdmission', () => {
  it('holds inbound work until ready opens routing', async () => {
    const admission = new InboundStartupAdmission();
    const waiting = admission.waitUntilReadyOrStopped();

    await expect(Promise.race([waiting.then(() => 'released'), Promise.resolve('waiting')])).resolves.toBe('waiting');
    admission.openAfterReady();
    await expect(waiting).resolves.toBe(true);
  });

  it('releases startup callbacks without routing when shutdown wins', async () => {
    const admission = new InboundStartupAdmission();
    const waiting = admission.waitUntilReadyOrStopped();

    admission.stopForShutdown();
    await expect(waiting).resolves.toBe(false);
    await expect(admission.waitUntilReadyOrStopped()).resolves.toBe(false);
    expect(() => admission.openAfterReady()).toThrow('after shutdown');
  });
});
