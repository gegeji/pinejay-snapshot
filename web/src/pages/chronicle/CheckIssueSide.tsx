import { useState, type ReactNode } from 'react';

import { ChevronRight } from 'lucide-react';
import { Panel } from '../../components/ui/Panel';
import { Dot } from '../../components/ui/StatusDot';
import type { CheckIssue } from '../../hooks/useChronicleChecks';
import type { CheckAssistantLog } from '../../hooks/useCheckAssistant';
import { cn } from '../../lib/cn';
import { parseRuntimeTimestamp } from '../../lib/format';
import { shortDateTime, type MessageRenderer } from './auditShared';
import { verdictName } from './checkShared';
import { answerLabel, previewLines } from './CheckIssueAnswer';
import { LINE_TONE, lineText } from './CheckViewBlocks';

type Translate = (key: string, params?: Record<string, string>) => string;

export interface HistoryRow {
  text: string;
  at: string | null;
  tone: 'idle' | 'warning' | 'positive';
  solid: boolean;
  lines?: Array<{ label: string; text: string; tone: string }>;
}

const time = (v: string | null) => (v ? (parseRuntimeTimestamp(v)?.getTime() ?? 0) : 0);

export function history(
  issue: CheckIssue,
  t: Translate,
  m: MessageRenderer,
  logs: readonly CheckAssistantLog[] = [],
): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const j of issue.finding?.judgments ?? []) {
    if (!j.verdict) continue;
    rows.push({
      text: t(j.role === 'first' ? 'event.first' : 'event.review', { verdict: verdictName(j.verdict, m) }),
      at: null,
      tone: 'idle',
      solid: false,
    });
  }
  rows.push({ text: t('event.raised'), at: issue.createdAt, tone: 'warning', solid: false });
  if (issue.askedCount > 0)
    rows.push({
      text: t('event.asked', { n: String(issue.askedCount) }),
      at: issue.lastAskedAt,
      tone: 'warning',
      solid: true,
    });
  const answers = [...issue.answers].reverse();
  for (const a of answers) {
    if (a.state !== 'applied' && a.state !== 'undone') continue;
    rows.push({
      text: a.choice === 'autofix' ? t('event.autofixed') : t('event.answered', { choice: answerLabel(a, t) }),
      at: a.appliedAt,
      tone: 'positive',
      solid: true,
      lines: previewLines(a).map((l) => ({
        label: t(`line.${l.kind}`),
        text: lineText(l, t, m),
        tone: LINE_TONE[l.kind] ?? 'text-text-muted',
      })),
    });
    if (a.state === 'undone') rows.push({ text: t('event.undone'), at: a.undoneAt, tone: 'idle', solid: false });
  }
  for (const log of logs)
    rows.push({
      text: t('assistant.event', { n: String(log.turns.length) }),
      at: log.endedAt,
      tone: 'idle',
      solid: true,
    });
  let last = 0;
  const keyed = rows.map((r, i) => {
    last = time(r.at) || last;
    return { r, i, at: last };
  });
  return keyed.sort((x, y) => x.at - y.at || x.i - y.i).map((x) => x.r);
}

const TONE = { idle: 'text-idle', warning: 'text-warning', positive: 'text-positive' } as const;

export function HistoryCard({ rows, t }: { rows: HistoryRow[]; t: Translate }) {
  return (
    <Panel className="flex flex-col gap-[10px] p-[16px]">
      <h2 className="text-[15px] font-semibold leading-[22px] text-text">{t('history')}</h2>
      <HistoryList rows={rows} />
    </Panel>
  );
}

export function HistoryList({ rows }: { rows: HistoryRow[] }) {
  return (
    <>
      {rows.map((r, i) => (
        <div key={i} className="flex items-start gap-[8px] text-row">
          <span className="flex h-[18px] w-[12px] shrink-0 items-center">
            <Dot hollow={!r.solid} className={TONE[r.tone]} />
          </span>
          <span className="flex min-w-0 grow flex-col gap-[4px]">
            <span className="text-text">{r.text}</span>
            {r.lines?.map((l, j) => (
              <span key={j} className="flex gap-[8px] text-meta leading-[18px]">
                <span className={cn('shrink-0', l.tone)}>{l.label}</span>
                <span className="min-w-0 text-text-secondary [overflow-wrap:anywhere]">{l.text}</span>
              </span>
            ))}
          </span>
          {r.at ? (
            <span className="shrink-0 text-meta leading-[18px] text-text-muted tabular-nums">
              {shortDateTime(r.at)}
            </span>
          ) : null}
        </div>
      ))}
    </>
  );
}

export function FoldRow({ title, summary, children }: { title: string; summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-[48px] w-full items-center gap-[8px] text-left"
      >
        <span className="text-[15px] text-text">{title}</span>
        <span className="min-w-0 grow truncate text-right text-row text-text-muted">{summary}</span>
        <ChevronRight
          size={16}
          aria-hidden
          className={cn('shrink-0 text-text-muted transition-transform', open && 'rotate-90')}
        />
      </button>
      {open ? <div className="flex flex-col gap-[10px] pb-[14px]">{children}</div> : null}
    </div>
  );
}
