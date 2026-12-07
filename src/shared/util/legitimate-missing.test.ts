import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, it, expect } from 'vitest';

import { isLegitimateDbMissing, isLegitimateFileMissing } from './legitimate-missing.js';

function captureOpenError(dbPath: string): unknown {
  try {
    new Database(dbPath, { readonly: true });
    throw new Error(`expected opening ${dbPath} to fail`);
  } catch (err) {
    return err;
  }
}

describe('isLegitimateDbMissing', () => {
  it('accepts ENOENT', () => {
    const err = Object.assign(new Error('no file'), { code: 'ENOENT' });
    expect(isLegitimateDbMissing(err)).toBe(true);
  });

  it('accepts SQLITE_CANTOPEN', () => {
    const err = Object.assign(new Error('cannot open'), { code: 'SQLITE_CANTOPEN' });
    expect(isLegitimateDbMissing(err)).toBe(true);
  });

  it("accepts better-sqlite3's 'unable to open database file' message variant", () => {
    expect(isLegitimateDbMissing(new Error('unable to open database file'))).toBe(true);
  });

  it("accepts better-sqlite3's missing-DIRECTORY variant", () => {
    const err = new TypeError('Cannot open database because the directory does not exist');
    expect(isLegitimateDbMissing(err)).toBe(true);
  });

  it('classifies both real better-sqlite3 open failures as legitimate', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-legitimate-missing-'));
    try {
      const missingDirErr = captureOpenError(path.join(base, 'no-such-dir', 'inbound.db'));
      expect((missingDirErr as { code?: unknown }).code).toBeUndefined();
      expect(isLegitimateDbMissing(missingDirErr)).toBe(true);

      const missingFileErr = captureOpenError(path.join(base, 'inbound.db'));
      expect(isLegitimateDbMissing(missingFileErr)).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('rejects SQLITE_CORRUPT (real failure)', () => {
    const err = Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' });
    expect(isLegitimateDbMissing(err)).toBe(false);
  });

  it('rejects EACCES (real failure)', () => {
    const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    expect(isLegitimateDbMissing(err)).toBe(false);
  });

  it('rejects non-error inputs', () => {
    expect(isLegitimateDbMissing(null)).toBe(false);
    expect(isLegitimateDbMissing(undefined)).toBe(false);
    expect(isLegitimateDbMissing('ENOENT')).toBe(false);
    expect(isLegitimateDbMissing(42)).toBe(false);
  });
});

describe('isLegitimateFileMissing', () => {
  it('accepts ENOENT only', () => {
    expect(isLegitimateFileMissing(Object.assign(new Error('m'), { code: 'ENOENT' }))).toBe(true);
    expect(isLegitimateFileMissing(Object.assign(new Error('m'), { code: 'EACCES' }))).toBe(false);
    expect(isLegitimateFileMissing(new Error('plain'))).toBe(false);
  });
});
