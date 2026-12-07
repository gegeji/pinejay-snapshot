import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

import {
  contentDigest,
  hasLibraryTitle,
  libraryFileKind,
  splitLibraryFile,
  type LibraryFileKind,
} from './library-split.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 8;
const MAX_BOOK_DOCS_TO_INDEX = 600;
const INVENTORY_TTL_MS = 10 * 60_000;
const SPLIT_CACHE_SIZE = 64;

export interface LibraryDoc {
  readonly docId: string;
  readonly path: string;
  readonly book: string;
  readonly kind: LibraryFileKind;
  readonly title: string | null;
}

export interface ReadDoc extends LibraryDoc {
  readonly citationTitle: string | null;
  readonly digest: string;
  readonly paragraphs: readonly string[];
}

export interface LibraryLocator {
  readonly path: string;
  readonly n: number;
  readonly fileDigest: string;
  readonly paragraphDigest: string;
}

export type ResolvedParagraph =
  | { readonly status: 'valid'; readonly doc: ReadDoc; readonly n: number }
  | { readonly status: 'missing'; readonly doc: ReadDoc | null };

export interface LibrarySearchHit {
  readonly docId: string;
  readonly path: string;
  readonly book: string;
  readonly title: string | null;
  readonly n: number | null;
  readonly text: string | null;
}

interface FileRow {
  doc_id: string;
  path: string;
  book: string;
  kind: LibraryFileKind;
  size: number;
  mtime_ms: number;
  digest: string | null;
  title: string | null;
  indexed_digest: string | null;
}

export function libraryDocId(relativePath: string): string {
  return contentDigest(`library:${relativePath}`).slice(0, 24);
}

function toDoc(row: FileRow): LibraryDoc {
  return { docId: row.doc_id, path: row.path, book: row.book, kind: row.kind, title: row.title };
}

function ftsPhrase(query: string): string {
  return `"${query.replace(/"/g, '""')}"`;
}

function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export class Library {
  private lastInventoryAt = 0;
  private readonly cache = new Map<string, { key: string; doc: ReadDoc }>();

  constructor(
    private readonly db: Database.Database,
    private readonly root: () => string,
    private readonly now: () => number = Date.now,
  ) {}

  private realRoot(): string | null {
    try {
      return fs.realpathSync(this.root());
    } catch {
      return null;
    }
  }

  safeAbsolute(relativePath: string): string | null {
    const root = this.realRoot();
    if (!root || path.isAbsolute(relativePath)) return null;
    const candidate = path.resolve(root, relativePath);
    let real: string;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      return null;
    }
    return real.startsWith(root + path.sep) ? real : null;
  }

  refreshInventory(): void {
    const root = this.realRoot();
    if (!root) return;
    const found = new Map<string, { book: string; kind: LibraryFileKind; size: number; mtimeMs: number }>();
    let books: fs.Dirent[];
    try {
      books = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const book of books) {
      if (book.name.startsWith('.')) continue;
      const bookPath = path.join(root, book.name);
      const files: { rel: string; kind: LibraryFileKind; size: number; mtimeMs: number }[] = [];
      const visit = (dir: string, depth: number) => {
        if (depth > MAX_DEPTH) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          const full = path.join(dir, entry.name);
          let real = full;
          if (entry.isSymbolicLink()) {
            try {
              real = fs.realpathSync(full);
            } catch {
              continue;
            }
            if (!real.startsWith(root + path.sep)) continue;
          }
          let stat: fs.Stats;
          try {
            stat = fs.statSync(real);
          } catch {
            continue;
          }
          if (stat.isDirectory()) {
            if (!entry.isSymbolicLink()) visit(full, depth + 1);
            continue;
          }
          const kind = libraryFileKind(entry.name);
          if (!kind || !stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
          files.push({ rel: path.relative(root, full), kind, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) });
        }
      };
      if (book.isDirectory()) visit(bookPath, 1);
      else continue;
      const hasHtml = files.some((file) => file.kind === 'html');
      for (const file of files) {
        if (hasHtml && file.kind === 'text') continue;
        found.set(file.rel, { book: book.name, kind: file.kind, size: file.size, mtimeMs: file.mtimeMs });
      }
    }
    const existing = new Map(
      (this.db.prepare('SELECT * FROM library_files').all() as FileRow[]).map((row) => [row.path, row]),
    );
    const upsert = this.db.prepare(
      `INSERT INTO library_files (doc_id, path, book, kind, size, mtime_ms) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET book = excluded.book, kind = excluded.kind, size = excluded.size,
         mtime_ms = excluded.mtime_ms, digest = NULL, indexed_digest = NULL`,
    );
    const remove = this.db.prepare('DELETE FROM library_files WHERE doc_id = ?');
    const unindex = this.db.prepare('DELETE FROM library_paragraphs WHERE doc_id = ?');
    const reindex: string[] = [];
    this.db.transaction(() => {
      for (const [rel, file] of found) {
        const row = existing.get(rel);
        if (row && row.size === file.size && row.mtime_ms === file.mtimeMs && row.kind === file.kind) continue;
        if (row) {
          unindex.run(row.doc_id);
          if (row.indexed_digest) reindex.push(row.doc_id);
        }
        upsert.run(libraryDocId(rel), rel, file.book, file.kind, file.size, file.mtimeMs);
      }
      for (const [rel, row] of existing) {
        if (found.has(rel)) continue;
        remove.run(row.doc_id);
        unindex.run(row.doc_id);
      }
    })();
    for (const docId of reindex) {
      const doc = this.read(docId);
      if (doc) this.index(doc);
    }
    this.lastInventoryAt = this.now();
  }

  private ensureInventory(): void {
    if (this.now() - this.lastInventoryAt > INVENTORY_TTL_MS) this.refreshInventory();
  }

  private row(docId: string): FileRow | null {
    return (this.db.prepare('SELECT * FROM library_files WHERE doc_id = ?').get(docId) as FileRow | undefined) ?? null;
  }

  docById(docId: string): LibraryDoc | null {
    this.ensureInventory();
    const row = this.row(docId);
    return row ? toDoc(row) : null;
  }

  docByPath(relativePath: string): LibraryDoc | null {
    this.ensureInventory();
    const row = this.db.prepare('SELECT * FROM library_files WHERE path = ?').get(relativePath) as FileRow | undefined;
    return row ? toDoc(row) : null;
  }

  read(docId: string): ReadDoc | null {
    const row = this.row(docId);
    if (!row) return null;
    const absolute = this.safeAbsolute(row.path);
    if (!absolute) return null;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const key = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    const cached = this.cache.get(docId);
    if (cached && cached.key === key) return cached.doc;
    const bytes = fs.readFileSync(absolute);
    const digest = contentDigest(bytes);
    const split = splitLibraryFile(row.kind, bytes.toString('utf8'));
    const fileTitle = path.basename(row.path).replace(/\.[^.]+$/, '');
    const title = [split.title, row.title, fileTitle].find(hasLibraryTitle) ?? row.book;
    const isMagazineIndex = /(?:^|\/)feed_\d+\/article_\d+\/index(?:_u\d+)?\.html$/i.test(row.path);
    const citationTitle = isMagazineIndex ? split.title : title;
    const doc: ReadDoc = { ...toDoc(row), title, citationTitle, digest, paragraphs: split.paragraphs };
    this.db
      .prepare('UPDATE library_files SET digest = ?, title = ?, size = ?, mtime_ms = ? WHERE doc_id = ?')
      .run(digest, title, stat.size, Math.trunc(stat.mtimeMs), docId);
    this.cache.delete(docId);
    this.cache.set(docId, { key, doc });
    if (this.cache.size > SPLIT_CACHE_SIZE) this.cache.delete(this.cache.keys().next().value as string);
    return doc;
  }

  private index(doc: ReadDoc): void {
    const row = this.row(doc.docId);
    if (row?.indexed_digest === doc.digest) return;
    const insert = this.db.prepare('INSERT INTO library_paragraphs (doc_id, n, text) VALUES (?, ?, ?)');
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM library_paragraphs WHERE doc_id = ?').run(doc.docId);
      doc.paragraphs.forEach((text, n) => insert.run(doc.docId, n, text));
      this.db.prepare('UPDATE library_files SET indexed_digest = ? WHERE doc_id = ?').run(doc.digest, doc.docId);
    })();
  }

  indexBook(book: string): number {
    this.ensureInventory();
    const rows = this.db
      .prepare('SELECT doc_id FROM library_files WHERE book = ? ORDER BY path LIMIT ?')
      .all(book, MAX_BOOK_DOCS_TO_INDEX) as { doc_id: string }[];
    for (const row of rows) {
      const doc = this.read(row.doc_id);
      if (doc) this.index(doc);
    }
    return rows.length;
  }

  ensureBookIndexed(book: string): void {
    const pending = this.db
      .prepare(
        "SELECT 1 FROM library_files WHERE book = ? AND (indexed_digest IS NULL OR indexed_digest <> COALESCE(digest, '')) LIMIT 1",
      )
      .get(book);
    if (pending) this.indexBook(book);
  }

  books(query = ''): { book: string; documents: number }[] {
    this.ensureInventory();
    return this.db
      .prepare(
        `SELECT book, COUNT(*) AS documents FROM library_files WHERE book LIKE ? ESCAPE '\\' GROUP BY book ORDER BY book`,
      )
      .all(likePattern(query)) as { book: string; documents: number }[];
  }

  search(query: string, options: { book?: string; limit?: number } = {}): LibrarySearchHit[] {
    this.ensureInventory();
    const first = this.searchOnce(query, options);
    let stale = false;
    for (const docId of new Set(first.filter((hit) => hit.n !== null).map((hit) => hit.docId))) {
      const doc = this.read(docId);
      if (doc && this.row(docId)?.indexed_digest !== doc.digest) {
        this.index(doc);
        stale = true;
      } else if (!doc) {
        this.db.prepare('DELETE FROM library_paragraphs WHERE doc_id = ?').run(docId);
        stale = true;
      }
    }
    return stale ? this.searchOnce(query, options) : first;
  }

  private searchOnce(query: string, options: { book?: string; limit?: number }): LibrarySearchHit[] {
    const q = query.trim();
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
    if (!q) return [];
    if (options.book) this.indexBook(options.book);
    const like = likePattern(q);
    const titleRows = this.db
      .prepare(
        `SELECT * FROM library_files WHERE (title LIKE ? ESCAPE '\\' OR book LIKE ? ESCAPE '\\')
         ${options.book ? 'AND book = ?' : ''} ORDER BY path LIMIT ?`,
      )
      .all(...(options.book ? [like, like, options.book, limit] : [like, like, limit])) as FileRow[];
    const hits: LibrarySearchHit[] = titleRows.map((row) => ({ ...toDoc(row), n: null, text: null }));
    const bookFilter = options.book ? 'AND f.book = ?' : '';
    const textRows = (
      [...q].length >= 3
        ? this.db
            .prepare(
              `SELECT p.doc_id, p.n, p.text FROM library_paragraphs p JOIN library_files f ON f.doc_id = p.doc_id
               WHERE library_paragraphs MATCH ? ${bookFilter} LIMIT ?`,
            )
            .all(...(options.book ? [ftsPhrase(q), options.book, limit] : [ftsPhrase(q), limit]))
        : this.db
            .prepare(
              `SELECT p.doc_id, p.n, p.text FROM library_paragraphs p JOIN library_files f ON f.doc_id = p.doc_id
               WHERE p.text LIKE ? ESCAPE '\\' ${bookFilter} LIMIT ?`,
            )
            .all(...(options.book ? [like, options.book, limit] : [like, limit]))
    ) as { doc_id: string; n: number; text: string }[];
    for (const row of textRows) {
      const file = this.row(row.doc_id);
      if (!file) continue;
      hits.push({ ...toDoc(file), n: Number(row.n), text: row.text });
    }
    return hits.slice(0, limit);
  }

  resolve(locator: LibraryLocator): ResolvedParagraph {
    const listed = this.docByPath(locator.path);
    const doc = listed ? this.read(listed.docId) : null;
    if (!doc) return { status: 'missing', doc: null };
    if (doc.digest === locator.fileDigest && locator.n < doc.paragraphs.length) {
      return { status: 'valid', doc, n: locator.n };
    }
    let best: number | null = null;
    doc.paragraphs.forEach((text, n) => {
      if (contentDigest(text) !== locator.paragraphDigest) return;
      if (best === null || Math.abs(n - locator.n) < Math.abs(best - locator.n)) best = n;
    });
    return best === null ? { status: 'missing', doc } : { status: 'valid', doc, n: best };
  }
}
