import type { ReactNode } from 'react';

import { useRuntimeFormat } from '../../hooks/useRuntimeFormat';
import { useSemanticProjection } from '../../hooks/useSemanticProjection';
import { renderDefaultMessage, useMessage } from '../../i18n';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
type MessageRenderer = ReturnType<typeof useMessage>;
type Projection = ReturnType<typeof useSemanticProjection>;
type RuntimeFormat = ReturnType<typeof useRuntimeFormat>;
import type { SemanticValue } from '../../lib/semantic-projection';
import type { EventView } from '../../types-events';
import { SemanticDiffView, SemanticValueView } from './SemanticValueView';

interface DetailItem {
  label: string;
  fieldKey?: string;
  rawLabel?: boolean;
  value: ReactNode;
  semantic?: SemanticValue;
  tone?: 'warn' | 'error';
}

function formatDuration(ms: number | undefined | null, m: MessageRenderer): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return m(message('semanticCopy.milliseconds', { value: String(ms) }));
  if (ms < 60_000) return m(message('semanticCopy.seconds', { value: (ms / 1000).toFixed(1) }));
  if (ms < 3_600_000) return m(message('semanticCopy.minutes', { value: (ms / 60_000).toFixed(1) }));
  return m(message('semanticCopy.hours', { value: (ms / 3_600_000).toFixed(2) }));
}

const DETAIL_LABELS: Record<string, MessageRef> = {
  reason: message('eventField.reason', {}),
  age: message('eventField.age', {}),
  ceiling: message('eventField.ceiling', {}),
  tolerance: message('eventField.tolerance', {}),
  overage: message('eventField.overage', {}),
  incarnation: message('eventField.incarnation', {}),
  messageId: message('eventField.messageId', {}),
  'exit code': message('eventField.exitCode', {}),
  signal: message('eventField.signal', {}),
  duration: message('eventField.duration', {}),
  'last seen': message('eventField.lastSeen', {}),
  'stale for': message('eventField.staleFor', {}),
  threshold: message('eventField.threshold', {}),
  image: message('eventField.image', {}),
  args: message('eventField.args', {}),
  mounts: message('eventField.mounts', {}),
  attempts: message('eventField.attempts', {}),
  'next attempt': message('eventField.nextAttempt', {}),
  'error class': message('eventField.errorClass', {}),
  channel: message('eventField.channel', {}),
  'throw site': message('eventField.throwSite', {}),
  classification: message('eventField.classification', {}),
  model: message('eventField.model', {}),
  'request id': message('eventField.requestId', {}),
  'retry after': message('eventField.retryAfter', {}),
  message: message('eventField.message', {}),
  tool: message('eventField.tool', {}),
  'stack top': message('eventField.stackTop', {}),
  'args (redacted)': message('eventField.argsRedacted', {}),
  'failure mode': message('eventField.failureMode', {}),
  'error code': message('eventField.errorCode', {}),
  'validation errors': message('eventField.validationErrors', {}),
  tries: message('eventField.tries', {}),
  recurrence: message('eventField.recurrence', {}),
  error: message('eventField.error', {}),
  'claim age': message('eventField.claimAge', {}),
  'next at': message('eventField.nextAt', {}),
  'requested path': message('eventField.requestedPath', {}),
  'container path': message('eventField.containerPath', {}),
  approval: message('eventField.approval', {}),
  clicker: message('eventField.clicker', {}),
  'expected approver': message('eventField.expectedApprover', {}),
  'original kind': message('eventField.originalKind', {}),
  source: message('eventField.source', {}),
  op: message('eventField.op', {}),
  'messaging group': message('eventField.messagingGroup', {}),
  'platform id': message('eventField.platformId', {}),
  'thread id': message('eventField.threadId', {}),
  aggregated: message('eventField.aggregated', {}),
  count: message('eventField.count', {}),
  window: message('eventField.window', {}),
  latency: message('eventField.latency', {}),
  status: message('eventField.status', {}),
  summary: message('eventField.summary', {}),
  artifacts: message('eventField.artifacts', {}),
  _oomSuspected: message('eventField.OomSuspected', {}),
  _unmapped: message('eventField.Unmapped', {}),
};

function detailLabel(label: string, m: MessageRenderer = renderDefaultMessage): string {
  return Object.hasOwn(DETAIL_LABELS, label) ? m(DETAIL_LABELS[label]) : label;
}

const CHANGE_PAIRS = [
  ['old', 'new'],
  ['before', 'after'],
  ['previous', 'current'],
  ['old_values', 'new_values'],
] as const;

function genericItems(detail: Record<string, unknown>, projection: Projection): DetailItem[] {
  const out: DetailItem[] = [];
  const pairedFields = CHANGE_PAIRS.flat();
  const hasChangePair = pairedFields.some((key) => Object.hasOwn(detail, key));
  for (const [key, value] of Object.entries(detail)) {
    if (key === 'kind') continue;
    if (hasChangePair && pairedFields.includes(key as (typeof pairedFields)[number])) continue;
    out.push({
      label: key,
      fieldKey: key,
      rawLabel: true,
      value: '',
      semantic: projection.project(value, { path: [key], rawFieldNames: true }),
    });
  }
  return out;
}

const CONSUMED_FIELDS: Record<string, string[]> = {
  'container.killed': ['reason', 'ageMs', 'ceilingMs', 'toleranceMs', 'incarnationId', 'messageId'],
  'container.exited': ['code', 'signal', 'durationMs', 'incarnationId', 'reason', 'oomSuspected'],
  'container.heartbeat-stale': ['lastSeenAt', 'staleForMs', 'thresholdMs', 'incarnationId'],
  'container.spawned': ['incarnationId', 'image', 'argsHead', 'mountCount'],
  'delivery.retry-scheduled': ['messageId', 'attempts', 'nextAttemptAt', 'errorClass', 'channelType', 'throwSite'],
  'delivery.permanent-cancelled': ['messageId', 'reason', 'errorClass', 'throwSite'],
  'delivery.delivered': ['messageId', 'channelType', 'latencyMs', 'attempts'],
  'routing.dropped': ['reason', 'channelType', 'messagingGroupId', 'platformId', 'threadId'],
  'routing.adapter-failed': ['channelType', 'op', 'threadId'],
  'routing.access-gate-failed': ['gate', 'failureClass', 'error'],
  'agent.sdk-error': ['classification', 'model', 'requestId', 'retryAfterMs', 'rawMessage'],
  'agent.mcp-tool-error': [
    'tool',
    'argsRedacted',
    'exceptionMessage',
    'stackTop',
    'durationMs',
    'failureMode',
    'errorCode',
    'validationErrors',
  ],
  'schedule.task-failed-after-max-retries': ['messageId', 'tries', 'reason'],
  'schedule.task-reset-with-backoff': ['messageId', 'claimAgeMs', 'nextAt'],
  'schedule.recurrence-compute-failed': ['messageId', 'recurrence', 'error'],
  'security.mount-denied': ['reason', 'requestedPath', 'containerPath'],
  'security.unauthorized-clicker': ['approvalId', 'clickerId', 'expectedApprover'],
  'observability.event-write-failed': ['originalKind', 'error', 'aggregated', 'count', 'windowStart', 'windowEnd'],
  'observability.snapshot-parse-error': ['source', 'error'],
};

const DETAIL_FIELD_ALIASES: Record<string, string> = {
  ageMs: 'age',
  ceilingMs: 'ceiling',
  toleranceMs: 'tolerance',
  incarnationId: 'incarnation',
  code: 'exit code',
  durationMs: 'duration',
  lastSeenAt: 'last seen',
  staleForMs: 'stale for',
  thresholdMs: 'threshold',
  argsHead: 'args',
  mountCount: 'mounts',
  nextAttemptAt: 'next attempt',
  errorClass: 'error class',
  channelType: 'channel',
  throwSite: 'throw site',
  requestId: 'request id',
  retryAfterMs: 'retry after',
  latencyMs: 'latency',
  nextAt: 'next at',
  rawMessage: 'message',
  argsRedacted: 'args (redacted)',
  exceptionMessage: 'message',
  stackTop: 'stack top',
  failureMode: 'failure mode',
  errorCode: 'error code',
  validationErrors: 'validation errors',
  claimAgeMs: 'claim age',
  approvalId: 'approval',
  clickerId: 'clicker',
  requestedPath: 'requested path',
  containerPath: 'container path',
  expectedApprover: 'expected approver',
  originalKind: 'original kind',
  messagingGroupId: 'messaging group',
  platformId: 'platform id',
  threadId: 'thread id',
  oomSuspected: '_oomSuspected',
};

const NUMERIC_DETAIL_FIELDS = new Set([
  'ageMs',
  'ceilingMs',
  'toleranceMs',
  'code',
  'durationMs',
  'staleForMs',
  'thresholdMs',
  'mountCount',
  'attempts',
  'latencyMs',
  'retryAfterMs',
  'tries',
  'claimAgeMs',
]);

function consumedValueWasRepresented(key: string, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (NUMERIC_DETAIL_FIELDS.has(key)) return typeof value === 'number' && Number.isFinite(value);
  if (key === 'validationErrors' || key === 'containerValidationErrors') return Array.isArray(value);
  return true;
}

function appendUnconsumed(event: EventView, items: DetailItem[], projection: Projection): DetailItem[] {
  const consumed = CONSUMED_FIELDS[event.kind];
  if (!consumed) return items;
  const withExplicitEmpty = [...items];
  for (const key of consumed) {
    const value = event.detail[key];
    if (value !== null && value !== undefined) continue;
    const alias = DETAIL_FIELD_ALIASES[key] ?? key;
    const renderedIndex = withExplicitEmpty.findIndex((item) => item.fieldKey === key || item.label === alias);
    if (renderedIndex < 0 && !Object.hasOwn(event.detail, key)) continue;
    const semanticItem: DetailItem = {
      label: alias,
      fieldKey: key,
      value: '',
      semantic: projection.project(value, { path: [key] }),
    };
    if (renderedIndex >= 0) withExplicitEmpty[renderedIndex] = semanticItem;
    else withExplicitEmpty.push(semanticItem);
  }
  const remainder = Object.fromEntries(
    Object.entries(event.detail).filter(
      ([key, value]) => key !== 'kind' && (!consumed.includes(key) || !consumedValueWasRepresented(key, value)),
    ),
  );
  return Object.keys(remainder).length
    ? [
        ...withExplicitEmpty,
        {
          label: '_unmapped',
          value: '',
          semantic: projection.project(remainder, { rawFieldNames: true }),
        },
      ]
    : withExplicitEmpty;
}

function isKuzuMemoryPoolFailure(detail: Record<string, unknown>): boolean {
  const message = typeof detail.exceptionMessage === 'string' ? detail.exceptionMessage : '';
  return (
    /kuzu error/i.test(message) &&
    /Buffer manager exception|buffer pool is full|Unable to allocate memory/i.test(message)
  );
}

function mcpExceptionDisplay(detail: Record<string, unknown>, m: MessageRenderer): string {
  if (isKuzuMemoryPoolFailure(detail)) {
    return m(message('eventDetail.kuzuMemoryFull', {}));
  }
  return String(detail.exceptionMessage ?? '—');
}

function snapshotSource(value: unknown, m: MessageRenderer): ReactNode {
  const labels: Record<string, MessageRef> = {
    inbound: message('semanticCopy.inbound', {}),
    outbound: message('semanticCopy.outbound', {}),
    heartbeat: message('semanticCopy.heartbeat', {}),
  };
  return typeof value === 'string' && Object.hasOwn(labels, value) ? (
    <span title={value} data-protocol-value={value}>
      {m(labels[value])}
    </span>
  ) : (
    String(value ?? '—')
  );
}

function buildItems(event: EventView, m: MessageRenderer, projection: Projection, format: RuntimeFormat): DetailItem[] {
  const d = event.detail as Record<string, unknown>;
  const formatMs = (ms: number | undefined | null) => formatDuration(ms, m);
  const num = (k: string) => (typeof d[k] === 'number' ? (d[k] as number) : null);
  switch (event.kind) {
    case 'container.killed': {
      const age = num('ageMs');
      const ceiling = num('ceilingMs');
      const tolerance = num('toleranceMs');
      const budget = (ceiling ?? 0) + (tolerance ?? 0);
      const overage = age !== null && ceiling !== null ? age - budget : null;
      return [
        { label: 'reason', value: String(d.reason ?? '—'), tone: d.reason === 'absolute-ceiling' ? 'warn' : undefined },
        { label: 'age', value: formatMs(age) },
        { label: 'ceiling', value: formatMs(ceiling) },
        ...(tolerance !== null ? [{ label: 'tolerance', value: formatMs(tolerance) }] : []),
        ...(overage !== null && overage > 0
          ? [{ label: 'overage', value: `+${formatMs(overage)}`, tone: 'error' as const }]
          : []),
        { label: 'incarnation', value: String(d.incarnationId ?? '—') },
        ...(d.messageId ? [{ label: 'messageId', value: String(d.messageId) }] : []),
      ];
    }
    case 'container.exited': {
      const code = num('code');
      const exitTone: DetailItem['tone'] | undefined = code !== null && code !== 0 ? 'warn' : undefined;
      return [
        { label: 'exit code', value: code !== null ? String(code) : '—', tone: exitTone },
        ...(d.signal ? [{ label: 'signal', value: String(d.signal), tone: 'warn' as const }] : []),
        { label: 'duration', value: formatMs(num('durationMs')) },
        { label: 'incarnation', value: String(d.incarnationId ?? '—') },
        ...(Object.hasOwn(d, 'reason')
          ? [{ label: 'reason', value: String(d.reason ?? m(message('semanticCopy.null', {}))) }]
          : []),
        ...(Object.hasOwn(d, 'oomSuspected')
          ? [
              {
                label: '_oomSuspected',
                value:
                  d.oomSuspected === true
                    ? m(message('semanticCopy.yes', {}))
                    : d.oomSuspected === false
                      ? m(message('semanticCopy.no', {}))
                      : m(message('semanticCopy.null', {})),
              },
            ]
          : []),
      ];
    }
    case 'container.heartbeat-stale': {
      const stale = num('staleForMs');
      const threshold = num('thresholdMs');
      const overTone: DetailItem['tone'] | undefined =
        stale !== null && threshold !== null && stale > threshold * 2 ? 'error' : 'warn';
      return [
        { label: 'last seen', value: format.absolute(typeof d.lastSeenAt === 'string' ? d.lastSeenAt : null) },
        { label: 'stale for', value: formatMs(stale), tone: overTone },
        { label: 'threshold', value: formatMs(threshold) },
        ...(d.incarnationId ? [{ label: 'incarnation', value: String(d.incarnationId) }] : []),
      ];
    }
    case 'container.spawned':
      return [
        { label: 'incarnation', value: String(d.incarnationId ?? '—') },
        { label: 'image', value: String(d.image ?? '—') },
        { label: 'args', value: String(d.argsHead ?? '—') },
        { label: 'mounts', value: String(d.mountCount ?? '—') },
      ];

    case 'delivery.retry-scheduled':
      return [
        { label: 'messageId', value: String(d.messageId ?? '—') },
        { label: 'attempts', value: String(d.attempts ?? '—'), tone: 'warn' },
        {
          label: 'next attempt',
          value: format.absolute(typeof d.nextAttemptAt === 'string' ? d.nextAttemptAt : null),
        },
        { label: 'error class', value: String(d.errorClass ?? '—') },
        ...(d.channelType ? [{ label: 'channel', value: String(d.channelType) }] : []),
        { label: 'throw site', value: String(d.throwSite ?? '—') },
      ];
    case 'delivery.permanent-cancelled':
      return [
        { label: 'messageId', value: String(d.messageId ?? '—') },
        { label: 'reason', value: String(d.reason ?? '—'), tone: 'error' },
        { label: 'error class', value: String(d.errorClass ?? '—') },
        { label: 'throw site', value: String(d.throwSite ?? '—') },
      ];
    case 'delivery.delivered':
      return [
        { label: 'messageId', value: String(d.messageId ?? '—') },
        { label: 'channel', value: String(d.channelType ?? '—') },
        { label: 'latency', value: formatMs(num('latencyMs')) },
        { label: 'attempts', value: String(d.attempts ?? '—') },
      ];

    case 'routing.dropped':
      return [
        { label: 'reason', value: String(d.reason ?? '—'), tone: 'warn' },
        { label: 'channel', value: String(d.channelType ?? '—') },
        { label: 'messaging group', value: String(d.messagingGroupId ?? '—') },
        ...(d.platformId ? [{ label: 'platform id', value: String(d.platformId) }] : []),
        ...(d.threadId ? [{ label: 'thread id', value: String(d.threadId) }] : []),
      ];
    case 'routing.adapter-failed':
      return [
        { label: 'channel', value: String(d.channelType ?? '—'), tone: 'error' },
        { label: 'op', value: String(d.op ?? '—') },
        ...(d.threadId ? [{ label: 'thread id', value: String(d.threadId) }] : []),
      ];

    case 'agent.sdk-error':
      return [
        { label: 'classification', value: String(d.classification ?? '—'), tone: 'error' },
        ...(d.model ? [{ label: 'model', value: String(d.model) }] : []),
        ...(d.requestId ? [{ label: 'request id', value: String(d.requestId) }] : []),
        ...(typeof d.retryAfterMs === 'number'
          ? [{ label: 'retry after', value: formatMs(d.retryAfterMs), tone: 'warn' as const }]
          : []),
        { label: 'message', value: String(d.rawMessage ?? '—') },
      ];
    case 'agent.mcp-tool-error':
      return [
        { label: 'tool', value: String(d.tool ?? '—'), tone: 'error' },
        { label: 'message', value: mcpExceptionDisplay(d, m) },
        ...(typeof d.stackTop === 'string' && d.stackTop.trim() ? [{ label: 'stack top', value: d.stackTop }] : []),
        { label: 'duration', value: formatMs(num('durationMs')) },
        ...(d.failureMode ? [{ label: 'failure mode', value: String(d.failureMode) }] : []),
        ...(d.errorCode ? [{ label: 'error code', value: String(d.errorCode), tone: 'error' as const }] : []),
        ...(Object.hasOwn(d, 'argsRedacted')
          ? [
              {
                label: 'args (redacted)',
                value: '',
                semantic: projection.project(d.argsRedacted, { path: ['argsRedacted'], rawFieldNames: true }),
              },
            ]
          : []),
        ...(Array.isArray(d.validationErrors)
          ? [
              {
                label: 'validation errors',
                value: '',
                semantic: projection.project(d.validationErrors, { path: ['validationErrors'], rawFieldNames: true }),
              },
            ]
          : []),
      ];

    case 'task.outcome':
      return [
        ...(d.status ? [{ label: 'status', value: String(d.status) }] : []),
        ...(d.summary ? [{ label: 'summary', value: String(d.summary) }] : []),
        ...(d.artifacts
          ? [
              {
                label: 'artifacts',
                value: '',
                semantic: projection.project(d.artifacts, { path: ['artifacts'], rawFieldNames: true }),
              },
            ]
          : []),
        ...genericItems(
          Object.fromEntries(
            Object.entries(d).filter(([key]) => !['status', 'summary', 'artifacts', 'kind'].includes(key)),
          ),
          projection,
        ),
      ];

    case 'schedule.task-failed-after-max-retries':
      return [
        { label: 'messageId', value: String(d.messageId ?? '—') },
        { label: 'tries', value: String(d.tries ?? '—'), tone: 'error' },
        { label: 'reason', value: String(d.reason ?? '—') },
      ];
    case 'schedule.task-reset-with-backoff':
      return [
        { label: 'messageId', value: String(d.messageId ?? '—') },
        { label: 'claim age', value: formatMs(num('claimAgeMs')), tone: 'warn' },
        { label: 'next at', value: format.absolute(typeof d.nextAt === 'string' ? d.nextAt : null) },
      ];
    case 'schedule.recurrence-compute-failed':
      return [
        { label: 'messageId', value: String(d.messageId ?? '—') },
        { label: 'recurrence', value: String(d.recurrence ?? '—') },
        { label: 'error', value: String(d.error ?? '—'), tone: 'error' },
      ];

    case 'security.mount-denied':
      return [
        { label: 'reason', value: String(d.reason ?? '—'), tone: 'error' },
        { label: 'requested path', value: String(d.requestedPath ?? '—') },
        { label: 'container path', value: String(d.containerPath ?? '—') },
      ];
    case 'security.unauthorized-clicker':
      return [
        { label: 'approval', value: String(d.approvalId ?? '—') },
        { label: 'clicker', value: String(d.clickerId ?? '—'), tone: 'error' },
        { label: 'expected approver', value: String(d.expectedApprover ?? '—') },
      ];

    case 'observability.event-write-failed':
      return [
        { label: 'original kind', value: String(d.originalKind ?? '—'), tone: 'error' },
        { label: 'error', value: String(d.error ?? '—') },
        ...(d.aggregated === true
          ? [
              { label: 'aggregated', value: m(message('eventDetail.hourlyAggregate', {})) },
              { label: 'count', value: String(d.count ?? '—'), tone: 'warn' as const },
              {
                label: 'window',
                value: `${format.absolute(typeof d.windowStart === 'string' ? d.windowStart : null)} ~ ${format.absolute(typeof d.windowEnd === 'string' ? d.windowEnd : null)}`,
              },
            ]
          : []),
      ];
    case 'observability.snapshot-parse-error':
      return [
        { label: 'source', value: snapshotSource(d.source, m), tone: 'warn' },
        { label: 'error', value: String(d.error ?? '—') },
      ];

    default:
      return genericItems(d, projection);
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function changePair(detail: Record<string, unknown>): { before: unknown; after: unknown } | null {
  for (const [beforeKey, afterKey] of CHANGE_PAIRS) {
    if (Object.hasOwn(detail, beforeKey) || Object.hasOwn(detail, afterKey)) {
      return { before: detail[beforeKey], after: detail[afterKey] };
    }
  }
  return null;
}

function ChronicleQueryContext({ detail }: { detail: Record<string, unknown> }) {
  const m = useMessage();
  const projection = useSemanticProjection();
  if (detail.tool !== 'chronicle_query') return null;
  const args = record(detail.argsRedacted);
  const argv = Array.isArray(args?.argv) ? args.argv.filter((item): item is string => typeof item === 'string') : [];
  const sql = argv.find((item) => /^\s*(SELECT|WITH|PRAGMA)\b/i.test(item));
  const error = typeof detail.exceptionMessage === 'string' ? detail.exceptionMessage : '';
  const missingColumn = /no such column:\s*([^\s(]+)/i.exec(error)?.[1];
  const errorCode = /\(([A-Z][A-Z0-9_]+)\)\s*$/.exec(error)?.[1];
  const select = sql ? /^\s*SELECT\s+(.+?)\s+FROM\s+([\w.]+)/i.exec(sql) : null;
  const fields = select?.[1].split(',').map((field) => field.trim()) ?? [];
  const table = select?.[2];
  const idList = sql
    ? /^\s*SELECT\s+[^;]+?\s+FROM\s+\w+\s+WHERE\s+id\s+IN\s*\(([^()]*)\)(?:\s+ORDER\s+BY\s+id(?:\s+(?:ASC|DESC))?)?\s*;?\s*$/i.exec(
        sql,
      )?.[1]
    : undefined;
  const ids =
    idList && /^(?:\s*(?:'(?:[^']|'')*'|\d+)\s*)(?:,\s*(?:'(?:[^']|'')*'|\d+)\s*)*$/.test(idList)
      ? [...new Set(idList.match(/'(?:[^']|'')*'|\d+/g) ?? [])]
      : [];

  return (
    <section className="mt-4 border-t border-border pt-3">
      <h3 className="text-meta text-text-muted">{m(message('eventDetail.queryExplanation', {}))}</h3>
      <p className="mt-1 text-body text-text">
        {missingColumn
          ? m(
              message('eventDetail.missingColumn', {
                table: table ? m(message('eventDetail.table', { table })) : m(message('eventDetail.targetTable', {})),
                column: missingColumn,
              }),
            )
          : m(message('eventDetail.queryFailed', {}))}
      </p>
      <dl className="mt-3 grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-2 text-caption">
        {table ? (
          <>
            <dt className="text-text-muted">{m(message('eventDetail.queryTarget', {}))}</dt>
            <dd className="text-text">{table}</dd>
          </>
        ) : null}
        {fields.length ? (
          <>
            <dt className="text-text-muted">{m(message('eventDetail.requestedFields', {}))}</dt>
            <dd className="text-text">{fields.join(m(message('eventDetail.listSeparator', {})))}</dd>
          </>
        ) : null}
        {ids.length ? (
          <>
            <dt className="text-text-muted">{m(message('eventDetail.targetRecords', {}))}</dt>
            <dd className="text-text">
              {m(
                message('eventDetail.records', {
                  ids: ids.join(m(message('eventDetail.listSeparator', {}))),
                  n: ids.length,
                }),
              )}
            </dd>
          </>
        ) : null}
        {errorCode ? (
          <>
            <dt className="text-text-muted">{m(message('eventDetail.errorCode', {}))}</dt>
            <dd className="font-mono text-danger-text">{errorCode}</dd>
          </>
        ) : null}
      </dl>
      <p className="mt-3 text-caption text-text-muted">{m(message('eventDetail.queryHint', {}))}</p>
      {sql ? (
        <details className="mt-3">
          <summary className="cursor-pointer text-caption text-text-muted hover:text-text">
            {m(message('eventDetail.fullSql', {}))}
          </summary>
          <pre className="mt-2 overflow-auto whitespace-pre-wrap border-l border-border pl-3 text-mono text-text">
            {sql}
          </pre>
        </details>
      ) : args ? (
        <div className="mt-3">
          <h4 className="text-caption text-text-muted">{m(message('eventDetail.arguments', {}))}</h4>
          <SemanticValueView value={projection.project(args, { rawFieldNames: true })} />
        </div>
      ) : null}
    </section>
  );
}

function KuzuMemoryContext({ detail }: { detail: Record<string, unknown> }) {
  const m = useMessage();
  if (!isKuzuMemoryPoolFailure(detail)) return null;
  const tool = typeof detail.tool === 'string' ? detail.tool : m(message('eventDetail.thisQuery', {}));
  return (
    <section className="mt-4 border-t border-border pt-3">
      <h3 className="text-meta text-text-muted">{m(message('eventDetail.kuzuDiagnosis', {}))}</h3>
      <dl className="mt-2 grid grid-cols-[90px_minmax(0,1fr)] gap-x-3 gap-y-2 text-caption">
        <dt className="text-text-muted">{m(message('eventDetail.cause', {}))}</dt>
        <dd className="text-text">{m(message('eventDetail.kuzuCause', {}))}</dd>
        <dt className="text-text-muted">{m(message('eventDetail.impact', {}))}</dt>
        <dd className="text-text">{m(message('eventDetail.kuzuImpact', { tool }))}</dd>
        <dt className="text-text-muted">{m(message('eventDetail.recommendation', {}))}</dt>
        <dd className="text-text">{m(message('eventDetail.kuzuHint', {}))}</dd>
      </dl>
    </section>
  );
}

function SemanticChangeContext({ detail }: { detail: Record<string, unknown> }) {
  const m = useMessage();
  const projection = useSemanticProjection();
  const pair = changePair(detail);
  if (!pair) return null;
  return (
    <section className="mt-4 border-t border-border pt-3">
      <h3 className="text-meta text-text-muted">{m(message('eventDetail.fieldChanges', {}))}</h3>
      <div className="mt-2">
        <SemanticDiffView changes={projection.diff(pair.before, pair.after, { rawFieldNames: true })} rawFieldNames />
      </div>
    </section>
  );
}

const TONE_CLASS: Record<NonNullable<DetailItem['tone']>, string> = {
  warn: 'text-text-secondary',
  error: 'text-danger-text',
};

interface AttemptEntry {
  attempt: number;
  at: string;
  delayMs: number;
  error: string;
}

function DeliveryEventAttrs({ detail }: { detail: Record<string, unknown> }) {
  const m = useMessage();
  const throwSite = typeof detail.throwSite === 'string' ? detail.throwSite : null;
  const attempts = Array.isArray(detail.attempts) ? (detail.attempts as AttemptEntry[]) : [];

  if (!throwSite && attempts.length === 0) return null;

  return (
    <div className="mt-2">
      {throwSite && (
        <span data-throw-site={throwSite} className="text-mono text-text-muted text-caption">
          {throwSite}
        </span>
      )}
      {attempts.length > 0 && (
        <ol data-retry-timeline className="mt-2 space-y-1 text-caption text-text-muted">
          {attempts.map((a) => (
            <li key={a.attempt}>
              {m(message('eventDetail.attempt', { n: a.attempt, at: a.at, delay: a.delayMs, error: a.error }))}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

const DELIVERY_KINDS = new Set(['delivery.retry-scheduled', 'delivery.permanent-cancelled']);

export function EventDetailView({ event }: { event: EventView }) {
  const m = useMessage();
  const projection = useSemanticProjection();
  const format = useRuntimeFormat();
  const items = appendUnconsumed(event, buildItems(event, m, projection, format), projection);
  const detail = event.detail as Record<string, unknown>;
  if (items.length === 0 && !changePair(detail)) return null;
  return (
    <section>
      <h2 className="text-meta text-text-muted">{m(message('eventDetail.details', {}))}</h2>
      {items.length ? (
        <dl className="mt-1 grid grid-cols-[140px_1fr] gap-x-3 gap-y-1" data-event-detail-kind={event.kind}>
          {items.map((item) => (
            <div key={item.label} className="contents">
              <dt className="text-text-muted">
                {item.rawLabel
                  ? item.fieldKey
                  : item.fieldKey && !Object.hasOwn(DETAIL_LABELS, item.label)
                    ? projection.fieldLabel(item.fieldKey)
                    : detailLabel(item.label, m)}
              </dt>
              <dd className={`min-w-0 break-words ${item.tone ? TONE_CLASS[item.tone] : 'text-text'}`}>
                {item.tone === 'warn' ? (
                  <span aria-hidden className="mr-[5px] inline-block size-[7px] rounded-full bg-warning" />
                ) : null}
                {item.semantic ? <SemanticValueView value={item.semantic} compact /> : item.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <div data-event-detail-kind={event.kind} />
      )}
      {DELIVERY_KINDS.has(event.kind) && <DeliveryEventAttrs detail={detail} />}
      <KuzuMemoryContext detail={detail} />
      <ChronicleQueryContext detail={detail} />
      <SemanticChangeContext detail={detail} />
    </section>
  );
}
