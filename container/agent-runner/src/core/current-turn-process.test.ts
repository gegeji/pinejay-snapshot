import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { closeSessionDb, getOutboundDb } from './db/connection.js';
import { setCurrentTurn } from './db/current-turn.js';
import { startOutcomeTracking } from './diagnostic/outcome-tracker.js';

const previousInbound = process.env.NANOCLAW_INBOUND_DB;
const previousOutbound = process.env.NANOCLAW_OUTBOUND_DB;
const previousIncarnation = process.env.NANOCLAW_CONTAINER_INCARNATION_ID;
let testDir: string | undefined;

afterEach(() => {
  closeSessionDb();
  if (previousInbound === undefined) delete process.env.NANOCLAW_INBOUND_DB;
  else process.env.NANOCLAW_INBOUND_DB = previousInbound;
  if (previousOutbound === undefined) delete process.env.NANOCLAW_OUTBOUND_DB;
  else process.env.NANOCLAW_OUTBOUND_DB = previousOutbound;
  if (previousIncarnation === undefined) delete process.env.NANOCLAW_CONTAINER_INCARNATION_ID;
  else process.env.NANOCLAW_CONTAINER_INCARNATION_ID = previousIncarnation;
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
  testDir = undefined;
});

function createSessionDbs(): { inbound: string; outbound: string } {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-current-turn-process-'));
  const inbound = path.join(testDir, 'inbound.db');
  const outbound = path.join(testDir, 'outbound.db');

  const inDb = new Database(inbound);
  inDb.exec(`
    CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER);
    CREATE TABLE destinations (
      name TEXT PRIMARY KEY, display_name TEXT, type TEXT NOT NULL,
      channel_type TEXT, platform_id TEXT, agent_group_id TEXT
    );
    CREATE TABLE session_routing (
      id INTEGER PRIMARY KEY CHECK (id = 1), channel_type TEXT, platform_id TEXT, thread_id TEXT
    );
    INSERT INTO destinations VALUES ('peer', 'Peer', 'agent', NULL, NULL, 'ag-peer');
  `);
  inDb.close();

  const outDb = new Database(outbound);
  outDb.exec(`
    CREATE TABLE messages_out (
      id TEXT PRIMARY KEY, seq INTEGER UNIQUE, in_reply_to TEXT, timestamp TEXT NOT NULL,
      deliver_after TEXT, recurrence TEXT, kind TEXT NOT NULL, platform_id TEXT,
      channel_type TEXT, thread_id TEXT, content TEXT NOT NULL
    );
    CREATE TABLE processing_ack (
      message_id TEXT PRIMARY KEY, status TEXT NOT NULL, status_changed TEXT NOT NULL, incarnation_id TEXT
    );
    CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
  outDb.close();
  return { inbound, outbound };
}

describe('current_turn production process boundary', () => {
  it('lets a separately spawned MCP process resolve taskId and inReplyTo from outbound.db', async () => {
    const { inbound, outbound } = createSessionDbs();
    process.env.NANOCLAW_INBOUND_DB = inbound;
    process.env.NANOCLAW_OUTBOUND_DB = outbound;
    process.env.NANOCLAW_CONTAINER_INCARNATION_ID = 'inc-process-test';

    setCurrentTurn({
      classification: 'task',
      sessionId: 'session-process-test',
      taskId: 'task-process-test',
      seriesId: 'series-process-test',
      inReplyTo: 'task-process-test',
    });
    const emitted: Array<{ artifacts: Array<{ type: string; target: string; detail: string }> }> = [];
    const tracker = await startOutcomeTracking({
      taskId: 'task-process-test',
      seriesId: 'series-process-test',
      sessionId: 'session-process-test',
      agentGroupId: 'ag-process-test',
      workspaceRoot: testDir!,
      ignorePaths: [],
      emit: (event) => {
        emitted.push(event as { artifacts: Array<{ type: string; target: string; detail: string }> });
      },
    });

    const coreUrl = pathToFileURL(path.join(import.meta.dir, '..', 'shared', 'mcp-tools', 'core.ts')).href;
    const source = `
      const { sendMessage } = await import(${JSON.stringify(coreUrl)});
      const send = await sendMessage.handler({ to: 'peer', text: 'hello from child' });
      console.log(JSON.stringify({ sendError: send.isError === true }));
    `;
    const child = Bun.spawn([process.execPath, '--eval', source], {
      cwd: path.resolve(import.meta.dir, '..', '..'),
      env: {
        ...process.env,
        NANOCLAW_INBOUND_DB: inbound,
        NANOCLAW_OUTBOUND_DB: outbound,
        NANOCLAW_CONTAINER_INCARNATION_ID: 'inc-process-test',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    expect(exitCode, stderr).toBe(0);
    expect(JSON.parse(stdout.trim())).toEqual({ sendError: false });

    const rows = getOutboundDb()
      .prepare('SELECT kind, in_reply_to, content FROM messages_out ORDER BY seq')
      .all() as Array<{ kind: string; in_reply_to: string | null; content: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'chat', in_reply_to: 'task-process-test' });
    await tracker.finalize();
    expect(
      emitted[0]?.artifacts.some(
        (artifact) =>
          artifact.type === 'message_sent' &&
          artifact.target === 'agent:(no-thread)' &&
          artifact.detail === '1 message: {"text":"hello from child"}',
      ),
    ).toBeTrue();
  });
});
