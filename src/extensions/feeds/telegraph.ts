import type Database from 'better-sqlite3';

import { log } from '../../shared/log.js';
import type { DigestItem, DigestItemMeta } from './digest-render.js';
import { feedsHost } from './host-context.js';

export type TelegraphNode = string | { tag: string; attrs?: Record<string, string>; children?: TelegraphNode[] };

const TELEGRAPH_API = 'https://api.telegra.ph';
const ACCOUNT_TOKEN_KEY = 'telegraph_access_token';

type FetchLike = typeof globalThis.fetch;

export function getFeedKv(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM feed_kv WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setFeedKv(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO feed_kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, new Date().toISOString());
}

export function buildTelegraphNodes(items: DigestItem[], meta: Map<number, DigestItemMeta>): TelegraphNode[] {
  const nodes: TelegraphNode[] = [];
  let lastGroup: string | null = null;

  items.forEach((item, index) => {
    const n = index + 1;
    const group = item.group.trim();
    if (group && group !== lastGroup) {
      nodes.push({ tag: 'h3', children: [group] });
      lastGroup = group;
    }

    nodes.push({ tag: 'h4', children: [`${n} · ${item.headline.trim()}`] });
    if (item.paragraph.trim()) {
      nodes.push({ tag: 'p', children: [item.paragraph.trim()] });
    }

    const m = meta.get(item.item_id);
    const metaChildren: TelegraphNode[] = [];
    const sourceLabel = resolveSourceLabel(m);
    const timeLabel = formatMetaTime(m?.posted_at ?? null);
    const lead = [sourceLabel ? `来源 ${sourceLabel}` : null, timeLabel].filter(Boolean).join(' · ');
    if (lead) metaChildren.push(`${lead} · `);
    if (m?.url) {
      metaChildren.push({ tag: 'a', attrs: { href: m.url }, children: ['原文 →'] });
    }
    if (metaChildren.length > 0) {
      nodes.push({ tag: 'p', children: [{ tag: 'i', children: metaChildren }] });
    }

    if (index < items.length - 1) nodes.push({ tag: 'hr' });
  });

  return nodes;
}

function resolveSourceLabel(meta: DigestItemMeta | undefined): string | null {
  const name = meta?.display_name?.trim();
  if (name) return name;
  const id = meta?.source_identifier?.trim();
  if (!id) return null;
  try {
    return new URL(id).host;
  } catch {
    return id;
  }
}

function formatMetaTime(postedAt: string | null): string | null {
  if (!postedAt) return null;
  const t = new Date(postedAt);
  if (Number.isNaN(t.getTime())) return null;
  try {
    return t.toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return null;
  }
}

async function telegraphCall(
  fetchImpl: FetchLike,
  method: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (feedsHost.get().install.rehearsal()) throw new Error('telegra.ph is closed in a rehearsal Host');
  const res = await fetchImpl(`${TELEGRAPH_API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok?: boolean; result?: unknown; error?: string };
  if (!json.ok) {
    throw new Error(`telegraph ${method} failed: ${json.error ?? `http ${res.status}`}`);
  }
  return (json.result ?? {}) as Record<string, unknown>;
}

export async function ensureTelegraphAccount(db: Database.Database, fetchImpl: FetchLike): Promise<string> {
  const cached = getFeedKv(db, ACCOUNT_TOKEN_KEY);
  if (cached) return cached;
  const result = await telegraphCall(fetchImpl, 'createAccount', {
    short_name: 'feed_intel',
    author_name: '今日情报',
  });
  const token = result.access_token;
  if (typeof token !== 'string' || token === '') {
    throw new Error('telegraph createAccount returned no access_token');
  }
  setFeedKv(db, ACCOUNT_TOKEN_KEY, token);
  return token;
}

export interface PublishDigestPageInput {
  title: string;
  items: DigestItem[];
  meta: Map<number, DigestItemMeta>;
}

export interface PublishTelegraphPageInput {
  title: string;
  authorName: string;
  nodes: TelegraphNode[];
}

export async function publishTelegraphPage(
  db: Database.Database,
  input: PublishTelegraphPageInput,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<string | null> {
  try {
    const token = await ensureTelegraphAccount(db, fetchImpl);
    const result = await telegraphCall(fetchImpl, 'createPage', {
      access_token: token,
      title: input.title.slice(0, 256),
      author_name: input.authorName.slice(0, 128),
      content: input.nodes,
      return_content: false,
    });
    const url = result.url;
    return typeof url === 'string' && url !== '' ? url : null;
  } catch (err) {
    log.warn('telegraph publish failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function publishDigestPage(
  db: Database.Database,
  input: PublishDigestPageInput,
  fetchImpl: FetchLike = globalThis.fetch,
): Promise<string | null> {
  return publishTelegraphPage(
    db,
    { title: input.title, authorName: '今日情报', nodes: buildTelegraphNodes(input.items, input.meta) },
    fetchImpl,
  );
}
