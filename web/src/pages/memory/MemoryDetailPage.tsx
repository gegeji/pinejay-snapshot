import { nmemFailure } from '../../lib/apiError';
import { BackLink } from '../../components/ui/BackLink';
import { textLinkClass } from '../../components/ui/TextLink';
import { TextLink } from '../../components/ui/TextLink';
import { useState, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';

import { useMessage } from '../../i18n';
import { useFetchJson } from '../../hooks/useFetchJson';
import { SemanticValueView } from '../../components/runtime-board/SemanticValueView';
import { Pill, type PillSev } from '../../components/ui/Pill';
import { InlineNotice } from '../../components/ui/PageScaffold';
import { formatAbsoluteCN, formatFullDateTime } from '../../lib/format';
import { useSemanticProjection } from '../../hooks/useSemanticProjection';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import type { EvolvesEdgeView, EvolvesView, MemoryView, NmemEnvelope, ThreadView } from './types';
import { StatusDot } from '../../components/ui/StatusDot';
import { Panel, PanelSection } from '../../components/ui/Panel';
import { PageBody, PageScaffold } from '../../components/ui/PageScaffold';
import { Button } from '../../components/ui/Button';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { cn } from '../../lib/cn';

const RELATION_TONE: Record<string, PillSev> = {
  replaces: 'warn',
  challenges: 'error',
  enriches: 'neutral',
  confirms: 'success',
};

const METADATA_RENDERED_ELSEWHERE = new Set([
  'unit_type',
  'created_at',
  'event_start',
  'event_end',
  'source_thread_id',
  'source_thread_title',
]);

const METADATA_GROUPS: Array<{ heading: string; fields: Array<[string, string]> }> = [
  {
    heading: '蒸馏来源',
    fields: [
      ['distillation_type', '蒸馏方式'],
      ['thread_source', '对话来源'],
      ['original_source', '原始来源'],
      ['distilled_at', '蒸馏时间'],
      ['insights_count', 'Insight 数'],
      ['created_via', '创建途径'],
    ],
  },
  {
    heading: '类型判定',
    fields: [
      ['unit_type_source', '判定来源'],
      ['unit_type_confidence', '判定置信度'],
      ['unit_type_previous', '此前类型'],
      ['unit_type_reclassified_at', '重分类时间'],
      ['unit_type_rationale', '判定说明'],
    ],
  },
  {
    heading: '图谱抽取',
    fields: [
      ['extraction_method', '抽取方式'],
      ['entities_count', '实体数'],
      ['relationships_count', '关系数'],
      ['kg_extracted_at', '抽取时间'],
    ],
  },
  {
    heading: '时间语境',
    fields: [
      ['temporal_context', '时间语境'],
      ['temporal_type', '时间类型'],
      ['temporal_precision', '时间精度'],
      ['pagerank_score', 'PageRank'],
    ],
  },
];

const METADATA_MAPPED = new Set([
  ...METADATA_RENDERED_ELSEWHERE,
  ...METADATA_GROUPS.flatMap((group) => group.fields.map(([key]) => key)),
  'memory_index',
  'total_memories',
  'extract_entities',
  'kg_extracted',
  'source_id',
]);

const TIME_FIELDS = new Set(['distilled_at', 'kg_extracted_at', 'unit_type_reclassified_at']);

function scalar(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
}

function EvolvesEdgeCard({ edge, search }: { edge: EvolvesEdgeView; search: string }) {
  return (
    <article className="rounded-sm border border-border p-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <Pill sev={RELATION_TONE[edge.relation] ?? 'neutral'}>{edge.relation}</Pill>
        <Link
          to={`/memory/memories/${encodeURIComponent(edge.counterpartId)}${search}`}
          className="min-w-0 text-body font-semibold text-text hover:text-accent-text"
        >
          {edge.counterpartTitle}
        </Link>
        {!edge.reviewed ? (
          <StatusDot tone="warning" className="text-caption">
            未复核
          </StatusDot>
        ) : null}
      </div>
      {edge.counterpartExcerpt ? (
        <p className="mt-1.5 line-clamp-3 text-body leading-relaxed text-text-muted">{edge.counterpartExcerpt}</p>
      ) : null}
      {edge.reason ? <p className="mt-1.5 text-caption text-text-muted">判定理由：{edge.reason}</p> : null}
      <p className="mt-2 flex flex-wrap gap-x-3 text-caption text-text-muted">
        {[
          edge.confidence != null ? `置信度 ${edge.confidence}` : null,
          edge.detectedBy,
          formatAbsoluteCN(edge.createdAt),
        ]
          .filter(Boolean)
          .map((part) => (
            <span key={String(part)}>{part}</span>
          ))}
      </p>
    </article>
  );
}

function ProvenanceSection({ metadata }: { metadata: Record<string, unknown> }) {
  const projection = useSemanticProjection();
  const groups = METADATA_GROUPS.map((group) => ({
    heading: group.heading,
    entries: group.fields
      .map(([key, label]) => ({ key, label, value: scalar(metadata[key]) }))
      .filter((entry): entry is { key: string; label: string; value: string } => entry.value !== null),
  })).filter((group) => group.entries.length > 0);

  const index = scalar(metadata.memory_index);
  const total = scalar(metadata.total_memories);
  const unclassified = String(metadata.unit_type_source ?? '').startsWith('default');
  const unmapped = Object.entries(metadata).filter(([key]) => !METADATA_MAPPED.has(key));

  return (
    <div className="space-y-4">
      {unclassified ? (
        <InlineNotice tone="warn">
          此条 unit type 未经分类器判定，由默认值填入；不要把它当作已确认的类型结论。
        </InlineNotice>
      ) : null}
      {index && total ? (
        <p className="text-caption text-text-muted">
          来自同一次蒸馏的第 {index} / {total} 条记忆。
        </p>
      ) : null}
      {groups.length ? (
        <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
          {groups.map((group) => (
            <div key={group.heading}>
              <h3 className="text-caption font-semibold text-text">{group.heading}</h3>
              <dl className="mt-1 space-y-1">
                {group.entries.map((entry) => (
                  <div key={entry.key} className="flex gap-2 text-caption">
                    <dt className="shrink-0 text-text-muted">{entry.label}</dt>
                    <dd className="min-w-0 break-words text-text-muted">
                      {TIME_FIELDS.has(entry.key) ? formatAbsoluteCN(entry.value) : entry.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-caption text-text-muted">没有溯源信息。</p>
      )}
      {unmapped.length ? (
        <section className="border-l border-warning pl-3 text-caption" aria-label="未映射 metadata 字段">
          <h3 className="font-semibold text-text">未映射字段（{unmapped.length}）</h3>
          <p className="mt-0.5 text-text-muted">上游返回了尚未纳入页面语义的 metadata，已按字段层级完整列出。</p>
          <div className="mt-2">
            <SemanticValueView value={projection.project(Object.fromEntries(unmapped), { rawFieldNames: true })} />
          </div>
        </section>
      ) : null}
    </div>
  );
}

function SourceConversation({ thread }: { thread: ThreadView }) {
  return (
    <div className="space-y-3">
      {thread.summary ? (
        <p className="whitespace-pre-wrap text-body leading-7 text-text-muted">{thread.summary}</p>
      ) : null}
      {thread.messages.length ? (
        <details>
          <summary className="cursor-pointer text-caption text-accent-text hover:underline">
            展开对话记录（{thread.messages.length} 条）
          </summary>
          <div className="mt-3 space-y-3 border-l border-border pl-4">
            {thread.messages.map((message) => (
              <article key={message.id}>
                <p className="flex flex-wrap gap-x-3 text-caption text-text-muted">
                  <span>{message.role}</span>
                  {message.timestamp ? <span>{formatAbsoluteCN(message.timestamp)}</span> : null}
                </p>
                <p className="mt-0.5 whitespace-pre-wrap text-body leading-relaxed text-text-muted">
                  {message.content}
                  {message.excerpted ? <span className="ml-1 text-caption text-text-muted">（已截断）</span> : null}
                </p>
              </article>
            ))}
          </div>
        </details>
      ) : (
        <p className="text-caption text-text-muted">这个 Thread 没有可读取的消息。</p>
      )}
      {thread.truncated ? (
        <p className="text-caption text-text-muted">
          共 {thread.totalMessages ?? '若干'} 条消息，此处只回链前 {thread.messages.length} 条且逐条截断；完整对话请在
          nMem App 查看。
        </p>
      ) : null}
    </div>
  );
}

const TYPE_LABELS: Record<string, MessageRef> = {
  procedure: message('memoryDetail.type.procedure', {}),
  decision: message('memoryDetail.type.decision', {}),
  context: message('memoryDetail.type.context', {}),
  learning: message('memoryDetail.type.learning', {}),
  fact: message('memoryDetail.type.fact', {}),
};
const STATE_LABELS: Record<string, MessageRef> = {
  active: message('memoryDetail.state.active', {}),
  superseded: message('memoryDetail.state.superseded', {}),
  archived: message('memoryDetail.state.archived', {}),
};
function typeLabel(value: string | null, m: ReturnType<typeof useMessage>) {
  return value
    ? Object.hasOwn(TYPE_LABELS, value)
      ? m(TYPE_LABELS[value])
      : value
    : m(message('memoryDetail.unclassified', {}));
}
function stateLabel(value: string, m: ReturnType<typeof useMessage>) {
  return Object.hasOwn(STATE_LABELS, value) ? m(STATE_LABELS[value]) : value;
}

function stateClass(value: string): string {
  return value === 'active'
    ? 'bg-positive-soft text-text'
    : 'bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] text-text-secondary';
}

function relationLabel(edge: EvolvesEdgeView, m: ReturnType<typeof useMessage>) {
  if (edge.direction === 'upstream' && edge.relation === 'replaces') return m(message('memoryDetail.replaces', {}));
  if (edge.direction === 'downstream' && edge.relation === 'replaces')
    return m(message('memoryDetail.supersededBy', {}));
  return edge.relation;
}

export default function MemoryDetailPage() {
  const { id = '' } = useParams();
  const m = useMessage();
  const narrow = useNarrowScreen();
  const [copyStatus, setCopyStatus] = useState<{ id: string; result: 'success' | 'failed' } | null>(null);
  const [searchParams] = useSearchParams();
  const params = new URLSearchParams();
  if (searchParams.get('state')) params.set('state', searchParams.get('state')!);
  if (searchParams.get('spaceId')) params.set('spaceId', searchParams.get('spaceId')!);
  const encoded = encodeURIComponent(id);
  const memoryUrl = `/api/nmem/memories/${encoded}?${params}`;
  const evolvesUrl = `/api/nmem/memories/${encoded}/evolves`;
  const memory = useFetchJson<NmemEnvelope<MemoryView>>(memoryUrl, { reset: true });
  const evolves = useFetchJson<NmemEnvelope<EvolvesView>>(evolvesUrl, { reset: true });
  const item = memory.dataUrl === memoryUrl && memory.data?.ok ? memory.data.data : null;
  const evolvesView = evolves.dataUrl === evolvesUrl && evolves.data?.ok ? evolves.data.data : null;
  const threadId =
    item?.sourceThread && typeof (item.sourceThread.id ?? item.sourceThread.thread_id) === 'string'
      ? String(item.sourceThread.id ?? item.sourceThread.thread_id)
      : null;
  const threadUrl = threadId ? `/api/nmem/threads/${encodeURIComponent(threadId)}` : null;
  const thread = useFetchJson<NmemEnvelope<ThreadView>>(threadUrl, { reset: true });
  const threadCard = thread.dataUrl === threadUrl && thread.data?.ok ? thread.data.data : null;
  const sourceThreadTitle =
    threadCard?.title || (typeof item?.sourceThread?.title === 'string' ? item.sourceThread.title : null);
  const siblingSearch = params.size ? `?${params}` : '';
  const hasDownstream = evolvesView?.edges.some((edge) => edge.direction === 'downstream') ?? false;
  const currentNoDownstream = evolvesView && !evolvesView.truncated && !hasDownstream && item?.state === 'active';

  const shortDate = (value: string | null) => {
    const parsed = value ? new Date(value) : null;
    return parsed && !Number.isNaN(parsed.getTime())
      ? `${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`
      : '—';
  };
  const relationHref = (edge: EvolvesEdgeView) =>
    `/memory/memories/${encodeURIComponent(edge.counterpartId)}${siblingSearch}`;
  const copyId = async () => {
    if (!item) return;
    try {
      await navigator.clipboard.writeText(item.id);
      setCopyStatus({ id: item.id, result: 'success' });
    } catch {
      setCopyStatus({ id: item.id, result: 'failed' });
    }
  };
  const fields: Array<{ name: string; value: ReactNode }> = item
    ? [
        { name: m(message('memoryDetail.typeLabel', {})), value: typeLabel(item.unitType, m) },
        {
          name: m(message('memoryDetail.space', {})),
          value: item.spaceId ?? m(message('memoryLibrary.defaultSpace', {})),
        },
        { name: m(message('memoryDetail.importance', {})), value: item.importance ?? '—' },
        { name: m(message('memoryDetail.author', {})), value: item.source ?? '—' },
        { name: m(message('memoryDetail.createdAt', {})), value: formatFullDateTime(item.createdAt) },
      ]
    : [];
  const identifier = item ? (
    <span className="flex flex-wrap items-baseline gap-x-[8px]">
      <code className="font-mono text-[13px] leading-[20px]">{item.id.slice(0, 8)}</code>
      <button
        type="button"
        className="text-meta text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]"
        onClick={() => void copyId()}
      >
        {m(message(narrow ? 'memoryDetail.copyShort' : 'memoryDetail.copyIdentifier', {}))}
      </button>
      {copyStatus?.id === item.id ? (
        <span role="status" className="text-meta text-text-muted">
          {copyStatus.result === 'success'
            ? m(message('memoryDetail.copySuccess', {}))
            : m(message('memoryDetail.copyFailed', { id: item.id }))}
        </span>
      ) : null}
    </span>
  ) : null;
  const noSuccessor = (
    <>
      <span className="text-text-muted">{m(message('memoryDetail.supersededBy', {}))}</span>
      <span className="text-text-secondary">{m(message('memoryDetail.noRelationships', {}))}</span>
    </>
  );

  return (
    <PageScaffold className="h-full">
      <PageBody className="flex flex-col gap-[16px] pt-[20px] [&>*]:shrink-0 text-row text-text [overflow-wrap:anywhere] md:pt-[24px]">
        <BackLink to="/memory">{m(message('memoryDetail.backToLibrary', {}))}</BackLink>
        {memory.error || (memory.data && !memory.data.ok) ? (
          <p className="text-danger-text">{m(nmemFailure(memory.data?.error ?? memory.error).message)}</p>
        ) : null}
        {!item ? (
          <p className="py-[40px] text-text-muted">
            {memory.loading
              ? m(message('memoryDetail.loading', {}))
              : memory.error || memory.data?.ok === false
                ? m(message('memoryDetail.unavailable', {}))
                : m(message('memoryDetail.notFound', {}))}
          </p>
        ) : (
          <>
            <header className="flex flex-col gap-[8px]">
              <div className="flex flex-col gap-[8px] md:flex-row md:items-start md:justify-between md:gap-[20px]">
                <h1 className="min-w-0 text-h1 text-text">{item.title || m(message('memoryDetail.untitled', {}))}</h1>
                <Button
                  type="button"
                  className="hidden shrink-0 md:inline-flex"
                  onClick={() => window.location.assign(`nowledgemem://memory/${encoded}`)}
                >
                  {m(message('memoryDetail.openInApp', {}))}
                </Button>
              </div>
              <StatusDot tone={item.state === 'active' ? 'positive' : 'idle'} className="text-row">
                {currentNoDownstream ? m(message('memoryDetail.statusLatest', {})) : stateLabel(item.state, m)}
              </StatusDot>
            </header>
            <Panel className="px-[20px] py-[14px]">
              <dl className="grid grid-cols-2 gap-x-[16px] gap-y-[12px] md:flex md:flex-wrap md:gap-x-[40px]">
                {fields.map((field) => (
                  <div key={field.name} className="flex min-w-0 flex-col gap-[2px]">
                    <dt className="text-meta text-text-muted">{field.name}</dt>
                    <dd className="text-[14px] leading-[20px] tabular-nums">{field.value}</dd>
                  </div>
                ))}
                <div className="flex min-w-0 flex-col gap-[2px]">
                  <dt className="text-meta text-text-muted">{m(message('memoryDetail.identifier', {}))}</dt>
                  <dd>{identifier}</dd>
                </div>
              </dl>
            </Panel>
            <PanelSection title={m(message('memoryDetail.body', {}))}>
              <Panel className="px-[20px] py-[16px]">
                <div className="flex flex-col gap-[12px] text-[14px] leading-[24px] [&>p]:m-0">
                  {(item.content || m(message('memoryDetail.emptyBody', {})))
                    .split(/\n{2,}/)
                    .map((paragraph, index) => (
                      <p key={index} className="whitespace-pre-wrap">
                        {paragraph}
                      </p>
                    ))}
                </div>
              </Panel>
            </PanelSection>
            <div className="grid items-start gap-[16px] xl:grid-cols-[minmax(0,1fr)_440px]">
              <PanelSection title={m(message('memoryDetail.relationships', {}))}>
                <Panel className="px-[16px] py-[10px]">
                  {narrow ? (
                    <div className="flex flex-col gap-[14px] py-[4px]">
                      {evolvesView?.edges.map((edge) => (
                        <div key={`${edge.direction}-${edge.counterpartId}`} className="flex flex-col gap-[2px]">
                          <span className="text-meta text-text-muted">
                            {relationLabel(edge, m)}
                            {m(message('memoryDetail.separator', {}))}
                            {shortDate(edge.createdAt)}
                          </span>
                          <Link to={relationHref(edge)} className={textLinkClass('inline', 'w-fit')}>
                            {edge.counterpartTitle}
                          </Link>
                        </div>
                      ))}
                      {currentNoDownstream ? (
                        <div className="flex flex-col gap-[2px] [&>span:first-child]:text-meta">{noSuccessor}</div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="flex flex-col">
                      <div className="flex gap-[16px] py-[6px] text-meta text-text-muted">
                        <span className="w-[112px] shrink-0">{m(message('memoryDetail.relationship', {}))}</span>
                        <span className="min-w-0 grow">{m(message('memoryDetail.memory', {}))}</span>
                        <span className="w-[72px] shrink-0 text-right">{m(message('memoryDetail.time', {}))}</span>
                      </div>
                      {evolvesView?.edges.map((edge) => (
                        <div
                          key={`${edge.direction}-${edge.counterpartId}`}
                          className="flex items-baseline gap-[16px] py-[8px]"
                        >
                          <span className="w-[112px] shrink-0">{relationLabel(edge, m)}</span>
                          <Link to={relationHref(edge)} className={cn(textLinkClass('inline'), 'min-w-0 grow')}>
                            {edge.counterpartTitle}
                          </Link>
                          <span className="w-[72px] shrink-0 text-right tabular-nums text-text-muted">
                            {shortDate(edge.createdAt)}
                          </span>
                        </div>
                      ))}
                      {currentNoDownstream ? (
                        <div className="flex items-baseline gap-[16px] py-[8px] [&>span:first-child]:w-[112px] [&>span:first-child]:shrink-0">
                          {noSuccessor}
                        </div>
                      ) : null}
                    </div>
                  )}
                  {evolvesView?.truncated ? (
                    <p className="py-[8px] text-text-muted">{m(message('memoryDetail.relationshipsTruncated', {}))}</p>
                  ) : null}
                  {!evolvesView ? (
                    <p className="py-[8px] text-text-muted">
                      {evolves.loading
                        ? m(message('memoryDetail.loadingRelationships', {}))
                        : m(nmemFailure(evolves.data?.error ?? evolves.error).message)}
                    </p>
                  ) : null}
                </Panel>
              </PanelSection>
              <PanelSection title={m(message('memoryDetail.source', {}))}>
                <Panel className="flex flex-col gap-[10px] px-[16px] py-[12px]">
                  <div className="flex flex-col gap-[4px]">
                    <span className="text-meta text-text-muted">{m(message('memoryDetail.sourceRaw', {}))}</span>
                    <span className="font-mono text-[12px] leading-[18px] text-text">{item.source ?? '—'}</span>
                  </div>
                  <div className="flex flex-col gap-[4px]">
                    <span className="text-meta text-text-muted">{m(message('memoryDetail.sourceThread', {}))}</span>
                    {threadId ? (
                      <TextLink
                        intent="external"
                        href={`nowledgemem://thread/${encodeURIComponent(threadId)}`}
                        className="text-row"
                      >
                        {sourceThreadTitle || m(message('memoryDetail.viewSourceThread', {}))}
                      </TextLink>
                    ) : (
                      <span className="text-text-muted">{m(message('memoryDetail.noSourceThread', {}))}</span>
                    )}
                  </div>
                  {threadId && (thread.error || thread.data?.ok === false) ? (
                    <p className="text-danger-text">{m(nmemFailure(thread.data?.error ?? thread.error).message)}</p>
                  ) : null}
                </Panel>
              </PanelSection>
            </div>
          </>
        )}
      </PageBody>
    </PageScaffold>
  );
}
