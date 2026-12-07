import { useTranslation } from 'react-i18next';
import { TextLink, textLinkClass } from '../components/ui/TextLink';
import { Button } from '../components/ui/Button';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../components/ui/TabCount';
import { cn } from '../lib/cn';
import { useMessage } from '../i18n';
import { message, type MessageRef } from '../../../src/shared/i18n/messages';
import { useMemo, useState } from 'react';
import { BookOpen, MessageSquareQuote } from 'lucide-react';

import { InlineNotice, PageBody, PageHeader, PageScaffold, useIsNarrow } from '../components/ui/PageScaffold';
import { relativeCalendarDayLabel } from '../lib/format';
import { useViewpoints, type ViewpointEntry } from '../hooks/useViewpoints';

interface ArticleGroup {
  titleMessage?: MessageRef;
  key: string;
  title: string;
  url: string;
  context: string;
  entries: ViewpointEntry[];
  latest: number;
}

const TOPIC_LABELS = {
  'book/the-economist/japan-politics': 'tools.topicLabel.japanPolitics',
  'book/the-economist/china-economy': 'tools.topicLabel.chinaEconomy',
  'business/gaming/microsoft': 'tools.topicLabel.microsoftGaming',
  'technology/semiconductors/japan': 'tools.topicLabel.japanSemiconductors',
  'book/the-economist/ai-model-values': 'tools.topicLabel.aiValues',
  'book/the-economist/rural-india-smartphones-ai': 'tools.topicLabel.ruralIndia',
  'book/the-economist/ai-work-tacit-knowledge': 'tools.topicLabel.tacitKnowledge',
  'magazine/scientific-american/sa-202605/perfume-chemistry': 'tools.topicLabel.perfume',
  'science/math/probability': 'tools.topicLabel.probability',
  'book/the-economist/china-liveability': 'tools.topicLabel.liveability',
} as const;
const NO_SOURCE = '__no_source__';
function topicLabel(
  key: string,
  apiTopics: { slug: string; topic: string }[],
  m: ReturnType<typeof useMessage>,
): string {
  if (key === 'uncategorized' || key === '其他话题') return m(message('tools.otherTopic', {}));
  const api = apiTopics.find((item) => item.slug === key && item.topic && item.topic !== item.slug)?.topic;
  if (api) return api;
  const known = TOPIC_LABELS[key as keyof typeof TOPIC_LABELS];
  if (known) return m(message(known, {}));
  if (!key.includes('/')) return key;
  const tail = key.split('/').filter(Boolean).at(-1) || key;
  return tail.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function groupByArticle(entries: ViewpointEntry[], order: 'desc' | 'asc', separator: string): ArticleGroup[] {
  const groups = new Map<string, ArticleGroup>();
  for (const entry of entries) {
    const url = entry.source.url?.trim() ?? '';
    const title = entry.source.title?.trim() ?? '';
    const key = url || title || NO_SOURCE;
    let group = groups.get(key);
    if (!group) {
      const context = [entry.source.author, entry.source.publication, entry.source.location]
        .map((v) => v?.trim())
        .filter(Boolean)
        .join(separator);
      group = {
        key,
        title: title || url,
        titleMessage: entry.source.titleMessage,
        url,
        context,
        entries: [],
        latest: 0,
      };
      groups.set(key, group);
    }
    group.entries.push(entry);
    const t = new Date(entry.createdAt).getTime();
    if (Number.isFinite(t) && t > group.latest) group.latest = t;
  }
  const out = [...groups.values()];
  for (const group of out) {
    group.entries.sort((a, b) =>
      order === 'desc'
        ? new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        : new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
  }
  out.sort((a, b) => {
    if (a.key === NO_SOURCE) return 1;
    if (b.key === NO_SOURCE) return -1;
    return order === 'desc' ? b.latest - a.latest : a.latest - b.latest;
  });
  return out;
}

function ArticleSection({ group, topics }: { group: ArticleGroup; topics: { slug: string; topic: string }[] }) {
  const m = useMessage();
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const narrow = useIsNarrow();
  const title = group.titleMessage ? m(group.titleMessage) : group.title || m(message('wordPhrases.noSource', {}));
  const separator = m(message('tools.listJoin', {}));
  const entryKey = (entry: ViewpointEntry) => entry.id || `${entry.createdAt}-${entry.viewpoint.slice(0, 16)}`;
  return (
    <section className="flex flex-col gap-[12px]">
      <header className="flex items-start justify-between gap-[12px]">
        <div className="flex min-w-0 items-start gap-[16px]">
          {narrow ? null : <BookOpen size={16} className="mt-[3px] shrink-0 text-text-muted" aria-hidden />}
          <div className="min-w-0">
            <h2
              className={`${group.url ? 'flex' : 'truncate'} text-[15px] font-semibold leading-[20px] text-text`}
              title={title}
            >
              {group.url ? (
                <TextLink intent="external" href={group.url} truncate>
                  {title}
                </TextLink>
              ) : (
                title
              )}
            </h2>
            {group.context ? (
              <p className="truncate text-[12px] leading-[16px] text-text-muted" title={group.context}>
                {group.context}
              </p>
            ) : null}
          </div>
        </div>
        <span className="shrink-0 text-[12px] leading-[16px] tabular-nums text-text-muted">
          {m(message('wordPhrases.entryCount', { n: group.entries.length }))}
        </span>
      </header>
      {narrow ? (
        <div className="flex flex-col gap-[20px] rounded-[12px] border border-border bg-surface px-[16px] py-[16px]">
          {group.entries.map((entry) => (
            <div key={entryKey(entry)} className="flex flex-col gap-[6px] [overflow-wrap:anywhere]">
              <p className="text-[13px] leading-[18px] text-text">
                {entry.question || m(message('tools.noQuestion', {}))}
              </p>
              <p className="whitespace-pre-wrap text-[13px] leading-[18px] text-text">{entry.viewpoint}</p>
              {entry.quote ? (
                <p className="text-[13px] leading-[18px] text-text-muted">
                  {m(message('wordPhrases.quote', { text: entry.quote }))}
                </p>
              ) : null}
              <p className="text-[12px] leading-[16px] text-text-muted">
                {[
                  topicLabel(entry.topic || 'uncategorized', topics, m),
                  relativeCalendarDayLabel(entry.createdAt, new Date(), locale),
                  entry.tags.map((tag) => `#${tag}`).join(' '),
                ]
                  .filter(Boolean)
                  .join(separator)}
              </p>
            </div>
          ))}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-[12px] border border-border bg-surface">
          <table className="w-full min-w-[680px] table-fixed text-left">
            <colgroup>
              <col className="w-[126px]" />
              <col className="w-[27%]" />
              <col />
              <col className="w-[112px]" />
            </colgroup>
            <thead className="text-[12px] font-normal leading-[16px] text-text-muted">
              <tr>
                <th className="px-[16px] pb-[8px] pt-[12px] font-normal">{m(message('tools.topic', {}))}</th>
                <th className="px-[16px] pb-[8px] pt-[12px] font-normal">{m(message('tools.question', {}))}</th>
                <th className="px-[16px] pb-[8px] pt-[12px] font-normal">{m(message('tools.yourViewpoint', {}))}</th>
                <th className="px-[16px] pb-[8px] pt-[12px] font-normal">{m(message('tools.date', {}))}</th>
              </tr>
            </thead>
            <tbody>
              {group.entries.map((entry) => (
                <tr key={entryKey(entry)} className="align-top [overflow-wrap:anywhere]">
                  <td className="px-[16px] py-[12px] text-[12px] leading-[16px] text-text-secondary">
                    {topicLabel(entry.topic || 'uncategorized', topics, m)}
                  </td>
                  <td className="whitespace-pre-wrap px-[16px] py-[12px] text-[13px] leading-[18px] text-text">
                    {entry.question || m(message('tools.noQuestion', {}))}
                  </td>
                  <td className="px-[16px] py-[12px] text-[13px] leading-[18px] text-text">
                    <p className="whitespace-pre-wrap">{entry.viewpoint}</p>
                    {entry.quote ? (
                      <p className="mt-[6px] text-[12px] leading-[16px] text-text-muted">
                        {m(message('wordPhrases.quote', { text: entry.quote }))}
                      </p>
                    ) : null}
                    {entry.tags.length > 0 ? (
                      <p className="mt-[6px] flex flex-wrap gap-x-[8px] text-[12px] leading-[16px] text-text-muted">
                        {entry.tags.map((tag) => (
                          <span key={tag}>{`#${tag}`}</span>
                        ))}
                      </p>
                    ) : null}
                  </td>
                  <td className="px-[16px] py-[12px] text-[12px] leading-[16px] text-text-secondary">
                    {relativeCalendarDayLabel(entry.createdAt, new Date(), locale)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function ViewpointsPage() {
  const m = useMessage();
  const { data, loading, error, complete, refresh } = useViewpoints();
  const [topic, setTopic] = useState('');
  const [order, setOrder] = useState<'desc' | 'asc'>('desc');

  const total = data?.total ?? 0;
  const entries = data?.entries ?? [];
  const topicCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const key = entry.topic || '其他话题';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [entries]);
  const visibleEntries = topic ? entries.filter((entry) => (entry.topic || '其他话题') === topic) : entries;
  const separator = m(message('tools.listJoin', {}));
  const groups = useMemo(() => groupByArticle(visibleEntries, order, separator), [visibleEntries, order, separator]);

  return (
    <PageScaffold data-lens="view" className="h-full">
      <PageHeader
        eyebrow={m(message('tools.tools', {}))}
        title={m(message('tools.viewpoints', {}))}
        actions={
          <Button onClick={() => setOrder((value) => (value === 'desc' ? 'asc' : 'desc'))}>
            {order === 'desc' ? m(message('tools.newestFirst', {})) : m(message('tools.oldestFirst', {}))}
          </Button>
        }
      >
        <div
          role="tablist"
          aria-label={m(message('tools.topicFilter', {}))}
          className="flex gap-[24px] overflow-x-auto"
        >
          <button
            role="tab"
            aria-selected={!topic}
            onClick={() => setTopic('')}
            className={cn(TAB_WITH_COUNT, tabClass(!topic))}
          >
            <span>{m(message('tools.all', {}))}</span> <TabCount className="text-[12px] leading-4">{total}</TabCount>
          </button>
          {[...topicCounts.entries()].map(([name, count]) => (
            <button
              key={name}
              role="tab"
              aria-selected={topic === name}
              onClick={() => setTopic(name)}
              className={cn(TAB_WITH_COUNT, tabClass(topic === name))}
            >
              <span>{topicLabel(name, data?.topics ?? [], m)}</span>{' '}
              <TabCount className="text-[12px] leading-4">{count}</TabCount>
            </button>
          ))}
        </div>
      </PageHeader>

      {loading && !data ? (
        <p className="px-4 py-6 text-caption text-text-muted">{m(message('tools.loadingViewpoints', {}))}</p>
      ) : !data ? (
        <PageBody className="px-4 py-12 text-center text-body text-text-muted">
          {m(
            message('tools.readFailed', {
              error: error ? m(error.message) : m(message('productError.toolsViewpointsReadFailed', {})),
            }),
          )}
          <button type="button" onClick={() => void refresh()} className={textLinkClass('action', 'ml-3')}>
            {m(message('tools.retry', {}))}
          </button>
        </PageBody>
      ) : (
        <PageBody className="flex flex-col gap-[16px]">
          {data.readErrors.length > 0 ? (
            <div>
              <InlineNotice tone="error">
                {m(message('tools.readErrors', {}))}
                {data.readErrors.map((e) => (
                  <p key={e.source}>
                    {m(e.failure?.message ?? message('productError.toolsSourceReadFailed', { source: e.source }))}
                  </p>
                ))}
              </InlineNotice>
            </div>
          ) : null}
          {!complete ? (
            <InlineNotice tone={error ? 'error' : 'neutral'}>
              {error
                ? m(message('tools.staleFailed', { error: m(error.message) }))
                : m(message('tools.staleLoading', {}))}
            </InlineNotice>
          ) : null}
          {entries.length === 0 ? (
            <p className="flex items-center gap-2 px-1 py-8 text-body text-text-muted">
              <MessageSquareQuote size={16} className="shrink-0 text-text-muted" aria-hidden />
              {m(message('tools.noViewpoints', {}))}
            </p>
          ) : (
            <div className="flex flex-col gap-[24px]">
              {groups.map((group) => (
                <ArticleSection key={group.key} group={group} topics={data.topics} />
              ))}
            </div>
          )}
        </PageBody>
      )}
    </PageScaffold>
  );
}
