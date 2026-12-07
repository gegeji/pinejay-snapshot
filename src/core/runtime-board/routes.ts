import type { HandbookCollection } from '../../shared/runtime-board/handbook.js';

export type RuntimeBoardRoute =
  | { kind: 'snapshot' }
  | { kind: 'api-index' }
  | { kind: 'modules' }
  | { kind: 'now' }
  | { kind: 'events' }
  | { kind: 'issues' }
  | { kind: 'issue-detail'; issueKey: string }
  | { kind: 'event-chain'; eventId: string }
  | { kind: 'session-drawer'; sessionId: string }
  | { kind: 'session-conversation'; sessionId: string }
  | { kind: 'session-transcript'; sessionId: string }
  | { kind: 'session-turns'; sessionId: string }
  | { kind: 'session-logs'; sessionId: string }
  | { kind: 'session-usage'; sessionId: string }
  | { kind: 'session-attachment'; sessionId: string; area: string; messageId: string; name: string }
  | { kind: 'usage-series' }
  | { kind: 'usage-summary' }
  | { kind: 'task-series' }
  | { kind: 'agent-runs'; agentGroupId: string }
  | { kind: 'perf-summary' }
  | { kind: 'deployments' }
  | { kind: 'viewpoints' }
  | { kind: 'group-configs' }
  | { kind: 'group-config'; agentGroupId: string }
  | { kind: 'groups-list' }
  | { kind: 'handbook-list' }
  | { kind: 'handbook-chapter'; slug: string }
  | { kind: 'handbook-versions'; slug: string }
  | { kind: 'handbook-diff'; slug: string }
  | { kind: 'handbook-document'; collection: HandbookCollection; slug: string }
  | { kind: 'handbook-document-versions'; collection: HandbookCollection; slug: string }
  | { kind: 'handbook-document-diff'; collection: HandbookCollection; slug: string };

const EVENT_CHAIN_RE = /^\/api\/runtime-board\/events\/([^/]+)\/chain$/;
const ISSUE_DETAIL_RE = /^\/api\/runtime-board\/issues\/([^/]+)$/;
const SESSION_DRAWER_RE = /^\/api\/runtime-board\/sessions\/([^/]+)$/;
const SESSION_CONVERSATION_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/conversation$/;
const SESSION_TRANSCRIPT_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/transcript$/;
const SESSION_TURNS_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/turns$/;
const SESSION_LOGS_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/logs$/;
const SESSION_ATTACHMENT_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/attachments\/([^/]+)\/([^/]+)\/([^/]+)$/;
const SESSION_USAGE_RE = /^\/api\/runtime-board\/sessions\/([^/]+)\/usage$/;
const AGENT_RUNS_RE = /^\/api\/runtime-board\/agent-groups\/([^/]+)\/runs$/;
const GROUP_CONFIG_RE = /^\/api\/runtime-board\/group-configs\/([^/]+)$/;
const HANDBOOK_CHAPTER_RE = /^\/api\/runtime-board\/handbook\/([^/]+)$/;
const HANDBOOK_VERSIONS_RE = /^\/api\/runtime-board\/handbook\/([^/]+)\/versions$/;
const HANDBOOK_DIFF_RE = /^\/api\/runtime-board\/handbook\/([^/]+)\/diff$/;
const HANDBOOK_DOCUMENT_RE = /^\/api\/runtime-board\/handbook\/documents\/([^/]+)\/([^/]+)$/;
const HANDBOOK_DOCUMENT_VERSIONS_RE = /^\/api\/runtime-board\/handbook\/documents\/([^/]+)\/([^/]+)\/versions$/;
const HANDBOOK_DOCUMENT_DIFF_RE = /^\/api\/runtime-board\/handbook\/documents\/([^/]+)\/([^/]+)\/diff$/;

function handbookCollection(value: string): HandbookCollection | null {
  return value === 'system' || value === 'learning' || value === 'operations' ? value : null;
}

function decodeRouteSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function matchRuntimeBoardRoute(pathname: string): RuntimeBoardRoute | null {
  if (pathname === '/api/runtime-board/snapshot') return { kind: 'snapshot' };
  if (pathname === '/api/runtime-board/now') return { kind: 'now' };
  if (pathname === '/api/runtime-board/modules') return { kind: 'modules' };
  if (pathname === '/api/runtime-board/api-index') return { kind: 'api-index' };
  if (pathname === '/api/runtime-board/events') return { kind: 'events' };
  if (pathname === '/api/runtime-board/issues') return { kind: 'issues' };
  if (pathname === '/api/runtime-board/tasks') return { kind: 'task-series' };
  if (pathname === '/api/runtime-board/perf/summary') return { kind: 'perf-summary' };
  if (pathname === '/api/runtime-board/deployments') return { kind: 'deployments' };
  if (pathname === '/api/runtime-board/viewpoints') return { kind: 'viewpoints' };
  if (pathname === '/api/runtime-board/group-configs') return { kind: 'group-configs' };
  if (pathname === '/api/runtime-board/groups') return { kind: 'groups-list' };
  if (pathname === '/api/runtime-board/usage/series') return { kind: 'usage-series' };
  if (pathname === '/api/runtime-board/usage/summary') return { kind: 'usage-summary' };
  if (pathname === '/api/runtime-board/handbook') return { kind: 'handbook-list' };
  const handbookDocumentVersionsMatch = HANDBOOK_DOCUMENT_VERSIONS_RE.exec(pathname);
  if (handbookDocumentVersionsMatch) {
    const collectionSegment = decodeRouteSegment(handbookDocumentVersionsMatch[1]);
    const slug = decodeRouteSegment(handbookDocumentVersionsMatch[2]);
    const collection = collectionSegment ? handbookCollection(collectionSegment) : null;
    if (!collection || slug === null) return null;
    return {
      kind: 'handbook-document-versions',
      collection,
      slug,
    };
  }

  const handbookDocumentDiffMatch = HANDBOOK_DOCUMENT_DIFF_RE.exec(pathname);
  if (handbookDocumentDiffMatch) {
    const collectionSegment = decodeRouteSegment(handbookDocumentDiffMatch[1]);
    const slug = decodeRouteSegment(handbookDocumentDiffMatch[2]);
    const collection = collectionSegment ? handbookCollection(collectionSegment) : null;
    if (!collection || slug === null) return null;
    return {
      kind: 'handbook-document-diff',
      collection,
      slug,
    };
  }

  const handbookDocumentMatch = HANDBOOK_DOCUMENT_RE.exec(pathname);
  if (handbookDocumentMatch) {
    const collectionSegment = decodeRouteSegment(handbookDocumentMatch[1]);
    const slug = decodeRouteSegment(handbookDocumentMatch[2]);
    const collection = collectionSegment ? handbookCollection(collectionSegment) : null;
    if (!collection || slug === null) return null;
    return {
      kind: 'handbook-document',
      collection,
      slug,
    };
  }

  const handbookVersionsMatch = HANDBOOK_VERSIONS_RE.exec(pathname);
  if (handbookVersionsMatch) {
    const slug = decodeRouteSegment(handbookVersionsMatch[1]);
    return slug === null ? null : { kind: 'handbook-versions', slug };
  }

  const handbookDiffMatch = HANDBOOK_DIFF_RE.exec(pathname);
  if (handbookDiffMatch) {
    const slug = decodeRouteSegment(handbookDiffMatch[1]);
    return slug === null ? null : { kind: 'handbook-diff', slug };
  }

  const handbookMatch = HANDBOOK_CHAPTER_RE.exec(pathname);
  if (handbookMatch) {
    const slug = decodeRouteSegment(handbookMatch[1]);
    return slug === null ? null : { kind: 'handbook-chapter', slug };
  }

  const agentRunsMatch = AGENT_RUNS_RE.exec(pathname);
  if (agentRunsMatch) {
    const agentGroupId = decodeRouteSegment(agentRunsMatch[1]);
    return agentGroupId === null ? null : { kind: 'agent-runs', agentGroupId };
  }

  const groupConfigMatch = GROUP_CONFIG_RE.exec(pathname);
  if (groupConfigMatch) {
    const agentGroupId = decodeRouteSegment(groupConfigMatch[1]);
    return agentGroupId === null ? null : { kind: 'group-config', agentGroupId };
  }

  const chainMatch = EVENT_CHAIN_RE.exec(pathname);
  if (chainMatch) {
    const eventId = decodeRouteSegment(chainMatch[1]);
    return eventId === null ? null : { kind: 'event-chain', eventId };
  }

  const issueMatch = ISSUE_DETAIL_RE.exec(pathname);
  if (issueMatch) {
    const issueKey = decodeRouteSegment(issueMatch[1]);
    return issueKey === null ? null : { kind: 'issue-detail', issueKey };
  }

  const transcriptMatch = SESSION_TRANSCRIPT_RE.exec(pathname);
  if (transcriptMatch) {
    const sessionId = decodeRouteSegment(transcriptMatch[1]);
    return sessionId === null ? null : { kind: 'session-transcript', sessionId };
  }

  const turnsMatch = SESSION_TURNS_RE.exec(pathname);
  if (turnsMatch) {
    const sessionId = decodeRouteSegment(turnsMatch[1]);
    return sessionId === null ? null : { kind: 'session-turns', sessionId };
  }

  const conversationMatch = SESSION_CONVERSATION_RE.exec(pathname);
  if (conversationMatch) {
    const sessionId = decodeRouteSegment(conversationMatch[1]);
    return sessionId === null ? null : { kind: 'session-conversation', sessionId };
  }

  const logsMatch = SESSION_LOGS_RE.exec(pathname);
  if (logsMatch) {
    const sessionId = decodeRouteSegment(logsMatch[1]);
    return sessionId === null ? null : { kind: 'session-logs', sessionId };
  }

  const attachmentMatch = SESSION_ATTACHMENT_RE.exec(pathname);
  if (attachmentMatch) {
    const [sessionId, area, messageId, name] = attachmentMatch.slice(1).map(decodeRouteSegment);
    return sessionId === null || area === null || messageId === null || name === null
      ? null
      : { kind: 'session-attachment', sessionId, area, messageId, name };
  }

  const usageMatch = SESSION_USAGE_RE.exec(pathname);
  if (usageMatch) {
    const sessionId = decodeRouteSegment(usageMatch[1]);
    return sessionId === null ? null : { kind: 'session-usage', sessionId };
  }

  const drawerMatch = SESSION_DRAWER_RE.exec(pathname);
  if (drawerMatch) {
    const sessionId = decodeRouteSegment(drawerMatch[1]);
    return sessionId === null ? null : { kind: 'session-drawer', sessionId };
  }

  return null;
}
