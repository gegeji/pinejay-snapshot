import { describe, expect, it } from 'vitest';

import { sweepChronicleTraces } from './trace-sweep.js';

describe('sweepChronicleTraces', () => {
  it('times out stale in-flight traces through the writer', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { default: pathMod } = await import('node:path');
    const { default: Database } = await import('better-sqlite3');
    const { configurePathsForTest, _resetForTest, _flushForTest } = await import('../chronicle-writer.js');
    const { applyInitSchema } = await import('../db/schema.js');

    const dir = mkdtempSync(pathMod.join(tmpdir(), 'sweep-chronicle-traces-'));
    const dbPath = pathMod.join(dir, 'chronicle.db');

    _resetForTest();
    const setupDb = new Database(dbPath);
    applyInitSchema(setupDb);
    setupDb
      .prepare(
        `INSERT INTO agent_traces (turn_id, session_id, actor, created_at, outcome)
         VALUES ('turn-stale', 'sess-stale', 'test', datetime('now','-2 hours'), 'in_flight')`,
      )
      .run();
    setupDb.close();
    configurePathsForTest({ dbPath });

    await sweepChronicleTraces();
    await _flushForTest();

    const checkDb = new Database(dbPath, { readonly: true });
    const after = checkDb.prepare(`SELECT outcome FROM agent_traces WHERE turn_id = 'turn-stale'`).get() as
      { outcome: string } | undefined;
    checkDb.close();
    expect(after?.outcome).toBe('timeout');

    rmSync(dir, { recursive: true, force: true });
    _resetForTest();
  });
});
