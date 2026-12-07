import type { ReactNode } from 'react';

import { Drawer } from '../../components/ui/Drawer';
import { InlineNotice } from '../../components/ui/PageScaffold';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import type { CourseDetail, CourseStage, CourseUsageRollup } from '../../hooks/useCourses';
import { useLocale, useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import { formatCompactNumber, formatCost, formatShanghaiDateTime, studyTimeLabel } from '../../lib/format';
import type { Translate } from './courseLabels';

function stageTone(status: CourseStage['status']): StatusTone {
  return status === 'active' ? 'positive' : status === 'completed' ? 'idle' : 'warning';
}

function stageStatusLabel(m: Translate, status: CourseStage['status']): string {
  if (status === 'active') return m(productMessage('courses.ui.stageActive', {}));
  if (status === 'completed') return m(productMessage('courses.ui.stageCompleted', {}));
  return m(productMessage('courses.ui.stageRedirected', {}));
}

function costLabel(m: Translate, usage: CourseUsageRollup): string {
  if (!usage.costKnown) return m(productMessage('courses.ui.unknown', {}));
  const cost = formatCost(usage.costUsd, usage.estimatedCostUsd > 0, m);
  return usage.hasPreCutoverTurns ? `≥ ${cost}` : cost;
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-[8px] border-t border-border pt-[16px] first:border-t-0 first:pt-0">
      <h3 className="text-row font-semibold text-text">{title}</h3>
      {children}
    </section>
  );
}

function NumberedList({ items, label }: { items: string[]; label?: string }) {
  return (
    <ol aria-label={label} className="flex flex-col gap-[6px]">
      {items.map((item, index) => (
        <li key={`${index}:${item}`} className="flex gap-[12px] text-row">
          <span className="w-[18px] shrink-0 text-meta tabular-nums text-text-muted">{index + 1}</span>
          <span className="text-text">{item}</span>
        </li>
      ))}
    </ol>
  );
}

export function CourseAbout({
  course,
  position,
  open,
  onClose,
}: {
  course: CourseDetail;
  position: string;
  open: boolean;
  onClose: () => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  const usage = course.usage as typeof course.usage | undefined;
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title={m(productMessage('courses.live.about', {}))}
      width={440}
      fullScreenNarrow
    >
      <div className="flex flex-col gap-[16px]" data-course-about>
        {course.readErrors.length > 0 ? (
          <InlineNotice tone="warn">{m(productMessage('courses.ui.partialSources', {}))}</InlineNotice>
        ) : null}
        <Block title={m(productMessage('courses.ui.courseGoal', {}))}>
          <p className="text-body text-text-secondary">
            {course.purpose || m(productMessage('courses.ui.noGoal', {}))}
          </p>
          {course.outcomes.length > 0 ? (
            <NumberedList
              label={m(productMessage('courses.ui.outcomes', {}))}
              items={course.outcomes.map((outcome) => outcome.description || outcome.id)}
            />
          ) : null}
          {course.latestRevisionSummary ? (
            <p className="text-meta text-text-muted">
              {m(productMessage('courses.ui.latestChange', {}))}
              {course.latestRevisionSummary}
            </p>
          ) : null}
        </Block>
        <Block title={m(productMessage('courses.detail.preferences.title', { n: course.preferences.length }))}>
          {course.preferences.length === 0 ? (
            <p className="text-body text-text-muted">{m(productMessage('courses.detail.preferences.empty', {}))}</p>
          ) : (
            <NumberedList items={course.preferences} />
          )}
        </Block>
        <Block title={m(productMessage('courses.ui.stages', {}))}>
          {course.stages.length === 0 ? (
            <p className="text-body text-text-muted">{m(productMessage('courses.ui.noStages', {}))}</p>
          ) : (
            <ol className="flex flex-col gap-[8px]">
              {course.stages.map((stage) => (
                <li key={stage.id} className="flex flex-col gap-[2px] text-row">
                  <div className="flex items-baseline justify-between gap-[12px]">
                    <span className={stage.status === 'active' ? 'font-semibold text-text' : 'text-text'}>
                      {m(productMessage('courses.detail.chapter', { n: stage.ordinal, title: stage.title }))}
                    </span>
                    <StatusDot tone={stageTone(stage.status)}>
                      {m(
                        productMessage('courses.ui.stageModules', {
                          n: stage.moduleCount,
                          status: stageStatusLabel(m, stage.status),
                        }),
                      )}
                    </StatusDot>
                  </div>
                  {stage.transitionReason ? (
                    <span className="text-meta text-text-muted">{stage.transitionReason}</span>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </Block>
        <Block title={m(productMessage('courses.ui.usage', {}))}>
          {usage ? (
            <p className="text-row text-text-secondary">
              {m(
                productMessage('courses.detail.summary', {
                  position,
                  sections: course.learnedSectionCount,
                  recent: studyTimeLabel(course.studyTime?.last7dMinutes, m),
                  cost: costLabel(m, usage.allTime),
                }),
              )}
            </p>
          ) : null}
          {usage?.allTime.hasPreCutoverTurns && course.usageAccountingCutoverAt ? (
            <p className="text-meta text-text-muted">
              {m(
                productMessage('courses.ui.cutover', {
                  date: formatShanghaiDateTime(course.usageAccountingCutoverAt, locale),
                }),
              )}
            </p>
          ) : null}
          {usage?.byProviderModel.length ? (
            <ul className="flex flex-col gap-[6px]">
              {usage.byProviderModel.map((row) => (
                <li
                  key={`${row.provider}:${row.modelId}`}
                  className="flex items-baseline justify-between gap-[12px] text-row"
                >
                  <span className="min-w-0">
                    <span className="text-text">{row.provider}</span>
                    <span className="ml-2 text-meta text-text-muted">{row.modelId}</span>
                  </span>
                  <span className="flex shrink-0 gap-[12px] tabular-nums text-text-secondary">
                    <span>{formatCompactNumber(row.tokensIn + row.tokensOut)}</span>
                    <span>{costLabel(m, row)}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : usage ? (
            <p className="text-body text-text-muted">{m(productMessage('courses.ui.noModelUsage', {}))}</p>
          ) : (
            <p className="text-body text-text-muted">{m(productMessage('courses.ui.unknownModelUsage', {}))}</p>
          )}
        </Block>
      </div>
    </Drawer>
  );
}
