import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { _resetOverflowGuardForTests, ensurePendingDir, recordRuntimeEvent } from './runtime-events-pending.js';

let pendingDir: string;

beforeEach(() => {
  pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-container-events-'));
  ensurePendingDir(pendingDir);
  _resetOverflowGuardForTests();
});

afterEach(() => {
  fs.rmSync(pendingDir, { recursive: true, force: true });
});

function pendingCount(): number {
  return fs.readdirSync(pendingDir).filter((name) => name.endsWith('.json')).length;
}

function readOnlyPendingRow(): Record<string, unknown> {
  const files = fs.readdirSync(pendingDir).filter((name) => name.endsWith('.json'));
  expect(files).toHaveLength(1);
  return JSON.parse(fs.readFileSync(path.join(pendingDir, files[0]), 'utf8')) as Record<string, unknown>;
}

describe('container recordRuntimeEvent — basic', () => {
  it('inserts a row with generated id', () => {
    const id = recordRuntimeEvent(pendingDir, {
      severity: 'warn',
      summary: 'agent mcp tool error',
      sessionId: 'sess-1',
      agentGroupId: 'chronicle',
      detail: {
        kind: 'agent.mcp-tool-error',
        tool: 'read_file',
        argsRedacted: { path: '<redacted>' },
        exceptionMessage: 'boom',
        stackTop: 'at line 1',
        durationMs: 12,
      },
    });
    expect(id).toMatch(/^evt-\d+-[a-z0-9]+$/);
    expect(pendingCount()).toBe(1);

    const row = readOnlyPendingRow();
    expect(row.id).toBe(id);
    expect(row.kind).toBe('agent.mcp-tool-error');
    expect(row.severity).toBe('warn');
    expect(row.session_id).toBe('sess-1');
    const detail = JSON.parse(row.detail_json as string);
    expect(detail.tool).toBe('read_file');
  });

  it('clamps summary > 500 chars', () => {
    recordRuntimeEvent(pendingDir, {
      severity: 'info',
      summary: 'x'.repeat(800),
      detail: {
        kind: 'container.spawned',
        incarnationId: 'i',
        image: 'foo',
        argsHead: '',
        mountCount: 0,
      },
    });
    const row = readOnlyPendingRow();
    expect((row.summary as string).length).toBeLessThanOrEqual(500 + '[truncated]'.length);
    expect((row.summary as string).endsWith('[truncated]')).toBe(true);
  });

  it('preserves occurredAt override', () => {
    const past = '2026-01-01T00:00:00.000Z';
    recordRuntimeEvent(pendingDir, {
      severity: 'info',
      summary: 'past',
      occurredAt: past,
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'a', argsHead: '', mountCount: 0 },
    });
    const row = readOnlyPendingRow() as { occurred_at: string };
    expect(row.occurred_at).toBe(past);
  });

  it('allows all entity-chain fields null', () => {
    recordRuntimeEvent(pendingDir, {
      severity: 'warn',
      summary: 'orphan',
      detail: { kind: 'observability.snapshot-parse-error', source: 'inbound', error: 'x' },
    });
    const row = readOnlyPendingRow() as {
      agent_group_id: string | null;
      session_id: string | null;
      task_id: string | null;
    };
    expect(row.agent_group_id).toBeNull();
    expect(row.session_id).toBeNull();
    expect(row.task_id).toBeNull();
  });
});

describe('container recordRuntimeEvent — overflow', () => {
  it('drops oldest 100 + emits meta-event when pending hits threshold', () => {
    for (let i = 0; i < 10000; i++) {
      const t = new Date(Date.now() + i).toISOString();
      fs.writeFileSync(
        path.join(pendingDir, `${String(i).padStart(5, '0')}-evt-seed-${i}.json`),
        JSON.stringify({
          id: `evt-seed-${i}`,
          kind: 'container.spawned',
          severity: 'info',
          occurred_at: t,
          agent_group_id: null,
          session_id: null,
          task_id: null,
          causation_id: null,
          summary: 's',
          detail_json: '{}',
          created_at: t,
        }),
      );
    }
    expect(pendingCount()).toBe(10000);

    recordRuntimeEvent(pendingDir, {
      severity: 'info',
      summary: 'trigger overflow',
      detail: { kind: 'container.spawned', incarnationId: 'i', image: 'x', argsHead: '', mountCount: 0 },
    });

    const count = pendingCount();
    expect(count).toBe(9902);

    const metaRows = fs
      .readdirSync(pendingDir)
      .filter((name) => name.endsWith('.json'))
      .map(
        (name) =>
          JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as { kind: string; detail_json: string },
      )
      .filter((row) => row.kind === 'observability.event-write-failed');
    expect(metaRows.length).toBe(1);
    const metaDetail = JSON.parse(metaRows[0].detail_json);
    expect(metaDetail.originalKind).toBe('overflow-drop');
  });

  it('overflow guard prevents infinite recursion', () => {
    for (let i = 0; i < 10000; i++) {
      const t = new Date(Date.now() + i).toISOString();
      fs.writeFileSync(path.join(pendingDir, `${String(i).padStart(5, '0')}-evt-seed2-${i}.json`), '{}');
    }

    expect(() =>
      recordRuntimeEvent(pendingDir, {
        severity: 'info',
        summary: 'a',
        detail: { kind: 'container.spawned', incarnationId: 'i', image: 'x', argsHead: '', mountCount: 0 },
      }),
    ).not.toThrow();
  });
});

describe('container recordRuntimeEvent — ensurePendingDir', () => {
  it('is idempotent', () => {
    expect(() => {
      ensurePendingDir(pendingDir);
      ensurePendingDir(pendingDir);
    }).not.toThrow();
  });
});
