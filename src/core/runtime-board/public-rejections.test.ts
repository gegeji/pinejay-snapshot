import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RecordRuntimeEventInput } from '../../shared/db/runtime-events.js';
import { createPublicRejectionLog } from './public-rejections.js';

afterEach(() => {
  vi.useRealTimers();
});

function detailOf(input: RecordRuntimeEventInput) {
  if (input.detail.kind !== 'security.public-requests-rejected') throw new Error(input.detail.kind);
  return input.detail;
}

describe('public rejection log', () => {
  it('writes one event per window that saw rejections and nothing for an empty window', () => {
    vi.useFakeTimers();
    const written: RecordRuntimeEventInput[] = [];
    const log = createPublicRejectionLog({ record: (input) => written.push(input), windowMs: 1000 });

    log.record('unauthenticated', '198.51.100.7', '/api/a');
    log.record('unauthenticated', '198.51.100.7', '/api/b');
    log.record('host', null, '/');
    vi.advanceTimersByTime(1000);
    expect(written).toHaveLength(1);
    expect(written[0].severity).toBe('info');
    expect(detailOf(written[0])).toMatchObject({
      total: 3,
      byReason: { unauthenticated: 2, host: 1 },
      clients: [
        { clientIp: '198.51.100.7', count: 2, paths: ['/api/a', '/api/b'] },
        { clientIp: 'unknown', count: 1, paths: ['/'] },
      ],
      untrackedRequests: 0,
    });

    vi.advanceTimersByTime(1000);
    expect(written).toHaveLength(1);

    log.record('origin', '198.51.100.8', '/api/c');
    log.close();
    expect(written).toHaveLength(2);
    expect(detailOf(written[1])).toMatchObject({ total: 1, byReason: { origin: 1 } });
  });

  it('bounds memory: paths per address and addresses per window are capped', () => {
    const written: RecordRuntimeEventInput[] = [];
    const log = createPublicRejectionLog({ record: (input) => written.push(input) });
    for (let i = 0; i < 10; i += 1) log.record('unauthenticated', '198.51.100.7', `/p${i}`);
    for (let i = 0; i < 1100; i += 1) log.record('unauthenticated', `10.0.${Math.floor(i / 256)}.${i % 256}`, '/');
    log.close();
    const detail = detailOf(written[0]);
    expect(detail.total).toBe(1110);
    expect(detail.clients).toHaveLength(20);
    expect(detail.clients[0]).toMatchObject({ clientIp: '198.51.100.7', count: 10 });
    expect(detail.clients[0].paths).toHaveLength(5);
    expect(detail.untrackedRequests).toBe(101);
  });
});
