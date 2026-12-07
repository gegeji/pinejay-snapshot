import type Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { markDigestWindowServed, markDigestWindowSuppressed } from '../feeds/digest-window-state.js';
import { log } from '../../shared/log.js';
import type { EmailConfig } from './config.js';
import { _testOnly_resetEmailMaintenance, runEmailMaintenance, takePendingEmailWork } from './sweep-maintenance.js';

vi.mock('../feeds/digest-window-state.js', () => ({
  _testOnly_clearDigestWindowState: vi.fn(),
  getEmailFetchStarts: (accounts: string[], startMs: number) =>
    new Map(accounts.map((account) => [account, new Date(startMs)])),
  isDigestWindowServed: () => false,
  isDigestWindowSuppressed: () => false,
  markDigestWindowServed: vi.fn(),
  markDigestWindowSuppressed: vi.fn(),
  recordEmailFetchCoverage: vi.fn(),
}));
vi.mock('./queries.js', () => ({
  selectPendingEmailStats: () => ({ count: 0, oldestReceivedAt: null }),
}));

describe('disabled email maintenance', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    _testOnly_resetEmailMaintenance();
    takePendingEmailWork();
  });

  function setup() {
    const config: EmailConfig = {
      accounts: [],
      urgent: { urgent_senders: [], urgent_keywords: [] },
      delivery: null,
    };
    const options = {
      now: new Date('2026-09-22T01:30:00Z'),
      timezone: 'Asia/Shanghai',
      digestJitterMinute: () => 0,
      loadConfig: () => config,
      getDb: vi.fn(() => ({}) as Database.Database),
      runFetchTask: vi.fn().mockResolvedValue({ inserted: 0, urgent: 0 }),
      runDigest: vi.fn().mockResolvedValue({ queued: 0 }),
      isDeliveryBound: () => true,
    };
    return { config, options };
  }

  it('does not warn or consume a window while disabled, and can enable during that window', async () => {
    const { config, options } = setup();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    runEmailMaintenance(options);
    await takePendingEmailWork()!();
    expect(options.getDb).not.toHaveBeenCalled();
    expect(options.runFetchTask).not.toHaveBeenCalled();
    expect(options.runDigest).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(markDigestWindowSuppressed).not.toHaveBeenCalled();
    expect(markDigestWindowServed).not.toHaveBeenCalled();

    config.delivery = { logical_channel: 'email-digest' };
    runEmailMaintenance(options);
    await takePendingEmailWork()!();
    expect(options.runDigest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ logicalChannelId: 'email-digest', windowKey: '2026-09-22T09' }),
    );
    expect(markDigestWindowServed).toHaveBeenCalledWith('2026-09-22T09');
    expect(options.runFetchTask).not.toHaveBeenCalled();
  });

  it('still reports missing delivery for configured accounts', async () => {
    const { config, options } = setup();
    config.accounts.push({ id: 'gmail', type: 'gmail', label: 'Gmail', credentialsDir: '/tmp/gmail' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    runEmailMaintenance(options);
    await takePendingEmailWork()!();
    expect(options.runFetchTask).toHaveBeenCalled();
    expect(options.runDigest).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('email digest skipped because delivery channel is not bound', {
      logicalChannelId: null,
      digestWindow: '2026-09-22T09',
    });
    expect(markDigestWindowSuppressed).toHaveBeenCalledWith('2026-09-22T09');
  });
});
