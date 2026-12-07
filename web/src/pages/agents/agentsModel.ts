import type { AgentGroupView, SessionView } from '../../types-snapshot-v2';

export const RECENT_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface NavConversation {
  sessionId: string;
  name: string;
  channel: string | null;
  lastActive: string | null;
  running: boolean;
}

export interface NavAgent {
  id: string;
  name: string;
  lastActive: string | null;
  running: boolean;
  conversations: NavConversation[];
  hasBackground: boolean;
}

export interface NavSections {
  recent: NavAgent[];
  older: NavAgent[];
  runningCount: number;
}

export function isBackgroundSession(session: Pick<SessionView, 'channelType'>): boolean {
  return !session.channelType || session.channelType === 'auditor';
}

function time(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sessionTitle(session: Pick<SessionView, 'displayName' | 'sessionName' | 'agentGroupId'>): string {
  return session.displayName || session.sessionName || session.agentGroupId;
}

function isRunning(session: SessionView): boolean {
  return session.healthStatus === 'running';
}

export function buildNavAgents(
  groups: readonly AgentGroupView[],
  sessions: readonly SessionView[],
  taskGroups: ReadonlySet<string> = new Set(),
): NavAgent[] {
  const byGroup = new Map<string, SessionView[]>();
  for (const session of sessions) {
    const list = byGroup.get(session.agentGroupId) ?? [];
    list.push(session);
    byGroup.set(session.agentGroupId, list);
  }
  return groups
    .filter((group) => !group.archived)
    .map((group) => {
      const own = [...(byGroup.get(group.id) ?? [])].sort((a, b) => time(b.lastActive) - time(a.lastActive));
      const seen = new Set<string>();
      const conversations: NavConversation[] = [];
      for (const session of own) {
        if (isBackgroundSession(session)) continue;
        const name = sessionTitle(session);
        if (seen.has(name)) continue;
        seen.add(name);
        conversations.push({
          sessionId: session.id,
          name,
          channel: session.channelType ?? null,
          lastActive: session.lastActive ?? null,
          running: isRunning(session),
        });
      }
      const latest = own.find((session) => session.lastActive)?.lastActive ?? null;
      return {
        id: group.id,
        name: group.name || group.id,
        lastActive: latest,
        running: own.some(isRunning),
        conversations,
        hasBackground: own.some(isBackgroundSession) || taskGroups.has(group.id),
      };
    });
}

export function splitSections(agents: readonly NavAgent[], now: number = Date.now()): NavSections {
  const cutoff = now - RECENT_DAYS * DAY_MS;
  const ordered = [...agents].sort((a, b) => time(b.lastActive) - time(a.lastActive) || a.name.localeCompare(b.name));
  return {
    recent: ordered.filter((agent) => time(agent.lastActive) >= cutoff),
    older: ordered.filter((agent) => time(agent.lastActive) < cutoff),
    runningCount: agents.filter((agent) => agent.running).length,
  };
}

export function filterAgents(agents: readonly NavAgent[], query: string): NavAgent[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...agents];
  const matches = (text: string) => text.toLocaleLowerCase().includes(needle);
  return agents.flatMap((agent) => {
    if (matches(agent.name)) return [agent];
    const conversations = agent.conversations.filter((conversation) => matches(conversation.name));
    return conversations.length > 0 ? [{ ...agent, conversations }] : [];
  });
}

export function isExpandable(agent: NavAgent): boolean {
  return agent.conversations.length > 1 || (agent.conversations.length > 0 && agent.hasBackground);
}

export type AgentTarget = { kind: 'conversation'; sessionId: string } | { kind: 'runs' };

export function agentTarget(agent: NavAgent): AgentTarget {
  const first = agent.conversations[0];
  return first ? { kind: 'conversation', sessionId: first.sessionId } : { kind: 'runs' };
}
