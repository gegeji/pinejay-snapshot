import * as fs from 'node:fs';
import * as path from 'node:path';

export const ATTACHMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ATTACHMENT_SIZE_CAP_BYTES = 500 * 1024 * 1024;

export interface SweepInput {
  baseDir: string;
  isPending: (agentGroupId: string, sessionId: string, messageId: string) => boolean;
  ttlMs?: number;
  sizeCap?: number;
  nowMs?: number;
}

export interface DeletedFolder {
  agentGroupId: string;
  sessionId: string;
  messageId: string;
  bytes: number;
  reason: 'ttl' | 'size-cap';
}

export interface SweepResult {
  deletedFolders: DeletedFolder[];
  totalBytesBefore: number;
  totalBytesAfter: number;
}

interface Candidate {
  agentGroupId: string;
  sessionId: string;
  messageId: string;
  folderPath: string;
  mtimeMs: number;
  bytes: number;
}

function folderBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) {
      total += fs.statSync(full).size;
    } else if (entry.isDirectory()) {
      total += folderBytes(full);
    }
  }
  return total;
}

function listCandidates(baseDir: string, isPending: SweepInput['isPending']): Candidate[] {
  if (!fs.existsSync(baseDir)) return [];
  const out: Candidate[] = [];
  for (const agentEntry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!agentEntry.isDirectory()) continue;
    const agentDir = path.join(baseDir, agentEntry.name);
    for (const sessEntry of fs.readdirSync(agentDir, { withFileTypes: true })) {
      if (!sessEntry.isDirectory()) continue;
      const inboxDir = path.join(agentDir, sessEntry.name, 'inbox');
      if (!fs.existsSync(inboxDir)) continue;
      for (const msgEntry of fs.readdirSync(inboxDir, { withFileTypes: true })) {
        if (!msgEntry.isDirectory()) continue;
        if (isPending(agentEntry.name, sessEntry.name, msgEntry.name)) continue;
        const folder = path.join(inboxDir, msgEntry.name);
        const stat = fs.statSync(folder);
        out.push({
          agentGroupId: agentEntry.name,
          sessionId: sessEntry.name,
          messageId: msgEntry.name,
          folderPath: folder,
          mtimeMs: stat.mtimeMs,
          bytes: folderBytes(folder),
        });
      }
    }
  }
  return out;
}

export function sweepAttachments(input: SweepInput): SweepResult {
  const ttlMs = input.ttlMs ?? ATTACHMENT_TTL_MS;
  const sizeCap = input.sizeCap ?? ATTACHMENT_SIZE_CAP_BYTES;
  const now = input.nowMs ?? Date.now();

  const candidates = listCandidates(input.baseDir, input.isPending);
  const totalBytesBefore = candidates.reduce((s, c) => s + c.bytes, 0);

  const ttlCutoff = now - ttlMs;
  const ttlVictims = new Set<string>();
  for (const c of candidates) {
    if (c.mtimeMs < ttlCutoff) ttlVictims.add(c.folderPath);
  }

  const survivors = candidates.filter((c) => !ttlVictims.has(c.folderPath));
  survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let survivingBytes = survivors.reduce((s, c) => s + c.bytes, 0);
  const sizeVictims = new Set<string>();
  let i = 0;
  while (survivingBytes >= sizeCap && i < survivors.length) {
    sizeVictims.add(survivors[i].folderPath);
    survivingBytes -= survivors[i].bytes;
    i++;
  }

  const deleted: DeletedFolder[] = [];
  for (const c of candidates) {
    const isTtl = ttlVictims.has(c.folderPath);
    const isSize = sizeVictims.has(c.folderPath);
    if (!isTtl && !isSize) continue;
    try {
      fs.rmSync(c.folderPath, { recursive: true, force: true });
    } catch {
      continue;
    }
    deleted.push({
      agentGroupId: c.agentGroupId,
      sessionId: c.sessionId,
      messageId: c.messageId,
      bytes: c.bytes,
      reason: isTtl ? 'ttl' : 'size-cap',
    });
  }

  return {
    deletedFolders: deleted,
    totalBytesBefore,
    totalBytesAfter: totalBytesBefore - deleted.reduce((s, d) => s + d.bytes, 0),
  };
}
