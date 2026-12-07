import { Fragment, useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { message } from '../../../../src/shared/i18n/messages';
import { EmptyState, ErrorState, Skeleton } from '../../components/ui/Notice';
import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { PageScaffold, useIsNarrow } from '../../components/ui/PageScaffold';
import { Segment } from '../../components/ui/Segment';
import { TextLink } from '../../components/ui/TextLink';
import { Tooltip } from '../../components/ui/Tooltip';
import { cn } from '../../lib/cn';
import {
  postWikiSuggestion,
  useWikiPage,
  useWikiSuggestions,
  WikiNotFound,
  wikiRequestId,
  type WikiCitationSummary,
  type WikiPageBoardView,
  type WikiPageView,
  type WikiParagraphView,
  type WikiSuggestionView,
} from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { BlockEditor } from './BlockEditor';
import { ChangeLog } from './ChangeLog';
import { CitationPanel, KindTag } from './CitationPanel';
import { WikiAnnotations, type WikiDraft } from './WikiAnnotations';
import { WikiSidebar } from './WikiSidebar';
import { WIKI_ROOT, wikiDate, wikiDateTime } from './wikiFormat';

function CitationMarker({
  citation,
  open,
  onToggle,
}: {
  citation: WikiCitationSummary | null;
  open: boolean;
  onToggle: () => void;
}) {
  const m = useMessage();
  if (!citation) return <span className="text-text-muted">{m(message('wiki.cite.unknown', {}))}</span>;
  const button = (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={m(message('wiki.cite.label', { n: citation.number }))}
      data-cite={citation.number}
      className={cn(
        'rounded-[3px] text-link outline-none hover:underline hover:decoration-1 hover:underline-offset-[3px] focus-visible:outline-2 focus-visible:outline-accent',
        open && 'font-bold underline decoration-1 underline-offset-[3px]',
      )}
    >
      {m(message('wiki.cite.marker', { n: citation.number }))}
    </button>
  );
  if (citation.kind !== 'external') return button;
  return (
    <Tooltip
      content={
        <span className="flex flex-col">
          <span>{m(message('wiki.cite.externalTip', { at: citation.at ? wikiDateTime(citation.at, m) : '' }))}</span>
          <span>{citation.title}</span>
        </span>
      }
    >
      {button}
    </Tooltip>
  );
}

type Segments = WikiPageView['sections'][number]['paragraphs'][number]['segments'];

type MarkerRun =
  | { readonly key: string; readonly text: string }
  | { readonly key: string; readonly citations: readonly WikiCitationSummary[] | null };

function markerRuns(segments: Segments): MarkerRun[] {
  const runs: MarkerRun[] = [];
  segments.forEach((segment, index) => {
    if ('text' in segment) {
      runs.push({ key: String(index), text: segment.text });
      return;
    }
    const previous = runs[runs.length - 1];
    if (
      segment.citation &&
      previous &&
      'citations' in previous &&
      previous.citations &&
      previous.citations[0]!.number === segment.citation.number
    ) {
      const citation = segment.citation;
      if (!previous.citations.some((entry) => entry.id === citation.id)) {
        runs[runs.length - 1] = { key: previous.key, citations: [...previous.citations, citation] };
      }
      return;
    }
    runs.push({ key: String(index), citations: segment.citation ? [segment.citation] : null });
  });
  return runs;
}

function byNumber(citations: readonly WikiCitationSummary[]): WikiCitationSummary[][] {
  const groups = new Map<number, WikiCitationSummary[]>();
  for (const citation of citations) {
    const group = groups.get(citation.number);
    if (group) {
      if (!group.some((entry) => entry.id === citation.id)) group.push(citation);
    } else groups.set(citation.number, [citation]);
  }
  return [...groups.values()];
}

function groupKey(citations: readonly WikiCitationSummary[]): string {
  return citations.map((citation) => citation.id).join(',');
}

export function Breadcrumb({ items }: { items: readonly { label: string; to?: string }[] }) {
  const m = useMessage();
  return (
    <nav className="flex min-w-0 items-center gap-[12px] text-[13px] leading-[18px]">
      {items.map((item, index) => (
        <Fragment key={index}>
          {index > 0 ? <span className="text-text-muted">{m(message('wiki.crumbSeparator', {}))}</span> : null}
          {item.to ? (
            <Link
              to={item.to}
              className="truncate text-link hover:underline hover:decoration-1 hover:underline-offset-[3px]"
            >
              {item.label}
            </Link>
          ) : (
            <span className="truncate text-text-secondary">{item.label}</span>
          )}
        </Fragment>
      ))}
    </nav>
  );
}

function textPoint(node: Node, offset: number): { paragraph: string; at: number } | null {
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
  const piece = element?.closest('[data-o]');
  const paragraph = element?.closest('[data-paragraph]')?.getAttribute('data-paragraph');
  if (!piece || !paragraph) return null;
  const base = Number(piece.getAttribute('data-o'));
  return { paragraph, at: node.nodeType === Node.TEXT_NODE ? base + offset : base };
}

function TextRun({
  text,
  start,
  ranges,
}: {
  text: string;
  start: number;
  ranges: readonly (readonly [number, number])[];
}) {
  const end = start + text.length;
  const cuts = new Set([start, end]);
  for (const [from, to] of ranges) {
    if (from > start && from < end) cuts.add(from);
    if (to > start && to < end) cuts.add(to);
  }
  const points = [...cuts].sort((a, b) => a - b);
  return (
    <>
      {points.slice(0, -1).map((from, index) => {
        const to = points[index + 1]!;
        const marked = ranges.some(([a, b]) => a < to && b > from);
        return (
          <span
            key={from}
            data-o={from}
            data-sentence={`${start}:${end}`}
            className={cn(
              marked &&
                'text-accent-text underline decoration-2 [text-underline-position:from-font] underline-offset-auto',
            )}
          >
            {text.slice(from - start, to - start)}
          </span>
        );
      })}
    </>
  );
}

function ArticleBody({
  page,
  annotate,
  suggestions,
  enabled,
  onChanged,
  onFindSource,
}: {
  page: WikiPageBoardView;
  annotate: boolean;
  suggestions: readonly WikiSuggestionView[];
  enabled: boolean;
  onChanged: (pageChanged: boolean) => void;
  onFindSource: (citationId: string) => Promise<void>;
}) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState<WikiDraft | null>(null);
  const [finding, setFinding] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => {
    if (!annotate) setDraft(null);
    else setEditing(null);
  }, [annotate]);
  const logOpen = params.get('log') === '1';
  const setLog = (open: boolean) => {
    const next = new URLSearchParams(params);
    if (open) next.set('log', '1');
    else next.delete('log');
    setParams(next, { replace: true });
  };
  const headingOf = new Map<string, string | null>();
  for (const section of page.sections) for (const p of section.paragraphs) headingOf.set(p.id, section.heading);
  const textOf = (paragraphId: string) => {
    for (const section of page.sections) {
      const found = section.paragraphs.find((p) => p.id === paragraphId);
      if (found) return found.segments.map((segment) => ('text' in segment ? segment.text : '')).join('');
    }
    return '';
  };
  const openDraft = (paragraphId: string, from: number, to: number) => {
    const text = textOf(paragraphId);
    while (from < to && /\s/.test(text[from]!)) from += 1;
    while (to > from && /\s/.test(text[to - 1]!)) to -= 1;
    if (to <= from) return;
    setDraft({
      paragraphId,
      start: from,
      end: to,
      quote: text.slice(from, to),
      sectionHeading: headingOf.get(paragraphId) ?? null,
    });
  };
  const onMark = (event: MouseEvent<HTMLElement>) => {
    if (!annotate || (event.target as Element).closest('button, a')) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      const a = textPoint(range.startContainer, range.startOffset);
      const b = textPoint(range.endContainer, range.endOffset);
      if (a && b && a.paragraph === b.paragraph && b.at > a.at) openDraft(a.paragraph, a.at, b.at);
      return;
    }
    const piece = (event.target as Element).closest('[data-sentence]');
    const paragraph = piece?.closest('[data-paragraph]')?.getAttribute('data-paragraph');
    if (!piece || !paragraph) return;
    const [from, to] = piece.getAttribute('data-sentence')!.split(':').map(Number);
    openDraft(paragraph, from!, to!);
  };
  const openId = params.get('cite');
  const openAt = params.get('at');
  const toggle = useCallback(
    (key: string, at: string) => {
      const next = new URLSearchParams(params);
      if (openId === key && openAt === at) {
        next.delete('cite');
        next.delete('at');
      } else {
        next.set('cite', key);
        next.set('at', at);
      }
      setParams(next, { replace: true });
    },
    [params, setParams, openId, openAt],
  );
  const close = useCallback(() => {
    const next = new URLSearchParams(params);
    next.delete('cite');
    next.delete('at');
    setParams(next, { replace: true });
  }, [params, setParams]);
  const panelAt = (at: string): ReactNode => {
    if (openAt !== at || openId === null) return null;
    const citations = [...new Set(openId.split(','))]
      .map((id) => page.allCitations.find((entry) => entry.id === id))
      .filter((entry): entry is WikiCitationSummary => entry !== undefined);
    if (citations.length === 0) return null;
    return (
      <div className="flex flex-col gap-[8px]" data-citation-group={citations.length}>
        {citations.map((citation) => (
          <CitationPanel key={citation.id} citation={citation} pageId={page.id} onClose={close} />
        ))}
      </div>
    );
  };
  const marker = (citations: readonly WikiCitationSummary[] | null, at: string, key: string) => (
    <CitationMarker
      key={key}
      citation={citations?.[0] ?? null}
      open={citations !== null && openId === groupKey(citations) && openAt === at}
      onToggle={() => citations && toggle(groupKey(citations), at)}
    />
  );
  const usedByNumber = new Map<number, WikiCitationSummary[]>();
  for (const group of byNumber([
    ...page.sections.flatMap((section) =>
      section.paragraphs.flatMap((p) =>
        p.segments.flatMap((segment) => ('citation' in segment && segment.citation ? [segment.citation] : [])),
      ),
    ),
    ...page.questions.flatMap((question) => question.citations),
  ])) {
    usedByNumber.set(group[0]!.number, group);
  }
  const paragraph = (view: WikiParagraphView) => {
    const { id, segments } = view;
    if (editing === id) {
      return (
        <BlockEditor
          key={id}
          page={page}
          paragraph={view}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            onChanged(true);
          }}
        />
      );
    }
    const ranges: (readonly [number, number])[] = annotate
      ? suggestions
          .filter((entry) => entry.paragraphId === id && entry.start !== null && entry.end !== null)
          .map((entry) => [entry.start!, entry.end!] as const)
      : [];
    if (annotate && draft?.paragraphId === id) ranges.push([draft.start, draft.end]);
    let offset = 0;
    return (
      <Fragment key={id}>
        <p
          className={cn('text-[15px] leading-[28px] text-text', annotate && 'cursor-text')}
          data-paragraph={id}
          onDoubleClick={(event) => {
            if (annotate || editing !== null || (event.target as Element).closest('button, a')) return;
            window.getSelection()?.removeAllRanges();
            setEditing(id);
          }}
        >
          {markerRuns(segments).map((run) => {
            if (!('text' in run)) return marker(run.citations, id, run.key);
            const start = offset;
            offset += run.text.length;
            return annotate ? (
              <TextRun key={run.key} text={run.text} start={start} ranges={ranges} />
            ) : (
              <Fragment key={run.key}>{run.text}</Fragment>
            );
          })}
        </p>
        {panelAt(id)}
      </Fragment>
    );
  };
  const findingFor = (citationId: string) =>
    suggestions.find((entry) => entry.kind === 'find-source' && entry.citationId === citationId);
  const findSource = (citation: WikiCitationSummary) => {
    if (citation.kind !== 'unsourced') return null;
    const open = findingFor(citation.id);
    if (open?.status === 'working') {
      return (
        <span className="shrink-0 text-[13px] leading-[24px] text-text-muted">
          {m(message('wiki.note.findingSource', {}))}
        </span>
      );
    }
    if (open?.status === 'proposed') return null;
    return (
      <button
        type="button"
        disabled={finding !== null || !enabled}
        onClick={() => {
          setFinding(citation.id);
          void onFindSource(citation.id).finally(() => setFinding(null));
        }}
        className="w-fit shrink-0 text-[13px] leading-[24px] text-accent-text outline-none hover:underline hover:decoration-1 hover:underline-offset-[3px] focus-visible:outline-2 focus-visible:outline-accent disabled:text-text-disabled"
      >
        {m(message('wiki.note.findSource', {}))}
      </button>
    );
  };
  const annotations = (
    <WikiAnnotations
      page={page}
      suggestions={suggestions}
      enabled={enabled}
      draft={draft}
      narrow={narrow}
      onCancelDraft={() => setDraft(null)}
      onChanged={onChanged}
    />
  );
  const date = wikiDate(page.updatedAt, m);
  const talked = page.sidebar.talked;
  const meta = page.subtitle
    ? talked > 0
      ? m(message('wiki.page.subtitleUpdatedTalked', { subtitle: page.subtitle, date, n: talked }))
      : m(message('wiki.page.subtitleUpdated', { subtitle: page.subtitle, date }))
    : talked > 0
      ? m(message('wiki.page.updatedTalked', { date, n: talked }))
      : m(message('wiki.page.updated', { date }));
  const answered = page.questions.filter((question) => question.answered);

  return (
    <div className="flex flex-col gap-[26px] md:flex-row md:items-start md:gap-[64px]">
      <article
        onMouseUp={onMark}
        className="flex w-full min-w-0 max-w-[720px] flex-col gap-[22px] md:flex-[0_1_720px] md:gap-[26px]"
      >
        <header className="flex flex-col gap-[6px] md:gap-[8px]">
          <h1 className="text-[23px] font-semibold leading-[32px] text-text">{page.title}</h1>
          <p className="text-[12px] leading-[18px] text-text-muted md:text-[13px] md:leading-[20px]">{meta}</p>
        </header>
        {page.sections.map((section) =>
          section.heading === null ? (
            <div key={section.id} className="flex flex-col gap-[12px]">
              {section.paragraphs.map(paragraph)}
            </div>
          ) : (
            <section key={section.id} className="flex flex-col gap-[6px]">
              <h2 className="text-[19px] font-semibold leading-[28px] text-text">{section.heading}</h2>
              {section.paragraphs.map(paragraph)}
            </section>
          ),
        )}
        {answered.length > 0 ? (
          <section className="flex flex-col gap-[6px]">
            <h2 className="text-[19px] font-semibold leading-[28px] text-text">
              {m(message('wiki.page.questions', {}))}
            </h2>
            {answered.map((question) => (
              <Fragment key={question.id}>
                <div className="flex gap-[16px] max-md:flex-col max-md:gap-0">
                  <span className="w-[88px] shrink-0 text-[13px] leading-[30px] text-text-muted">
                    {wikiDate(question.askedOn, m)}
                  </span>
                  <p className="min-w-0 flex-1 text-[15px] leading-[28px] text-text">
                    {question.question}
                    {question.answer ?? ''}
                    {byNumber(question.citations).map((group) => marker(group, question.id, group[0]!.id))}
                  </p>
                </div>
                {panelAt(question.id)}
              </Fragment>
            ))}
          </section>
        ) : null}
        {narrow ? annotate ? annotations : <WikiSidebar page={page} narrow /> : null}
        {page.citations.length > 0 ? (
          <section className="flex flex-col gap-[12px] border-t border-border pt-[20px] md:gap-[10px] md:pt-[24px]">
            <h2 className="text-[15px] font-semibold leading-[22px] text-text">
              {m(message('wiki.page.citations', {}))}
            </h2>
            {page.citations.map((citation) => {
              const at = `list-${citation.number}`;
              const title =
                citation.kind === 'conversation' && citation.at
                  ? m(message('wiki.cite.conversationTitle', { date: wikiDate(citation.at, m), title: citation.title }))
                  : citation.title;
              const number = (
                <span className="w-[24px] shrink-0 text-[13px] leading-[24px]">
                  {marker(usedByNumber.get(citation.number) ?? [citation], at, citation.id)}
                </span>
              );
              return (
                <Fragment key={citation.id}>
                  {narrow ? (
                    <div className="flex gap-[10px]">
                      {number}
                      <div className="flex min-w-0 flex-1 flex-col items-start gap-[4px]">
                        <KindTag kind={citation.kind} />
                        <span className="text-[13px] leading-[20px] text-text-secondary">{title}</span>
                        {findSource(citation)}
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-[12px]">
                      {number}
                      <span className="flex w-[72px] shrink-0">
                        <KindTag kind={citation.kind} />
                      </span>
                      <span className="min-w-0 flex-1 text-[13px] leading-[24px] text-text-secondary">{title}</span>
                      {findSource(citation)}
                    </div>
                  )}
                  {panelAt(at)}
                </Fragment>
              );
            })}
          </section>
        ) : null}
        {logOpen ? (
          <ChangeLog
            key={page.version}
            pageId={page.id}
            onClose={() => setLog(false)}
            onReverted={() => onChanged(true)}
          />
        ) : (
          <div className="flex items-center justify-between gap-[20px]">
            <p className="text-[13px] leading-[20px] text-text-muted">
              {page.changeCount > 0
                ? m(message('wiki.page.createdChanged', { date: wikiDate(page.createdAt, m), n: page.changeCount }))
                : m(message('wiki.page.created', { date: wikiDate(page.createdAt, m) }))}
            </p>
            <DisclosureToggle expanded={false} onToggle={() => setLog(true)} className="self-center">
              {m(message('wiki.changes.open', {}))}
            </DisclosureToggle>
          </div>
        )}
      </article>
      {narrow ? null : annotate ? annotations : <WikiSidebar page={page} narrow={false} />}
    </div>
  );
}

function ModeSwitch({ annotate, count }: { annotate: boolean; count: number }) {
  const m = useMessage();
  const [params, setParams] = useSearchParams();
  return (
    <Segment
      className="shrink-0"
      value={annotate ? 'annotate' : 'read'}
      onChange={(value) => {
        const next = new URLSearchParams(params);
        if (value === 'annotate') next.set('mode', 'annotate');
        else next.delete('mode');
        setParams(next, { replace: true });
      }}
      options={[
        { value: 'read', label: m(message('wiki.mode.read', {})) },
        {
          value: 'annotate',
          label: (
            <span className="inline-flex items-center gap-[6px]">
              {m(message('wiki.mode.annotate', {}))}
              {count > 0 ? (
                <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent-text px-[5px] text-[11px] font-semibold leading-[14px] text-on-accent">
                  {count}
                </span>
              ) : null}
            </span>
          ),
        },
      ]}
    />
  );
}

export function WikiArticle({ pageId }: { pageId: string }) {
  const m = useMessage();
  const narrow = useIsNarrow();
  const read = useWikiPage(pageId);
  const page = read.data;
  const title = m(message('wiki.title', {}));
  const [params, setParams] = useSearchParams();
  const annotate = params.get('mode') === 'annotate';
  const [polling, setPolling] = useState(false);
  const notes = useWikiSuggestions(page ? pageId : null, polling);
  const suggestions = notes.data?.suggestions ?? [];
  const working = suggestions.some((entry) => entry.status === 'working');
  useEffect(() => setPolling(working), [working]);
  const refreshNotes = notes.refresh;
  const refreshPage = read.refresh;
  const onChanged = useCallback(
    (pageChanged: boolean) => {
      void refreshNotes();
      if (pageChanged) void refreshPage();
    },
    [refreshNotes, refreshPage],
  );
  const onFindSource = useCallback(
    async (citationId: string) => {
      try {
        await postWikiSuggestion(`pages/${encodeURIComponent(pageId)}/suggestions`, {
          requestId: wikiRequestId(),
          kind: 'find-source',
          citationId,
        });
      } finally {
        const next = new URLSearchParams(params);
        next.set('mode', 'annotate');
        setParams(next, { replace: true });
        void refreshNotes();
      }
    },
    [pageId, params, setParams, refreshNotes],
  );
  return (
    <PageScaffold data-view="wiki-page">
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="flex flex-col gap-[22px] px-[20px] pb-[56px] pt-[18px] md:gap-[40px] md:px-[64px] md:pt-[36px]">
          <div className="flex items-center justify-between gap-[12px]">
            <Breadcrumb
              items={
                narrow || !page
                  ? [{ label: title, to: WIKI_ROOT }]
                  : [{ label: title, to: WIKI_ROOT }, { label: page.title }]
              }
            />
            {page ? <ModeSwitch annotate={annotate} count={suggestions.length} /> : null}
          </div>
          {page ? (
            <ArticleBody
              page={page}
              annotate={annotate}
              suggestions={suggestions}
              enabled={notes.data?.enabled ?? true}
              onChanged={onChanged}
              onFindSource={onFindSource}
            />
          ) : read.error instanceof WikiNotFound ? (
            <EmptyState
              title={m(message('wiki.page.notFound', {}))}
              action={
                <TextLink intent="go" to={WIKI_ROOT}>
                  {title}
                </TextLink>
              }
            />
          ) : read.error ? (
            <ErrorState title={m(message('wiki.page.readFailed', {}))} />
          ) : (
            <Skeleton label={title} />
          )}
        </div>
      </div>
    </PageScaffold>
  );
}
