#!/usr/bin/env bun
import { Database } from 'bun:sqlite';

import { splitNclArgv, type RequestFrame, type ResponseFrame } from '@shared/ncl-frame.js';

import { writeMessageOut } from '../../core/db/messages-out.js';

const INBOUND_DB = process.env.NANOCLAW_INBOUND_DB || '/workspace/inbound.db';
const OUTBOUND_DB = process.env.NANOCLAW_OUTBOUND_DB || '/workspace/outbound.db';

function generateId(): string {
  return `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function openOutboundDb(): Database {
  const db = new Database(OUTBOUND_DB);
  // busy_timeout first: the journal pragma already takes a lock, and the agent
  // loop may be writing (its tool intent row) at the moment this command starts.
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = DELETE');
  return db;
}

function writeRequest(req: RequestFrame): void {
  writeMessageOut({
    id: req.id,
    kind: 'system',
    content: JSON.stringify({
      action: 'cli_request',
      requestId: req.id,
      command: req.command,
      args: req.args,
    }),
  });
}

function pollResponse(requestId: string, timeoutMs: number): ResponseFrame | null {
  const deadline = performance.now() + timeoutMs;

  while (performance.now() < deadline) {
    let inDb: Database | null = null;
    try {
      inDb = new Database(INBOUND_DB, { readonly: true });
      inDb.exec('PRAGMA busy_timeout = 5000');
      inDb.exec('PRAGMA mmap_size = 0');
      const row = inDb
        .prepare("SELECT id, content FROM messages_in WHERE status = 'pending' AND content LIKE ?")
        .get(`%"requestId":"${requestId}"%`) as { id: string; content: string } | null;

      if (row) {
        const outDb = openOutboundDb();
        outDb
          .prepare(
            "INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed) VALUES (?, 'completed', datetime('now'))",
          )
          .run(row.id);
        outDb.close();

        const parsed = JSON.parse(row.content);
        return parsed.frame as ResponseFrame;
      }
    } catch (error) {
      // A visible Host journal is not permission to roll it back from here.
      // Reopen on the next poll within the existing request deadline.
      if ((error as { code?: unknown }).code !== 'SQLITE_READONLY_ROLLBACK') throw error;
    } finally {
      inDb?.close();
    }

    Bun.sleepSync(500);
  }

  return null;
}

function parseArgv(argv: string[]): {
  command: string;
  args: Record<string, unknown>;
  json: boolean;
} {
  const { positional, args, json } = splitNclArgv(argv);

  if (positional.length === 0) {
    process.stderr.write('ncl: missing command\n');
    printUsage();
    process.exit(2);
  }

  const command = positional.join('-');

  return { command, args, json };
}

function printUsage(): void {
  process.stdout.write(
    ['Usage: ncl <command> [--key value ...] [--json]', '', 'Run `ncl help` to list available commands.', ''].join(
      '\n',
    ),
  );
}

function formatHuman(resp: ResponseFrame): string {
  if (!resp.ok) {
    return `error (${resp.error.code}): ${resp.error.message}\n`;
  }

  const data = resp.data;
  if (!Array.isArray(data) || data.length === 0) {
    return JSON.stringify(data, null, 2) + '\n';
  }

  const isFlat = data.every(
    (r) =>
      typeof r === 'object' &&
      r !== null &&
      !Array.isArray(r) &&
      Object.values(r as Record<string, unknown>).every((v) => typeof v !== 'object' || v === null),
  );

  if (!isFlat) return JSON.stringify(data, null, 2) + '\n';

  const keys = Object.keys(data[0] as Record<string, unknown>);
  const widths = keys.map((k) =>
    Math.max(k.length, ...data.map((r) => String((r as Record<string, unknown>)[k] ?? '').length)),
  );

  const header = keys.map((k, i) => k.padEnd(widths[i])).join('  ');
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  const rows = data.map((r) =>
    keys.map((k, i) => String((r as Record<string, unknown>)[k] ?? '').padEnd(widths[i])).join('  '),
  );

  return [header, sep, ...rows, ''].join('\n');
}

const argv = process.argv.slice(2);

if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
  printUsage();
  process.exit(0);
}

const { command, args, json } = parseArgv(argv);
const requestId = generateId();
const req: RequestFrame = { id: requestId, command, args };

writeRequest(req);

const resp = pollResponse(requestId, 30_000);

if (!resp) {
  process.stderr.write('ncl: command timed out after 30s\n');
  process.exit(2);
}

if (json) {
  process.stdout.write(JSON.stringify(resp, null, 2) + '\n');
} else {
  const output = formatHuman(resp);
  if (!resp.ok) {
    process.stderr.write(output);
    process.exit(1);
  }
  process.stdout.write(output);
}
