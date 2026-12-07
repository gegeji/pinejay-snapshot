import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { createWidget, publishWidget, softDeleteWidget } from './db.js';
import { WIDGET_PNG_RETENTION_MS, WidgetPngCache } from './png-cache.js';
import { migratedCentralDbImage } from '../../shared/db/__tests__/migrated-test-db.js';

let db: BetterSqlite3.Database;
let dir: string;
let cache: WidgetPngCache;
let renders: number;

beforeEach(() => {
  db = new BetterSqlite3(migratedCentralDbImage());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-png-cache-'));
  cache = new WidgetPngCache(path.join(dir, 'widgets'));
  renders = 0;
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function finalized(html = '<p>x</p>') {
  const w = createWidget(db, { agentGroupId: 'g', html });
  const { publication } = publishWidget(db, w.id);
  return { widgetId: w.id, publicationId: publication.id };
}

const render = (label: string) => async () => {
  renders++;
  return Buffer.from(`png-${label}-${renders}`);
};

describe('WidgetPngCache', () => {
  test('a hit serves the file without rendering and the publication holds only the digest', async () => {
    const identity = finalized();
    const first = await cache.get(db, identity, render('a'));
    const second = await cache.get(db, identity, render('a'));
    expect(renders).toBe(1);
    expect(second.equals(first)).toBe(true);
    expect(fs.readFileSync(cache.fileFor(identity)).equals(first)).toBe(true);
    expect(path.basename(cache.fileFor(identity))).toBe(`${identity.widgetId}.${identity.publicationId}.png`);
    const row = db
      .prepare('SELECT rendered_png_sha256 FROM widget_publications WHERE id=?')
      .get(identity.publicationId) as { rendered_png_sha256: string };
    expect(row.rendered_png_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a missing file renders again', async () => {
    const identity = finalized();
    await cache.get(db, identity, render('a'));
    fs.rmSync(cache.fileFor(identity));
    const again = await cache.get(db, identity, render('a'));
    expect(renders).toBe(2);
    expect(again.toString()).toBe('png-a-2');
    expect(fs.existsSync(cache.fileFor(identity))).toBe(true);
  });

  test('a file whose digest does not match the row renders again', async () => {
    const identity = finalized();
    await cache.get(db, identity, render('a'));
    fs.writeFileSync(cache.fileFor(identity), 'truncated');
    const again = await cache.get(db, identity, render('a'));
    expect(renders).toBe(2);
    expect(again.toString()).toBe('png-a-2');
  });

  test('concurrent requests for the same identity share one render', async () => {
    const identity = finalized();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = async () => {
      renders++;
      await gate;
      return Buffer.from('shared');
    };
    const pending = [cache.get(db, identity, slow), cache.get(db, identity, slow), cache.get(db, identity, slow)];
    release();
    const results = await Promise.all(pending);
    expect(renders).toBe(1);
    expect(results.map((b) => b.toString())).toEqual(['shared', 'shared', 'shared']);
  });

  test('a widget deleted during the render gets no file and no record', async () => {
    const identity = finalized();
    const bytes = await cache.get(db, identity, async () => {
      softDeleteWidget(db, identity.widgetId);
      return Buffer.from('late');
    });
    expect(bytes.toString()).toBe('late');
    expect(fs.existsSync(cache.fileFor(identity))).toBe(false);
    const row = db
      .prepare('SELECT rendered_png_sha256 FROM widget_publications WHERE id=?')
      .get(identity.publicationId) as { rendered_png_sha256: null };
    expect(row.rendered_png_sha256).toBeNull();
  });

  test('a state change after publishing still hits the publication file', async () => {
    const w = createWidget(db, { agentGroupId: 'g', html: '<p>x</p>', initialState: { v: 1 } });
    const { publication } = publishWidget(db, w.id);
    const identity = { widgetId: w.id, publicationId: publication.id };
    await cache.get(db, identity, render('a'));
    db.prepare('UPDATE widgets SET state_version = state_version + 1 WHERE id=?').run(w.id);
    const again = await cache.get(db, identity, render('a'));
    expect(renders).toBe(1);
    expect(again.toString()).toBe('png-a-1');
  });
});

describe('WidgetPngCache.prune', () => {
  test('removes files past retention, of deleted widgets or unknown publications, legacy names and abandoned temp files', async () => {
    const now = Date.now();
    const fresh = finalized('<p>fresh</p>');
    const old = finalized('<p>old</p>');
    const deleted = finalized('<p>deleted</p>');
    for (const identity of [fresh, old, deleted]) await cache.get(db, identity, render('p'));

    const ageFile = (file: string, ageMs: number) => {
      const at = new Date(now - ageMs);
      fs.utimesSync(file, at, at);
    };
    ageFile(cache.fileFor(old), WIDGET_PNG_RETENTION_MS + 60_000);
    softDeleteWidget(db, deleted.widgetId);
    const unknown = { widgetId: fresh.widgetId, publicationId: `pub_${'0'.repeat(32)}` };
    fs.writeFileSync(cache.fileFor(unknown), 'orphan');
    const legacy = path.join(cache.dir, `${fresh.widgetId}.r1.s0.png`);
    fs.writeFileSync(legacy, 'per-revision naming');

    const temp = `${cache.fileFor(fresh)}.0b8e.tmp`;
    fs.writeFileSync(temp, 'partial');
    ageFile(temp, 2 * 60 * 60_000);
    const unrelated = path.join(cache.dir, 'README');
    fs.writeFileSync(unrelated, 'not ours');

    const result = await cache.prune(db, now);
    const left = fs.readdirSync(cache.dir).sort();
    expect(left).toEqual([path.basename(cache.fileFor(fresh)), 'README'].sort());
    expect(result).toEqual({ removed: 5, kept: 1 });
  });

  test('a hit refreshes the file time so a thumbnail in use is kept', async () => {
    const identity = finalized();
    await cache.get(db, identity, render('a'));
    const old = new Date(Date.now() - WIDGET_PNG_RETENTION_MS - 60_000);
    fs.utimesSync(cache.fileFor(identity), old, old);
    await cache.get(db, identity, render('a'));
    expect(renders).toBe(1);
    await cache.prune(db);
    expect(fs.existsSync(cache.fileFor(identity))).toBe(true);
  });

  test('a missing cache directory prunes nothing', async () => {
    expect(await cache.prune(db)).toEqual({ removed: 0, kept: 0 });
  });
});
