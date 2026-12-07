import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getWritableDb } from './connection.js';
import { applyWriteOp } from './dispatch.js';
import { setupChronicleTestDb, teardownChronicleTestDb } from './test-support.js';
import {
  argvFromFields,
  normalizeColumnValue,
  resolveWriteArgv,
  toUtcSeconds,
  WRITE_OP_FIELDS,
} from './write-contract.js';

let testDir: string;

beforeEach(() => {
  ({ testDir } = setupChronicleTestDb('write-contract-'));
});

afterEach(() => {
  teardownChronicleTestDb(testDir);
});

const ACTOR = '编纂官';
function write(op: string, argvOrFields: string[] | Record<string, unknown>) {
  return Array.isArray(argvOrFields)
    ? applyWriteOp({ op, argv: argvOrFields, actor: ACTOR })
    : applyWriteOp({ op, argv: [], fields: argvOrFields, actor: ACTOR });
}
function expectInputFailure(result: ReturnType<typeof applyWriteOp>, ...fragments: string[]): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.code).toBe('CHRONICLE_INVALID_INPUT');
  expect('failureClass' in result ? result.failureClass : undefined).toBeUndefined();
  for (const f of fragments) expect(result.error).toContain(f);
}

describe('named-field writes', () => {
  it('stores named entity fields independently of key order and serializes aliases', () => {
    expect(
      write('add-entity', { aliases: ['甲', 'A"'], display_name: 'A', canonical_name: 'a', type: 'person' }).ok,
    ).toBe(true);
    const row = getWritableDb()
      .prepare("SELECT type, canonical_name, display_name, aliases FROM entities WHERE canonical_name = 'a'")
      .get();
    expect(row).toEqual({ type: 'person', canonical_name: 'a', display_name: 'A', aliases: '["甲","A\\\""]' });
    expect(argvFromFields('update-entity', { reason: '修正显示名', value: 'B', field: 'display_name', id: 1 })).toEqual(
      ['1', 'display_name', 'B', '修正显示名'],
    );
  });

  it('rejects unknown, host-only, missing and mixed fields before writing', () => {
    expectInputFailure(
      write('add-entity', { type: 'person', canonical_name: 'a', display_name: 'a', gender: 'female' }),
      'unknown field "gender"',
    );
    expectInputFailure(write('add-entity', { type: 'person' }), 'field "canonical_name" is required');
    expectInputFailure(
      write('propose-check-view', { request_id: 1, view: {}, caller_session_id: 'forged' }),
      'unknown field "caller_session_id"',
    );
    expect(() => resolveWriteArgv('add-entity', ['person'], { type: 'person' })).toThrow(/either fields or argv/);
    expect(() =>
      resolveWriteArgv('add-entity', Array(WRITE_OP_FIELDS['add-entity']!.length + 1).fill('x'), undefined),
    ).toThrow(/positional arguments/);
  });

  it('fails a removed old-table op as an unknown op', () => {
    for (const [op, fields] of [
      ['add-event', { title: 't', source_type: 'self' }],
      ['update-event', { id: 1, field: 'source_type', value: 'self' }],
    ] as const) {
      const result = write(op, fields);
      expect(result).toMatchObject({ ok: false, code: 'UNKNOWN_OP' });
      if (!result.ok) expect(result.error).toContain('unknown chronicle write op');
    }
  });
});

describe('registered column values', () => {
  it('checks entity type, pending topic and clarification enums', () => {
    expectInputFailure(
      write('add-entity', { type: 'people', canonical_name: 'a', display_name: 'a' }),
      'entities.type',
    );
    expect(write('add-fragment', { raw_text: 'hello' }).ok).toBe(true);
    expectInputFailure(write('update-fragment', { id: 1, field: 'processed', value: 'yes' }), 'not allowed');
    expectInputFailure(write('add-pending-topic', { topic: 'x', priority: 'urgent' }), 'pending_topics.priority');
    expect(write('add-pending-topic', { topic: 'x' }).ok).toBe(true);
    expectInputFailure(
      write('update-pending-topic', { id: 1, field: 'status', value: 'done' }),
      'pending_topics.status',
    );
    const clar = { request_type: 'date_conflict', risk_level: 'medium', question: 'q?', source_fragment_ids: [1] };
    expectInputFailure(
      write('add-clarification-request', { ...clar, request_type: 'person_relation' }),
      'request_type',
    );
    expectInputFailure(write('add-clarification-request', { ...clar, risk_level: 'urgent' }), 'risk_level');
    expect(write('add-clarification-request', clar).ok).toBe(true);
    expectInputFailure(
      write('update-clarification-request', { id: 1, field: 'request_type', value: 'misc' }),
      'request_type',
    );
    expect(
      write('update-clarification-request', { id: 1, field: 'next_ask_after', value: '2026-10-01T08:00:00+08:00' }).ok,
    ).toBe(true);
    const row = getWritableDb().prepare('SELECT next_ask_after FROM clarification_requests WHERE id = 1').get();
    expect(row).toEqual({ next_ask_after: '2026-10-01T00:00:00Z' });
  });

  it('stores compiler run_at as UTC seconds and refuses non-timestamps', () => {
    expect(write('add-compiler-run', { run_at: '2026-09-26T10:00:00+08:00', outcome: 'clean' }).ok).toBe(true);
    expect(write('add-compiler-run', { run_at: '2026-08-24T16:12:53.568Z', outcome: 'clean' }).ok).toBe(true);
    const rows = getWritableDb().prepare('SELECT run_at FROM compiler_runs ORDER BY id').all();
    expect(rows).toEqual([{ run_at: '2026-09-26T02:00:00Z' }, { run_at: '2026-08-24T16:12:53Z' }]);
    expectInputFailure(write('add-compiler-run', ['{"fragments":[]}', '0', '0', 'clean']), 'compiler_runs.run_at');
    expectInputFailure(write('add-compiler-run', { run_at: '2026-09-26 10:00', outcome: 'clean' }), 'UTC timestamp');
  });

  it('normalizes values through one function', () => {
    expect(normalizeColumnValue('entities', 'type', ' Person ')).toBe('person');
    expect(() => normalizeColumnValue('entities', 'type', 'people')).toThrow(/entities.type/);
    expect(() => normalizeColumnValue('pending_topics', 'priority', '')).toThrow(/required/);
    expect(normalizeColumnValue('clarification_requests', 'next_ask_after', '')).toBeNull();
    expect(normalizeColumnValue('entities', 'display_name', 'anything')).toBe('anything');
    expect(toUtcSeconds('2026-08-10T02:00:00+09:00')).toBe('2026-08-09T17:00:00Z');
    expect(toUtcSeconds('2026-08-10T02:00:00')).toBeNull();
  });
});
