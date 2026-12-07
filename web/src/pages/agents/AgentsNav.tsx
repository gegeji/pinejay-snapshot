import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, Search } from 'lucide-react';
import { cn } from '../../lib/cn';
import { useMessage } from '../../i18n';
import { useFetchJson } from '../../hooks/useFetchJson';
import { agentRunsPath, agentSessionPath } from '../../lib/links';
import type { AgentRunsResponse } from '../../../../src/shared/contracts/shared/agent-runs-wire';
import { Notice, Skeleton } from '../../components/ui/Notice';
import { Button } from '../../components/ui/Button';
import {
  agentTarget,
  filterAgents,
  isExpandable,
  splitSections,
  type NavAgent,
  type NavConversation,
} from './agentsModel';
import { shortWhen } from './agentsFormat';
import { agentRunsUrl } from './useAgentRuns';

export interface NavCurrent {
  groupId: string | null;
  sessionId: string | null;
  runs: boolean;
}

const ROW =
  'focus-ring flex shrink-0 items-center rounded-sm outline-none transition-colors hover:bg-hover h-[44px] gap-[8px] px-[12px] md:h-[32px] md:px-[8px]';
const NAME = 'min-w-0 flex-1 truncate text-[15px] leading-[22px] md:text-[13px] md:leading-[18px]';
const META = 'shrink-0 tabular-nums text-text-muted text-[13px] leading-[18px] md:text-[12px] md:leading-[16px]';
const CURRENT = 'bg-nav-current hover:bg-nav-current';

function StatusSlot({ running, firing }: { running: boolean; firing: boolean }) {
  const m = useMessage();
  if (!running && !firing) return <span aria-hidden className="w-[8px] shrink-0" />;
  return (
    <span
      role="img"
      aria-label={m({ key: firing ? 'agents.nav.hasIssue' : 'agents.nav.running', params: {} })}
      data-agent-status={firing ? 'issue' : 'running'}
      className={cn('size-[8px] shrink-0 rounded-full', firing ? 'bg-danger' : 'bg-positive')}
    />
  );
}

function useBackgroundCount(agentGroupId: string, enabled: boolean): number | null {
  const result = useFetchJson<AgentRunsResponse>(enabled ? agentRunsUrl(agentGroupId, { limit: 1 }) : null);
  return result.data?.counts.all ?? null;
}

function ChildRows({ children }: { children: ReactNode }) {
  return (
    <div className="flex pl-[20px] md:pl-[15px]">
      <div className="flex min-w-0 flex-1 flex-col gap-[2px] border-l border-border-strong pl-[8px]">{children}</div>
    </div>
  );
}

function ConversationRow({
  agentId,
  conversation,
  current,
}: {
  agentId: string;
  conversation: NavConversation;
  current: boolean;
}) {
  return (
    <Link
      to={agentSessionPath(agentId, conversation.sessionId)}
      aria-current={current ? 'page' : undefined}
      data-nav-conversation={conversation.sessionId}
      className={cn(ROW, 'md:gap-[8px]', current && CURRENT)}
    >
      <span className={cn(NAME, current ? 'font-semibold text-accent-text' : 'text-text-secondary')}>
        {conversation.name}
      </span>
      {conversation.channel ? (
        <span className={cn(META, current && 'text-text-secondary')}>{conversation.channel}</span>
      ) : null}
    </Link>
  );
}

function BackgroundRow({ agentId, count, current }: { agentId: string; count: number | null; current: boolean }) {
  const m = useMessage();
  return (
    <Link
      to={agentRunsPath(agentId)}
      aria-current={current ? 'page' : undefined}
      data-nav-background={agentId}
      className={cn(ROW, current && CURRENT)}
    >
      <span className={cn(NAME, current ? 'font-semibold text-accent-text' : 'text-text-secondary')}>
        {m({ key: 'agents.nav.backgroundRuns', params: {} })}
      </span>
      {count !== null ? <span className={cn(META, current && 'text-text-secondary')}>{count}</span> : null}
    </Link>
  );
}

function AgentRow({
  agent: input,
  current,
  firing,
  expanded,
  onToggle,
}: {
  agent: NavAgent;
  current: NavCurrent;
  firing: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const m = useMessage();
  const background = useBackgroundCount(input.id, input.hasBackground);
  const agent = background === 0 ? { ...input, hasBackground: false } : input;
  const expandable = isExpandable(agent);
  const mine = current.groupId === agent.id;

  if (expandable) {
    return (
      <div className="flex flex-col gap-[2px]" data-nav-agent={agent.id}>
        <button type="button" aria-expanded={expanded} onClick={onToggle} className={cn(ROW, 'text-left md:gap-[6px]')}>
          <span className="flex w-[16px] shrink-0 justify-center text-text-muted">
            {expanded ? (
              <ChevronDown size={12} strokeWidth={2.4} aria-hidden />
            ) : (
              <ChevronRight size={12} strokeWidth={2.4} aria-hidden />
            )}
          </span>
          <span className={cn(NAME, 'text-text')}>{agent.name}</span>
          {expanded ? null : (
            <span className={META}>
              {m({ key: 'agents.nav.conversations', params: { n: agent.conversations.length } })}
            </span>
          )}
          <StatusSlot running={agent.running} firing={firing} />
        </button>
        {expanded ? (
          <ChildRows>
            {agent.conversations.map((conversation) => (
              <ConversationRow
                key={conversation.sessionId}
                agentId={agent.id}
                conversation={conversation}
                current={mine && current.sessionId === conversation.sessionId && !current.runs}
              />
            ))}
            {agent.hasBackground ? (
              <BackgroundRow agentId={agent.id} count={background} current={mine && current.runs} />
            ) : null}
          </ChildRows>
        ) : null}
      </div>
    );
  }

  const target = agentTarget(agent);
  const only = agent.conversations[0];
  const meta =
    target.kind === 'runs'
      ? agent.hasBackground
        ? background !== null
          ? m({ key: 'agents.nav.backgroundCount', params: { n: background } })
          : m({ key: 'agents.nav.background', params: {} })
        : null
      : shortWhen(only?.lastActive ?? agent.lastActive, m);
  const isCurrent = mine && (target.kind === 'runs' ? true : current.sessionId === only?.sessionId || current.runs);
  return (
    <Link
      to={target.kind === 'conversation' ? agentSessionPath(agent.id, target.sessionId) : agentRunsPath(agent.id)}
      aria-current={isCurrent ? 'page' : undefined}
      data-nav-agent={agent.id}
      className={cn(ROW, 'md:gap-[6px]', isCurrent && CURRENT)}
    >
      <span aria-hidden className="w-[16px] shrink-0" />
      <span className={cn(NAME, isCurrent ? 'font-semibold text-accent-text' : 'text-text')}>{agent.name}</span>
      {meta ? <span className={cn(META, isCurrent && 'text-text-secondary')}>{meta}</span> : null}
      <StatusSlot running={agent.running} firing={firing} />
    </Link>
  );
}

export function AgentsNav({
  agents,
  firingGroups,
  current,
  loading,
  error,
  onRetry,
  className,
}: {
  agents: NavAgent[];
  firingGroups: ReadonlySet<string>;
  current: NavCurrent;
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  className?: string;
}) {
  const m = useMessage();
  const [query, setQuery] = useState('');
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [olderOpen, setOlderOpen] = useState(false);
  const searching = query.trim().length > 0;
  const sections = useMemo(() => splitSections(filterAgents(agents, query)), [agents, query]);
  const runningCount = useMemo(() => agents.filter((agent) => agent.running).length, [agents]);

  const expandedOf = (agent: NavAgent) => toggled[agent.id] ?? (searching || agent.id === current.groupId);
  const toggle = (agent: NavAgent) => setToggled((state) => ({ ...state, [agent.id]: !expandedOf(agent) }));
  const olderShown = olderOpen || searching || sections.older.some((agent) => agent.id === current.groupId);

  const rows = (list: NavAgent[]) =>
    list.map((agent) => (
      <AgentRow
        key={agent.id}
        agent={agent}
        current={current}
        firing={firingGroups.has(agent.id)}
        expanded={expandedOf(agent)}
        onToggle={() => toggle(agent)}
      />
    ));

  return (
    <nav
      aria-label={m({ key: 'agents.title', params: {} })}
      data-agents-nav
      data-scroll-restore="agents-nav"
      className={cn(
        'flex min-h-0 shrink-0 flex-col gap-[2px] bg-canvas px-[8px] md:w-[280px] md:gap-[4px] md:overflow-y-auto md:border-r md:border-border md:px-[12px] md:py-[16px]',
        className,
      )}
    >
      <div className="flex flex-col gap-[12px] px-[8px] pb-[8px] pt-[16px] md:contents">
        <div className="flex items-baseline justify-between md:px-[8px] md:pb-[8px] md:pt-[4px]">
          <h1 className="text-[22px] font-semibold leading-[28px] text-text md:text-[17px] md:leading-[24px]">
            {m({ key: 'agents.title', params: {} })}
          </h1>
          <span
            className="text-[13px] leading-[18px] text-text-muted md:text-[12px] md:leading-[16px]"
            data-agents-running
          >
            {m({ key: 'agents.nav.runningCount', params: { n: runningCount } })}
          </span>
        </div>
        <label className="flex h-[40px] shrink-0 items-center gap-[8px] rounded-sm border border-border bg-surface px-[12px] focus-within:border-accent md:h-[32px] md:px-[10px]">
          <Search size={14} aria-hidden className="shrink-0 text-text-muted" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={m({ key: 'agents.nav.search', params: {} })}
            aria-label={m({ key: 'agents.nav.search', params: {} })}
            data-page-filter
            className="min-w-0 flex-1 bg-transparent text-[15px] leading-[22px] text-text outline-none placeholder:text-text-placeholder md:text-[13px] md:leading-[18px]"
          />
        </label>
      </div>

      {loading && agents.length === 0 ? (
        <Skeleton label={m({ key: 'agents.nav.loading', params: {} })} className="p-[12px]" />
      ) : error && agents.length === 0 ? (
        <Notice
          tone="error"
          title={m({ key: 'agents.nav.loadFailed', params: {} })}
          action={
            <Button size="sm" onClick={onRetry}>
              {m({ key: 'agents.retry', params: {} })}
            </Button>
          }
        />
      ) : sections.recent.length === 0 && sections.older.length === 0 ? (
        <p className="px-[12px] py-[8px] text-row text-text-muted md:px-[8px]">
          {m({ key: searching ? 'agents.nav.noMatch' : 'agents.nav.empty', params: {} })}
        </p>
      ) : (
        <>
          {sections.recent.length > 0 ? (
            <>
              <h2 className="px-[12px] pb-[4px] pt-[8px] text-[12px] font-normal leading-[16px] text-text-muted md:px-[8px] md:pt-[16px]">
                {m({ key: 'agents.nav.recent', params: {} })}
              </h2>
              <div className="flex flex-col gap-[2px]">{rows(sections.recent)}</div>
            </>
          ) : null}
          {sections.older.length > 0 ? (
            <>
              <button
                type="button"
                aria-expanded={olderShown}
                onClick={() => setOlderOpen(!olderShown)}
                data-nav-older
                className={cn(ROW, 'rounded-none border-t border-border text-left md:gap-[6px]')}
              >
                <span className="flex w-[16px] shrink-0 justify-center text-text-muted">
                  {olderShown ? (
                    <ChevronDown size={12} strokeWidth={2.4} aria-hidden />
                  ) : (
                    <ChevronRight size={12} strokeWidth={2.4} aria-hidden />
                  )}
                </span>
                <span className={cn(NAME, 'text-text-secondary')}>{m({ key: 'agents.nav.older', params: {} })}</span>
                <span className={META}>{m({ key: 'agents.nav.olderMeta', params: { n: sections.older.length } })}</span>
              </button>
              {olderShown ? <div className="flex flex-col gap-[2px]">{rows(sections.older)}</div> : null}
            </>
          ) : null}
        </>
      )}
      {error && agents.length > 0 ? (
        <Notice tone="warn" className="m-[4px]">
          {m({ key: 'agents.nav.stale', params: {} })}
        </Notice>
      ) : null}
    </nav>
  );
}
