export interface OutboxEntry {
  id: string;
  channel: string | null;
  threadId: string | null;
  contentExcerpt: string;
}

export interface OutboxArtifact {
  type: 'message_sent';
  target: string;
  detail: string;
}

export interface OutboxBaseline {
  record(entry: OutboxEntry): void;
  collect(committed?: OutboxEntry[]): OutboxEntry[];
  toArtifacts(committed?: OutboxEntry[]): OutboxArtifact[];
}

export function makeOutboxBaseline(): OutboxBaseline {
  const entries: OutboxEntry[] = [];

  return {
    record(entry) {
      entries.push(entry);
    },
    collect(committed = []) {
      const byId = new Map<string, OutboxEntry>();
      for (const entry of [...entries, ...committed]) byId.set(entry.id, entry);
      return [...byId.values()];
    },
    toArtifacts(committed = []) {
      const grouped = new Map<string, OutboxEntry[]>();
      for (const e of this.collect(committed)) {
        const target = e.channel ? `${e.channel}:${e.threadId ?? '(no-thread)'}` : '(internal)';
        const list = grouped.get(target) ?? [];
        list.push(e);
        grouped.set(target, list);
      }
      const artifacts: OutboxArtifact[] = [];
      for (const [target, list] of grouped.entries()) {
        const excerpts = list
          .slice(0, 3)
          .map((x) => x.contentExcerpt)
          .join('; ');
        artifacts.push({
          type: 'message_sent',
          target,
          detail: `${list.length} message${list.length === 1 ? '' : 's'}: ${excerpts}`,
        });
      }
      return artifacts;
    },
  };
}
