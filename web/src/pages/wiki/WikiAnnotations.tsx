import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

import { message } from '../../../../src/shared/i18n/messages';
import { Button } from '../../components/ui/Button';
import { Pill } from '../../components/ui/Pill';
import { TextArea } from '../../components/ui/TextField';
import { cn } from '../../lib/cn';
import {
  postWikiSuggestion,
  wikiRequestId,
  WikiWriteError,
  type WikiPageBoardView,
  type WikiSuggestionView,
} from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { wikiDate } from './wikiFormat';

export interface WikiDraft {
  readonly paragraphId: string;
  readonly start: number;
  readonly end: number;
  readonly quote: string;
  readonly sectionHeading: string | null;
}

export function changedPieces(before: string, after: string): { text: string; added: boolean }[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);
  const marks: boolean[] = new Array<boolean>(b.length).fill(true);
  if (a.length > 0 && b.length > 0 && a.length * b.length <= 1_000_000) {
    const width = b.length + 1;
    const lengths = new Uint16Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        lengths[i * width + j] =
          a[i] === b[j]
            ? lengths[(i + 1) * width + j + 1]! + 1
            : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        marks[j] = false;
        i += 1;
        j += 1;
      } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) i += 1;
      else j += 1;
    }
  }
  const pieces: { text: string; added: boolean }[] = [];
  const push = (text: string, added: boolean) => {
    if (!text) return;
    const last = pieces[pieces.length - 1];
    if (last && last.added === added) last.text += text;
    else pieces.push({ text, added });
  };
  for (let k = 1; k < b.length - 1; k += 1) {
    if (marks[k]) continue;
    let end = k;
    while (end < b.length && !marks[end]) end += 1;
    if (end - k <= 2 && marks[k - 1] && end < b.length && marks[end]) marks.fill(true, k, end);
    k = end - 1;
  }
  push(after.slice(0, head), false);
  for (let k = 0; k < b.length; k += 1) push(b[k]!, marks[k]!);
  push(after.slice(after.length - tail), false);
  return pieces;
}

const CARD = 'flex flex-col rounded-md bg-surface px-[18px] py-[16px]';
const EDGE = 'shadow-[inset_0_0_0_1px_var(--border-strong)]';
const LABEL = 'text-[12px] leading-[18px] text-text-muted';

function failureText(suggestion: WikiSuggestionView, m: ReturnType<typeof useMessage>): string {
  if (suggestion.note) return suggestion.note;
  switch (suggestion.error) {
    case 'deadline':
      return m(message('wiki.note.failedDeadline', {}));
    case 'switched-off':
      return m(message('wiki.note.failedOff', {}));
    case 'no-result':
      return m(message('wiki.note.failedNoResult', {}));
    default:
      return m(message('wiki.note.failedTask', {}));
  }
}

function writeErrorText(err: unknown, m: ReturnType<typeof useMessage>): string {
  if (err instanceof WikiWriteError) {
    if (err.code === 'stale-version') return m(message('wiki.note.stale', {}));
    if (err.code === 'suggestions-off') return m(message('wiki.note.off', {}));
    if (err.code === 'suggestions-busy') return m(message('wiki.note.busy', {}));
  }
  return m(message('wiki.note.writeFailed', {}));
}

function QuoteLine({ suggestion, page }: { suggestion: WikiSuggestionView; page: WikiPageBoardView }) {
  const m = useMessage();
  if (suggestion.kind === 'find-source') {
    const citation = page.allCitations.find((entry) => entry.id === suggestion.citationId);
    return (
      <span className="min-w-0 flex-1 text-[13px] leading-[20px] text-accent-text">
        {m(message('wiki.note.quoteSource', { n: citation?.number ?? 0, title: suggestion.quote }))}
      </span>
    );
  }
  return (
    <span className="min-w-0 flex-1 text-[13px] leading-[20px] text-accent-text">
      {m(
        message('wiki.note.quote', {
          section: suggestion.sectionHeading ?? m(message('wiki.note.lead', {})),
          quote: suggestion.quote,
        }),
      )}
    </span>
  );
}

function StatusChip({ status }: { status: WikiSuggestionView['status'] }) {
  const m = useMessage();
  if (status === 'proposed') {
    return (
      <Pill sev="warn" className="shrink-0">
        {m(message('wiki.note.statusProposed', {}))}
      </Pill>
    );
  }
  if (status === 'working') {
    return (
      <Pill className="shrink-0">
        <Loader2 aria-hidden className="size-[10px] animate-spin text-accent-text" />
        {m(message('wiki.note.statusWorking', {}))}
      </Pill>
    );
  }
  return <Pill className="shrink-0">{m(message('wiki.note.statusFailed', {}))}</Pill>;
}

function Comment({ suggestion, dated }: { suggestion: WikiSuggestionView; dated: boolean }) {
  const m = useMessage();
  if (suggestion.kind === 'find-source') {
    return <p className="text-[14px] leading-[22px] text-text">{m(message('wiki.note.findSourceAsk', {}))}</p>;
  }
  return (
    <div className="flex flex-col gap-[4px]">
      <span className={LABEL}>
        {dated
          ? m(message('wiki.note.yoursDated', { date: wikiDate(suggestion.createdAt, m) }))
          : m(message('wiki.note.yours', {}))}
      </span>
      <p className="whitespace-pre-line text-[14px] leading-[22px] text-text">{suggestion.comment}</p>
    </div>
  );
}

function SuggestionCard({
  suggestion,
  page,
  onChanged,
}: {
  suggestion: WikiSuggestionView;
  page: WikiPageBoardView;
  onChanged: (pageChanged: boolean) => void;
}) {
  const m = useMessage();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const proposal = suggestion.proposal;
  const act = async (action: 'accept' | 'reject' | 'redo') => {
    setBusy(action);
    setError(null);
    try {
      await postWikiSuggestion(
        `suggestions/${encodeURIComponent(suggestion.id)}/${action}`,
        action === 'redo'
          ? { requestId: wikiRequestId(), attempts: suggestion.attempts }
          : { requestId: wikiRequestId(), proposalId: proposal?.id },
      );
      onChanged(action === 'accept');
    } catch (err) {
      setError(writeErrorText(err, m));
      onChanged(err instanceof WikiWriteError && err.code === 'stale-version');
    } finally {
      setBusy(null);
    }
  };
  const proposed = suggestion.status === 'proposed' && proposal;
  const change = proposal ? changedPieces(proposal.before, proposal.after) : null;
  return (
    <div
      data-wiki-note={suggestion.status}
      className={cn(
        CARD,
        proposed ? 'gap-[14px] shadow-[inset_0_0_0_1.5px_var(--action-border)]' : cn('gap-[10px]', EDGE),
      )}
    >
      <div className="flex items-center gap-[10px]">
        <QuoteLine suggestion={suggestion} page={page} />
        <StatusChip status={suggestion.status} />
      </div>
      <Comment suggestion={suggestion} dated={!proposed} />
      {proposed && change ? (
        <div className="flex flex-col gap-[8px] border-t border-border pt-[14px]">
          <span className={LABEL}>
            {suggestion.kind === 'find-source'
              ? m(message('wiki.note.foundSource', {}))
              : m(message('wiki.note.change', {}))}
          </span>
          <div className="flex flex-col gap-[4px] rounded-xs bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[10px]">
            <span className={LABEL}>{m(message('wiki.note.before', {}))}</span>
            <p className="whitespace-pre-line text-[13px] leading-[22px] text-text-secondary">{proposal.before}</p>
          </div>
          <div className="flex flex-col gap-[4px] rounded-xs bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[12px] py-[10px]">
            <span className={LABEL}>{m(message('wiki.note.after', {}))}</span>
            <p className="whitespace-pre-line text-[13px] leading-[22px] text-text">
              {change.map((piece, index) =>
                piece.added ? (
                  <span key={index} className="font-semibold text-positive">
                    {piece.text}
                  </span>
                ) : (
                  piece.text
                ),
              )}
            </p>
          </div>
          {proposal.citations.length > 0 ? (
            <span className={LABEL}>
              {m(
                message('wiki.note.basis', {
                  refs: proposal.citations
                    .map((citation) => m(message('wiki.cite.marker', { n: citation.number })))
                    .join(''),
                }),
              )}
            </span>
          ) : null}
          {proposal.stale ? (
            <p className="text-[12px] leading-[18px] text-warning">{m(message('wiki.note.stale', {}))}</p>
          ) : null}
        </div>
      ) : null}
      {suggestion.status === 'failed' ? (
        <div className="flex flex-col gap-[2px] border-t border-border pt-[12px]">
          <span className="text-[13px] font-semibold leading-[20px] text-text">
            {m(message('wiki.note.failed', {}))}
          </span>
          <span className={LABEL}>{failureText(suggestion, m)}</span>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-[12px] leading-[18px] text-danger-text">
          {error}
        </p>
      ) : null}
      {suggestion.status !== 'working' ? (
        <div className="flex items-center justify-end gap-[10px]">
          <Button busy={busy === 'redo'} disabled={busy !== null} onClick={() => void act('redo')}>
            {m(message('wiki.note.redo', {}))}
          </Button>
          {proposed ? (
            <>
              <Button busy={busy === 'reject'} disabled={busy !== null} onClick={() => void act('reject')}>
                {m(message('wiki.note.reject', {}))}
              </Button>
              <Button
                variant="primary"
                busy={busy === 'accept'}
                disabled={busy !== null || proposal.stale}
                onClick={() => void act('accept')}
              >
                {m(message('wiki.note.accept', {}))}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function DraftCard({
  draft,
  pageId,
  onCancel,
  onSubmitted,
  narrow,
}: {
  draft: WikiDraft;
  pageId: string;
  onCancel: () => void;
  onSubmitted: () => void;
  narrow: boolean;
}) {
  const m = useMessage();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const requestId = useRef(wikiRequestId());
  useEffect(() => {
    ref.current?.focus({ preventScroll: !narrow });
    if (narrow) ref.current?.scrollIntoView({ block: 'center' });
  }, [draft, narrow]);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await postWikiSuggestion(`pages/${encodeURIComponent(pageId)}/suggestions`, {
        requestId: requestId.current,
        kind: 'comment',
        paragraphId: draft.paragraphId,
        start: draft.start,
        end: draft.end,
        comment: text.trim(),
      });
      onSubmitted();
    } catch (err) {
      setError(writeErrorText(err, m));
      requestId.current = wikiRequestId();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-wiki-note="draft" className={cn(CARD, 'gap-[12px]', EDGE)}>
      <span className="text-[13px] leading-[20px] text-accent-text">
        {m(
          message('wiki.note.quote', {
            section: draft.sectionHeading ?? m(message('wiki.note.lead', {})),
            quote: draft.quote,
          }),
        )}
      </span>
      <TextArea
        ref={ref}
        value={text}
        rows={3}
        maxLength={1000}
        placeholder={m(message('wiki.note.placeholder', {}))}
        aria-label={m(message('wiki.note.placeholder', {}))}
        onChange={(event) => setText(event.target.value)}
        className="text-[14px] leading-[22px]"
        wrapperClassName="min-h-[72px] focus-within:shadow-[inset_0_0_0_1.5px_var(--accent-text)]"
      />
      {error ? (
        <p role="alert" className="text-[12px] leading-[18px] text-danger-text">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-[10px]">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          {m(message('wiki.note.cancel', {}))}
        </Button>
        <Button variant="primary" busy={busy} disabled={!text.trim()} onClick={() => void submit()}>
          {m(message('wiki.note.submit', {}))}
        </Button>
      </div>
    </div>
  );
}

export function WikiAnnotations({
  page,
  suggestions,
  enabled,
  draft,
  narrow,
  onCancelDraft,
  onChanged,
}: {
  page: WikiPageBoardView;
  suggestions: readonly WikiSuggestionView[];
  enabled: boolean;
  draft: WikiDraft | null;
  narrow: boolean;
  onCancelDraft: () => void;
  onChanged: (pageChanged: boolean) => void;
}) {
  const m = useMessage();
  const count = (status: WikiSuggestionView['status']) => suggestions.filter((entry) => entry.status === status).length;
  const parts = [
    count('proposed') > 0 ? m(message('wiki.note.countProposed', { n: count('proposed') })) : null,
    count('working') > 0 ? m(message('wiki.note.countWorking', { n: count('working') })) : null,
    count('failed') > 0 ? m(message('wiki.note.countFailed', { n: count('failed') })) : null,
  ].filter((part): part is string => part !== null);
  const rank = { proposed: 0, working: 1, failed: 2, accepted: 3, rejected: 3 } as const;
  const ordered = [...suggestions].sort((a, b) => rank[a.status] - rank[b.status]);
  return (
    <aside
      data-wiki-side="annotations"
      className={cn(
        'flex flex-col gap-[16px]',
        narrow ? 'border-t border-border pt-[20px]' : 'w-[400px] shrink-0 pt-[4px]',
      )}
    >
      <div className="flex items-baseline justify-between gap-[12px]">
        <h2
          className={cn(
            'font-semibold text-text',
            narrow ? 'text-[15px] leading-[22px]' : 'text-[13px] leading-[18px]',
          )}
        >
          {m(message('wiki.note.title', {}))}
        </h2>
        {parts.length > 0 ? (
          <span className="text-[12px] leading-[18px] text-text-muted">
            {parts.join(m(message('wiki.note.countJoin', {})))}
          </span>
        ) : null}
      </div>
      {!enabled ? <p className={LABEL}>{m(message('wiki.note.off', {}))}</p> : null}
      {ordered
        .filter((suggestion) => suggestion.status === 'proposed')
        .map((suggestion) => (
          <SuggestionCard key={suggestion.id} suggestion={suggestion} page={page} onChanged={onChanged} />
        ))}
      {draft ? (
        <DraftCard
          key={`${draft.paragraphId}:${draft.start}:${draft.end}`}
          draft={draft}
          pageId={page.id}
          onCancel={onCancelDraft}
          onSubmitted={() => {
            onCancelDraft();
            onChanged(false);
          }}
          narrow={narrow}
        />
      ) : null}
      {ordered
        .filter((suggestion) => suggestion.status !== 'proposed')
        .map((suggestion) => (
          <SuggestionCard key={suggestion.id} suggestion={suggestion} page={page} onChanged={onChanged} />
        ))}
      {!draft && ordered.length === 0 && enabled ? <p className={LABEL}>{m(message('wiki.note.empty', {}))}</p> : null}
    </aside>
  );
}
