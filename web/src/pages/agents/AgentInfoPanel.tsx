import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMessage } from '../../i18n';
import { Drawer } from '../../components/ui/Drawer';
import { textLinkClass } from '../../components/ui/TextLink';
import { useGroupsList } from '../../hooks/useGroupsList';
import { useGroupConfigs } from '../../hooks/useGroupConfigs';
import { useFetchJson } from '../../hooks/useFetchJson';
import { groupConfigPath } from '../../lib/links';
import { cn } from '../../lib/cn';
import { CopyIdButton } from '../development/shared';
import type { DrawerSessionRef, SessionUsageData, TranscriptItemView } from '../../hooks/useSessionDetail';
import type { RuntimeBoardSnapshotV2, TaskView } from '../../types-snapshot-v2';
import { runConditions } from '../sessions/turnRecords';
import { effortText, sandboxText } from '../sessions/TurnRecordGroups';
import { taskScheduleText } from '../sessions/taskSchedule';
import { calendarDate, dayAndClock, isToday } from './agentsFormat';
import { costText } from './agentsCost';

type MessageRenderer = ReturnType<typeof useMessage>;

const STORAGE_KEY = 'nanoclaw.agents.infoPanel';
const NO_VALUE = '—';
const SHORT_ID_LENGTH = 8;

function readStoredOpen(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'open';
  } catch {
    return false;
  }
}

export function useInfoPanelOpen(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(readStoredOpen);
  const update = useCallback((next: boolean) => {
    setOpen(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? 'open' : 'closed');
    } catch {}
  }, []);
  return [open, update];
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-[12px]">
      <dt className="w-[64px] shrink-0 text-[12px] leading-[18px] text-text-muted">{label}</dt>
      <dd className="min-w-0 flex-1 text-[13px] leading-[18px] text-text [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function Block({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-[12px]">
      <div className="flex items-center">
        <h3 className="flex-1 text-[12px] font-semibold leading-[16px] text-text-muted">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function containerText(status: 'running' | 'idle' | 'stopped', m: MessageRenderer): string {
  if (status === 'running') return m({ key: 'agents.state.running', params: {} });
  if (status === 'idle') return m({ key: 'agents.state.idle', params: {} });
  return m({ key: 'agents.state.stopped', params: {} });
}

function TaskDot({ tone }: { tone: 'positive' | 'danger' | 'idle' }) {
  return (
    <span
      aria-hidden
      className={cn(
        'size-[8px] shrink-0 rounded-full',
        tone === 'positive' && 'bg-positive',
        tone === 'danger' && 'bg-danger',
        tone === 'idle' && 'border-[1.5px] border-idle',
      )}
    />
  );
}

interface SessionTask {
  key: string;
  title: string;
  tone: 'positive' | 'danger' | 'idle';
  when: string;
}

function ownTasks(
  tasks: readonly TaskView[],
  scope: { sessionId: string | null; agentGroupId: string },
  m: MessageRenderer,
): SessionTask[] {
  const latest = new Map<string, TaskView>();
  for (const task of tasks) {
    if (scope.sessionId ? task.sessionId !== scope.sessionId : task.agentGroupId !== scope.agentGroupId) continue;
    const key = task.seriesId ?? task.id;
    const known = latest.get(key);
    if (!known || Date.parse(task.updatedAt) > Date.parse(known.updatedAt)) latest.set(key, task);
  }
  return [...latest.entries()].flatMap(([key, task]): SessionTask[] => {
    const scheduled = Boolean(task.recurrence);
    const pending = task.status === 'pending';
    if (!scheduled && !pending && task.lane !== 'failed') return [];
    const failed = task.lane === 'failed' || Boolean(task.lastError);
    const schedule = taskScheduleText(task.recurrence);
    const title = task.displayTitle || task.prompt.split('\n')[0] || task.id;
    return [
      {
        key,
        title,
        tone: failed ? 'danger' : scheduled ? 'positive' : 'idle',
        when: failed
          ? m({ key: 'agents.info.taskLastFailed', params: {} })
          : schedule
            ? m(schedule)
            : (dayAndClock(task.processAfter, m) ?? NO_VALUE),
      },
    ];
  });
}

export function AgentInfoContent({
  sessionId,
  agentGroupId,
  session,
  usage,
  lastTurnItems,
}: {
  sessionId: string | null;
  agentGroupId: string;
  session: DrawerSessionRef | null;
  usage: SessionUsageData | null;
  lastTurnItems: TranscriptItemView[];
}) {
  const m = useMessage();
  const groups = useGroupsList({ includeArchived: true });
  const configs = useGroupConfigs();
  const snapshot = useFetchJson<RuntimeBoardSnapshotV2>('/api/runtime-board/snapshot');
  const group = groups.groups.find((row) => row.agentGroupId === agentGroupId) ?? null;
  const config = configs.groups.find((row) => row.agentGroupId === agentGroupId) ?? null;
  const conditions = useMemo(() => runConditions(lastTurnItems), [lastTurnItems]);
  const tasks = useMemo(
    () => ownTasks(snapshot.data?.entities.tasks ?? [], { sessionId, agentGroupId }, m),
    [agentGroupId, m, sessionId, snapshot.data?.entities.tasks],
  );

  const channel = session?.channelType ?? null;
  const name = session?.sessionName || session?.topicName || sessionId || '';
  const containerStatus: 'running' | 'idle' | 'stopped' | null = session?.containerStatus ?? null;

  const turns = session?.conversationTurnCount;
  const todayTurns = session?.todayTurnCount;
  const todayCost = (usage?.turns ?? []).filter((turn) => isToday(turn.createdAt));
  const todayUsd = todayCost.reduce((sum, turn) => sum + (turn.costUsd ?? 0), 0);
  const todayEstimated = todayCost.some((turn) => turn.costEstimated);
  const total = usage?.total;
  const totalText = total ? costText(total.costUsd, total.costEstimated, m) : null;

  const model = group?.modelRoutes[0]?.model ?? null;
  const fallback = group?.modelRoutes[1]?.model ?? null;
  const effort = group?.effort ?? null;
  const sandbox = conditions ? sandboxText(conditions.sandboxType, conditions.networkAccess, m) : null;
  const servers = config ? Object.keys(config.container.mcpServers ?? {}).length : null;
  const skills = config?.container.skills;
  const revision = config?.revision ?? null;

  return (
    <div className="flex flex-col gap-[20px]" data-agent-info>
      {sessionId ? (
        <>
          <Block title={m({ key: 'agents.info.session', params: {} })}>
            <dl className="flex flex-col gap-[12px]">
              <Row label={m({ key: 'agents.info.topic', params: {} })}>
                {channel ? m({ key: 'agents.info.topicValue', params: { name, channel } }) : name}
              </Row>
              <Row label={m({ key: 'agents.info.container', params: {} })}>
                {containerStatus ? (
                  <span className="inline-flex items-center gap-[6px]">
                    <TaskDot tone={session?.containerStatus === 'running' ? 'positive' : 'idle'} />
                    {containerText(containerStatus, m)}
                  </span>
                ) : (
                  NO_VALUE
                )}
              </Row>
              <Row label={m({ key: 'agents.info.turns', params: {} })}>
                {typeof turns === 'number'
                  ? typeof todayTurns === 'number'
                    ? m({ key: 'agents.info.turnsValue', params: { n: turns, today: todayTurns } })
                    : m({ key: 'agents.info.turnsTotal', params: { n: turns } })
                  : NO_VALUE}
              </Row>
              <Row label={m({ key: 'agents.info.usage', params: {} })}>
                {totalText
                  ? m({
                      key: 'agents.info.usageValue',
                      params: { today: costText(todayUsd, todayEstimated, m) ?? NO_VALUE, total: totalText },
                    })
                  : NO_VALUE}
              </Row>
              <Row label={m({ key: 'agents.info.context', params: {} })}>
                {conditions?.contextShare != null
                  ? m({
                      key: 'agents.info.contextValue',
                      params: { percent: (conditions.contextShare * 100).toFixed(1) },
                    })
                  : NO_VALUE}
              </Row>
              <Row label={m({ key: 'agents.info.startedAt', params: {} })}>
                {calendarDate(session?.createdAt) ?? NO_VALUE}
              </Row>
              <div className="flex items-center gap-[12px]">
                <dt className="w-[64px] shrink-0 text-[12px] leading-[18px] text-text-muted">
                  {m({ key: 'agents.info.sessionId', params: {} })}
                </dt>
                <dd className="flex min-w-0 items-center gap-[4px]">
                  <span className="text-mono text-[12px] leading-[18px] text-text-secondary" title={sessionId}>
                    {sessionId.slice(0, SHORT_ID_LENGTH)}
                  </span>
                  <CopyIdButton id={sessionId} />
                </dd>
              </div>
            </dl>
          </Block>

          <div aria-hidden className="h-px shrink-0 bg-border" />
        </>
      ) : null}

      <Block
        title={m({ key: 'agents.info.agent', params: {} })}
        action={
          <Link to={groupConfigPath(agentGroupId)} className={textLinkClass('plain', 'text-[12px] leading-[16px]')}>
            {m({ key: 'agents.info.editConfig', params: {} })}
          </Link>
        }
      >
        <dl className="flex flex-col gap-[12px]">
          <Row label={m({ key: 'agents.info.model', params: {} })}>
            <span className="flex flex-col gap-[2px]">
              <span>
                {model
                  ? effort
                    ? m({ key: 'agents.info.modelValue', params: { model, effort: effortText(effort, m) } })
                    : model
                  : NO_VALUE}
              </span>
              {fallback ? (
                <span className="text-[12px] leading-[16px] text-text-muted">
                  {m({ key: 'agents.info.fallback', params: { model: fallback } })}
                </span>
              ) : null}
            </span>
          </Row>
          <Row label={m({ key: 'agents.info.permissions', params: {} })}>{sandbox ?? NO_VALUE}</Row>
          <Row label={m({ key: 'agents.info.tools', params: {} })}>
            {servers === null
              ? NO_VALUE
              : skills === 'all'
                ? m({ key: 'agents.info.toolsAllSkills', params: { servers } })
                : m({ key: 'agents.info.toolsValue', params: { servers, skills: skills?.length ?? 0 } })}
          </Row>
          <Row label={m({ key: 'agents.info.config', params: {} })}>
            {revision?.number != null
              ? m({
                  key: 'agents.info.configValue',
                  params: { n: revision.number, date: calendarDate(revision.savedAt) ?? NO_VALUE },
                })
              : config
                ? m({ key: 'agents.info.configDefault', params: {} })
                : NO_VALUE}
          </Row>
        </dl>
      </Block>

      <div aria-hidden className="h-px shrink-0 bg-border" />

      <section className="flex flex-col gap-[8px]" data-agent-info-tasks>
        <h3 className="text-[12px] font-normal leading-[16px] text-text-muted">
          {m({ key: sessionId ? 'agents.info.tasks' : 'agents.info.agentTasks', params: {} })}
        </h3>
        {tasks.length === 0 ? (
          <p className="text-[13px] leading-[18px] text-text-muted">
            {snapshot.loading
              ? m({ key: 'agents.info.tasksLoading', params: {} })
              : m({ key: 'agents.info.tasksNone', params: {} })}
          </p>
        ) : (
          <ul className="flex flex-col gap-[8px]">
            {tasks.map((task) => (
              <li key={task.key} className="flex items-center gap-[8px]">
                <TaskDot tone={task.tone} />
                <span className="min-w-0 flex-1 truncate text-[13px] leading-[18px] text-text">{task.title}</span>
                <span className="shrink-0 text-[12px] leading-[16px] tabular-nums text-text-muted">{task.when}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function AgentInfoPanel({
  open,
  narrow,
  onClose,
  children,
}: {
  open: boolean;
  narrow: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const m = useMessage();
  if (!open) return null;
  if (narrow) {
    return (
      <Drawer
        open
        onClose={onClose}
        title={m({ key: 'agents.info.title', params: {} })}
        fullScreenNarrow
        bodyClassName="px-[16px] pb-[24px] pt-[8px]"
      >
        {children}
      </Drawer>
    );
  }
  return (
    <aside
      aria-label={m({ key: 'agents.info.title', params: {} })}
      data-agent-info-panel
      className="w-[300px] shrink-0 overflow-y-auto border-l border-border bg-surface px-[24px] pb-[20px] pt-[24px]"
    >
      {children}
    </aside>
  );
}
