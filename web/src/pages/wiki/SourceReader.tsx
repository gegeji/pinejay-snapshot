import { useEffect, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { BackLink } from '../../components/ui/BackLink';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui/Notice';
import { PageScaffold, useIsNarrow } from '../../components/ui/PageScaffold';
import { cn } from '../../lib/cn';
import { useWikiSource, WikiNotFound, type WikiSourceUse } from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { Breadcrumb } from './WikiArticle';
import { WIKI_ROOT, wikiPagePath } from './wikiFormat';

export function SourceReader({ docId }: { docId: string }) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const [params, setParams] = useSearchParams();
  const read = useWikiSource(docId);
  const source = read.data;
  const pParam = params.get('p');
  const focus = pParam !== null && /^\d+$/.test(pParam) ? Number(pParam) : null;
  const fromPage = params.get('from');
  const uses = source?.uses ?? [];
  const sectionName = (use: WikiSourceUse) => use.section ?? m(message('wiki.reader.lead', {}));
  const selected =
    uses.find((use) => use.n === focus && use.pageId === fromPage) ?? uses.find((use) => use.n === focus) ?? null;
  const origin = uses.find((use) => use.pageId === fromPage) ?? selected ?? uses[0] ?? null;
  const cited = useMemo(() => new Set(uses.map((use) => use.n).filter((n): n is number => n !== null)), [uses]);

  useEffect(() => {
    if (focus === null || !source) return;
    const element = document.querySelector(`[data-source-paragraph="${focus}"]`);
    if (element && typeof (element as HTMLElement).scrollIntoView === 'function') {
      (element as HTMLElement).scrollIntoView({ block: 'center' });
    }
  }, [focus, source]);

  const choose = (use: WikiSourceUse) => {
    if (use.n === null) return;
    const next = new URLSearchParams(params);
    next.set('p', String(use.n));
    next.set('from', use.pageId);
    setParams(next, { replace: true });
  };

  const title = m(message('wiki.title', {}));
  const crumbs = origin
    ? [
        { label: title, to: WIKI_ROOT },
        { label: origin.pageTitle, to: wikiPagePath(origin.pageId) },
        { label: m(message('wiki.reader.crumb', {})) },
      ]
    : [{ label: title, to: WIKI_ROOT }, { label: m(message('wiki.reader.crumb', {})) }];

  return (
    <PageScaffold data-view="wiki-source">
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex flex-col gap-[22px] px-[20px] pb-[56px] pt-[18px] md:gap-[36px] md:px-[64px] md:pt-[28px]">
          <div className="flex items-center gap-[12px]">
            {narrow ? null : <Breadcrumb items={crumbs} />}
            <span className="flex-1" />
            {origin ? <BackLink to={wikiPagePath(origin.pageId)}>{origin.pageTitle}</BackLink> : null}
          </div>
          {!source ? (
            read.error instanceof WikiNotFound ? (
              <EmptyState title={m(message('wiki.reader.notFound', {}))} />
            ) : read.error ? (
              <ErrorState title={m(message('wiki.page.readFailed', {}))} />
            ) : (
              <Skeleton label={title} />
            )
          ) : (
            <div className="flex flex-col gap-[28px] md:flex-row md:items-start md:gap-[72px]">
              <article className="flex w-full max-w-[720px] flex-col gap-[22px] md:w-[720px] md:shrink-0">
                <header className="flex flex-col gap-[8px]">
                  <h1 className="text-[23px] font-semibold leading-[32px] text-text">{source.title}</h1>
                  <p className="text-[13px] leading-[20px] text-text-muted">{source.book}</p>
                </header>
                {source.paragraphs.map((text, n) => {
                  const isFocus = n === focus;
                  return (
                    <div
                      key={n}
                      data-source-paragraph={n}
                      className={cn(
                        'flex flex-col',
                        isFocus && 'gap-[10px] rounded-md bg-item-current px-[18px] py-[14px]',
                        !isFocus && cited.has(n) && 'rounded-md bg-accent-soft px-[18px] py-[12px]',
                      )}
                    >
                      <p className="whitespace-pre-line text-[15px] leading-[28px] text-text">{text}</p>
                      {isFocus && selected ? (
                        <Link
                          to={wikiPagePath(selected.pageId)}
                          className="w-fit text-[13px] leading-[20px] text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]"
                        >
                          {m(
                            message('wiki.reader.citedBy', {
                              page: selected.pageTitle,
                              section: sectionName(selected),
                            }),
                          )}
                        </Link>
                      ) : null}
                    </div>
                  );
                })}
              </article>
              {uses.length > 0 ? (
                <aside className="flex w-full flex-col gap-[14px] md:w-[340px] md:shrink-0 md:pt-[8px]">
                  <h2 className="text-[13px] font-semibold leading-[18px] text-text">
                    {m(message('wiki.reader.uses', {}))}
                  </h2>
                  {uses.map((use) => {
                    const active = use === selected;
                    return (
                      <button
                        key={`${use.citationId}-${use.sentence}`}
                        type="button"
                        onClick={() => choose(use)}
                        disabled={use.n === null}
                        aria-current={active || undefined}
                        className={cn(
                          'focus-ring flex flex-col gap-[2px] rounded-sm py-[9px] text-left outline-none',
                          active ? 'bg-item-current px-[12px]' : 'pl-[15px] pr-[12px] hover:bg-hover',
                        )}
                      >
                        <span
                          className={cn('text-[14px] leading-[22px]', active ? 'font-semibold text-text' : 'text-link')}
                        >
                          {m(message('wiki.reader.use', { page: use.pageTitle, section: sectionName(use) }))}
                        </span>
                        {use.sentence ? (
                          <span className="text-[12px] leading-[18px] text-text-muted">{use.sentence}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </aside>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </PageScaffold>
  );
}
