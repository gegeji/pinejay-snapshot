import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';

import { Button } from '../../components/ui/Button';
import { MarkdownText } from '../../components/ui/MarkdownText';
import { InlineNotice } from '../../components/ui/PageScaffold';
import { useCourseSectionDetail, type LearnedSectionEdge, type LearnedSectionSummary } from '../../hooks/useCourses';
import { useLocale, useMessage } from '../../i18n';
import { message as productMessage } from '../../../../src/shared/i18n/messages';
import { formatShortDate } from '../../lib/format';
import { LearnerBubble, TutorMessage } from './CourseMessages';
import { sectionName } from './courseLabels';
import { remarkCjkStrong } from './cjkStrong';
import { remarkRichBlocks, richBlockComponents } from './richBlocks';
import type { PendingTurn } from './courseStream';

export function sectionMeta(
  m: ReturnType<typeof useMessage>,
  locale: ReturnType<typeof useLocale>,
  section: LearnedSectionSummary,
  number: number,
  detours: number,
): string {
  const parts = [
    m(productMessage('courses.detail.metaOrdinal', { n: number })),
    formatShortDate(section.createdAt, locale),
    section.conversationTurnCount == null
      ? m(productMessage('courses.ui.unknownTurns', {}))
      : m(productMessage('courses.detail.metaTurns', { n: section.conversationTurnCount })),
  ];
  if (detours > 0) parts.push(m(productMessage('courses.detail.metaBranches', { n: detours })));
  return parts.join(m(productMessage('courses.detail.separator', {})));
}

export function detourCount(edges: readonly LearnedSectionEdge[], sectionId: string): number {
  return edges.filter((edge) => edge.kind === 'detour' && edge.source === sectionId).length;
}

export function CourseSectionCard({
  courseKey,
  section,
  number,
  detours,
  isCurrent,
  refreshKey,
  dock,
  pendingTurns = [],
  writing = false,
  onRetry,
  onBackToCurrent,
}: {
  courseKey: string;
  section: LearnedSectionSummary | null;
  number: number;
  detours: number;
  isCurrent: boolean;
  refreshKey: number;
  dock: ReactNode | null;
  pendingTurns?: readonly PendingTurn[];
  writing?: boolean;
  onRetry?: (requestId: string) => void;
  onBackToCurrent: () => void;
}) {
  const m = useMessage();
  const locale = useLocale();
  const { data, loading, error, refresh } = useCourseSectionDetail(courseKey, section?.id ?? null);
  const body = useRef<HTMLDivElement | null>(null);

  const reread = useRef(refresh);
  reread.current = refresh;
  useEffect(() => {
    if (isCurrent && refreshKey > 0) void reread.current();
  }, [refreshKey, isCurrent]);

  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [section?.id]);
  const turnCount = pendingTurns.length;
  useEffect(() => {
    if (isCurrent && turnCount > 0 && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [isCurrent, turnCount, writing]);
  const said = new Set((data?.conversation ?? []).filter((turn) => turn.role === 'learner').map((turn) => turn.text));
  const unanswered = isCurrent ? pendingTurns.filter((turn) => !said.has(turn.text) || turn.state) : [];

  return (
    <aside
      data-section-evidence
      aria-label={m(productMessage('courses.ui.classContent', {}))}
      className="absolute bottom-4 right-4 top-4 flex w-[min(580px,calc(100%-32px))] flex-col overflow-hidden rounded-lg bg-surface shadow-[0_8px_28px_#0000001a,0_0_0_1px_var(--border)]"
    >
      {section ? (
        <header className="flex shrink-0 flex-col gap-[4px] px-[28px] pt-[24px]">
          <h2 className="text-[23px] font-semibold leading-8 text-text">{sectionName(m, locale, section, number)}</h2>
          <p className="text-meta text-text-muted" data-section-meta>
            {sectionMeta(m, locale, section, number, detours)}
          </p>
        </header>
      ) : null}
      <div ref={body} className="flex min-h-0 flex-1 flex-col gap-[16px] overflow-y-auto px-[28px] pb-[16px] pt-[16px]">
        {!section ? (
          <p className="text-body text-text-muted">{m(productMessage('courses.ui.selectSection', {}))}</p>
        ) : (
          <>
            {section.summary ? (
              <MarkdownText remarkPlugins={[remarkCjkStrong, remarkRichBlocks]} components={richBlockComponents}>
                {section.summary}
              </MarkdownText>
            ) : null}
            <div className="flex flex-col gap-[14px] border-t border-border pt-[16px]" data-course-raw-conversation>
              {loading && !data ? (
                <p className="text-body text-text-muted">{m(productMessage('courses.ui.loadingConversation', {}))}</p>
              ) : error && !data ? (
                <InlineNotice tone="error">
                  {m(productMessage('courses.ui.sectionReadFailed', {}))}
                  {error}
                </InlineNotice>
              ) : data && data.conversation.length > 0 ? (
                data.conversation.map((message) =>
                  message.role === 'learner' ? (
                    <LearnerBubble key={message.id} text={message.text} />
                  ) : (
                    <TutorMessage
                      key={message.id}
                      text={message.text}
                      figures={message.figures}
                      files={message.files}
                      sessionId={section.sessionId}
                      messageId={message.id}
                      voiceScene={message.voiceScene}
                    />
                  ),
                )
              ) : data ? (
                <p className="text-body text-text-muted">{m(productMessage('courses.ui.emptyConversation', {}))}</p>
              ) : null}
              {unanswered.map((turn) => (
                <LearnerBubble
                  key={turn.id}
                  text={turn.text}
                  state={turn.state}
                  onRetry={turn.requestId && onRetry ? () => onRetry(turn.requestId!) : undefined}
                />
              ))}
              {isCurrent && writing ? (
                <p role="status" data-course-writing className="animate-pulse text-meta text-text-muted">
                  {m(productMessage('courses.live.writing', {}))}
                </p>
              ) : null}
              {data && data.readErrors.length > 0 ? (
                <InlineNotice tone="warn">{m(productMessage('courses.ui.partialSessions', {}))}</InlineNotice>
              ) : null}
            </div>
          </>
        )}
      </div>
      {section && isCurrent && dock ? (
        <div className="shrink-0 border-t border-border bg-surface px-[20px] pb-[16px] pt-[14px]">{dock}</div>
      ) : null}
      {section && !isCurrent ? (
        <div className="shrink-0 border-t border-border bg-surface px-[20px] pb-[16px] pt-[14px]">
          <Button className="rounded-sm" onClick={onBackToCurrent} data-back-to-current>
            {m(productMessage('courses.live.backToCurrent', {}))}
          </Button>
        </div>
      ) : null}
    </aside>
  );
}

export function CourseNodeSheet({
  section,
  title,
  kind,
  isCurrent,
  onView,
  onBackToCurrent,
}: {
  section: LearnedSectionSummary | null;
  title: string;
  kind: string | null;
  isCurrent: boolean;
  onView: () => void;
  onBackToCurrent: () => void;
}) {
  const m = useMessage();
  if (!section) return null;
  return (
    <aside
      data-node-sheet
      className="absolute inset-x-0 bottom-0 flex flex-col gap-[10px] rounded-t-lg bg-surface px-[16px] pb-[28px] pt-[8px] shadow-[0_-6px_24px_#0000001a,0_0_0_1px_var(--border)]"
    >
      <div className="mx-auto h-[4px] w-[36px] shrink-0 rounded-[2px] bg-border-strong" />
      <div className="flex flex-col gap-[2px]">
        {kind ? <div className="text-meta text-text-muted">{kind}</div> : null}
        <h2 className="text-[19px] font-semibold leading-[26px] text-text">{title}</h2>
      </div>
      {section.summary ? (
        <div className="max-h-[96px] overflow-y-auto">
          <MarkdownText>{section.summary}</MarkdownText>
        </div>
      ) : null}
      <div className="flex gap-[8px]">
        <Button variant="primary" className="flex-1 rounded-sm" onClick={onView} data-sheet-view>
          {m(productMessage('courses.live.viewSection', {}))}
        </Button>
        {isCurrent ? null : (
          <Button className="flex-1 rounded-sm" onClick={onBackToCurrent} data-back-to-current>
            {m(productMessage('courses.live.backToCurrent', {}))}
          </Button>
        )}
      </div>
    </aside>
  );
}
