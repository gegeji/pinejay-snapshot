import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { closeSessionDb, initTestSessionDb } from './db/connection.js';
import { ensurePendingDir } from './db/runtime-events-pending.js';
import { clearTestRuntimeContext, initTestRuntimeContext, getRuntimeContext } from './runtime-context.js';
import {
  _setRuntimeEventsDirResolverForTests,
  severityForSdkClassification,
  writeStructuredError,
} from './structured-events.js';

let pendingDir: string;

beforeEach(() => {
  initTestSessionDb();
  pendingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-structured-events-'));
  ensurePendingDir(pendingDir);
  _setRuntimeEventsDirResolverForTests(() => pendingDir);
  initTestRuntimeContext({
    agentGroupId: 'agent-x',
    sessionId: 'sess-x',
    incarnationId: 'inc-x',
  });
});

afterEach(() => {
  _setRuntimeEventsDirResolverForTests(null);
  clearTestRuntimeContext();
  closeSessionDb();
  fs.rmSync(pendingDir, { recursive: true, force: true });
});

function rowCount(): number {
  return fs.readdirSync(pendingDir).filter((name) => name.endsWith('.json')).length;
}

function readRow(id: string): Record<string, unknown> {
  for (const name of fs.readdirSync(pendingDir)) {
    if (!name.endsWith('.json')) continue;
    const row = JSON.parse(fs.readFileSync(path.join(pendingDir, name), 'utf8')) as Record<string, unknown>;
    if (row.id === id) return row;
  }
  throw new Error(`event ${id} not found`);
}

describe('writeStructuredError', () => {
  it('writes a pending row with entity chain from runtime context', () => {
    const id = writeStructuredError({
      severity: 'warn',
      summary: 'chronicle failed',
      detail: {
        kind: 'agent.chronicle-ingest-failed',
        messageId: 'm1',
        errorMessage: 'disk full',
        batchSize: 1,
      },
    });
    expect(id).toBeTruthy();
    expect(rowCount()).toBe(1);

    const row = readRow(id!);
    expect(row.agent_group_id).toBe('agent-x');
    expect(row.session_id).toBe('sess-x');
    expect(row.kind).toBe('agent.chronicle-ingest-failed');
    expect(row.severity).toBe('warn');
    const detail = JSON.parse(row.detail_json as string);
    expect(detail.messageId).toBe('m1');
    expect(detail.errorMessage).toBe('disk full');
  });

  it('forwards taskId and causationId when provided', () => {
    const id = writeStructuredError({
      severity: 'error',
      summary: 'review fork failure',
      detail: { kind: 'agent.review-fork-failed', pin: 's-1', errorMessage: 'boom', status: 'failed' },
      taskId: 't-9',
      causationId: 'evt-prior',
    });
    const row = readRow(id!) as { task_id: string; causation_id: string };
    expect(row.task_id).toBe('t-9');
    expect(row.causation_id).toBe('evt-prior');
  });

  it('allows blank entity chain when context is empty', () => {
    initTestRuntimeContext({ agentGroupId: '', sessionId: '', incarnationId: '' });
    const id = writeStructuredError({
      severity: 'info',
      summary: 'orphan event',
      detail: { kind: 'container.spawned', incarnationId: '', image: '', argsHead: '', mountCount: 0 },
    });
    const row = readRow(id!) as { agent_group_id: string | null; session_id: string | null };
    expect(row.agent_group_id).toBeNull();
    expect(row.session_id).toBeNull();
  });
});

describe('severityForSdkClassification', () => {
  it('maps the seven SDK error classifications to their default severities', () => {
    expect(severityForSdkClassification('auth')).toBe('critical');
    expect(severityForSdkClassification('quota')).toBe('error');
    expect(severityForSdkClassification('rate-limit')).toBe('warn');
    expect(severityForSdkClassification('context-overflow')).toBe('warn');
    expect(severityForSdkClassification('client-error')).toBe('warn');
    expect(severityForSdkClassification('network')).toBe('error');
    expect(severityForSdkClassification('unknown')).toBe('error');
  });
});

describe('runtime-context', () => {
  it('overrides via initTestRuntimeContext are visible to subsequent reads', () => {
    initTestRuntimeContext({ agentGroupId: 'a', sessionId: 'b', incarnationId: 'c' });
    const ctx = getRuntimeContext();
    expect(ctx.agentGroupId).toBe('a');
    expect(ctx.sessionId).toBe('b');
    expect(ctx.incarnationId).toBe('c');
  });

  it('clearTestRuntimeContext re-reads env on next call', () => {
    initTestRuntimeContext({ agentGroupId: 'one' });
    expect(getRuntimeContext().agentGroupId).toBe('one');
    clearTestRuntimeContext();
    process.env.NANOCLAW_AGENT_GROUP_ID = 'from-env';
    process.env.NANOCLAW_SESSION_ID = 'sess-env';
    try {
      expect(getRuntimeContext().agentGroupId).toBe('from-env');
      expect(getRuntimeContext().sessionId).toBe('sess-env');
    } finally {
      delete process.env.NANOCLAW_AGENT_GROUP_ID;
      delete process.env.NANOCLAW_SESSION_ID;
    }
  });
});
