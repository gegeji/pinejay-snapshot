import { BookOpen, RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useState } from 'react';

import { Button } from '../../components/ui/Button';
import { InlineNotice, MetricCard, PageBody, PageHeader, PageScaffold } from '../../components/ui/PageScaffold';
import { Panel, PanelHeader, PANEL_ROW } from '../../components/ui/Panel';
import { StatusDot, type StatusTone } from '../../components/ui/StatusDot';
import {
  useCourses,
  type CourseCurrentPosition,
  type CourseListItem,
  type CourseUsageRollup,
} from '../../hooks/useCourses';
import { formatCost, formatShanghaiDateTime, formatShortDate, studyTimeLabel } from '../../lib/format';
import { cn } from '../../lib/cn';
import { TAB_WITH_COUNT, TabCount, tabClass } from '../../components/ui/TabCount';
import { useLocale, useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';

function positionLabel(m: ReturnType<typeof useMessage>, position: CourseCurrentPosition): string {
  if (position.state === 'planning') return m(productMessage('courses.ui.planningPosition', {}));
  if (position.state === 'awaiting_start_confirmation') return m(productMessage('courses.ui.readyPosition', {}));
  if (position.detourQuestion)
    return m(productMessage('courses.ui.detourPosition', { question: String(position.detourQuestion) }));
  if (position.pathEntryLabel) return position.pathEntryLabel;
  if (position.lastDeliverySummary) return position.lastDeliverySummary;
  return position.state === 'active'
    ? m(productMessage('courses.ui.activeNoPosition', {}))
    : m(productMessage('courses.ui.positionUnavailable', {}));
}

function statusLabel(m: ReturnType<typeof useMessage>, course: CourseListItem): string {
  if (course.lifecycleStatus === 'planning') return m(productMessage('courses.ui.planning', {}));
  if (course.lifecycleStatus === 'awaiting_start_confirmation')
    return m(productMessage('courses.ui.awaitingStart', {}));
  if (course.lifecycleStatus === 'active') return m(productMessage('courses.ui.active', {}));
  return m(productMessage('courses.ui.unknownStatus', {}));
}

function statusTone(course: CourseListItem): StatusTone {
  if (course.lifecycleStatus === 'active') return 'positive';
  if (course.lifecycleStatus === 'awaiting_start_confirmation') return 'warning';
  if (course.lifecycleStatus === 'planning') return 'idle';
  return 'danger';
}

function courseCostLabel(m: ReturnType<typeof useMessage>, course: CourseListItem): string {
  const usage = course.usage?.allTime;
  if (!usage?.costKnown) return m(productMessage('courses.ui.unknown', {}));
  const formatted = formatCost(usage.costUsd, usage.estimatedCostUsd > 0, m);
  return usage.hasPreCutoverTurns || usage.costKnownTurns < usage.turnCount ? `≥ ${formatted}` : formatted;
}

const COURSE_TABLE_HEADERS = ['status', 'course', 'position', 'lastLesson', 'sections', 'lastStudied', 'cost'] as const;
const COURSE_TABLE_COLUMNS = 'xl:grid-cols-[84px_200px_minmax(0,1fr)_minmax(0,1fr)_80px_80px_96px]';
const NUMERIC_COLUMNS = new Set<string>(['sections', 'lastStudied', 'cost']);

function sumUsage(courses: readonly CourseListItem[], period: 'allTime' | 'last7d'): CourseUsageRollup {
  return courses.reduce<CourseUsageRollup>(
    (total, course) => {
      const usage = course.usage?.[period];
      if (!usage) return total;
      return {
        tokensIn: total.tokensIn + usage.tokensIn,
        tokensOut: total.tokensOut + usage.tokensOut,
        cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
        cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
        cacheReadKnownTurns: total.cacheReadKnownTurns + usage.cacheReadKnownTurns,
        cacheWriteKnownTurns: total.cacheWriteKnownTurns + usage.cacheWriteKnownTurns,
        costUsd: total.costUsd + usage.costUsd,
        costKnown: total.costKnown || usage.costKnown,
        costKnownTurns: total.costKnownTurns + usage.costKnownTurns,
        estimatedCostUsd: total.estimatedCostUsd + usage.estimatedCostUsd,
        turnCount: total.turnCount + usage.turnCount,
        hasPreCutoverTurns: total.hasPreCutoverTurns || Boolean(usage.hasPreCutoverTurns),
      };
    },
    {
      tokensIn: 0,
      tokensOut: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheReadKnownTurns: 0,
      cacheWriteKnownTurns: 0,
      costUsd: 0,
      costKnown: false,
      costKnownTurns: 0,
      estimatedCostUsd: 0,
      turnCount: 0,
      hasPreCutoverTurns: false,
    },
  );
}

function aggregateCostLabel(m: ReturnType<typeof useMessage>, usage: CourseUsageRollup, complete: boolean): string {
  if (!usage.costKnown) return m(productMessage('courses.ui.unknown', {}));
  const formatted = formatCost(usage.costUsd, usage.estimatedCostUsd > 0, m);
  return complete && !usage.hasPreCutoverTurns ? formatted : `≥ ${formatted}`;
}

function aggregateCostDetail(
  m: ReturnType<typeof useMessage>,
  usage: CourseUsageRollup,
  courseCount: number,
  knownCourses: number,
): string {
  if (knownCourses < courseCount)
    return m(productMessage('courses.ui.usageCoverage', { known: knownCourses, total: courseCount }));
  if (!usage.costKnown) return m(productMessage('courses.ui.costUnrecorded', { n: courseCount }));
  if (usage.costKnownTurns < usage.turnCount) {
    return m(productMessage('courses.ui.costCoverage', { known: usage.costKnownTurns, total: usage.turnCount }));
  }
  return m(productMessage('courses.ui.courseTotal', { n: courseCount }));
}

function CourseRow({ course }: { course: CourseListItem }) {
  const m = useMessage();
  const locale = useLocale();
  const lastLesson = course.lifecycleStatus === 'active' ? course.currentPosition.lastDeliverySummary : null;
  const lastStudied = course.currentPosition.updatedAt ?? course.updatedAt;
  const position = positionLabel(m, course.currentPosition);
  const partial =
    course.readErrors.length > 0 ? (
      <span className="ml-2 text-meta text-text-secondary">{m(productMessage('courses.ui.partialCourse', {}))}</span>
    ) : null;
  return (
    <li data-course-row={course.courseKey} className={PANEL_ROW}>
      <Link
        to={`/courses/${encodeURIComponent(course.courseKey)}`}
        className={cn(
          'focus-ring group block px-[16px] py-[10px] text-row outline-none transition-colors duration-100 [@media(hover:hover)]:hover:bg-hover',
          'xl:grid xl:items-center xl:gap-x-[16px] xl:py-[9px]',
          COURSE_TABLE_COLUMNS,
        )}
      >
        <span className="flex items-baseline justify-between gap-[12px] xl:contents">
          <span className="min-w-0 truncate text-text xl:order-2">{course.title}</span>
          <span className="shrink-0 xl:order-1" data-course-status={course.lifecycleStatus}>
            <StatusDot tone={statusTone(course)}>{statusLabel(m, course)}</StatusDot>
          </span>
        </span>
        <span className="mt-[2px] block min-w-0 text-text xl:order-3 xl:mt-0 xl:truncate">
          {position}
          {partial}
        </span>
        <span
          className={cn(
            'hidden min-w-0 truncate xl:order-4 xl:block',
            lastLesson ? 'text-text-secondary' : 'text-text-muted',
          )}
        >
          {lastLesson ?? m(productMessage('courses.ui.none', {}))}
        </span>
        <span
          className={cn(
            'hidden text-right tabular-nums xl:order-5 xl:block',
            course.learnedSectionCount === 0 ? 'text-text-muted' : 'text-text-secondary',
          )}
        >
          {course.learnedSectionCount}
        </span>
        <span className="hidden text-right tabular-nums text-text-secondary xl:order-6 xl:block">
          {formatShortDate(lastStudied, locale)}
        </span>
        <span className="hidden text-right tabular-nums text-text-secondary xl:order-7 xl:block">
          {courseCostLabel(m, course)}
        </span>
        <span className="mt-[2px] block text-meta text-text-secondary xl:hidden">
          {m(
            productMessage('courses.list.narrowMeta', {
              n: course.learnedSectionCount,
              date: formatShortDate(lastStudied, locale),
              cost: courseCostLabel(m, course),
            }),
          )}
        </span>
      </Link>
    </li>
  );
}

export default function CoursesPage() {
  const m = useMessage();
  const locale = useLocale();
  const { courses, usageAccountingCutoverAt, loading, error, refresh } = useCourses();
  const [lifecycle, setLifecycle] = useState<'all' | 'active' | 'planning' | 'awaiting_start_confirmation'>('all');
  const activeCount = courses.filter((course) => course.lifecycleStatus === 'active').length;
  const awaitingCount = courses.filter((course) => course.lifecycleStatus === 'awaiting_start_confirmation').length;
  const learnedCount = courses.reduce((sum, course) => sum + course.learnedSectionCount, 0);
  const allTimeUsage = sumUsage(courses, 'allTime');
  const allTimeUsageKnownCourses = courses.filter((course) => Boolean(course.usage?.allTime)).length;
  const allTimeUsageComplete = allTimeUsageKnownCourses === courses.length;
  const studyKnown = courses.filter((course) => course.studyTime?.last7dMinutes != null);
  const studyMinutes = studyKnown.reduce((sum, course) => sum + (course.studyTime?.last7dMinutes ?? 0), 0);
  const tabs = [
    ['all', m(productMessage('courses.ui.all', {})), courses.length],
    ['active', m(productMessage('courses.ui.active', {})), activeCount],
    [
      'planning',
      m(productMessage('courses.ui.planning', {})),
      courses.filter((course) => course.lifecycleStatus === 'planning').length,
    ],
    ['awaiting_start_confirmation', m(productMessage('courses.ui.confirmStart', {})), awaitingCount],
  ] as const;
  const visibleCourses =
    lifecycle === 'all' ? courses : courses.filter((course) => course.lifecycleStatus === lifecycle);

  return (
    <PageScaffold data-lens="courses" className="h-full">
      <PageHeader
        eyebrow={m(productMessage('shell.nav.other', {}))}
        title={m(productMessage('courses.ui.courses', {}))}
        actions={
          <Button onClick={() => void refresh()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} aria-hidden />
            {m(productMessage('courses.ui.refresh', {}))}
          </Button>
        }
      />
      <PageBody className="flex flex-col gap-[16px] pb-10">
        {error ? (
          <InlineNotice tone="error">
            {m(productMessage('courses.ui.courseReadFailed', {}))}
            {error}
          </InlineNotice>
        ) : null}

        {courses.length > 0 ? (
          <div
            className="grid grid-cols-2 gap-[12px] xl:grid-cols-4 xl:gap-[16px]"
            aria-label={m(productMessage('courses.ui.overview', {}))}
            data-course-usage-summary
          >
            <MetricCard
              label={m(productMessage('courses.ui.courses', {}))}
              value={courses.length}
              detail={m(productMessage('courses.ui.courseActivity', { active: activeCount, waiting: awaitingCount }))}
            />
            <MetricCard
              label={m(productMessage('courses.ui.learnedSections', {}))}
              value={learnedCount}
              detail={m(productMessage('courses.ui.allCoursesTotal', {}))}
            />
            <MetricCard
              label={m(productMessage('courses.ui.last7d', {}))}
              value={studyTimeLabel(studyKnown.length === 0 ? null : studyMinutes, m)}
              detail={
                studyKnown.length > 0 && studyKnown.length < courses.length
                  ? m(productMessage('courses.ui.studyCoverage', { known: studyKnown.length, total: courses.length }))
                  : m(productMessage('courses.ui.studyBasis', {}))
              }
            />
            <MetricCard
              label={m(productMessage('courses.ui.totalCost', {}))}
              value={aggregateCostLabel(m, allTimeUsage, allTimeUsageComplete)}
              detail={aggregateCostDetail(m, allTimeUsage, courses.length, allTimeUsageKnownCourses)}
            />
          </div>
        ) : null}
        {allTimeUsage.hasPreCutoverTurns && usageAccountingCutoverAt ? (
          <InlineNotice tone="warn">
            {m(
              productMessage('courses.ui.cutover', { date: formatShanghaiDateTime(usageAccountingCutoverAt, locale) }),
            )}
          </InlineNotice>
        ) : null}

        {loading && courses.length === 0 ? (
          <div className="rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-5 py-10 text-body text-text-muted">
            {m(productMessage('courses.ui.loadingCourses', {}))}
          </div>
        ) : null}
        {!loading && !error && courses.length === 0 ? (
          <div className="rounded-md bg-inset shadow-[inset_0_0_0_1px_var(--inset-border)] px-5 py-12">
            <div className="mb-3 grid h-10 w-10 place-items-center rounded-full bg-surface text-text-muted">
              <BookOpen size={17} aria-hidden />
            </div>
            <h2 className="text-h2 text-text">{m(productMessage('courses.ui.emptyCourses', {}))}</h2>
            <p className="mt-1 text-body text-text-muted">{m(productMessage('courses.ui.emptyCoursesHint', {}))}</p>
          </div>
        ) : null}
        {courses.length > 0 ? (
          <section aria-label={m(productMessage('courses.list.ariaLabel', {}))} className="flex flex-col gap-[16px]">
            <div
              className="flex flex-wrap gap-[24px]"
              role="tablist"
              aria-label={m(productMessage('courses.ui.courseStatus', {}))}
            >
              {tabs.map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={lifecycle === key}
                  onClick={() => setLifecycle(key)}
                  className={cn(TAB_WITH_COUNT, tabClass(lifecycle === key), 'gap-[6px]')}
                >
                  <span>{label}</span> <TabCount>{count}</TabCount>
                </button>
              ))}
            </div>
            <Panel>
              <PanelHeader className="hidden gap-x-[16px] xl:grid xl:grid-cols-[84px_200px_minmax(0,1fr)_minmax(0,1fr)_80px_80px_96px]">
                {COURSE_TABLE_HEADERS.map((key) => (
                  <span key={key} className={cn(NUMERIC_COLUMNS.has(key) && 'text-right')}>
                    {m(productMessage(`courses.list.column.${key}`, {}))}
                  </span>
                ))}
              </PanelHeader>
              <ul>
                {visibleCourses.map((course) => (
                  <CourseRow key={course.courseKey} course={course} />
                ))}
              </ul>
            </Panel>
          </section>
        ) : null}
      </PageBody>
    </PageScaffold>
  );
}
