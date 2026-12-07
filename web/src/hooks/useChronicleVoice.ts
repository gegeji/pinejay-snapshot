import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../lib/apiFetch';
import {
  applyGeminiTranscriptContent,
  applyOpenAiTranscriptEvent,
  createVoiceTranscriptAssembler,
  type VoiceTranscriptAssembler,
} from '../lib/chronicleVoiceTranscript';

export type VoiceMode = 'gpt-live' | 'gpt-realtime' | 'gemini-live';

export interface VoiceModeAvailability {
  id: VoiceMode;
  available: boolean;
  model: string;
}

export type ChronicleVoiceSessionStatus = 'active' | 'drafting' | 'draft_ready' | 'committed' | 'discarded' | 'failed';

export interface ChronicleVoiceTranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'lookup';
  text: string;
  at: string;
  tool?: string;
  entityId?: number;
}

export interface ChronicleVoiceEntityCard {
  id: number;
  type: string;
  canonicalName: string;
  displayName?: string;
  aliases?: string[];
  summary?: string | null;
}

export interface ChronicleVoiceSession {
  id: string;
  title: string | null;
  status: ChronicleVoiceSessionStatus;
  mode: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  tool_call_count: number;
  transcript: ChronicleVoiceTranscriptEntry[];
  looked_up_cards: ChronicleVoiceEntityCard[];
  draft_date: string | null;
  draft_title: string | null;
  draft_text: string | null;
  committed_document_key: string | null;
  committed_at: string | null;
  error_message: string | null;
}

export interface ChronicleVoiceSessionSummary {
  id: string;
  title: string | null;
  status: ChronicleVoiceSessionStatus;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  tool_call_count: number;
  draft_date: string | null;
  draft_title: string | null;
  committed_document_key: string | null;
  committed_at: string | null;
}

export interface VoiceSessionsState {
  enabled: boolean;
  configured: boolean;
  defaultMode: VoiceMode;
  modes: VoiceModeAvailability[];
  maxToolCalls: number | null;
  maxDurationSec: number;
  sessions: ChronicleVoiceSessionSummary[];
}

type VoiceTransportBootstrap =
  | {
      mode: 'gpt-live';
      sdpAnswer: string;
      liveSessionId: string | null;
      model: string;
      backendModel: string;
      voice: string;
    }
  | {
      mode: 'gpt-realtime';
      clientSecret: string;
      expiresAt: string;
      model: string;
      voice: string;
      webrtcUrl: string;
      tools: unknown[];
      instructions: string;
    }
  | {
      mode: 'gemini-live';
      accessToken: string;
      expiresAt: string;
      model: string;
      voice: string;
      wsUrl: string;
      setup: Record<string, unknown>;
    };

const VOICE_BASE = '/api/chronicle/voice';

async function parseJsonResponse<T>(res: Response, step: string): Promise<T> {
  const raw = await res.text();
  if (!raw.trim()) {
    throw new Error(`[${step}] empty response (HTTP ${res.status})`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    const contentType = res.headers.get('content-type') ?? 'unknown';
    const snippet = raw.replace(/\s+/g, ' ').slice(0, 140);
    throw new Error(`[${step}] non-JSON response (HTTP ${res.status}, ${contentType}): ${snippet}`);
  }
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 2500): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, timeoutMs);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        window.clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToInt16(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

export function useChronicleVoice() {
  const [meta, setMeta] = useState<VoiceSessionsState>({
    enabled: true,
    configured: false,
    defaultMode: 'gpt-live',
    modes: [
      { id: 'gpt-live', available: false, model: 'gpt-live-1.1' },
      { id: 'gpt-realtime', available: false, model: 'gpt-realtime-2.1' },
      { id: 'gemini-live', available: false, model: 'models/gemini-2.5-flash-native-audio-preview-12-2025' },
    ],
    maxToolCalls: null,
    maxDurationSec: 1800,
    sessions: [],
  });
  const [selectedMode, setSelectedMode] = useState<VoiceMode>('gpt-live');
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<ChronicleVoiceSession | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  const [liveTranscript, setLiveTranscript] = useState<ChronicleVoiceTranscriptEntry[]>([]);
  const [liveToolCount, setLiveToolCount] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [muted, setMuted] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [needsClassification, setNeedsClassification] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const transcriptRef = useRef<ChronicleVoiceTranscriptEntry[]>([]);
  const assemblerRef = useRef<VoiceTranscriptAssembler | null>(null);
  const mutedRef = useRef(false);

  useEffect(() => {
    transcriptRef.current = liveTranscript;
  }, [liveTranscript]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  const cleanupTransport = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    assemblerRef.current = null;
    try {
      dcRef.current?.close();
    } catch {}
    dcRef.current = null;
    try {
      pcRef.current?.close();
    } catch {}
    pcRef.current = null;
    try {
      wsRef.current?.close();
    } catch {}
    wsRef.current = null;
    try {
      void audioCtxRef.current?.close();
    } catch {}
    audioCtxRef.current = null;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (audioRef.current) {
      audioRef.current.srcObject = null;
      audioRef.current = null;
    }
  }, []);

  useEffect(() => () => cleanupTransport(), [cleanupTransport]);

  const refreshList = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      const res = await apiFetch(`${VOICE_BASE}/sessions`, { cache: 'no-store' });
      const data = await parseJsonResponse<{
        ok?: boolean;
        enabled?: boolean;
        configured?: boolean;
        defaultMode?: VoiceMode;
        modes?: VoiceModeAvailability[];
        maxToolCalls?: number | null;
        maxDurationSec?: number;
        sessions?: ChronicleVoiceSessionSummary[];
        error?: string;
      }>(res, 'list_sessions');
      if (!res.ok || !data.ok) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const nextModes = data.modes ?? [
        { id: 'gpt-live', available: Boolean(data.configured), model: 'gpt-live-1.1' },
        { id: 'gpt-realtime', available: Boolean(data.configured), model: 'gpt-realtime-2.1' },
        { id: 'gemini-live', available: false, model: 'models/gemini-2.5-flash-native-audio-preview-12-2025' },
      ];
      const nextDefault = data.defaultMode ?? 'gpt-live';
      setMeta({
        enabled: data.enabled ?? true,
        configured: data.configured ?? nextModes.some((m) => m.available),
        defaultMode: nextDefault,
        modes: nextModes,
        maxToolCalls: data.maxToolCalls ?? null,
        maxDurationSec: data.maxDurationSec ?? 1800,
        sessions: data.sessions ?? [],
      });
      setSelectedMode((prev) => {
        if (nextModes.some((m) => m.id === prev && m.available)) return prev;
        return nextDefault;
      });
    } catch (err) {
      setListError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  const loadSession = useCallback(async (id: string) => {
    setLoadingDetail(true);
    setActionError(null);
    setNeedsClassification(false);
    try {
      const res = await apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(id)}`, { cache: 'no-store' });
      const data = (await res.json()) as { ok?: boolean; session?: ChronicleVoiceSession; error?: string };
      if (!res.ok || !data.ok || !data.session) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      setActiveSession(data.session);
      if (data.session.status === 'active') {
        transcriptRef.current = data.session.transcript;
        setLiveTranscript(data.session.transcript);
        setLiveToolCount(data.session.tool_call_count);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedId) {
      if (meta.sessions.length > 0) setSelectedId(meta.sessions[0].id);
      return;
    }
    void loadSession(selectedId);
  }, [selectedId, meta.sessions, loadSession]);

  const appendLiveEntry = useCallback((entry: ChronicleVoiceTranscriptEntry) => {
    transcriptRef.current = [...transcriptRef.current, entry];
    setLiveTranscript(transcriptRef.current);
  }, []);

  const startTranscript = useCallback(
    (sessionId: string) => {
      const assembler = createVoiceTranscriptAssembler({
        onTurn: (turn) => {
          appendLiveEntry(turn);
          void apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(sessionId)}/transcript`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ entries: [turn] }),
          }).catch(() => undefined);
        },
      });
      assemblerRef.current = assembler;
      return assembler;
    },
    [appendLiveEntry],
  );

  const runHostTool = useCallback(
    async (sessionId: string, toolName: string, parsedArgs: Record<string, unknown>) => {
      const toolRes = await apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(sessionId)}/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool: toolName, args: parsedArgs }),
      });
      const toolJson = (await toolRes.json()) as {
        ok?: boolean;
        result?: unknown;
        entry?: ChronicleVoiceTranscriptEntry;
        toolCallCount?: number;
        error?: string;
      };
      if (toolJson.entry) appendLiveEntry(toolJson.entry);
      if (typeof toolJson.toolCallCount === 'number') setLiveToolCount(toolJson.toolCallCount);
      return toolJson;
    },
    [appendLiveEntry],
  );

  const attachOpenAiDataChannel = useCallback(
    (dc: RTCDataChannel, sessionId: string, mode: 'gpt-live' | 'gpt-realtime') => {
      const assembler = startTranscript(sessionId);
      dc.onmessage = (event) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof msg.type === 'string' ? msg.type : '';

        if (applyOpenAiTranscriptEvent(assembler, msg)) return;

        if (mode === 'gpt-live' && type === 'response.event') {
          const inner = msg.event as Record<string, unknown> | undefined;
          if (inner?.type === 'response.output_item.done') {
            const item = inner.item as Record<string, unknown> | undefined;
            if (item?.type === 'function_call') {
              assembler.flush('user');
              const toolName = typeof item.name === 'string' ? item.name : '';
              const callId = typeof item.call_id === 'string' ? item.call_id : '';
              let parsedArgs: Record<string, unknown> = {};
              try {
                parsedArgs = JSON.parse(String(item.arguments ?? '{}')) as Record<string, unknown>;
              } catch {
                parsedArgs = {};
              }
              void (async () => {
                const toolJson = await runHostTool(sessionId, toolName, parsedArgs);
                if (dc.readyState === 'open' && callId) {
                  dc.send(
                    JSON.stringify({
                      type: 'response.item.create',
                      item: {
                        type: 'function_call_output',
                        call_id: callId,
                        output: JSON.stringify(
                          toolJson.ok ? toolJson.result : { error: toolJson.error ?? 'tool failed' },
                        ),
                      },
                    }),
                  );
                  dc.send(JSON.stringify({ type: 'response.create' }));
                }
              })();
            }
          }
          return;
        }

        if (mode === 'gpt-realtime' && type === 'response.function_call_arguments.done') {
          assembler.flush('user');
          const toolName = typeof msg.name === 'string' ? msg.name : '';
          const callId = typeof msg.call_id === 'string' ? msg.call_id : '';
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(String(msg.arguments ?? '{}')) as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }
          void (async () => {
            const toolJson = await runHostTool(sessionId, toolName, parsedArgs);
            if (dc.readyState === 'open' && callId) {
              dc.send(
                JSON.stringify({
                  type: 'conversation.item.create',
                  item: {
                    type: 'function_call_output',
                    call_id: callId,
                    output: JSON.stringify(toolJson.ok ? toolJson.result : { error: toolJson.error ?? 'tool failed' }),
                  },
                }),
              );
              dc.send(JSON.stringify({ type: 'response.create' }));
            }
          })();
        }
      };
    },
    [startTranscript, runHostTool],
  );

  const connectGeminiLive = useCallback(
    async (
      sessionId: string,
      transport: Extract<VoiceTransportBootstrap, { mode: 'gemini-live' }>,
      media: MediaStream,
    ) => {
      const ws = new WebSocket(transport.wsUrl);
      wsRef.current = ws;
      const assembler = startTranscript(sessionId);

      const audioCtx = new AudioContext({ sampleRate: 16000 });
      audioCtxRef.current = audioCtx;
      let nextPlayTime = audioCtx.currentTime;

      const source = audioCtx.createMediaStreamSource(media);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (ev) => {
        if (ws.readyState !== WebSocket.OPEN || mutedRef.current) return;
        const input = ev.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(input.length);
        for (let i = 0; i < input.length; i += 1) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        ws.send(
          JSON.stringify({
            realtimeInput: {
              mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: arrayBufferToBase64(pcm.buffer) }],
            },
          }),
        );
      };
      source.connect(processor);
      processor.connect(audioCtx.destination);

      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
          ws.send(JSON.stringify({ setup: transport.setup }));
          resolve();
        };
        ws.onerror = () => reject(new Error('Gemini Live WebSocket connection failed'));
      });

      ws.onmessage = async (event) => {
        let msg: Record<string, unknown>;
        try {
          const raw = event.data instanceof Blob ? await event.data.text() : String(event.data);
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }

        const serverContent = msg.serverContent as Record<string, unknown> | undefined;
        applyGeminiTranscriptContent(assembler, serverContent);

        const modelTurn = serverContent?.modelTurn as { parts?: Array<{ inlineData?: { data?: string } }> } | undefined;
        for (const part of modelTurn?.parts ?? []) {
          const b64 = part.inlineData?.data;
          if (!b64) continue;
          const pcm = base64ToInt16(b64);
          const audioBuf = audioCtx.createBuffer(1, pcm.length, 24000);
          const channel = audioBuf.getChannelData(0);
          for (let i = 0; i < pcm.length; i += 1) channel[i] = pcm[i] / 32768;
          const src = audioCtx.createBufferSource();
          src.buffer = audioBuf;
          src.connect(audioCtx.destination);
          const startAt = Math.max(audioCtx.currentTime, nextPlayTime);
          src.start(startAt);
          nextPlayTime = startAt + audioBuf.duration;
        }

        const toolCall = msg.toolCall as
          { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> } | undefined;
        if (toolCall?.functionCalls?.length) {
          assembler.flush('user');
          const responses: Array<{ id?: string; name: string; response: { result: unknown } }> = [];
          for (const fc of toolCall.functionCalls) {
            const name = fc.name ?? '';
            const toolJson = await runHostTool(sessionId, name, fc.args ?? {});
            responses.push({
              id: fc.id,
              name,
              response: { result: toolJson.ok ? toolJson.result : { error: toolJson.error ?? 'tool failed' } },
            });
          }
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
          }
        }
      };
    },
    [startTranscript, runHostTool],
  );

  const startCall = useCallback(
    async (modeOverride?: VoiceMode) => {
      const mode = modeOverride ?? selectedMode;
      setConnecting(true);
      setActionError(null);
      cleanupTransport();

      let createdSessionId: string | null = null;
      let phase = 'mic';
      try {
        let media: MediaStream | null = null;
        if (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
          media = await navigator.mediaDevices.getUserMedia({ audio: true });
          streamRef.current = media;
        }

        let pc: RTCPeerConnection | null = null;
        let dc: RTCDataChannel | null = null;
        let sdpOffer: string | undefined;

        if (mode === 'gpt-live' && typeof RTCPeerConnection !== 'undefined') {
          phase = 'webrtc_offer';
          pc = new RTCPeerConnection();
          pcRef.current = pc;
          const audioEl = document.createElement('audio');
          audioEl.autoplay = true;
          audioRef.current = audioEl;
          pc.ontrack = (event) => {
            audioEl.srcObject = event.streams[0];
          };
          if (media && media.getTracks().length > 0) {
            for (const track of media.getTracks()) pc.addTrack(track, media);
          } else if (typeof pc.addTransceiver === 'function') {
            pc.addTransceiver('audio', { direction: 'recvonly' });
          }
          dc = pc.createDataChannel('oai-events');
          dcRef.current = dc;
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await waitForIceGathering(pc);
          sdpOffer = pc.localDescription?.sdp ?? offer.sdp ?? '';
        }

        phase = 'session_create';
        const res = await apiFetch(`${VOICE_BASE}/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode, ...(sdpOffer ? { sdp: sdpOffer } : {}) }),
        });
        const data = await parseJsonResponse<{
          ok?: boolean;
          session?: ChronicleVoiceSession;
          transport?: VoiceTransportBootstrap;
          error?: string;
        }>(res, 'session_create');
        if (!res.ok || !data.ok || !data.session || !data.transport) {
          throw new Error(data.error ?? `HTTP ${res.status}`);
        }

        createdSessionId = data.session.id;
        setActiveSession(data.session);
        setSelectedId(data.session.id);
        transcriptRef.current = data.session.transcript;
        setLiveTranscript(data.session.transcript);
        setLiveToolCount(data.session.tool_call_count);
        setElapsedSec(0);
        setMuted(false);

        if (data.transport.mode === 'gpt-live' && pc && dc) {
          phase = 'webrtc_answer';
          attachOpenAiDataChannel(dc, data.session.id, 'gpt-live');
          await pc.setRemoteDescription({ type: 'answer', sdp: data.transport.sdpAnswer });
        } else if (data.transport.mode === 'gpt-realtime' && typeof RTCPeerConnection !== 'undefined') {
          phase = 'webrtc_answer';
          const rtPc = new RTCPeerConnection();
          pcRef.current = rtPc;
          const audioEl = document.createElement('audio');
          audioEl.autoplay = true;
          audioRef.current = audioEl;
          rtPc.ontrack = (event) => {
            audioEl.srcObject = event.streams[0];
          };
          if (media) {
            for (const track of media.getTracks()) rtPc.addTrack(track, media);
          }
          const rtDc = rtPc.createDataChannel('oai-events');
          dcRef.current = rtDc;
          attachOpenAiDataChannel(rtDc, data.session.id, 'gpt-realtime');
          const offer = await rtPc.createOffer();
          await rtPc.setLocalDescription(offer);
          const sdpRes = await fetch(data.transport.webrtcUrl, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${data.transport.clientSecret}`,
              'Content-Type': 'application/sdp',
            },
            body: offer.sdp ?? '',
          });
          if (!sdpRes.ok) throw new Error(`WebRTC handshake failed (${sdpRes.status})`);
          await rtPc.setRemoteDescription({ type: 'answer', sdp: await sdpRes.text() });
        } else if (data.transport.mode === 'gemini-live' && media) {
          phase = 'gemini_ws';
          await connectGeminiLive(data.session.id, data.transport, media);
        }

        timerRef.current = window.setInterval(() => {
          setElapsedSec((prev) => prev + 1);
        }, 1000);
        await refreshList();
        return data.session.id;
      } catch (err) {
        cleanupTransport();
        if (createdSessionId) {
          void apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(createdSessionId)}/finish`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ durationSec: 0, transcript: [], skipDraft: true }),
          }).finally(() => void refreshList());
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        setActionError(rawMsg.startsWith('[') ? rawMsg : `[${phase}] ${rawMsg}`);
        return null;
      } finally {
        setConnecting(false);
      }
    },
    [selectedMode, cleanupTransport, attachOpenAiDataChannel, connectGeminiLive, refreshList],
  );

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      if (streamRef.current) {
        for (const track of streamRef.current.getAudioTracks()) {
          track.enabled = !next;
        }
      }
      return next;
    });
  }, []);

  const endCall = useCallback(
    async (skipDraft = false) => {
      if (!activeSession) return;
      assemblerRef.current?.flush();
      cleanupTransport();
      setActionError(null);
      try {
        const res = await apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(activeSession.id)}/finish`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            durationSec: elapsedSec,
            transcript: transcriptRef.current,
            skipDraft,
          }),
        });
        const data = (await res.json()) as { ok?: boolean; session?: ChronicleVoiceSession; error?: string };
        if (!res.ok || !data.ok || !data.session) {
          throw new Error(data.error ?? `HTTP ${res.status}`);
        }
        setActiveSession(data.session);
        await refreshList();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    },
    [activeSession, cleanupTransport, elapsedSec, refreshList],
  );

  const commitDraft = useCallback(
    async (input: { date: string; title: string; text: string }) => {
      if (!activeSession) return false;
      setCommitting(true);
      setActionError(null);
      setNeedsClassification(false);
      try {
        const res = await apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(activeSession.id)}/draft/commit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            opId: `voice-${activeSession.id}-${Date.now()}`,
            date: input.date,
            title: input.title,
            text: input.text,
          }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          session?: ChronicleVoiceSession;
          code?: string;
          error?: string;
        };
        if (data.code === 'NEEDS_CLASSIFICATION') {
          setNeedsClassification(true);
          return false;
        }
        if (!res.ok || !data.ok || !data.session) {
          throw new Error(data.error ?? `HTTP ${res.status}`);
        }
        setActiveSession(data.session);
        await refreshList();
        return true;
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        setCommitting(false);
      }
    },
    [activeSession, refreshList],
  );

  const regenerateDraft = useCallback(async () => {
    if (!activeSession) return false;
    setRegenerating(true);
    setActionError(null);
    setNeedsClassification(false);
    try {
      const res = await apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(activeSession.id)}/draft/regenerate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json()) as { ok?: boolean; session?: ChronicleVoiceSession; error?: string };
      if (!res.ok || !data.ok || !data.session) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      setActiveSession(data.session);
      await refreshList();
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setRegenerating(false);
    }
  }, [activeSession, refreshList]);

  const discardDraft = useCallback(async () => {
    if (!activeSession) return false;
    setActionError(null);
    try {
      const res = await apiFetch(`${VOICE_BASE}/sessions/${encodeURIComponent(activeSession.id)}/draft/discard`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json()) as { ok?: boolean; session?: ChronicleVoiceSession; error?: string };
      if (!res.ok || !data.ok || !data.session) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      setActiveSession(data.session);
      await refreshList();
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    }
  }, [activeSession, refreshList]);

  return {
    meta,
    selectedMode,
    setSelectedMode,
    loadingList,
    listError,
    selectedId,
    setSelectedId,
    activeSession,
    loadingDetail,
    liveTranscript,
    liveToolCount,
    elapsedSec,
    muted,
    connecting,
    committing,
    regenerating,
    needsClassification,
    actionError,
    refreshList,
    startCall,
    toggleMute,
    endCall,
    commitDraft,
    regenerateDraft,
    discardDraft,
  };
}
