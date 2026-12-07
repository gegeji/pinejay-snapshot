import { useTranslation } from 'react-i18next';
import { TextLink, textLinkClass } from '../components/ui/TextLink';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { Button } from '../components/ui/Button';
import { InlineNotice, PageScaffold, useIsNarrow } from '../components/ui/PageScaffold';
import { useMessage } from '../i18n';
import { cn } from '../lib/cn';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../components/ui/TabCount';
import { parseRuntimeTimestamp, relativeCalendarDayLabel } from '../lib/format';
import { useWordbank, type WordbankPhrase, type WordbankResponse } from '../hooks/useWordbank';
import { message, type MessageRef } from '../../../src/shared/i18n/messages';

function eudicLink(word: string, context?: string): string {
  const base = `eudic://dict/${encodeURIComponent(word)}`;
  return context ? `${base}?context=${encodeURIComponent(context)}` : base;
}

function OrganizedState({ organized }: { organized: boolean | null }) {
  const m = useMessage();
  if (organized === null) return null;
  return (
    <span className="inline-flex shrink-0 items-center gap-[6px] text-body text-text" data-organized={organized}>
      <span className={cn('h-[7px] w-[7px] rounded-full', organized ? 'bg-positive' : 'bg-text-muted')} aria-hidden />
      {m(message(organized ? 'tools.organized' : 'tools.unorganized', {}))}
    </span>
  );
}

const LANGUAGE_KEYS = {
  en: 'wordPhrases.language.en',
  ja: 'wordPhrases.language.ja',
  zh: 'wordPhrases.language.zh',
  ko: 'wordPhrases.language.ko',
  fr: 'wordPhrases.language.fr',
  de: 'wordPhrases.language.de',
  es: 'wordPhrases.language.es',
} as const;

const NO_SOURCE = '__no_source__';

interface PhraseGroup {
  titleMessage?: MessageRef;
  key: string;
  title: string;
  url: string;
  entries: WordbankPhrase[];
  latest: number;
}

function phraseTime(phrase: WordbankPhrase): number {
  return parseRuntimeTimestamp(phrase.createdAt)?.getTime() ?? Number.NEGATIVE_INFINITY;
}

function groupByArticle(entries: WordbankPhrase[]): PhraseGroup[] {
  const groups = new Map<string, PhraseGroup>();
  for (const phrase of entries) {
    const url = phrase.source?.url?.trim() ?? '';
    const title = phrase.source?.title?.trim() ?? '';
    const key = url || title || NO_SOURCE;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        title: title || url,
        titleMessage: phrase.source?.titleMessage,
        url,
        entries: [],
        latest: Number.NEGATIVE_INFINITY,
      };
      groups.set(key, group);
    }
    group.entries.push(phrase);
    group.latest = Math.max(group.latest, phraseTime(phrase));
  }
  const out = [...groups.values()];
  for (const group of out) group.entries.sort((a, b) => phraseTime(b) - phraseTime(a));
  return out.sort((a, b) => (a.key === NO_SOURCE ? 1 : b.key === NO_SOURCE ? -1 : b.latest - a.latest));
}

const PHRASE_ROW = 'flex gap-[16px] px-[16px]';
const PHRASE_COL = 'w-[240px] shrink-0';
const QUOTE_COL = 'w-[520px] shrink-0';
const EXPLANATION_COL = 'min-w-0 flex-1';
const SAVED_COL = 'w-[80px] shrink-0';

function PhraseRow({ phrase }: { phrase: WordbankPhrase }) {
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const m = useMessage();
  return (
    <div className={cn(PHRASE_ROW, 'items-start py-[12px]')}>
      <div className={cn(PHRASE_COL, 'flex flex-col gap-[4px]')}>
        <TextLink
          intent="external"
          href={eudicLink(phrase.expression, phrase.quote)}
          title={m(message('wordPhrases.openInEudic', {}))}
          className="text-[13px] font-medium leading-[18px]"
        >
          {phrase.expression}
        </TextLink>
        {phrase.meaning ? <p className="text-[13px] leading-[18px] text-text-secondary">{phrase.meaning}</p> : null}
      </div>
      <div className={cn(QUOTE_COL, 'flex flex-col gap-[6px]')}>
        {phrase.quote ? (
          <p className="text-[13px] leading-[18px] text-text">
            {m(message('wordPhrases.quote', { text: phrase.quote }))}
          </p>
        ) : null}
        {phrase.simpleRewrite ? (
          <p className="text-[12px] leading-[16px] text-text-muted">
            {m(message('wordPhrases.rewrite', { text: phrase.simpleRewrite }))}
          </p>
        ) : null}
      </div>
      <div className={cn(EXPLANATION_COL, 'flex flex-col gap-[6px]')}>
        {phrase.explanation ? (
          <p className="text-[13px] leading-[18px] text-text-secondary">{phrase.explanation}</p>
        ) : null}
        {phrase.tags.length > 0 ? (
          <p className="text-[12px] leading-[16px] text-text-muted">{phrase.tags.map((tag) => `#${tag}`).join(' ')}</p>
        ) : null}
      </div>
      <div className={cn(SAVED_COL, 'flex flex-col gap-[4px]')}>
        <span className="text-[12px] leading-[16px] text-text-secondary">
          {relativeCalendarDayLabel(phrase.createdAt, new Date(), locale)}
        </span>
        {phrase.source?.location ? (
          <span className="text-[12px] leading-[16px] text-text-muted">{phrase.source.location}</span>
        ) : null}
      </div>
    </div>
  );
}

function PhraseBlock({ phrase }: { phrase: WordbankPhrase }) {
  const { i18n } = useTranslation();
  const m = useMessage();
  const saved = [
    relativeCalendarDayLabel(phrase.createdAt, new Date(), i18n.language),
    phrase.source?.location,
    phrase.tags.length > 0 ? phrase.tags.map((tag) => `#${tag}`).join(' ') : '',
  ]
    .filter(Boolean)
    .join(m(message('tools.listJoin', {})));
  return (
    <div className="flex flex-col gap-[6px] px-[16px] py-[12px]">
      <p className="flex flex-wrap items-baseline gap-x-[10px] text-[13px] leading-[18px]">
        <TextLink
          intent="external"
          href={eudicLink(phrase.expression, phrase.quote)}
          title={m(message('wordPhrases.openInEudic', {}))}
          className="font-medium"
        >
          {phrase.expression}
        </TextLink>
        {phrase.meaning ? <span className="text-text-secondary">{phrase.meaning}</span> : null}
      </p>
      {phrase.quote ? (
        <p className="text-[13px] leading-[18px] text-text">
          {m(message('wordPhrases.quote', { text: phrase.quote }))}
        </p>
      ) : null}
      {phrase.simpleRewrite ? (
        <p className="text-[12px] leading-[16px] text-text-muted">
          {m(message('wordPhrases.rewrite', { text: phrase.simpleRewrite }))}
        </p>
      ) : null}
      {phrase.explanation ? <p className="text-[13px] leading-[18px] text-text">{phrase.explanation}</p> : null}
      <p className="text-[12px] leading-[16px] text-text-muted">{saved}</p>
    </div>
  );
}

function ArticleBand({ group }: { group: PhraseGroup }) {
  const m = useMessage();
  const first = group.entries[0];
  const language = first?.language && first.language !== 'unknown' ? first.language : '';
  const languageKey = LANGUAGE_KEYS[language as keyof typeof LANGUAGE_KEYS];
  const context = [first?.topic, languageKey ? m(message(languageKey, {})) : language]
    .filter(Boolean)
    .join(m(message('tools.listJoin', {})));
  const title = group.titleMessage
    ? m(group.titleMessage)
    : group.key === NO_SOURCE
      ? m(message('wordPhrases.noSource', {}))
      : group.title;
  return (
    <div className="flex flex-wrap items-baseline gap-x-[10px] gap-y-[2px] bg-inset px-[16px] py-[6px] max-md:mx-[8px] max-md:mt-[8px] max-md:rounded-sm max-md:px-[12px]">
      {group.url ? (
        <TextLink intent="external" href={group.url} truncate className="text-[13px] font-semibold leading-[18px]">
          {title}
        </TextLink>
      ) : (
        <span className="min-w-0 truncate text-[13px] font-semibold leading-[18px] text-text">{title}</span>
      )}
      {context ? <span className="shrink-0 text-[12px] leading-[16px] text-text-muted">{context}</span> : null}
      <span className="shrink-0 text-[12px] leading-[16px] text-text-muted">
        {m(message('wordPhrases.entryCount', { n: group.entries.length }))}
      </span>
    </div>
  );
}

function PhrasesSection({
  phrases,
  onLoadMore,
  loadingMore,
}: {
  phrases: WordbankResponse['phrases'];
  onLoadMore: () => void;
  loadingMore: boolean;
}) {
  const m = useMessage();
  const narrow = useIsNarrow();
  if (phrases.entries.length === 0) {
    return <InlineNotice tone="neutral">{m(message('tools.noPhrases', {}))}</InlineNotice>;
  }
  const columnHead = 'text-[12px] leading-[16px] text-text-muted';
  const groups = groupByArticle(phrases.entries);
  const loadMore =
    phrases.nextOffset != null ? (
      <button
        type="button"
        onClick={onLoadMore}
        disabled={loadingMore}
        className={textLinkClass('action', 'text-[13px] leading-[18px]')}
      >
        {loadingMore
          ? m(message('wordPhrases.loadingMore', {}))
          : m(message('wordPhrases.loadMore', { shown: phrases.entries.length, total: phrases.total }))}
      </button>
    ) : null;
  if (narrow) {
    return (
      <>
        <div className="rounded-md border border-border bg-surface pb-[8px]">
          {groups.map((group) => (
            <section key={group.key}>
              <ArticleBand group={group} />
              {group.entries.map((phrase) => (
                <PhraseBlock key={phrase.id || phrase.expression} phrase={phrase} />
              ))}
            </section>
          ))}
        </div>
        {loadMore ? <div className="flex justify-center">{loadMore}</div> : null}
      </>
    );
  }
  return (
    <>
      <div className="overflow-x-auto rounded-md border border-border bg-surface">
        <div className="min-w-[1100px]">
          <div className={cn(PHRASE_ROW, 'border-b border-border-strong py-[10px]')}>
            <span className={cn(PHRASE_COL, columnHead)}>{m(message('wordPhrases.column.phrase', {}))}</span>
            <span className={cn(QUOTE_COL, columnHead)}>{m(message('wordPhrases.column.quote', {}))}</span>
            <span className={cn(EXPLANATION_COL, columnHead)}>{m(message('wordPhrases.column.explanation', {}))}</span>
            <span className={cn(SAVED_COL, columnHead)}>{m(message('wordPhrases.column.saved', {}))}</span>
          </div>
          {groups.map((group) => (
            <section key={group.key}>
              <ArticleBand group={group} />
              {group.entries.map((phrase) => (
                <PhraseRow key={phrase.id || phrase.expression} phrase={phrase} />
              ))}
            </section>
          ))}
          {loadMore ? (
            <div className="flex justify-center border-t border-border-strong px-[16px] py-[12px]">{loadMore}</div>
          ) : null}
        </div>
      </div>
    </>
  );
}

function EudicSection({
  eudic,
  onLoadMore,
  loadingMore,
}: {
  eudic: WordbankResponse['eudic'];
  onLoadMore: () => void;
  loadingMore: boolean;
}) {
  const m = useMessage();
  const batchKey = `${eudic.snapshotId}:${eudic.mode}:${eudic.batch?.index ?? ''}`;
  const [expandedBatch, setExpandedBatch] = useState<string | null>(null);
  const showAll = expandedBatch === batchKey;
  const narrow = useIsNarrow();
  const showStatus = eudic.words.some((w) => w.organized !== null);
  return (
    <section>
      {!eudic.available || eudic.source === 'none' ? (
        <InlineNotice tone="warn">{m(message('tools.noEudic', {}))}</InlineNotice>
      ) : eudic.words.length === 0 ? (
        <InlineNotice tone="neutral">{m(message('tools.eudicEmpty', {}))}</InlineNotice>
      ) : (
        <>
          {narrow ? (
            <ul className="flex flex-col rounded-md border border-border bg-surface px-[16px] py-[8px]">
              {(eudic.mode === 'shuffle' && !showAll ? eudic.words.slice(0, 8) : eudic.words).map((w, i) => (
                <li key={`${w.word}-${i}`} className="flex flex-col gap-[2px] py-[10px]">
                  <div className="flex items-center justify-between gap-[8px]">
                    <p className="flex min-w-0 flex-wrap items-baseline gap-x-[10px] text-[13px] leading-[18px]">
                      <TextLink
                        intent="external"
                        href={eudicLink(w.word, w.context)}
                        title={m(message('wordPhrases.openInEudic', {}))}
                      >
                        {w.word}
                      </TextLink>
                      <span className="text-[12px] text-text-muted">{w.phon}</span>
                    </p>
                    <OrganizedState organized={w.organized} />
                  </div>
                  <p className="break-words text-[13px] leading-[18px] text-text">{w.exp}</p>
                  {w.context ? (
                    <p className="break-words text-[12px] leading-[16px] text-text-muted">{`\u300C${w.context}\u300D`}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border bg-surface">
              <table className="w-full min-w-[860px] table-fixed text-left">
                <thead className="bg-inset text-caption text-text-muted">
                  <tr>
                    <th className="w-72 px-4 py-2">{m(message('tools.word', {}))}</th>
                    <th className="px-4 py-2">{m(message('tools.context', {}))}</th>
                    {showStatus ? <th className="w-28 px-4 py-2">{m(message('tools.status', {}))}</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {(eudic.mode === 'shuffle' && !showAll ? eudic.words.slice(0, 8) : eudic.words).map((w, i) => (
                    <tr key={`${w.word}-${i}`} className="border-t border-border align-top hover:bg-hover">
                      <td className="px-4 py-2">
                        <p className="flex flex-wrap items-baseline gap-x-[10px]">
                          <TextLink
                            intent="external"
                            href={eudicLink(w.word, w.context)}
                            title={m(message('wordPhrases.openInEudic', {}))}
                          >
                            {w.word}
                          </TextLink>
                          <span className="text-caption text-text-muted">{w.phon}</span>
                        </p>
                        <p className="break-words text-caption text-text-secondary">{w.exp}</p>
                      </td>
                      <td className="break-words px-4 py-2 text-body text-text">
                        {w.context ? `\u300C${w.context}\u300D` : null}
                      </td>
                      {showStatus ? (
                        <td className="px-4 py-2">
                          <OrganizedState organized={w.organized} />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {eudic.mode === 'shuffle' && !showAll && eudic.words.length > 8 ? (
            <button
              type="button"
              onClick={() => setExpandedBatch(batchKey)}
              className={textLinkClass('action', 'mt-2')}
            >
              {m(message('tools.remaining', { n: eudic.words.length - 8 }))}
            </button>
          ) : null}
          {eudic.nextOffset != null && eudic.mode === 'newest' ? (
            <button
              type="button"
              onClick={onLoadMore}
              disabled={loadingMore}
              className="mx-auto mt-3 block rounded-sm border border-border px-3 py-1.5 text-caption text-text-muted hover:bg-hover disabled:opacity-50"
            >
              {loadingMore
                ? m(message('wordPhrases.loadingMore', {}))
                : m(message('tools.loadEudic', { shown: eudic.words.length, total: eudic.total }))}
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

export default function WordPage() {
  const { data, loading, error, showNewest, shuffleNext, loadMorePhrases, loadMoreEudic, loadingMore } = useWordbank();
  const m = useMessage();
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const [searchParams, setSearchParams] = useSearchParams();
  const source = searchParams.get('source') === 'eudic' ? 'eudic' : 'ai';

  const phraseTotal = data?.phrases.total ?? 0;
  const eudic = data?.eudic;
  const eudicTotal = eudic?.available ? eudic.total : 0;
  const selectSource = (next: 'ai' | 'eudic') => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('source', next);
    setSearchParams(nextParams);
  };
  const tabs = [
    { value: 'eudic', label: message('wordPhrases.tab.eudic', {}), count: eudicTotal },
    { value: 'ai', label: message('wordPhrases.tab.ai', {}), count: phraseTotal },
  ] as const;
  return (
    <PageScaffold data-lens="word" className="h-full">
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex min-w-0 flex-col gap-[20px] px-[16px] pb-[40px] pt-[32px] md:px-[32px]">
          <header className="flex flex-wrap items-end justify-between gap-[12px]">
            <div className="flex min-w-0 flex-col gap-[2px]">
              <div className="text-[12px] leading-[16px] text-text-muted max-md:hidden">
                {m(message('tools.tools', {}))}
              </div>
              <div className="flex min-w-0 items-baseline gap-[14px]">
                <h1 className="text-[21px] font-[650] leading-[26px] text-text">{m(message('tools.title', {}))}</h1>
                <span className="text-[13px] leading-[18px] text-text-secondary">
                  {m(message('tools.readOnly', {}))}
                </span>
              </div>
            </div>
            {source === 'eudic' && data ? (
              <div className="flex items-center gap-[8px]">
                <Button disabled={loading} onClick={() => void shuffleNext()}>
                  {m(message('tools.shuffle', {}))}
                </Button>
                <Button disabled={loading} onClick={() => void showNewest()}>
                  {m(message('tools.newest', {}))}
                </Button>
              </div>
            ) : null}
          </header>

          {loading && !data ? (
            <p className="text-caption text-text-muted">{m(message('tools.loadingWords', {}))}</p>
          ) : !data ? (
            <p className="py-12 text-center text-body text-text-muted">
              {m(
                message('tools.readFailed', {
                  error: error ? m(error.message) : m(message('productError.toolsWordbankReadFailed', {})),
                }),
              )}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-[12px]">
                <div role="tablist" aria-label={m(message('tools.sourceAria', {}))} className="flex gap-[20px]">
                  {tabs.map(({ value, label, count }) => (
                    <button
                      key={value}
                      type="button"
                      role="tab"
                      aria-selected={source === value}
                      tabIndex={source === value ? 0 : -1}
                      onClick={() => selectSource(value)}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                        event.preventDefault();
                        selectSource(value === 'ai' ? 'eudic' : 'ai');
                      }}
                      className={cn(TAB_WITH_COUNT, tabClass(source === value))}
                    >
                      <span>{m(label)}</span> <TabCount>{new Intl.NumberFormat(locale).format(count)}</TabCount>
                    </button>
                  ))}
                </div>
                {source === 'eudic' && eudic ? (
                  <p className="flex flex-wrap gap-x-3 text-caption text-text-muted">
                    <span>
                      {eudic.mode === 'shuffle' && eudic.batch
                        ? m(message('tools.batch', { index: eudic.batch.index + 1, total: eudic.batch.count }))
                        : m(message('tools.latest', {}))}
                    </span>
                    {eudic.sourceLabelMessage
                      ? m(eudic.sourceLabelMessage)
                      : eudic.source === 'database'
                        ? m(message('tools.eudicSource', {}))
                        : eudic.sourceLabel}
                    {eudic.importedAt
                      ? ' ' +
                        m(
                          message('tools.imported', {
                            date: relativeCalendarDayLabel(eudic.importedAt, new Date(), locale),
                          }),
                        )
                      : ''}
                  </p>
                ) : null}
                {source === 'ai' && data.phrases.entries.length > 0 ? (
                  <p className="text-[12px] leading-[16px] text-text-muted">{m(message('wordPhrases.order', {}))}</p>
                ) : null}
              </div>
              {error ? (
                <InlineNotice tone="error">{m(message('tools.staleFailed', { error: m(error.message) }))}</InlineNotice>
              ) : null}
              {data.readErrors.length > 0 ? (
                <InlineNotice tone="error">
                  {m(message('tools.readErrors', {}))}
                  {data.readErrors.map((e) => (
                    <p key={e.source}>
                      {m(e.failure?.message ?? message('productError.toolsSourceReadFailed', { source: e.source }))}
                    </p>
                  ))}
                </InlineNotice>
              ) : null}
              {source === 'ai' ? (
                <PhrasesSection
                  phrases={data.phrases}
                  onLoadMore={() => void loadMorePhrases()}
                  loadingMore={loadingMore === 'phrases'}
                />
              ) : (
                <EudicSection
                  eudic={data.eudic}
                  onLoadMore={() => void loadMoreEudic()}
                  loadingMore={loadingMore === 'eudic'}
                />
              )}
            </>
          )}
        </div>
      </div>
    </PageScaffold>
  );
}
