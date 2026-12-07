import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';

import type { UsageCounters, UsageSnapshot } from '../contracts/shared/usage-cumulative.js';

export interface HistoryRowRef {
  agentGroupId: string;
  sessionId: string;
  createdAt: string;
}

export type HistoryBaseline =
  | {
      kind: 'cost-state' | 'none';
      snapshot: UsageSnapshot | null;
      transcript: string;
      baselinePosition: number;
    }
  | { kind: 'unknown'; reason: 'no-record' | 'no-turn-entry' | 'unreadable' };

export interface HistoryEvidence {
  (row: HistoryRowRef): HistoryBaseline;
  unreadable?: () => string[];
}

const AGENT_PROJECT_DIR = '-workspace-agent';
const RECORD_FILE_RE = /^([0-9a-fA-F-]{36})\.jsonl(?:\.rotated-\d+)?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_GAP_MS = 15 * 60 * 1000;
const MAX_TOKEN_VALUE = 1e15;
const MAX_COST_USD = 1e9;

interface RecordFile {
  path: string;
  uuid: string;
  projectDir: string;
}

interface ParsedRecord {
  readable: boolean;
  turns: Array<[number, number]>;
  costStates: Array<{ position: number; snapshot: UsageSnapshot }>;
}

function finiteAtMost(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
}

export function costStateSnapshot(entry: unknown, sessionId: string): UsageSnapshot | null {
  if (entry === null || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  if (e.type !== 'cost-state' || typeof e.sessionId !== 'string' || e.sessionId.toLowerCase() !== sessionId) {
    return null;
  }
  if (!finiteAtMost(e.totalCostUSD, MAX_COST_USD)) return null;
  if (e.modelUsage === null || typeof e.modelUsage !== 'object' || Array.isArray(e.modelUsage)) return null;
  const models: Record<string, UsageCounters> = {};
  const total = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  for (const [id, value] of Object.entries(e.modelUsage as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') return null;
    const v = value as Record<string, unknown>;
    const fields = [
      'inputTokens',
      'outputTokens',
      'cacheReadInputTokens',
      'cacheCreationInputTokens',
      'webSearchRequests',
      'costUSD',
    ];
    if (!fields.every((field) => finiteAtMost(v[field], MAX_TOKEN_VALUE))) return null;
    const c: UsageCounters = {
      input: v.inputTokens as number,
      cacheRead: v.cacheReadInputTokens as number,
      cacheWrite: v.cacheCreationInputTokens as number,
      output: v.outputTokens as number,
      costUsd: v.costUSD as number,
    };
    models[id] = c;
    total.input += c.input;
    total.cacheRead += c.cacheRead;
    total.cacheWrite += c.cacheWrite;
    total.output += c.output;
  }
  return { models, total: { ...total, costUsd: e.totalCostUSD } };
}

class RecordParser {
  readonly turns: Array<[number, number]> = [];
  readonly costStates: ParsedRecord['costStates'] = [];
  private position = 0;

  constructor(private readonly sessionId: string) {}

  line(raw: string): void {
    const position = this.position++;
    if (!raw.includes('"assistant"') && !raw.includes('"cost-state"')) return;
    let start = 0;
    while (start < raw.length && raw.charCodeAt(start) === 0) start++;
    let entry: unknown;
    try {
      entry = JSON.parse(start > 0 ? raw.slice(start) : raw);
    } catch {
      return;
    }
    if (entry === null || typeof entry !== 'object') return;
    const e = entry as { type?: unknown; timestamp?: unknown };
    if (e.type === 'cost-state') {
      const snapshot = costStateSnapshot(entry, this.sessionId);
      if (snapshot) this.costStates.push({ position, snapshot });
    } else if (e.type === 'assistant' && typeof e.timestamp === 'string') {
      const ms = Date.parse(e.timestamp);
      if (Number.isFinite(ms)) this.turns.push([ms, position]);
    }
  }

  finish(readable: boolean): ParsedRecord {
    this.turns.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return { readable, turns: this.turns, costStates: this.costStates };
  }
}

export function parseSessionRecord(content: string, sessionId: string): ParsedRecord {
  const parser = new RecordParser(sessionId);
  for (const line of content.split('\n')) parser.line(line);
  return parser.finish(true);
}

const MAX_LINE_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

export function readSessionRecord(file: string, sessionId: string): ParsedRecord {
  const parser = new RecordParser(sessionId);
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let oversized = false;
    const endLine = (tail: Buffer) => {
      if (!oversized) {
        const line = pending.length ? Buffer.concat([...pending, tail]) : tail;
        parser.line(line.toString('utf8'));
      } else parser.line('');
      pending = [];
      pendingBytes = 0;
      oversized = false;
    };
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, CHUNK_BYTES, null);
      if (n === 0) break;
      let from = 0;
      for (;;) {
        const nl = chunk.indexOf(10, from);
        if (nl === -1 || nl >= n) break;
        endLine(Buffer.from(chunk.subarray(from, nl)));
        from = nl + 1;
      }
      if (from < n) {
        pendingBytes += n - from;
        if (pendingBytes > MAX_LINE_BYTES) {
          oversized = true;
          pending = [];
        } else pending.push(Buffer.from(chunk.subarray(from, n)));
      }
    }
    if (pendingBytes > 0 || oversized) endLine(Buffer.alloc(0));
    return parser.finish(true);
  } catch {
    return parser.finish(false);
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function listRecordFiles(claudeHome: string): RecordFile[] {
  const root = path.join(claudeHome, 'projects');
  const found: RecordFile[] = [];
  let dirs: fs.Dirent[];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, dir.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const match = entry.isFile() ? RECORD_FILE_RE.exec(entry.name) : null;
      if (!match || !UUID_RE.test(match[1])) continue;
      found.push({ path: path.join(root, dir.name, entry.name), uuid: match[1].toLowerCase(), projectDir: dir.name });
    }
  }
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

function claimedSessions(outboundPath: string): Set<string> {
  const claims = new Set<string>();
  let db: Database.Database | null = null;
  try {
    db = new Database(outboundPath, { readonly: true, fileMustExist: true });
    const rows = db
      .prepare(
        `SELECT key, value FROM session_state
          WHERE key = 'continuation:claude'
             OR key LIKE 'saved-continuation:claude:%'
             OR key LIKE 'transcript-history:claude:%'`,
      )
      .all() as Array<{ key: string; value: string }>;
    for (const row of rows) {
      const id = row.key === 'continuation:claude' ? row.value : row.key.slice(row.key.indexOf(':claude:') + 8);
      if (UUID_RE.test(id)) claims.add(id.toLowerCase());
    }
  } catch {
  } finally {
    db?.close();
  }
  return claims;
}

function panelSessionCount(groupDir: string): number {
  try {
    return fs
      .readdirSync(groupDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(groupDir, d.name, 'outbound.db'))).length;
  } catch {
    return 0;
  }
}

function lastAtOrBefore<T>(sorted: readonly T[], value: number, key: (item: T) => number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (key(sorted[mid]) <= value) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

export function sessionRecordEvidence(
  sessionsDir: string,
  opts: { maxGapMs?: number; claudeHomeFor?: (agentGroupId: string) => string } = {},
): HistoryEvidence {
  const maxGapMs = opts.maxGapMs ?? DEFAULT_MAX_GAP_MS;
  const claudeHomeFor = opts.claudeHomeFor ?? ((group: string) => path.join(sessionsDir, group, '.claude-shared'));
  const filesByGroup = new Map<string, RecordFile[]>();
  const filesBySession = new Map<string, RecordFile[]>();
  const parsed = new Map<string, ParsedRecord>();

  const sessionFiles = (row: HistoryRowRef): RecordFile[] => {
    const key = `${row.agentGroupId}\u0000${row.sessionId}`;
    const cached = filesBySession.get(key);
    if (cached) return cached;
    let all = filesByGroup.get(row.agentGroupId);
    if (!all) {
      all = listRecordFiles(claudeHomeFor(row.agentGroupId));
      filesByGroup.set(row.agentGroupId, all);
    }
    const groupDir = path.join(sessionsDir, row.agentGroupId);
    const claims = claimedSessions(path.join(groupDir, row.sessionId, 'outbound.db'));
    const single = panelSessionCount(groupDir) <= 1;
    const files = all.filter((f) => claims.has(f.uuid) || (single && f.projectDir === AGENT_PROJECT_DIR));
    filesBySession.set(key, files);
    return files;
  };

  const unreadable: string[] = [];
  const record = (file: RecordFile): ParsedRecord => {
    let p = parsed.get(file.path);
    if (!p) {
      p = readSessionRecord(file.path, file.uuid);
      if (!p.readable) unreadable.push(file.path);
      parsed.set(file.path, p);
    }
    return p;
  };

  const evidence: HistoryEvidence = (row) => {
    const files = sessionFiles(row);
    if (files.length === 0) return { kind: 'unknown', reason: 'no-record' };
    const at = Date.parse(row.createdAt);
    let best: { file: RecordFile; ms: number; position: number } | null = null;
    for (const file of files) {
      const { turns, readable } = record(file);
      if (!readable) return { kind: 'unknown', reason: 'unreadable' };
      const i = lastAtOrBefore(turns, at, (t) => t[0]);
      if (i < 0) continue;
      const [ms, position] = turns[i];
      if (!best || ms > best.ms) best = { file, ms, position };
    }
    if (!best || at - best.ms > maxGapMs) return { kind: 'unknown', reason: 'no-turn-entry' };
    const { costStates } = record(best.file);
    const j = lastAtOrBefore(costStates, best.position, (c) => c.position);
    return j < 0
      ? { kind: 'none', snapshot: null, transcript: best.file.path, baselinePosition: -1 }
      : {
          kind: 'cost-state',
          snapshot: costStates[j].snapshot,
          transcript: best.file.path,
          baselinePosition: costStates[j].position,
        };
  };
  evidence.unreadable = () => [...unreadable];
  return evidence;
}

export function sessionsDirBeside(databaseFile: string): string | null {
  if (!databaseFile || databaseFile === ':memory:') return null;
  const dir = path.join(path.dirname(databaseFile), 'v2-sessions');
  try {
    return fs.statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}
