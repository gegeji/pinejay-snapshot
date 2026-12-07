import { useEffect, useState } from 'react';
import { Mic, MicOff, Plus, Search } from 'lucide-react';

import { message } from '../../../../src/shared/i18n/messages';
import { BackLink } from '../../components/ui/BackLink';
import { Button, buttonClass } from '../../components/ui/Button';
import { Notice } from '../../components/ui/Notice';
import { PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../../components/ui/TabCount';
import { SearchField, TextArea, TextField } from '../../components/ui/TextField';
import {
  useChronicleVoice,
  type ChronicleVoiceSessionStatus,
  type ChronicleVoiceTranscriptEntry,
  type VoiceMode,
} from '../../hooks/useChronicleVoice';
import { useMessage } from '../../i18n';
import { cn } from '../../lib/cn';
import { TextLink } from '../../components/ui/TextLink';
import { AssistantTurn, CHAT_TURN_GAP, UserTurn } from './ChatTurns';

type DetailTab = 'draft' | 'transcript' | 'lookups';

function formatClock(totalSec: number): string {
  const safe = Math.max(0, Math.floor(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function compactTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function shortTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function statusTone(status: ChronicleVoiceSessionStatus): StatusTone {
  switch (status) {
    case 'active':
    case 'committed':
      return 'positive';
    case 'drafting':
    case 'draft_ready':
      return 'warning';
    case 'failed':
      return 'danger';
    case 'discarded':
      return 'idle';
  }
}

function statusLabelKey(status: ChronicleVoiceSessionStatus) {
  switch (status) {
    case 'active':
      return 'chronicleVoice.status.active' as const;
    case 'drafting':
      return 'chronicleVoice.status.drafting' as const;
    case 'draft_ready':
      return 'chronicleVoice.status.draft_ready' as const;
    case 'committed':
      return 'chronicleVoice.status.committed' as const;
    case 'discarded':
      return 'chronicleVoice.status.discarded' as const;
    case 'failed':
      return 'chronicleVoice.status.failed' as const;
  }
}

function TranscriptList({
  entries,
  youLabel,
  assistantLabel,
  emptyLabel,
}: {
  entries: ChronicleVoiceTranscriptEntry[];
  youLabel: string;
  assistantLabel: string;
  emptyLabel: string;
}) {
  if (entries.length === 0) {
    return <p className="text-row text-text-muted">{emptyLabel}</p>;
  }
  return (
    <div className={cn('flex flex-col', CHAT_TURN_GAP)}>
      {entries.map((entry) => {
        if (entry.role === 'lookup') {
          return (
            <div key={entry.id} data-voice-lookup className="flex items-center gap-2 text-meta text-text-muted">
              <Search size={13} aria-hidden className="shrink-0 text-text-muted" />
              <span>{entry.text}</span>
              <time dateTime={entry.at} className="text-caption tabular-nums text-text-placeholder">
                {shortTime(entry.at)}
              </time>
            </div>
          );
        }
        const Turn = entry.role === 'user' ? UserTurn : AssistantTurn;
        return (
          <Turn
            key={entry.id}
            as="div"
            label={entry.role === 'user' ? youLabel : assistantLabel}
            time={shortTime(entry.at)}
            dateTime={entry.at}
          >
            {entry.text}
          </Turn>
        );
      })}
    </div>
  );
}

const VOICE_MODE_LABELS: Record<VoiceMode, string> = {
  'gpt-live': 'GPT-Live',
  'gpt-realtime': 'GPT Realtime',
  'gemini-live': 'Gemini Live',
};

export default function ChronicleVoicePage() {
  const m = useMessage();
  const {
    meta,
    selectedMode,
    setSelectedMode,
    loadingList,
    listError,
    selectedId,
    setSelectedId,
    activeSession,
    liveTranscript,
    liveToolCount,
    elapsedSec,
    muted,
    connecting,
    committing,
    regenerating,
    needsClassification,
    actionError,
    startCall,
    toggleMute,
    endCall,
    commitDraft,
    regenerateDraft,
    discardDraft,
  } = useChronicleVoice();

  const [query, setQuery] = useState('');
  const [detailOpen, setDetailOpen] = useState(false);
  const [tab, setTab] = useState<DetailTab>('draft');
  const [draftDate, setDraftDate] = useState('');
  const [draftTitle, setDraftTitle] = useState('');
  const [draftText, setDraftText] = useState('');

  useEffect(() => {
    if (!activeSession) return;
    setDraftDate(activeSession.draft_date ?? activeSession.started_at.slice(0, 10));
    setDraftTitle(activeSession.draft_title ?? activeSession.title ?? '');
    setDraftText(activeSession.draft_text ?? '');
    if (activeSession.status === 'draft_ready' || activeSession.status === 'committed') {
      setTab('draft');
    } else {
      setTab('transcript');
    }
  }, [activeSession]);

  const visibleSessions = meta.sessions.filter((s) =>
    (s.title ?? m(message('chronicleVoice.untitled', {}))).toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );

  const isLive = activeSession?.status === 'active';
  const displayedTranscript = isLive ? liveTranscript : (activeSession?.transcript ?? []);
  const lookupEntries = displayedTranscript.filter((e) => e.role === 'lookup');
  const speechEntries = displayedTranscript.filter((e) => e.role !== 'lookup');
  const busy = committing || regenerating;
  const canRegenerate =
    !!activeSession &&
    !isLive &&
    activeSession.status !== 'drafting' &&
    activeSession.transcript.some((entry) => entry.role === 'user');
  const displayedToolCount = isLive ? liveToolCount : (activeSession?.tool_call_count ?? 0);

  const selectedModeInfo = meta.modes.find((mode) => mode.id === selectedMode);

  const onNewCall = async () => {
    const id = await startCall(selectedMode);
    if (id) setDetailOpen(true);
  };

  return (
    <PageScaffold>
      <PageHeader
        eyebrow={m(message('shell.nav.chronicle', {}))}
        title={m(message('chronicleVoice.title', {}))}
        stackActions
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label={m(message('chronicleVoice.title', {}))}
              className="inline-flex max-w-full items-center overflow-x-auto rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] p-[3px]"
            >
              {meta.modes.map((mode) => {
                const active = mode.id === selectedMode;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    disabled={!mode.available || isLive || connecting}
                    onClick={() => setSelectedMode(mode.id)}
                    className={cn(
                      'focus-ring h-[26px] whitespace-nowrap rounded-xs px-2.5 text-meta transition-colors',
                      active ? 'bg-inset-selected font-medium text-text shadow-e1' : 'text-text-muted hover:text-text',
                      (!mode.available || isLive || connecting) && 'cursor-not-allowed opacity-50',
                    )}
                  >
                    {VOICE_MODE_LABELS[mode.id]}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              disabled={!meta.enabled || !selectedModeInfo?.available || connecting || isLive}
              onClick={() => void onNewCall()}
              className={buttonClass({ variant: 'secondary', size: 'md' })}
            >
              <Plus size={14} aria-hidden />
              <span>{m(message('chronicleVoice.newCall', {}))}</span>
            </button>
          </div>
        }
      />

      <PageBody className="flex min-h-0 flex-1 flex-col gap-4">
        {!meta.enabled ? (
          <Notice tone="warn">{m(message('chronicleVoice.disabledNotice', {}))}</Notice>
        ) : !meta.configured ? (
          <Notice tone="info">{m(message('chronicleVoice.unconfiguredNotice', {}))}</Notice>
        ) : null}

        {actionError ? <Notice tone="error">{actionError}</Notice> : null}

        <div className="flex min-h-[560px] flex-1 overflow-hidden rounded-md border border-border bg-surface">
          <aside
            aria-label={m(message('chronicleVoice.listAria', {}))}
            className={cn(
              'flex w-full shrink-0 flex-col gap-2.5 border-r border-border p-3 md:w-[320px]',
              detailOpen ? 'hidden md:flex' : 'flex',
            )}
          >
            <SearchField
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label={m(message('chronicleVoice.search', {}))}
              placeholder={m(message('chronicleVoice.search', {}))}
            />

            <div className="flex flex-1 flex-col gap-1 overflow-y-auto">
              {loadingList && meta.sessions.length === 0 ? (
                <p className="px-3 py-2 text-row text-text-muted">{m(message('chronicleChat.loadingList', {}))}</p>
              ) : listError ? (
                <p className="px-3 py-2 text-row text-danger-text">{listError}</p>
              ) : visibleSessions.length === 0 ? (
                <p className="px-3 py-2 text-row text-text-muted">
                  {query ? m(message('chronicleVoice.noMatch', { query })) : m(message('chronicleVoice.empty', {}))}
                </p>
              ) : (
                visibleSessions.map((session) => {
                  const selected = session.id === selectedId;
                  return (
                    <button
                      key={session.id}
                      type="button"
                      onClick={() => {
                        setSelectedId(session.id);
                        setDetailOpen(true);
                      }}
                      className={cn(
                        'focus-ring flex w-full flex-col gap-1 rounded-sm px-3 py-2.5 text-left transition-colors',
                        selected ? 'bg-item-current' : 'hover:bg-hover',
                      )}
                    >
                      <span className={cn('truncate text-row text-text', selected && 'font-semibold')}>
                        {session.title ?? m(message('chronicleVoice.untitled', {}))}
                      </span>
                      <div className="flex items-center justify-between gap-2">
                        <StatusDot tone={statusTone(session.status)}>
                          {m(message(statusLabelKey(session.status), {}))}
                        </StatusDot>
                        <span className="text-meta tabular-nums text-text-muted">
                          {session.status === 'active' ? formatClock(elapsedSec) : compactTimestamp(session.started_at)}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          <section className={cn('flex min-w-0 flex-1 flex-col', detailOpen ? 'flex' : 'hidden md:flex')}>
            {!activeSession ? (
              <div className="flex flex-1 items-center justify-center p-6 text-row text-text-muted">
                {m(message('chronicleVoice.selectPrompt', {}))}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="md:hidden">
                      <BackLink onClick={() => setDetailOpen(false)}>
                        {m(message('chronicleVoice.backToList', {}))}
                      </BackLink>
                    </div>
                    <h2 className="text-body font-semibold text-text">
                      {activeSession.title ?? m(message('chronicleVoice.untitled', {}))}
                    </h2>
                    <StatusDot tone={statusTone(activeSession.status)}>
                      {m(message(statusLabelKey(activeSession.status), {}))}
                    </StatusDot>
                    <span className="text-meta tabular-nums text-text-muted">
                      {isLive
                        ? formatClock(elapsedSec)
                        : m(message('chronicleVoice.duration', { time: formatClock(activeSession.duration_sec) }))}
                    </span>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <span className="text-meta tabular-nums text-text-muted">
                      {m(
                        message('chronicleVoice.lookupCount', {
                          count: displayedToolCount,
                        }),
                      )}
                    </span>
                    {isLive ? (
                      <span className="rounded-xs bg-tag-bg px-2 py-0.5 text-caption text-text-secondary">
                        {m(message('chronicleVoice.readOnlyBadge', {}))}
                      </span>
                    ) : null}
                  </div>
                </div>

                {isLive ? (
                  <>
                    <div className="flex-1 overflow-y-auto px-6 py-5">
                      <TranscriptList
                        entries={displayedTranscript}
                        youLabel={m(message('chronicleChat.you', {}))}
                        assistantLabel={m(message('chronicleChat.assistant', {}))}
                        emptyLabel={m(message('chronicleVoice.listening', {}))}
                      />
                      <div className="mt-4 flex items-center gap-2 text-meta text-text-muted">
                        <span className="inline-flex items-center gap-1" aria-hidden>
                          <span className="h-[5px] w-[5px] rounded-pill bg-accent" />
                          <span className="h-[5px] w-[5px] rounded-pill bg-accent opacity-60" />
                          <span className="h-[5px] w-[5px] rounded-pill bg-accent opacity-30" />
                        </span>
                        <span>{m(message('chronicleVoice.listening', {}))}</span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 border-t border-border bg-canvas px-5 py-3">
                      <div className="flex items-center gap-3">
                        <div className="flex h-[20px] items-center gap-[3px]" aria-hidden>
                          <span className="h-[8px] w-[3px] rounded-pill bg-accent" />
                          <span className="h-[16px] w-[3px] rounded-pill bg-accent" />
                          <span className="h-[12px] w-[3px] rounded-pill bg-accent" />
                          <span className="h-[18px] w-[3px] rounded-pill bg-accent" />
                          <span className="h-[7px] w-[3px] rounded-pill bg-accent" />
                        </div>
                        <span className="text-row text-text-secondary">
                          {muted
                            ? m(message('chronicleVoice.micMuted', {}))
                            : m(message('chronicleVoice.micActive', {}))}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button variant="secondary" onClick={toggleMute}>
                          {muted ? <MicOff size={14} aria-hidden /> : <Mic size={14} aria-hidden />}
                          <span>
                            {muted ? m(message('chronicleVoice.unmute', {})) : m(message('chronicleVoice.mute', {}))}
                          </span>
                        </Button>
                        <Button variant="danger" onClick={() => void endCall(false)}>
                          {m(message('chronicleVoice.endAndDraft', {}))}
                        </Button>
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <div role="tablist" className="flex items-stretch gap-5 border-b border-border px-5">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tab === 'draft'}
                        onClick={() => setTab('draft')}
                        className={cn(TAB_WITH_COUNT, tabClass(tab === 'draft'))}
                      >
                        <span>{m(message('chronicleVoice.tab.draft', {}))}</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tab === 'transcript'}
                        onClick={() => setTab('transcript')}
                        className={cn(TAB_WITH_COUNT, tabClass(tab === 'transcript'))}
                      >
                        <span>{m(message('chronicleVoice.tab.transcript', {}))}</span>
                        <TabCount>{speechEntries.length}</TabCount>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={tab === 'lookups'}
                        onClick={() => setTab('lookups')}
                        className={cn(TAB_WITH_COUNT, tabClass(tab === 'lookups'))}
                      >
                        <span>{m(message('chronicleVoice.tab.lookups', {}))}</span>
                        <TabCount>{lookupEntries.length}</TabCount>
                      </button>
                    </div>

                    <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-6 py-5">
                      {tab === 'draft' ? (
                        <>
                          {needsClassification ? (
                            <Notice
                              tone="warn"
                              data-voice-needs-classification
                              action={
                                <TextLink intent="go" to="/m/chronicle/drafts/paste">
                                  {m(message('chronicleDrafts.paste', {}))}
                                </TextLink>
                              }
                            >
                              {m(message('chronicleVoice.needsClassification', {}))}
                            </Notice>
                          ) : activeSession.status === 'draft_ready' ? (
                            <Notice tone="info">{m(message('chronicleVoice.draftNotice', {}))}</Notice>
                          ) : activeSession.status === 'committed' ? (
                            <Notice tone="success">{m(message('chronicleVoice.committedNotice', {}))}</Notice>
                          ) : null}

                          <div className="flex flex-col gap-4 sm:flex-row">
                            <label className="flex w-full flex-col gap-1.5 sm:w-[180px]">
                              <span className="text-meta text-text-muted">
                                {m(message('chronicleVoice.field.date', {}))}
                              </span>
                              <TextField
                                value={draftDate}
                                disabled={activeSession.status !== 'draft_ready'}
                                onChange={(e) => setDraftDate(e.target.value)}
                              />
                            </label>
                            <label className="flex flex-1 flex-col gap-1.5">
                              <span className="text-meta text-text-muted">
                                {m(message('chronicleVoice.field.title', {}))}
                              </span>
                              <TextField
                                value={draftTitle}
                                disabled={activeSession.status !== 'draft_ready'}
                                onChange={(e) => setDraftTitle(e.target.value)}
                              />
                            </label>
                          </div>

                          <label className="flex flex-1 flex-col gap-1.5">
                            <div className="flex items-center justify-between">
                              <span className="text-meta text-text-muted">
                                {m(message('chronicleVoice.field.body', {}))}
                              </span>
                              <span className="text-meta tabular-nums text-text-muted">
                                {m(message('chronicleVoice.charCount', { count: draftText.length }))}
                              </span>
                            </div>
                            <TextArea
                              rows={8}
                              value={draftText}
                              disabled={activeSession.status !== 'draft_ready'}
                              onChange={(e) => setDraftText(e.target.value)}
                              className="min-h-[200px] leading-[24px]"
                            />
                          </label>

                          {activeSession.looked_up_cards.length > 0 ? (
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-meta text-text-muted">
                                {m(message('chronicleVoice.groundedEntities', {}))}
                              </span>
                              {activeSession.looked_up_cards.map((card) => (
                                <span
                                  key={card.id}
                                  className="rounded-xs bg-tag-bg px-2 py-0.5 text-meta text-text-secondary"
                                >
                                  {card.canonicalName}
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </>
                      ) : tab === 'transcript' ? (
                        <TranscriptList
                          entries={displayedTranscript}
                          youLabel={m(message('chronicleChat.you', {}))}
                          assistantLabel={m(message('chronicleChat.assistant', {}))}
                          emptyLabel={m(message('chronicleVoice.noTranscript', {}))}
                        />
                      ) : lookupEntries.length === 0 ? (
                        <p className="text-row text-text-muted">{m(message('chronicleVoice.noLookups', {}))}</p>
                      ) : (
                        <div className="flex flex-col gap-2">
                          {lookupEntries.map((entry) => (
                            <div
                              key={entry.id}
                              className="flex items-center justify-between rounded-sm bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-3 py-2 text-row text-text"
                            >
                              <div className="flex items-center gap-2">
                                <Search size={14} aria-hidden className="text-text-muted" />
                                <span>{entry.text}</span>
                              </div>
                              <time dateTime={entry.at} className="text-meta tabular-nums text-text-muted">
                                {shortTime(entry.at)}
                              </time>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {canRegenerate || activeSession.status === 'draft_ready' ? (
                      <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3">
                        <span className="text-meta text-text-muted">
                          {activeSession.looked_up_cards.length > 0
                            ? m(
                                message('chronicleVoice.groundedCount', {
                                  count: activeSession.looked_up_cards.length,
                                }),
                              )
                            : ''}
                        </span>
                        <div className="flex items-center gap-2">
                          {canRegenerate ? (
                            <Button
                              variant="secondary"
                              data-voice-regenerate
                              disabled={busy || !meta.enabled}
                              onClick={() => void regenerateDraft()}
                            >
                              {regenerating
                                ? m(message('chronicleVoice.regenerating', {}))
                                : m(message('chronicleVoice.regenerate', {}))}
                            </Button>
                          ) : null}
                          {activeSession.status === 'draft_ready' ? (
                            <>
                              <Button variant="secondary" disabled={busy} onClick={() => void discardDraft()}>
                                {m(message('chronicleVoice.discardDraft', {}))}
                              </Button>
                              <Button
                                variant="primary"
                                disabled={busy || !draftText.trim() || !meta.enabled}
                                onClick={() =>
                                  void commitDraft({ date: draftDate, title: draftTitle, text: draftText })
                                }
                              >
                                {committing
                                  ? m(message('chronicleVoice.committing', {}))
                                  : m(message('chronicleVoice.commitDraft', {}))}
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </>
                )}
              </>
            )}
          </section>
        </div>
      </PageBody>
    </PageScaffold>
  );
}
