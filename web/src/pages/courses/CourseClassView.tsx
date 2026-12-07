import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';

import { Button } from '../../components/ui/Button';
import { InlineNotice } from '../../components/ui/PageScaffold';
import type { CourseActionsView, CourseStreamItem } from '../../hooks/useCourseLive';
import type { LearnedSectionSummary } from '../../hooks/useCourses';
import { useLocale, useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import { LearnerBubble, TutorMessage } from './CourseMessages';
import { sectionName } from './courseLabels';
import { readingSectionId } from './readingPosition';
import { groupBySection, tutorIsWriting, type OptimisticMessage } from './courseStream';

const STICK_DISTANCE = 80;
const READING_LINE = 48;
const USER_MOVE_MS = 250;

function PracticeCard({
  item,
  actions,
  onPick,
  busy,
}: {
  item: Extract<CourseStreamItem, { kind: 'practice_card' }>;
  actions: CourseActionsView | null;
  onPick: (token: string) => void;
  busy: boolean;
}) {
  const m = useMessage();
  const live = actions?.practice && actions.practice.id === item.activityId ? actions.practice : null;
  const pending = live ? live.options : [];
  return (
    <article
      data-course-practice={item.activityId}
      className="flex flex-col gap-[8px] rounded-md border border-border px-[14px] py-[12px]"
    >
      <div className="text-meta text-text-muted">
        {item.title || m(productMessage('courses.live.practiceLabel', {}))}
      </div>
      {item.prompt ? <p className="whitespace-pre-line text-[15px] leading-[24px] text-text">{item.prompt}</p> : null}
      {pending.length > 0 && actions?.canSelect ? (
        <div className="flex flex-wrap gap-[8px]">
          {pending.map((option) => (
            <Button key={option.token} className="rounded-sm" disabled={busy} onClick={() => onPick(option.token)}>
              {option.label}
            </Button>
          ))}
        </div>
      ) : item.options.length > 0 ? (
        <ul className="flex flex-col gap-[4px] text-row text-text-secondary">
          {item.options.map((label) => (
            <li key={label}>{label}</li>
          ))}
        </ul>
      ) : null}
      {live?.expectsText ? (
        <p className="text-meta text-text-muted">{m(productMessage('courses.live.practiceTextNote', {}))}</p>
      ) : null}
    </article>
  );
}

export function CourseClassView({
  sections,
  numbers,
  items,
  optimistic,
  loading,
  failed,
  actions,
  busy,
  onPick,
  onRetry,
  scrollTarget,
  onReading,
  footer,
}: {
  sections: readonly LearnedSectionSummary[];
  numbers: ReadonlyMap<string, number>;
  items: readonly CourseStreamItem[];
  optimistic: readonly OptimisticMessage[];
  loading: boolean;
  failed: boolean;
  actions: CourseActionsView | null;
  busy: boolean;
  onPick: (token: string) => void;
  onRetry: (requestId: string) => void;
  scrollTarget: { id: string } | null;
  onReading?: (sectionId: string | null) => void;
  footer: ReactNode;
}) {
  const m = useMessage();
  const locale = useLocale();
  const scroller = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const seen = useRef<{ id: string } | null>(null);
  const sectionById = useMemo(() => new Map(sections.map((section) => [section.id, section])), [sections]);
  const blocks = useMemo(() => groupBySection(items), [items]);
  const writing = tutorIsWriting(items, optimistic, Date.now());

  const toEnd = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const userMoving = useRef(false);
  const userTimer = useRef<number | undefined>(undefined);
  const lockedReading = useRef<string | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const readingCallback = useRef(onReading);
  readingCallback.current = onReading;
  useEffect(() => () => window.clearTimeout(userTimer.current), []);
  const markUser = useCallback(() => {
    userMoving.current = true;
    lockedReading.current = null;
    window.clearTimeout(userTimer.current);
    userTimer.current = window.setTimeout(() => {
      userMoving.current = false;
    }, USER_MOVE_MS);
  }, []);
  const report = useCallback(() => {
    const el = scroller.current;
    const callback = readingCallback.current;
    if (!el || !callback) return;
    if (lockedReading.current) {
      callback(lockedReading.current);
      return;
    }
    const top = el.getBoundingClientRect().top;
    const dividers = [...el.querySelectorAll<HTMLElement>('[data-section-divider]')].map((node) => ({
      id: node.dataset.sectionDivider ?? '',
      top: node.getBoundingClientRect().top - top,
    }));
    callback(
      readingSectionId(dividers, READING_LINE, el.scrollHeight - el.scrollTop - el.clientHeight < STICK_DISTANCE),
    );
  }, []);

  useEffect(() => {
    const node = content.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      if (stick.current && !pending.current) toEnd();
      report();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [toEnd, report]);

  const pending = useRef<{ id: string } | null>(null);
  if (scrollTarget && pending.current !== scrollTarget && seen.current !== scrollTarget) {
    pending.current = scrollTarget;
    seen.current = scrollTarget;
    stick.current = false;
  }
  useLayoutEffect(() => {
    const target = pending.current;
    if (target) {
      const divider = [...(scroller.current?.querySelectorAll<HTMLElement>('[data-section-divider]') ?? [])].find(
        (node) => node.dataset.sectionDivider === target.id,
      );
      if (divider) {
        pending.current = null;
        lockedReading.current = target.id;
        divider.scrollIntoView?.({ block: 'start' });
      } else if (!loading) {
        pending.current = null;
        stick.current = true;
        toEnd();
      }
      return;
    }
    if (stick.current) toEnd();
  }, [items.length, optimistic.length, optimistic, writing, loading, scrollTarget, sections, toEnd]);

  useLayoutEffect(() => {
    report();
  }, [items, sections, report]);

  return (
    <>
      <div
        ref={scroller}
        data-course-stream
        onWheel={markUser}
        onTouchMove={markUser}
        onKeyDown={markUser}
        onPointerDown={() => {
          markUser();
          window.addEventListener('pointerup', markUser, { once: true });
        }}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < STICK_DISTANCE) stick.current = true;
          else if (userMoving.current) stick.current = false;
          report();
        }}
        className="min-h-0 flex-1 overflow-y-auto px-[16px] pb-[24px] pt-[20px]"
      >
        <div ref={content} className="mx-auto flex w-full max-w-[720px] flex-col gap-[16px]">
          {failed && items.length === 0 ? (
            <InlineNotice tone="warn">{m(productMessage('courses.live.streamFailed', {}))}</InlineNotice>
          ) : loading && items.length === 0 ? (
            <p className="text-body text-text-muted">{m(productMessage('courses.live.loadingStream', {}))}</p>
          ) : items.length === 0 && optimistic.length === 0 ? (
            <p className="text-body text-text-muted">{m(productMessage('courses.live.emptyStream', {}))}</p>
          ) : null}
          {blocks.map((block, index) => {
            const section = block.sectionId ? sectionById.get(block.sectionId) : undefined;
            const startsSection = section && blocks.findIndex((other) => other.sectionId === block.sectionId) === index;
            return (
              <div key={`${block.sectionId ?? 'none'}:${block.items[0].id}`} className="flex flex-col gap-[14px]">
                {section && startsSection ? (
                  <div data-section-divider={section.id} className="flex scroll-mt-[8px] items-center gap-[12px]">
                    <div className="h-px grow bg-border" />
                    <div className="text-meta text-accent-text">
                      {m(
                        productMessage('courses.live.sectionDivider', {
                          n: numbers.get(section.id) ?? section.ordinal,
                          title: sectionName(m, locale, section, numbers.get(section.id)),
                        }),
                      )}
                    </div>
                    <div className="h-px grow bg-border" />
                  </div>
                ) : null}
                {block.items.map((item) => {
                  switch (item.kind) {
                    case 'tutor_message':
                      return (
                        <TutorMessage
                          key={item.id}
                          text={item.text}
                          figures={item.figures}
                          files={item.files}
                          sessionId={item.sessionId}
                          messageId={item.id}
                          voiceScene={item.voiceScene}
                        />
                      );
                    case 'learner_message':
                      return <LearnerBubble key={item.id} text={item.text} />;
                    case 'selection':
                    case 'practice_answer':
                      return <LearnerBubble key={item.id} text={item.label} />;
                    case 'practice_card':
                      return <PracticeCard key={item.id} item={item} actions={actions} onPick={onPick} busy={busy} />;
                  }
                })}
              </div>
            );
          })}
          {optimistic.map((entry) => (
            <LearnerBubble
              key={entry.requestId}
              text={entry.text}
              state={entry.status === 'failed' ? 'failed' : 'sending'}
              onRetry={() => onRetry(entry.requestId)}
            />
          ))}
          {writing ? (
            <p role="status" data-course-writing className="animate-pulse text-meta text-text-muted">
              {m(productMessage('courses.live.writing', {}))}
            </p>
          ) : null}
        </div>
      </div>
      {footer}
    </>
  );
}
