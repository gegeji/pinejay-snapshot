import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { BackLink } from '../../components/ui/BackLink';
import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { MarkdownText } from '../../components/ui/MarkdownText';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui/Notice';
import { PageScaffold, useIsNarrow } from '../../components/ui/PageScaffold';
import { Pill } from '../../components/ui/Pill';
import { TextLink } from '../../components/ui/TextLink';
import { cn } from '../../lib/cn';
import { formatClockTime } from '../../lib/format';
import { useWikiSnapshot, WikiNotFound, type WikiExternalTurnUse } from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { Breadcrumb } from './WikiArticle';
import { WIKI_ROOT, wikiDate, wikiDateTime, wikiPagePath } from './wikiFormat';

const FOLD_AT = 600;

type Turn = NonNullable<ReturnType<typeof useWikiSnapshot>['data']>['turns'][number];

function TurnText({ text }: { text: string }) {
  const m = useMessage();
  const [open, setOpen] = useState(false);
  const first = text.split(/\n\s*\n/)[0] ?? text;
  const folds = text.length > FOLD_AT && first.length < text.length;
  return (
    <>
      <MarkdownText density="bubble" className="min-w-0 text-[15px] leading-[28px] text-text">
        {folds && !open ? first : text}
      </MarkdownText>
      {folds ? (
        <DisclosureToggle expanded={open} onToggle={() => setOpen(!open)} className="w-fit">
          {m(message(open ? 'wiki.cite.collapse' : 'wiki.snapshot.expand', {}))}
        </DisclosureToggle>
      ) : null}
    </>
  );
}

function TurnBlock({ turn }: { turn: Turn }) {
  const m = useMessage();
  const cited = turn.citedBy.length > 0;
  const places = turn.citedBy.map((use) =>
    use.question
      ? m(message('wiki.snapshot.aQuestion', {}))
      : m(message('wiki.snapshot.place', { section: use.section ?? m(message('wiki.reader.lead', {})) })),
  );
  const unique = [...new Set(places)];
  return (
    <div
      data-snapshot-turn={turn.position}
      className={cn(
        'flex flex-col gap-[4px] px-[18px]',
        cited && 'rounded-md bg-item-current py-[14px]',
        turn.basis && !cited && 'rounded-md py-[14px] shadow-[inset_0_0_0_1px_var(--border-strong)]',
      )}
    >
      <div className="flex items-center gap-[10px]">
        <span className="text-[13px] font-semibold leading-[20px] text-text">
          {turn.role === 'user' ? m(message('wiki.cite.you', {})) : turn.author}
        </span>
        <span className="text-[12px] leading-[20px] text-text-muted">{formatClockTime(turn.at)}</span>
        {turn.basis ? <Pill>{m(message('wiki.snapshot.basis', {}))}</Pill> : null}
      </div>
      <TurnText text={turn.text} />
      {turn.basis ? (
        <p className="pt-[6px] text-[13px] leading-[20px] text-text-muted">
          {m(message('wiki.snapshot.basisNote', {}))}
        </p>
      ) : null}
      {cited ? (
        <p className="pt-[6px] text-[13px] leading-[20px] text-link">
          {m(message('wiki.snapshot.citedBy', { places: unique.join(m(message('wiki.side.listJoin', {}))) }))}
        </p>
      ) : null}
    </div>
  );
}

function Skipped({ n }: { n: number }) {
  const m = useMessage();
  return (
    <div className="flex items-center gap-[12px] px-[18px]" data-snapshot-skipped={n}>
      <span className="h-px flex-1 bg-border" />
      <span className="shrink-0 text-[12px] leading-[18px] text-text-muted">
        {m(message('wiki.snapshot.skipped', { n }))}
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

function Field({ label, children }: { label: string; children: string }) {
  return (
    <div className="flex flex-col gap-[2px]">
      <span className="text-[12px] leading-[16px] text-text-muted">{label}</span>
      <span className="text-[14px] leading-[22px] text-text">{children}</span>
    </div>
  );
}

export function SnapshotReader({ snapshotId }: { snapshotId: string }) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const [params] = useSearchParams();
  const fromPage = params.get('from');
  const read = useWikiSnapshot(snapshotId);
  const snapshot = read.data;
  const uses = snapshot?.uses ?? [];
  const origin = uses.find((use) => use.pageId === fromPage) ?? uses[0] ?? null;
  const sectionName = (use: WikiExternalTurnUse) =>
    use.question ? m(message('wiki.page.questions', {})) : (use.section ?? m(message('wiki.reader.lead', {})));
  const title = m(message('wiki.title', {}));
  const crumbLabel = m(message('wiki.snapshot.crumb', { channel: snapshot?.channel ?? 'Lody' }));
  const crumbs = origin
    ? [
        { label: title, to: WIKI_ROOT },
        { label: origin.pageTitle, to: wikiPagePath(origin.pageId) },
        { label: crumbLabel },
      ]
    : [{ label: title, to: WIKI_ROOT }, { label: crumbLabel }];
  const turns = snapshot?.turns ?? [];
  const first = turns[0]?.at ?? null;
  const last = turns[turns.length - 1]?.at ?? null;

  return (
    <PageScaffold data-view="wiki-snapshot">
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex flex-col gap-[22px] px-[20px] pb-[56px] pt-[18px] md:gap-[36px] md:px-[64px] md:pt-[28px]">
          <div className="flex items-center gap-[12px]">
            {narrow ? null : <Breadcrumb items={crumbs} />}
            <span className="flex-1" />
            {origin ? <BackLink to={wikiPagePath(origin.pageId)}>{origin.pageTitle}</BackLink> : null}
          </div>
          {!snapshot ? (
            read.error instanceof WikiNotFound ? (
              <EmptyState title={m(message('wiki.snapshot.notFound', {}))} />
            ) : read.error ? (
              <ErrorState title={m(message('wiki.snapshot.readFailed', {}))} />
            ) : (
              <Skeleton label={title} />
            )
          ) : (
            <div className="flex flex-col gap-[28px] md:flex-row md:items-start md:gap-[72px]">
              <article className="flex w-full max-w-[720px] flex-col gap-[22px] md:w-[720px] md:shrink-0">
                <header className="flex flex-col gap-[8px]">
                  <h1 className="text-[23px] font-semibold leading-[32px] text-text">{snapshot.sessionTitle}</h1>
                  <p className="text-[13px] leading-[20px] text-text-muted">
                    {m(
                      message('wiki.snapshot.meta', {
                        channel: snapshot.channel,
                        date: first ? wikiDate(first, m) : '',
                        n: turns.length,
                      }),
                    )}
                  </p>
                </header>
                {turns.map((turn) => (
                  <div key={turn.position} className="flex flex-col gap-[22px]">
                    {turn.skippedBefore > 0 ? <Skipped n={turn.skippedBefore} /> : null}
                    <TurnBlock turn={turn} />
                  </div>
                ))}
              </article>
              <aside className="flex w-full flex-col gap-[14px] md:w-[340px] md:shrink-0 md:pt-[8px]">
                {uses.length > 0 ? (
                  <>
                    <h2 className="text-[13px] font-semibold leading-[18px] text-text">
                      {m(message('wiki.reader.uses', {}))}
                    </h2>
                    {uses.map((use) => {
                      const active = use === origin;
                      return (
                        <Link
                          key={`${use.citationId}-${use.sentence}`}
                          to={wikiPagePath(use.pageId)}
                          aria-current={active || undefined}
                          className={cn(
                            'focus-ring flex flex-col gap-[2px] rounded-sm py-[9px] outline-none',
                            active ? 'bg-item-current px-[12px]' : 'pl-[15px] pr-[12px] hover:bg-hover',
                          )}
                        >
                          <span
                            className={cn(
                              'text-[14px] leading-[22px]',
                              active ? 'font-semibold text-text' : 'text-link',
                            )}
                          >
                            {m(message('wiki.reader.use', { page: use.pageTitle, section: sectionName(use) }))}
                          </span>
                          {use.sentence ? (
                            <span className="text-[12px] leading-[18px] text-text-muted">{use.sentence}</span>
                          ) : null}
                        </Link>
                      );
                    })}
                  </>
                ) : null}
                <h2
                  className={cn('text-[13px] font-semibold leading-[18px] text-text', uses.length > 0 && 'pt-[18px]')}
                >
                  {m(message('wiki.snapshot.about', {}))}
                </h2>
                <div className="flex flex-col gap-[10px] pl-[15px]">
                  <Field label={m(message('wiki.snapshot.channel', {}))}>{snapshot.channel}</Field>
                  {first && last ? (
                    <Field label={m(message('wiki.snapshot.when', {}))}>
                      {m(message('wiki.snapshot.range', { from: wikiDateTime(first, m), to: formatClockTime(last) }))}
                    </Field>
                  ) : null}
                  <Field label={m(message('wiki.snapshot.imported', {}))}>
                    {m(
                      message('wiki.snapshot.importedValue', {
                        at: wikiDateTime(snapshot.submittedAt, m),
                        n: snapshot.version,
                      }),
                    )}
                  </Field>
                  <span className="pt-[2px] text-[13px] leading-[20px]">
                    <TextLink intent="external" href={snapshot.link}>
                      {m(message('wiki.cite.openInLody', {}))}
                    </TextLink>
                  </span>
                  <p className="text-[12px] leading-[18px] text-text-muted">
                    {m(message('wiki.snapshot.lodyNote', {}))}
                  </p>
                </div>
              </aside>
            </div>
          )}
        </div>
      </div>
    </PageScaffold>
  );
}
