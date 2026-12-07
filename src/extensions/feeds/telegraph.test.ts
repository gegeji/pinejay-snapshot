import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DigestItem, DigestItemMeta } from './digest-render.js';
import { buildTelegraphNodes, getFeedKv, publishDigestPage, type TelegraphNode } from './telegraph.js';
import { hostInstall } from '../../shared/extension-host/host-install.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { feedsHost } from './host-context.js';

feedsHost.set({ install: hostInstall, settings: hostExtensionSettings });

const ITEMS: DigestItem[] = [
  { item_id: 11, group: 'G1', headline: 'H1', paragraph: 'P1' },
  { item_id: 12, group: 'G1', headline: 'H2', paragraph: 'P2' },
  { item_id: 13, group: 'G2', headline: 'H3', paragraph: '' },
];
const META = new Map<number, DigestItemMeta>([
  [
    11,
    { url: 'https://a', display_name: 'S1', source_identifier: 'S1', source_kind: 'rss', posted_at: null, title: null },
  ],
  [12, { url: null, display_name: 'S2', source_identifier: 'S2', source_kind: 'rss', posted_at: null, title: null }],
  [
    13,
    { url: 'https://c', display_name: 'S3', source_identifier: 'S3', source_kind: 'rss', posted_at: null, title: null },
  ],
]);

function tag(node: TelegraphNode): string | null {
  return typeof node === 'string' ? null : node.tag;
}

describe('buildTelegraphNodes', () => {
  it('emits a group heading once per group and a numbered h4 + paragraph per item', () => {
    const nodes = buildTelegraphNodes(ITEMS, META);
    expect(nodes[0]).toEqual({ tag: 'h3', children: ['G1'] });
    const h4s = nodes.filter((n) => tag(n) === 'h4');
    expect(h4s).toEqual([
      { tag: 'h4', children: ['1 · H1'] },
      { tag: 'h4', children: ['2 · H2'] },
      { tag: 'h4', children: ['3 · H3'] },
    ]);
    expect(nodes.filter((n) => tag(n) === 'h3' && (n as { children: string[] }).children[0] === 'G1')).toHaveLength(1);
    const paragraphs = nodes.filter((n) => typeof n !== 'string' && n.tag === 'p');
    expect(paragraphs.some((p) => (p as { children: unknown[] }).children[0] === 'P1')).toBe(true);
    expect(nodes.filter((n) => tag(n) === 'hr')).toHaveLength(ITEMS.length - 1);
  });

  it('names the source by display_name and keeps 原文 pointing at the item url', () => {
    const meta = new Map<number, DigestItemMeta>([
      [
        11,
        {
          url: 'http://mp.weixin.qq.com/s?__biz=abc&mid=1',
          display_name: '量子位',
          source_identifier: 'https://rss.jintiankansha.me/rss/GEYDQOJY',
          source_kind: 'rss',
          posted_at: null,
          title: null,
        },
      ],
    ]);
    const nodes = buildTelegraphNodes([{ item_id: 11, group: 'G', headline: 'H', paragraph: '' }], meta);
    const flat = JSON.stringify(nodes);
    expect(flat).toContain('来源 量子位 · ');
    expect(flat).not.toContain('jintiankansha');
    const links = nodes.flatMap((n) => (typeof n === 'string' ? [] : collectLinks(n))).map((a) => a.attrs?.href);
    expect(links).toContain('http://mp.weixin.qq.com/s?__biz=abc&mid=1');
  });

  it('falls back to the identifier host (not the opaque URL) when display_name is absent', () => {
    const meta = new Map<number, DigestItemMeta>([
      [
        11,
        {
          url: 'https://example.com/post',
          display_name: null,
          source_identifier: 'https://blog.example.com/feed.xml',
          source_kind: 'rss',
          posted_at: null,
          title: null,
        },
      ],
    ]);
    const nodes = buildTelegraphNodes([{ item_id: 11, group: 'G', headline: 'H', paragraph: '' }], meta);
    expect(JSON.stringify(nodes)).toContain('来源 blog.example.com · ');
  });
});

function collectLinks(node: TelegraphNode): Array<{ tag: string; attrs?: Record<string, string> }> {
  if (typeof node === 'string') return [];
  const here = node.tag === 'a' ? [node] : [];
  const kids = (node.children ?? []).flatMap(collectLinks);
  return [...here, ...kids];
}

describe('publishDigestPage', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE feed_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  });

  afterEach(() => db.close());

  it('publishes a page, returns its url, and caches the account token for reuse', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.endsWith('/createAccount')) {
        return new Response(JSON.stringify({ ok: true, result: { access_token: 'tok-1' } }));
      }
      return new Response(JSON.stringify({ ok: true, result: { url: 'https://telegra.ph/today' } }));
    });

    const url = await publishDigestPage(
      db,
      { title: 'T', items: ITEMS, meta: META },
      fetchMock as unknown as typeof fetch,
    );
    expect(url).toBe('https://telegra.ph/today');
    expect(getFeedKv(db, 'telegraph_access_token')).toBe('tok-1');

    await publishDigestPage(db, { title: 'T2', items: ITEMS, meta: META }, fetchMock as unknown as typeof fetch);
    expect(calls.filter((u) => u.endsWith('/createAccount'))).toHaveLength(1);
  });

  it('returns null (never throws) when the API fails — the digest still ships', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: false, error: 'boom' })));
    const url = await publishDigestPage(
      db,
      { title: 'T', items: ITEMS, meta: META },
      fetchMock as unknown as typeof fetch,
    );
    expect(url).toBeNull();
  });
});
