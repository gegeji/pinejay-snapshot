import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Info } from 'lucide-react';
import { Link, useParams } from 'react-router-dom';

import { BackLink } from '../../components/ui/BackLink';
import { Button } from '../../components/ui/Button';
import { InlineNotice } from '../../components/ui/PageScaffold';
import { Segment } from '../../components/ui/Segment';
import { textLinkClass } from '../../components/ui/TextLink';
import { useCourseActions, useCourseStream } from '../../hooks/useCourseLive';
import { useCourseDetail, type CourseCurrentPosition } from '../../hooks/useCourses';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { useLocale, useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import { cn } from '../../lib/cn';
import { CourseAbout } from './CourseAbout';
import { CourseClassView } from './CourseClassView';
import { CourseDock, dockActions } from './CourseDock';
import { CourseMapCanvas } from './CourseMapCanvas';
import { CourseMapStrip } from './CourseMapStrip';
import { CourseNodeSheet, CourseSectionCard, detourCount } from './CourseSectionCard';
import { actionNotice } from './courseActionNotice';
import {
  canonicalMainPathEntries,
  layoutCourseGraph,
  MAP_OPTIONS,
  NARROW_MAP_OPTIONS,
  STRIP_OPTIONS,
} from './courseGraph';
import { pendingTurnsOf, tutorIsWriting } from './courseStream';
import { currentSectionOf, sectionName, sectionNumbers, type Translate } from './courseLabels';
import { initialCourseMode, readStoredCourseMode, storeCourseMode, type CourseMode } from './courseMode';

const NARROW_STRIP_OPTIONS = { ...STRIP_OPTIONS, pointGap: 6 };
const NOTICE_MS = 8000;

function positionLabel(m: Translate, position: CourseCurrentPosition): string {
  if (position.state === 'planning') return m(productMessage('courses.ui.planningPosition', {}));
  if (position.state === 'awaiting_start_confirmation') return m(productMessage('courses.ui.waitingConfirmation', {}));
  if (position.detourQuestion)
    return m(productMessage('courses.ui.detourPosition', { question: String(position.detourQuestion) }));
  if (position.pathEntryLabel) return position.pathEntryLabel;
  if (position.lastDeliverySummary) return position.lastDeliverySummary;
  return position.state === 'active'
    ? m(productMessage('courses.ui.courseStarted', {}))
    : m(productMessage('courses.ui.positionUnknown', {}));
}

function ModeSwitch({ mode, onChange }: { mode: CourseMode; onChange: (mode: CourseMode) => void }) {
  const m = useMessage();
  return (
    <Segment
      size="sm"
      value={mode}
      onChange={onChange}
      options={[
        { value: 'map', label: m(productMessage('courses.live.mode.map', {})) },
        { value: 'class', label: m(productMessage('courses.live.mode.class', {})) },
      ]}
    />
  );
}

export default function CourseDetailPage() {
  const m = useMessage();
  const locale = useLocale();
  const narrow = useNarrowScreen();
  const { courseKey = '' } = useParams();
  const { data: course, loading, error, refresh: refreshCourse } = useCourseDetail(courseKey);
  const actions = useCourseActions(courseKey);
  const refreshActions = actions.refresh;
  const [moved, setMoved] = useState(0);
  const onChanged = useCallback(() => {
    void refreshCourse();
    void refreshActions();
    setMoved((n) => n + 1);
  }, [refreshCourse, refreshActions]);
  const stream = useCourseStream(courseKey, onChanged);

  const [mode, setModeState] = useState<CourseMode | null>(null);
  const firstMode = useRef<CourseMode | null>(null);
  if (course && firstMode.current === null) {
    firstMode.current = initialCourseMode(course.currentPosition.state, readStoredCourseMode());
  }
  const activeMode: CourseMode = mode ?? firstMode.current ?? 'map';
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selectedId;
  const [recenter, setRecenter] = useState(0);
  const [scrollTarget, setScrollTarget] = useState<{ id: string } | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const noticeTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  const switchMode = useCallback((next: CourseMode) => {
    setModeState(next);
    storeCourseMode(next);
    setScrollTarget(null);
    setReading(null);
    if (next === 'map') setRecenter((n) => n + 1);
  }, []);

  const sections = useMemo(() => course?.sections ?? [], [course]);
  const current = useMemo(() => currentSectionOf(sections), [sections]);
  const currentSectionId = course?.currentPosition.state === 'active' ? (current?.id ?? null) : null;
  const numbers = useMemo(() => sectionNumbers(sections), [sections]);
  const mainPath = useMemo(() => canonicalMainPathEntries(course?.mainPath ?? []), [course?.mainPath]);

  const pathEntryId = course?.currentPosition.pathEntryId ?? null;
  const mapLayout = useMemo(
    () =>
      layoutCourseGraph(
        sections,
        course?.edges ?? [],
        mainPath,
        course?.stages ?? [],
        pathEntryId,
        currentSectionId,
        narrow ? NARROW_MAP_OPTIONS : MAP_OPTIONS,
      ),
    [pathEntryId, course?.edges, course?.stages, currentSectionId, mainPath, narrow, sections],
  );
  const stripLayout = useMemo(
    () =>
      layoutCourseGraph(
        sections,
        course?.edges ?? [],
        mainPath,
        course?.stages ?? [],
        pathEntryId,
        currentSectionId,
        narrow ? NARROW_STRIP_OPTIONS : STRIP_OPTIONS,
      ),
    [pathEntryId, course?.edges, course?.stages, currentSectionId, mainPath, narrow, sections],
  );

  const view = actions.view;
  const optimistic = stream.optimistic;
  const pendingTurns = useMemo(() => pendingTurnsOf(stream.items, optimistic), [stream.items, optimistic]);
  const writing = tutorIsWriting(stream.items, optimistic, Date.now());
  const canOperate = course?.currentPosition.state === 'active' && view?.canSelect === true;
  const selected = selectedId ?? currentSectionId ?? current?.id ?? null;
  const selectedSection = sections.find((section) => section.id === selected) ?? null;
  const isCurrent = selected !== null && selected === currentSectionId;

  const say = useCallback((text: string | null) => {
    window.clearTimeout(noticeTimer.current);
    setNotice(text);
    if (text) noticeTimer.current = window.setTimeout(() => setNotice(null), NOTICE_MS);
  }, []);

  const onAction = useCallback(
    async (action: { token: string }) => {
      setBusy(true);
      say(null);
      const chosenWhenStarted = selectedRef.current;
      const result = await actions.select(action.token);
      setBusy(false);
      const words = actionNotice(result);
      say(words ? m(words) : null);
      if (result.status === 'accepted') {
        if (selectedRef.current === chosenWhenStarted) setSelectedId(null);
        void stream.refresh();
      }
    },
    [actions, m, say, stream],
  );

  const onSend = useCallback(
    async (text: string) => {
      say(null);
      const chosenWhenStarted = selectedRef.current;
      const accepted = await stream.send(text);
      if (accepted && selectedRef.current === chosenWhenStarted) setSelectedId(null);
      return accepted;
    },
    [say, stream],
  );

  const selectSection = useCallback(
    (id: string) => setSelectedId(id === currentSectionId ? null : id),
    [currentSectionId],
  );

  const backToCurrent = useCallback(() => {
    setSelectedId(null);
    setRecenter((n) => n + 1);
  }, []);

  const viewSection = useCallback(
    (id: string) => {
      switchMode('class');
      setScrollTarget({ id });
    },
    [switchMode],
  );

  if (loading && !course) {
    return (
      <div data-lens="course-detail" className="flex h-full flex-col gap-[12px] p-[16px]">
        <BackLink to="/courses">{m(productMessage('courses.ui.courses', {}))}</BackLink>
        <p className="text-body text-text-muted">{m(productMessage('courses.ui.loadingSummary', {}))}</p>
      </div>
    );
  }
  if (error && !course) {
    return (
      <div data-lens="course-detail" className="flex h-full flex-col gap-[12px] p-[16px]">
        <BackLink to="/courses">{m(productMessage('courses.ui.courses', {}))}</BackLink>
        <InlineNotice tone="error">{error}</InlineNotice>
      </div>
    );
  }
  if (!course) return null;

  const branchTotal = sections.filter((section) => section.lane > 0).length;
  const sep = m(productMessage('courses.detail.separator', {}));
  const currentNode = mapLayout.currentNode;
  const currentModule = mapLayout.currentModuleIndex >= 0 ? mapLayout.modules[mapLayout.currentModuleIndex] : null;
  const currentStage = mapLayout.hasStages ? (currentModule?.stage ?? null) : null;
  const currentNumber = currentNode?.section ? numbers.get(currentNode.section.id) : undefined;
  const lessonLabel = currentNumber ? m(productMessage('courses.detail.metaOrdinal', { n: currentNumber })) : null;
  const stripLabel = narrow
    ? [
        currentStage
          ? m(productMessage('courses.detail.chapter', { n: currentStage.ordinal, title: currentStage.title }))
          : null,
        currentModule?.entry.label ?? null,
        lessonLabel,
      ]
        .filter(Boolean)
        .join(sep)
    : (lessonLabel ?? '');
  const aboutPosition = currentStage
    ? m(productMessage('courses.detail.summaryChapter', { n: currentStage.ordinal }))
    : positionLabel(m, course.currentPosition);

  const dock = canOperate ? (
    <CourseDock
      actions={dockActions(view?.handoff?.actions)}
      notice={notice}
      busy={busy}
      onAction={(action) => void onAction(action)}
      onSend={onSend}
      className="mx-auto w-full max-w-[720px]"
    />
  ) : null;

  const about = (
    <CourseAbout course={course} position={aboutPosition} open={aboutOpen} onClose={() => setAboutOpen(false)} />
  );
  const title = <span className="min-w-0 truncate text-[15px] font-semibold leading-5 text-text">{course.title}</span>;

  const narrowHeader = (
    <header className="flex h-[52px] shrink-0 items-center gap-[8px] border-b border-border bg-canvas px-[12px]">
      <Link
        to="/courses"
        aria-label={m(productMessage('courses.ui.courses', {}))}
        className={textLinkClass('plain', 'flex')}
      >
        <ChevronLeft size={18} aria-hidden />
      </Link>
      <div className="flex min-w-0 grow">{title}</div>
      <Button
        icon
        size="sm"
        variant="ghost"
        aria-label={m(productMessage('courses.live.about', {}))}
        onClick={() => setAboutOpen(true)}
      >
        <Info size={16} aria-hidden />
      </Button>
      <Button
        size="sm"
        className="rounded-sm"
        onClick={() => switchMode(activeMode === 'map' ? 'class' : 'map')}
        data-mode-toggle
      >
        {m(productMessage(activeMode === 'map' ? 'courses.live.mode.class' : 'courses.live.mode.map', {}))}
      </Button>
    </header>
  );

  if (activeMode === 'class') {
    return (
      <div
        data-lens="course-detail"
        data-course-mode="class"
        className="flex h-full min-h-0 flex-col overflow-hidden bg-surface"
      >
        {narrow ? (
          narrowHeader
        ) : (
          <header className="flex h-[44px] shrink-0 items-center gap-[12px] bg-canvas px-[20px]">
            <BackLink to="/courses">{m(productMessage('courses.ui.courses', {}))}</BackLink>
            {title}
            <div className="grow" />
            <button type="button" className={textLinkClass('action')} onClick={() => setAboutOpen(true)}>
              {m(productMessage('courses.live.about', {}))}
            </button>
            <ModeSwitch mode="class" onChange={switchMode} />
          </header>
        )}
        <div className={cn('shrink-0 border-b border-border bg-canvas', narrow ? 'px-[12px] pb-[8px]' : 'px-[20px]')}>
          <CourseMapStrip
            layout={stripLayout}
            narrow={narrow}
            currentLabel={stripLabel}
            numbers={numbers}
            readingId={reading}
            onPick={(id) => setScrollTarget({ id })}
          />
        </div>
        <CourseClassView
          sections={sections}
          numbers={numbers}
          items={stream.items}
          optimistic={stream.optimistic}
          loading={stream.loading}
          failed={stream.failed}
          actions={view}
          busy={busy}
          onPick={(token) => void onAction({ token })}
          onRetry={(id) => void stream.retry(id)}
          scrollTarget={scrollTarget}
          onReading={setReading}
          footer={
            dock ? (
              <div
                className={cn(
                  'shrink-0 border-t border-border bg-surface px-[20px] pt-[14px]',
                  narrow ? 'px-[12px] pb-[24px] pt-[10px]' : 'pb-[16px]',
                )}
              >
                {dock}
              </div>
            ) : null
          }
        />
        {about}
      </div>
    );
  }

  const selectedNumber = selectedSection ? (numbers.get(selectedSection.id) ?? selectedSection.ordinal) : 0;
  return (
    <div
      data-lens="course-detail"
      data-course-mode="map"
      className="flex h-full min-h-0 flex-col overflow-hidden bg-canvas"
    >
      {narrow ? narrowHeader : null}
      <div className="relative min-h-0 flex-1">
        <CourseMapCanvas
          layout={mapLayout}
          numbers={numbers}
          narrow={narrow}
          selectedId={selected}
          onSelect={selectSection}
          recenterKey={recenter}
          insetRight={narrow ? 0 : 596}
          insetBottom={narrow ? 230 : 0}
        />
        {narrow ? null : (
          <div
            className="absolute left-4 top-4 z-10 flex max-w-[calc(100%-640px)] items-center gap-[10px] rounded-[12px] bg-surface px-[14px] py-[8px]"
            style={{ boxShadow: '0 1px 3px #00000014, 0 0 0 1px var(--border)' }}
          >
            <BackLink to="/courses" className="shrink-0">
              {m(productMessage('courses.ui.courses', {}))}
            </BackLink>
            {title}
            <span className="shrink-0 whitespace-nowrap text-meta text-text-muted">
              {m(productMessage('courses.detail.mapSummary', { sections: sections.length, branches: branchTotal }))}
            </span>
            <span className="h-[16px] w-px shrink-0 bg-border" />
            <button
              type="button"
              className={textLinkClass('action', 'shrink-0 whitespace-nowrap')}
              onClick={() => setAboutOpen(true)}
            >
              {m(productMessage('courses.live.about', {}))}
            </button>
            <ModeSwitch mode="map" onChange={switchMode} />
          </div>
        )}
        {narrow ? (
          <CourseNodeSheet
            section={selectedSection}
            title={selectedSection ? sectionName(m, locale, selectedSection, selectedNumber) : ''}
            kind={
              selectedSection && selectedSection.lane > 0 && selectedSection.pathEntryLabel
                ? m(productMessage('courses.live.detourFrom', { anchor: selectedSection.pathEntryLabel }))
                : null
            }
            isCurrent={isCurrent}
            onView={() => selectedSection && viewSection(selectedSection.id)}
            onBackToCurrent={backToCurrent}
          />
        ) : (
          <CourseSectionCard
            courseKey={courseKey}
            section={selectedSection}
            number={selectedNumber}
            detours={selectedSection ? detourCount(course.edges, selectedSection.id) : 0}
            isCurrent={isCurrent}
            refreshKey={moved}
            pendingTurns={pendingTurns}
            writing={writing}
            onRetry={(id) => void stream.retry(id)}
            dock={dock}
            onBackToCurrent={backToCurrent}
          />
        )}
      </div>
      {about}
    </div>
  );
}
