import type { ServerResponse } from 'node:http';

import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { getSuggestion, listSuggestions, type ReviewSuggestion, type SuggestionStatus } from './suggestions.js';

export const SUGGESTIONS_API_PREFIX = '/api/retrospective/suggestions';

const STATUSES: ReadonlySet<string> = new Set(['suggested', 'active', 'rejected', 'expired', 'retired']);

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload).toString(),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function summary(entry: ReviewSuggestion) {
  return {
    id: entry.id,
    agentGroupId: entry.agentGroupId,
    runId: entry.runId,
    category: entry.category,
    body: entry.body,
    scope: entry.scope,
    targetId: entry.targetId,
    status: entry.status,
    version: entry.version,
    repeatCount: entry.repeatCount,
    decidedBy: entry.decidedBy,
    decidedAt: entry.decidedAt,
    expiresAt: entry.expiresAt,
    digestMessageId: entry.digestMessageId,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

export const suggestionsBoardRoute: BoardRoute = {
  name: 'retrospective-suggestions',
  pathPrefix: SUGGESTIONS_API_PREFIX,
  endpoints: [
    {
      method: 'GET',
      path: '/api/retrospective/suggestions',
      access: 'read',
      purpose: 'Skill suggestions of a group from retrospectives.',
      request: 'groupId (required), status (comma list)',
      response: '{ok, suggestions} (extensions/retrospective/suggestions.ts ReviewSuggestion summary)',
    },
    {
      method: 'GET',
      path: '/api/retrospective/suggestions/:id',
      access: 'read',
      purpose: 'One suggestion with its skill text and evidence.',
      response: '{ok, suggestion}',
    },
  ],
  async handle(method, pathname, req, res) {
    if (method !== 'GET') return false;
    if (pathname === SUGGESTIONS_API_PREFIX) {
      const url = new URL(req.url ?? pathname, 'http://board.local');
      const groupId = url.searchParams.get('groupId');
      if (!groupId) {
        sendJson(res, 400, { ok: false, error: 'groupId is required' });
        return true;
      }
      const statusParam = url.searchParams.get('status');
      const statuses = statusParam ? statusParam.split(',').filter(Boolean) : undefined;
      if (statuses?.some((status) => !STATUSES.has(status))) {
        sendJson(res, 400, { ok: false, error: `status must be among ${[...STATUSES].join(', ')}` });
        return true;
      }
      const entries = listSuggestions(groupId, statuses ? { statuses: statuses as SuggestionStatus[] } : {}).reverse();
      sendJson(res, 200, { ok: true, suggestions: entries.map(summary) });
      return true;
    }
    const id = pathname.slice(SUGGESTIONS_API_PREFIX.length + 1);
    if (!pathname.startsWith(`${SUGGESTIONS_API_PREFIX}/`) || !/^[A-Za-z0-9_-]+$/.test(id)) return false;
    const entry = getSuggestion(id);
    if (!entry) {
      sendJson(res, 404, { ok: false, error: 'suggestion_not_found' });
      return true;
    }
    sendJson(res, 200, { ok: true, suggestion: { ...summary(entry), skill: entry.skill, evidence: entry.evidence } });
    return true;
  },
};
