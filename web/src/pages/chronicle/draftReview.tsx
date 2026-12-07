import { useMemo, useState } from 'react';
import { Fragment } from 'react';
import { Button } from '../../components/ui/Button';
import { Segment } from '../../components/ui/Segment';
import { StatusDot } from '../../components/ui/StatusDot';
import { TAB_WITH_COUNT, tabClass } from '../../components/ui/TabCount';
import { TextLink } from '../../components/ui/TextLink';
import { Notice } from '../../components/ui/Notice';
import { message } from '../../../../src/shared/i18n/messages';
import { useLocale, useMessage } from '../../i18n';
import { cn } from '../../lib/cn';

export type ChangeKind = 'typo' | 'correction' | 'addition';

export interface PreviewChange {
  key: string;
  newStart: number;
  newEnd: number;
  oldText: string;
  newText: string;
  contextBefore: string;
  contextAfter: string;
  defaultKind: ChangeKind | null;
  statements: Array<{ id: number; content: string }>;
}

export interface DraftPreview {
  baseVersion: number;
  nextVersion: number;
  contentSha256: string;
  changes: PreviewChange[];
  fingerprint: string;
}

export interface DraftVersion {
  version: number;
  fragmentId: number;
  committedAt: string;
  changes: ChangeKind[];
}

export type Choices = Record<string, ChangeKind>;

export function useDraftCopy() {
  const m = useMessage();
  return (key: string, params: Record<string, unknown> = {}) =>
    m(message(`chronicleDrafts.${key}` as never, params as never));
}

export function clockTime(value: number | string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
}

export function shortDate(value: number | string, locale: string): string {
  const date = new Date(value);
  if (locale.startsWith('zh')) return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric' }).format(date);
}

export function dayTime(value: number | string, locale: string, today: string): string {
  const date = new Date(value);
  const sameDay = date.toDateString() === new Date().toDateString();
  return `${sameDay ? today : shortDate(value, locale)} ${clockTime(value, locale)}`;
}

const KINDS: ChangeKind[] = ['typo', 'correction', 'addition'];

function ChangeWords({ change }: { change: PreviewChange }) {
  const t = useDraftCopy();
  const before = change.contextBefore;
  const after = change.contextAfter;
  if (!change.oldText) {
    return (
      <div className="flex flex-col gap-[2px]">
        <span className="text-row text-text-muted">{t('added')}</span>
        <ins className="text-[15px] leading-6 text-text">{change.newText}</ins>
      </div>
    );
  }
  if (!change.newText) {
    return (
      <div className="flex flex-col gap-[2px]">
        <span className="text-row text-text-muted">{t('removed')}</span>
        <del className="text-[15px] leading-6 text-danger-text">{change.oldText}</del>
      </div>
    );
  }
  if (change.defaultKind === 'typo' || (change.defaultKind === null && change.statements.length === 0)) {
    return (
      <p className="text-[15px] leading-6 text-text">
        {before}
        <del className="text-danger-text">{change.oldText}</del>
        <ins>{change.newText}</ins>
        {after}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-[2px]">
      <del className="text-[15px] leading-6 text-danger-text">{`${before}${change.oldText}${after}`}</del>
      <span className="text-row text-text-muted">{t('changedTo')}</span>
      <span className="text-[15px] leading-6 text-text">{`${before}${change.newText}${after}`}</span>
    </div>
  );
}

function ChangeNote({
  change,
  kind,
  previousAt,
}: {
  change: PreviewChange;
  kind: ChangeKind | undefined;
  previousAt: string | null;
}) {
  const t = useDraftCopy();
  const locale = useLocale();
  if (change.statements.length > 0) {
    return (
      <div className="flex flex-col gap-1 text-row text-text">
        <span>{t(kind ? 'cited' : 'citedChoose', { n: change.statements.length })}</span>
        {change.statements.map((s) => (
          <span key={s.id}>{t('quoted', { text: s.content })}</span>
        ))}
      </div>
    );
  }
  if (kind === 'typo') return <p className="text-row text-text-muted">{t('noteTypo')}</p>;
  if (kind === 'correction') return <p className="text-row text-text-muted">{t('noteCorrection')}</p>;
  if (kind === 'addition' && previousAt) {
    return <p className="text-row text-text-muted">{t('noteAddition', { date: shortDate(previousAt, locale) })}</p>;
  }
  return null;
}

function FullText({ text, changes }: { text: string; changes: PreviewChange[] }) {
  let at = 0;
  return (
    <p className="whitespace-pre-wrap text-[15px] leading-[26px] text-text">
      {changes.map((change) => {
        const head = text.slice(at, change.newStart);
        at = change.newEnd;
        return (
          <Fragment key={change.key}>
            {head}
            {change.oldText ? <del className="text-danger-text">{change.oldText}</del> : null}
            {change.newText ? <ins>{change.newText}</ins> : null}
          </Fragment>
        );
      })}
      {text.slice(at)}
    </p>
  );
}

export function choicesFor(changes: readonly PreviewChange[], picked: Choices): Choices {
  const choices: Choices = {};
  for (const change of changes) {
    const kind = picked[change.key] ?? change.defaultKind;
    if (kind) choices[change.key] = kind;
  }
  return choices;
}

export function DraftReviewBody({
  title,
  statusLine,
  tone,
  text,
  preview,
  previousAt,
  choices,
  onChoose,
  stale,
  error,
  busy,
  onSubmit,
  onSkip,
  onRefresh,
  back,
}: {
  title: string;
  statusLine: string;
  tone: 'info' | 'warning';
  text: string;
  preview: DraftPreview;
  previousAt: string | null;
  choices: Choices;
  onChoose: (key: string, kind: ChangeKind) => void;
  stale: { time: string | null } | null;
  error: boolean;
  busy: boolean;
  onSubmit: () => void;
  onSkip: (() => void) | null;
  onRefresh: () => void;
  back: React.ReactNode;
}) {
  const t = useDraftCopy();
  const [tab, setTab] = useState<'changes' | 'full'>('changes');
  const isChange = preview.baseVersion > 0 && preview.changes.length > 0;
  const remaining = useMemo(() => preview.changes.filter((c) => !choices[c.key]).length, [preview.changes, choices]);
  const label = stale
    ? t('refreshToSubmit')
    : remaining > 0
      ? t('chooseRemaining', { n: remaining })
      : t('submitVersion', { version: preview.nextVersion });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-3 px-4 pt-3 md:px-6 md:pt-5">
        {back}
        <div className="flex flex-col gap-1">
          <h2 className="text-[22px] font-semibold leading-7 text-text md:text-[17px] md:leading-6">{title}</h2>
          <span className="md:hidden">
            <StatusDot tone={tone}>
              <span className="text-row text-text-muted">{statusLine}</span>
            </StatusDot>
          </span>
          <span className="hidden text-row text-text-muted md:block">{statusLine}</span>
        </div>
        {stale ? (
          <Notice
            tone="warn"
            title={stale.time ? t('staleTitle', { time: stale.time }) : t('staleTitlePlain')}
            action={
              <Button size="sm" variant="primary" onClick={onRefresh}>
                {t('refresh')}
              </Button>
            }
          >
            {t('staleBody')}
          </Notice>
        ) : null}
        {isChange ? (
          <div role="tablist" className="flex gap-5">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'changes'}
              className={cn(TAB_WITH_COUNT, tabClass(tab === 'changes'))}
              onClick={() => setTab('changes')}
            >
              {t('tabChanges', { n: preview.changes.length })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'full'}
              className={cn(TAB_WITH_COUNT, tabClass(tab === 'full'))}
              onClick={() => setTab('full')}
            >
              {t('tabFull')}
            </button>
          </div>
        ) : null}
      </div>
      <div className={cn('min-h-0 flex-1 overflow-y-auto', isChange && 'border-t border-border')}>
        {isChange && tab === 'changes' ? (
          <div className="flex flex-col gap-3 p-4 md:gap-0 md:px-6 md:py-0">
            {preview.changes.map((change) => (
              <div
                key={change.key}
                data-draft-change
                className="flex flex-col gap-3 rounded-[12px] bg-surface p-[14px] shadow-[inset_0_0_0_1px_var(--border)] md:flex-row md:items-start md:gap-6 md:rounded-none md:border-b md:border-border md:px-0 md:py-[18px] md:shadow-none md:last:border-b-0"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-[6px]">
                  <ChangeWords change={change} />
                  <span className="hidden md:block">
                    <ChangeNote change={change} kind={choices[change.key]} previousAt={previousAt} />
                  </span>
                </div>
                <Segment<ChangeKind | ''>
                  value={choices[change.key] ?? ''}
                  onChange={(kind) => {
                    if (kind) onChoose(change.key, kind);
                  }}
                  options={KINDS.map((kind) => ({ value: kind, label: t(kind) }))}
                  className="flex w-full shrink-0 md:w-[280px] [&>button]:flex-1"
                />
                <span className="md:hidden">
                  <ChangeNote change={change} kind={choices[change.key]} previousAt={previousAt} />
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="px-4 py-4 md:px-6">
            <FullText text={text} changes={isChange ? preview.changes : []} />
          </div>
        )}
      </div>
      {error ? (
        <p role="alert" className="px-4 pb-2 text-row text-danger-text md:px-6">
          {t('submitFailed')}
        </p>
      ) : null}
      <div className="flex shrink-0 gap-2 border-t border-border bg-surface px-4 pb-6 pt-3 md:justify-end md:px-6 md:pb-3">
        {onSkip ? (
          <Button variant="secondary" className="w-24 shrink-0 md:w-20" onClick={onSkip} disabled={busy}>
            {t('skip')}
          </Button>
        ) : null}
        <Button
          variant="primary"
          className="flex-1 md:flex-none"
          onClick={onSubmit}
          disabled={remaining > 0 || stale !== null}
          busy={busy}
        >
          {label}
        </Button>
      </div>
    </div>
  );
}

export function DraftSubmitted({
  title,
  versions,
  remaining,
  onNext,
  back,
}: {
  title: string;
  versions: DraftVersion[];
  remaining: number;
  onNext: () => void;
  back: React.ReactNode;
}) {
  const t = useDraftCopy();
  const locale = useLocale();
  const latest = versions[0];
  if (!latest) return null;
  const count = (kind: ChangeKind) => latest.changes.filter((c) => c === kind).length;
  const rows = [
    { key: 'typoCount', n: count('typo'), result: 'noExtraction' },
    { key: 'correctionCount', n: count('correction'), result: 'nextRound' },
    { key: 'additionCount', n: count('addition'), result: 'nextRound' },
  ].filter((row) => row.n > 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-1 flex-col gap-5 px-4 pt-3 md:px-6 md:pt-5">
        {back}
        <div className="flex flex-col gap-1">
          <h2 className="text-[22px] font-semibold leading-7 text-text">
            {t('submitted', { version: latest.version })}
          </h2>
          <StatusDot tone="positive">
            <span className="text-row text-text-muted">
              {t('submittedLine', { title, time: dayTime(latest.committedAt, locale, t('today')) })}
            </span>
          </StatusDot>
        </div>
        {rows.length > 0 ? (
          <div className="flex flex-col gap-2">
            <h3 className="text-row font-semibold text-text">{t('thisChange')}</h3>
            {rows.map((row) => (
              <div key={row.key} className="flex justify-between text-body text-text">
                <span>{t(row.key, { n: row.n })}</span>
                <span className="text-text-muted">{t(row.result)}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="flex flex-col gap-2">
          <h3 className="text-row font-semibold text-text">{t('versions')}</h3>
          {versions.map((version) => (
            <div key={version.version} className="flex justify-between text-body text-text">
              <span>
                {t('versionAt', { version: version.version, time: dayTime(version.committedAt, locale, t('today')) })}
              </span>
              <TextLink intent="plain" to={`/m/chronicle/fragment/${version.fragmentId}`}>
                {t('view')}
              </TextLink>
            </div>
          ))}
        </div>
      </div>
      <div className="flex shrink-0 border-t border-border bg-surface px-4 pb-6 pt-3 md:justify-end md:px-6 md:pb-3">
        <Button variant="primary" className="flex-1 md:flex-none" onClick={onNext}>
          {remaining > 0 ? t('next', { n: remaining }) : t('backToList')}
        </Button>
      </div>
    </div>
  );
}
