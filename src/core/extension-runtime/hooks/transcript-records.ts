/**
 * `registerTranscriptRecordAdapter`: how an extension reads a provider's
 * session record type into a typed transcript item.
 *
 * Merge rule: exclusive per `(provider, record type)`; two registrations of
 * one pair fail startup, in one extension or across two. The adapter runs in
 * the session reader, which catches its errors and shows the record in its
 * generic form, so no extension boundary or runtime event wraps it: a provider
 * that changes a record on every release would otherwise record one failure per
 * line read.
 */
import type { ApiPart, ExtensionScope } from '../extension-scope.js';

export function transcriptRecordAdaptersApi(scope: ExtensionScope): ApiPart<'registerTranscriptRecordAdapter'> {
  const { store } = scope;
  return {
    registerTranscriptRecordAdapter: (adapter) => {
      if (!adapter?.provider || typeof adapter.adapt !== 'function' || !Array.isArray(adapter.recordTypes)) {
        throw new Error(`Invalid transcript record adapter in ${scope.id}`);
      }
      if (adapter.recordTypes.length === 0)
        throw new Error(`Transcript record adapter in ${scope.id} has no record types`);
      const taken = new Set(
        store.transcriptRecordAdapters.flatMap((entry) =>
          entry.adapter.provider === adapter.provider ? entry.adapter.recordTypes : [],
        ),
      );
      for (const recordType of adapter.recordTypes) {
        if (!recordType) throw new Error(`Invalid transcript record type in ${scope.id}: empty`);
        if (taken.has(recordType)) {
          throw new Error(`Duplicate transcript record adapter: ${adapter.provider}/${recordType}`);
        }
        taken.add(recordType);
      }
      store.transcriptRecordAdapters.push({
        extensionId: scope.id,
        adapter: Object.freeze({ ...adapter, recordTypes: Object.freeze([...adapter.recordTypes]) }),
      });
    },
  };
}
