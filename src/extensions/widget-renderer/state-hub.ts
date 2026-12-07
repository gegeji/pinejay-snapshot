export interface WidgetStatePush {
  state: unknown;
  version: number;
}
type Subscriber = (push: WidgetStatePush) => void;

const subscribers = new Map<string, Set<Subscriber>>();

export function subscribeWidgetState(id: string, cb: Subscriber): () => void {
  let set = subscribers.get(id);
  if (!set) {
    set = new Set();
    subscribers.set(id, set);
  }
  set.add(cb);
  return () => {
    const s = subscribers.get(id);
    if (!s) return;
    s.delete(cb);
    if (s.size === 0) subscribers.delete(id);
  };
}

export function publishWidgetState(id: string, push: WidgetStatePush): void {
  const set = subscribers.get(id);
  if (!set) return;
  for (const cb of set) {
    try {
      cb(push);
    } catch {}
  }
}

export function subscriberCountForTests(id: string): number {
  return subscribers.get(id)?.size ?? 0;
}
