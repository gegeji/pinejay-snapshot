import type { ModelRequestSemantic } from './shared/session-detail-wire.js';

/**
 * Reads one kind of provider session record into a typed transcript item.
 *
 * The core parser projects the records it knows and shows every other record
 * as an `unknown` item with its data. An adapter is how an extension teaches
 * the parser a record type a provider added, without the core naming it. The
 * parser calls `adapt` only for a record of a registered `(provider, type)`
 * pair; when `adapt` throws, or no adapter is registered, the record keeps the
 * generic display and nothing is lost.
 */
export interface TranscriptRecordAdapter {
  readonly provider: string;
  readonly recordTypes: readonly string[];
  adapt(record: Readonly<Record<string, unknown>>): TranscriptAdapterSemantic;
}

export type TranscriptAdapterSemantic = ModelRequestSemantic;
