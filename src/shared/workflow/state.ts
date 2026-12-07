import fs from 'fs';
import path from 'path';
import { z } from 'zod';

import {
  emptyIntegrationsState,
  emptySessionsState,
  emptyTopicsState,
  type IntegrationsState,
  type SessionsState,
  type TopicsState,
} from './types.js';

const coordinationDir = 'coordination';

const nullableText = z.string().nullable().default(null);

const topicsState: z.ZodType<TopicsState> = z.looseObject({
  topics: z.array(
    z.looseObject({
      slug: z.string(),
      status: z.enum(['claimed', 'active', 'integrating', 'blocked', 'closed']),
      branch: z.string(),
      worktree: nullableText,
      plan: nullableText,
      scope: z.array(z.string()),
      startedAt: z.string(),
      closePlan: nullableText,
    }),
  ),
});

const integrationsState: z.ZodType<IntegrationsState> = z.looseObject({
  integrations: z.array(
    z.looseObject({
      source: z.string(),
      target: z.string(),
      startedAt: z.string(),
      mergeBase: z.string(),
      status: z.enum(['open', 'closed']),
      commits: z.array(
        z.looseObject({
          sourceSha: z.string(),
          subject: z.string(),
          patchStatus: z.enum(['same-patch', 'rewritten', 'merged', 'skipped', 'pending']),
          reason: nullableText,
        }),
      ),
    }),
  ),
});

const sessionsState: z.ZodType<SessionsState> = z.looseObject({
  sessions: z.array(
    z.looseObject({
      id: z.string(),
      tool: z.enum(['claude', 'codex', 'other']),
      cwd: z.string(),
      branch: z.string(),
      topic: nullableText,
      intent: z.string(),
      heartbeatAt: z.string(),
    }),
  ),
});

function statePath(root: string, file: string): string {
  return path.join(root, coordinationDir, file);
}

let tmpCounter = 0;

function readJson<T>(file: string, schema: z.ZodType<T>, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  const raw = fs.readFileSync(file, 'utf8');
  try {
    const decoded = schema.safeParse(JSON.parse(raw));
    if (decoded.success) return decoded.data;
    throw new Error(
      `unexpected shape: ${decoded.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  } catch (err) {
    const quarantine = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, quarantine);
    } catch {}

    console.error(
      `[workflow] corrupt state file ${file} (${err instanceof Error ? err.message : String(err)}); ` +
        `quarantined to ${quarantine}, continuing with empty state`,
    );
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${tmpCounter++}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function loadTopicsState(root: string): TopicsState {
  return readJson(statePath(root, 'topics.json'), topicsState, emptyTopicsState());
}

export function saveTopicsState(root: string, state: TopicsState): void {
  writeJson(statePath(root, 'topics.json'), state);
}

export function loadIntegrationsState(root: string): IntegrationsState {
  return readJson(statePath(root, 'integrations.json'), integrationsState, emptyIntegrationsState());
}

export function saveIntegrationsState(root: string, state: IntegrationsState): void {
  writeJson(statePath(root, 'integrations.json'), state);
}

export function loadSessionsState(root: string): SessionsState {
  return readJson(statePath(root, 'local-sessions.json'), sessionsState, emptySessionsState());
}

export function saveSessionsState(root: string, state: SessionsState): void {
  writeJson(statePath(root, 'local-sessions.json'), state);
}

export function appendAudit(root: string, record: Record<string, unknown>): void {
  const file = statePath(root, 'audit.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const timestamped = { ...record, timestamp: new Date().toISOString() };
  fs.appendFileSync(file, `${JSON.stringify(timestamped)}\n`);
}
