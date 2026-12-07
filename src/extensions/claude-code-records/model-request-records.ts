import type {
  TranscriptAdapterSemantic,
  TranscriptRecordAdapter,
} from '../../shared/contracts/transcript-record-adapter.js';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function requireRecord(value: unknown, what: string): JsonRecord {
  const record = asRecord(value);
  if (!record) throw new Error(`${what} is not an object`);
  return record;
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function blockText(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block) => {
    const record = asRecord(block);
    return typeof record?.text === 'string' ? [record.text] : [];
  });
}

function readShape(record: JsonRecord): TranscriptAdapterSemantic {
  const shape = requireRecord(record.shape, 'shape');
  const systemText = typeof shape.system === 'string' ? shape.system : blockText(shape.system).join('\n\n');
  const toolNames = Array.isArray(shape.tools)
    ? shape.tools.flatMap((tool) => {
        const name = asRecord(tool)?.name;
        return typeof name === 'string' ? [name] : [];
      })
    : [];
  return {
    type: 'model_request_shape',
    shapeHash: stringOrNull(record.shapeHash),
    systemText,
    systemBytes: Buffer.byteLength(systemText, 'utf8'),
    toolNames,
    data: record,
  };
}

function contentBlockText(block: unknown): string {
  const record = asRecord(block);
  if (!record) return '';
  switch (record.type) {
    case 'text':
      return typeof record.text === 'string' ? record.text : '';
    case 'tool_use':
      return typeof record.name === 'string' ? `[tool_use ${record.name}]` : '[tool_use]';
    case 'tool_result':
      return record.is_error === true ? '[tool_result error]' : '[tool_result]';
    case 'thinking':
    case 'redacted_thinking':
      return '[thinking]';
    default:
      return `[${typeof record.type === 'string' ? record.type : 'block'}]`;
  }
}

function readMessage(record: JsonRecord): TranscriptAdapterSemantic {
  const message = requireRecord(record.message, 'message');
  const { content } = message;
  if (typeof content !== 'string' && !Array.isArray(content)) throw new Error('message content is not text or blocks');
  const text = typeof content === 'string' ? content : content.map(contentBlockText).filter(Boolean).join('\n\n');
  return {
    type: 'model_request_message',
    hash: stringOrNull(record.hash),
    role: stringOrNull(message.role),
    text,
    data: record,
  };
}

function readRequest(record: JsonRecord): TranscriptAdapterSemantic {
  if (!Array.isArray(record.tail)) throw new Error('request tail is not a list');
  const messageHashes = record.tail.filter((hash): hash is string => typeof hash === 'string');
  return {
    type: 'model_request',
    requestId: stringOrNull(record.id),
    model: stringOrNull(asRecord(record.params)?.model),
    shapeHash: stringOrNull(record.shapeHash),
    messageHashes,
    messageCount: messageHashes.length,
    keep: typeof record.keep === 'number' && Number.isFinite(record.keep) ? record.keep : null,
    data: record,
  };
}

const MESSAGE_CAP_CHARS = 500;

const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function readRetry(record: JsonRecord): TranscriptAdapterSemantic {
  const error = requireRecord(record.error, 'error');
  const message = stringOrNull(error.message);
  return {
    type: 'model_retry',
    status: numberOrNull(error.status),
    message: message === null ? null : message.slice(0, MESSAGE_CAP_CHARS),
    attempt: numberOrNull(record.retryAttempt),
    maxRetries: numberOrNull(record.maxRetries),
    retryInMs: numberOrNull(record.retryInMs),
    data: record,
  };
}

const READERS: Readonly<Record<string, (record: JsonRecord) => TranscriptAdapterSemantic>> = {
  'api-request-shape': readShape,
  'api-request-blob': readMessage,
  'api-request': readRequest,
  'system.api_error': readRetry,
};

export const claudeModelRequestAdapter: TranscriptRecordAdapter = Object.freeze({
  provider: 'claude',
  recordTypes: Object.freeze(Object.keys(READERS)),
  adapt(record: Readonly<JsonRecord>): TranscriptAdapterSemantic {
    const recordType =
      record.type === 'system' && typeof record.subtype === 'string' ? `system.${record.subtype}` : record.type;
    const read = typeof recordType === 'string' ? READERS[recordType] : undefined;
    if (!read) throw new Error('not a model request record');
    return read(record as JsonRecord);
  },
});
