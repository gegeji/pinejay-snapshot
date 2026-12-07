import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, createAgentGroup } from '../../shared/db/index.js';
import { suggestionsBoardRoute } from './board-routes.js';
import { createSuggestion, rejectSuggestion } from './suggestions.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

const GROUP = 'g-board';
const HOST = { kind: 'host', id: 'retrospective' } as const;
const CONTEXT = {
  actorId: 'web',
  recordAudit: () => undefined,
  listener: 'local',
  loopbackToken: null,
  websiteSession: null,
} as const;

async function get(path: string, method = 'GET'): Promise<{ handled: boolean; status?: number; body?: unknown }> {
  const req = Object.assign(new EventEmitter(), { url: path }) as unknown as IncomingMessage;
  let status: number | undefined;
  let payload = '';
  const res = {
    writeHead: (code: number) => {
      status = code;
    },
    end: (data: string) => {
      payload = data;
    },
  } as unknown as ServerResponse;
  const pathname = path.split('?')[0];
  const handled = await suggestionsBoardRoute.handle(method, pathname, req, res, CONTEXT);
  return { handled, status, body: payload ? JSON.parse(payload) : undefined };
}

beforeEach(() => {
  initMigratedTestDb();
  createAgentGroup({ id: GROUP, name: 'B', folder: GROUP, created_at: '2026-01-01T00:00:00Z' });
});

afterEach(() => {
  closeDb();
});

describe('suggestion board API', () => {
  it('lists a group, newest first, filtered by status, and shows one with its evidence', async () => {
    const older = createSuggestion({
      agentGroupId: GROUP,
      runId: null,
      category: 'preference',
      body: '以后用简体',
      evidence: [{ sessionId: 's', messageSeq: 4, quote: '以后都用简体回答' }],
      actor: HOST,
      now: new Date('2026-10-01T00:00:00.000Z'),
    }).suggestion;
    const newer = createSuggestion({
      agentGroupId: GROUP,
      runId: null,
      category: 'fact',
      body: 'f',
      actor: HOST,
      now: new Date('2026-10-02T00:00:00.000Z'),
    }).suggestion;
    rejectSuggestion({ id: newer.id, expectedVersion: 1, actor: HOST });

    const all = await get(`/api/retrospective/suggestions?groupId=${GROUP}`);
    expect(all.status).toBe(200);
    expect((all.body as { suggestions: Array<{ id: string }> }).suggestions.map((s) => s.id)).toEqual([
      newer.id,
      older.id,
    ]);
    const pending = await get(`/api/retrospective/suggestions?groupId=${GROUP}&status=suggested`);
    expect((pending.body as { suggestions: Array<{ id: string }> }).suggestions.map((s) => s.id)).toEqual([older.id]);

    const detail = await get(`/api/retrospective/suggestions/${older.id}`);
    expect(detail.body).toMatchObject({
      ok: true,
      suggestion: { id: older.id, status: 'suggested', evidence: [{ messageSeq: 4, quote: '以后都用简体回答' }] },
    });
  });

  it('answers bad requests and leaves other methods to the board', async () => {
    expect((await get('/api/retrospective/suggestions')).status).toBe(400);
    expect((await get(`/api/retrospective/suggestions?groupId=${GROUP}&status=bogus`)).status).toBe(400);
    expect((await get('/api/retrospective/suggestions/rsug-missing')).status).toBe(404);
    expect((await get('/api/retrospective/suggestions', 'POST')).handled).toBe(false);
  });
});
