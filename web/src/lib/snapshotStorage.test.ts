import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memorySnapshotBackend } from '../test/memorySnapshotBackend';
import {
  SNAPSHOT_MAX_AGE_MS,
  SNAPSHOT_MAX_BYTES,
  __setSnapshotBackendForTest,
  clearSnapshots,
  readSnapshot,
  setSnapshotOwner,
  writeSnapshot,
} from './snapshotStorage';

let backend: ReturnType<typeof memorySnapshotBackend>;

beforeEach(() => {
  backend = memorySnapshotBackend();
  __setSnapshotBackendForTest(backend);
});
afterEach(() => __setSnapshotBackendForTest(undefined));

describe('phone snapshot storage', () => {
  it('stores nothing and reads nothing while nobody is known to be signed in', async () => {
    expect(await writeSnapshot('/a', 1, { a: 1 })).toBe('no-owner');
    expect(await readSnapshot('/a', 1)).toBeNull();
    expect(backend.records.size).toBe(0);
  });

  it('round-trips a result with its save time', async () => {
    await setSnapshotOwner('passkey:alice');
    expect(await writeSnapshot('/a', 1, { a: 1 }, 1000)).toBe('stored');
    expect(await readSnapshot('/a', 1, 2000)).toEqual({ value: { a: 1 }, savedAt: 1000 });
  });

  it('is isolated by owner: another sign-in finds nothing and the old records are deleted', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/a', 1, { secret: 'alice' });
    await setSnapshotOwner('passkey:bob');
    expect(await readSnapshot('/a', 1)).toBeNull();
    expect([...backend.records.values()].some((r) => r.json.includes('alice'))).toBe(false);
  });

  it('is cleared on logout and stays unreadable afterwards', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/a', 1, { a: 1 });
    await clearSnapshots();
    expect(backend.records.size).toBe(0);
    expect(await readSnapshot('/a', 1)).toBeNull();
    expect(await writeSnapshot('/a', 1, { a: 2 })).toBe('no-owner');
  });

  it('remembers the owner across a cold start, from the database alone', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/a', 1, { a: 1 });
    __setSnapshotBackendForTest(backend);
    expect((await readSnapshot('/a', 1))?.value).toEqual({ a: 1 });
    expect(JSON.stringify(window.localStorage)).not.toContain('alice');
  });

  it('ignores a record of another data version', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/a', 1, { a: 1 });
    expect(await readSnapshot('/a', 2)).toBeNull();
  });

  it('does not store a result over the size limit', async () => {
    await setSnapshotOwner('passkey:alice');
    const big = { text: 'x'.repeat(SNAPSHOT_MAX_BYTES) };
    expect(await writeSnapshot('/big', 1, big)).toBe('too-large');
    expect(await readSnapshot('/big', 1)).toBeNull();
  });

  it('counts the size in UTF-8 bytes: the limit itself is stored, one byte more is not', async () => {
    await setSnapshotOwner('passkey:alice');
    const exact = 'x'.repeat(SNAPSHOT_MAX_BYTES - 2);
    expect(await writeSnapshot('/exact', 1, exact)).toBe('stored');
    expect(await writeSnapshot('/over', 1, `${exact}x`)).toBe('too-large');
    const euros = '\u20ac'.repeat((SNAPSHOT_MAX_BYTES - 2) / 3 - 1);
    expect(await writeSnapshot('/euro-exact', 1, `${euros}\u20ac`)).toBe('stored');
    expect(await writeSnapshot('/euro-over', 1, `${euros}\u20ac\u20ac`)).toBe('too-large');
  });

  it('keeps a record exactly 7 days old and ignores one a millisecond older', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/a', 1, { a: 1 }, 1000);
    expect((await readSnapshot('/a', 1, 1000 + SNAPSHOT_MAX_AGE_MS))?.value).toEqual({ a: 1 });
    expect(await readSnapshot('/a', 1, 1000 + SNAPSHOT_MAX_AGE_MS + 1)).toBeNull();
  });

  it('ignores and deletes an expired record', async () => {
    await setSnapshotOwner('passkey:alice');
    await writeSnapshot('/a', 1, { a: 1 }, 1000);
    expect(await readSnapshot('/a', 1, 1000 + SNAPSHOT_MAX_AGE_MS + 1)).toBeNull();
    expect([...backend.records.keys()].some((id) => id.includes('/a'))).toBe(false);
  });

  it('works without IndexedDB: nothing is stored and nothing throws', async () => {
    __setSnapshotBackendForTest(null);
    await setSnapshotOwner('passkey:alice');
    expect(await writeSnapshot('/a', 1, { a: 1 })).toBe('no-owner');
    expect(await readSnapshot('/a', 1)).toBeNull();
    await expect(clearSnapshots()).resolves.toBeUndefined();
  });

  it('survives a failing database', async () => {
    const failing = {
      get: async () => Promise.reject(new Error('boom')),
      getForOwner: async () => Promise.reject(new Error('boom')),
      putIfOwner: async () => Promise.reject(new Error('boom')),
      delete: async () => Promise.reject(new Error('boom')),
      switchOwner: async () => Promise.reject(new Error('boom')),
    };
    __setSnapshotBackendForTest(failing);
    await expect(setSnapshotOwner('passkey:alice')).resolves.toBeUndefined();
    expect(await writeSnapshot('/a', 1, { a: 1 })).toBe('failed');
    expect(await readSnapshot('/a', 1)).toBeNull();
  });
});

describe('several pages of one browser', () => {
  async function openPage() {
    vi.resetModules();
    const page = await import('./snapshotStorage');
    page.__setSnapshotBackendForTest(backend);
    return page;
  }

  it('a page that outlives a sign-in as someone else cannot write, and nothing it wrote is readable by the new owner', async () => {
    const stale = await openPage();
    await stale.setSnapshotOwner('passkey:alice');
    const current = await openPage();
    await current.setSnapshotOwner('passkey:bob');
    expect(await stale.writeSnapshot('/a', 1, { secret: 'alice' })).toBe('no-owner');
    expect([...backend.records.values()].some((r) => r.json.includes('alice'))).toBe(false);
    expect(await current.readSnapshot('/a', 1)).toBeNull();
  });

  it('a page that outlives a logout leaves no record in the database', async () => {
    const stale = await openPage();
    await stale.setSnapshotOwner('passkey:alice');
    expect(await stale.writeSnapshot('/a', 1, { a: 1 })).toBe('stored');
    const loggingOut = await openPage();
    await loggingOut.clearSnapshots();
    expect(await stale.writeSnapshot('/a', 1, { a: 2 })).toBe('no-owner');
    expect(await stale.writeSnapshot('/b', 1, { b: 1 })).toBe('no-owner');
    expect(backend.records.size).toBe(0);
  });

  it('a logout on a page that holds no owner still empties the database another page filled', async () => {
    const stale = await openPage();
    expect(await stale.getSnapshotOwner()).toBeNull();
    const current = await openPage();
    await current.setSnapshotOwner('passkey:bob');
    expect(await current.writeSnapshot('/a', 1, { b: 1 })).toBe('stored');
    await stale.clearSnapshots();
    expect(backend.records.size).toBe(0);
    expect(await current.readSnapshot('/a', 1)).toBeNull();
  });

  it('a write racing a logout, started first, is removed or refused: the database ends empty', async () => {
    const stale = await openPage();
    await stale.setSnapshotOwner('passkey:alice');
    const loggingOut = await openPage();
    const writes = Promise.all([stale.writeSnapshot('/a', 1, { a: 1 }), stale.writeSnapshot('/b', 1, { b: 1 })]);
    await loggingOut.clearSnapshots();
    await writes;
    expect(backend.records.size).toBe(0);
  });

  it('a stale page reads nothing for its old owner', async () => {
    const stale = await openPage();
    await stale.setSnapshotOwner('passkey:alice');
    await stale.writeSnapshot('/a', 1, { a: 1 });
    const other = await openPage();
    await other.setSnapshotOwner('passkey:bob');
    expect(await stale.readSnapshot('/a', 1)).toBeNull();
  });

  it('tells other pages, without the identity, and they drop what they show and stop writing', async () => {
    if (typeof BroadcastChannel === 'undefined') return;
    const stale = await openPage();
    const heard = vi.fn();
    stale.onSnapshotOwnerChange(heard);
    await stale.setSnapshotOwner('passkey:alice');
    heard.mockClear();
    const messages: unknown[] = [];
    const spy = new BroadcastChannel('pinejay-snapshot-owner');
    spy.onmessage = (event) => messages.push(event.data);
    const current = await openPage();
    await current.setSnapshotOwner('passkey:bob');
    await vi.waitFor(() => expect(heard).toHaveBeenCalledWith(null));
    expect(JSON.stringify(messages)).not.toContain('bob');
    expect(JSON.stringify(messages)).not.toContain('alice');
    expect(await stale.getSnapshotOwner()).toBeNull();
    spy.close();
  });
});
