import { useRef, useState } from 'react';
import { apiFetch } from '../../lib/apiFetch';
import { parseRuntimeTimestamp } from '../../lib/format';
import { useLocale } from '../../i18n';
import { cn } from '../../lib/cn';
import { formatCount } from './auditShared';
import { CARD, SectionTitle } from './entityProfileTables';
import { useStatementCopy, useStatementPhrase } from './statementRead';

export interface EntitySummaryData {
  text: string;
  generated_at: string;
  model: string | null;
  based_on_count: number;
  statement_ids: number[];
  regenerating: boolean;
}

export function summaryTime(iso: string): string {
  const d = parseRuntimeTimestamp(iso);
  if (!d) return iso;
  const two = (v: number) => String(v).padStart(2, '0');
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

type Step = 'idle' | 'confirm' | 'sending' | 'requested' | 'failed';
const ACTION =
  'shrink-0 text-[12px] leading-[16px] text-accent-text hover:underline disabled:text-text-muted disabled:no-underline';

export function EntitySummary({ entityId, summary }: { entityId: number; summary: EntitySummaryData }) {
  const t = useStatementCopy();
  const phrase = useStatementPhrase();
  const locale = useLocale();
  const [step, setStep] = useState<Step>(summary.regenerating ? 'requested' : 'idle');
  const op = useRef<string | null>(null);
  async function regenerate() {
    op.current ??= crypto.randomUUID();
    setStep('sending');
    try {
      const res = await apiFetch('/api/chronicle/summary-actions/regenerate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId, opId: op.current }),
      });
      const body = (await res.json()) as { ok?: boolean };
      if (!res.ok || body.ok !== true) throw new Error('request failed');
      op.current = null;
      setStep('requested');
    } catch {
      setStep('failed');
    }
  }
  return (
    <section className="flex flex-col gap-[10px]" aria-label={t('summaryTitle')}>
      <SectionTitle title={t('summaryTitle')} />
      <div className={cn(CARD, 'flex flex-col gap-[10px] px-[14px] py-[14px] md:px-[16px]')}>
        <p className="whitespace-pre-line text-[14px] leading-[23px] text-text md:leading-[24px]">{summary.text}</p>
        <div className="flex items-center justify-between gap-3 text-[12px] leading-[16px] md:gap-4">
          <span className="text-text-muted">
            {phrase.summaryMeta(summaryTime(summary.generated_at), formatCount(summary.based_on_count, locale))}
          </span>
          {step === 'idle' && (
            <button type="button" className={ACTION} onClick={() => setStep('confirm')}>
              {t('summaryRegenerate')}
            </button>
          )}
          {(step === 'confirm' || step === 'sending' || step === 'failed') && (
            <span className="flex shrink-0 items-baseline gap-3">
              {step === 'failed' && (
                <span role="alert" className="text-danger-text">
                  {t('summaryFailed')}
                </span>
              )}
              <button type="button" className={ACTION} disabled={step === 'sending'} onClick={() => void regenerate()}>
                {t('summaryConfirm')}
              </button>
              <button
                type="button"
                className={cn(ACTION, 'text-text-muted')}
                disabled={step === 'sending'}
                onClick={() => setStep('idle')}
              >
                {t('summaryCancel')}
              </button>
            </span>
          )}
          {step === 'requested' && (
            <span role="status" className="text-right text-text-muted">
              {t('summaryPending')}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
