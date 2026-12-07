import { useEffect, useMemo } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useMessage, useLegacyMessage } from '../../i18n';
import { useSnapshotV2 } from '../../hooks/useSnapshotV2';
import { useIssues } from '../../hooks/useIssues';
import { useNarrowScreen } from '../../hooks/useNarrowScreen';
import { agentsPath, problemPath } from '../../lib/links';
import { sessionFailure } from '../../lib/apiError';
import { productFailure } from '../../../../src/shared/i18n/product-errors';
import { Notice, Skeleton } from '../../components/ui/Notice';
import { Button } from '../../components/ui/Button';
import { TextLink } from '../../components/ui/TextLink';
import type { IssueGroupView } from '../../types-events';
import { ConversationView } from '../sessions/ConversationView';
import { routeProblemText } from '../groups/routeProblem';
import { AgentInfoContent, AgentInfoPanel, useInfoPanelOpen } from './AgentInfoPanel';
import { AgentPageHeader, HeaderStatus, InfoToggle, type HeaderTone } from './AgentPageHeader';
import { dayAndClock } from './agentsFormat';
import { sessionTitle } from './agentsModel';
import { useSessionReading } from './useSessionReading';

type MessageRenderer = ReturnType<typeof useMessage>;

export function sessionState(
  processing: boolean,
  tool: string | null,
  container: 'running' | 'idle' | 'stopped' | null | undefined,
  m: MessageRenderer,
): { tone: HeaderTone; text: string } | null {
  if (processing)
    return {
      tone: 'positive',
      text: tool
        ? m({ key: 'agents.state.processingTool', params: { tool } })
        : m({ key: 'agents.state.processing', params: {} }),
    };
  if (container === 'running') return { tone: 'positive', text: m({ key: 'agents.state.waiting', params: {} }) };
  if (container === 'idle') return { tone: 'idle', text: m({ key: 'agents.state.idle', params: {} }) };
  if (container === 'stopped') return { tone: 'idle', text: m({ key: 'agents.state.stopped', params: {} }) };
  return null;
}

function IssueBanner({ issues, sessionId }: { issues: IssueGroupView[]; sessionId: string }) {
  const m = useMessage();
  const legacy = useLegacyMessage();
  const [issue, ...others] = issues;
  if (!issue) return null;
  const title = legacy(issue.titleMessage, issue.title);
  return (
    <div
      role="status"
      data-session-issue-banner={issue.issueKey}
      className="flex items-center gap-[8px] border-b border-border bg-warning-soft px-[16px] py-[8px] md:px-[32px]"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden className="shrink-0 max-md:hidden">
        <path d="M12 3 2 20h20L12 3z" fill="none" stroke="var(--warning)" strokeWidth="2" strokeLinejoin="round" />
        <path d="M12 10v4M12 17h.01" fill="none" stroke="var(--warning)" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-text">
        <span className="md:hidden">
          {m({ key: 'agents.issue.short', params: { title, n: issue.occurrenceCount } })}
        </span>
        <span className="max-md:hidden">
          {m({
            key: 'agents.issue.summary',
            params: { title, n: issue.occurrenceCount, when: dayAndClock(issue.lastSeenAt, m) ?? issue.lastSeenAt },
          })}
          {others.length > 0 ? m({ key: 'agents.issue.more', params: { n: others.length } }) : null}
        </span>
      </p>
      <TextLink
        intent="go"
        to={problemPath(issue.issueKey, { filterSessionId: sessionId })}
        className="shrink-0 text-[13px] leading-[18px]"
      >
        <span className="max-md:hidden">{m({ key: 'agents.issue.view', params: {} })}</span>
        <span className="md:hidden">{m({ key: 'agents.issue.viewShort', params: {} })}</span>
      </TextLink>
    </div>
  );
}

export function useSessionIssues(sessionId: string, focusIssueKey: string | null): IssueGroupView[] {
  const issues = useIssues({ sessionId, pollMs: 10000 });
  return useMemo(
    () =>
      issues.issues
        .filter((issue) => issue.state === 'firing' || issue.issueKey === focusIssueKey)
        .sort(
          (a, b) =>
            Number(b.issueKey === focusIssueKey) - Number(a.issueKey === focusIssueKey) ||
            Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt),
        ),
    [focusIssueKey, issues.issues],
  );
}

function SessionReader({ agentGroupId, sessionId }: { agentGroupId: string; sessionId: string }) {
  const m = useMessage();
  const narrow = useNarrowScreen();
  const [searchParams] = useSearchParams();
  const focusIssueKey = searchParams.get('issue');
  const focusMessageId = searchParams.get('messageId');
  const snapshot = useSnapshotV2();
  const [infoOpen, setInfoOpen] = useInfoPanelOpen();
  const reading = useSessionReading(sessionId, focusMessageId);
  const issues = useSessionIssues(sessionId, focusIssueKey);
  const { drawer, usage, readErrors } = reading;

  useEffect(() => {
    if (!focusMessageId || !reading.inbound.some((row) => row.id === focusMessageId)) return;
    document.getElementById(`message-${focusMessageId}`)?.scrollIntoView({ block: 'center' });
  }, [reading.inbound, focusMessageId]);

  const listed = snapshot.data?.entities.sessions.find((row) => row.id === sessionId);
  const group = snapshot.data?.entities.agentGroups.find((row) => row.id === agentGroupId);
  const known = drawer.data?.session ?? null;
  const title = listed ? sessionTitle(listed) : known?.sessionName || sessionId;
  const channel = known?.channelType ?? listed?.channelType ?? null;
  const state = sessionState(
    reading.processing,
    drawer.data?.currentTool?.tool ?? null,
    known?.containerStatus ?? listed?.containerStatus,
    m,
  );
  const routeError = known?.routeError ?? null;

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 md:h-full"
      data-read-only-conversation
      data-selected-session-id={sessionId}
    >
      <section className="flex min-h-0 min-w-0 flex-1 flex-col md:h-full">
        <AgentPageHeader
          above={group?.name ?? agentGroupId}
          title={title}
          note={channel}
          narrowBack={agentsPath()}
          status={state ? <HeaderStatus tone={state.tone}>{state.text}</HeaderStatus> : null}
          info={<InfoToggle open={infoOpen} onToggle={() => setInfoOpen(!infoOpen)} />}
        />
        <IssueBanner issues={issues} sessionId={sessionId} />
        <div
          className="flex min-w-0 flex-1 flex-col gap-[16px] px-[16px] pb-[24px] pt-[16px] md:min-h-0 md:overflow-y-auto md:px-[48px] md:pb-[28px] md:pt-[24px]"
          data-session-pane
          data-scroll-restore="session-pane"
        >
          {drawer.error ? (
            <Notice
              tone="error"
              title={m({ key: 'sessions.sessionHistoryFailed', params: {} })}
              action={
                <Button size="sm" onClick={() => void drawer.refresh()}>
                  {m({ key: 'agents.retry', params: {} })}
                </Button>
              }
            >
              {m(sessionFailure(drawer.error, productFailure('session_read_failed', {})).message)}
            </Notice>
          ) : drawer.loading && !drawer.data ? (
            <Skeleton label={m({ key: 'sessions.loadingSessionHistory', params: {} })} />
          ) : drawer.data && known === null ? (
            <Notice tone="neutral">{m({ key: 'sessions.notFound', params: {} })}</Notice>
          ) : drawer.data ? (
            <>
              {readErrors.length > 0 ? (
                <Notice tone="warn" data-session-read-errors="">
                  <span className="block">{m({ key: 'sessions.readErrors', params: { n: readErrors.length } })}</span>
                  <ul className="mt-[2px] flex flex-col gap-[2px]">
                    {readErrors.map((error) => (
                      <li
                        key={`${error.source} ${error.message}`}
                        className="break-words text-meta text-text-secondary"
                      >
                        {m(sessionFailure(error).message)}
                      </li>
                    ))}
                  </ul>
                </Notice>
              ) : null}
              {usage.error || usage.data?.readError ? (
                <Notice tone="error">
                  {m(sessionFailure(usage.error ?? { failure: usage.data?.readFailure }).message)}
                </Notice>
              ) : null}
              {routeError ? (
                <Notice
                  tone="warn"
                  title={m({ key: 'groups.routeInvalid', params: {} })}
                  data-route-error={routeError.reason}
                >
                  {m(routeProblemText(routeError, 'full'))}
                </Notice>
              ) : null}
              <ConversationView {...reading.conversation} focusMessageId={focusMessageId} />
            </>
          ) : null}
        </div>
      </section>
      <AgentInfoPanel open={infoOpen} narrow={narrow} onClose={() => setInfoOpen(false)}>
        <AgentInfoContent
          sessionId={sessionId}
          agentGroupId={agentGroupId}
          session={known}
          usage={usage.data}
          lastTurnItems={reading.lastTurnItems}
        />
      </AgentInfoPanel>
    </div>
  );
}

export default function AgentConversationPage() {
  const { groupId = '', sessionId = '' } = useParams();
  return <SessionReader key={sessionId} agentGroupId={groupId} sessionId={sessionId} />;
}
