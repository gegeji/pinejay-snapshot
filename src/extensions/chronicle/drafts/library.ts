import type { Database } from 'better-sqlite3';

import { computeDraftHunks } from '../db/draft-diff.js';
import { draftContentSha256, latestDraftVersion } from '../db/draft-versions.js';
import type { DropboxEntry, DropboxSource } from './dropbox.js';
import {
  DraftSourceFormatError,
  mergeSnapshots,
  readSyncFolder,
  type MergedArticle,
  type SyncBook,
  type SyncFolderSnapshot,
} from './purewriter-sync.js';

const MAX_SYNC_FOLDERS = 16;
const MAX_HELD_BYTES = 256 * 1024 * 1024;
const BASE_RE = /^Base-([^.]+)\.pwb$/;
const DELTA_RE = /^Delta-(.+)-(\d+)-\d{14}-/;

export function draftDocumentKey(articleId: string): string {
  return `purewriter:${articleId}`;
}

export interface DraftBookBinding {
  folderId: string | null;
  bookName: string;
}

interface FolderPlan {
  publisherId: string;
  base: DropboxEntry;
  delta: DropboxEntry | null;
  device: DropboxEntry | null;
}

function planFolders(entries: readonly DropboxEntry[]): FolderPlan[] {
  const byFolder = new Map<string, DropboxEntry[]>();
  for (const entry of entries) byFolder.set(entry.folder, [...(byFolder.get(entry.folder) ?? []), entry]);
  const plans: FolderPlan[] = [];
  for (const [publisherId, files] of byFolder) {
    const base = files
      .filter((f) => BASE_RE.test(f.name))
      .sort((a, b) => b.serverModified.localeCompare(a.serverModified))[0];
    if (!base) continue;
    const baseId = BASE_RE.exec(base.name)![1];
    let delta: DropboxEntry | null = null;
    let highest = -1;
    for (const file of files) {
      const match = DELTA_RE.exec(file.name);
      if (match && match[1] === baseId && Number(match[2]) > highest) {
        highest = Number(match[2]);
        delta = file;
      }
    }
    plans.push({ publisherId, base, delta, device: files.find((f) => f.name === 'Device.json') ?? null });
  }
  return plans;
}

export interface DraftLibrary {
  folderId: string | null;
  books: SyncBook[];
  articles: MergedArticle[];
}

export class DraftLibraryReader {
  private readonly bytes = new Map<string, Uint8Array>();
  private signature = '';
  private snapshots: SyncFolderSnapshot[] = [];

  constructor(
    private readonly source: DropboxSource,
    private readonly binding: () => DraftBookBinding,
    private readonly bind: (folderId: string) => void,
  ) {}

  private async fetch(entry: DropboxEntry, used: Set<string>): Promise<Uint8Array> {
    used.add(entry.contentHash);
    let bytes = this.bytes.get(entry.contentHash);
    if (!bytes) {
      bytes = await this.source.download(entry.path);
      let held = bytes.length;
      for (const kept of this.bytes.values()) held += kept.length;
      if (held > MAX_HELD_BYTES) {
        this.bytes.clear();
        throw new DraftSourceFormatError('sync folder holds too much data');
      }
      this.bytes.set(entry.contentHash, bytes);
    }
    return bytes;
  }

  async read(): Promise<DraftLibrary> {
    const entries = await this.source.list();
    const plans = planFolders(entries);
    const signature = plans
      .map((p) =>
        [p.publisherId, p.base.contentHash, p.delta?.contentHash ?? '', p.device?.contentHash ?? ''].join(':'),
      )
      .sort()
      .join('|');
    const { folderId, bookName } = this.binding();
    if (signature !== this.signature || !folderId) {
      if (plans.length > MAX_SYNC_FOLDERS) throw new DraftSourceFormatError('sync folder has too many devices');
      const used = new Set<string>();
      const snapshots: SyncFolderSnapshot[] = [];
      let bound = folderId;
      for (const plan of plans) {
        const base = await this.fetch(plan.base, used);
        const delta = plan.delta ? await this.fetch(plan.delta, used) : null;
        const device = plan.device ? Buffer.from(await this.fetch(plan.device, used)).toString('utf8') : null;
        snapshots.push(
          await readSyncFolder({ publisherId: plan.publisherId, base, delta, deviceJson: device }, (books) => {
            bound ??= books.find((b) => b.name === bookName)?.id ?? null;
            return bound;
          }),
        );
      }
      for (const hash of this.bytes.keys()) if (!used.has(hash)) this.bytes.delete(hash);
      if (bound && !folderId) {
        this.bind(bound);
        this.signature = '';
        return this.read();
      }
      this.snapshots = snapshots;
      this.signature = signature;
    }
    const newest = [...this.snapshots].sort((a, b) => b.snapshotTime - a.snapshotTime)[0];
    return { folderId, books: newest?.books ?? [], articles: mergeSnapshots(this.snapshots) };
  }
}

export type DraftItemStatus = 'new' | 'changed' | 'conflict';

export interface DraftItem {
  documentKey: string;
  articleId: string;
  title: string;
  firstLine: string;
  createdAt: number;
  updatedAt: number;
  chars: number;
  ending: string;
  status: DraftItemStatus;
  changeCount: number;
  contentSha256: string;
  skipped: boolean;
  skippedAt: string | null;
}

const ENDING_CHARS = 20;

const changeCounts = new Map<string, number>();

function countedChanges(
  documentKey: string,
  previousFragmentId: number,
  sha: string,
  text: string,
  db: Database,
): number {
  const key = `${documentKey}:${previousFragmentId}:${sha}`;
  let count = changeCounts.get(key);
  if (count === undefined) {
    const previous = db.prepare('SELECT raw_text FROM fragments WHERE id = ?').get(previousFragmentId) as {
      raw_text: string;
    };
    count = computeDraftHunks(previous.raw_text, text).length;
    if (changeCounts.size > 200) changeCounts.clear();
    changeCounts.set(key, count);
  }
  return count;
}

function nonBlankLine(text: string): string {
  return (
    text
      .split('\n')
      .find((line) => line.trim())
      ?.trim() ?? ''
  );
}

export function draftItems(
  db: Database,
  articles: readonly MergedArticle[],
  order: 'oldest-first' | 'newest-first' = 'oldest-first',
): DraftItem[] {
  const skips = new Map(
    (
      db.prepare('SELECT document_key, content_sha256, skipped_at FROM draft_skips').all() as Array<{
        document_key: string;
        content_sha256: string;
        skipped_at: string;
      }>
    ).map((row) => [row.document_key, row]),
  );
  const items: DraftItem[] = [];
  for (const article of articles) {
    const documentKey = draftDocumentKey(article.id);
    const text = article.content.trim()
      ? article.content
      : (article.variants?.find((v) => v.content.trim())?.content ?? '');
    if (!text.trim()) continue;
    const sha = draftContentSha256(text);
    const latest = latestDraftVersion(db, documentKey);
    if (latest?.content_sha256 === sha && !article.variants) continue;
    if (article.variants?.some((v) => draftContentSha256(v.content) === latest?.content_sha256)) continue;
    const changeCount = latest ? countedChanges(documentKey, latest.fragment_id, sha, text, db) : 0;
    const trimmed = text.trimEnd();
    items.push({
      documentKey,
      articleId: article.id,
      title: article.title.trim(),
      firstLine: nonBlankLine(text),
      createdAt: article.createTime,
      updatedAt: article.updateTime,
      chars: text.length,
      ending: trimmed.slice(-ENDING_CHARS),
      status: article.variants ? 'conflict' : latest ? 'changed' : 'new',
      changeCount,
      contentSha256: sha,
      skipped: skips.get(documentKey)?.content_sha256 === sha,
      skippedAt: skips.get(documentKey)?.content_sha256 === sha ? skips.get(documentKey)!.skipped_at : null,
    });
  }
  if (order === 'newest-first') {
    return items.sort(
      (a, b) => b.updatedAt - a.updatedAt || (a.articleId < b.articleId ? -1 : a.articleId > b.articleId ? 1 : 0),
    );
  }
  return items.sort((a, b) => a.updatedAt - b.updatedAt);
}
