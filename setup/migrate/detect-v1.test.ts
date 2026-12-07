import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { detectInstall } from './detect-v1.js';

const created: string[] = [];

function makeRoot(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-detect-'));
  created.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('detectInstall', () => {
  it('reports fresh when neither DB exists', () => {
    const verdict = detectInstall(makeRoot({}));
    expect(verdict.kind).toBe('fresh');
    expect(verdict.v1DbPath).toBeNull();
    expect(verdict.v2DbPath).toBeNull();
  });

  it('reports v1 and points at store/messages.db', () => {
    const root = makeRoot({ 'store/messages.db': '' });
    const verdict = detectInstall(root);
    expect(verdict.kind).toBe('v1');
    expect(verdict.v1DbPath).toBe(path.join(root, 'store', 'messages.db'));
    expect(verdict.v2DbPath).toBeNull();
  });

  it('reports v2 and points at data/v2.db', () => {
    const root = makeRoot({ 'data/v2.db': '' });
    const verdict = detectInstall(root);
    expect(verdict.kind).toBe('v2');
    expect(verdict.v1DbPath).toBeNull();
    expect(verdict.v2DbPath).toBe(path.join(root, 'data', 'v2.db'));
  });

  it('reports mixed when both DBs are present, so a half-migrated tree is not mistaken for v2', () => {
    const root = makeRoot({ 'store/messages.db': '', 'data/v2.db': '' });
    const verdict = detectInstall(root);
    expect(verdict.kind).toBe('mixed');
    expect(verdict.v1DbPath).not.toBeNull();
    expect(verdict.v2DbPath).not.toBeNull();
  });

  it('reads version and pnpm management out of package.json', () => {
    const root = makeRoot({
      'store/messages.db': '',
      'package.json': JSON.stringify({ version: '1.9.3', packageManager: 'pnpm@9.1.0' }),
    });
    const verdict = detectInstall(root);
    expect(verdict.packageVersion).toBe('1.9.3');
    expect(verdict.hasPnpmManaged).toBe(true);
    expect(verdict.reasons.join('\n')).toContain('version=1.9.3');
  });

  it('does not treat a non-pnpm packageManager as pnpm-managed', () => {
    const root = makeRoot({
      'package.json': JSON.stringify({ version: '1.0.0', packageManager: 'npm@10.0.0' }),
    });
    expect(detectInstall(root).hasPnpmManaged).toBe(false);
  });

  it('still produces a verdict when package.json is malformed', () => {
    const root = makeRoot({ 'store/messages.db': '', 'package.json': '{ not json' });
    const verdict = detectInstall(root);
    expect(verdict.kind).toBe('v1');
    expect(verdict.packageVersion).toBeNull();
    expect(verdict.hasPnpmManaged).toBe(false);
  });

  it('treats a missing directory as fresh rather than throwing', () => {
    const verdict = detectInstall(path.join(os.tmpdir(), 'nanoclaw-detect-does-not-exist'));
    expect(verdict.kind).toBe('fresh');
    expect(verdict.reasons).toEqual([]);
  });
});
