import { describe, expect, it, vi } from 'vitest';

import { HostResourceRunner } from './runner.js';
import { HostShutdownOnce } from './shutdown-once.js';

describe('HostShutdownOnce', () => {
  it('starts background stops synchronously in admission and awaits the same cleanup in the shutdown body', async () => {
    const stop = vi.fn();
    const runner = new HostResourceRunner(() => {});
    await runner.start('periodic worker', () => undefined, stop);
    let backgroundStop: ReturnType<HostResourceRunner['stopAllThenWait']> | undefined;
    const shutdown = new HostShutdownOnce(() => {
      backgroundStop ??= runner.stopAllThenWait();
    });
    const shutdownBody = vi.fn(async () => {
      await backgroundStop;
    });

    expect(shutdown.isRequested()).toBe(false);
    const requested = shutdown.request(shutdownBody);
    expect(shutdown.isRequested()).toBe(true);

    expect(stop).toHaveBeenCalledOnce();
    expect(shutdownBody).not.toHaveBeenCalled();
    await requested;
    expect(shutdownBody).toHaveBeenCalledOnce();

    const repeated = shutdown.request(shutdownBody);
    expect(repeated).toBe(requested);
    expect(stop).toHaveBeenCalledOnce();
  });

  it('owns shutdown even when admission cleanup itself throws', async () => {
    const shutdownBody = vi.fn(async () => undefined);
    const shutdown = new HostShutdownOnce(() => {
      throw new Error('admission cleanup failed');
    });

    expect(() => shutdown.request(shutdownBody)).toThrow('admission cleanup failed');
    expect(shutdown.isRequested()).toBe(false);
    expect(shutdownBody).not.toHaveBeenCalled();
  });

  it('keeps a signal as owner when an in-flight bind later rejects into startup failure', async () => {
    let finishStart!: (handle: string) => void;
    let releaseOldShutdownStep!: () => void;
    const startPending = new Promise<string>((resolve) => {
      finishStart = resolve;
    });
    const oldShutdownStep = new Promise<void>((resolve) => {
      releaseOldShutdownStep = resolve;
    });
    const exits: number[] = [];
    const stop = vi.fn();
    const runner = new HostResourceRunner(() => {});
    const shutdown = new HostShutdownOnce(() => runner.stopAcceptingStarts());
    const starting = runner.start('binding listener', () => startPending, stop);

    const signalWork = vi.fn(async () => {
      await oldShutdownStep;
      await runner.cleanup();
      exits.push(0);
    });
    const signalRequest = shutdown.request(signalWork);
    finishStart('late handle');
    await expect(starting).rejects.toThrow('finished starting after shutdown was requested');

    const startupFailureWork = vi.fn(async () => {
      await runner.cleanup();
      exits.push(1);
    });
    const startupFailureRequest = shutdown.request(startupFailureWork);
    expect(startupFailureRequest).toBe(signalRequest);
    expect(startupFailureWork).not.toHaveBeenCalled();

    releaseOldShutdownStep();
    await signalRequest;
    const completedRequest = shutdown.request(startupFailureWork);
    expect(completedRequest).toBe(signalRequest);
    await completedRequest;
    expect(signalWork).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledExactlyOnceWith('late handle');
    expect(exits).toEqual([0]);
  });

  it('keeps startup failure as owner when both signals arrive during cleanup', async () => {
    let releaseStop!: () => void;
    const stopPending = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const runner = new HostResourceRunner(() => {});
    await runner.start(
      'listener',
      () => 'listener',
      () => stopPending,
    );
    const shutdown = new HostShutdownOnce(() => runner.stopAcceptingStarts());
    const exits: number[] = [];

    const startupFailureWork = vi.fn(async () => {
      await runner.cleanup();
      exits.push(1);
    });
    const startupFailureRequest = shutdown.request(startupFailureWork);
    const signalWork = vi.fn(async () => {
      exits.push(0);
    });
    const sigtermRequest = shutdown.request(signalWork);
    const sigintRequest = shutdown.request(signalWork);

    expect(sigtermRequest).toBe(startupFailureRequest);
    expect(sigintRequest).toBe(startupFailureRequest);
    releaseStop();
    await Promise.all([startupFailureRequest, sigtermRequest, sigintRequest]);
    expect(startupFailureWork).toHaveBeenCalledOnce();
    expect(signalWork).not.toHaveBeenCalled();
    expect(exits).toEqual([1]);
  });
});
