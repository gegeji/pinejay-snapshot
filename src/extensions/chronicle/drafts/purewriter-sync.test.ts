import { createHash } from 'node:crypto';

import SevenZip, { type SevenZipModuleFactory } from '7z-wasm';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import {
  ARCHIVE_LIMITS,
  DraftSourceFormatError,
  mergeSnapshots,
  readSyncFolder,
  unpack,
  type SyncFolderSnapshot,
} from './purewriter-sync.js';

const ARTICLE = `CREATE TABLE Article (id TEXT PRIMARY KEY, title TEXT, content TEXT, folderId TEXT,
  updateTime INTEGER, titleUpdateTime INTEGER, createTime INTEGER, deleted INTEGER,
  folderIdUpdateTime INTEGER DEFAULT 0, deletedTime INTEGER DEFAULT 0)`;
const FOLDER = 'CREATE TABLE Folder (id TEXT PRIMARY KEY, name TEXT, deleted INTEGER)';

type Row = [string, string, string, string, number, number, number, number];

function database(setup: (db: Database.Database) => void, version = 30): Buffer {
  const db = new Database(':memory:');
  db.pragma(`user_version = ${version}`);
  db.exec(ARTICLE);
  db.exec(FOLDER);
  setup(db);
  const bytes = db.serialize();
  db.close();
  return bytes;
}

const insert = (db: Database.Database, rows: Row[]) => {
  for (const row of rows)
    db.prepare(
      'INSERT INTO Article (id, title, content, folderId, updateTime, titleUpdateTime, createTime, deleted) VALUES (?,?,?,?,?,?,?,?)',
    ).run(...row);
};

async function archive(files: Record<string, Uint8Array | string>): Promise<Uint8Array> {
  const zip = await (SevenZip as unknown as SevenZipModuleFactory)({ print: () => {}, printErr: () => {} });
  zip.FS.mkdir('/w');
  zip.FS.chdir('/w');
  for (const [name, data] of Object.entries(files)) zip.FS.writeFile(name, data);
  zip.callMain(['a', '-t7z', '/out.7z', ...Object.keys(files), '-bso0', '-bsp0']);
  return zip.FS.readFile('/out.7z');
}

const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('hex');

async function baseArchive(db: Buffer): Promise<Uint8Array> {
  return archive({ 'PureWriterBackup-Base-aa.db': db, MD5V2: md5(db) });
}

function deltaDb(baseDb: Buffer, setup: (db: Database.Database) => void, meta: Record<string, string> = {}): Buffer {
  return database((db) => {
    db.exec('CREATE TABLE DeltaMeta (key TEXT PRIMARY KEY, value TEXT)');
    db.exec('CREATE TABLE Removed_Article (id TEXT PRIMARY KEY)');
    db.exec('CREATE TABLE Removed_Folder (id TEXT PRIMARY KEY)');
    const values = { format: '1', schemaVersion: '30', baseMd5: md5(baseDb), snapshotTime: '5000', ...meta };
    for (const [k, v] of Object.entries(values)) db.prepare('INSERT INTO DeltaMeta VALUES (?,?)').run(k, v);
    setup(db);
  });
}

const baseDb = () =>
  database((db) => {
    db.prepare('INSERT INTO Folder VALUES (?,?,0)').run('book', '示例书');
    db.prepare('INSERT INTO Folder VALUES (?,?,0)').run('other', '别的书');
    insert(db, [
      ['a1', '', '第一篇', 'book', 100, 0, 50, 0],
      ['a2', '', '第二篇', 'book', 100, 0, 50, 0],
      ['secret', '', '别的书里的文章', 'other', 100, 0, 50, 0],
    ]);
  });

const keep = () => 'book';

describe('readSyncFolder', () => {
  it('lays the delta over the base and keeps only the chosen book', async () => {
    const base = baseDb();
    const delta = deltaDb(base, (db) => {
      insert(db, [
        ['a1', '新标题', '第一篇，改过了', 'book', 200, 150, 50, 0],
        ['a3', '', '新文章', 'book', 300, 0, 300, 0],
        ['a2', '', '第二篇', 'other', 100, 0, 50, 0],
      ]);
    });
    const result = await readSyncFolder(
      {
        publisherId: 'p',
        base: await baseArchive(base),
        delta: await archive({ 'Delta.db': delta, MD5V2: md5(delta) }),
        deviceJson: '{"device":"iPhone19,2 (4e83)"}',
      },
      keep,
    );
    expect(result.deviceLabel).toBe('手机');
    expect(result.snapshotTime).toBe(5000);
    expect(result.articles.map((a) => [a.id, a.content]).sort()).toEqual([
      ['a1', '第一篇，改过了'],
      ['a3', '新文章'],
    ]);
    expect(JSON.stringify(result.articles)).not.toContain('别的书里的文章');
  });

  it('drops articles the delta removes or marks deleted', async () => {
    const base = baseDb();
    const delta = deltaDb(base, (db) => {
      db.prepare('INSERT INTO Removed_Article VALUES (?)').run('a1');
      insert(db, [['a2', '', '第二篇', 'book', 200, 0, 50, 1]]);
    });
    const result = await readSyncFolder(
      {
        publisherId: 'p',
        base: await baseArchive(base),
        delta: await archive({ 'Delta.db': delta, MD5V2: md5(delta) }),
        deviceJson: null,
      },
      keep,
    );
    expect(result.articles).toEqual([]);
  });

  it('reports what left the book without reading the text of other books', async () => {
    const base = database((db) => {
      db.prepare('INSERT INTO Folder VALUES (?,?,0)').run('book', '示例书');
      insert(db, [['a1', '', '在书里', 'book', 100, 0, 50, 0]]);
      db.prepare(
        `INSERT INTO Article (id, title, content, folderId, updateTime, titleUpdateTime, createTime, deleted, folderIdUpdateTime)
         VALUES ('a2','','移到废纸篓','PW_Trash',100,0,50,0,300)`,
      ).run();
    });
    const result = await readSyncFolder(
      { publisherId: 'p', base: await baseArchive(base), delta: null, deviceJson: null },
      keep,
    );
    expect(result.gone).toEqual([{ id: 'a2', at: 300 }]);
    expect(JSON.stringify(result)).not.toContain('移到废纸篓');
  });

  it('uses the delete time or the last edit when a row has no move time', async () => {
    const base = database((db) => {
      db.prepare('INSERT INTO Folder VALUES (?,?,0)').run('book', '示例书');
      db.prepare(
        `INSERT INTO Article (id, title, content, folderId, updateTime, titleUpdateTime, createTime, deleted, folderIdUpdateTime, deletedTime)
         VALUES ('a1','','x','other',100,0,50,1,0,300), ('a2','','y','other',200,0,50,0,0,0)`,
      ).run();
    });
    const result = await readSyncFolder(
      { publisherId: 'p', base: await baseArchive(base), delta: null, deviceJson: null },
      keep,
    );
    expect(result.gone.sort((x, y) => x.id.localeCompare(y.id))).toEqual([
      { id: 'a1', at: 300 },
      { id: 'a2', at: 200 },
    ]);
  });

  it('refuses an unknown schema version', async () => {
    const base = database(() => {}, 31);
    await expect(
      readSyncFolder({ publisherId: 'p', base: await baseArchive(base), delta: null, deviceJson: null }, keep),
    ).rejects.toBeInstanceOf(DraftSourceFormatError);
  });

  it('reads only 7z archives, whose listed sizes are what they unpack to', async () => {
    const zip = await (SevenZip as unknown as SevenZipModuleFactory)({ print: () => {}, printErr: () => {} });
    zip.FS.writeFile('/a.db', new Uint8Array(4096));
    zip.callMain(['a', '-tgzip', '/out.gz', '/a.db', '-bso0', '-bsp0']);
    await expect(unpack(zip.FS.readFile('/out.gz'))).rejects.toBeInstanceOf(DraftSourceFormatError);
  });

  it('refuses a table with a generated column', async () => {
    const base = database((db) =>
      db.exec('CREATE TABLE Extra (a TEXT, b TEXT GENERATED ALWAYS AS (upper(a)) VIRTUAL)'),
    );
    await expect(
      readSyncFolder({ publisherId: 'p', base: await baseArchive(base), delta: null, deviceJson: null }, keep),
    ).rejects.toThrow('generated column');
  });

  it('refuses a database that defines a view', async () => {
    const base = database((db) => db.exec('CREATE VIEW Extra AS SELECT 1'));
    await expect(
      readSyncFolder({ publisherId: 'p', base: await baseArchive(base), delta: null, deviceJson: null }, keep),
    ).rejects.toThrow('view, virtual table');
  });

  it('refuses an archive past its size or file limits before unpacking it', async () => {
    const packed = await archive({ 'a.db': new Uint8Array(4096), MD5V2: 'x' });
    expect((await unpack(packed)).size).toBe(2);
    await expect(unpack(packed, { ...ARCHIVE_LIMITS, archiveBytes: 10 })).rejects.toThrow('too large');
    await expect(unpack(packed, { ...ARCHIVE_LIMITS, unpackedBytes: 1000 })).rejects.toThrow('unpacks too large');
    await expect(unpack(packed, { ...ARCHIVE_LIMITS, entries: 1 })).rejects.toThrow('too many files');
  });

  it('refuses a database that fails its checksum', async () => {
    const base = baseDb();
    const bad = await archive({ 'PureWriterBackup-Base-aa.db': base, MD5V2: '0'.repeat(32) });
    await expect(
      readSyncFolder({ publisherId: 'p', base: bad, delta: null, deviceJson: null }, keep),
    ).rejects.toBeInstanceOf(DraftSourceFormatError);
  });

  it('refuses an unknown delta format and a delta of another base', async () => {
    const base = baseDb();
    const metas: Array<Record<string, string>> = [{ format: '2' }, { schemaVersion: '99' }, { baseMd5: 'x' }];
    for (const meta of metas) {
      const delta = deltaDb(base, () => {}, meta);
      await expect(
        readSyncFolder(
          {
            publisherId: 'p',
            base: await baseArchive(base),
            delta: await archive({ 'Delta.db': delta, MD5V2: md5(delta) }),
            deviceJson: null,
          },
          keep,
        ),
      ).rejects.toBeInstanceOf(DraftSourceFormatError);
    }
  });

  it('refuses a database that passes its checksum but is not SQLite', async () => {
    const junk = Buffer.from('not a database at all');
    const bad = await archive({ 'PureWriterBackup-Base-aa.db': junk, MD5V2: md5(junk) });
    await expect(
      readSyncFolder({ publisherId: 'p', base: bad, delta: null, deviceJson: null }, keep),
    ).rejects.toBeInstanceOf(DraftSourceFormatError);
  });

  it('leaves the process exit code alone after a bad archive', async () => {
    const before = process.exitCode;
    await readSyncFolder(
      { publisherId: 'p', base: new Uint8Array([1, 2, 3]), delta: null, deviceJson: null },
      keep,
    ).catch(() => {});
    expect(process.exitCode).toBe(before);
  });

  it('refuses bytes that are not an archive', async () => {
    await expect(
      readSyncFolder({ publisherId: 'p', base: new Uint8Array([1, 2, 3]), delta: null, deviceJson: null }, keep),
    ).rejects.toBeInstanceOf(DraftSourceFormatError);
  });
});

describe('mergeSnapshots', () => {
  const snapshot = (
    deviceLabel: string,
    articles: Array<Partial<SyncFolderSnapshot['articles'][number]>>,
  ): SyncFolderSnapshot => ({
    publisherId: deviceLabel,
    deviceLabel,
    snapshotTime: 0,
    books: [],
    gone: [],
    articles: articles.map((a) => ({
      id: 'a',
      title: '',
      content: '',
      folderId: 'book',
      updateTime: 1,
      titleUpdateTime: 0,
      folderIdUpdateTime: 0,
      createTime: 0,
      ...a,
    })),
  });

  it('does not let an older copy bring back an article another device removed', () => {
    const merged = mergeSnapshots([
      { ...snapshot('平板', []), gone: [{ id: 'a', at: 5 }] },
      snapshot('手机', [{ content: '旧', updateTime: 1 }]),
    ]);
    expect(merged).toEqual([]);
  });

  it('does not depend on the order devices are read in', () => {
    const removed = { ...snapshot('乙', []), gone: [{ id: 'a', at: 5 }] };
    const old = snapshot('甲', [{ content: '旧', updateTime: 1, folderIdUpdateTime: 1 }]);
    const movedBack = snapshot('丙', [{ content: '旧', updateTime: 1, folderIdUpdateTime: 9 }]);
    for (const order of [
      [old, removed, movedBack],
      [movedBack, old, removed],
      [removed, movedBack, old],
    ]) {
      expect(mergeSnapshots(order)).toHaveLength(1);
    }
  });

  it('keeps an article edited or moved back after the removal', () => {
    const gone = { ...snapshot('平板', []), gone: [{ id: 'a', at: 5 }] };
    expect(mergeSnapshots([gone, snapshot('手机', [{ content: '后来改的', updateTime: 9 }])])).toHaveLength(1);
    expect(
      mergeSnapshots([gone, snapshot('手机', [{ content: '移回来', updateTime: 1, folderIdUpdateTime: 9 }])]),
    ).toHaveLength(1);
  });

  it('takes the newest text and, separately, the newest title', () => {
    const [merged] = mergeSnapshots([
      snapshot('手机', [{ content: '旧', updateTime: 1, title: '新标题', titleUpdateTime: 9 }]),
      snapshot('平板', [{ content: '新', updateTime: 2, title: '旧标题', titleUpdateTime: 1 }]),
    ]);
    expect(merged).toMatchObject({ content: '新', title: '新标题', variants: null });
  });

  it('reports different text under the same time as a conflict', () => {
    const [merged] = mergeSnapshots([snapshot('手机', [{ content: '甲' }]), snapshot('平板', [{ content: '乙' }])]);
    expect(merged!.variants).toEqual([
      { deviceLabel: '手机', content: '甲' },
      { deviceLabel: '平板', content: '乙' },
    ]);
  });

  it('does not call the same text a conflict', () => {
    const [merged] = mergeSnapshots([snapshot('手机', [{ content: '甲' }]), snapshot('平板', [{ content: '甲' }])]);
    expect(merged!.variants).toBeNull();
  });
});
