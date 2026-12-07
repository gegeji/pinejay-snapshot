import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readDevelopmentSource } from './development-source.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'development-sources-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs/design.md'), '# Design\nPreserve messages.');
  fs.writeFileSync(path.join(root, 'private.md'), 'not documentation');
  return root;
}
describe('development source reader', () => {
  it('reads local documentation and identifies missing archived sources', () => {
    const root = fixture();
    expect(readDevelopmentSource(root, 'docs/design.md')).toEqual({
      status: 200,
      body: { sourcePath: 'docs/design.md', markdown: '# Design\nPreserve messages.' },
    });
    expect(readDevelopmentSource(root, 'docs/design.md#kft-46')).toEqual({
      status: 200,
      body: { sourcePath: 'docs/design.md#kft-46', markdown: '# Design\nPreserve messages.' },
    });
    expect(readDevelopmentSource(root, 'docs/missing.md')).toMatchObject({
      status: 404,
      body: { resolver: 'docs/README.md', errorCode: 'development_source_archived' },
    });
  });
  it('refuses traversal, non-documentation paths, network URLs and symlink escapes', () => {
    const root = fixture();
    fs.symlinkSync(path.join(root, 'private.md'), path.join(root, 'docs/link.md'));
    for (const source of [
      'docs/../private.md',
      'docs/../private.md#anchor',
      'private.md',
      '/etc/passwd',
      'https://example.com/source.md',
      'docs/link.md',
    ]) {
      expect(readDevelopmentSource(root, source)).toMatchObject({
        status: 404,
        body: { errorCode: 'development_source_not_local' },
      });
    }
  });
});
