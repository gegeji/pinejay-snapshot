import { getSession } from '../../shared/db/sessions.js';
import { queryGroupsList } from '../../core/runtime-board/groups-list.js';
import {
  queryRuntimeBoardEventChain,
  queryRuntimeBoardEvents,
  queryRuntimeBoardSnapshotV2,
} from '../../core/runtime-board/queries.js';
import {
  queryRuntimeBoardIssue,
  queryRuntimeBoardIssueForLink,
  queryRuntimeBoardIssues,
} from '../../core/runtime-board/query-issues.js';
import { querySessionTurns } from '../../core/runtime-board/session-turns.js';
import {
  parseSessionUsageQuery,
  queryUsageSeries,
  queryUsageSessionTurns,
  queryUsageSummary,
} from '../../core/runtime-board/usage-ledger.js';
import type { PanelReaders } from './handler.js';
import { summarizeTurnPage } from './turn-summary.js';

const ALL_STATES = 'firing,resolved,expired,silenced,routine';

function params(values: Record<string, string | number | undefined>): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined) search.set(key, String(value));
  return search;
}

export function createPanelReaders(): PanelReaders {
  return {
    listProblems: ({ agentGroupId, states, owner, limit }) => {
      const result = queryRuntimeBoardIssues(params({ agentGroupId, states: states?.join(','), owners: owner, limit }));
      return { problems: result.issues, complete: result.complete, scannedEventCount: result.scannedEventCount };
    },
    getProblem: (issueKey, agentGroupId) => {
      if (agentGroupId === undefined) return queryRuntimeBoardIssueForLink(issueKey);
      const scoped = queryRuntimeBoardIssues(params({ agentGroupId, states: ALL_STATES }), { allIssues: true });
      const own = scoped.issues.find((issue) => issue.issueKey === issueKey);
      if (!own) return null;
      const detailed = (queryRuntimeBoardIssue(issueKey)?.occurrences ?? []).filter(
        (event) => event.agentGroupId === agentGroupId,
      );
      const byId = new Map([...own.occurrences, ...detailed].map((event) => [event.id, event]));
      const occurrences = [...byId.values()].sort(
        (a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.id.localeCompare(a.id),
      );
      return { ...own, occurrences };
    },
    eventChain: (eventId) => queryRuntimeBoardEventChain(eventId).events,
    listEvents: ({ agentGroupId, sessionId, taskId, severities, before, beforeId, limit }) => {
      const page = queryRuntimeBoardEvents(
        params({ agentGroupId, sessionId, taskId, severities: severities?.join(','), before, beforeId, limit }),
      );
      return {
        events: page.events,
        hasMore: page.hasMore,
        nextBefore: page.nextSince,
        nextBeforeId: page.nextBeforeId,
      };
    },
    listSessions: () => queryRuntimeBoardSnapshotV2().entities.sessions,
    sessionGroup: (sessionId) => getSession(sessionId)?.agent_group_id ?? null,
    sessionTurns: (sessionId, { limit, cursor }) =>
      summarizeTurnPage(querySessionTurns(sessionId, params({ limit, cursor }))),
    sessionUsage: (sessionId, { limit, cursor }) =>
      queryUsageSessionTurns(sessionId, parseSessionUsageQuery(params({ limit, cursor }))),
    usageSummary: (agentGroupId) =>
      queryUsageSummary({ nowMs: Date.now(), ...(agentGroupId === undefined ? {} : { agentGroupId }) }),
    usageSeries: (query) => queryUsageSeries(query),
    listGroups: (includeArchived) => queryGroupsList({ includeArchived }).groups,
  };
}
