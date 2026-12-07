import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, afterEach } from 'vitest';
import * as ts from 'typescript-eslint-compiler';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  cancelDelivery,
  ensureSchema,
  hasUnsettledInbound,
  migrateLearningTurnAuthority,
  getCompletedDeliveryIds,
  getContainerState,
  getDeliveredIds,
  getDeliveryStates,
  getInboundSourceSessionId,
  markDelivered,
  markDeliveryFailed,
  markDeliveryRetrying,
  markLegacyDeliveryFailed,
  migrateDeliveredTable,
  getDueOutboundMessages,
  migrateMessagesInTable,
  openOutboundDb,
  openOutboundDbRw,
  retryDeliveryNow,
  retryWithBackoff,
} from './session-db.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from './schema.js';

const TEST_DIR = '/tmp/nanoclaw-session-db-test';
const DB_PATH = path.join(TEST_DIR, 'inbound.db');

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

function listTsFiles(root: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

function sqlWritePattern(tables: string[]): RegExp {
  const target = `(?:${tables.join('|')})`;
  return new RegExp(
    String.raw`\b(?:INSERT(?:\s+OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE))?\s+INTO|UPDATE|DELETE\s+FROM|ALTER\s+TABLE)\s+${target}\b`,
    'gi',
  );
}

function lineForOffset(text: string, offset: number): number {
  return text.slice(0, offset).split('\n').length;
}

function findSqlWriteViolations(files: string[], pattern: RegExp): string[] {
  return files.flatMap((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return [...text.matchAll(pattern)].map(
      (match) => `${path.relative(process.cwd(), file)}:${lineForOffset(text, match.index ?? 0)}`,
    );
  });
}

describe('session SQLite writer-boundary invariants', () => {
  it('opens outbound.db read-only on the host outside schema initialization', () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const dbPath = path.join(TEST_DIR, 'outbound.db');
    ensureSchema(dbPath, 'outbound');

    const db = openOutboundDb(dbPath);
    try {
      expect(() =>
        db
          .prepare(
            `INSERT INTO messages_out (id, seq, timestamp, kind, content)
           VALUES ('host-write-blocked', 2, datetime('now'), 'chat', '{}')`,
          )
          .run(),
      ).toThrow(/readonly|read-only/i);
    } finally {
      db.close();
    }
  });

  it('keeps host production code from writing container-owned outbound tables', () => {
    const files = listTsFiles(path.join(process.cwd(), 'src'));
    const hostWritePattern = sqlWritePattern(['messages_out', 'processing_ack', 'session_state', 'container_state']);
    const allowed = new Set([path.join(process.cwd(), 'src/shared/db/session-db.ts')]);
    const violations = findSqlWriteViolations(
      files.filter((file) => !allowed.has(file)),
      hostWritePattern,
    );

    expect(violations).toEqual([]);
  });

  it('keeps container production code from writing host-owned inbound tables', () => {
    const files = listTsFiles(path.join(process.cwd(), 'container/agent-runner/src'));
    const containerWritePattern = sqlWritePattern([
      'messages_in',
      'delivered',
      'destinations',
      'session_routing',
      'prefetched_content',
    ]);
    const violations = findSqlWriteViolations(files, containerWritePattern);

    expect(violations).toEqual([]);
  });

  it('keeps direct production session DB opens on the read side read-only', () => {
    const readonlyViolations = (files: string[], pathPattern: RegExp) =>
      files.flatMap((file) => {
        const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        const violations: string[] = [];
        const visit = (node: ts.Node) => {
          if (
            ts.isNewExpression(node) &&
            node.expression.getText(source) === 'Database' &&
            node.arguments?.[0] &&
            pathPattern.test(node.arguments[0].getText(source))
          ) {
            const options = node.arguments[1];
            const readonly =
              options &&
              ts.isObjectLiteralExpression(options) &&
              options.properties.some(
                (property) =>
                  ts.isPropertyAssignment(property) &&
                  property.name.getText(source) === 'readonly' &&
                  property.initializer.kind === ts.SyntaxKind.TrueKeyword,
              );
            if (!readonly)
              violations.push(
                `${path.relative(process.cwd(), file)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`,
              );
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
        return violations;
      });
    const hostViolations = readonlyViolations(
      listTsFiles(path.join(process.cwd(), 'src')),
      /(outboundDbPath|outboundPath|\/workspace\/outbound\.db)/,
    );
    const containerViolations = readonlyViolations(
      listTsFiles(path.join(process.cwd(), 'container/agent-runner/src')),
      /(inboundPath\(|inboundDbPath|\/workspace\/inbound\.db)/,
    );

    expect([...hostViolations, ...containerViolations]).toEqual([]);
  });

  it('keeps container production inbound reads on fresh Apple-Container-safe snapshots', () => {
    const allowed = new Set([
      // The cached handle is retained only for in-memory tests and the
      // snapshot helper implementation. Production readers must not call it
      // directly, because long-lived Bun SQLite readers can see stale
      // host-written pages across Apple Container/VirtioFS.
      path.join(process.cwd(), 'container/agent-runner/src/core/db/connection.ts'),
    ]);
    const violations = listTsFiles(path.join(process.cwd(), 'container/agent-runner/src')).flatMap((file) => {
      if (allowed.has(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) => {
          const trimmed = line.trimStart();
          if (trimmed.startsWith('//') || trimmed.startsWith('*')) return [];
          return /\bgetInboundDb\s*\(/.test(line) ? [`${path.relative(process.cwd(), file)}:${index + 1}`] : [];
        });
    });

    expect(violations).toEqual([]);
  });

  it('keeps host delivery inbound handles scoped to short operation helpers', () => {
    const file = path.join(process.cwd(), 'src/core/delivery/delivery.ts');
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split('\n');
    const directOpenViolations = lines.flatMap((line, index) => {
      if (!line.includes('openInboundDb(')) return [];
      if (line.includes('const db = openInboundDb(agentGroupId, sessionId);')) return [];
      return [`src/core/delivery/delivery.ts:${index + 1}`];
    });

    expect(directOpenViolations).toEqual([]);
    expect(text).not.toMatch(/\blet\s+inDb\b/);
    expect(text).not.toContain('inDb.close();');
    const signatureStart = text.indexOf('async function deliverMessage(');
    const signatureEnd = text.indexOf('): Promise', signatureStart);
    expect(text.slice(signatureStart, signatureEnd)).not.toContain('inDb');
  });

  it('keeps delivery actions from holding inbound.db across handler-level wake paths', () => {
    const deliveryActionOptionViolations = listTsFiles(path.join(process.cwd(), 'src')).flatMap((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return text.includes('usesInboundDb') ? [path.relative(process.cwd(), file)] : [];
    });
    expect(deliveryActionOptionViolations).toEqual([]);

    const schedulingActions = fs.readFileSync(path.join(process.cwd(), 'src/extensions/scheduling/actions.ts'), 'utf8');
    expect(schedulingActions).not.toMatch(/^import[^;]*\b(openInboundDb|openOutboundDb|writeSessionMessage)\b/m);
    const missNotifier = schedulingActions.indexOf('function notifyMutationMissed(');
    expect(missNotifier).toBeGreaterThan(-1);
    expect(schedulingActions.indexOf('wake: true', missNotifier)).toBeGreaterThan(missNotifier);
    for (const mutationCall of ['const touched = spec.mutate(', 'schedulingHost.get().agent.updateTask(']) {
      const mutationStart = schedulingActions.indexOf(mutationCall);
      expect(mutationStart).toBeGreaterThan(-1);
      const notificationStart = schedulingActions.indexOf('if (result.touched === 0', mutationStart);
      expect(notificationStart).toBeGreaterThan(mutationStart);
      expect(schedulingActions.indexOf('notifyMutationMissed(', notificationStart)).toBeGreaterThan(notificationStart);
    }

    const createAgent = fs.readFileSync(
      path.join(process.cwd(), 'src/extensions/agent-to-agent/create-agent.ts'),
      'utf8',
    );
    expect(createAgent).toContain('resolveInitiatorUserIdFromSession');
    expect(createAgent).toContain('notifyAgent(');
    const createAgentInitiatorLookup = createAgent.indexOf('const initiator = resolveInitiatorUserIdFromSession');
    const createAgentFirstNotifyAfterLookup = createAgent.indexOf('notifyAgent(', createAgentInitiatorLookup);
    expect(createAgentInitiatorLookup).toBeGreaterThan(-1);
    expect(createAgentInitiatorLookup).toBeLessThan(createAgentFirstNotifyAfterLookup);
  });

  it('keeps host sweep from holding session DB handles across container wake awaits', () => {
    const hostSweep = fs.readFileSync(path.join(process.cwd(), 'src/core/host-sweep.ts'), 'utf8');
    const hostSweepLines = hostSweep.split('\n');
    const wakeViolations = hostSweepLines.flatMap((line, index) => {
      if (!line.includes('await wakeContainer(session)')) return [];
      const precedingWindow = hostSweepLines.slice(Math.max(0, index - 5), index).join('\n');
      return precedingWindow.includes('closeSessionDbsBeforeAwait();') ? [] : [`src/core/host-sweep.ts:${index + 1}`];
    });

    expect(wakeViolations).toEqual([]);

    const recurrence = fs.readFileSync(path.join(process.cwd(), 'src/core/scheduling/recurrence.ts'), 'utf8');
    expect(recurrence).not.toContain('export async function handleRecurrence');
    expect(recurrence).not.toContain("await import('cron-parser')");
  });
});

describe('migrateMessagesInTable', () => {
  it('backfills series_id = id on legacy rows and is idempotent', () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const db = new Database(DB_PATH);
    db.exec(`
      CREATE TABLE messages_in (
        id             TEXT PRIMARY KEY,
        seq            INTEGER UNIQUE,
        kind           TEXT NOT NULL,
        timestamp      TEXT NOT NULL,
        status         TEXT DEFAULT 'pending',
        process_after  TEXT,
        recurrence     TEXT,
        tries          INTEGER DEFAULT 0,
        platform_id    TEXT,
        channel_type   TEXT,
        thread_id      TEXT,
        content        TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'task', datetime('now'), 'pending', '{}')",
    ).run('legacy-1', 2);

    migrateMessagesInTable(db);
    migrateMessagesInTable(db);

    const row = db.prepare('SELECT series_id FROM messages_in WHERE id = ?').get('legacy-1') as {
      series_id: string;
    };
    expect(row.series_id).toBe('legacy-1');
    db.close();
  });

  it('migrateMessagesInTable adds turn_id column to pre-existing inbound DB', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'inbound-migrate-'));
    const dbPath = join(tmpDir, 'inbound.db');
    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, status TEXT, timestamp TEXT, content TEXT);`,
    );
    db.exec(
      `INSERT INTO messages_in (id, seq, kind, status, timestamp, content) VALUES ('msg-1', 1, 'chat', 'pending', '2026-05-19T13:00Z', '{}');`,
    );
    migrateMessagesInTable(db);
    const cols = (db.prepare('PRAGMA table_info(messages_in)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('turn_id');
    db.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  it('migrateMessagesInTable adds the grounding system_prompt_addendum column', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'inbound-spa-'));
    const dbPath = join(tmpDir, 'inbound.db');
    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, status TEXT, timestamp TEXT, content TEXT);`,
    );
    migrateMessagesInTable(db);
    migrateMessagesInTable(db);
    const cols = (db.prepare('PRAGMA table_info(messages_in)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('system_prompt_addendum');
    db.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  it('migrateMessagesInTable is idempotent — running twice does not error', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'inbound-migrate-twice-'));
    const dbPath = join(tmpDir, 'inbound.db');
    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER, kind TEXT, status TEXT, timestamp TEXT, content TEXT);`,
    );
    migrateMessagesInTable(db);
    expect(() => migrateMessagesInTable(db)).not.toThrow();
    db.close();
    fs.rmSync(tmpDir, { recursive: true });
  });

  it('adds source_session_id on a legacy DB, leaves existing rows NULL, is idempotent', () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const db = new Database(DB_PATH);
    db.exec(`
      CREATE TABLE messages_in (
        id             TEXT PRIMARY KEY,
        seq            INTEGER UNIQUE,
        kind           TEXT NOT NULL,
        timestamp      TEXT NOT NULL,
        status         TEXT DEFAULT 'pending',
        process_after  TEXT,
        recurrence     TEXT,
        tries          INTEGER DEFAULT 0,
        platform_id    TEXT,
        channel_type   TEXT,
        thread_id      TEXT,
        content        TEXT NOT NULL
      );
    `);
    db.prepare(
      "INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'chat', datetime('now'), 'pending', '{}')",
    ).run('legacy-2', 2);

    migrateMessagesInTable(db);
    migrateMessagesInTable(db);

    const cols = (db.prepare("PRAGMA table_info('messages_in')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('source_session_id');

    expect(getInboundSourceSessionId(db, 'legacy-2')).toBeNull();
    expect(getInboundSourceSessionId(db, 'does-not-exist')).toBeNull();
    db.close();
  });
});

describe('inbound schema — prefetched_content', () => {
  it('creates prefetched_content with the documented columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prefetch-schema-'));
    const dbPath = join(dir, 'inbound.db');
    ensureSchema(dbPath, 'inbound');
    const db = new Database(dbPath);
    const cols = db.prepare(`PRAGMA table_info('prefetched_content')`).all() as Array<{
      name: string;
      type: string;
      pk: number;
    }>;
    db.close();
    const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
    expect(byName.url_hash).toMatchObject({ type: 'TEXT', pk: 1 });
    expect(byName.url).toMatchObject({ type: 'TEXT' });
    expect(byName.title).toMatchObject({ type: 'TEXT' });
    expect(byName.content_text).toMatchObject({ type: 'TEXT' });
    expect(byName.source).toMatchObject({ type: 'TEXT' });
    expect(byName.fetched_at).toMatchObject({ type: 'TEXT' });
  });
});

describe('delivery state helpers', () => {
  function openMemoryInbound(): Database.Database {
    const db = new Database(':memory:');
    db.exec(INBOUND_SCHEMA);
    migrateDeliveredTable(db);
    return db;
  }

  it('creates fresh delivered tables with retry metadata columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delivered-schema-'));
    const dbPath = join(dir, 'inbound.db');
    ensureSchema(dbPath, 'inbound');

    const db = new Database(dbPath);
    const columns = db.prepare("PRAGMA table_info('delivered')").all() as Array<{ name: string }>;
    db.close();

    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['attempts', 'next_attempt_at', 'last_attempt_at', 'last_error']),
    );
  });

  it('migrates delivered retry columns lazily', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE delivered (
        message_out_id TEXT PRIMARY KEY,
        platform_message_id TEXT,
        status TEXT NOT NULL DEFAULT 'delivered',
        delivered_at TEXT NOT NULL
      )
    `);

    migrateDeliveredTable(db);

    const columns = db.prepare("PRAGMA table_info('delivered')").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['attempts', 'next_attempt_at', 'last_attempt_at', 'last_error']),
    );
    db.close();
  });

  it('only treats delivered and cancelled rows as completed', () => {
    const db = openMemoryInbound();
    markDelivered(db, 'delivered-1', 'platform-1');
    markDeliveryRetrying(db, {
      messageOutId: 'retry-1',
      attempts: 1,
      nextAttemptAt: '2026-05-11T15:00:00.000Z',
      lastError: 'NetworkError: Telegram sendMessage failed',
    });
    markLegacyDeliveryFailed(db, 'legacy-failed-1');
    cancelDelivery(db, 'cancelled-1', 'operator cancelled');

    expect(getCompletedDeliveryIds(db)).toEqual(new Set(['delivered-1', 'cancelled-1']));
    expect(getDeliveryStates(db).get('retry-1')).toMatchObject({ status: 'retrying', attempts: 1 });
    expect(getDeliveryStates(db).get('legacy-failed-1')).toMatchObject({ status: 'failed' });
    db.close();
  });

  it('keeps getDeliveredIds as a completed-delivery alias', () => {
    const db = openMemoryInbound();
    markDelivered(db, 'delivered-1', 'platform-1');
    markDeliveryRetrying(db, {
      messageOutId: 'retry-1',
      attempts: 1,
      nextAttemptAt: '2026-05-11T15:00:00.000Z',
      lastError: 'NetworkError',
    });
    markLegacyDeliveryFailed(db, 'legacy-failed-1');
    cancelDelivery(db, 'cancelled-1', 'operator cancelled');

    expect(getDeliveredIds(db)).toEqual(getCompletedDeliveryIds(db));
    expect(getDeliveredIds(db)).toEqual(new Set(['delivered-1', 'cancelled-1']));
    db.close();
  });

  it('keeps markDeliveryFailed as a legacy-failed alias', () => {
    const db = openMemoryInbound();

    markDeliveryFailed(db, 'out-1');

    expect(getDeliveryStates(db).get('out-1')).toMatchObject({ status: 'failed' });
    expect(getCompletedDeliveryIds(db)).toEqual(new Set());
    db.close();
  });

  it('does not let legacy failed markers overwrite existing delivery state', () => {
    const db = openMemoryInbound();
    markDelivered(db, 'delivered-1', 'platform-1');
    markDeliveryRetrying(db, {
      messageOutId: 'retry-1',
      attempts: 2,
      nextAttemptAt: '2026-05-11T15:00:00.000Z',
      lastError: 'NetworkError',
    });
    cancelDelivery(db, 'cancelled-1', 'operator cancelled');

    markLegacyDeliveryFailed(db, 'delivered-1');
    markDeliveryFailed(db, 'retry-1');
    markLegacyDeliveryFailed(db, 'cancelled-1');

    expect(getDeliveryStates(db).get('delivered-1')).toMatchObject({
      platform_message_id: 'platform-1',
      status: 'delivered',
      attempts: 0,
    });
    expect(getDeliveryStates(db).get('retry-1')).toMatchObject({
      status: 'retrying',
      attempts: 2,
      next_attempt_at: '2026-05-11T15:00:00.000Z',
      last_error: 'NetworkError',
    });
    expect(getDeliveryStates(db).get('cancelled-1')).toMatchObject({
      status: 'cancelled',
      next_attempt_at: null,
      last_error: 'operator cancelled',
    });
    expect(getCompletedDeliveryIds(db)).toEqual(new Set(['delivered-1', 'cancelled-1']));
    db.close();
  });

  it('upserts retrying delivery rows with scheduling metadata', () => {
    const db = openMemoryInbound();
    markDeliveryRetrying(db, {
      messageOutId: 'out-1',
      attempts: 1,
      nextAttemptAt: '2026-05-11T15:00:00.000Z',
      lastError: 'NetworkError: first failure',
    });

    markDeliveryRetrying(db, {
      messageOutId: 'out-1',
      attempts: 4,
      nextAttemptAt: '2026-05-11T16:00:00.000Z',
      lastError: 'NetworkError: fourth failure',
    });

    const row = getDeliveryStates(db).get('out-1');
    expect(row).toMatchObject({
      platform_message_id: null,
      status: 'retrying',
      attempts: 4,
      next_attempt_at: '2026-05-11T16:00:00.000Z',
      last_error: 'NetworkError: fourth failure',
    });
    expect(row?.last_attempt_at).toEqual(expect.any(String));
    db.close();
  });

  it('updates a retrying row to delivered on success', () => {
    const db = openMemoryInbound();
    markDeliveryRetrying(db, {
      messageOutId: 'out-1',
      attempts: 2,
      nextAttemptAt: '2026-05-11T15:00:00.000Z',
      lastError: 'NetworkError',
    });

    markDelivered(db, 'out-1', 'telegram:42');

    expect(getDeliveryStates(db).get('out-1')).toMatchObject({
      status: 'delivered',
      platform_message_id: 'telegram:42',
      attempts: 2,
      next_attempt_at: null,
      last_error: null,
    });
    db.close();
  });

  it('cancels retrying delivery rows', () => {
    const db = openMemoryInbound();
    markDeliveryRetrying(db, {
      messageOutId: 'out-1',
      attempts: 3,
      nextAttemptAt: '2026-05-11T15:00:00.000Z',
      lastError: 'NetworkError',
    });

    cancelDelivery(db, 'out-1', 'topic archived');

    expect(getDeliveryStates(db).get('out-1')).toMatchObject({
      status: 'cancelled',
      next_attempt_at: null,
      last_error: 'topic archived',
    });
    expect(getCompletedDeliveryIds(db)).toEqual(new Set(['out-1']));
    db.close();
  });

  it('bounds cancellation reasons stored in delivery state', () => {
    const db = openMemoryInbound();
    const longReason = 'x'.repeat(600);

    cancelDelivery(db, 'out-1', longReason);

    const row = getDeliveryStates(db).get('out-1');
    expect(row).toMatchObject({
      status: 'cancelled',
      next_attempt_at: null,
    });
    expect(row?.last_error).toHaveLength(500);
    expect(row?.last_error).toBe('x'.repeat(500));
    db.close();
  });

  it('retryDeliveryNow resets next_attempt_at so the row is immediately due', () => {
    const db = openMemoryInbound();
    markDeliveryRetrying(db, {
      messageOutId: 'out-1',
      attempts: 42,
      nextAttemptAt: '2999-01-01T00:00:00.000Z',
      lastError: 'NetworkError',
    });

    const touched = retryDeliveryNow(db, 'out-1');

    expect(touched).toBe(true);
    const row = getDeliveryStates(db).get('out-1');
    expect(row?.next_attempt_at).toBeNull();
    expect(row).toMatchObject({ status: 'retrying', attempts: 42, last_error: 'NetworkError' });
    db.close();
  });

  it('retryDeliveryNow returns false for an unknown message id', () => {
    const db = openMemoryInbound();
    expect(retryDeliveryNow(db, 'no-such-message')).toBe(false);
    db.close();
  });
});

describe('getContainerState distinguishes absence from read failure', () => {
  function openMemoryOutbound(): Database.Database {
    const db = new Database(':memory:');
    db.exec(OUTBOUND_SCHEMA);
    return db;
  }

  it('returns {value: null, err: null} when no row exists', () => {
    const db = openMemoryOutbound();
    const rr = getContainerState(db);
    expect(rr.value).toBeNull();
    expect(rr.err).toBeNull();
    db.close();
  });

  it('returns {value: row, err: null} when a row exists', () => {
    const db = openMemoryOutbound();
    db.prepare(
      `INSERT INTO container_state (id, current_tool, tool_declared_timeout_ms, tool_started_at, updated_at)
       VALUES (1, ?, ?, ?, ?)`,
    ).run('Bash', 60000, '2026-05-16T00:00:00.000Z', '2026-05-16T00:00:00.000Z');
    const rr = getContainerState(db);
    expect(rr.err).toBeNull();
    expect(rr.value).toEqual({
      current_tool: 'Bash',
      tool_declared_timeout_ms: 60000,
      tool_started_at: '2026-05-16T00:00:00.000Z',
    });
    db.close();
  });

  it('returns {value: null, err: null} when the table is missing (forward-compat path)', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE session_state (key TEXT)');
    const rr = getContainerState(db);
    expect(rr.value).toBeNull();
    expect(rr.err).toBeNull();
    db.close();
  });

  it('returns {value: null, err: <Error>} on real I/O failure (handle closed)', () => {
    const db = openMemoryOutbound();
    db.close();
    const rr = getContainerState(db);
    expect(rr.value).toBeNull();
    expect(rr.err).toBeInstanceOf(Error);
  });
});

describe('hasUnsettledInbound — provider-turn blocking semantics', () => {
  function memInbound(): Database.Database {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE messages_in (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      trigger INTEGER NOT NULL DEFAULT 1,
      process_after TEXT
    )`);
    return db;
  }

  it('blocks a due pending trigger', () => {
    const db = memInbound();
    db.prepare(
      `INSERT INTO messages_in (id, status, trigger, process_after)
       VALUES ('due', 'pending', 1, '2000-01-01T00:00:00.000Z')`,
    ).run();

    expect(hasUnsettledInbound(db)).toBe(true);
    db.close();
  });

  it('blocks a processing row regardless of trigger metadata', () => {
    const db = memInbound();
    db.prepare(
      `INSERT INTO messages_in (id, status, trigger, process_after)
       VALUES ('processing', 'processing', 0, '2999-01-01T00:00:00.000Z')`,
    ).run();

    expect(hasUnsettledInbound(db)).toBe(true);
    db.close();
  });

  it('does not block on a future trigger', () => {
    const db = memInbound();
    db.prepare(
      `INSERT INTO messages_in (id, status, trigger, process_after)
       VALUES ('future', 'pending', 1, '2999-01-01T00:00:00.000Z')`,
    ).run();

    expect(hasUnsettledInbound(db)).toBe(false);
    db.close();
  });

  it('does not block on context-only pending system input', () => {
    const db = memInbound();
    db.prepare(
      `INSERT INTO messages_in (id, status, trigger, process_after)
       VALUES ('context', 'pending', 0, NULL)`,
    ).run();

    expect(hasUnsettledInbound(db)).toBe(false);
    db.close();
  });
});

describe('retryWithBackoff — process_after format', () => {
  const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  it('writes process_after as ISO-8601 (Z), matching every other writer of the column', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER, tries INTEGER DEFAULT 0, process_after TEXT)`);
    db.prepare(`INSERT INTO messages_in (id, seq, tries) VALUES ('m1', 1, 0)`).run();

    retryWithBackoff(db, 'm1', 300);

    const row = db.prepare('SELECT tries, process_after FROM messages_in WHERE id = ?').get('m1') as {
      tries: number;
      process_after: string;
    };
    expect(row.tries).toBe(1);
    expect(row.process_after).toMatch(ISO_SHAPE);

    const nowIso = new Date().toISOString();
    expect(row.process_after > nowIso).toBe(true);

    db.close();
  });
});

describe('getDueOutboundMessages — delivery order', () => {
  it('breaks a same-millisecond timestamp tie by seq instead of leaving it to SQLite', () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const dbPath = path.join(TEST_DIR, 'outbound.db');
    ensureSchema(dbPath, 'outbound');

    const db = openOutboundDbRw(dbPath);
    try {
      const tiedTimestamp = '2026-07-21T10:00:00.000Z';
      db.prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', '{}')`).run(
        'msg-second',
        2,
        tiedTimestamp,
      );
      db.prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', '{}')`).run(
        'msg-first',
        1,
        tiedTimestamp,
      );

      const due = getDueOutboundMessages(db);
      expect(due.map((m) => m.id)).toEqual(['msg-first', 'msg-second']);
    } finally {
      db.close();
    }
  });
});

describe('delivered reply lookup', () => {
  it('resolves platform_message_id by index, not a full scan', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'delivered-idx-'));
    const dbPath = path.join(dir, 'inbound.db');
    ensureSchema(dbPath, 'inbound');
    const db = new Database(dbPath);
    try {
      migrateDeliveredTable(db);

      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT message_out_id FROM delivered
            WHERE platform_message_id = ? AND status = 'delivered' LIMIT 1`,
        )
        .all('p-1') as Array<{ detail: string }>;

      expect(plan.map((row) => row.detail).join(' | ')).toContain('idx_delivered_platform_message_id');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is idempotent — re-running the migration keeps one index', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'delivered-idx-2-'));
    const dbPath = path.join(dir, 'inbound.db');
    ensureSchema(dbPath, 'inbound');
    const db = new Database(dbPath);
    try {
      migrateDeliveredTable(db);
      expect(() => migrateDeliveredTable(db)).not.toThrow();
      const indexes = (db.prepare(`PRAGMA index_list('delivered')`).all() as Array<{ name: string }>).filter(
        (i) => i.name === 'idx_delivered_platform_message_id',
      );
      expect(indexes).toHaveLength(1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('migrateLearningTurnAuthority', () => {
  it('carries the legacy singleton pointer into the authority set and drops the old table', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE learning_turn_owner (
        singleton          INTEGER PRIMARY KEY CHECK (singleton = 1),
        inbound_message_id TEXT NOT NULL,
        inbound_seq        INTEGER NOT NULL,
        actor_user_id      TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      INSERT INTO learning_turn_owner VALUES (1, 'in-flight-anchor', 12, 'telegram:1', '2026-08-05T00:00:00.000Z');
    `);

    migrateLearningTurnAuthority(db);

    expect(
      db.prepare('SELECT inbound_message_id, inbound_seq, actor_user_id FROM learning_turn_authority').all(),
    ).toEqual([{ inbound_message_id: 'in-flight-anchor', inbound_seq: 12, actor_user_id: 'telegram:1' }]);
    expect(
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_turn_owner'`).get(),
    ).toBeUndefined();
    db.close();
  });

  it('is idempotent on a session that has already migrated', () => {
    const db = new Database(':memory:');
    migrateLearningTurnAuthority(db);
    expect(() => migrateLearningTurnAuthority(db)).not.toThrow();
    expect(db.prepare('SELECT * FROM learning_turn_authority').all()).toEqual([]);
    db.close();
  });
});
