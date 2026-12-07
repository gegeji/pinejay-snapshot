export const SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;
export const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const DB_NAME = 'pinejay-snapshots';
const STORE = 'queries';

export interface SnapshotRecord {
  id: string;
  owner: string;
  savedAt: number;
  json: string;
}

export interface SnapshotBackend {
  get(id: string): Promise<SnapshotRecord | undefined>;
  getForOwner(id: string, owner: string): Promise<SnapshotRecord | undefined>;
  putIfOwner(record: SnapshotRecord): Promise<boolean>;
  delete(id: string): Promise<void>;
  switchOwner(owner: string | null): Promise<void>;
}

const OWNER_MARKER_ID = 'owner';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function createIndexedDbBackend(): SnapshotBackend | null {
  if (typeof indexedDB === 'undefined') return null;
  let opened: Promise<IDBDatabase> | null = null;
  const open = () => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('snapshot database blocked'));
    });
    opened.catch(() => {
      opened = null;
    });
    return opened;
  };
  return {
    async get(id) {
      const db = await open();
      return (await request(db.transaction(STORE, 'readonly').objectStore(STORE).get(id))) as
        SnapshotRecord | undefined;
    },
    async getForOwner(id, owner) {
      const db = await open();
      const tx = db.transaction(STORE, 'readonly');
      const store = tx.objectStore(STORE);
      const marker = request(store.get(OWNER_MARKER_ID));
      const record = request(store.get(id));
      const [markerRecord, found] = (await Promise.all([marker, record])) as [
        SnapshotRecord | undefined,
        SnapshotRecord | undefined,
      ];
      return markerRecord?.owner === owner && found?.owner === owner ? found : undefined;
    },
    async putIfOwner(record) {
      const db = await open();
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      let written = false;
      const markerRequest = store.get(OWNER_MARKER_ID);
      markerRequest.onsuccess = () => {
        if ((markerRequest.result as SnapshotRecord | undefined)?.owner !== record.owner) return;
        store.put(record);
        written = true;
      };
      await transactionDone(tx);
      return written;
    },
    async delete(id) {
      const db = await open();
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      await transactionDone(tx);
    },
    async switchOwner(owner) {
      const db = await open();
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const cursorRequest = store.openCursor();
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) {
          if (owner !== null) store.put({ id: OWNER_MARKER_ID, owner, savedAt: Date.now(), json: '' });
          return;
        }
        if ((cursor.value as SnapshotRecord).owner !== owner) cursor.delete();
        cursor.continue();
      };
      await transactionDone(tx);
    },
  };
}

let backend: SnapshotBackend | null | undefined;
function currentBackend(): SnapshotBackend | null {
  if (backend === undefined) {
    try {
      backend = createIndexedDbBackend();
    } catch {
      backend = null;
    }
  }
  return backend;
}

let ownerState: Promise<string | null> | undefined;

function loadOwner(): Promise<string | null> {
  ownerState ??= (async () => {
    try {
      const record = await currentBackend()?.get(OWNER_MARKER_ID);
      return record?.owner ?? null;
    } catch {
      return null;
    }
  })();
  return ownerState;
}

export function __setSnapshotBackendForTest(next: SnapshotBackend | null | undefined): void {
  backend = next;
  ownerState = undefined;
}

export function getSnapshotOwner(): Promise<string | null> {
  return loadOwner();
}

const ownerListeners = new Set<(next: string | null) => void>();

export function onSnapshotOwnerChange(listener: (next: string | null) => void): () => void {
  ownerListeners.add(listener);
  return () => void ownerListeners.delete(listener);
}

function changeOwner(next: string | null): Promise<string | null> {
  const run = async (previous: string | null): Promise<string | null> => {
    if (previous === next && next !== null) return next;
    try {
      await currentBackend()?.switchOwner(next);
    } catch {}
    announceOwnerChange();
    for (const listener of [...ownerListeners]) listener(next);
    return next;
  };
  ownerState = loadOwner().then(run);
  return ownerState;
}

const CHANNEL_NAME = 'pinejay-snapshot-owner';
let channel: BroadcastChannel | null | undefined;

function ownerChannel(): BroadcastChannel | null {
  if (channel === undefined) {
    try {
      channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL_NAME);
      channel?.addEventListener('message', () => void onOwnerAnnounced());
    } catch {
      channel = null;
    }
  }
  return channel;
}

function announceOwnerChange(): void {
  try {
    ownerChannel()?.postMessage('owner-changed');
  } catch {}
}

async function onOwnerAnnounced(): Promise<void> {
  const held = await loadOwner();
  const stored = await currentBackend()
    ?.get(OWNER_MARKER_ID)
    .then((record) => record?.owner ?? null)
    .catch(() => null);
  if ((stored ?? null) === held || (await loadOwner()) !== held) return;
  ownerState = Promise.resolve(null);
  for (const listener of [...ownerListeners]) listener(null);
}

ownerChannel();

export function setSnapshotOwner(next: string | null): Promise<void> {
  return changeOwner(next).then(() => undefined);
}

export function clearSnapshots(): Promise<void> {
  return changeOwner(null).then(() => undefined);
}

function recordId(forOwner: string, version: number, key: string): string {
  return `${forOwner}\n${version}\n${key}`;
}

export interface StoredSnapshot {
  value: unknown;
  savedAt: number;
}

export async function readSnapshot(key: string, version: number, now = Date.now()): Promise<StoredSnapshot | null> {
  const forOwner = await loadOwner();
  const store = currentBackend();
  if (forOwner === null || !store) return null;
  try {
    const id = recordId(forOwner, version, key);
    const record = await store.getForOwner(id, forOwner);
    if (!record) return null;
    if (now - record.savedAt > SNAPSHOT_MAX_AGE_MS) {
      void store.delete(id).catch(() => {});
      return null;
    }
    if ((await loadOwner()) !== forOwner) return null;
    return { value: JSON.parse(record.json) as unknown, savedAt: record.savedAt };
  } catch {
    return null;
  }
}

export type WriteOutcome = 'stored' | 'too-large' | 'no-owner' | 'failed';

const encoder = new TextEncoder();

function exceedsSizeLimit(text: string): boolean {
  if (text.length > SNAPSHOT_MAX_BYTES) return true;
  if (text.length * 3 <= SNAPSHOT_MAX_BYTES) return false;
  return encoder.encode(text).length > SNAPSHOT_MAX_BYTES;
}

export async function writeSnapshot(
  key: string,
  version: number,
  value: unknown,
  savedAt = Date.now(),
): Promise<WriteOutcome> {
  const forOwner = await loadOwner();
  const store = currentBackend();
  if (forOwner === null || !store) return 'no-owner';
  try {
    const json = JSON.stringify(value);
    if (json === undefined || exceedsSizeLimit(json)) return 'too-large';
    const written = await store.putIfOwner({ id: recordId(forOwner, version, key), owner: forOwner, savedAt, json });
    return written ? 'stored' : 'no-owner';
  } catch {
    return 'failed';
  }
}
