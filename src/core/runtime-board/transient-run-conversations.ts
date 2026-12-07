import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { DATA_DIR } from '../../shared/config.js';
import { getSession } from '../../shared/db/sessions.js';
import { productFailure } from '../../shared/i18n/product-errors.js';
import { sessionDir, sessionsBaseDir, outboundDbPath } from '../session/session-manager.js';
import { TRANSIENT_RUN_GROUP_IDS } from '../session/transient-run-sessions.js';
import {
  attributeClaudeFiles,
  claudeTranscriptClaims,
  listClaudeTranscriptFiles,
  parseClaudeJsonl,
} from './claude-transcript.js';
import {
  listRolloutFiles,
  parseRolloutJsonl,
  type TranscriptItem,
  type TranscriptReadError,
  type TranscriptSkipped,
} from './transcript.js';
import { budgetTurnTrace } from './turn-trace.js';
import type {
  CheckRunConversationReason,
  CheckRunConversationSource,
} from '../../shared/contracts/shared/session-detail-wire.js';

const SESSION_ID_PATTERN = /^sess-[A-Za-z0-9-]+$/;
const MANIFEST_NAME = 'manifest.json';
export const TRANSCRIPT_FILE_LIMIT_BYTES = 256 * 1024 * 1024;
export const CHECK_RUN_CONVERSATION_BUDGET_BYTES = 4 * 1024 * 1024;

export function transcriptArchiveRoot(): string {
  return path.join(DATA_DIR, 'transcript-archive');
}

function archiveDir(agentGroupId: string, sessionId: string): string {
  return path.join(transcriptArchiveRoot(), agentGroupId, sessionId);
}

function claudeHome(agentGroupId: string): string {
  return path.join(sessionsBaseDir(), agentGroupId, '.claude-shared');
}

interface SourceFile {
  kind: 'codex' | 'claude';
  name: string;
  relativePath: string;
  path: string;
}

function sessionSourceFiles(agentGroupId: string, sessionId: string, strict = false): SourceFile[] {
  const files: SourceFile[] = listRolloutFiles(sessionDir(agentGroupId, sessionId), { strict }).map((f) => ({
    kind: 'codex',
    name: f.name,
    relativePath: f.relativePath,
    path: f.path,
  }));
  const claims = claudeTranscriptClaims(outboundDbPath(agentGroupId, sessionId), { strict });
  if (claims.size > 0) {
    const attribution = attributeClaudeFiles(
      listClaudeTranscriptFiles(claudeHome(agentGroupId), { strict }),
      claims,
      2,
    );
    if (strict && attribution.missing > 0) {
      throw new Error(`${attribution.missing} claimed Claude record file(s) are not on disk`);
    }
    for (const f of attribution.files)
      files.push({ kind: 'claude', name: f.name, relativePath: f.relativePath, path: f.path });
  }
  return files;
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function readLimited(file: string): Buffer {
  const size = fs.statSync(file).size;
  if (size > TRANSCRIPT_FILE_LIMIT_BYTES) throw new Error(`record file is ${size} bytes, over the limit`);
  return fs.readFileSync(file);
}

interface ArchiveEntry {
  kind: 'codex' | 'claude';
  name: string;
  relativePath: string;
  bytes: number;
  sha256: string;
  stored: string;
  storedBytes: number;
}

interface ArchiveManifest {
  version: 1;
  sessionId: string;
  agentGroupId: string;
  archivedAt: string;
  files: ArchiveEntry[];
}

export interface TranscriptArchiveResult {
  status: 'archived' | 'existing';
  files: number;
  storedBytes: number;
}

export function archiveRunConversations(
  session: { id: string; agent_group_id: string },
  now: Date = new Date(),
): TranscriptArchiveResult {
  const { id: sessionId, agent_group_id: agentGroupId } = session;
  if (!SESSION_ID_PATTERN.test(sessionId) || !TRANSIENT_RUN_GROUP_IDS.includes(agentGroupId)) {
    throw new Error('session is not a transient run session');
  }
  const finalDir = archiveDir(agentGroupId, sessionId);
  if (fs.existsSync(path.join(finalDir, MANIFEST_NAME))) {
    const manifest = readManifest(finalDir);
    return {
      status: 'existing',
      files: manifest.files.length,
      storedBytes: manifest.files.reduce((sum, f) => sum + f.storedBytes, 0),
    };
  }

  const groupDir = path.dirname(finalDir);
  fs.mkdirSync(groupDir, { recursive: true });
  const tmpDir = `${finalDir}.partial-${process.pid}-${now.getTime()}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir);
  try {
    const entries: ArchiveEntry[] = [];
    for (const [index, source] of sessionSourceFiles(agentGroupId, sessionId, true).entries()) {
      const original = readLimited(source.path);
      const stored = `${String(index + 1).padStart(3, '0')}-${source.kind}.jsonl.gz`;
      const compressed = gzipSync(original);
      fs.writeFileSync(path.join(tmpDir, stored), compressed);
      const entry: ArchiveEntry = {
        kind: source.kind,
        name: source.name,
        relativePath: source.relativePath,
        bytes: original.length,
        sha256: sha256(original),
        stored,
        storedBytes: compressed.length,
      };
      if (sha256(gunzipSync(fs.readFileSync(path.join(tmpDir, stored)))) !== entry.sha256) {
        throw new Error(`stored copy of ${source.name} does not match its original`);
      }
      entries.push(entry);
    }
    const manifest: ArchiveManifest = {
      version: 1,
      sessionId,
      agentGroupId,
      archivedAt: now.toISOString(),
      files: entries,
    };
    fs.writeFileSync(path.join(tmpDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
    fs.renameSync(tmpDir, finalDir);
    return { status: 'archived', files: entries.length, storedBytes: entries.reduce((s, e) => s + e.storedBytes, 0) };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function readManifest(dir: string): ArchiveManifest {
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8')) as ArchiveManifest;
  if (parsed?.version !== 1 || !Array.isArray(parsed.files)) throw new Error('unknown archive manifest');
  return parsed;
}

export interface CheckRunConversation {
  source: CheckRunConversationSource | null;
  reason: CheckRunConversationReason | null;
  items: TranscriptItem[];
  skipped: TranscriptSkipped;
  files: string[];
  omittedItems: number;
  readErrors: TranscriptReadError[];
}

function emptyConversation(reason: CheckRunConversationReason, source: CheckRunConversationSource | null = null) {
  return {
    source,
    reason,
    items: [],
    skipped: { encryptedReasoning: 0 },
    files: [],
    omittedItems: 0,
    readErrors: [],
  } satisfies CheckRunConversation;
}

function readError(source: string, err: unknown): TranscriptReadError {
  return {
    source,
    failure: productFailure('session_trace_read_failed', {}),
    message: err instanceof Error ? err.message : String(err),
  };
}

export interface ConversationWindow {
  from: number;
  until: number;
}

function inWindow(timestamp: string | null, window: ConversationWindow): boolean {
  const at = timestamp ? Date.parse(timestamp) : Number.NaN;
  return Number.isFinite(at) && at >= window.from && at <= window.until;
}

function parseFiles(
  files: Array<{ kind: 'codex' | 'claude'; name: string; relativePath: string; load: () => Buffer }>,
  window: ConversationWindow | null = null,
): CheckRunConversation {
  const items: TranscriptItem[] = [];
  const skipped: TranscriptSkipped = { encryptedReasoning: 0 };
  const readErrors: TranscriptReadError[] = [];
  const used: string[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = file.load().toString('utf8');
    } catch (err) {
      readErrors.push(readError(file.name, err));
      continue;
    }
    const parsed =
      file.kind === 'claude' ? parseClaudeJsonl(text, file.relativePath) : parseRolloutJsonl(text, file.relativePath);
    for (const item of parsed.items) if (!window || inWindow(item.timestamp, window)) items.push(item);
    skipped.encryptedReasoning += parsed.skipped.encryptedReasoning;
    for (const error of parsed.readErrors) readErrors.push(error);
    used.push(file.name);
  }
  const budgeted = budgetTurnTrace(items, CHECK_RUN_CONVERSATION_BUDGET_BYTES);
  return {
    source: null,
    reason: null,
    items: budgeted.items,
    skipped,
    files: used,
    omittedItems: budgeted.omittedItems,
    readErrors,
  };
}

export function readCheckRunConversation(
  sessionId: string | null,
  window: ConversationWindow | null = null,
): CheckRunConversation {
  if (!sessionId) return emptyConversation('rule_run');
  if (!SESSION_ID_PATTERN.test(sessionId)) return emptyConversation('reclaimed_before_archive');

  const row = getSession(sessionId);
  const groupId = row?.agent_group_id ?? TRANSIENT_RUN_GROUP_IDS.find((g) => fs.existsSync(archiveDir(g, sessionId)));
  if (!groupId || !TRANSIENT_RUN_GROUP_IDS.includes(groupId)) return emptyConversation('reclaimed_before_archive');

  if (fs.existsSync(sessionDir(groupId, sessionId))) {
    const sources = sessionSourceFiles(groupId, sessionId);
    if (sources.length === 0) return emptyConversation('no_records', 'session');
    return {
      ...parseFiles(
        sources.map((s) => ({ ...s, load: () => readLimited(s.path) })),
        window,
      ),
      source: 'session',
    };
  }

  const dir = archiveDir(groupId, sessionId);
  if (!fs.existsSync(path.join(dir, MANIFEST_NAME))) return emptyConversation('reclaimed_before_archive');
  let manifest: ArchiveManifest;
  try {
    manifest = readManifest(dir);
  } catch {
    return emptyConversation('archive_unreadable', 'archive');
  }
  if (manifest.files.length === 0) return emptyConversation('no_records', 'archive');
  const result = parseFiles(
    manifest.files.map((entry) => ({
      ...entry,
      load: () => {
        if (path.basename(entry.stored) !== entry.stored) throw new Error('invalid stored name');
        const data = gunzipSync(fs.readFileSync(path.join(dir, entry.stored)));
        if (sha256(data) !== entry.sha256) throw new Error('archived copy failed its checksum');
        return data;
      },
    })),
    window,
  );
  return {
    ...result,
    source: 'archive',
    reason: result.files.length === 0 ? 'archive_unreadable' : null,
  };
}
