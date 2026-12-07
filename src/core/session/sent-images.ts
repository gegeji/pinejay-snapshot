import fs from 'node:fs';
import path from 'node:path';
import { isSafeAttachmentName } from '../inbound/attachment-safety.js';

export const KEPT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const KEPT_IMAGES_SESSION_MAX_BYTES = 100 * 1024 * 1024;

const SIGNATURES: Record<string, (head: Buffer) => boolean> = {
  '.png': (h) =>
    h.length >= 8 && h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  '.jpg': (h) => h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
  '.jpeg': (h) => h.length >= 3 && h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
  '.gif': (h) => h.length >= 6 && /^GIF8[79]a$/.test(h.subarray(0, 6).toString('latin1')),
  '.webp': (h) =>
    h.length >= 12 && h.subarray(0, 4).toString('latin1') === 'RIFF' && h.subarray(8, 12).toString('latin1') === 'WEBP',
};

function readCheckedImage(file: string): Buffer | null {
  const matches = SIGNATURES[path.extname(file).toLowerCase()];
  if (!matches) return null;
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > KEPT_IMAGE_MAX_BYTES) return null;
    const body = Buffer.alloc(Math.min(stat.size, KEPT_IMAGE_MAX_BYTES) + 1);
    let filled = 0;
    while (filled < body.length) {
      const n = fs.readSync(fd, body, filled, body.length - filled, filled);
      if (n === 0) break;
      filled += n;
    }
    if (filled === 0 || filled > KEPT_IMAGE_MAX_BYTES || filled !== stat.size) return null;
    const bytes = body.subarray(0, filled);
    return matches(bytes.subarray(0, 12)) ? bytes : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function storeBytes(storeDir: string): number | null {
  let total = 0;
  try {
    for (const message of fs.readdirSync(storeDir, { withFileTypes: true })) {
      if (!message.isDirectory()) continue;
      for (const file of fs.readdirSync(path.join(storeDir, message.name), { withFileTypes: true })) {
        if (file.isFile()) total += fs.lstatSync(path.join(storeDir, message.name, file.name)).size;
      }
    }
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? total : null;
  }
  return total;
}

export function retainDeliveredImages(
  messageDir: string,
  storeDir: string,
  messageId: string,
  keepNames: readonly string[],
): void {
  if (!isSafeAttachmentName(messageId)) return;
  let used = storeBytes(storeDir);
  if (used === null) return;
  const dirBefore = fs.lstatSync(messageDir);
  if (!dirBefore.isDirectory()) return;
  const picked: { name: string; bytes: Buffer }[] = [];
  for (const name of new Set(keepNames)) {
    if (!isSafeAttachmentName(name)) continue;
    const bytes = readCheckedImage(path.join(messageDir, name));
    if (!bytes || used + bytes.length > KEPT_IMAGES_SESSION_MAX_BYTES) continue;
    used += bytes.length;
    picked.push({ name, bytes });
  }
  if (picked.length === 0) return;
  const dirAfter = fs.lstatSync(messageDir);
  if (!dirAfter.isDirectory() || dirAfter.dev !== dirBefore.dev || dirAfter.ino !== dirBefore.ino) return;
  const target = path.join(storeDir, messageId);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const { name, bytes } of picked) {
    try {
      fs.writeFileSync(path.join(target, name), bytes, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

export function removeKeptImages(storeBase: string, sessionId: string): boolean {
  if (!isSafeAttachmentName(sessionId)) return false;
  try {
    const base = fs.lstatSync(storeBase);
    if (base.isSymbolicLink() || !base.isDirectory()) return false;
    const target = path.join(storeBase, sessionId);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    if (path.dirname(fs.realpathSync(target)) !== fs.realpathSync(storeBase)) return false;
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
