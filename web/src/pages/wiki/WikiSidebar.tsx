import { Link } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import type { WikiPageBoardView } from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { TextLink } from '../../components/ui/TextLink';
import { Pill } from '../../components/ui/Pill';
import { entityHref, occurrenceHref } from '../chronicle/statementRead';
import { WikiMiniNetwork } from './WikiMiniNetwork';
import { wikiDate, wikiNetworkPath, wikiPagePath, wikiSnapshotPath } from './wikiFormat';

function joinSummaries(summaries: readonly string[], separator: string): string {
  return summaries.reduce((text, summary, index) => {
    if (index === 0) return summary;
    const joiner = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*\s*$/u.test(text) ? separator.replace(/\S/gu, '') : separator;
    return text + joiner + summary;
  }, '');
}

function Heading({ children, narrow }: { children: string; narrow: boolean }) {
  return (
    <h2 className={cn('font-semibold text-text', narrow ? 'text-[15px] leading-[22px]' : 'text-[13px] leading-[18px]')}>
      {children}
    </h2>
  );
}

export function WikiSidebar({ page, narrow }: { page: WikiPageBoardView; narrow: boolean }) {
  const m = useMessage();
  const neighbours = page.sidebar.neighborhood;
  const direct = neighbours.filter((node) => node.level === 1);
  const open = page.questions
    .filter((question) => !question.answered)
    .sort((a, b) => (a.askedOn < b.askedOn ? 1 : a.askedOn > b.askedOn ? -1 : 0));
  const mentions = narrow ? [] : page.sidebar.mentions;

  const related =
    direct.length > 0 ? (
      <section
        data-wiki-side="related"
        className={cn('flex flex-col', narrow ? 'gap-[12px] border-t border-border pt-[20px]' : 'gap-[14px]')}
      >
        <div className="flex items-center justify-between">
          <Heading narrow={narrow}>{m(message('wiki.page.related', {}))}</Heading>
          <span className={narrow ? 'text-[13px] leading-[20px]' : 'text-[13px] leading-[18px]'}>
            <TextLink intent="go" to={wikiNetworkPath(page.id)}>
              {m(message('wiki.side.wholeNetwork', {}))}
            </TextLink>
          </span>
        </div>
        <WikiMiniNetwork title={page.title} neighbours={neighbours} narrow={narrow} />
        <div className={cn('flex flex-col', narrow ? 'gap-[10px]' : 'gap-[12px] pt-[2px]')}>
          {direct.map((node) => (
            <div key={node.pageId} className="flex flex-col gap-[2px]">
              <Link
                to={wikiPagePath(node.pageId)}
                className="w-fit text-[14px] leading-[22px] text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]"
              >
                {node.title}
              </Link>
              <span className="text-[12px] leading-[18px] text-text-muted">{node.reason}</span>
            </div>
          ))}
        </div>
      </section>
    ) : null;

  const linked = page.sidebar.entities ?? [];
  const entities =
    linked.length > 0 ? (
      <section
        data-wiki-side="entities"
        className={cn(
          'flex flex-col',
          narrow ? 'gap-[10px]' : 'gap-[12px]',
          narrow && !related && 'border-t border-border pt-[20px]',
        )}
      >
        <Heading narrow={narrow}>{m(message('wiki.side.entities', {}))}</Heading>
        <div className={cn('flex flex-col', narrow ? 'gap-[10px]' : 'gap-[12px] pt-[2px]')}>
          {linked.map((entity) => (
            <div key={entity.entityId} data-wiki-entity={entity.type} className="flex flex-col gap-[2px]">
              <div className="flex items-center gap-[8px]">
                <Link
                  to={entity.kind === 'occurrence' ? occurrenceHref(entity.entityId) : entityHref(entity.entityId)}
                  className="min-w-0 text-[14px] leading-[22px] text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]"
                >
                  {entity.name}
                </Link>
                <Pill sev="accent" className="rounded-[6px] px-[6px] py-0 text-[11px] leading-[18px]">
                  {m(message(`wiki.entityType.${entity.type}`, {}))}
                </Pill>
              </div>
              <span className="text-[12px] leading-[18px] text-text-muted">{entity.note}</span>
            </div>
          ))}
        </div>
      </section>
    ) : null;

  const questions =
    open.length > 0 ? (
      <section
        data-wiki-side="open"
        className={cn(
          'flex flex-col',
          narrow ? 'gap-[10px]' : 'gap-[12px]',
          narrow && !related && !entities && 'border-t border-border pt-[20px]',
        )}
      >
        <Heading narrow={narrow}>{m(message('wiki.side.open', {}))}</Heading>
        {open.map((question) => (
          <div key={question.id} className="flex flex-col gap-[4px] rounded-md bg-warning-soft px-[14px] py-[12px]">
            <p className="text-[14px] leading-[22px] text-text">{question.question}</p>
            <p className="text-[12px] leading-[18px] text-warning">
              {m(message('wiki.side.asked', { date: wikiDate(question.askedOn, m) }))}
            </p>
          </div>
        ))}
      </section>
    ) : null;

  const talks =
    mentions.length > 0 ? (
      <section data-wiki-side="mentions" className="flex flex-col gap-[14px]">
        <Heading narrow={narrow}>{m(message('wiki.side.mentions', {}))}</Heading>
        <ol className="flex flex-col">
          {mentions.map((mention, index) => {
            const last = index === mentions.length - 1;
            const date = wikiDate(mention.at, m);
            const listJoin = m(message('wiki.side.listJoin', {}));
            const place = [mention.channels.join(listJoin), mention.books.join(listJoin)]
              .filter(Boolean)
              .join(m(message('wiki.side.partJoin', {})));
            return (
              <li key={`${mention.at}-${index}`} className="flex gap-[14px]">
                <span className="flex w-[10px] shrink-0 flex-col items-center pt-[6px]">
                  <span
                    className={cn(
                      'size-[9px] shrink-0 rounded-full',
                      index === 0 ? 'bg-accent-text' : 'bg-surface shadow-[inset_0_0_0_1.5px_var(--color-accent-text)]',
                    )}
                  />
                  {last ? null : <span className="w-px flex-1 bg-border" />}
                </span>
                <div className={cn('flex min-w-0 flex-1 flex-col gap-[2px]', !last && 'pb-[18px]')}>
                  <span className="text-[12px] leading-[18px] text-text-muted">
                    {place ? m(message('wiki.side.mentionMeta', { date, place })) : date}
                  </span>
                  {mention.summaries.length > 0 ? (
                    <span className="text-[14px] leading-[22px] text-text">
                      {joinSummaries(mention.summaries, m(message('wiki.side.summaryJoin', {})))}
                    </span>
                  ) : null}
                  {mention.snapshot ? (
                    <span className="text-[12px] leading-[18px]">
                      <TextLink intent="go" to={wikiSnapshotPath(mention.snapshot.snapshotId, page.id)}>
                        {m(message('wiki.side.backToConversation', {}))}
                      </TextLink>
                    </span>
                  ) : null}
                  {mention.conversation ? (
                    <span className="text-[12px] leading-[18px]">
                      <TextLink
                        intent="go"
                        to={`/sessions?session=${encodeURIComponent(mention.conversation.sessionId)}&messageId=${encodeURIComponent(mention.conversation.messageId)}`}
                      >
                        {m(message('wiki.side.backToConversation', {}))}
                      </TextLink>
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      </section>
    ) : null;

  if (!related && !entities && !questions && !talks) return null;
  if (narrow) {
    return (
      <>
        {related}
        {entities}
        {questions}
      </>
    );
  }
  return (
    <aside data-wiki-sidebar className="flex min-w-[240px] flex-[0_1_400px] flex-col gap-[36px] pt-[4px]">
      {related}
      {entities}
      {questions}
      {talks}
    </aside>
  );
}
