import fs from 'node:fs';
import path from 'node:path';
import { pipeline, type Writable } from 'node:stream';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getSession } from '../../shared/db/sessions.js';
import { isSafeAttachmentName } from '../inbound/attachment-safety.js';
import { isPathInside } from '../inbound/inbox-safety.js';
import { sentImagesDir, sessionDir } from '../session/session-manager.js';

export type SessionAttachmentArea = 'inbox' | 'outbox';

interface AllowedType {
  mime: string;
  inline: boolean;
}

const ALLOWED_TYPES: Record<string, AllowedType> = {
  '.png': { mime: 'image/png', inline: true },
  '.jpg': { mime: 'image/jpeg', inline: true },
  '.jpeg': { mime: 'image/jpeg', inline: true },
  '.gif': { mime: 'image/gif', inline: true },
  '.webp': { mime: 'image/webp', inline: true },
  '.mp3': { mime: 'audio/mpeg', inline: true },
  '.m4a': { mime: 'audio/mp4', inline: true },
  '.ogg': { mime: 'audio/ogg', inline: true },
  '.oga': { mime: 'audio/ogg', inline: true },
  '.opus': { mime: 'audio/ogg', inline: true },
  '.wav': { mime: 'audio/wav', inline: true },
  '.pdf': { mime: 'application/pdf', inline: false },
  '.txt': { mime: 'text/plain; charset=utf-8', inline: false },
  '.md': { mime: 'text/plain; charset=utf-8', inline: false },
  '.csv': { mime: 'text/csv; charset=utf-8', inline: false },
  '.json': { mime: 'application/json', inline: false },
  '.zip': { mime: 'application/zip', inline: false },
  '.epub': { mime: 'application/epub+zip', inline: false },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', inline: false },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', inline: false },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', inline: false },
};

export type SessionAttachmentResult =
  | {
      ok: true;
      fd: number;
      headers: Record<string, string>;
    }
  | { ok: false; status: 400 | 404 | 415 };

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function realDirectory(dir: string): string | null {
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    return fs.realpathSync(dir);
  } catch {
    return null;
  }
}

export function resolveSessionAttachment(
  sessionId: string,
  area: string,
  messageId: string,
  name: string,
): SessionAttachmentResult {
  if (area !== 'inbox' && area !== 'outbox') return { ok: false, status: 400 };
  if (!isSafeAttachmentName(messageId) || !isSafeAttachmentName(name)) return { ok: false, status: 400 };
  const type = ALLOWED_TYPES[path.extname(name).toLowerCase()];
  if (!type) return { ok: false, status: 415 };

  const session = getSession(sessionId);
  if (!session || !getAgentGroup(session.agent_group_id)) return { ok: false, status: 404 };

  if (area === 'outbox') {
    const kept = openChecked(sentImagesDir(session.agent_group_id, session.id), messageId, name, type);
    if (kept) return kept;
  }
  const found = openChecked(path.join(sessionDir(session.agent_group_id, session.id), area), messageId, name, type);
  return found ?? { ok: false, status: 404 };
}

function openChecked(base: string, messageId: string, name: string, type: AllowedType): SessionAttachmentResult | null {
  const realBase = realDirectory(base);
  const realMessageDir = realBase ? realDirectory(path.join(base, messageId)) : null;
  if (!realBase || !realMessageDir || !isPathInside(realBase, realMessageDir)) return null;

  const candidate = path.join(realMessageDir, name);
  let fd: number | null = null;
  try {
    const before = fs.lstatSync(candidate);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    if (!isPathInside(realMessageDir, fs.realpathSync(candidate))) return null;
    fd = fs.openSync(candidate, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) {
      fs.closeSync(fd);
      return null;
    }
    return {
      ok: true,
      fd,
      headers: {
        'content-type': type.mime,
        'content-length': String(opened.size),
        'content-disposition': contentDisposition(type.inline ? 'inline' : 'attachment', name),
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'private, no-store',
      },
    };
  } catch {
    if (fd !== null) fs.closeSync(fd);
    return null;
  }
}

export function streamAttachment(res: Writable, fd: number): void {
  pipeline(fs.createReadStream('', { fd }), res, () => undefined);
}
