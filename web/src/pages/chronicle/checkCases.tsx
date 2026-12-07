import { message } from '../../../../src/shared/i18n/messages';
import type { BoardFinding } from '../../hooks/useCheckFindingBoard';
import { cn } from '../../lib/cn';
import type { MessageRenderer } from './auditShared';
import { verdictName } from './checkShared';

export type Handling = 'fixed' | 'with_user' | 'system' | 'upheld' | 'shelved' | 'stale' | 'reverted';

export function handlingOf(f: Pick<BoardFinding, 'group'>): Handling {
  return f.group === null || f.group === 'all' ? 'system' : f.group;
}

const DOT: Record<Handling, { tone: 'positive' | 'warning' | 'idle'; hollow: boolean }> = {
  fixed: { tone: 'positive', hollow: false },
  with_user: { tone: 'warning', hollow: false },
  system: { tone: 'warning', hollow: true },
  upheld: { tone: 'positive', hollow: true },
  shelved: { tone: 'idle', hollow: true },
  stale: { tone: 'idle', hollow: true },
  reverted: { tone: 'idle', hollow: true },
};

const TONE_TEXT = { positive: 'text-positive', warning: 'text-warning', idle: 'text-idle' };

export function HandlingDot({
  handling,
  m,
  className,
}: {
  handling: Handling;
  m: MessageRenderer;
  className?: string;
}) {
  const { tone, hollow } = DOT[handling];
  return (
    <span data-handling={handling} className={cn('inline-flex items-center gap-[6px] text-row text-text', className)}>
      <span
        aria-hidden
        data-dot={hollow ? 'hollow' : 'solid'}
        className={cn(
          'inline-block size-[8px] shrink-0 self-center rounded-full',
          hollow ? 'border-[1.5px] border-current' : 'bg-current',
          TONE_TEXT[tone],
        )}
      />
      <span>{m(message(`checksHome.tab.${handling}`, {}))}</span>
    </span>
  );
}

export function modelName(model: string): string {
  return model === 'claude' ? 'Claude' : model === 'codex' ? 'Codex' : model;
}

const ASPECTS = [
  'content',
  'unsupported',
  'holder',
  'time',
  'reference',
  'contradiction',
  'correction',
  'identity',
  'sample',
] as const;
type Aspect = (typeof ASPECTS)[number];

export function questionText(f: Pick<BoardFinding, 'step'>, m: MessageRenderer): string {
  const aspect: Aspect = (ASPECTS as readonly string[]).includes(f.step ?? '') ? (f.step as Aspect) : 'content';
  return m(message(`checksHome.question.${aspect}`, {}));
}

export function finalConclusion(f: BoardFinding, m: MessageRenderer): string {
  const h = handlingOf(f);
  const word =
    h === 'upheld'
      ? 'holds'
      : h === 'shelved'
        ? 'undetermined'
        : h === 'fixed' || h === 'reverted'
          ? 'mismatch'
          : f.verdict === 'fine'
            ? 'holds'
            : f.verdict === 'fix'
              ? 'mismatch'
              : f.verdict === 'ask'
                ? 'undetermined'
                : 'pending';
  return m(message(`checksHome.conclusion.${word}`, {}));
}

export function modelsLine(f: BoardFinding, m: MessageRenderer): string | null {
  if (!f.firstModel || f.verdict === null) return null;
  const a = verdictName(f.verdict, m);
  if (f.reviewModel && f.reviewVerdict)
    return m(
      message('checksHome.source.models', {
        first: modelName(f.firstModel),
        a,
        second: modelName(f.reviewModel),
        b: verdictName(f.reviewVerdict, m),
      }),
    );
  return handlingOf(f) === 'system'
    ? m(message('checksHome.source.oneModel', { first: modelName(f.firstModel), a }))
    : null;
}

function ageText(at: string | null, m: MessageRenderer, now: Date = new Date()): string | null {
  if (!at) return null;
  const t = Date.parse(at);
  if (!Number.isFinite(t)) return null;
  const days = Math.floor((now.getTime() - t) / 86_400_000);
  return days <= 0 ? m(message('checksHome.age.today', {})) : m(message('checksHome.age.days', { n: String(days) }));
}

function systemNext(f: BoardFinding, m: MessageRenderer): string {
  if (f.caseState === 'review') return m(message('checksHome.next.second', {}));
  if (f.caseState === 'held') return m(message('checksHome.next.autofixWait', {}));
  if (f.stateReason) return m(message('checksHome.next.retry', {}));
  return m(message('checksHome.next.noCase', {}));
}

export function nextText(f: BoardFinding, m: MessageRenderer): string {
  switch (handlingOf(f)) {
    case 'fixed':
      return f.fixedAt
        ? m(message('checksHome.next.fixedAt', { at: f.fixedAt.slice(5, 16).replace('T', ' ') }))
        : m(message('checksHome.tab.fixed', {}));
    case 'with_user': {
      const age = ageText(f.lastAskedAt ?? null, m);
      return age && (f.askedCount ?? 0) > 0
        ? m(message('checksHome.next.asked', { age }))
        : m(message('checksHome.next.queued', {}));
    }
    case 'upheld':
      return m(message('checksHome.next.none', {}));
    case 'shelved':
      return m(message('checksHome.next.shelved', {}));
    case 'stale':
      return m(message('checksHome.next.stale', {}));
    case 'reverted':
      return m(message('checksHome.next.reverted', {}));
    default:
      return systemNext(f, m);
  }
}
