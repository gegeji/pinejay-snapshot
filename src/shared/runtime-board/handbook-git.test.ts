import { productFailure } from '../i18n/product-errors.js';
import * as childProcess from 'node:child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  listHandbookChapterVersions,
  listHandbookDocumentVersions,
  readHandbookDiffSource,
  readHandbookDocumentDiffSource,
  clearHandbookGitCache,
  resolveDefaultBase,
} from './handbook-git.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const { execFileSync } = childProcess;

let repoDir: string;
let handbookDir: string;

function git(args: string[]): void {
  execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
}

function commitAll(subject: string): void {
  git(['add', '-A']);
  git(['-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-m', subject]);
}

function writeChapter(body: string): void {
  fs.writeFileSync(path.join(handbookDir, '10-learning.md'), `---\ntitle: 学习系统\nsummary: 测试\n---\n\n${body}\n`);
}

beforeEach(() => {
  clearHandbookGitCache();
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handbook-git-'));
  handbookDir = path.join(repoDir, 'docs', 'design');
  fs.mkdirSync(handbookDir, { recursive: true });
  git(['init', '--initial-branch=main']);
});

afterEach(() => {
  fs.rmSync(repoDir, { recursive: true, force: true });
});

const opts = () => ({ rootDir: handbookDir, repoDir });

describe('listHandbookChapterVersions', () => {
  it('returns commits newest-first with the sync marker flagged', async () => {
    writeChapter('第一版');
    commitAll('docs: add learning chapter');
    writeChapter('第二版');
    commitAll('docs: 手册周同步 handbook-sync: learning 更新');

    const versions = await listHandbookChapterVersions('learning', opts());
    expect(versions).not.toBeNull();
    expect(versions!.map((v) => v.isSync)).toEqual([true, false]);
    expect(versions![0].subject).toContain('handbook-sync:');
    expect(versions![0].date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('returns null for an unknown slug and [] outside git history', async () => {
    expect(await listHandbookChapterVersions('nope', opts())).toBeNull();
    writeChapter('未提交');
    expect(await listHandbookChapterVersions('learning', opts())).toEqual([]);
  });
});

describe('resolveDefaultBase', () => {
  it('prefers the newest sync commit, then the previous commit, then the only one', async () => {
    const sync = {
      commit: 'a'.repeat(40),
      date: '',
      subject: 'handbook-sync: x',
      isSync: true,
      pathAtCommit: 'docs/design/x.md',
    };
    const newer = {
      commit: 'b'.repeat(40),
      date: '',
      subject: 'later',
      isSync: false,
      pathAtCommit: 'docs/design/x.md',
    };
    const older = {
      commit: 'c'.repeat(40),
      date: '',
      subject: 'earlier',
      isSync: false,
      pathAtCommit: 'docs/design/x.md',
    };
    expect(resolveDefaultBase([newer, sync, older])).toBe(sync);
    expect(resolveDefaultBase([newer, older])).toBe(older);
    expect(resolveDefaultBase([newer])).toBe(newer);
    expect(resolveDefaultBase([])).toBeNull();
  });
});

describe('readHandbookDiffSource', () => {
  it('serves frontmatter-stripped base and current markdown', async () => {
    writeChapter('旧的正文段落');
    commitAll('docs: v1');
    writeChapter('新的正文段落');

    const result = await readHandbookDiffSource('learning', null, opts());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.base.markdown).toBe('旧的正文段落\n');
    expect(result.value.current.markdown).toBe('新的正文段落\n');
    expect(result.value.base.markdown).not.toContain('title:');
  });

  it('follows a document renamed into the learning collection', async () => {
    const oldPath = path.join(repoDir, 'docs', 'old-routing-note.md');
    fs.writeFileSync(oldPath, '# Old routing body\n', 'utf8');
    commitAll('docs: add old note');
    fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'unrelated\n', 'utf8');
    commitAll('test: unrelated commit');
    const unrelatedBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const learningDir = path.join(repoDir, 'docs', 'learning', 'providers');
    fs.mkdirSync(learningDir, { recursive: true });
    const newPath = path.join(learningDir, '2026-08-21-routing.md');
    fs.renameSync(oldPath, newPath);
    commitAll('docs: classify routing note');
    fs.writeFileSync(newPath, '# Current routing body\n', 'utf8');

    const slug = 'providers--2026-08-21-routing';
    const versions = await listHandbookDocumentVersions('learning', slug, opts());
    expect(versions).toHaveLength(2);
    expect(versions?.map((version) => version.pathAtCommit)).toEqual([
      'docs/learning/providers/2026-08-21-routing.md',
      'docs/old-routing-note.md',
    ]);

    const result = await readHandbookDocumentDiffSource('learning', slug, null, opts());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.base.pathAtCommit).toBe('docs/old-routing-note.md');
    expect(result.value.base.markdown).toContain('Old routing body');
    expect(result.value.current.markdown).toContain('Current routing body');

    const explicit = await readHandbookDocumentDiffSource('learning', slug, unrelatedBase, opts());
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    expect(explicit.value.base.pathAtCommit).toBe('docs/old-routing-note.md');
    expect(explicit.value.base.markdown).toContain('Old routing body');
  });

  it('honours an explicit base hash', async () => {
    writeChapter('第一版');
    commitAll('docs: v1');
    const first = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    writeChapter('第二版');
    commitAll('docs: v2');
    writeChapter('第三版(未提交)');

    const result = await readHandbookDiffSource('learning', first, opts());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.base.markdown).toBe('第一版\n');
    expect(result.value.current.markdown).toBe('第三版(未提交)\n');
  });

  it('keeps the legacy API compatible with a valid base that did not modify the chapter', async () => {
    writeChapter('第一版');
    commitAll('docs: v1');
    fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'unrelated\n', 'utf8');
    commitAll('test: unrelated commit');
    const unrelatedBase = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    writeChapter('当前未提交版本');

    const result = await readHandbookDiffSource('learning', unrelatedBase, opts());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.base.commit).toBe(unrelatedBase);
    expect(result.value.base.markdown).toBe('第一版\n');
    expect(result.value.current.markdown).toBe('当前未提交版本\n');
  });

  it('rejects malformed hashes and unknown slugs/commits', async () => {
    writeChapter('正文');
    commitAll('docs: v1');

    const badHash = await readHandbookDiffSource('learning', 'HEAD~1; rm -rf /', opts());
    expect(badHash).toEqual({
      ok: false,
      status: 400,
      error: expect.stringContaining('commit hash'),
      failure: productFailure('handbook_base_invalid', {}),
    });

    const badSlug = await readHandbookDiffSource('../../etc/passwd', null, opts());
    expect(badSlug.ok).toBe(false);

    const missing = await readHandbookDiffSource('learning', 'f'.repeat(40), opts());
    expect(missing).toEqual({
      ok: false,
      status: 404,
      error: expect.any(String),
      failure: productFailure('handbook_base_not_in_history', {}),
    });
  });
});

describe('git subprocess handling', () => {
  it('answers without blocking the event loop', async () => {
    writeChapter('第一版');
    commitAll('docs: v1');
    let turned = false;
    setImmediate(() => {
      turned = true;
    });
    const pending = listHandbookChapterVersions('learning', opts());
    expect(turned).toBe(false);
    expect(await pending).toHaveLength(1);
  });

  it('shares one subprocess between concurrent identical requests and caches the result briefly', async () => {
    writeChapter('第一版');
    commitAll('docs: v1');
    const execFile = vi.mocked(childProcess.execFile);
    execFile.mockClear();

    const [a, b] = await Promise.all([
      listHandbookChapterVersions('learning', opts()),
      listHandbookChapterVersions('learning', opts()),
    ]);
    expect(a).toEqual(b);
    expect(execFile).toHaveBeenCalledTimes(1);

    writeChapter('第二版');
    commitAll('docs: v2');
    expect(await listHandbookChapterVersions('learning', opts())).toHaveLength(1);
    expect(execFile).toHaveBeenCalledTimes(1);

    clearHandbookGitCache();
    expect(await listHandbookChapterVersions('learning', opts())).toHaveLength(2);
  });

  it('does not remember a failed lookup of an unknown commit as a different answer', async () => {
    writeChapter('第一版');
    commitAll('docs: v1');
    const missing = await readHandbookDiffSource('learning', 'deadbeef', opts());
    expect(missing.ok).toBe(false);
    expect(await readHandbookDiffSource('learning', 'deadbeef', opts())).toEqual(missing);
  });
});
