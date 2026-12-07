import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../index.js';

beforeEach(() => {
  initTestDb();
  runMigrations(getDb());
});

afterEach(() => {
  closeDb();
});

describe('migration 030: zenmux-vertex outlet', () => {
  it('leaves no zenmux-vertex outlet once migration 139 has deleted the google family', () => {
    expect(getDb().prepare("SELECT id FROM api_outlets WHERE id = 'zenmux-vertex'").get()).toBeUndefined();
    expect(
      getDb().prepare("SELECT id FROM api_outlets WHERE protocol_family NOT IN ('anthropic', 'openai')").all(),
    ).toEqual([]);
  });
});
