import { describe, expect, it, vi } from 'vitest';

import { HostResourceRunner } from './runner.js';

describe('HostResourceRunner', () => {
  it('records a stop only after start succeeds and cleans up in reverse order', async () => {
    const calls: string[] = [];
    const runner = new HostResourceRunner(() => {});

    await runner.start(
      'credential proxy',
      async () => {
        calls.push('start proxy');
        return 'proxy';
      },
      async () => {
        calls.push('stop proxy');
      },
    );
    await runner.start(
      'realtime uplink',
      () => {
        calls.push('start realtime');
        return 'realtime';
      },
      () => {
        calls.push('stop realtime');
      },
    );

    await runner.cleanup();

    expect(calls).toEqual(['start proxy', 'start realtime', 'stop realtime', 'stop proxy']);
  });

  it('does not record a stop when start fails', async () => {
    const stop = vi.fn();
    const runner = new HostResourceRunner(() => {});

    await expect(
      runner.start(
        'failed listener',
        async () => {
          throw new Error('bind failed');
        },
        stop,
      ),
    ).rejects.toThrow('bind failed');
    await runner.cleanup();

    expect(stop).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2, 3])('rolls back only the resources started before failure position %i', async (failAt) => {
    const names = ['credential proxy', 'realtime uplink', 'Chronicle endpoint'];
    const stopped: string[] = [];
    const runner = new HostResourceRunner(() => {});

    const startup = async () => {
      for (const [index, name] of names.entries()) {
        await runner.start(
          name,
          async () => {
            if (index === failAt) throw new Error(`failed at ${name}`);
            return name;
          },
          (handle) => {
            stopped.push(handle);
          },
        );
      }
      if (failAt === names.length) throw new Error('failed after critical listeners');
    };

    await expect(startup()).rejects.toThrow('failed');
    await runner.cleanup();

    expect(stopped).toEqual(names.slice(0, failAt).reverse());
    expect(new Set(stopped).size).toBe(stopped.length);
  });

  it('continues reverse cleanup after a stop fails', async () => {
    const calls: string[] = [];
    const report = vi.fn();
    const runner = new HostResourceRunner(report);
    await runner.start(
      'first',
      () => 'first',
      () => {
        calls.push('stop first');
      },
    );
    await runner.start(
      'second',
      () => 'second',
      () => {
        calls.push('stop second');
        throw new Error('second stop failed');
      },
    );
    await runner.start(
      'third',
      () => 'third',
      () => {
        calls.push('stop third');
      },
    );

    const failures = await runner.cleanup();

    expect(calls).toEqual(['stop third', 'stop second', 'stop first']);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ name: 'second' });
    expect(report).toHaveBeenCalledOnce();
  });

  it('continues cleanup when the stop-failure reporter also throws', async () => {
    const stopped: string[] = [];
    const runner = new HostResourceRunner(() => {
      throw new Error('log sink failed');
    });
    await runner.start(
      'first',
      () => 'first',
      () => {
        stopped.push('first');
      },
    );
    await runner.start(
      'second',
      () => 'second',
      () => {
        stopped.push('second');
        throw new Error('stop failed');
      },
    );

    const failures = await runner.cleanup();

    expect(stopped).toEqual(['second', 'first']);
    expect(failures).toHaveLength(1);
  });

  it('does not wait for an asynchronous reporter and consumes its later rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => {
      unhandled.push(error);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectReporter!: (error: Error) => void;
      const reporterPending = new Promise<void>((_resolve, reject) => {
        rejectReporter = reject;
      });
      const runner = new HostResourceRunner(() => reporterPending);
      await runner.start(
        'listener',
        () => 'listener',
        () => Promise.reject(new Error('stop failed')),
      );

      const cleanup = runner.cleanup();
      const outcome = await Promise.race([
        cleanup.then(() => 'cleaned'),
        new Promise<string>((resolve) => setTimeout(() => resolve('waited for reporter'), 100)),
      ]);
      expect(outcome).toBe('cleaned');
      rejectReporter(new Error('async log sink failed'));
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(cleanup).resolves.toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('times out a hanging stop and continues with earlier resources', async () => {
    const stopped: string[] = [];
    const runner = new HostResourceRunner(() => {}, { stopTimeoutMs: 20 });
    await runner.start(
      'first',
      () => 'first',
      () => {
        stopped.push('first');
      },
    );
    await runner.start(
      'hanging',
      () => 'hanging',
      () => new Promise<void>(() => {}),
    );

    const failures = await runner.cleanup();

    expect(stopped).toEqual(['first']);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.name).toBe('hanging');
    expect(failures[0]?.error).toMatchObject({ message: 'Timed out after 20 ms' });
  });

  it('stops every background worker before waiting for a later worker to finish', async () => {
    const runner = new HostResourceRunner(() => undefined, { stopTimeoutMs: 1_000 });
    const stopped: string[] = [];
    let releaseLater!: () => void;
    const laterStop = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });

    await runner.start(
      'earlier timer',
      () => undefined,
      () => {
        stopped.push('earlier timer');
      },
    );
    await runner.start(
      'later blocked worker',
      () => undefined,
      () => {
        stopped.push('later blocked worker');
        return laterStop;
      },
    );

    const cleanup = runner.stopAllThenWait();
    expect(stopped).toEqual(['later blocked worker', 'earlier timer']);

    let finished = false;
    void cleanup.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);

    releaseLater();
    await cleanup;
    expect(finished).toBe(true);
  });

  it('stops existing background workers while an in-flight start is still acquiring its handle', async () => {
    const runner = new HostResourceRunner(() => undefined);
    const stopped: string[] = [];
    let finishStarting!: () => void;
    const acquiring = new Promise<void>((resolve) => {
      finishStarting = resolve;
    });

    await runner.start(
      'already running',
      () => undefined,
      () => {
        stopped.push('already running');
      },
    );
    const lateStart = runner.start(
      'still starting',
      async () => {
        await acquiring;
      },
      () => {
        stopped.push('still starting');
      },
    );
    const lateStartRejected = expect(lateStart).rejects.toThrow(/finished starting after shutdown/);

    const cleanup = runner.stopAllThenWait();
    expect(stopped).toEqual(['already running']);

    finishStarting();
    await lateStartRejected;
    await cleanup;
    expect(stopped).toEqual(['already running', 'still starting']);
  });

  it('lets an outer total timeout release shutdown when a pending start never resolves', async () => {
    vi.useFakeTimers();
    try {
      const runner = new HostResourceRunner(() => undefined);
      void runner.start(
        'never finishes starting',
        () => new Promise<void>(() => {}),
        () => undefined,
      );
      const cleanup = runner.stopAllThenWait();
      const bounded = Promise.race([
        cleanup.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 15)),
      ]);

      await vi.advanceTimersByTimeAsync(15);
      await expect(bounded).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one cleanup pass across concurrent and repeated callers', async () => {
    let releaseStop!: () => void;
    const stopPending = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const stop = vi.fn(() => stopPending);
    const runner = new HostResourceRunner(() => {});
    await runner.start('listener', () => 'listener', stop);

    const first = runner.cleanup();
    const concurrent = runner.cleanup();
    expect(concurrent).toBe(first);
    releaseStop();
    await Promise.all([first, concurrent]);
    const completed = runner.cleanup();

    expect(completed).toBe(first);
    await completed;
    expect(stop).toHaveBeenCalledOnce();
  });

  it('waits for an in-flight start and then stops its acquired handle', async () => {
    let finishStart!: (handle: string) => void;
    const startPending = new Promise<string>((resolve) => {
      finishStart = resolve;
    });
    const stop = vi.fn();
    const runner = new HostResourceRunner(() => {});
    const starting = runner.start('late listener', () => startPending, stop);

    const cleanup = runner.cleanup();
    let cleanupFinished = false;
    void cleanup.then(() => {
      cleanupFinished = true;
    });
    await Promise.resolve();
    expect(cleanupFinished).toBe(false);
    finishStart('late handle');

    await expect(starting).rejects.toThrow('finished starting after shutdown was requested');
    await cleanup;
    expect(stop).toHaveBeenCalledExactlyOnceWith('late handle');
  });

  it.each(['Runtime Board', 'Widget server'])(
    'waits for a signal-during-bind %s handle, closes it, and reports a late close failure',
    async (name) => {
      let finishBind!: (handle: { close: () => Promise<void> }) => void;
      const binding = new Promise<{ close: () => Promise<void> }>((resolve) => {
        finishBind = resolve;
      });
      const closeError = new Error(`${name} close failed`);
      const close = vi.fn(() => Promise.reject(closeError));
      const runner = new HostResourceRunner(() => undefined);
      const starting = runner.start(
        name,
        () => binding,
        (handle) => handle.close(),
      );

      runner.stopAcceptingStarts();
      const cleanup = runner.cleanup();
      let cleanupFinished = false;
      void cleanup.then(() => {
        cleanupFinished = true;
      });
      await Promise.resolve();
      expect(cleanupFinished).toBe(false);

      finishBind({ close });
      await expect(starting).rejects.toThrow('finished starting after shutdown was requested');
      await expect(cleanup).resolves.toEqual([{ name, error: closeError }]);
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it('closes startup admission before cleanup reaches the listener stop phase', async () => {
    let finishStart!: (handle: string) => void;
    const startPending = new Promise<string>((resolve) => {
      finishStart = resolve;
    });
    const stop = vi.fn();
    const nextStart = vi.fn(() => 'next');
    const runner = new HostResourceRunner(() => {});
    const starting = runner.start('binding listener', () => startPending, stop);

    runner.stopAcceptingStarts();
    finishStart('bound handle');

    await expect(starting).rejects.toThrow('finished starting after shutdown was requested');
    await expect(runner.start('next listener', nextStart, () => {})).rejects.toThrow('shutdown was requested');
    expect(nextStart).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    await runner.cleanup();
    expect(stop).toHaveBeenCalledExactlyOnceWith('bound handle');
  });

  it('rejects a new start after cleanup begins without calling its start function', async () => {
    const start = vi.fn(() => 'late');
    const runner = new HostResourceRunner(() => {});
    await runner.cleanup();

    await expect(runner.start('too late', start, () => {})).rejects.toThrow('shutdown was requested');
    expect(start).not.toHaveBeenCalled();
  });
});
