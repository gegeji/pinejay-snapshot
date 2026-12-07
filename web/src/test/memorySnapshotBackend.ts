import type { SnapshotBackend, SnapshotRecord } from '../lib/snapshotStorage';

export function memorySnapshotBackend(): SnapshotBackend & { records: Map<string, SnapshotRecord> } {
  const records = new Map<string, SnapshotRecord>();
  return {
    records,
    async get(id) {
      return records.get(id);
    },
    async getForOwner(id, owner) {
      const record = records.get(id);
      return records.get('owner')?.owner === owner && record?.owner === owner ? record : undefined;
    },
    async putIfOwner(record) {
      if (records.get('owner')?.owner !== record.owner) return false;
      records.set(record.id, record);
      return true;
    },
    async delete(id) {
      records.delete(id);
    },
    async switchOwner(owner) {
      for (const [id, record] of [...records]) if (record.owner !== owner) records.delete(id);
      if (owner !== null) records.set('owner', { id: 'owner', owner, savedAt: Date.now(), json: '' });
    },
  };
}
