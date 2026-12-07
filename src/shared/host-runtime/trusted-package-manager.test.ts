import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { trustedPnpmInvocation } from './trusted-package-manager.js';

const roots: string[] = [];

function fixture(): { root: string; node: string; pnpmEntry: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-trusted-pnpm-')));
  roots.push(root);
  const bin = path.join(root, 'bin');
  const lib = path.join(root, 'lib');
  fs.mkdirSync(bin);
  fs.mkdirSync(lib);
  const node = path.join(bin, 'node');
  const pnpmEntry = path.join(lib, 'pnpm.js');
  fs.writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(pnpmEntry, '// pnpm fixture\n');
  fs.symlinkSync(pnpmEntry, path.join(bin, 'pnpm'));
  return { root, node, pnpmEntry };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('trusted pnpm invocation', () => {
  it('ignores a PATH shadow and binds absolute Node plus the resolved pnpm entry', () => {
    const { root, node, pnpmEntry } = fixture();
    const decoy = path.join(root, 'decoy-bin');
    fs.mkdirSync(decoy);
    fs.writeFileSync(path.join(decoy, 'pnpm'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = decoy;
    try {
      expect(trustedPnpmInvocation(['run', 'build'], node)).toEqual({
        command: node,
        args: [pnpmEntry, 'run', 'build'],
      });
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  });

  it('rejects a pnpm target that is not an ordinary singleton file', () => {
    const { root, node, pnpmEntry } = fixture();
    fs.linkSync(pnpmEntry, path.join(root, 'second-link.js'));
    expect(() => trustedPnpmInvocation(['run', 'build'], node)).toThrow(/ordinary singleton/);
  });
});
