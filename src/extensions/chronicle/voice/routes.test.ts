import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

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
} from '../../../shared/db/chronicle-voice-sessions.js';
import { migration140CreateChronicleVoiceSessions } from '../../../shared/db/migrations/140-chronicle-voice-sessions.js';
import { migration142RecordChronicleVoiceSessionMode } from '../../../shared/db/migrations/142-chronicle-voice-session-mode.js';
import { assertDraftDocumentKey } from '../db/draft-versions.js';
import { bootstrapVoiceTransport, readVoiceRuntimeConfig, type VoiceRuntimeConfig } from './realtime-session.js';
import { handleVoiceRoute, NO_SPEECH_TRANSCRIPT_ERROR, type VoiceRouteDeps } from './routes.js';

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  migration140CreateChronicleVoiceSessions.up(db);
  migration142RecordChronicleVoiceSessionMode.up(db);
  return db;
}

function makeReq(body?: unknown): IncomingMessage {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const req = new EventEmitter() as IncomingMessage;
  (req as unknown as Record<symbol, unknown>)[Symbol.asyncIterator] = async function* () {
    if (raw) yield Buffer.from(raw, 'utf8');
  };
  return req;
}

function makeRes() {
  let status = 0;
  let raw = '';
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    end(chunk?: string) {
      if (chunk) raw += chunk;
    },
  } as unknown as ServerResponse;
  return {
    res,
    result: () => ({ status, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} }),
  };
}

function testConfig(overrides: Partial<VoiceRuntimeConfig> = {}): VoiceRuntimeConfig {
  return {
    ...readVoiceRuntimeConfig((key) => {
      if (key === 'OPENAI_API_KEY') return 'sk-host-only-openai-secret';
      if (key === 'GEMINI_API_KEY') return 'AIza-host-only-gemini-secret';
      return undefined;
    }),
    ...overrides,
  };
}

function makeDeps(db: Database.Database, overrides: Partial<VoiceRouteDeps> = {}): VoiceRouteDeps {
  let seq = 0;
  return {
    getConfig: () => testConfig(),
    listSessions: () => listVoiceSessions(db),
    getSession: (id) => getVoiceSession(db, id),
    createSession: (input) => createVoiceSession(db, input),
    appendTranscript: (input) => appendVoiceTranscriptEntries(db, { ...input, limit: 500 }),
    recordToolLookup: (input) => recordVoiceToolLookup(db, input),
    finishSession: (input) => finishVoiceSession(db, input),
    markCommitted: (input) => markVoiceDraftCommitted(db, input),
    markDiscarded: (id) => markVoiceDraftDiscarded(db, id),
    setDraft: (input) => setVoiceDraft(db, input),
    latestCommittedVersion: () => 0,
    committedDraft: () => undefined,
    restoreCommitted: (input) => restoreVoiceCommittedDraft(db, input),
    buildOpeningContext: () => ({
      recentDays: [],
      pendingTopics: [],
      frequentPeople: [{ id: 2, name: '示例小禾', distinction: '木工课同学' }],
      promptText: 'opening prompt',
    }),
    bootstrapTransport: vi.fn(async ({ mode }) => {
      if (mode === 'gpt-live') {
        return {
          mode: 'gpt-live' as const,
          sdpAnswer: 'v=0\r\nanswer',
          liveSessionId: 'live_sess_1',
          model: 'gpt-live-1.1',
          backendModel: 'gpt-6-luna',
          voice: 'marin',
        };
      }
      if (mode === 'gemini-live') {
        return {
          mode: 'gemini-live' as const,
          accessToken: 'auth_tokens/ephemeral_gem_123',
          expiresAt: '2026-12-02T22:30:00.000Z',
          model: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
          voice: 'Puck',
          wsUrl:
            'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens%2Fephemeral_gem_123',
          setup: {},
        };
      }
      return {
        mode: 'gpt-realtime' as const,
        clientSecret: 'ek_ephemeral_token_123',
        expiresAt: '2026-12-02T22:15:00.000Z',
        model: 'gpt-realtime-2.1',
        voice: 'alloy',
        webrtcUrl: 'https://api.openai.com/v1/realtime/calls',
        tools: [],
        instructions: 'opening prompt',
      } as never;
    }),
    executeTool: vi.fn((toolName) => {
      if (toolName === 'get_entity_brief') {
        return {
          ok: true as const,
          tool: 'get_entity_brief' as const,
          result: { id: 2, canonical_name: '示例小禾' },
          displaySummary: '查了档案：示例小禾',
          entityCards: [{ id: 2, type: 'person', canonicalName: '示例小禾' }],
        };
      }
      return { ok: false as const, code: 'UNKNOWN_TOOL' as const, error: `voice tool not allowed: ${toolName}` };
    }),
    generateDraft: vi.fn(async (input) => ({
      date: '2026-12-02',
      title: '上午聊起示例小禾近况',
      text: `整理自 ${input.lookedUpCards.map((c: { canonicalName: string }) => c.canonicalName).join('、')} 的通话草稿`,
    })),
    applyChronicleWrite: vi.fn(async (input) => {
      if (input.op === 'commit-draft-version' && input.fields) {
        assertDraftDocumentKey(String(input.fields.document_key ?? ''));
      }
      return { ok: true as const, stdout: 'ok', durationMs: 1 };
    }),
    newSessionId: () => `voice-test-${++seq}`,
    now: () => '2026-12-02T14:10:00.000Z',
    ...overrides,
  };
}

describe('chronicle voice routes', () => {
  it('supports gpt-live, gpt-realtime, and gemini-live without ever exposing long-lived API keys', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);

    const liveRes = makeRes();
    await handleVoiceRoute(
      'POST',
      '/api/chronicle/voice/sessions',
      makeReq({ mode: 'gpt-live', sdp: 'v=0\r\noffer' }),
      liveRes.res,
      deps,
    );
    expect(liveRes.result().status).toBe(201);
    expect(JSON.stringify(liveRes.result().json)).not.toContain('sk-host-only-openai-secret');
    expect((liveRes.result().json.transport as { mode: string; sdpAnswer: string }).mode).toBe('gpt-live');

    const rtRes = makeRes();
    await handleVoiceRoute('POST', '/api/chronicle/voice/sessions', makeReq({ mode: 'gpt-realtime' }), rtRes.res, deps);
    expect(rtRes.result().status).toBe(201);
    expect(JSON.stringify(rtRes.result().json)).not.toContain('sk-host-only-openai-secret');
    expect((rtRes.result().json.transport as { clientSecret: string }).clientSecret).toBe('ek_ephemeral_token_123');

    const gemRes = makeRes();
    await handleVoiceRoute('POST', '/api/chronicle/voice/sessions', makeReq({ mode: 'gemini-live' }), gemRes.res, deps);
    expect(gemRes.result().status).toBe(201);
    expect(JSON.stringify(gemRes.result().json)).not.toContain('AIza-host-only-gemini-secret');
    expect((gemRes.result().json.transport as { mode: string }).mode).toBe('gemini-live');

    db.close();
  });

  it('respects the kill switch on session creation and draft commit', async () => {
    const db = createTestDb();
    const deps = makeDeps(db, {
      getConfig: () => testConfig({ enabled: false }),
    });

    const createRes = makeRes();
    await handleVoiceRoute(
      'POST',
      '/api/chronicle/voice/sessions',
      makeReq({ mode: 'gpt-realtime' }),
      createRes.res,
      deps,
    );
    expect(createRes.result().status).toBe(503);
    expect(createRes.result().json.code).toBe('VOICE_DISABLED');

    const commitRes = makeRes();
    await handleVoiceRoute(
      'POST',
      '/api/chronicle/voice/sessions/voice-test-1/draft/commit',
      makeReq({ text: 'hi' }),
      commitRes.res,
      deps,
    );
    expect(commitRes.result().status).toBe(503);
    expect(deps.applyChronicleWrite).not.toHaveBeenCalled();
    db.close();
  });

  it('allows unbounded read-only tool lookups and validates voice: document key against Chronicle draft contract', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const created = makeRes();
    await handleVoiceRoute(
      'POST',
      '/api/chronicle/voice/sessions',
      makeReq({ mode: 'gpt-realtime' }),
      created.res,
      deps,
    );
    const sessionId = (created.result().json.session as { id: string }).id;

    for (let i = 0; i < 25; i += 1) {
      const r = makeRes();
      await handleVoiceRoute(
        'POST',
        `/api/chronicle/voice/sessions/${sessionId}/tool`,
        makeReq({ tool: 'get_entity_brief', args: { name: '示例小禾' } }),
        r.res,
        deps,
      );
      expect(r.result().status).toBe(200);
      expect(r.result().json.maxToolCalls).toBeNull();
    }

    const finished = makeRes();
    await handleVoiceRoute(
      'POST',
      `/api/chronicle/voice/sessions/${sessionId}/finish`,
      makeReq({
        durationSec: 258,
        transcript: [{ id: 'u1', role: 'user', text: '刚从木工课回来，示例小禾也在', at: '2026-12-02T14:11:00.000Z' }],
      }),
      finished.res,
      deps,
    );
    expect(finished.result().status).toBe(200);
    expect(deps.applyChronicleWrite).not.toHaveBeenCalled();

    const committed = makeRes();
    await handleVoiceRoute(
      'POST',
      `/api/chronicle/voice/sessions/${sessionId}/draft/commit`,
      makeReq({
        opId: 'voice-commit-op-1',
        date: '2026-12-02',
        title: '上午聊起示例小禾近况',
        text: '上完木工课，示例小禾说下学期想开一个星期六木工班。',
      }),
      committed.res,
      deps,
    );
    expect(committed.result().status).toBe(200);
    expect(deps.applyChronicleWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'commit-draft-version',
        fields: expect.objectContaining({ document_key: `voice:${sessionId}` }),
      }),
    );
    db.close();
  });

  it('discard marks session discarded without touching chronicle.db', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const created = makeRes();
    await handleVoiceRoute(
      'POST',
      '/api/chronicle/voice/sessions',
      makeReq({ mode: 'gpt-realtime' }),
      created.res,
      deps,
    );
    const sessionId = (created.result().json.session as { id: string }).id;

    const discarded = makeRes();
    await handleVoiceRoute(
      'POST',
      `/api/chronicle/voice/sessions/${sessionId}/draft/discard`,
      makeReq({}),
      discarded.res,
      deps,
    );
    expect(discarded.result().status).toBe(200);
    expect((discarded.result().json.session as { status: string }).status).toBe('discarded');
    expect(deps.applyChronicleWrite).not.toHaveBeenCalled();
    db.close();
  });

  it('normalizes gpt-live SDP offer to CRLF with a trailing newline', async () => {
    let forwardedSdp = '';
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { transport?: { sdp?: string } };
      forwardedSdp = parsed.transport?.sdp ?? '';
      return new Response(JSON.stringify({ id: 'live_1', transport: { sdp: 'v=0\r\nanswer\r\n' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await bootstrapVoiceTransport(
      {
        mode: 'gpt-live',
        instructions: 'test',
        sdpOffer: 'v=0\no=- 1 2 IN IP4 127.0.0.1\ns=-',
        config: testConfig(),
      },
      fetchMock,
    );

    expect(forwardedSdp).toBe('v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n');
    expect(result.mode).toBe('gpt-live');
  });

  it('returns HTTP 424 JSON with upstream error message when session bootstrap fails', async () => {
    const db = createTestDb();
    const deps = makeDeps(db, {
      bootstrapTransport: vi.fn(async () => {
        throw new Error('gpt-live session request failed (400): bad sdp');
      }),
    });

    const failed = makeRes();
    await handleVoiceRoute(
      'POST',
      '/api/chronicle/voice/sessions',
      makeReq({ mode: 'gpt-live', sdp: 'v=0\r\n' }),
      failed.res,
      deps,
    );

    expect(failed.result().status).toBe(424);
    expect(failed.result().json).toEqual({
      ok: false,
      code: 'VOICE_SESSION_FAILED',
      error: 'gpt-live session request failed (400): bad sdp',
    });
    db.close();
  });
});

async function startSession(deps: VoiceRouteDeps, mode: string): Promise<string> {
  const created = makeRes();
  await handleVoiceRoute(
    'POST',
    '/api/chronicle/voice/sessions',
    makeReq(mode === 'gpt-live' ? { mode, sdp: 'v=0\r\noffer' } : { mode }),
    created.res,
    deps,
  );
  expect(created.result().status).toBe(201);
  return (created.result().json.session as { id: string }).id;
}

async function post(deps: VoiceRouteDeps, path: string, body: unknown) {
  const r = makeRes();
  await handleVoiceRoute('POST', path, makeReq(body), r.res, deps);
  return r.result();
}

describe('chronicle voice transcript keeping', () => {
  it('records the mode and model the call used', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const liveId = await startSession(deps, 'gpt-live');
    const realtimeId = await startSession(deps, 'gpt-realtime');
    expect(getVoiceSession(db, liveId)).toMatchObject({ mode: 'gpt-live', model: 'gpt-live-1.1 + gpt-6-luna' });
    expect(getVoiceSession(db, realtimeId)).toMatchObject({ mode: 'gpt-realtime', model: 'gpt-realtime-2.1' });
    db.close();
  });

  it('keeps turns saved during the call when the hang-up upload carries nothing', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const sessionId = await startSession(deps, 'gpt-live');
    const base = `/api/chronicle/voice/sessions/${sessionId}`;

    const first = await post(deps, `${base}/transcript`, {
      entries: [{ id: 'user-1', role: 'user', text: '今天跟示例小禾去上木工课了', at: '2026-12-02T14:10:05.000Z' }],
    });
    expect(first).toMatchObject({ status: 200, json: { ok: true, transcriptCount: 1 } });
    const repeated = await post(deps, `${base}/transcript`, {
      entries: [
        { id: 'user-1', role: 'user', text: '今天跟示例小禾去上木工课了', at: '2026-12-02T14:10:05.000Z' },
        { id: 'assistant-2', role: 'assistant', text: '做了个什么？', at: '2026-12-02T14:10:09.000Z' },
        { id: 'fake-lookup', role: 'lookup', text: '伪造的查库记录', at: '2026-12-02T14:10:10.000Z' },
      ],
    });
    expect(repeated.json.transcriptCount).toBe(2);
    expect(getVoiceSession(db, sessionId)?.transcript.map((e) => e.id)).toEqual(['user-1', 'assistant-2']);

    const finished = await post(deps, `${base}/finish`, { durationSec: 71, transcript: [] });
    const session = finished.json.session as { status: string; transcript: Array<{ id: string }> };
    expect(session.status).toBe('draft_ready');
    expect(session.transcript.map((e) => e.id)).toEqual(['user-1', 'assistant-2']);
    expect(deps.generateDraft).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: expect.arrayContaining([expect.objectContaining({ id: 'user-1' })]) }),
    );

    const late = await post(deps, `${base}/transcript`, {
      entries: [{ id: 'user-3', role: 'user', text: '晚到的一句', at: '2026-12-02T14:12:00.000Z' }],
    });
    expect(late.status).toBe(409);
    db.close();
  });

  it('marks a call with no user speech as failed with the reason instead of quietly discarding it', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const sessionId = await startSession(deps, 'gpt-live');
    const finished = await post(deps, `/api/chronicle/voice/sessions/${sessionId}/finish`, {
      durationSec: 71,
      transcript: [{ id: 'assistant-1', role: 'assistant', text: '你好', at: '2026-12-02T14:10:01.000Z' }],
    });
    expect(finished.json.session).toMatchObject({
      status: 'failed',
      error_message: NO_SPEECH_TRANSCRIPT_ERROR,
      draft_text: null,
    });
    expect(deps.generateDraft).not.toHaveBeenCalled();
    db.close();
  });

  it('still lets the user abandon a call without it counting as a failure', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const sessionId = await startSession(deps, 'gpt-live');
    const finished = await post(deps, `/api/chronicle/voice/sessions/${sessionId}/finish`, {
      durationSec: 0,
      transcript: [],
      skipDraft: true,
    });
    expect(finished.json.session).toMatchObject({ status: 'discarded', error_message: null });
    db.close();
  });
});

describe('chronicle voice instructions', () => {
  const background = '史库背景：这通电话挂断后生成日记草稿。近两日要点：……';

  function capture() {
    const bodies: Array<{
      session: {
        instructions: string;
        audio?: unknown;
        voice?: unknown;
        delegation: { responses: { instructions: string; tools: Array<{ type: string }> } };
        tools?: Array<{ type: string }>;
      };
    }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          session: { id: 'live_1' },
          transport: { sdp: 'v=0\r\nanswer\r\n' },
          value: 'ek_1',
          name: 'auth_tokens/gem_1',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    return { bodies, fetchMock };
  }

  it('gives the GPT-Live voice the Chronicle background and tells it to hand lookups to the backend', async () => {
    const { bodies, fetchMock } = capture();
    const result = await bootstrapVoiceTransport(
      { mode: 'gpt-live', instructions: background, sdpOffer: 'v=0', config: testConfig() },
      fetchMock,
    );
    const session = bodies[0].session;
    expect(session.instructions).toContain(background);
    expect(session.instructions).toContain('交给后台');
    expect(session.delegation.responses.instructions).toContain(background);
    expect(session.delegation.responses.instructions).toContain('get_entity_brief');
    expect(session.delegation.responses.tools).toContainEqual({ type: 'web_search' });
    expect(session.delegation.responses.tools.filter((t) => t.type === 'function')).toHaveLength(4);
    expect(session.instructions).toContain('上网查');
    expect(session.delegation.responses.instructions).toContain('网页搜索');
    expect(result).toMatchObject({ mode: 'gpt-live', liveSessionId: 'live_1' });
  });

  it('turns on user speech transcription for GPT Realtime and gives it the Chronicle background', async () => {
    const { bodies, fetchMock } = capture();
    await bootstrapVoiceTransport({ mode: 'gpt-realtime', instructions: background, config: testConfig() }, fetchMock);
    const session = bodies[0].session;
    expect(session.audio).toEqual({
      input: { transcription: { model: 'gpt-4o-transcribe' } },
      output: { voice: 'alloy' },
    });
    expect(session.voice).toBeUndefined();
    expect(session.instructions).toContain(background);
    expect(session.instructions).toContain('只读工具');
    expect(session.instructions).toContain('不能上网');
    expect(session.tools?.some((t) => t.type === 'web_search')).toBe(false);
  });

  it('gives Gemini Google Search next to the Chronicle tools and tells it when to use each', async () => {
    const { fetchMock } = capture();
    const result = await bootstrapVoiceTransport(
      { mode: 'gemini-live', instructions: background, config: testConfig() },
      fetchMock,
    );
    if (result.mode !== 'gemini-live') throw new Error('expected gemini-live');
    const setup = result.setup as {
      tools: Array<Record<string, unknown>>;
      systemInstruction: { parts: Array<{ text: string }> };
    };
    expect(setup.tools).toContainEqual({ googleSearch: {} });
    expect(setup.tools.some((t) => 'functionDeclarations' in t)).toBe(true);
    expect(setup.systemInstruction.parts[0].text).toContain(background);
    expect(setup.systemInstruction.parts[0].text).toContain('Google 搜索');
  });
});

describe('chronicle voice draft rewriting', () => {
  async function endedCall(deps: VoiceRouteDeps) {
    const sessionId = await startSession(deps, 'gpt-live');
    const base = `/api/chronicle/voice/sessions/${sessionId}`;
    await post(deps, `${base}/finish`, {
      durationSec: 300,
      transcript: [
        { id: 'user-1', role: 'user', text: '周六去了姑姑家，她做了酸菜鱼', at: '2026-12-02T14:10:05.000Z' },
        { id: 'assistant-2', role: 'assistant', text: '还有谁在？', at: '2026-12-02T14:10:09.000Z' },
        { id: 'user-3', role: 'user', text: '表姐带着孩子也来了', at: '2026-12-02T14:10:15.000Z' },
      ],
    });
    return { sessionId, base };
  }

  it('rewrites the draft of an ended call from its saved transcript', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const { base } = await endedCall(deps);
    vi.mocked(deps.generateDraft).mockClear();
    vi.mocked(deps.generateDraft).mockResolvedValueOnce({
      date: '2026-12-02',
      title: '周六在姑姑家',
      text: '周六去了姑姑家，她做了酸菜鱼。表姐带着孩子也来了。',
    });

    const rewritten = await post(deps, `${base}/draft/regenerate`, {});
    expect(rewritten.status).toBe(200);
    expect(rewritten.json.session).toMatchObject({
      status: 'draft_ready',
      draft_text: '周六去了姑姑家，她做了酸菜鱼。表姐带着孩子也来了。',
    });
    expect(deps.generateDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        transcript: expect.arrayContaining([expect.objectContaining({ id: 'user-3' })]),
      }),
    );
    db.close();
  });

  it('refuses to rewrite while the call is running or when nobody spoke', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const activeId = await startSession(deps, 'gpt-live');
    expect((await post(deps, `/api/chronicle/voice/sessions/${activeId}/draft/regenerate`, {})).json.code).toBe(
      'SESSION_ACTIVE',
    );

    const silentId = await startSession(deps, 'gpt-live');
    await post(deps, `/api/chronicle/voice/sessions/${silentId}/finish`, { durationSec: 10, transcript: [] });
    expect((await post(deps, `/api/chronicle/voice/sessions/${silentId}/draft/regenerate`, {})).json.code).toBe(
      'NO_TRANSCRIPT',
    );
    db.close();
  });

  it('commits a rewritten draft of an already saved call as the next version on top of the latest one', async () => {
    const db = createTestDb();
    let latest = 0;
    const deps = makeDeps(db, { latestCommittedVersion: () => latest });
    const { sessionId, base } = await endedCall(deps);

    await post(deps, `${base}/draft/commit`, { text: '周六去了姑姑家。' });
    expect(deps.applyChronicleWrite).toHaveBeenLastCalledWith(
      expect.objectContaining({ fields: expect.objectContaining({ base_version: 0 }) }),
    );
    latest = 1;
    expect(getVoiceSession(db, sessionId)?.status).toBe('committed');

    const again = await post(deps, `${base}/draft/commit`, { text: '再提交一次' });
    expect(again.json.alreadyCommitted).toBe(true);

    await post(deps, `${base}/draft/regenerate`, {});
    expect(getVoiceSession(db, sessionId)?.status).toBe('draft_ready');
    const second = await post(deps, `${base}/draft/commit`, {});
    expect(second.status).toBe(200);
    expect(deps.applyChronicleWrite).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: 'commit-draft-version',
        fields: expect.objectContaining({ document_key: `voice:${sessionId}`, base_version: 1 }),
      }),
    );
    db.close();
  });

  it('sends changes to already extracted passages to the drafts page instead of guessing their kind', async () => {
    const db = createTestDb();
    const deps = makeDeps(db, {
      latestCommittedVersion: () => 1,
      applyChronicleWrite: vi.fn(async () => ({
        ok: false as const,
        code: 'CHRONICLE_WRITE_NONZERO_EXIT' as const,
        error: 'change h0 needs a classification',
      })),
    });
    const { base } = await endedCall(deps);
    const refused = await post(deps, `${base}/draft/commit`, {});
    expect(refused).toMatchObject({ status: 409, json: { code: 'NEEDS_CLASSIFICATION' } });
    expect(getVoiceSession(db, base.split('/').pop()!)?.status).toBe('draft_ready');
    db.close();
  });
});

describe('chronicle voice dropping a rewritten draft', () => {
  it('puts an already committed call back to committed with the text Chronicle holds', async () => {
    const db = createTestDb();
    const deps = makeDeps(db, {
      committedDraft: () => ({ text: '入库的那一版', title: '入库标题' }),
    });
    const sessionId = await startSession(deps, 'gpt-live');
    const base = `/api/chronicle/voice/sessions/${sessionId}`;
    await post(deps, `${base}/finish`, {
      durationSec: 60,
      transcript: [{ id: 'u1', role: 'user', text: '周六去了姑姑家', at: '2026-12-02T14:10:05.000Z' }],
    });
    await post(deps, `${base}/draft/commit`, { text: '入库的那一版' });
    await post(deps, `${base}/draft/regenerate`, {});
    expect(getVoiceSession(db, sessionId)?.status).toBe('draft_ready');

    const dropped = await post(deps, `${base}/draft/discard`, {});
    expect(dropped.status).toBe(200);
    expect(dropped.json.session).toMatchObject({
      status: 'committed',
      draft_text: '入库的那一版',
      draft_title: '入库标题',
      committed_document_key: `voice:${sessionId}`,
    });
    db.close();
  });

  it('still discards a call that was never committed', async () => {
    const db = createTestDb();
    const deps = makeDeps(db);
    const sessionId = await startSession(deps, 'gpt-live');
    const base = `/api/chronicle/voice/sessions/${sessionId}`;
    await post(deps, `${base}/finish`, {
      durationSec: 60,
      transcript: [{ id: 'u1', role: 'user', text: '周六去了姑姑家', at: '2026-12-02T14:10:05.000Z' }],
    });
    const dropped = await post(deps, `${base}/draft/discard`, {});
    expect((dropped.json.session as { status: string }).status).toBe('discarded');
    db.close();
  });
});
