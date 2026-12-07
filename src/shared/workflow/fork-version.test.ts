import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, expect, it } from 'vitest';

import {
  bumpForkVersionPatch,
  bumpPatch,
  formatForkVersion,
  numericVersion,
  parseForkVersion,
} from './fork-version.js';

const CLAUDE_MD_WITH_MARKER = [
  '## Runtime Invariants',
  '',
  '- Fork version: `nano-1.0.0` (upstream baseline `2.0.76`). Do not hand-edit.',
  '- Canonical branch: `main`',
  '',
].join('\n');

function tempRoot(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('parse / format / bump', () => {
  it('parses nano-x.y.z into components', () => {
    expect(parseForkVersion('nano-1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 });
  });

  it('parses the token even when embedded in a sentence', () => {
    expect(parseForkVersion('Fork version: `nano-4.5.6` (baseline ...)')).toEqual({ major: 4, minor: 5, patch: 6 });
  });

  it('throws on a non-fork version', () => {
    expect(() => parseForkVersion('2.0.0')).toThrow(/expected nano-x\.y\.z/);
  });

  it('bumps only the patch component', () => {
    expect(bumpPatch({ major: 1, minor: 4, patch: 9 })).toEqual({ major: 1, minor: 4, patch: 10 });
  });

  it('formats and produces a numeric mirror', () => {
    const version = { major: 2, minor: 0, patch: 7 };
    expect(formatForkVersion(version)).toBe('nano-2.0.7');
    expect(numericVersion(version)).toBe('2.0.7');
  });
});

describe('bumpForkVersionPatch', () => {
  it('returns null when there is no package.json (state-only context)', () => {
    const root = tempRoot('forkver-nopkg-');
    expect(bumpForkVersionPatch(root)).toBeNull();
  });

  it('bumps package.json while leaving instruction files unchanged', () => {
    const root = tempRoot('forkver-bump-');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'nanoclaw', version: '1.0.0', forkVersion: 'nano-1.0.0', upstreamBaseline: '2.0.76' }, null, 2)}\n`,
    );
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), CLAUDE_MD_WITH_MARKER);

    const result = bumpForkVersionPatch(root);

    expect(result).toEqual({ previous: 'nano-1.0.0', next: 'nano-1.0.1' });
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.forkVersion).toBe('nano-1.0.1');
    expect(pkg.version).toBe('1.0.1');
    expect(pkg.upstreamBaseline).toBe('2.0.76');
    const claudeMd = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toBe(CLAUDE_MD_WITH_MARKER);
  });

  it('falls back to the numeric version when forkVersion is absent', () => {
    const root = tempRoot('forkver-fallback-');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'nanoclaw', version: '3.4.5' }, null, 2)}\n`,
    );

    const result = bumpForkVersionPatch(root);

    expect(result).toEqual({ previous: 'nano-3.4.5', next: 'nano-3.4.6' });
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.forkVersion).toBe('nano-3.4.6');
    expect(pkg.version).toBe('3.4.6');
  });

  it('does not require an instruction-file version marker', () => {
    const root = tempRoot('forkver-nomarker-');
    fs.writeFileSync(
      path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'nanoclaw', version: '1.0.0', forkVersion: 'nano-1.0.0' }, null, 2)}\n`,
    );
    fs.writeFileSync(path.join(root, 'CLAUDE.md'), '# no version marker here\n');

    expect(bumpForkVersionPatch(root)).toEqual({ previous: 'nano-1.0.0', next: 'nano-1.0.1' });
    expect(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8')).toBe('# no version marker here\n');
  });
});
