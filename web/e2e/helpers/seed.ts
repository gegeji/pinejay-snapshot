import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import type { APIRequestContext } from '@playwright/test';
import { E2E_BASE } from './port';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export interface RuntimeEventInput {
  kind: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  occurredAt?: string;
  agentGroupId?: string;
  sessionId?: string;
  taskId?: string;
  causationId?: string;
  summary?: string;
  detail?: Record<string, unknown>;
}

const BASE = E2E_BASE;

function toRecordInput(e: RuntimeEventInput): unknown {
  return {
    severity: e.severity,
    ...(e.occurredAt !== undefined ? { occurredAt: e.occurredAt } : {}),
    ...(e.agentGroupId !== undefined ? { agentGroupId: e.agentGroupId } : {}),
    ...(e.sessionId !== undefined ? { sessionId: e.sessionId } : {}),
    ...(e.taskId !== undefined ? { taskId: e.taskId } : {}),
    ...(e.causationId !== undefined ? { causationId: e.causationId } : {}),
    summary: e.summary ?? `${e.kind} (seeded)`,
    detail: {
      ...(e.detail ?? {}),
      kind: e.kind,
    },
  };
}

async function post(request: APIRequestContext, path: string, body: unknown): Promise<unknown> {
  const res = await request.post(`${BASE}${path}`, {
    headers: { 'content-type': 'application/json' },
    data: body ?? {},
  });
  if (!res.ok()) {
    throw new Error(`${path} → ${res.status()} ${await res.text()}`);
  }
  return res.json() as Promise<unknown>;
}

export async function seedRuntimeEvents(request: APIRequestContext, events: RuntimeEventInput[]): Promise<string[]> {
  const ids: string[] = [];
  for (const e of events) {
    const out = (await post(request, '/__test/inject-event', toRecordInput(e))) as { id: string };
    ids.push(out.id);
  }
  return ids;
}

export async function clearRuntimeEvents(request: APIRequestContext): Promise<void> {
  await post(request, '/__test/clear-events', {});
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function shiftFixtureToRecent<T>(events: T[], now: number): T[] {
  const stamps: number[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      if (ISO_TIMESTAMP.test(value)) stamps.push(Date.parse(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) walk(item);
    }
  };
  walk(events);
  if (stamps.length === 0) return events;
  const offset = now - 60_000 - Math.max(...stamps);
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return ISO_TIMESTAMP.test(value) ? new Date(Date.parse(value) + offset).toISOString() : value;
    }
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item)]));
    }
    return value;
  };
  return rewrite(events) as T[];
}

export async function loadFixture(request: APIRequestContext, name: string): Promise<void> {
  const path = resolve(__dirname, '..', 'fixtures', `${name}.json`);
  const raw = await readFile(path, 'utf8');
  const json = JSON.parse(raw) as { events?: RuntimeEventInput[] };
  await clearRuntimeEvents(request);
  if (Array.isArray(json.events)) {
    await seedRuntimeEvents(request, shiftFixtureToRecent(json.events, Date.now()));
  }
}
