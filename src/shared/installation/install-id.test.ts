import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ensureInstallId, isCanonicalInstallId, readRequiredInstallId } from './install-id.js';

const roots: string[] = [];
const ID = '718112d3-78ab-4f5e-8d1a-138d2f5615f0';

function installIdPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-install-id-'));
  roots.push(root);
  return path.join(root, 'data', 'install-id');
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('installation identity', () => {
  it('recognizes only canonical lowercase UUID text', () => {
    expect(isCanonicalInstallId(ID)).toBe(true);
    expect(isCanonicalInstallId(ID.toUpperCase())).toBe(false);
    expect(isCanonicalInstallId('fixed-test-id')).toBe(false);
    expect(isCanonicalInstallId(`${ID}\n`)).toBe(false);
  });

  it('requires host startup to read an existing valid id without repairing state', () => {
    const filePath = installIdPath();
    expect(() => readRequiredInstallId(filePath)).toThrow('is missing');
    expect(fs.existsSync(filePath)).toBe(false);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'invalid');
    expect(() => readRequiredInstallId(filePath)).toThrow('canonical lowercase UUID');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('invalid');
  });

  it.each([`${ID}\n\n`, ` ${ID}`, `${ID} `, `${ID}\nextra`])(
    'rejects non-canonical on-disk text without normalizing it: %j',
    (source) => {
      const filePath = installIdPath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, source);
      expect(() => readRequiredInstallId(filePath)).toThrow('canonical lowercase UUID');
      expect(fs.readFileSync(filePath, 'utf8')).toBe(source);
    },
  );

  it('lets setup exclusively create one private id and then reuse it', () => {
    const filePath = installIdPath();
    expect(ensureInstallId(filePath, () => ID)).toBe(ID);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(`${ID}\n`);
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(ensureInstallId(filePath, () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe(ID);
  });

  it('does not overwrite an invalid existing setup id', () => {
    const filePath = installIdPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, 'not-a-uuid');
    expect(() => ensureInstallId(filePath, () => ID)).toThrow('canonical lowercase UUID');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('not-a-uuid');
  });
});
