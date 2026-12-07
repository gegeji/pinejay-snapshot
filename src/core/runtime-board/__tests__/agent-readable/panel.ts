import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { panelCredentialCommands } from '../../../../extensions/cli/panel-credentials.js';
import { closeDb } from '../../../../shared/db/connection.js';
import { initMigratedTestDb } from '../../../../shared/db/__tests__/migrated-test-db.js';
import type { RecordRuntimeEventInput } from '../../../../shared/db/runtime-events.js';
import { agentCredentialFile, type AgentCredentialScope } from '../../../../shared/runtime-board/agent-credentials.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from '../../server.js';
import { invalidateSnapshotCache, resetSnapshotCacheForTests } from '../../snapshot-cache.js';
import { registerTestRoutes } from '../../test-routes.js';
import { readFixture, type FixtureEnvelope, type FixtureEvent } from './ground-truth.js';

export interface AgentResponse {
  status: number;
  contentType: string;
  text: string;
  json: unknown;
}

export interface AgentPanel {
  url: string;
  credential: { id: string; name: string; scope: AgentCredentialScope };
  request(method: string, pathname: string, headers?: Record<string, string>): Promise<AgentResponse>;
  get(pathname: string): Promise<AgentResponse>;
  anonymous(method: string, pathname: string): Promise<AgentResponse>;
  audit(): Promise<{ method: string; path: string; status: string | number }[]>;
  seedFixture(name: string): Promise<FixtureEnvelope>;
  seedSession(sessionId: string, agentGroupId: string): void;
  close(): Promise<void>;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function slideToRecent(events: FixtureEvent[], now: number): FixtureEvent[] {
  const stamps = JSON.stringify(events)
    .match(/"\d{4}-\d{2}-\d{2}T[^"]*Z"/g)
    ?.map((quoted) => quoted.slice(1, -1))
    .filter((value) => ISO_TIMESTAMP.test(value))
    .map((value) => Date.parse(value));
  if (!stamps?.length) return events;
  const offset = now - 60_000 - Math.max(...stamps);
  return JSON.parse(JSON.stringify(events), (_key, value: unknown) =>
    typeof value === 'string' && ISO_TIMESTAMP.test(value) ? new Date(Date.parse(value) + offset).toISOString() : value,
  ) as FixtureEvent[];
}

function recordInput(event: FixtureEvent): RecordRuntimeEventInput {
  return {
    severity: event.severity,
    ...(event.occurredAt !== undefined ? { occurredAt: event.occurredAt } : {}),
    ...(event.agentGroupId !== undefined ? { agentGroupId: event.agentGroupId } : {}),
    ...(event.sessionId !== undefined ? { sessionId: event.sessionId } : {}),
    ...(event.taskId !== undefined ? { taskId: event.taskId } : {}),
    ...(event.causationId !== undefined ? { causationId: event.causationId } : {}),
    summary: event.summary ?? `${event.kind} (seeded)`,
    detail: { ...(event.detail ?? {}), kind: event.kind },
  } as RecordRuntimeEventInput;
}

async function send(url: string, method: string, headers: Record<string, string>): Promise<AgentResponse> {
  const res = await fetch(url, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) });
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  const json: unknown = contentType.startsWith('application/json') ? JSON.parse(text) : undefined;
  return { status: res.status, contentType, text, json };
}

export async function startAgentPanel(
  options: { name?: string; scope?: AgentCredentialScope } = {},
): Promise<AgentPanel> {
  initMigratedTestDb();
  resetSnapshotCacheForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-agent-panel-'));
  const webDistDir = path.join(dir, 'web');
  fs.mkdirSync(webDistDir);
  fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><head></head><body></body></html>');

  const commands = panelCredentialCommands();
  const run = async (name: string, raw: Record<string, unknown>): Promise<unknown> => {
    const command = commands.find((c) => c.name === name);
    if (!command) throw new Error(`no command ${name}`);
    return command.handler(command.parseArgs(raw), { caller: 'host' });
  };
  const issued = (await run('panel-credentials-issue', {
    name: options.name ?? 'diagnostic-reader',
    scope: options.scope ?? 'read',
  })) as { secret: string; credential: { id: string; name: string; scope: AgentCredentialScope } };

  let server: RuntimeBoardServer | null = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    agentCredentials: { enabled: true },
  });
  const url = server.url.replace(/\/$/, '');
  const testRoutes = registerTestRoutes();
  const bearer = { authorization: `Bearer ${issued.secret}` };

  return {
    url,
    credential: issued.credential,
    request: (method, pathname, headers = {}) => send(url + pathname, method, { ...headers, ...bearer }),
    get: (pathname) => send(url + pathname, 'GET', bearer),
    anonymous: (method, pathname) => send(url + pathname, method, {}),
    async audit() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const out = (await run('panel-credentials-audit', { id: issued.credential.id, limit: 200 })) as {
        requests: { method: string; path: string; status: string | number }[];
      };
      return out.requests;
    },
    async seedFixture(name) {
      const fixture = readFixture(name);
      await testRoutes.clearEvents();
      for (const event of slideToRecent(fixture.events, Date.now())) testRoutes.injectEvent(recordInput(event));
      invalidateSnapshotCache();
      return fixture;
    },
    seedSession(sessionId, agentGroupId) {
      testRoutes.seedLongSession({ sessionId, agentGroupId, turns: 3 });
      invalidateSnapshotCache();
    },
    async close() {
      const running = server;
      server = null;
      if (running) await running.close();
      resetSnapshotCacheForTests();
      closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(agentCredentialFile(), { force: true });
    },
  };
}
