import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { tmpdir } from 'node:os';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { makeFileChangeBaseline } from './baseline-files.ts';

let workdir: string;

beforeEach(() => {
  workdir = mkdtempSync(path.join(tmpdir(), 'sub12-files-'));
  writeFileSync(path.join(workdir, 'a.md'), 'hello');
  mkdirSync(path.join(workdir, 'sub'), { recursive: true });
  writeFileSync(path.join(workdir, 'sub/b.md'), 'world');
});
afterEach(() => {
  rmSync(workdir, { recursive: true, force: true });
});

describe('file-change baseline', () => {
  it('detects no changes when nothing happened', async () => {
    const b = await makeFileChangeBaseline({ root: workdir, ignore: [] });
    const arts = await b.toArtifacts();
    expect(arts).toEqual([]);
  });

  it('detects a modified file', async () => {
    const b = await makeFileChangeBaseline({ root: workdir, ignore: [] });
    const future = new Date(Date.now() + 5_000);
    utimesSync(path.join(workdir, 'a.md'), future, future);
    writeFileSync(path.join(workdir, 'a.md'), 'hello!');
    const arts = await b.toArtifacts();
    expect(arts).toEqual([{ type: 'file_changed', target: 'a.md', detail: 'modified' }]);
  });

  it('detects a new file', async () => {
    const b = await makeFileChangeBaseline({ root: workdir, ignore: [] });
    writeFileSync(path.join(workdir, 'c.md'), 'new');
    const arts = await b.toArtifacts();
    expect(arts.some((a) => a.target === 'c.md' && a.detail === 'created')).toBe(true);
  });

  it('honours ignore patterns', async () => {
    mkdirSync(path.join(workdir, 'node_modules'), { recursive: true });
    writeFileSync(path.join(workdir, 'node_modules/pkg.txt'), 'x');
    const b = await makeFileChangeBaseline({ root: workdir, ignore: ['node_modules'] });
    writeFileSync(path.join(workdir, 'node_modules/pkg.txt'), 'changed');
    const arts = await b.toArtifacts();
    expect(arts.find((a) => a.target.startsWith('node_modules'))).toBeUndefined();
  });
});
