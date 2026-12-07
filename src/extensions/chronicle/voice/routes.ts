import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { BoardRoute, BoardRouteContext } from '../../../shared/contracts/host-service.js';
import { newId } from '../../../shared/contracts/shared/ids.js';
import {
  appendVoiceTranscriptEntries,
  createVoiceSession,
  finishVoiceSession,
  getVoiceSession,
  listVoiceSessions,
  markVoiceDraftCommitted,
  markVoiceDraftDiscarded,
  recordVoiceToolLookup,
  restoreVoiceCommittedDraft,
  setVoiceDraft,
  type ChronicleVoiceSession,
  type ChronicleVoiceSessionSummary,
  type ChronicleVoiceTranscriptEntry,
} from '../../../shared/db/chronicle-voice-sessions.js';
import { decodePathSegment } from '../../../shared/util/url-path.js';
import { getReadonlyDb } from '../db/connection.js';
import { latestDraftVersion } from '../db/draft-versions.js';
import type { ChronicleApplyResult } from '../db/types.js';
import { DRAFT_STALE_ERROR } from '../db/writes-drafts.js';
import { MAX_DRAFT_CHARS } from '../drafts/routes.js';
import type { VoiceDraftGenerator } from './draft-generator.js';
import {
  buildVoiceOpeningContext,
  executeVoiceReadTool,
  type VoiceOpeningContext,
  type VoiceToolResult,
} from './read-tools.js';
import {
  bootstrapVoiceTransport,
  isVoiceMode,
  listVoiceModeAvailability,
  type VoiceMode,
  type VoiceRuntimeConfig,
  type VoiceTransportBootstrap,
} from './realtime-session.js';

export const VOICE_ROUTE_PREFIX = '/api/chronicle/voice';
const MAX_BODY_BYTES = 1_048_576;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const MAX_TRANSCRIPT_ENTRIES = 500;
export const NO_SPEECH_TRANSCRIPT_ERROR =
  'no speech transcript was received from the user during the call; no draft was generated';

export interface VoiceRouteDeps {
  getConfig: () => VoiceRuntimeConfig;
  listSessions: () => ChronicleVoiceSessionSummary[];
  getSession: (id: string) => ChronicleVoiceSession | undefined;
  createSession: (input: {
    id: string;
    title: string | null;
    startedAt: string;
    mode: VoiceMode;
    model: string;
  }) => ChronicleVoiceSession;
  appendTranscript: (input: {
    id: string;
    entries: ChronicleVoiceTranscriptEntry[];
  }) => ChronicleVoiceSession | undefined;
  recordToolLookup: (input: {
    id: string;
    entry: ChronicleVoiceTranscriptEntry;
    entityCards: ChronicleVoiceSession['looked_up_cards'];
  }) => ChronicleVoiceSession | undefined;
  finishSession: (input: Parameters<typeof finishVoiceSession>[1]) => ChronicleVoiceSession | undefined;
  markCommitted: (input: Parameters<typeof markVoiceDraftCommitted>[1]) => ChronicleVoiceSession | undefined;
  markDiscarded: (id: string) => ChronicleVoiceSession | undefined;
  setDraft: (input: Parameters<typeof setVoiceDraft>[1]) => ChronicleVoiceSession | undefined;
  latestCommittedVersion: (documentKey: string) => number;
  committedDraft: (documentKey: string) => { text: string; title: string | null } | undefined;
  restoreCommitted: (input: Parameters<typeof restoreVoiceCommittedDraft>[1]) => ChronicleVoiceSession | undefined;
  buildOpeningContext: () => VoiceOpeningContext;
  bootstrapTransport: (input: {
    mode: VoiceMode;
    instructions: string;
    sdpOffer?: string;
    config: VoiceRuntimeConfig;
  }) => Promise<VoiceTransportBootstrap>;
  executeTool: (toolName: string, args: Record<string, unknown>) => VoiceToolResult;
  generateDraft: VoiceDraftGenerator;
  applyChronicleWrite: (input: {
    op: string;
    actor: string;
    argv: string[];
    fields?: Record<string, unknown>;
  }) => Promise<ChronicleApplyResult>;
  newSessionId?: () => string;
  now?: () => string;
}

export function defaultVoiceRouteDeps(options: {
  getConfig: () => VoiceRuntimeConfig;
  generateDraft: VoiceDraftGenerator;
  applyChronicleWrite: VoiceRouteDeps['applyChronicleWrite'];
}): VoiceRouteDeps {
  return {
    getConfig: options.getConfig,
    listSessions: () => listVoiceSessions(undefined),
    getSession: (id) => getVoiceSession(undefined, id),
    createSession: (input) => createVoiceSession(undefined, input),
    appendTranscript: (input) => appendVoiceTranscriptEntries(undefined, { ...input, limit: MAX_TRANSCRIPT_ENTRIES }),
    recordToolLookup: (input) => recordVoiceToolLookup(undefined, input),
    finishSession: (input) => finishVoiceSession(undefined, input),
    markCommitted: (input) => markVoiceDraftCommitted(undefined, input),
    markDiscarded: (id) => markVoiceDraftDiscarded(undefined, id),
    setDraft: (input) => setVoiceDraft(undefined, input),
    latestCommittedVersion: (documentKey) => latestDraftVersion(getReadonlyDb(), documentKey)?.version ?? 0,
    committedDraft: (documentKey) => readCommittedDraft(documentKey),
    restoreCommitted: (input) => restoreVoiceCommittedDraft(undefined, input),
    buildOpeningContext: () => buildVoiceOpeningContext(),
    bootstrapTransport: (input) => bootstrapVoiceTransport(input),
    executeTool: (toolName, args) => executeVoiceReadTool(toolName, args),
    generateDraft: options.generateDraft,
    applyChronicleWrite: options.applyChronicleWrite,
    newSessionId: () => newId('voice'),
    now: () => new Date().toISOString(),
  };
}

function readCommittedDraft(documentKey: string): { text: string; title: string | null } | undefined {
  const db = getReadonlyDb();
  const latest = latestDraftVersion(db, documentKey);
  if (!latest) return undefined;
  const fragment = db.prepare('SELECT raw_text FROM fragments WHERE id = ?').get(latest.fragment_id) as
    { raw_text: string } | undefined;
  return fragment ? { text: fragment.raw_text, title: latest.title } : undefined;
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload).toString(),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new Error('request body too large');
    chunks.push(bytes);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function sanitizeTranscript(raw: unknown, fallbackNow: string): ChronicleVoiceTranscriptEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ChronicleVoiceTranscriptEntry[] = [];
  for (let i = 0; i < raw.length && entries.length < MAX_TRANSCRIPT_ENTRIES; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const role = obj.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'lookup') continue;
    const text = typeof obj.text === 'string' ? obj.text.trim() : '';
    if (!text) continue;
    entries.push({
      id: typeof obj.id === 'string' && obj.id ? obj.id : `turn-${i + 1}`,
      role,
      text: text.slice(0, 4000),
      at: typeof obj.at === 'string' && obj.at ? obj.at : fallbackNow,
      ...(typeof obj.tool === 'string' ? { tool: obj.tool } : {}),
      ...(typeof obj.entityId === 'number' ? { entityId: obj.entityId } : {}),
    });
  }
  return entries;
}

function mergeClientAndServerTranscript(
  clientEntries: ChronicleVoiceTranscriptEntry[],
  serverEntries: ChronicleVoiceTranscriptEntry[],
): ChronicleVoiceTranscriptEntry[] {
  const seenIds = new Set(clientEntries.map((e) => e.id));
  const merged = [...clientEntries];
  for (const entry of serverEntries) {
    if (!seenIds.has(entry.id)) merged.push(entry);
  }
  merged.sort((a, b) => a.at.localeCompare(b.at));
  return merged.slice(-MAX_TRANSCRIPT_ENTRIES);
}

function recordAudit(
  context: BoardRouteContext | undefined,
  input: {
    action: string;
    status: 'requested' | 'succeeded' | 'failed';
    operationId?: string;
    targetId: string;
    summary: string;
    metadata?: Record<string, unknown>;
  },
): void {
  context?.recordAudit({
    actorKind: 'user',
    actorId: context.actorId,
    action: input.action,
    status: input.status,
    operationId: input.operationId ?? randomUUID(),
    targetKind: 'chronicle_voice_session',
    targetId: input.targetId,
    summary: input.summary,
    redactionLevel: 'sensitive',
    metadata: input.metadata ?? {},
  });
}

export function chronicleVoiceBoardRoute(deps: VoiceRouteDeps): BoardRoute {
  return {
    name: 'chronicle-voice',
    pathPrefix: VOICE_ROUTE_PREFIX,
    endpoints: [
      {
        method: 'GET',
        path: '/api/chronicle/voice/sessions',
        access: 'read',
        purpose: 'List Chronicle voice call sessions and available voice modes.',
        response: '{ok, enabled, configured, defaultMode, modes, maxToolCalls, maxDurationSec, sessions}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/voice/sessions',
        access: 'write',
        purpose: 'Start a Chronicle voice call and mint single-session transport credentials.',
        request: 'mode?, sdp?, title?',
        response: '201 {ok, mode, session, transport, openingContext}',
      },
      {
        method: 'GET',
        path: '/api/chronicle/voice/sessions/:id',
        access: 'read',
        purpose: 'Read one Chronicle voice call session including transcript, lookups, and draft.',
        response: '{ok, session, maxToolCalls}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/voice/sessions/:id/tool',
        access: 'write',
        purpose: 'Execute one allowlisted read-only Chronicle tool for an active voice session.',
        request: 'tool, args',
        response: '{ok, tool, result, displaySummary, entry, toolCallCount, maxToolCalls}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/voice/sessions/:id/transcript',
        access: 'write',
        purpose: 'Save finished transcript turns of an active voice session while the call is running.',
        request: 'entries: [{id, role, text, at}]',
        response: '{ok, transcriptCount}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/voice/sessions/:id/finish',
        access: 'write',
        purpose: 'End an active voice session and generate a reviewable diary draft.',
        request: 'durationSec?, transcript?, skipDraft?, title?',
        response: '{ok, session}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/voice/sessions/:id/draft/regenerate',
        access: 'write',
        purpose: 'Write a new diary draft from the transcript saved on an ended voice session.',
        response: '{ok, session}; 409 SESSION_ACTIVE or NO_TRANSCRIPT',
      },
      {
        method: 'POST',
        path: '/api/chronicle/voice/sessions/:id/draft/commit',
        access: 'write',
        purpose: 'Commit a reviewed voice call draft into Chronicle through the single writer.',
        request: 'opId?, date?, title?, text',
        response: '{ok, session, documentKey}',
      },
      {
        method: 'POST',
        path: '/api/chronicle/voice/sessions/:id/draft/discard',
        access: 'write',
        purpose: 'Discard a pending voice call draft without writing to Chronicle.',
        response: '{ok, session}',
      },
    ],
    handle: (method, pathname, req, res, context) => handleVoiceRoute(method, pathname, req, res, deps, context),
  };
}

export async function handleVoiceRoute(
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
  deps: VoiceRouteDeps,
  context?: BoardRouteContext,
): Promise<boolean> {
  if (!pathname.startsWith(VOICE_ROUTE_PREFIX)) return false;
  const tail = pathname.slice(VOICE_ROUTE_PREFIX.length);
  const now = () => (deps.now ? deps.now() : new Date().toISOString());
  const nextId = () => (deps.newSessionId ? deps.newSessionId() : newId('voice'));

  if (method === 'GET' && tail === '/sessions') {
    const config = deps.getConfig();
    const modes = listVoiceModeAvailability(config);
    sendJson(res, 200, {
      ok: true,
      enabled: config.enabled,
      configured: modes.some((m) => m.available),
      defaultMode: config.defaultMode,
      modes,
      maxToolCalls: null,
      maxDurationSec: config.maxDurationSec,
      sessions: deps.listSessions(),
    });
    return true;
  }

  if (method === 'POST' && tail === '/sessions') {
    const config = deps.getConfig();
    if (!config.enabled) {
      sendJson(res, 503, { ok: false, code: 'VOICE_DISABLED', error: 'chronicle voice is disabled' });
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: 'request body too large' });
      return true;
    }

    const mode: VoiceMode = isVoiceMode(body.mode) ? body.mode : config.defaultMode;
    const modeInfo = listVoiceModeAvailability(config).find((m) => m.id === mode);
    if (!modeInfo?.available) {
      sendJson(res, 503, {
        ok: false,
        code: 'VOICE_UNCONFIGURED',
        error: `voice mode ${mode} is not configured`,
      });
      return true;
    }

    const sdpOffer = typeof body.sdp === 'string' ? body.sdp : undefined;
    if (mode === 'gpt-live' && !sdpOffer?.trim()) {
      sendJson(res, 400, { ok: false, code: 'SDP_REQUIRED', error: 'sdp offer is required for gpt-live' });
      return true;
    }

    const openingContext = deps.buildOpeningContext();
    let transport: VoiceTransportBootstrap;
    try {
      transport = await deps.bootstrapTransport({
        mode,
        instructions: openingContext.promptText,
        sdpOffer,
        config,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      recordAudit(context, {
        action: 'chronicle_voice_session_create',
        status: 'failed',
        targetId: mode,
        summary: `Chronicle voice session bootstrap failed (${mode}): ${errorMessage.slice(0, 200)}`,
        metadata: { mode },
      });
      sendJson(res, 424, {
        ok: false,
        code: 'VOICE_SESSION_FAILED',
        error: errorMessage,
      });
      return true;
    }

    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 60) : null;
    const model = transport.mode === 'gpt-live' ? `${transport.model} + ${transport.backendModel}` : transport.model;
    const session = deps.createSession({ id: nextId(), title, startedAt: now(), mode, model });
    recordAudit(context, {
      action: 'chronicle_voice_session_create',
      status: 'succeeded',
      targetId: session.id,
      summary: `Chronicle voice session started ${session.id} (${mode}, ${model})`,
      metadata: { mode, model },
    });

    sendJson(res, 201, {
      ok: true,
      mode,
      session,
      maxToolCalls: null,
      maxDurationSec: config.maxDurationSec,
      transport,
      openingContext: {
        recentDayCount: openingContext.recentDays.length,
        pendingTopicCount: openingContext.pendingTopics.length,
        frequentPeopleCount: openingContext.frequentPeople.length,
      },
    });
    return true;
  }

  const parts = tail.split('/').filter(Boolean);
  if (parts[0] !== 'sessions' || parts.length < 2) return false;
  const sessionId = decodePathSegment(parts[1]);
  if (!sessionId || !SAFE_SESSION_ID_RE.test(sessionId)) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SESSION_ID', error: 'invalid session id' });
    return true;
  }

  const subPath = parts.slice(2).join('/');

  if (method === 'GET' && subPath === '') {
    const session = deps.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'voice session not found' });
      return true;
    }
    sendJson(res, 200, { ok: true, session, maxToolCalls: null });
    return true;
  }

  if (method === 'POST' && subPath === 'tool') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: 'request body too large' });
      return true;
    }

    const session = deps.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'voice session not found' });
      return true;
    }
    if (session.status !== 'active') {
      sendJson(res, 409, { ok: false, code: 'SESSION_NOT_ACTIVE', error: 'voice session is not active' });
      return true;
    }

    const toolName = typeof body.tool === 'string' ? body.tool.trim() : '';
    const args =
      body.args && typeof body.args === 'object' && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    const outcome = deps.executeTool(toolName, args);
    if (!outcome.ok) {
      const status = outcome.code === 'NOT_FOUND' ? 404 : 400;
      sendJson(res, status, { ok: false, code: outcome.code, error: outcome.error });
      return true;
    }

    const entry: ChronicleVoiceTranscriptEntry = {
      id: newId('lookup'),
      role: 'lookup',
      text: outcome.displaySummary,
      at: now(),
      tool: outcome.tool,
      ...(outcome.entityCards[0] ? { entityId: outcome.entityCards[0].id } : {}),
    };
    const updated = deps.recordToolLookup({
      id: sessionId,
      entry,
      entityCards: outcome.entityCards,
    });

    sendJson(res, 200, {
      ok: true,
      tool: outcome.tool,
      result: outcome.result,
      displaySummary: outcome.displaySummary,
      entry,
      toolCallCount: updated?.tool_call_count ?? session.tool_call_count + 1,
      maxToolCalls: null,
    });
    return true;
  }

  if (method === 'POST' && subPath === 'transcript') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: 'request body too large' });
      return true;
    }
    const session = deps.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'voice session not found' });
      return true;
    }
    if (session.status !== 'active') {
      sendJson(res, 409, { ok: false, code: 'SESSION_NOT_ACTIVE', error: 'voice session is not active' });
      return true;
    }
    const entries = sanitizeTranscript(body.entries, now()).filter((entry) => entry.role !== 'lookup');
    const updated = entries.length > 0 ? deps.appendTranscript({ id: sessionId, entries }) : session;
    sendJson(res, 200, { ok: true, transcriptCount: updated?.transcript.length ?? session.transcript.length });
    return true;
  }

  if (method === 'POST' && subPath === 'finish') {
    const session = deps.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'voice session not found' });
      return true;
    }
    if (session.status !== 'active') {
      sendJson(res, 200, { ok: true, session });
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: 'request body too large' });
      return true;
    }

    const endedAt = now();
    const durationSec =
      typeof body.durationSec === 'number' && Number.isFinite(body.durationSec) && body.durationSec >= 0
        ? Math.round(body.durationSec)
        : Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(session.started_at)) / 1000));
    const clientTranscript = sanitizeTranscript(body.transcript, endedAt);
    const mergedTranscript = mergeClientAndServerTranscript(clientTranscript, session.transcript);
    const skipDraft = body.skipDraft === true;
    const requestedTitle =
      typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 60) : session.title;

    if (skipDraft) {
      const updated = deps.finishSession({
        id: sessionId,
        endedAt,
        durationSec,
        title: requestedTitle,
        transcript: mergedTranscript,
        status: 'discarded',
      });
      sendJson(res, 200, { ok: true, session: updated });
      return true;
    }

    if (!mergedTranscript.some((entry) => entry.role === 'user')) {
      const updated = deps.finishSession({
        id: sessionId,
        endedAt,
        durationSec,
        title: requestedTitle,
        transcript: mergedTranscript,
        status: 'failed',
        errorMessage: NO_SPEECH_TRANSCRIPT_ERROR,
      });
      recordAudit(context, {
        action: 'chronicle_voice_session_finish',
        status: 'failed',
        targetId: sessionId,
        summary: `Chronicle voice session ${sessionId} ended without a user transcript (${session.mode ?? 'unknown mode'})`,
        metadata: { mode: session.mode, model: session.model, entryCount: mergedTranscript.length },
      });
      sendJson(res, 200, { ok: true, session: updated });
      return true;
    }

    try {
      const draft = await deps.generateDraft({
        startedAt: session.started_at,
        title: requestedTitle,
        transcript: mergedTranscript,
        lookedUpCards: session.looked_up_cards,
      });
      const updated = deps.finishSession({
        id: sessionId,
        endedAt,
        durationSec,
        title: draft.title,
        transcript: mergedTranscript,
        status: draft.text.trim() ? 'draft_ready' : 'discarded',
        draftDate: draft.date,
        draftTitle: draft.title,
        draftText: draft.text,
      });
      sendJson(res, 200, { ok: true, session: updated });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const updated = deps.finishSession({
        id: sessionId,
        endedAt,
        durationSec,
        title: requestedTitle,
        transcript: mergedTranscript,
        status: 'failed',
        errorMessage: message,
      });
      sendJson(res, 200, { ok: true, session: updated });
      return true;
    }
  }

  if (method === 'POST' && subPath === 'draft/regenerate') {
    const session = deps.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'voice session not found' });
      return true;
    }
    if (session.status === 'active') {
      sendJson(res, 409, { ok: false, code: 'SESSION_ACTIVE', error: 'end the call before writing a draft' });
      return true;
    }
    if (!session.transcript.some((entry) => entry.role === 'user')) {
      sendJson(res, 409, { ok: false, code: 'NO_TRANSCRIPT', error: NO_SPEECH_TRANSCRIPT_ERROR });
      return true;
    }
    const draft = await deps.generateDraft({
      startedAt: session.started_at,
      title: session.title,
      transcript: session.transcript,
      lookedUpCards: session.looked_up_cards,
    });
    if (!draft.text.trim()) {
      sendJson(res, 502, { ok: false, code: 'EMPTY_DRAFT', error: 'the draft writer returned no text' });
      return true;
    }
    const updated = deps.setDraft({
      id: sessionId,
      draftDate: draft.date,
      draftTitle: draft.title,
      draftText: draft.text,
    });
    recordAudit(context, {
      action: 'chronicle_voice_draft_regenerate',
      status: 'succeeded',
      targetId: sessionId,
      summary: `Chronicle voice draft rewritten for ${sessionId} (${draft.text.length} chars)`,
      metadata: { previousStatus: session.status, chars: draft.text.length },
    });
    sendJson(res, 200, { ok: true, session: updated });
    return true;
  }

  if (method === 'POST' && subPath === 'draft/commit') {
    const config = deps.getConfig();
    if (!config.enabled) {
      sendJson(res, 503, { ok: false, code: 'VOICE_DISABLED', error: 'chronicle voice is disabled' });
      return true;
    }

    const session = deps.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'voice session not found' });
      return true;
    }
    if (session.status === 'committed') {
      sendJson(res, 200, { ok: true, session, alreadyCommitted: true });
      return true;
    }
    if (session.status !== 'draft_ready') {
      sendJson(res, 409, { ok: false, code: 'DRAFT_NOT_READY', error: 'voice draft is not ready to commit' });
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, code: 'BODY_TOO_LARGE', error: 'request body too large' });
      return true;
    }

    const text = typeof body.text === 'string' ? body.text.trim() : (session.draft_text ?? '').trim();
    if (!text) {
      sendJson(res, 400, { ok: false, code: 'EMPTY', error: 'draft text is empty' });
      return true;
    }
    if (text.length > MAX_DRAFT_CHARS) {
      sendJson(res, 413, { ok: false, code: 'TOO_LONG', error: 'draft is too long' });
      return true;
    }

    const draftDate =
      typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date.trim())
        ? body.date.trim()
        : session.draft_date;
    const draftTitle =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 60)
        : (session.draft_title ?? session.title ?? '');
    const documentKey = `voice:${sessionId}`;
    const operationId =
      typeof body.opId === 'string' && /^[a-zA-Z0-9-]{8,80}$/.test(body.opId) ? body.opId : randomUUID();

    recordAudit(context, {
      action: 'chronicle_voice_draft_commit',
      status: 'requested',
      operationId,
      targetId: documentKey,
      summary: `Chronicle voice draft commit ${documentKey}`,
    });

    const writeResult = await deps.applyChronicleWrite({
      op: 'commit-draft-version',
      actor: context?.actorId ?? 'owner',
      argv: [],
      fields: {
        document_key: documentKey,
        raw_text: text,
        base_version: deps.latestCommittedVersion(documentKey),
        title: draftTitle,
        classifications: JSON.stringify({}),
        source_updated_at: draftDate ? `${draftDate}T00:00:00.000Z` : now(),
        fingerprint: '',
      },
    });

    if (!writeResult.ok) {
      recordAudit(context, {
        action: 'chronicle_voice_draft_commit',
        status: 'failed',
        operationId,
        targetId: documentKey,
        summary: `Chronicle voice draft commit failed ${documentKey}`,
        metadata: { error: writeResult.error },
      });
      if (writeResult.error.includes('needs a classification')) {
        sendJson(res, 409, {
          ok: false,
          code: 'NEEDS_CLASSIFICATION',
          error:
            'this version changes passages that Chronicle already took statements from; commit it from the Chronicle drafts page so each change can be classified',
        });
        return true;
      }
      const stale = writeResult.error.includes(DRAFT_STALE_ERROR);
      sendJson(res, stale ? 409 : 400, {
        ok: false,
        code: stale ? 'STALE' : writeResult.code,
        error: writeResult.error,
      });
      return true;
    }

    const committedAt = now();
    const updated = deps.markCommitted({
      id: sessionId,
      documentKey,
      committedAt,
      draftDate: draftDate ?? null,
      draftTitle: draftTitle || null,
      draftText: text,
    });
    recordAudit(context, {
      action: 'chronicle_voice_draft_commit',
      status: 'succeeded',
      operationId,
      targetId: documentKey,
      summary: `Chronicle voice draft committed ${documentKey}`,
    });

    sendJson(res, 200, { ok: true, session: updated, documentKey });
    return true;
  }

  if (method === 'POST' && subPath === 'draft/discard') {
    const session = deps.getSession(sessionId);
    if (!session) {
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'voice session not found' });
      return true;
    }
    if (session.status === 'committed') {
      sendJson(res, 409, { ok: false, code: 'ALREADY_COMMITTED', error: 'voice draft is already committed' });
      return true;
    }
    if (session.committed_document_key) {
      const committed = deps.committedDraft(session.committed_document_key);
      const restored = deps.restoreCommitted({
        id: sessionId,
        draftText: committed?.text ?? null,
        draftTitle: committed?.title ?? null,
      });
      recordAudit(context, {
        action: 'chronicle_voice_draft_discard',
        status: 'succeeded',
        targetId: sessionId,
        summary: `Chronicle voice rewritten draft dropped; ${sessionId} keeps its committed version`,
      });
      sendJson(res, 200, { ok: true, session: restored });
      return true;
    }
    const updated = deps.markDiscarded(sessionId);
    recordAudit(context, {
      action: 'chronicle_voice_draft_discard',
      status: 'succeeded',
      targetId: sessionId,
      summary: `Chronicle voice draft discarded ${sessionId}`,
    });
    sendJson(res, 200, { ok: true, session: updated });
    return true;
  }

  return false;
}
