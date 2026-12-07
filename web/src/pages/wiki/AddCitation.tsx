import { useEffect, useRef, useState, type ReactNode } from 'react';

import { message } from '../../../../src/shared/i18n/messages';
import { Button } from '../../components/ui/Button';
import { Radio, RadioGroup } from '../../components/ui/Choice';
import { SearchField, TextField } from '../../components/ui/TextField';
import {
  searchWiki,
  writeWiki,
  WikiWriteError,
  wikiRequestId,
  type WikiCitationSummary,
  type WikiConversationHitView,
  type WikiLibraryHitView,
  type WikiPageBoardView,
  type WikiWebFetchResult,
} from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { KindTag } from './CitationPanel';
import { wikiDate, wikiDateTime } from './wikiFormat';

type Tab = 'existing' | 'web' | 'library' | 'conversation';
const TABS: readonly Tab[] = ['existing', 'web', 'library', 'conversation'];

function Choices({
  value,
  onChange,
  label,
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  children: ReactNode;
}) {
  return (
    <RadioGroup
      value={value}
      onValueChange={onChange}
      aria-label={label}
      className="flex max-h-[320px] flex-col gap-[2px] overflow-auto"
    >
      {children}
    </RadioGroup>
  );
}

function Row({
  value,
  selected,
  meta,
  children,
}: {
  value: string;
  selected: boolean;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={cn('rounded-sm px-[12px] py-[10px]', selected && 'bg-hover')}>
      <Radio value={value}>
        <span className="flex min-w-0 flex-1 gap-[12px] max-md:flex-col max-md:gap-[2px]">
          {meta ? (
            <span className="w-[150px] shrink-0 whitespace-pre-line text-[13px] leading-[20px] text-text-secondary">
              {meta}
            </span>
          ) : null}
          <span className="line-clamp-3 min-w-0 flex-1 text-[14px] leading-[22px] text-text">{children}</span>
        </span>
      </Radio>
    </div>
  );
}

function useSearch<T>(kind: 'library' | 'conversations', query: string) {
  const [state, setState] = useState<{ hits: T[]; busy: boolean; failed: boolean }>({
    hits: [],
    busy: false,
    failed: false,
  });
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setState({ hits: [], busy: false, failed: false });
      return;
    }
    const controller = new AbortController();
    setState((current) => ({ ...current, busy: true }));
    const timer = setTimeout(() => {
      searchWiki<T>(kind, q, controller.signal)
        .then((hits) => setState({ hits, busy: false, failed: false }))
        .catch(() => {
          if (!controller.signal.aborted) setState({ hits: [], busy: false, failed: true });
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [kind, query]);
  return state;
}

export function AddCitation({
  page,
  quote,
  onCancel,
  onAdd,
}: {
  page: WikiPageBoardView;
  quote: string;
  onCancel: () => void;
  onAdd: (citation: WikiCitationSummary) => void;
}) {
  const m = useMessage();
  const [tab, setTab] = useState<Tab>(page.citations.length > 0 ? 'existing' : 'web');
  const [picked, setPicked] = useState('');
  const [query, setQuery] = useState('');
  const [url, setUrl] = useState('');
  const [web, setWeb] = useState<WikiWebFetchResult | null>(null);
  const [fetching, setFetching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(wikiRequestId());
  const library = useSearch<WikiLibraryHitView>('library', tab === 'library' ? query : '');
  const turns = useSearch<WikiConversationHitView>('conversations', tab === 'conversation' ? query : '');

  const switchTab = (next: Tab) => {
    setTab(next);
    setPicked('');
    setQuery('');
    setError(null);
  };

  const fetchPage = async () => {
    setFetching(true);
    setError(null);
    setPicked('');
    try {
      setWeb(await writeWiki<WikiWebFetchResult>('POST', 'web/fetch', { url: url.trim() }));
    } catch (err) {
      setWeb(null);
      setError(
        err instanceof WikiWriteError && err.code === 'url-refused'
          ? m(message('wiki.add.urlRefused', {}))
          : m(message('wiki.add.fetchFailed', {})),
      );
    } finally {
      setFetching(false);
    }
  };

  const add = async () => {
    if (tab === 'existing') {
      const citation = page.citations.find((entry) => entry.id === picked);
      if (citation) onAdd(citation);
      return;
    }
    let body: Record<string, unknown>;
    if (tab === 'web' && web) body = { kind: 'web', snapshotId: web.snapshotId, n: Number(picked) };
    else if (tab === 'library') {
      const hit = library.hits[Number(picked)]!;
      body = { kind: 'library', docId: hit.docId, n: hit.n };
    } else {
      const hit = turns.hits[Number(picked)]!;
      body = { kind: 'conversation', sessionId: hit.sessionId, turns: [{ dir: hit.dir, seq: hit.seq }] };
    }
    setBusy(true);
    setError(null);
    try {
      const { citation } = await writeWiki<{ citation: WikiCitationSummary }>(
        'POST',
        `pages/${encodeURIComponent(page.id)}/citations`,
        { ...body, requestId: requestId.current },
      );
      onAdd(citation);
    } catch {
      setError(m(message('wiki.add.failed', {})));
      requestId.current = wikiRequestId();
    } finally {
      setBusy(false);
    }
  };

  const status = (busyNow: boolean, failed: boolean, count: number) =>
    busyNow ? (
      <p className="text-[13px] leading-[20px] text-text-muted">{m(message('wiki.add.searching', {}))}</p>
    ) : failed || (query.trim() && count === 0) ? (
      <p className="text-[13px] leading-[20px] text-text-muted">{m(message('wiki.add.noResults', {}))}</p>
    ) : null;

  const label = m(message(`wiki.add.${tab}`, {}));
  let body: ReactNode;
  if (tab === 'existing') {
    body = (
      <Choices value={picked} onChange={setPicked} label={label}>
        {page.citations.map((citation) => (
          <Row
            key={citation.id}
            value={citation.id}
            selected={picked === citation.id}
            meta={
              <span className="inline-flex items-center gap-[8px]">
                <span className="text-link">{m(message('wiki.cite.marker', { n: citation.number }))}</span>
                <KindTag kind={citation.kind} />
              </span>
            }
          >
            {citation.kind === 'conversation' && citation.at
              ? m(message('wiki.cite.conversationTitle', { date: wikiDate(citation.at, m), title: citation.title }))
              : citation.title}
          </Row>
        ))}
      </Choices>
    );
  } else if (tab === 'web') {
    body = (
      <>
        <div className="flex items-center gap-[12px]">
          <TextField
            value={url}
            type="url"
            inputMode="url"
            placeholder={m(message('wiki.add.urlPlaceholder', {}))}
            aria-label={m(message('wiki.add.urlPlaceholder', {}))}
            onChange={(event) => setUrl(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && url.trim() && !event.nativeEvent.isComposing) void fetchPage();
            }}
            wrapperClassName="min-w-0 flex-1"
          />
          <Button variant="secondary" busy={fetching} disabled={!url.trim()} onClick={() => void fetchPage()}>
            {m(message(fetching ? 'wiki.add.fetching' : 'wiki.add.fetch', {}))}
          </Button>
        </div>
        {web ? (
          <>
            <p className="text-[13px] leading-[20px] text-text-secondary">
              {m(message('wiki.cite.fetched', { title: web.title, date: wikiDate(web.fetchedAt, m) }))}
            </p>
            {web.truncated ? (
              <p className="text-[12px] leading-[18px] text-text-muted">{m(message('wiki.add.truncated', {}))}</p>
            ) : null}
            <Choices value={picked} onChange={setPicked} label={web.title}>
              {web.paragraphs.map((paragraph) => (
                <Row key={paragraph.n} value={String(paragraph.n)} selected={picked === String(paragraph.n)}>
                  {paragraph.text}
                </Row>
              ))}
            </Choices>
          </>
        ) : null}
      </>
    );
  } else {
    const hits = tab === 'library' ? library : turns;
    body = (
      <>
        <SearchField
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPicked('');
          }}
          placeholder={m(message(tab === 'library' ? 'wiki.add.librarySearch' : 'wiki.add.conversationSearch', {}))}
          aria-label={m(message(tab === 'library' ? 'wiki.add.librarySearch' : 'wiki.add.conversationSearch', {}))}
          autoFocus
        />
        {status(hits.busy, hits.failed, hits.hits.length)}
        <Choices value={picked} onChange={setPicked} label={label}>
          {tab === 'library'
            ? library.hits.map((hit, index) => (
                <Row
                  key={`${hit.docId}:${hit.n}`}
                  value={String(index)}
                  selected={picked === String(index)}
                  meta={m(message('wiki.add.paragraphMeta', { title: hit.title ?? hit.book, n: hit.n + 1 }))}
                >
                  {hit.text}
                </Row>
              ))
            : turns.hits.map((hit, index) => (
                <Row
                  key={`${hit.sessionId}:${hit.dir}:${hit.seq}`}
                  value={String(index)}
                  selected={picked === String(index)}
                  meta={m(message('wiki.add.turnMeta', { time: wikiDateTime(hit.timestamp, m), topic: hit.topic }))}
                >
                  {m(
                    message('wiki.add.turn', {
                      who: m(message(hit.role === 'user' ? 'wiki.cite.you' : 'wiki.cite.assistant', {})),
                      text: hit.text,
                    }),
                  )}
                </Row>
              ))}
        </Choices>
      </>
    );
  }

  return (
    <div
      role="dialog"
      aria-label={m(message('wiki.add.title', { quote }))}
      data-wiki-add={tab}
      className="flex flex-col gap-[14px] rounded-lg bg-surface p-[20px] shadow-[0_0_0_1px_var(--border-strong),0_8px_24px_rgb(9_9_11/0.12)]"
    >
      <h3 className="text-[14px] font-semibold leading-[22px] text-text">{m(message('wiki.add.title', { quote }))}</h3>
      <div
        role="tablist"
        aria-label={m(message('wiki.add.tabs', {}))}
        className="flex flex-wrap gap-x-[20px] gap-y-[8px]"
      >
        {TABS.map((entry) => (
          <button
            key={entry}
            type="button"
            role="tab"
            aria-selected={tab === entry}
            onClick={() => switchTab(entry)}
            className={cn(
              'flex flex-col gap-[6px] text-[13px] leading-[18px] outline-none focus-visible:outline-2 focus-visible:outline-accent',
              tab === entry ? 'font-semibold text-text' : 'text-text-muted hover:text-text',
            )}
          >
            {m(message(`wiki.add.${entry}`, {}))}
            <span className={cn('h-[2px] rounded-[1px]', tab === entry ? 'bg-accent' : 'bg-transparent')} />
          </button>
        ))}
      </div>
      {body}
      {error ? (
        <p role="alert" className="text-[12px] leading-[18px] text-danger-text">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-[12px]">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          {m(message('wiki.add.cancel', {}))}
        </Button>
        <Button variant="primary" busy={busy} disabled={picked === ''} onClick={() => void add()}>
          {m(message('wiki.add.add', {}))}
        </Button>
      </div>
    </div>
  );
}
