import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui/Notice';
import { PageScaffold, useIsNarrow } from '../../components/ui/PageScaffold';
import { Pill } from '../../components/ui/Pill';
import { SearchField } from '../../components/ui/TextField';
import { TextLink } from '../../components/ui/TextLink';
import { useWikiNetwork, useWikiPages, type WikiPageListItem } from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { WikiNetwork } from './WikiNetwork';
import { WIKI_LODY_PATH, wikiDate, wikiPagePath } from './wikiFormat';

const SEARCH_DELAY_MS = 250;

function Row({
  page,
  active,
  narrow,
  onActive,
}: {
  page: WikiPageListItem;
  active: boolean;
  narrow: boolean;
  onActive: (pageId: string) => void;
}) {
  const m = useMessage();
  const title = (
    <span className="flex min-w-0 items-center gap-[8px]">
      <span
        className={cn('font-semibold text-text', narrow ? 'text-[14px] leading-[20px]' : 'text-[13px] leading-[18px]')}
      >
        {page.title}
      </span>
      {page.backfilled ? <Pill>{m(message('wiki.list.backfilled', {}))}</Pill> : null}
    </span>
  );
  const summary = page.summary ? (
    <span className={cn('text-[12px] text-text-secondary', narrow ? 'leading-[18px]' : 'leading-[17px]')}>
      {page.summary}
    </span>
  ) : null;
  return (
    <li>
      <Link
        to={wikiPagePath(page.id)}
        data-wiki-row={page.id}
        data-active={active ? 'true' : undefined}
        onMouseEnter={narrow ? undefined : () => onActive(page.id)}
        onFocus={() => onActive(page.id)}
        className={cn(
          'focus-ring flex rounded-sm outline-none transition-colors hover:bg-hover',
          active && 'bg-hover',
          narrow ? 'flex-col gap-[2px] p-[12px]' : 'items-start gap-[12px] px-[12px] py-[10px]',
        )}
      >
        {narrow ? (
          <>
            <span className="flex justify-between gap-[8px]">
              {title}
              <span className="shrink-0 text-[12px] leading-[20px] text-text-muted">{wikiDate(page.updatedAt, m)}</span>
            </span>
            {summary}
          </>
        ) : (
          <>
            <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
              {title}
              {summary}
            </span>
            <span className="w-[72px] shrink-0 text-right text-[12px] leading-[18px] text-text-muted">
              {wikiDate(page.updatedAt, m)}
            </span>
          </>
        )}
      </Link>
    </li>
  );
}

export function WikiList() {
  const m = useMessage();
  const narrow = useIsNarrow();
  const [params, setParams] = useSearchParams();
  const query = params.get('q') ?? '';
  const focus = params.get('focus');
  const [draft, setDraft] = useState(query);
  useEffect(() => {
    if (draft.trim() === query) return undefined;
    const timer = setTimeout(() => {
      const next = new URLSearchParams(params);
      if (draft.trim()) next.set('q', draft.trim());
      else next.delete('q');
      setParams(next, { replace: true });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft, query, params, setParams]);
  const pages = useWikiPages(query);
  const network = useWikiNetwork();
  const list = pages.data?.pages ?? null;
  const graph = network.data ?? null;
  const [chosen, setChosen] = useState<string | null>(null);
  const known = (id: string | null) => (id && graph?.pages.some((page) => page.id === id) ? id : null);
  const active = known(chosen) ?? known(focus) ?? list?.[0]?.id ?? graph?.pages[0]?.id ?? null;

  const count =
    list && !query && list.length > 0
      ? graph
        ? m(
            message('wiki.list.summary', {
              pages: m(message('wiki.list.pages', { n: list.length })),
              links: m(message('wiki.list.links', { n: graph.links.length })),
            }),
          )
        : m(message('wiki.list.count', { n: list.length }))
      : null;

  const networkView =
    graph && graph.pages.length > 0 ? (
      <WikiNetwork network={graph} active={active} onActive={setChosen} centred={known(focus)} narrow={narrow} />
    ) : network.error && list && list.length > 0 ? (
      <div className={cn('flex items-center justify-center', narrow ? 'w-full' : 'h-[660px] min-w-0 flex-1')}>
        <ErrorState title={m(message('wiki.network.readFailed', {}))} />
      </div>
    ) : null;

  const rows =
    list === null ? (
      pages.error ? (
        <ErrorState title={m(message('wiki.page.readFailed', {}))} />
      ) : (
        <Skeleton label={m(message('wiki.title', {}))} />
      )
    ) : list.length === 0 ? (
      query ? (
        <EmptyState title={m(message('wiki.list.noMatch', { query }))} />
      ) : (
        <EmptyState
          title={m(message('wiki.list.emptyTitle', {}))}
          description={m(message('wiki.list.emptyBody', {}))}
        />
      )
    ) : (
      <ul className="flex flex-col gap-[2px]" data-wiki-list>
        {list.map((page) => (
          <Row key={page.id} page={page} active={page.id === active} narrow={narrow} onActive={setChosen} />
        ))}
      </ul>
    );
  const empty = list !== null && list.length === 0 && !query;

  return (
    <PageScaffold data-view="wiki-list">
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex flex-col gap-[16px] px-[20px] pb-[56px] pt-[18px] md:gap-[24px] md:px-[64px] md:pt-[36px]">
          <header className="flex flex-col gap-[16px] md:flex-row md:items-end">
            <div className="flex min-w-0 flex-1 flex-col gap-[2px] md:gap-[4px]">
              <h1 className="text-[23px] font-semibold leading-[32px] text-text">{m(message('wiki.title', {}))}</h1>
              {count ? <p className="text-[12px] leading-[18px] text-text-muted md:text-[13px]">{count}</p> : null}
            </div>
            <TextLink intent="go" to={WIKI_LODY_PATH} className="shrink-0 md:pb-[7px]">
              {m(message('wiki.lody.entry', {}))}
            </TextLink>
            <SearchField
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={m(message('wiki.list.search', {}))}
              aria-label={m(message('wiki.list.search', {}))}
              wrapperClassName="w-full md:w-[320px] md:shrink-0"
            />
          </header>
          {empty ? (
            rows
          ) : narrow ? (
            <>
              {networkView}
              {rows}
            </>
          ) : (
            <div className="-ml-[12px] flex items-start gap-[32px]">
              <div className="w-[440px] shrink-0">{rows}</div>
              {networkView ? <div className="sticky top-0 flex min-w-0 flex-1">{networkView}</div> : null}
            </div>
          )}
        </div>
      </div>
    </PageScaffold>
  );
}
