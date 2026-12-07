import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetConnectionForTest, getWritableDb } from './db/connection.js';
import { openMigratedChronicleDb } from './db/test-support.js';
import { addEntity } from './db/writes-structure.js';
import { runGroundingGate } from './host/chronicle-grounding.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

let testDir: string;
let dbPath: string;

beforeEach(() => {
  testDir = mkdtempSync(path.join(tmpdir(), 'grounding-hanzi-'));
  dbPath = path.join(testDir, 'chronicle.db');
  openMigratedChronicleDb(dbPath);
});

afterEach(() => {
  _resetConnectionForTest();
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch {}
});

describe('繁简 grounding', () => {
  it('addEntity stores the simplified form of a traditional name as an alias', () => {
    const { id } = addEntity({ type: 'person', canonicalName: '示例一軒', displayName: '示例一軒' }, 'test');
    const row = getWritableDb().prepare(`SELECT aliases FROM entities WHERE id = ?`).get(id) as {
      aliases: string | null;
    };
    expect(JSON.parse(row.aliases ?? '[]')).toContain('示例一轩');
  });

  it('grounds a simplified message to a traditional-stored entity (the failing case)', () => {
    const { id } = addEntity({ type: 'person', canonicalName: '示例一軒', displayName: '示例一軒' }, 'test');
    const result = runGroundingGate('我今天遇到示例一轩', dbPath);
    expect(result.entityIds).toContain(id);
    expect(result.payload).toContain('示例一軒');
  });

  it('grounds a traditional message to a simplified-stored entity', () => {
    const { id } = addEntity({ type: 'person', canonicalName: '示例一轩', displayName: '示例一轩' }, 'test');
    const result = runGroundingGate('我今天遇到示例一軒', dbPath);
    expect(result.entityIds).toContain(id);
  });

  it('grounds either orthography after merge-style aliases are present', () => {
    const { id } = addEntity(
      { type: 'person', canonicalName: '示例一轩', displayName: '示例一轩', aliases: '["示例一軒"]' },
      'test',
    );
    expect(runGroundingGate('找示例一轩', dbPath).entityIds).toContain(id);
    expect(runGroundingGate('找示例一軒', dbPath).entityIds).toContain(id);
  });
});
