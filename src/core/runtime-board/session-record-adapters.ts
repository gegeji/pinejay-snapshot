import type {
  TranscriptAdapterSemantic,
  TranscriptRecordAdapter,
} from '../../shared/contracts/transcript-record-adapter.js';

export interface RegisteredSessionRecordAdapter {
  readonly extensionId: string;
  readonly adapter: TranscriptRecordAdapter;
}

let registered: ReadonlyMap<string, TranscriptRecordAdapter> = new Map();

const key = (provider: string, recordType: string): string => `${provider}\u0000${recordType}`;

export function installSessionRecordAdapters(entries: readonly RegisteredSessionRecordAdapter[]): void {
  registered = new Map(
    entries.flatMap(({ adapter }) =>
      adapter.recordTypes.map((type) => [key(adapter.provider, type), adapter] as const),
    ),
  );
}

/**
 * The registered adapter's reading of a record, or null when none is
 * registered for the type or the adapter fails: the caller then keeps the
 * generic display.
 */
export function adaptSessionRecord(
  provider: string,
  recordType: string,
  record: Readonly<Record<string, unknown>>,
): TranscriptAdapterSemantic | null {
  const adapter = registered.get(key(provider, recordType));
  if (!adapter) return null;
  try {
    const semantic = adapter.adapt(record);
    return semantic && typeof semantic === 'object' && typeof semantic.type === 'string' ? semantic : null;
  } catch {
    return null;
  }
}
