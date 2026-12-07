#!/usr/bin/env tsx
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import { hostExtensionSettings } from '../src/shared/extension-host/host-settings.js';
import { nmemApiUrl, nmemAuthHeaders } from '../src/extensions/nmem/nmem-cli.js';
import { acquireHostMaintenanceLease, type HostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import {
  buildMessages,
  chunkMessages,
  segmentByEpoch,
  threadIdForEpoch,
  type CursorPosition,
  type SeqMessage,
} from '../src/extensions/nmem/nmem-export.js';

const SOURCE = 'nanoclaw';
const REINDEX_VERSION = 1;
const PAGE_SIZE = 500;
const REINDEX_CHUNK_MAX_MESSAGES = 500;
const REINDEX_CHUNK_MAX_BYTES = 2_000_000;

interface TranscriptRow {
  seq: number;
  timestamp: string;
  content: string;
}

export interface HistoricalMessage extends SeqMessage {
  timestamp: string | null;
}

export interface HistoricalEpoch {
  epoch: number;
  threadId: string;
  messages: HistoricalMessage[];
  digest: string;
}

export interface HistoricalTranscript {
  position: CursorPosition;
  epoch: number;
  threadCreated: number;
  epochs: HistoricalEpoch[];
}

interface SessionRow {
  id: string;
  agent_group_id: string;
  messaging_group_id: string | null;
  thread_id: string | null;
  status: string;
  container_status: string | null;
  last_active: string | null;
  created_at: string;
  logical_channel_id: string | null;
}

export interface RemoteThread {
  id: string;
  title: string;
  summary?: string | null;
  source: string;
  messages: number;
  is_favorite?: boolean;
  space_id: string;
  metadata?: Record<string, unknown> | null;
}

export interface PlannedThread extends HistoricalEpoch {
  title: string;
  spaceId: string;
  previousSummary: string | null;
  wasFavorite: boolean;
  previousMessageCount: number | null;
}

export interface PlannedSession {
  session: SessionRow;
  transcript: HistoricalTranscript;
  threads: PlannedThread[];
  oldThreads: RemoteThread[];
}

export interface ReindexPlan {
  sessions: PlannedSession[];
  orphans: RemoteThread[];
  remoteThreadCount: number;
  remoteMessageCount: number;
  expectedThreadCount: number;
  expectedMessageCount: number;
}

interface Args {
  execute: boolean;
  deleteOrphans: boolean;
  apiUrl: string;
  backupDir: string;
}

interface ManifestSession {
  sessionId: string;
  status: 'pending' | 'rebuilding' | 'validated' | 'failed';
  oldThreadIds: string[];
  expected: Array<{ id: string; spaceId: string; messages: number; digest: string }>;
  position: CursorPosition;
  epoch: number;
  threadCreated: number;
  error?: string;
}

interface ReindexManifest {
  version: number;
  createdAt: string;
  completedAt?: string;
  source: string;
  apiUrl: string;
  preflight: {
    remoteThreads: number;
    remoteMessages: number;
    expectedThreads: number;
    expectedMessages: number;
    orphanThreadIds: string[];
  };
  backups: {
    nmemExport: string;
    nmemExportSha256?: string;
    centralDb: string;
    centralDbSha256?: string;
    remoteInventory: string;
  };
  sessions: ManifestSession[];
  deletedOrphans: string[];
  validation?: {
    remoteThreads: number;
    remoteMessages: number;
  };
}

interface ThreadMessageNode {
  role: string;
  content: string;
  timestamp?: string | null;
  order_index?: number;
}

function normalizedTimestamp(value: string | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}

export function messageDigest(messages: Array<{ role: string; content: string }>): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(JSON.stringify([message.role, message.content]));
    hash.update('\n');
  }
  return hash.digest('hex');
}

export function reconstructHistoricalTranscript(
  sessionId: string,
  inRows: TranscriptRow[],
  outRows: TranscriptRow[],
): HistoricalTranscript {
  const batch = buildMessages(inRows, outRows);
  const timestamps = new Map<string, string | null>();
  for (const row of inRows) timestamps.set(`in:${row.seq}`, normalizedTimestamp(row.timestamp));
  for (const row of outRows) timestamps.set(`out:${row.seq}`, normalizedTimestamp(row.timestamp));

  const enriched = batch.messages.map((message) => ({
    ...message,
    timestamp: timestamps.get(`${message.source}:${message.seq}`) ?? null,
  })) satisfies HistoricalMessage[];
  const resetOrders = batch.resetBoundaries.map((boundary) => boundary.order);
  const segments = segmentByEpoch(enriched, resetOrders, 0);
  const epochs = segments.map((segment) => {
    const messages = segment.messages as HistoricalMessage[];
    return {
      epoch: segment.epoch,
      threadId: threadIdForEpoch(sessionId, segment.epoch),
      messages,
      digest: messageDigest(messages),
    };
  });
  const epoch = batch.resetBoundaries.length;
  return {
    position: batch.position,
    epoch,
    threadCreated: epochs.some((candidate) => candidate.epoch === epoch) ? 1 : 0,
    epochs,
  };
}

export function remoteBaseId(threadId: string): string {
  return threadId.replace(/#\d+$/, '');
}

function epochTitle(base: string, epoch: number): string {
  return epoch === 0 ? base : `${base} (cleared ${epoch})`;
}

function sessionFallbackTitle(db: Database.Database, session: SessionRow): string {
  if (session.messaging_group_id) {
    const group = db
      .prepare('SELECT name, channel_type, platform_id FROM messaging_groups WHERE id = ?')
      .get(session.messaging_group_id) as
      { name: string | null; channel_type: string; platform_id: string } | undefined;
    if (group?.name) return group.name;
    if (group) return `${group.channel_type}:${group.platform_id}`;
  }
  return `NanoClaw ${session.id}`;
}

function readTranscriptRows(dbPath: string, table: 'messages_in' | 'messages_out'): TranscriptRow[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT seq, timestamp, content FROM ${table} ORDER BY seq ASC`).all() as TranscriptRow[];
  } finally {
    db.close();
  }
}

function buildPlan(db: Database.Database, remoteThreads: RemoteThread[]): ReindexPlan {
  const remoteByBase = new Map<string, RemoteThread[]>();
  for (const remote of remoteThreads) {
    if (remote.source !== SOURCE) throw new Error(`unexpected remote source for ${remote.id}: ${remote.source}`);
    const base = remoteBaseId(remote.id);
    const list = remoteByBase.get(base) ?? [];
    list.push(remote);
    remoteByBase.set(base, list);
  }

  const sessions = db
    .prepare(
      `SELECT s.id, s.agent_group_id, s.messaging_group_id, s.thread_id,
              s.status, s.container_status, s.last_active,
              s.created_at, s.logical_channel_id
         FROM nmem_export_cursor c
         JOIN sessions s ON s.id = c.session_id
        ORDER BY s.id`,
    )
    .all() as SessionRow[];
  const planned: PlannedSession[] = [];
  for (const session of sessions) {
    const sessionDir = path.join(DATA_DIR, 'v2-sessions', session.agent_group_id, session.id);
    const inPath = path.join(sessionDir, 'inbound.db');
    const outPath = path.join(sessionDir, 'outbound.db');
    if (!fs.existsSync(inPath) || !fs.existsSync(outPath)) {
      throw new Error(`source databases missing for ${session.id}`);
    }
    const transcript = reconstructHistoricalTranscript(
      session.id,
      readTranscriptRows(inPath, 'messages_in'),
      readTranscriptRows(outPath, 'messages_out'),
    );
    const oldThreads = (remoteByBase.get(session.id) ?? []).sort((a, b) => a.id.localeCompare(b.id));
    remoteByBase.delete(session.id);
    const spaces = [...new Set(oldThreads.map((thread) => thread.space_id))];
    if (spaces.length > 1) {
      throw new Error(`ambiguous nMem spaces for ${session.id}: ${spaces.join(', ')}`);
    }
    const spaceId = spaces[0] ?? process.env.NMEM_EXPORT_SPACE?.trim() ?? 'default';
    const fallbackTitle = sessionFallbackTitle(db, session);
    const oldById = new Map(oldThreads.map((thread) => [thread.id, thread]));
    const threads = transcript.epochs.map((historical) => {
      const old = oldById.get(historical.threadId);
      return {
        ...historical,
        title: old?.title || epochTitle(fallbackTitle, historical.epoch),
        spaceId,
        previousSummary: old?.summary ?? null,
        wasFavorite: old?.is_favorite === true,
        previousMessageCount: old?.messages ?? null,
      };
    });
    planned.push({ session, transcript, threads, oldThreads });
  }

  const orphans = [...remoteByBase.values()].flat().sort((a, b) => a.id.localeCompare(b.id));
  return {
    sessions: planned,
    orphans,
    remoteThreadCount: remoteThreads.length,
    remoteMessageCount: remoteThreads.reduce((sum, thread) => sum + thread.messages, 0),
    expectedThreadCount: planned.reduce((sum, session) => sum + session.threads.length, 0),
    expectedMessageCount: planned.reduce(
      (sum, session) => sum + session.threads.reduce((threadSum, thread) => threadSum + thread.messages.length, 0),
      0,
    ),
  };
}

function parseArgs(argv: string[]): Args {
  let execute = false;
  let deleteOrphans = false;
  let apiUrl = '';
  let backupDir = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--execute') execute = true;
    else if (arg === '--delete-orphans') deleteOrphans = true;
    else if (arg === '--api-url') apiUrl = (argv[++i] || '').replace(/\/$/, '');
    else if (arg === '--backup-dir') backupDir = path.resolve(argv[++i] || '');
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: pnpm exec tsx scripts/reindex-nmem-export.ts [--execute] [--delete-orphans] [--api-url URL] [--backup-dir PATH]\n',
      );
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!apiUrl) apiUrl = nmemApiUrl(hostExtensionSettings);
  if (!backupDir) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupDir = path.join(DATA_DIR, 'backups', `nmem-reindex-${stamp}`);
  }
  return { execute, deleteOrphans, apiUrl, backupDir };
}

async function apiJson<T>(apiUrl: string, pathname: string, init: RequestInit = {}, timeoutMs = 120_000): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${apiUrl}${pathname}`, {
      ...init,
      headers: {
        ...nmemAuthHeaders(hostExtensionSettings),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        `nMem ${init.method || 'GET'} ${pathname} failed: HTTP ${response.status}: ${text.slice(0, 2_000)}`,
      );
    }
    return (text ? JSON.parse(text) : {}) as T;
  } finally {
    clearTimeout(timeout);
  }
}

async function listSpaces(apiUrl: string): Promise<string[]> {
  const response = await apiJson<{ spaces?: Array<{ id: string }> }>(apiUrl, '/spaces?limit=1000');
  const spaces = (response.spaces ?? []).map((space) => space.id);
  return spaces.length > 0 ? spaces : ['default'];
}

async function listRemoteThreads(apiUrl: string): Promise<RemoteThread[]> {
  const all: RemoteThread[] = [];
  for (const spaceId of await listSpaces(apiUrl)) {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const params = new URLSearchParams({
        source: SOURCE,
        space_id: spaceId,
        limit: String(PAGE_SIZE),
        offset: String(offset),
      });
      const response = await apiJson<{ threads?: RemoteThread[] } | RemoteThread[]>(
        apiUrl,
        `/threads?${params.toString()}`,
      );
      const page = Array.isArray(response) ? response : (response.threads ?? []);
      all.push(...page);
      if (page.length < PAGE_SIZE) break;
    }
  }
  const unique = new Map(all.map((thread) => [`${thread.space_id}\0${thread.id}`, thread]));
  return [...unique.values()].sort((a, b) => `${a.space_id}/${a.id}`.localeCompare(`${b.space_id}/${b.id}`));
}

let activeHostMaintenanceLease: HostMaintenanceLease | null = null;

function assertHostStopped(): void {
  if (!activeHostMaintenanceLease) throw new Error('Host maintenance lock is not held');
  activeHostMaintenanceLease.assertOwned();
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

async function createBackups(
  args: Args,
  db: Database.Database,
  plan: ReindexPlan,
  remoteThreads: RemoteThread[],
): Promise<{ manifest: ReindexManifest; manifestPath: string }> {
  fs.mkdirSync(args.backupDir, { recursive: false, mode: 0o700 });
  const remoteInventory = path.join(args.backupDir, 'nanoclaw-thread-inventory.json');
  const centralDb = path.join(args.backupDir, 'v2-before-reindex.db');
  const nmemExport = path.join(args.backupDir, 'nmem-full-before-reindex.zip');
  writeJsonAtomic(remoteInventory, remoteThreads);
  await db.backup(centralDb);

  const exportResult = await apiJson<{ success?: boolean; export_path?: string }>(
    args.apiUrl,
    '/data/export',
    {
      method: 'POST',
      body: JSON.stringify({ export_path: nmemExport, compress: true, overwrite: false, async: false }),
    },
    600_000,
  );
  if (exportResult.success !== true || !fs.existsSync(nmemExport)) {
    throw new Error(`nMem portable export did not create ${nmemExport}`);
  }

  const manifest: ReindexManifest = {
    version: REINDEX_VERSION,
    createdAt: new Date().toISOString(),
    source: SOURCE,
    apiUrl: args.apiUrl,
    preflight: {
      remoteThreads: plan.remoteThreadCount,
      remoteMessages: plan.remoteMessageCount,
      expectedThreads: plan.expectedThreadCount,
      expectedMessages: plan.expectedMessageCount,
      orphanThreadIds: plan.orphans.map((thread) => thread.id),
    },
    backups: {
      nmemExport,
      nmemExportSha256: await sha256File(nmemExport),
      centralDb,
      centralDbSha256: await sha256File(centralDb),
      remoteInventory,
    },
    sessions: plan.sessions.map((session) => ({
      sessionId: session.session.id,
      status: 'pending',
      oldThreadIds: session.oldThreads.map((thread) => thread.id),
      expected: session.threads.map((thread) => ({
        id: thread.threadId,
        spaceId: thread.spaceId,
        messages: thread.messages.length,
        digest: thread.digest,
      })),
      position: session.transcript.position,
      epoch: session.transcript.epoch,
      threadCreated: session.transcript.threadCreated,
    })),
    deletedOrphans: [],
  };
  const manifestPath = path.join(args.backupDir, 'manifest.json');
  writeJsonAtomic(manifestPath, manifest);
  return { manifest, manifestPath };
}

async function deleteThread(apiUrl: string, thread: RemoteThread): Promise<void> {
  assertHostStopped();
  const params = new URLSearchParams({ cascade_delete_memories: 'false', space_id: thread.space_id });
  const response = await apiJson<{
    deleted_messages?: number;
    deleted_memories?: number;
    cascade_deletion?: boolean;
  }>(apiUrl, `/threads/${encodeURIComponent(thread.id)}?${params.toString()}`, { method: 'DELETE' });
  if (response.cascade_deletion === true || (response.deleted_memories ?? 0) !== 0) {
    throw new Error(`unsafe delete response for ${thread.id}: memory cascade was reported`);
  }
  if ((response.deleted_messages ?? -1) !== thread.messages) {
    throw new Error(
      `delete count mismatch for ${thread.id}: expected ${thread.messages}, deleted ${response.deleted_messages ?? 'unknown'}`,
    );
  }
}

function wireMessages(messages: HistoricalMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    timestamp: message.timestamp,
    metadata: {
      nanoclaw_source_ledger: message.source,
      nanoclaw_source_seq: message.seq,
      nanoclaw_merged_order: message.order,
      nanoclaw_reindex_version: REINDEX_VERSION,
    },
  }));
}

async function importPlannedThread(apiUrl: string, thread: PlannedThread): Promise<void> {
  assertHostStopped();
  const chunks = chunkMessages(thread.messages, REINDEX_CHUNK_MAX_MESSAGES, REINDEX_CHUNK_MAX_BYTES);
  if (chunks.length === 0) throw new Error(`refusing to import empty thread ${thread.threadId}`);
  const first = chunks[0] as HistoricalMessage[];
  const imported = await apiJson<{
    success: boolean;
    imported_count: number;
    failed_count: number;
    results: Array<{
      success: boolean;
      thread_id: string;
      message_count: number;
      messages_added: number;
      error?: string;
    }>;
  }>(apiUrl, '/threads/import', {
    method: 'POST',
    body: JSON.stringify({
      thread_id: thread.threadId,
      title: thread.title,
      source: SOURCE,
      space_id: thread.spaceId,
      messages: wireMessages(first),
      metadata: {
        nanoclaw_reindex_version: REINDEX_VERSION,
        nanoclaw_previous_summary: thread.previousSummary,
      },
    }),
  });
  const result = imported.results?.[0];
  if (!imported.success || imported.failed_count !== 0 || !result?.success || result.thread_id !== thread.threadId) {
    throw new Error(`nMem import rejected ${thread.threadId}: ${result?.error || 'unknown import failure'}`);
  }
  if (result.message_count !== first.length) {
    throw new Error(`initial import count mismatch for ${thread.threadId}: ${result.message_count} != ${first.length}`);
  }

  let total = first.length;
  for (let index = 1; index < chunks.length; index++) {
    assertHostStopped();
    const chunk = chunks[index] as HistoricalMessage[];
    const appended = await apiJson<{
      success: boolean;
      thread_id: string;
      messages_added: number;
      total_messages: number;
    }>(apiUrl, `/threads/${encodeURIComponent(thread.threadId)}/append`, {
      method: 'POST',
      body: JSON.stringify({
        messages: wireMessages(chunk),
        deduplicate: false,
        idempotency_key: `${thread.threadId}:reindex-v${REINDEX_VERSION}:chunk-${index}`,
        space_id: thread.spaceId,
      }),
    });
    total += chunk.length;
    if (!appended.success || appended.messages_added !== chunk.length || appended.total_messages !== total) {
      throw new Error(
        `append count mismatch for ${thread.threadId} chunk ${index}: added=${appended.messages_added}, total=${appended.total_messages}, expected=${total}`,
      );
    }
  }

  if (thread.wasFavorite) {
    const params = new URLSearchParams({ is_favorite: 'true', space_id: thread.spaceId });
    await apiJson(apiUrl, `/threads/${encodeURIComponent(thread.threadId)}/favorite?${params.toString()}`, {
      method: 'POST',
    });
  }
}

async function fetchThreadMessages(apiUrl: string, threadId: string, spaceId: string): Promise<ThreadMessageNode[]> {
  const messages: ThreadMessageNode[] = [];
  let expectedTotal: number | null = null;
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset), space_id: spaceId });
    const response = await apiJson<{ messages: ThreadMessageNode[]; total_messages: number }>(
      apiUrl,
      `/threads/${encodeURIComponent(threadId)}?${params.toString()}`,
    );
    expectedTotal = response.total_messages;
    messages.push(...response.messages);
    if (messages.length >= response.total_messages || response.messages.length === 0) break;
  }
  if (expectedTotal === null || messages.length !== expectedTotal) {
    throw new Error(`remote pagination mismatch for ${threadId}: ${messages.length} != ${expectedTotal}`);
  }
  return messages.sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0));
}

async function validatePlannedThread(apiUrl: string, thread: PlannedThread): Promise<void> {
  const remote = await fetchThreadMessages(apiUrl, thread.threadId, thread.spaceId);
  if (remote.length !== thread.messages.length) {
    throw new Error(`remote count mismatch for ${thread.threadId}: ${remote.length} != ${thread.messages.length}`);
  }
  const digest = messageDigest(remote);
  if (digest !== thread.digest) {
    throw new Error(`remote content digest mismatch for ${thread.threadId}: ${digest} != ${thread.digest}`);
  }
}

function updateCursor(db: Database.Database, session: PlannedSession): void {
  const now = new Date().toISOString();
  const { position, epoch, threadCreated } = session.transcript;
  const result = db
    .prepare(
      `UPDATE nmem_export_cursor
          SET last_seq = ?, last_in_seq = ?, last_out_seq = ?, thread_created = ?,
              epoch = ?, last_pushed_at = ?, updated_at = ?
        WHERE session_id = ?`,
    )
    .run(
      Math.max(position.inSeq, position.outSeq),
      position.inSeq,
      position.outSeq,
      threadCreated,
      epoch,
      now,
      now,
      session.session.id,
    );
  if (result.changes !== 1) throw new Error(`cursor update affected ${result.changes} rows for ${session.session.id}`);
}

async function executePlan(
  args: Args,
  db: Database.Database,
  plan: ReindexPlan,
  manifest: ReindexManifest,
  manifestPath: string,
): Promise<void> {
  for (let index = 0; index < plan.sessions.length; index++) {
    const session = plan.sessions[index];
    const state = manifest.sessions[index];
    state.status = 'rebuilding';
    writeJsonAtomic(manifestPath, manifest);
    process.stdout.write(
      `[${index + 1}/${plan.sessions.length}] ${session.session.id}: replacing ${session.oldThreads.length} with ${session.threads.length} threads\n`,
    );
    try {
      for (const old of session.oldThreads) await deleteThread(args.apiUrl, old);
      for (const thread of session.threads) {
        await importPlannedThread(args.apiUrl, thread);
        await validatePlannedThread(args.apiUrl, thread);
      }
      updateCursor(db, session);
      state.status = 'validated';
      writeJsonAtomic(manifestPath, manifest);
    } catch (error) {
      state.status = 'failed';
      state.error = error instanceof Error ? error.message : String(error);
      writeJsonAtomic(manifestPath, manifest);
      throw error;
    }
  }

  if (plan.orphans.length > 0 && !args.deleteOrphans) {
    throw new Error(`postcondition blocked by ${plan.orphans.length} orphan threads; rerun with --delete-orphans`);
  }
  for (const orphan of plan.orphans) {
    await deleteThread(args.apiUrl, orphan);
    manifest.deletedOrphans.push(orphan.id);
    writeJsonAtomic(manifestPath, manifest);
  }

  const after = await listRemoteThreads(args.apiUrl);
  const expected = new Map(
    plan.sessions.flatMap((session) =>
      session.threads.map((thread) => [`${thread.spaceId}\0${thread.threadId}`, thread] as const),
    ),
  );
  const actual = new Map(after.map((thread) => [`${thread.space_id}\0${thread.id}`, thread] as const));
  if (actual.size !== expected.size)
    throw new Error(`global thread count mismatch: ${actual.size} != ${expected.size}`);
  for (const [key, thread] of expected) {
    const remote = actual.get(key);
    if (!remote) throw new Error(`missing remote thread after rebuild: ${thread.threadId}`);
    if (remote.messages !== thread.messages.length) {
      throw new Error(
        `global message count mismatch for ${thread.threadId}: ${remote.messages} != ${thread.messages.length}`,
      );
    }
  }
  const remoteMessages = after.reduce((sum, thread) => sum + thread.messages, 0);
  if (remoteMessages !== plan.expectedMessageCount) {
    throw new Error(`global aggregate message count mismatch: ${remoteMessages} != ${plan.expectedMessageCount}`);
  }
  manifest.completedAt = new Date().toISOString();
  manifest.validation = { remoteThreads: after.length, remoteMessages };
  writeJsonAtomic(manifestPath, manifest);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const maintenanceLease = args.execute ? acquireHostMaintenanceLease(process.cwd()) : null;
  activeHostMaintenanceLease = maintenanceLease;
  let db: Database.Database | null = null;
  try {
    await apiJson(args.apiUrl, '/health', {}, 5_000);
    const remoteThreads = await listRemoteThreads(args.apiUrl);
    db = new Database(path.join(DATA_DIR, 'v2.db'));
    const plan = buildPlan(db, remoteThreads);
    const legacyCursorCount = (
      db
        .prepare('SELECT COUNT(*) AS count FROM nmem_export_cursor WHERE last_in_seq IS NULL OR last_out_seq IS NULL')
        .get() as { count: number }
    ).count;
    process.stdout.write(
      `${JSON.stringify(
        {
          mode: args.execute ? 'execute' : 'dry-run',
          source: SOURCE,
          sessions: plan.sessions.length,
          remoteThreads: plan.remoteThreadCount,
          remoteMessages: plan.remoteMessageCount,
          expectedThreads: plan.expectedThreadCount,
          expectedMessages: plan.expectedMessageCount,
          messageDelta: plan.expectedMessageCount - plan.remoteMessageCount,
          legacyCursorRows: legacyCursorCount,
          orphans: plan.orphans.map((thread) => ({ id: thread.id, messages: thread.messages })),
          changedThreads: plan.sessions
            .flatMap((session) => session.threads)
            .filter((thread) => thread.previousMessageCount !== thread.messages.length)
            .map((thread) => ({
              id: thread.threadId,
              before: thread.previousMessageCount,
              after: thread.messages.length,
              delta: thread.messages.length - (thread.previousMessageCount ?? 0),
            })),
          backupDir: args.execute ? args.backupDir : null,
        },
        null,
        2,
      )}\n`,
    );
    if (!args.execute) return;
    assertHostStopped();
    if (fs.existsSync(args.backupDir)) throw new Error(`backup directory already exists: ${args.backupDir}`);
    const { manifest, manifestPath } = await createBackups(args, db, plan, remoteThreads);
    process.stdout.write(`Backups complete: ${args.backupDir}\n`);
    await executePlan(args, db, plan, manifest, manifestPath);
    process.stdout.write(
      `Reindex complete: ${plan.expectedThreadCount} threads, ${plan.expectedMessageCount} messages; manifest ${manifestPath}\n`,
    );
  } finally {
    db?.close();
    activeHostMaintenanceLease = null;
    if (maintenanceLease && !maintenanceLease.release()) {
      throw new Error('Host maintenance lock ownership changed before release');
    }
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
