import { useEffect, useState } from 'react';

import { message } from '../../../../src/shared/i18n/messages';
import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { MarkdownText } from '../../components/ui/MarkdownText';
import { Pill } from '../../components/ui/Pill';
import { TextLink } from '../../components/ui/TextLink';
import { useIsNarrow } from '../../components/ui/PageScaffold';
import { cn } from '../../lib/cn';
import {
  useWikiCitation,
  useWikiParagraph,
  type WikiCitationDetail,
  type WikiCitationSummary,
} from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { wikiDate, wikiDateTime, wikiSnapshotPath, wikiSourcePath } from './wikiFormat';

export function KindTag({ kind, framed = false }: { kind: WikiCitationSummary['kind']; framed?: boolean }) {
  const m = useMessage();
  const label = m(message(`wiki.kind.${kind}`, {}));
  if (kind === 'unsourced') return <Pill sev="warn">{label}</Pill>;
  if (!framed) return <Pill>{label}</Pill>;
  return (
    <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-[4px] bg-surface px-[6px] text-[12px] leading-[20px] text-text-secondary shadow-[inset_0_0_0_1px_var(--border-strong)]">
      {label}
    </span>
  );
}

function Header({ kind, title, onClose }: { kind: WikiCitationSummary['kind']; title: string; onClose: () => void }) {
  const m = useMessage();
  return (
    <div className="flex items-center gap-[10px] max-md:gap-[8px]">
      <KindTag kind={kind} framed />
      <span className="min-w-0 flex-1 text-[13px] leading-[20px] text-text-secondary">{title}</span>
      <DisclosureToggle expanded onToggle={onClose} className="shrink-0 self-center">
        {m(message('wiki.cite.collapse', {}))}
      </DisclosureToggle>
    </div>
  );
}

function LibraryBody({
  detail,
  pageId,
  onClose,
}: {
  detail: Extract<WikiCitationDetail, { kind: 'library' }>;
  pageId: string;
  onClose: () => void;
}) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const [shown, setShown] = useState<number | null>(detail.n);
  useEffect(() => setShown(detail.n), [detail.n]);
  const neighbour = useWikiParagraph(
    detail.docId !== null && shown !== null && shown !== detail.n ? detail.docId : null,
    shown,
  );
  const text = shown === detail.n ? detail.text : (neighbour.data?.text ?? '');
  const title =
    shown === null
      ? `${detail.docTitle}，${m(message('wiki.cite.sourceChanged', {}))}`
      : m(
          message('wiki.cite.paragraph', {
            title: narrow ? detail.book || detail.docTitle : detail.docTitle,
            n: shown + 1,
          }),
        );
  const step = shown !== null && detail.docId !== null;
  const previous = step && shown > 0 ? () => setShown(shown - 1) : null;
  const next = step && shown < detail.total - 1 ? () => setShown(shown + 1) : null;
  const open =
    detail.docId !== null ? (
      <TextLink intent="go" to={wikiSourcePath(detail.docId, shown, pageId)}>
        {m(message('wiki.cite.openSource', {}))}
      </TextLink>
    ) : null;
  const moves = (
    <>
      {previous ? (
        <TextLink intent="action" onClick={previous}>
          {m(message('wiki.cite.previous', {}))}
        </TextLink>
      ) : null}
      {next ? (
        <TextLink intent="action" onClick={next}>
          {m(message('wiki.cite.next', {}))}
        </TextLink>
      ) : null}
    </>
  );
  return (
    <>
      <Header kind="library" title={title} onClose={onClose} />
      <p className="whitespace-pre-line text-[15px] leading-[28px] text-text">{text}</p>
      {narrow ? (
        <div className="flex flex-col items-end gap-[6px]">
          <div className="flex justify-end gap-[18px]">{moves}</div>
          {open}
        </div>
      ) : (
        <div className="flex justify-end gap-[20px]">
          {moves}
          {open}
        </div>
      )}
    </>
  );
}

function ConversationBody({
  detail,
  onClose,
}: {
  detail: Extract<WikiCitationDetail, { kind: 'conversation' }>;
  onClose: () => void;
}) {
  const m = useMessage();
  return (
    <>
      <Header
        kind="conversation"
        title={m(message('wiki.cite.conversationAt', { at: wikiDateTime(detail.at, m), topic: detail.topic }))}
        onClose={onClose}
      />
      {detail.turns.map((turn, index) => (
        <div key={index} className="flex gap-[14px]">
          <span className="w-[36px] shrink-0 text-[14px] leading-[24px] text-text-muted">
            {m(message(turn.role === 'user' ? 'wiki.cite.you' : 'wiki.cite.assistant', {}))}
          </span>
          <MarkdownText density="bubble" className="min-w-0 flex-1 text-[14px] leading-[24px] text-text">
            {turn.text}
          </MarkdownText>
        </div>
      ))}
      {detail.fullConversation ? (
        <div className="flex justify-end">
          <TextLink
            intent="go"
            to={`/sessions?session=${encodeURIComponent(detail.fullConversation.sessionId)}&messageId=${encodeURIComponent(detail.fullConversation.messageId)}`}
          >
            {m(message('wiki.cite.fullConversation', {}))}
          </TextLink>
        </div>
      ) : null}
    </>
  );
}

function ExternalBody({
  detail,
  pageId,
  onClose,
}: {
  detail: Extract<WikiCitationDetail, { kind: 'external' }>;
  pageId: string;
  onClose: () => void;
}) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const snapshot = (
    <TextLink intent="go" to={wikiSnapshotPath(detail.snapshotId, pageId)}>
      {m(message('wiki.cite.fullSnapshot', {}))}
    </TextLink>
  );
  const inLody = detail.link ? (
    <TextLink intent="external" href={detail.link}>
      {m(message('wiki.cite.openInLody', {}))}
    </TextLink>
  ) : null;
  return (
    <>
      <Header
        kind="external"
        title={
          narrow
            ? wikiDateTime(detail.at, m)
            : m(message('wiki.cite.conversationAt', { at: wikiDateTime(detail.at, m), topic: detail.sessionTitle }))
        }
        onClose={onClose}
      />
      {narrow ? <p className="text-[12px] leading-[18px] text-text-secondary">{detail.sessionTitle}</p> : null}
      {detail.turns.map((turn, index) => (
        <div key={index} className="flex gap-[14px] max-md:flex-col max-md:gap-[2px]">
          <span className="w-[36px] shrink-0 text-[14px] leading-[24px] text-text-muted max-md:w-auto max-md:text-[12px] max-md:leading-[18px]">
            {turn.role === 'user'
              ? m(message('wiki.cite.you', {}))
              : narrow
                ? turn.author
                : m(message('wiki.cite.assistant', {}))}
          </span>
          <MarkdownText density="bubble" className="min-w-0 flex-1 text-[14px] leading-[24px] text-text">
            {turn.text}
          </MarkdownText>
        </div>
      ))}
      {narrow ? (
        <div className="flex flex-col items-end gap-[6px]">
          {snapshot}
          {inLody}
        </div>
      ) : (
        <div className="flex justify-end gap-[20px]">
          {inLody}
          {snapshot}
        </div>
      )}
    </>
  );
}

export function CitationPanel({
  citation,
  pageId,
  onClose,
}: {
  citation: WikiCitationSummary;
  pageId: string;
  onClose: () => void;
}) {
  const m = useMessage();
  const read = useWikiCitation(citation.id);
  const detail = read.data;
  let body;
  if (!detail) {
    body = (
      <>
        <Header kind={citation.kind} title={citation.title} onClose={onClose} />
        <p className="text-[13px] leading-[20px] text-text-muted">
          {read.error ? m(message('wiki.cite.readFailed', {})) : '…'}
        </p>
      </>
    );
  } else if (detail.kind === 'library') {
    body = <LibraryBody detail={detail} pageId={pageId} onClose={onClose} />;
  } else if (detail.kind === 'conversation') {
    body = <ConversationBody detail={detail} onClose={onClose} />;
  } else if (detail.kind === 'external') {
    body = <ExternalBody detail={detail} pageId={pageId} onClose={onClose} />;
  } else if (detail.kind === 'web') {
    body = (
      <>
        <Header
          kind="web"
          title={m(message('wiki.cite.fetched', { title: detail.pageTitle, date: wikiDate(detail.fetchedAt, m) }))}
          onClose={onClose}
        />
        <p className="whitespace-pre-line text-[15px] leading-[28px] text-text">{detail.text}</p>
        <div className="flex justify-end">
          <TextLink intent="external" href={detail.url}>
            {m(message('wiki.cite.openLink', {}))}
          </TextLink>
        </div>
      </>
    );
  } else {
    body = <Header kind="unsourced" title={detail.note} onClose={onClose} />;
  }
  return (
    <div
      data-citation-panel={citation.number}
      className={cn(
        'flex flex-col rounded-md bg-hover px-[20px] py-[16px] max-md:px-[16px] max-md:py-[14px]',
        detail?.kind === 'conversation' || detail?.kind === 'external' ? 'gap-[12px]' : 'gap-[10px]',
      )}
    >
      {body}
    </div>
  );
}
