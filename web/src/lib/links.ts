function withQuery(pathname: string, params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export function groupPath(agentGroupId: string): string {
  return `/groups/${encodeURIComponent(agentGroupId)}`;
}

export function groupConfigPath(agentGroupId: string): string {
  return `${groupPath(agentGroupId)}/config`;
}

export type SessionTab = 'conversation' | 'transcript' | 'activity' | 'usage';

export interface SessionLinkOptions {
  tab?: SessionTab;
  issueKey?: string;
  messageId?: string;
}

export function sessionPath(sessionId: string, opts: SessionLinkOptions = {}): string {
  const params = new URLSearchParams();
  if (opts.tab && opts.tab !== 'conversation') params.set('tab', opts.tab);
  if (opts.issueKey) params.set('issue', opts.issueKey);
  if (opts.messageId) params.set('messageId', opts.messageId);
  return withQuery(`/sessions/${encodeURIComponent(sessionId)}`, params);
}

export function agentsPath(): string {
  return '/agents';
}

export function agentPath(agentGroupId: string): string {
  return `/agents/${encodeURIComponent(agentGroupId)}`;
}

export function agentSessionPath(agentGroupId: string, sessionId: string, opts: SessionLinkOptions = {}): string {
  const params = new URLSearchParams();
  if (opts.tab && opts.tab !== 'conversation') params.set('tab', opts.tab);
  if (opts.issueKey) params.set('issue', opts.issueKey);
  if (opts.messageId) params.set('messageId', opts.messageId);
  return withQuery(`${agentPath(agentGroupId)}/sessions/${encodeURIComponent(sessionId)}`, params);
}

export function agentRunsPath(agentGroupId: string): string {
  return `${agentPath(agentGroupId)}/runs`;
}

export function agentRunPath(agentGroupId: string, sessionId: string, taskId?: string | null): string {
  const base = `${agentRunsPath(agentGroupId)}/${encodeURIComponent(sessionId)}`;
  return taskId ? `${base}/${encodeURIComponent(taskId)}` : base;
}

export interface ProblemsLinkOptions {
  issueKey?: string;
  eventId?: string;
  fromEventId?: string;
  filterTaskId?: string;
  filterSessionId?: string;
  filterAgentGroupId?: string;
  history?: boolean;
}

function problemQuery(opts: ProblemsLinkOptions, includeIssue = false): URLSearchParams {
  const params = new URLSearchParams();
  if (includeIssue && opts.issueKey) params.set('issue', opts.issueKey);
  if (opts.eventId) params.set('id', opts.eventId);
  if (opts.fromEventId) params.set('from', opts.fromEventId);
  if (opts.filterTaskId) params.set('filter.task', opts.filterTaskId);
  if (opts.filterSessionId) params.set('filter.session', opts.filterSessionId);
  if (opts.filterAgentGroupId) params.set('filter.agentGroup', opts.filterAgentGroupId);
  if (opts.history) params.set('view', 'history');
  return params;
}

export function problemsPath(opts: ProblemsLinkOptions = {}): string {
  return withQuery('/problems', problemQuery(opts, true));
}

export function problemPath(
  issueKey: string,
  opts: Omit<ProblemsLinkOptions, 'issueKey' | 'eventId' | 'history'> = {},
): string {
  const params = new URLSearchParams();
  if (opts.fromEventId) params.set('from', opts.fromEventId);
  if (opts.filterTaskId) params.set('filter.task', opts.filterTaskId);
  if (opts.filterSessionId) params.set('filter.session', opts.filterSessionId);
  if (opts.filterAgentGroupId) params.set('filter.agentGroup', opts.filterAgentGroupId);
  return withQuery(`/problems/${encodeURIComponent(issueKey)}`, params);
}

export function issuesPath(opts: ProblemsLinkOptions = {}): string {
  return opts.issueKey
    ? problemPath(opts.issueKey, {
        fromEventId: opts.fromEventId,
        filterTaskId: opts.filterTaskId,
        filterSessionId: opts.filterSessionId,
        filterAgentGroupId: opts.filterAgentGroupId,
      })
    : problemsPath(opts);
}
