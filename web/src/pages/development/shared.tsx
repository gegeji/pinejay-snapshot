import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { message, type MessageRef } from '../../../../src/shared/i18n/messages';
import type {
  ItemKind,
  ItemStatus,
  PauseKind,
  ReviewVerdict,
  WorkItemListEntry,
} from '../../../../src/extensions/development/types';
import { statusStage, type PlannedStage, type StageFlag } from '../../../../src/extensions/development/stages';
import { Pill } from '../../components/ui/Pill';
import type { ConfirmationWait } from '../../../../src/extensions/development/mainlines';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import { useMessage } from '../../i18n';
import { formatClockTime, formatShortDateTime, parseRuntimeTimestamp } from '../../lib/format';
import type { SupportedLocale } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';

export const STAGE_LABELS: Record<PlannedStage, MessageRef> = {
  triage: message('development.stage.triage', {}),
  deferred: message('development.stage.deferred', {}),
  todo: message('development.stage.todo', {}),
  review: message('development.stage.review', {}),
  mergeable: message('development.stage.mergeable', {}),
  'follow-up': message('development.stage.followUp', {}),
  done: message('development.stage.done', {}),
  withdrawn: message('development.stage.withdrawn', {}),
};

export const FLAG_LABELS: Record<StageFlag, MessageRef> = {
  running: message('development.flag.running', {}),
  partial: message('development.flag.partial', {}),
  paused: message('development.flag.paused', {}),
  'sent-back': message('development.flag.sentBack', {}),
  expired: message('development.flag.expired', {}),
  'awaiting-approval': message('development.flag.awaitingApproval', {}),
  'proposal-open': message('development.flag.proposalOpen', {}),
  'merged-unverified': message('development.flag.mergedUnverified', {}),
};

const PAUSED_FOR: Record<PauseKind, MessageRef> = {
  'waiting-user': message('development.flag.pausedFor.waitingUser', {}),
  'waiting-external': message('development.flag.pausedFor.waitingExternal', {}),
  'waiting-item': message('development.flag.pausedFor.waitingItem', {}),
};

export const KIND_LABELS: Record<ItemKind, MessageRef> = {
  feature: message('development.kind.feature', {}),
  bug: message('development.kind.bug', {}),
  debt: message('development.kind.debt', {}),
  'test-failure': message('development.kind.testFailure', {}),
  mainline: message('development.kind.mainline', {}),
};

export function stageTone(stage: PlannedStage): StatusTone {
  if (stage === 'review') return 'info';
  if (stage === 'triage' || stage === 'mergeable' || stage === 'follow-up') return 'warning';
  if (stage === 'done') return 'positive';
  return 'idle';
}

export const stageOfStatus = (status: ItemStatus): PlannedStage => statusStage(status, false);

export function ItemStageDot({ stage, className }: { stage: PlannedStage; className?: string }) {
  const m = useMessage();
  return (
    <StatusDot tone={stageTone(stage)} data-item-stage={stage} className={cn('text-meta', className)}>
      {m(STAGE_LABELS[stage])}
    </StatusDot>
  );
}

export function StageFlags({ entry }: { entry: Pick<WorkItemListEntry, 'flags' | 'pause' | 'sentBack'> }) {
  const m = useMessage();
  if (!entry.flags?.length) return null;
  return (
    <span className="flex shrink-0 flex-wrap gap-[6px]">
      {entry.flags.map((flag) => (
        <span key={flag} data-flag={flag}>
          <Pill className={cn(flag === 'merged-unverified' && 'bg-danger-soft text-danger-text')}>
            {flag === 'paused' && entry.pause
              ? m(PAUSED_FOR[entry.pause.kind])
              : flag === 'sent-back'
                ? m(message('development.flag.sentBackTimes', { count: entry.sentBack ?? 1 }))
                : m(FLAG_LABELS[flag])}
          </Pill>
        </span>
      ))}
    </span>
  );
}

export function CopyIdButton({ id }: { id: string }) {
  const m = useMessage();
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const label =
    state === 'copied'
      ? m(message('development.copied', {}))
      : state === 'failed'
        ? m(message('development.copyFailed', {}))
        : m(message('development.copyId', {}));
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(id);
          setState('copied');
        } catch {
          setState('failed');
        }
      }}
      className="focus-ring inline-flex size-[22px] shrink-0 items-center justify-center rounded-xs text-text-muted outline-none transition-colors hover:bg-hover hover:text-text"
    >
      {state === 'copied' ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
    </button>
  );
}

export const DEVELOPMENT_ROUTE = '/development';
export const detailPath = (id: string) => `${DEVELOPMENT_ROUTE}/${encodeURIComponent(id)}`;
export const timeOf = (value: string | null | undefined) => parseRuntimeTimestamp(value)?.getTime() ?? 0;

export function updatedLabel(
  value: string,
  now: Date,
  locale: SupportedLocale,
  m: (reference: MessageRef) => string,
): { text: string; today: boolean } {
  const date = parseRuntimeTimestamp(value);
  if (date && date.toDateString() === now.toDateString()) {
    return { text: m(message('development.today', { time: formatClockTime(value) })), today: true };
  }
  return { text: formatShortDateTime(value, locale), today: false };
}

export function verdictLabel(
  entry: { verdict: ReviewVerdict | null; duplicateOf: string | null },
  m: (reference: MessageRef) => string,
): string {
  if (entry.verdict === 'current') return m(message('development.review.verdict.current', {}));
  if (entry.verdict === 'needs-repro') return m(message('development.review.verdict.needsRepro', {}));
  if (entry.verdict === 'stale') return m(message('development.review.verdict.stale', {}));
  if (entry.verdict === 'duplicate-candidate')
    return m(message('development.review.verdict.duplicate', { id: entry.duplicateOf ?? '' }));
  return m(message('development.review.verdict.none', {}));
}

export const WAIT_LABELS: Record<ConfirmationWait, MessageRef> = {
  production: message('development.waits.production', {}),
  user: message('development.waits.user', {}),
  'not-due': message('development.waits.notDue', {}),
};
