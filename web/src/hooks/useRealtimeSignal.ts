import { useEffect, useRef } from 'react';

interface RtSignalEvent {
  type: string;
  resume?: true;
}

interface SharedConn {
  es: EventSource | null;
  listeners: Set<(evt: RtSignalEvent) => void>;
}

const connections = new Map<string, SharedConn>();

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

function fanOut(conn: SharedConn, evt: RtSignalEvent): void {
  for (const l of [...conn.listeners]) {
    try {
      l(evt);
    } catch {}
  }
}

function open(endpoint: string, conn: SharedConn): void {
  const es = new EventSource(endpoint);
  es.onmessage = (e: MessageEvent) => {
    let evt: RtSignalEvent;
    try {
      const parsed = JSON.parse(e.data as string) as { type?: unknown };
      if (typeof parsed?.type !== 'string') return;
      evt = { type: parsed.type };
    } catch {
      return;
    }
    fanOut(conn, evt);
  };
  es.onerror = () => {};
  conn.es = es;
}

function onVisibilityChange(): void {
  for (const [endpoint, conn] of connections) {
    if (hidden()) {
      conn.es?.close();
      conn.es = null;
    } else if (!conn.es) {
      open(endpoint, conn);
      fanOut(conn, { type: '', resume: true });
    }
  }
}

function subscribeShared(endpoint: string, listener: (evt: RtSignalEvent) => void): () => void {
  let conn = connections.get(endpoint);
  if (!conn) {
    const created: SharedConn = { es: null, listeners: new Set() };
    if (!hidden()) open(endpoint, created);
    if (connections.size === 0) document.addEventListener('visibilitychange', onVisibilityChange);
    connections.set(endpoint, created);
    conn = created;
  }
  conn.listeners.add(listener);
  return () => {
    const current = connections.get(endpoint);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      current.es?.close();
      connections.delete(endpoint);
      if (connections.size === 0) document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}

export function subscribeRealtimeSignal(endpoint: string, types: readonly string[], onEvent: () => void): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const wanted = new Set(types);
  return subscribeShared(endpoint, (evt) => {
    if (evt.resume || wanted.has(evt.type)) onEvent();
  });
}

export function useRealtimeSignal(endpoint: string, types: readonly string[], onEvent: () => void): void {
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;
  const typeKey = [...types].join(',');

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const wanted = new Set(typeKey.split(',').filter(Boolean));
    const unsubscribe = subscribeShared(endpoint, (evt) => {
      if (evt.resume || wanted.has(evt.type)) cbRef.current();
    });
    return unsubscribe;
  }, [endpoint, typeKey]);
}
