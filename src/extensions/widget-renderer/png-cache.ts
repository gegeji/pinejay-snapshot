import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { getPublicationPngRecord, recordPublicationPng } from './db.js';

export const WIDGET_PNG_RETENTION_MS = 7 * 24 * 60 * 60_000;
const TEMP_FILE_MAX_AGE_MS = 60 * 60_000;
const FILE_RE = /^(widget_[0-9a-f]{32})\.(pub_[0-9a-f]{32})\.png$/;
const LEGACY_FILE_RE = /^widget_[0-9a-f]{32}\.r\d+\.s\d+\.png$/;

export interface WidgetPngIdentity {
  widgetId: string;
  publicationId: string;
}

export interface WidgetPngPruneResult {
  removed: number;
  kept: number;
}

export class WidgetPngCache {
  private readonly inflight = new Map<string, Promise<Buffer>>();

  constructor(
    readonly dir: string,
    private readonly retentionMs = WIDGET_PNG_RETENTION_MS,
  ) {}

  fileFor(identity: WidgetPngIdentity): string {
    return path.join(this.dir, `${identity.widgetId}.${identity.publicationId}.png`);
  }

  get(db: Database.Database, identity: WidgetPngIdentity, render: () => Promise<Buffer>): Promise<Buffer> {
    const file = this.fileFor(identity);
    const existing = this.inflight.get(file);
    if (existing) return existing;
    const job = this.readOrRender(db, identity, file, render).finally(() => this.inflight.delete(file));
    this.inflight.set(file, job);
    return job;
  }

  private async readOrRender(
    db: Database.Database,
    identity: WidgetPngIdentity,
    file: string,
    render: () => Promise<Buffer>,
  ): Promise<Buffer> {
    const record = getPublicationPngRecord(db, identity.publicationId);
    if (record) {
      const bytes = await fs.readFile(file).catch(() => null);
      if (bytes && sha256(bytes) === record.sha256) {
        const now = new Date();
        await fs.utimes(file, now, now).catch(() => undefined);
        return bytes;
      }
    }
    const bytes = await render();
    if (recordPublicationPng(db, identity.publicationId, sha256(bytes))) {
      await this.writeFile(file, bytes).catch(() => undefined);
    }
    return bytes;
  }

  private async writeFile(file: string, bytes: Buffer): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, bytes);
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true });
      throw error;
    }
  }

  async prune(db: Database.Database, now = Date.now()): Promise<WidgetPngPruneResult> {
    const names = await fs.readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    const lookup = db.prepare(
      `SELECT w.status
       FROM widget_publications p JOIN widgets w ON w.id = p.widget_id
       WHERE p.id = ? AND p.widget_id = ?`,
    );
    let removed = 0;
    let kept = 0;
    for (const name of names) {
      const file = path.join(this.dir, name);
      const match = FILE_RE.exec(name);
      const isLegacy = !match && LEGACY_FILE_RE.test(name);
      const isTemp = !match && name.endsWith('.tmp') && FILE_RE.test(name.replace(/\.[^.]+\.tmp$/, ''));
      if (!match && !isTemp && !isLegacy) continue;
      const stat = await fs.stat(file).catch(() => null);
      if (!stat) continue;
      let remove: boolean;
      if (isLegacy) {
        remove = true;
      } else if (isTemp) {
        remove = now - stat.mtimeMs > TEMP_FILE_MAX_AGE_MS;
      } else if (now - stat.mtimeMs > this.retentionMs) {
        remove = true;
      } else {
        const row = lookup.get(match![2], match![1]) as { status: string } | undefined;
        remove = !row || row.status === 'deleted';
      }
      if (!remove) {
        kept++;
        continue;
      }
      await fs.rm(file, { force: true });
      removed++;
    }
    return { removed, kept };
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
