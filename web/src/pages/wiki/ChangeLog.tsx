import { useState, type ReactNode } from 'react';

import { message } from '../../../../src/shared/i18n/messages';
import { DisclosureToggle } from '../../components/ui/DisclosureToggle';
import { ErrorState, Skeleton } from '../../components/ui/Notice';
import { useWikiChanges, writeWiki, WikiWriteError, type WikiChangeView } from '../../hooks/useWiki';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { changedPieces } from './WikiAnnotations';
import { wikiDate } from './wikiFormat';

type M = ReturnType<typeof useMessage>;

function what(change: WikiChangeView, m: M): string {
  switch (change.because.kind) {
    case 'hand-edit':
      return m(message('wiki.changes.handEdited', {}));
    case 'revert':
      return m(
        message('wiki.changes.reverted', {
          date: change.because.revertOfAt ? wikiDate(change.because.revertOfAt, m) : '',
        }),
      );
    case 'agreed':
    case 'requested':
      if (change.sectionId === null) return m(message('wiki.changes.created', {}));
  }
  const summary = change.summary.trim();
  return /[。．.！!？?]$/.test(summary) || !summary ? summary : `${summary}${m(message('wiki.changes.period', {}))}`;
}

function why(change: WikiChangeView, m: M): string {
  const because = change.because;
  switch (because.kind) {
    case 'hand-edit':
      return m(message('wiki.changes.becauseHandEdit', {}));
    case 'revert':
      return m(message('wiki.changes.becauseRevert', {}));
    case 'suggestion':
      return because.comment
        ? m(message('wiki.changes.becauseSuggestion', { comment: because.comment }))
        : m(message('wiki.changes.becauseSuggestionPlain', {}));
    case 'agreed':
      return m(message('wiki.changes.becauseAgreed', {}));
    case 'requested':
      return m(message('wiki.changes.becauseRequested', {}));
    case 'backfill':
      return m(message('wiki.changes.becauseBackfill', {}));
    case 'discussion':
      return because.topic
        ? m(message('wiki.changes.becauseDiscussion', { topic: because.topic }))
        : m(message('wiki.changes.becauseDiscussionPlain', {}));
  }
}

function Line({ change, wide }: { change: WikiChangeView; wide: boolean }) {
  const m = useMessage();
  const section =
    change.sectionId === null
      ? m(message('wiki.changes.whole', {}))
      : change.lead
        ? m(message('wiki.note.lead', {}))
        : (change.section ?? m(message('wiki.note.lead', {})));
  return (
    <span className="flex w-full gap-[16px] text-left max-md:flex-col max-md:gap-[2px]">
      <span className={cn('shrink-0 text-[13px] leading-[24px] text-text-muted', wide ? 'w-[88px]' : 'w-[72px]')}>
        {wikiDate(change.at, m)}
      </span>
      <span className="w-[150px] shrink-0 text-[14px] font-semibold leading-[24px] text-text">{section}</span>
      <span className="min-w-0 flex-1 text-[14px] leading-[24px] text-text">
        {what(change, m)}
        <span className="text-text-muted">{why(change, m)}</span>
      </span>
    </span>
  );
}

function Side({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-[6px] rounded-xs bg-surface px-[16px] py-[14px]">
      <span className="text-[12px] leading-[18px] text-text-muted">{label}</span>
      {children}
    </div>
  );
}

function Opened({ change, onReverted }: { change: WikiChangeView; onReverted: () => void }) {
  const m = useMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const revert = async () => {
    setBusy(true);
    setError(null);
    try {
      await writeWiki('POST', `changes/${encodeURIComponent(change.id)}/revert`, {
        sectionVersion: change.sectionVersion,
      });
      onReverted();
    } catch (err) {
      setError(
        err instanceof WikiWriteError && err.status === 409
          ? m(message('wiki.changes.stale', {}))
          : m(message('wiki.changes.failed', {})),
      );
    } finally {
      setBusy(false);
    }
  };
  const pieces = change.before !== null && change.after !== null ? changedPieces(change.before, change.after) : null;
  return (
    <>
      <div className="flex gap-[16px] max-md:flex-col max-md:gap-[8px]">
        {change.before !== null ? (
          <Side label={m(message('wiki.note.before', {}))}>
            <p className="whitespace-pre-line text-[14px] leading-[26px] text-text-secondary">{change.before}</p>
          </Side>
        ) : null}
        {change.after !== null ? (
          <Side label={m(message('wiki.note.after', {}))}>
            <p className="whitespace-pre-line text-[14px] leading-[26px] text-text">
              {pieces
                ? pieces.map((piece, index) =>
                    piece.added ? (
                      <span key={index} className="font-semibold text-positive">
                        {piece.text}
                      </span>
                    ) : (
                      <span key={index}>{piece.text}</span>
                    ),
                  )
                : change.after}
            </p>
          </Side>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-[12px] leading-[18px] text-danger-text">
          {error}
        </p>
      ) : null}
      {change.revertible ? (
        <div className="flex justify-end gap-[20px]">
          <button
            type="button"
            disabled={busy}
            onClick={() => void revert()}
            className="text-[13px] leading-[20px] text-accent-text outline-none hover:underline hover:decoration-1 hover:underline-offset-[3px] focus-visible:outline-2 focus-visible:outline-accent disabled:text-text-disabled"
          >
            {m(message('wiki.changes.revert', {}))}
          </button>
        </div>
      ) : null}
    </>
  );
}

export function ChangeLog({
  pageId,
  onClose,
  onReverted,
}: {
  pageId: string;
  onClose: () => void;
  onReverted: () => void;
}) {
  const m = useMessage();
  const read = useWikiChanges(pageId);
  const [open, setOpen] = useState<string | null>(null);
  const changes = read.data?.changes ?? null;
  const reverted = () => {
    setOpen(null);
    void read.refresh();
    onReverted();
  };
  return (
    <section data-wiki-changes className="flex flex-col gap-[4px] border-t border-border pt-[20px] md:pt-[24px]">
      <div className="flex items-center gap-[12px] pb-[8px]">
        <h2 className="min-w-0 flex-1 text-[15px] font-semibold leading-[22px] text-text">
          {m(message('wiki.changes.title', {}))}
        </h2>
        <DisclosureToggle expanded onToggle={onClose}>
          {m(message('wiki.changes.collapse', {}))}
        </DisclosureToggle>
      </div>
      {changes === null ? (
        read.error ? (
          <ErrorState title={m(message('wiki.changes.readFailed', {}))} />
        ) : (
          <Skeleton label={m(message('wiki.changes.title', {}))} />
        )
      ) : (
        changes.map((change) => {
          const expandable = change.before !== null || change.after !== null;
          const isOpen = open === change.id && expandable;
          return isOpen ? (
            <div
              key={change.id}
              data-change-open
              className="flex flex-col gap-[14px] rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-[16px] pb-[16px] pt-[10px]"
            >
              <button
                type="button"
                aria-expanded
                onClick={() => setOpen(null)}
                className="outline-none focus-visible:outline-2 focus-visible:outline-accent"
              >
                <Line change={change} wide={false} />
              </button>
              <Opened change={change} onReverted={reverted} />
            </div>
          ) : (
            <button
              key={change.id}
              type="button"
              disabled={!expandable}
              aria-expanded={expandable ? false : undefined}
              onClick={() => setOpen(change.id)}
              className="rounded-sm py-[10px] outline-none enabled:hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default"
            >
              <Line change={change} wide />
            </button>
          );
        })
      )}
    </section>
  );
}
