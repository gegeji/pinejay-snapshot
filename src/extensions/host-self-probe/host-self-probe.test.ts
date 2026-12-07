import http from 'http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb } from '../../shared/db/connection.js';
import { getRuntimeEvents, recordRuntimeEvent } from '../../shared/db/runtime-events.js';
import {
  _testOnly_probeOnce,
  _testOnly_runProbes,
  _testOnly_resetFailureState,
  type SelfProbeTarget,
} from './host-self-probe.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

beforeEach(() => {
  initMigratedTestDb();
  _testOnly_resetFailureState();
});

afterEach(() => {
  closeDb();
});

async function startServer(port = 0): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function acceptProbeEvents() {
  return getRuntimeEvents({ kinds: ['observability.accept-probe-failed'], limit: 50 });
}
function succeededEvents() {
  return getRuntimeEvents({ kinds: ['observability.accept-probe-succeeded'], limit: 50 });
}

describe('host self-probe — probeOnce', () => {
  it('reports ok on any HTTP response (even 404)', async () => {
    const srv = await startServer();
    try {
      const res = await _testOnly_probeOnce({ name: 'test', host: '127.0.0.1', port: srv.port });
      expect(res.ok).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('reports not-ok when nothing is listening', async () => {
    const srv = await startServer();
    const deadPort = srv.port;
    await srv.close();
    const res = await _testOnly_probeOnce({ name: 'test', host: '127.0.0.1', port: deadPort });
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });
});

describe('host self-probe — runProbes emission', () => {
  it('emits initial health once without repeating healthy observations', async () => {
    const srv = await startServer();
    try {
      await _testOnly_runProbes([{ name: 'healthy', host: '127.0.0.1', port: srv.port }]);
      expect(succeededEvents()).toHaveLength(1);
      await _testOnly_runProbes([{ name: 'healthy', host: '127.0.0.1', port: srv.port }]);
      expect(succeededEvents()).toHaveLength(1);
    } finally {
      await srv.close();
    }
  });

  it('emits one success recovery after failures, and reset permits a fresh startup success', async () => {
    const srv = await startServer();
    const deadPort = srv.port;
    const dead = { name: 'recovering', host: '127.0.0.1', port: deadPort };
    await _testOnly_runProbes([dead]);
    await srv.close();
    await _testOnly_runProbes([dead]);
    const live = await startServer(deadPort);
    try {
      await _testOnly_runProbes([{ ...dead, port: live.port }]);
      expect(succeededEvents()).toHaveLength(2);
      _testOnly_resetFailureState();
      await _testOnly_runProbes([{ ...dead, port: live.port }]);
      expect(succeededEvents()).toHaveLength(3);
    } finally {
      await live.close();
    }
  });

  it('does not emit on a single transient failure (self-heals before the 3-failure threshold)', async () => {
    const srv = await startServer();
    const deadPort = srv.port;
    await srv.close();

    const target: SelfProbeTarget = { name: 'blip', host: '127.0.0.1', port: deadPort };
    await _testOnly_runProbes([target]);
    expect(acceptProbeEvents()).toHaveLength(0);

    await _testOnly_runProbes([target]);
    expect(acceptProbeEvents()).toHaveLength(0);
  });

  it('emits a critical accept-probe-failed event only on the 3rd consecutive failure', async () => {
    const srv = await startServer();
    const deadPort = srv.port;
    await srv.close();

    const target: SelfProbeTarget = { name: 'wedged', host: '127.0.0.1', port: deadPort };
    await _testOnly_runProbes([target]);
    await _testOnly_runProbes([target]);
    expect(acceptProbeEvents()).toHaveLength(0);

    await _testOnly_runProbes([target]);

    const events = acceptProbeEvents();
    expect(events).toHaveLength(1);
    const ev = events[0];
    expect(ev.severity).toBe('critical');
    const detail = JSON.parse(ev.detail_json) as { portName: string; port: number; consecutiveFailures: number };
    expect(detail.portName).toBe('wedged');
    expect(detail.port).toBe(deadPort);
    expect(detail.consecutiveFailures).toBe(3);
  });

  it('throttles re-emission across failing ticks past the threshold (logs each, emits once)', async () => {
    const srv = await startServer();
    const deadPort = srv.port;
    await srv.close();

    const target: SelfProbeTarget = { name: 'wedged2', host: '127.0.0.1', port: deadPort };
    await _testOnly_runProbes([target]);
    await _testOnly_runProbes([target]);
    await _testOnly_runProbes([target]);
    await _testOnly_runProbes([target]);

    expect(acceptProbeEvents()).toHaveLength(1);
  });
});

describe('host self-probe — kind registration', () => {
  it('accepts the accept-probe-failed kind', () => {
    const id = recordRuntimeEvent({
      severity: 'critical',
      summary: 'probe test',
      detail: {
        kind: 'observability.accept-probe-failed',
        portName: 'x',
        port: 1,
        elapsedMs: 0,
        consecutiveFailures: 1,
        error: 'test',
      },
    });
    expect(id).toMatch(/^evt-/);
  });
});
