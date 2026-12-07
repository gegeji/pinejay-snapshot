import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getWritableDb, _resetConnectionForTest } from './connection.js';
import { openMigratedChronicleDb } from './test-support.js';
import { _resetForTest as _resetWriterForTest } from '../chronicle-writer.js';
import { addCompilerRun } from './writes-compiler.js';

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), 'writes-compiler-'));
  openMigratedChronicleDb(path.join(testDir, 'chronicle.db'));
});

afterEach(() => {
  _resetWriterForTest();
  _resetConnectionForTest();
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
});

describe('addCompilerRun', () => {
  it('records a compiler_runs row and an audit_log INSERT', () => {
    const res = addCompilerRun(
      {
        outcome: 'flagged',
        fragmentsProcessed: 5,
        scanRange: '{"from":1700,"to":1704}',
        reasoning: '编纂 5 条片段，1 条语义矛盾入队',
        createdRequestIds: '[294,295]',
        model: 'gpt-5-codex',
      },
      '编纂官',
    );
    expect(res.id).toBeGreaterThan(0);
    expect(res.message).toContain('outcome=flagged');
    expect(res.message).toContain('findings=2');

    const row = getWritableDb().prepare(`SELECT * FROM compiler_runs WHERE id = ?`).get(res.id) as {
      outcome: string;
      fragments_processed: number;
      scan_range: string;
      created_request_ids: string;
    };
    expect(row).toMatchObject({
      outcome: 'flagged',
      fragments_processed: 5,
      scan_range: '{"from":1700,"to":1704}',
      created_request_ids: '[294,295]',
    });

    const audit = getWritableDb()
      .prepare(`SELECT actor, action, table_name, reason FROM audit_log WHERE table_name='compiler_runs' AND row_id=?`)
      .get(String(res.id));
    expect(audit).toMatchObject({ actor: '编纂官', action: 'INSERT', reason: 'add-compiler-run' });
  });

  it('defaults a minimal clean run', () => {
    const res = addCompilerRun({ outcome: 'clean' }, '编纂官');
    const row = getWritableDb().prepare(`SELECT * FROM compiler_runs WHERE id = ?`).get(res.id) as {
      outcome: string;
      fragments_processed: number;
      created_request_ids: string;
      reasoning: string;
    };
    expect(row).toMatchObject({ outcome: 'clean', fragments_processed: 0, created_request_ids: '[]', reasoning: '' });
  });

  it('rejects an invalid outcome', () => {
    expect(() => addCompilerRun({ outcome: 'done' }, '编纂官')).toThrow(
      /compiler_runs.outcome must be one of clean, flagged/,
    );
  });
});
