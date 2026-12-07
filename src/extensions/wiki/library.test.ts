import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { prepareLibraryCitation } from './citations.js';
import { openWikiDb } from './db.js';
import { Library } from './library.js';
import { contentDigest, splitHtml, splitText } from './library-split.js';

let root: string;
let library: Library;
let outside: string;

function write(rel: string, content: string): void {
  const file = path.join(root, 'epub', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const ARTICLE = `<!doctype html><html><head><title>Invented article</title><style>p{}</style></head>
<body><nav><a>Contents</a></nav><h1>Invented article</h1>
<p>First paragraph about <em>glass</em> frogs.</p>
<div><p>Second paragraph.</p>Loose text beside it.</div>
<ul><li><p>List item one.</p></li><li>List item two.</li></ul>
<blockquote>A quoted line.</blockquote><script>ignored()</script><img src="x.png"></body></html>`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-library-'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-outside-'));
  write('Glass Magazine/feed_1/article_0/index.html', ARTICLE);
  write('Old Book/chapter_01.txt', 'One line\nanother line\n');
  write('Mixed Book/chapter_01.txt', 'Text copy.');
  write('Mixed Book/ch1.html', '<p>HTML copy.</p>');
  library = new Library(openWikiDb(':memory:'), () => path.join(root, 'epub'));
  library.refreshInventory();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('splitting library files', () => {
  it('counts innermost blocks and loose text, and drops navigation, scripts and images', () => {
    const doc = splitHtml(ARTICLE);
    expect(doc.title).toBe('Invented article');
    expect(doc.paragraphs).toEqual([
      'Invented article',
      'First paragraph about glass frogs.',
      'Second paragraph.',
      'Loose text beside it.',
      'List item one.',
      'List item two.',
      'A quoted line.',
    ]);
  });

  it.each([
    ['<h1>A <em>field</em> guide</h1>', 'A field guide'],
    ['<h1>Unknown</h1><h2>Notes from the estuary</h2>', 'Notes from the estuary'],
  ])('uses the article heading when a magazine title is unknown', (headings, expected) => {
    const rel = 'Glass Magazine/feed_2/article_4/index.html';
    write(rel, `<title> Unknown </title>${headings}<p>Magazine text.</p>`);
    const db = openWikiDb(':memory:');
    const catalog = new Library(db, () => path.join(root, 'epub'));
    catalog.refreshInventory();
    db.prepare('UPDATE library_files SET title = ? WHERE path = ?').run('Unknown', rel);
    const citation = prepareLibraryCitation(catalog, { path: rel, n: 0 });
    expect(citation.locator.docTitle).toBe(expected);
    expect(citation.title).toBe(`${expected}，Glass Magazine`);
    db.close();
  });

  it.each([
    ['feed_2/article_4/index.html', 'Issue title'],
    ['feed_2/article_4/index_u46.html', 'Issue title'],
    ['feed_2/article_4/Estuary.html', 'Estuary，Issue title'],
    ['notes/index.html', 'index，Issue title'],
  ])('labels an untitled citation from %s', (file, expected) => {
    const rel = 'Glass Magazine/' + file;
    write(rel, '<title>Unknown</title><p>Magazine text.</p>');
    const db = openWikiDb(':memory:');
    const catalog = new Library(db, () => path.join(root, 'epub'));
    catalog.refreshInventory();
    db.prepare('UPDATE library_files SET title = ? WHERE path = ?').run(path.basename(file, '.html'), rel);
    const citation = prepareLibraryCitation(catalog, { path: rel, n: 0, bookTitle: 'Issue title' });
    expect(citation.title).toBe(expected);
    expect(citation.quoted).toBe('Magazine text.');
    expect(citation.locator.path).toBe(rel);
    db.close();
  });

  it('splits plain text at blank lines, or at every line when there is none', () => {
    expect(splitText('a\nb\n\nc').paragraphs).toEqual(['a b', 'c']);
    expect(splitText('a\nb\nc').paragraphs).toEqual(['a', 'b', 'c']);
  });

  it('reads a book kept both ways from its HTML only', () => {
    expect(library.books('Mixed')).toEqual([{ book: 'Mixed Book', documents: 1 }]);
    expect(library.docByPath('Mixed Book/chapter_01.txt')).toBeNull();
  });
});

describe('one paragraph number everywhere', () => {
  it('gives the same paragraph in reading, search and resolving a citation', () => {
    const doc = library.read(library.docByPath('Glass Magazine/feed_1/article_0/index.html')!.docId)!;
    const hit = library.search('glass frogs', { book: 'Glass Magazine' }).find((entry) => entry.n !== null)!;
    expect(hit.n).toBe(1);
    expect(doc.paragraphs[hit.n!]).toBe(hit.text);
    const resolved = library.resolve({
      path: doc.path,
      n: 1,
      fileDigest: doc.digest,
      paragraphDigest: contentDigest(doc.paragraphs[1]!),
    });
    expect(resolved).toMatchObject({ status: 'valid', n: 1 });
  });

  it('finds a moved paragraph by its text after the file changes, and marks it missing when the text is gone', () => {
    const rel = 'Glass Magazine/feed_1/article_0/index.html';
    const before = library.read(library.docByPath(rel)!.docId)!;
    const locator = {
      path: rel,
      n: 1,
      fileDigest: before.digest,
      paragraphDigest: contentDigest(before.paragraphs[1]!),
    };
    write(rel, ARTICLE.replace('<h1>Invented article</h1>', '<h1>Invented article</h1><p>A new opening.</p>'));
    library.refreshInventory();
    expect(library.resolve(locator)).toMatchObject({ status: 'valid', n: 2 });
    write(rel, ARTICLE.replace('First paragraph about <em>glass</em> frogs.', 'Rewritten.'));
    library.refreshInventory();
    expect(library.resolve(locator).status).toBe('missing');
  });
});

describe('search across all books stays in step with the files', () => {
  it('no longer returns an old paragraph number after a paragraph is inserted at the start', () => {
    const rel = 'Glass Magazine/feed_1/article_0/index.html';
    expect(library.search('glass frogs', { book: 'Glass Magazine' }).find((hit) => hit.n !== null)?.n).toBe(1);
    write(rel, ARTICLE.replace('<h1>Invented article</h1>', '<h1>Invented article</h1><p>A new opening.</p>'));
    const hit = library.search('glass frogs').find((entry) => entry.n !== null)!;
    expect(hit.n).toBe(2);
    expect(library.read(hit.docId)!.paragraphs[hit.n!]).toBe(hit.text);
    library.refreshInventory();
    write(rel, ARTICLE.replace('<h1>Invented article</h1>', '<p>One.</p><p>Two.</p><h1>Invented article</h1>'));
    library.refreshInventory();
    expect(library.search('glass frogs').find((entry) => entry.n !== null)?.n).toBe(3);
  });

  it('finds a book that was only read or cited, without naming the book', () => {
    expect(library.search('glass frogs').filter((hit) => hit.n !== null)).toEqual([]);
    const doc = library.read(library.docByPath('Glass Magazine/feed_1/article_0/index.html')!.docId)!;
    library.ensureBookIndexed(doc.book);
    expect(library.search('glass frogs').find((hit) => hit.n !== null)).toMatchObject({ n: 1 });
  });
});

describe('paths outside the library', () => {
  it('refuses relative escapes, absolute paths and links that point out', () => {
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'epub', 'Old Book', 'chapter_02.txt'));
    fs.symlinkSync(outside, path.join(root, 'epub', 'Linked Book'));
    library.refreshInventory();
    expect(library.safeAbsolute('../../etc/passwd')).toBeNull();
    expect(library.safeAbsolute(path.join(outside, 'secret.txt'))).toBeNull();
    expect(library.safeAbsolute('Old Book/chapter_02.txt')).toBeNull();
    expect(library.docByPath('Old Book/chapter_02.txt')).toBeNull();
    expect(library.books('Linked')).toEqual([]);
    expect(library.safeAbsolute('Old Book/chapter_01.txt')).not.toBeNull();
  });
});
