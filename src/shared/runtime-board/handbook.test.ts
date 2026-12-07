import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listHandbookCatalog, listHandbookChapters, readHandbookChapter, readHandbookDocument } from './handbook.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handbook-test-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeChapter(root: string, fileName: string, content: string): void {
  const file = path.join(root, fileName);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function writeSections(handbookDir: string): void {
  fs.writeFileSync(
    path.join(handbookDir, 'sections.json'),
    JSON.stringify({
      sections: [
        { id: 'system-core', title: '系统核心', order: 10, collection: 'system' },
        { id: 'learning-runtime', title: '运行分析', order: 20, collection: 'learning' },
        { id: 'operations-live', title: '当前登记', order: 30, collection: 'operations' },
      ],
    }),
    'utf8',
  );
}

describe('handbook discovery', () => {
  it('keeps every top-level design chapter visible, classified, and leaves learning empty', () => {
    const designDir = path.resolve(process.cwd(), 'docs', 'design');
    const expected = fs
      .readdirSync(designDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^\d{2}-[a-z0-9][a-z0-9-]*\.md$/.test(entry.name))
      .map((entry) => `docs/design/${entry.name}`)
      .sort();
    expect(expected.length).toBeGreaterThan(0);

    const catalog = listHandbookCatalog(designDir);
    const actual = catalog.chapters
      .filter((chapter) => chapter.collection === 'system')
      .map((chapter) => chapter.sourcePath)
      .sort();
    expect(actual).toEqual(expected);
    expect(catalog.chapters.filter((chapter) => chapter.collection === 'learning')).toEqual([]);
    expect(catalog.sections.filter((section) => section.id.endsWith('-unclassified'))).toEqual([]);
    expect(catalog.sections.filter((section) => !section.titleMessage).map((section) => section.id)).toEqual([]);
  });

  it('keeps the flat system projection compatible while adding qualified fields', () => {
    writeChapter(dir, '10-second.md', '---\ntitle: 第二章\nsummary: 概述第二\n---\n\n正文。\n');
    writeChapter(dir, '00-first.md', '---\ntitle: 第一章\n---\n\n正文。\n');

    expect(listHandbookChapters(dir)).toEqual([
      expect.objectContaining({
        id: 'system:first',
        collection: 'system',
        slug: 'first',
        order: 0,
        title: '第一章',
        sourcePath: 'docs/design/00-first.md',
        legacySlug: 'first',
        route: '/docs/system/first',
      }),
      expect.objectContaining({ slug: 'second', order: 10, title: '第二章', summary: '概述第二' }),
    ]);
  });

  it('returns two-level sections across system, recursive learning, and README', () => {
    const repoDir = path.join(dir, 'repo');
    const handbookDir = path.join(repoDir, 'docs', 'design');
    const learningDir = path.join(repoDir, 'docs', 'learning');
    fs.mkdirSync(handbookDir, { recursive: true });
    fs.mkdirSync(learningDir, { recursive: true });
    writeSections(handbookDir);
    writeChapter(handbookDir, '00-overview.md', '---\ntitle: 总览\nsection: system-core\n---\n\n# 总览\n');
    writeChapter(learningDir, 'providers/2026-08-21-routing.md', '---\nsection: learning-runtime\n---\n\n# Routing\n');
    writeChapter(learningDir, 'providers/2026-08-20-auth.md', '---\nsection: learning-runtime\n---\n\n# Auth\n');
    writeChapter(learningDir, 'README.md', '# Learning Notes\n');

    const catalog = listHandbookCatalog(handbookDir);
    expect(catalog.sections.map((section) => section.id)).toEqual([
      'system-core',
      'learning-runtime',
      'learning-unclassified',
    ]);
    expect(catalog.sections[1].chapters.map((chapter) => chapter.slug)).toEqual([
      'providers--2026-08-21-routing',
      'providers--2026-08-20-auth',
    ]);
    expect(catalog.chapters).toHaveLength(4);
    expect(catalog.chapters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'learning:providers--2026-08-21-routing',
          publishedOn: '2026-08-21',
          sourcePath: 'docs/learning/providers/2026-08-21-routing.md',
        }),
        expect.objectContaining({ id: 'learning:README', publishedOn: null }),
      ]),
    );
  });

  it('keeps missing or unknown section metadata visible in collection-specific fallbacks', () => {
    writeChapter(dir, '00-known.md', '---\nsection: missing-section\n---\n\n# Known\n');
    expect(listHandbookCatalog(dir).sections).toEqual([
      expect.objectContaining({
        id: 'system-unclassified',
        chapters: [expect.objectContaining({ slug: 'known', sectionId: 'system-unclassified' })],
      }),
    ]);
  });

  it('falls back to the first heading, then the slug, and ignores non-contract files', () => {
    writeChapter(dir, '00-heading.md', '# 标题来自正文\n\n内容。\n');
    writeChapter(dir, '01-bare.md', '没有标题的正文。\n');
    writeChapter(dir, 'README.md', '# not a system chapter\n');
    writeChapter(dir, '7-bad-prefix.md', '# single digit prefix\n');
    expect(listHandbookChapters(dir).map((chapter) => chapter.title)).toEqual(['标题来自正文', 'bare']);
  });

  it('refuses file and directory symlinks', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handbook-linked-'));
    try {
      const outside = path.join(outsideDir, 'outside.md');
      fs.writeFileSync(outside, '# Outside\n', 'utf8');
      fs.symlinkSync(outside, path.join(dir, '00-linked.md'));
      fs.writeFileSync(path.join(outsideDir, '00-nested.md'), '# Nested\n');
      fs.symlinkSync(outsideDir, path.join(dir, 'linked-dir'));
      expect(listHandbookChapters(dir)).toEqual([]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('fails closed when an approved root itself is a symlink', () => {
    const repoDir = path.join(dir, 'repo');
    const docsDir = path.join(repoDir, 'docs');
    const outsideHandbook = path.join(dir, 'outside-handbook');
    const outsideLearning = path.join(dir, 'outside-learning');
    fs.mkdirSync(docsDir, { recursive: true });
    fs.mkdirSync(outsideHandbook);
    fs.mkdirSync(outsideLearning);
    writeChapter(outsideHandbook, '00-secret.md', '# handbook secret\n');
    writeChapter(outsideLearning, 'README.md', '# learning secret\n');

    const handbookDir = path.join(docsDir, 'design');
    fs.symlinkSync(outsideHandbook, handbookDir);
    fs.symlinkSync(outsideLearning, path.join(docsDir, 'learning'));
    expect(listHandbookCatalog(handbookDir)).toEqual({ sections: [], chapters: [] });

    fs.unlinkSync(handbookDir);
    fs.mkdirSync(handbookDir);
    expect(listHandbookCatalog(handbookDir).chapters.filter((chapter) => chapter.collection === 'learning')).toEqual(
      [],
    );
  });

  it('uses a reversible path escape so nested and literal delimiter names cannot collide', () => {
    const repoDir = path.join(dir, 'repo');
    const handbookDir = path.join(repoDir, 'docs', 'design');
    const learningDir = path.join(repoDir, 'docs', 'learning');
    fs.mkdirSync(handbookDir, { recursive: true });
    writeChapter(learningDir, 'a--b.md', '# Flat\n');
    writeChapter(learningDir, 'a/b.md', '# Nested\n');

    const learning = listHandbookCatalog(handbookDir).chapters.filter((chapter) => chapter.collection === 'learning');
    expect(learning).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slug: 'a%2D%2Db', route: '/docs/learning/a%252D%252Db' }),
        expect.objectContaining({ slug: 'a--b', route: '/docs/learning/a--b' }),
      ]),
    );
    expect(readHandbookDocument('learning', 'a%2D%2Db', handbookDir)?.title).toBe('Flat');
    expect(readHandbookDocument('learning', 'a--b', handbookDir)?.title).toBe('Nested');
  });

  it('reports duplicate document identities instead of silently hiding both files', () => {
    writeChapter(dir, '00-same.md', '# First\n');
    writeChapter(dir, '01-same.md', '# Second\n');
    expect(() => listHandbookCatalog(dir)).toThrow('duplicate handbook document id(s): system:same');
  });

  it('presents a missing directory as an empty handbook', () => {
    expect(listHandbookCatalog(path.join(dir, 'does-not-exist'))).toEqual({ sections: [], chapters: [] });
  });
});

describe('handbook document reads', () => {
  it('reads collection-qualified documents and strips frontmatter', () => {
    writeChapter(
      dir,
      '02-storage.md',
      '---\ntitle: 存储\nsummary: 三库模型\nsection: system-core\n---\n\n## 中央库\n\n正文。\n',
    );
    const chapter = readHandbookDocument('system', 'storage', dir);
    expect(chapter).toEqual(
      expect.objectContaining({
        id: 'system:storage',
        title: '存储',
        markdown: '## 中央库\n\n正文。\n',
        updatedAtMs: expect.any(Number),
      }),
    );
    expect(readHandbookChapter('storage', dir)?.id).toBe('system:storage');
  });

  it('rejects unknown collections, unknown slugs, and traversal-shaped slugs', () => {
    writeChapter(dir, '00-real.md', '# Real\n');
    expect(readHandbookDocument('system', 'missing', dir)).toBeNull();
    expect(readHandbookDocument('system', '../real', dir)).toBeNull();
    expect(readHandbookDocument('system', 'a/../b', dir)).toBeNull();
    expect(readHandbookDocument('unknown' as 'system', 'real', dir)).toBeNull();
    expect(readHandbookChapter('../real', dir)).toBeNull();
  });
});
