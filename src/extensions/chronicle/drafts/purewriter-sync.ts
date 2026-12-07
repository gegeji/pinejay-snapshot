import { createHash } from 'node:crypto';

import SevenZip, { type SevenZipModuleFactory } from '7z-wasm';
import Database from 'better-sqlite3';

const SUPPORTED_FORMATS: ReadonlySet<string> = new Set(['1']);
const SUPPORTED_SCHEMAS: ReadonlySet<number> = new Set([30]);

export class DraftSourceFormatError extends Error {
  override readonly name = 'DraftSourceFormatError';
}

export interface SyncFolderFiles {
  publisherId: string;
  base: Uint8Array;
  delta: Uint8Array | null;
  deviceJson: string | null;
}

export interface SyncArticle {
  id: string;
  title: string;
  content: string;
  folderId: string;
  updateTime: number;
  titleUpdateTime: number;
  folderIdUpdateTime: number;
  createTime: number;
}

export interface SyncBook {
  id: string;
  name: string;
}

export interface SyncFolderSnapshot {
  publisherId: string;
  deviceLabel: string;
  snapshotTime: number;
  books: SyncBook[];
  articles: SyncArticle[];
  gone: Array<{ id: string; at: number }>;
}

export const ARCHIVE_LIMITS = { archiveBytes: 64 * 1024 * 1024, unpackedBytes: 256 * 1024 * 1024, entries: 16 };

export async function unpack(
  archive: Uint8Array,
  limits: typeof ARCHIVE_LIMITS = ARCHIVE_LIMITS,
): Promise<Map<string, Uint8Array>> {
  if (archive.length > limits.archiveBytes) throw new DraftSourceFormatError('archive is too large');
  // The decoder runs as a command line and sets the exit code of the whole process.
  const exitCode = process.exitCode;
  try {
    const listing: string[] = [];
    const zip = await (SevenZip as unknown as SevenZipModuleFactory)({
      print: (line: string) => listing.push(line),
      printErr: () => {},
    });
    zip.FS.writeFile('/in.7z', archive);
    zip.callMain(['l', '-slt', '-t7z', '/in.7z']);
    const sizes = listing.flatMap((line) => {
      const m = /^Size = (\d+)$/.exec(line.trim());
      return m ? [Number(m[1])] : [];
    });
    if (sizes.length === 0) throw new DraftSourceFormatError('archive lists no files');
    if (sizes.length > limits.entries) throw new DraftSourceFormatError('archive holds too many files');
    if (sizes.reduce((a, b) => a + b, 0) > limits.unpackedBytes) {
      throw new DraftSourceFormatError('archive unpacks too large');
    }
    zip.FS.mkdir('/out');
    zip.callMain(['x', '-t7z', '/in.7z', '-o/out', '-y', '-bso0', '-bsp0', '-bse0']);
    const files = new Map<string, Uint8Array>();
    for (const name of zip.FS.readdir('/out')) {
      if (name !== '.' && name !== '..') files.set(name, zip.FS.readFile(`/out/${name}`));
    }
    if (files.size === 0) throw new DraftSourceFormatError('archive holds no files');
    return files;
  } finally {
    process.exitCode = exitCode;
  }
}

function plainTables(db: Database.Database): Database.Database {
  const odd = read(
    'schema',
    () =>
      db
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'view' OR (type = 'table' AND sql LIKE 'CREATE VIRTUAL%') LIMIT 1`,
        )
        .get() as { name: string } | undefined,
  );
  const generated = odd
    ? undefined
    : read('schema', () =>
        (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).find(
          ({ name }) =>
            (db.prepare('SELECT hidden FROM pragma_table_xinfo(?)').all(name) as Array<{ hidden: number }>).some(
              (c) => c.hidden === 2 || c.hidden === 3,
            ),
        ),
      );
  if (odd || generated) {
    db.close();
    throw new DraftSourceFormatError(
      `database holds a view, virtual table or generated column: ${(odd ?? generated)!.name}`,
    );
  }
  return db;
}

function md5(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('hex');
}

function checkedDatabase(files: Map<string, Uint8Array>, name: (file: string) => boolean): Uint8Array {
  const entry = [...files.entries()].find(([file]) => name(file));
  if (!entry) throw new DraftSourceFormatError('archive has no database');
  const sum = files.get('MD5V2');
  if (!sum) throw new DraftSourceFormatError('archive has no checksum');
  if (Buffer.from(sum).toString('ascii').trim() !== md5(entry[1])) {
    throw new DraftSourceFormatError('database does not match its checksum');
  }
  return entry[1];
}

const ARTICLE_COLUMNS =
  'id, title, content, folderId, updateTime, titleUpdateTime, folderIdUpdateTime, createTime, deleted, deletedTime';

interface ArticleRow extends SyncArticle {
  deleted: number;
  deletedTime: number;
}

function read<T>(what: string, run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof DraftSourceFormatError) throw err;
    throw new DraftSourceFormatError(`cannot read ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function deviceLabel(deviceJson: string | null): string {
  try {
    const parsed = JSON.parse(deviceJson ?? '{}') as { device?: unknown };
    const device = typeof parsed.device === 'string' ? parsed.device : '';
    if (device.startsWith('iPhone')) return '手机';
    if (device.startsWith('iPad')) return '平板';
    return device.split(' ')[0] ?? '';
  } catch {
    return '';
  }
}

export async function readSyncFolder(
  files: SyncFolderFiles,
  keep: (books: SyncBook[]) => string | null,
): Promise<SyncFolderSnapshot> {
  try {
    return await readSyncFiles(files, keep);
  } catch (err) {
    if (err instanceof DraftSourceFormatError) throw err;
    throw new DraftSourceFormatError(`cannot read sync files: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function readSyncFiles(
  files: SyncFolderFiles,
  keep: (books: SyncBook[]) => string | null,
): Promise<SyncFolderSnapshot> {
  const baseFiles = await unpack(files.base);
  const baseBytes = checkedDatabase(
    baseFiles,
    (file) => file.startsWith('PureWriterBackup-Base-') && file.endsWith('.db'),
  );
  const base = plainTables(new Database(Buffer.from(baseBytes), { readonly: true }));
  let delta: Database.Database | null = null;
  try {
    const version = base.pragma('user_version', { simple: true }) as number;
    if (!SUPPORTED_SCHEMAS.has(version)) throw new DraftSourceFormatError(`unknown schema version ${version}`);

    let snapshotTime = 0;
    if (files.delta) {
      const deltaFiles = await unpack(files.delta);
      delta = plainTables(
        new Database(Buffer.from(checkedDatabase(deltaFiles, (file) => file === 'Delta.db')), { readonly: true }),
      );
      const meta = new Map(
        read(
          'delta metadata',
          () => delta!.prepare('SELECT key, value FROM DeltaMeta').all() as Array<{ key: string; value: string }>,
        ).map((row) => [row.key, row.value]),
      );
      if (!SUPPORTED_FORMATS.has(meta.get('format') ?? '')) {
        throw new DraftSourceFormatError(`unknown delta format ${meta.get('format') ?? ''}`);
      }
      if (!SUPPORTED_SCHEMAS.has(Number(meta.get('schemaVersion')))) {
        throw new DraftSourceFormatError(`unknown delta schema ${meta.get('schemaVersion') ?? ''}`);
      }
      if (meta.get('baseMd5') !== md5(baseBytes)) throw new DraftSourceFormatError('delta belongs to another base');
      snapshotTime = Number(meta.get('snapshotTime')) || 0;
    }

    const folderRows = (db: Database.Database) =>
      read(
        'books',
        () => db.prepare('SELECT id, name, deleted FROM Folder').all() as Array<SyncBook & { deleted: number }>,
      );
    const folders = new Map(folderRows(base).map((f) => [f.id, f]));
    if (delta) {
      for (const f of folderRows(delta)) folders.set(f.id, f);
      for (const { id } of read(
        'removed books',
        () => delta!.prepare('SELECT id FROM Removed_Folder').all() as Array<{ id: string }>,
      )) {
        folders.delete(id);
      }
    }
    const books = [...folders.values()].filter((f) => !f.deleted).map(({ id, name }) => ({ id, name }));
    const bookId = keep(books);

    const articles = new Map<string, SyncArticle>();
    const gone = new Map<string, number>();
    const remove = (id: string, at: number) => {
      articles.delete(id);
      gone.set(id, at);
    };
    const select = `SELECT ${ARTICLE_COLUMNS} FROM Article WHERE folderId = ?`;
    const take = (db: Database.Database) => {
      const moved = read(
        'moved articles',
        () =>
          db
            .prepare('SELECT id, folderIdUpdateTime, deletedTime, updateTime FROM Article WHERE folderId <> ?')
            .all(bookId) as Array<{ id: string; folderIdUpdateTime: number; deletedTime: number; updateTime: number }>,
      );
      for (const row of moved) {
        remove(row.id, Math.max(row.folderIdUpdateTime, row.deletedTime) || row.updateTime);
      }
      for (const { deleted, deletedTime, ...row } of read(
        'articles',
        () => db.prepare(select).all(bookId) as ArticleRow[],
      )) {
        if (deleted) {
          remove(row.id, Math.max(deletedTime, row.updateTime));
        } else {
          articles.set(row.id, row);
          gone.delete(row.id);
        }
      }
    };
    if (bookId) {
      take(base);
      if (delta) {
        const removed = read(
          'removed articles',
          () => delta!.prepare('SELECT id FROM Removed_Article').all() as Array<{ id: string }>,
        );
        for (const { id } of removed) remove(id, snapshotTime);
        take(delta);
      }
    }
    return {
      publisherId: files.publisherId,
      deviceLabel: deviceLabel(files.deviceJson),
      snapshotTime,
      books,
      articles: [...articles.values()],
      gone: [...gone].map(([id, at]) => ({ id, at })),
    };
  } finally {
    base.close();
    delta?.close();
  }
}

export interface MergedArticle extends SyncArticle {
  variants: Array<{ deviceLabel: string; content: string }> | null;
}

export function mergeSnapshots(snapshots: readonly SyncFolderSnapshot[]): MergedArticle[] {
  const merged = new Map<string, MergedArticle>();
  for (const snapshot of snapshots) {
    for (const article of snapshot.articles) {
      const current = merged.get(article.id);
      if (!current) {
        merged.set(article.id, { ...article, variants: null });
        continue;
      }
      const titled = article.titleUpdateTime > current.titleUpdateTime ? article : current;
      const folderIdUpdateTime = Math.max(article.folderIdUpdateTime, current.folderIdUpdateTime);
      if (article.updateTime > current.updateTime) {
        merged.set(article.id, {
          ...article,
          title: titled.title,
          titleUpdateTime: titled.titleUpdateTime,
          folderIdUpdateTime,
          variants: null,
        });
      } else {
        current.title = titled.title;
        current.titleUpdateTime = titled.titleUpdateTime;
        current.folderIdUpdateTime = folderIdUpdateTime;
      }
    }
  }
  for (const snapshot of snapshots) {
    for (const { id, at } of snapshot.gone) {
      const article = merged.get(id);
      if (article && at >= Math.max(article.updateTime, article.folderIdUpdateTime)) merged.delete(id);
    }
  }
  for (const article of merged.values()) {
    const holders = snapshots.flatMap((snapshot) => {
      const found = snapshot.articles.find((a) => a.id === article.id && a.updateTime === article.updateTime);
      return found ? [{ deviceLabel: snapshot.deviceLabel, content: found.content }] : [];
    });
    if (new Set(holders.map((h) => h.content)).size > 1) article.variants = holders;
  }
  return [...merged.values()];
}
