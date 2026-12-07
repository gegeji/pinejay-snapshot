import type {
  BoardEndpoint,
  PanelApiAuth,
  PanelApiEntry,
  PanelApiIndexResponse,
} from '../../shared/contracts/shared/board-endpoints.js';
import { endpointSamplePath } from '../../shared/contracts/shared/board-endpoints.js';
import type { BoardRoute } from '../../shared/contracts/host-service.js';

import type { LocalBrowserAuthMode } from './local-browser-auth.js';
import type { RuntimeBoardRoute } from './routes.js';
import type { WriteRoute } from './write-routes.js';

type ReadDoc = Omit<BoardEndpoint, 'method' | 'access'>;
type GateAuth = Pick<PanelApiAuth, 'local' | 'public'>;
type CoreEndpoint = BoardEndpoint & { readonly route: string; readonly fixedAuth?: GateAuth };

const WIRE = 'shared/contracts/shared/runtime-board-wire.ts';
const DETAIL_WIRE = 'shared/contracts/shared/session-detail-wire.ts';
const CONFIRM =
  'Two steps: without `confirm: true` the answer is `{requiresConfirm, summary}` and nothing runs; `opId` makes a retry return the first result.';

export const CORE_READ_ENDPOINTS: { readonly [K in RuntimeBoardRoute['kind']]: ReadDoc } = {
  'api-index': {
    path: '/api/runtime-board/api-index',
    purpose: 'This index: every panel endpoint with method, purpose, gates and shapes.',
    response: 'PanelApiIndexResponse (shared/contracts/shared/board-endpoints.ts)',
  },
  snapshot: {
    path: '/api/runtime-board/snapshot',
    purpose: 'Runtime graph of groups, sessions, tasks and events; `view=shell` is the light page-shell projection.',
    request: 'view=shell (optional); If-None-Match for a 304',
    response: `RuntimeBoardSnapshotV2 or RuntimeBoardShellSnapshot (${WIRE})`,
  },
  modules: {
    path: '/api/runtime-board/modules',
    purpose: 'Panel contributions (cards, pages, navigation) of the enabled extensions.',
    response: 'PanelModulesResponse (shared/contracts/shared/panel.ts)',
  },
  now: {
    path: '/api/runtime-board/now',
    purpose: 'Containers, resources, sessions and cost as sampled on the last Host sweep tick.',
    response: `RuntimeNowSnapshot (${WIRE})`,
  },
  events: {
    path: '/api/runtime-board/events',
    purpose: 'Runtime events, newest first, filtered by task, session, group, kind or severity.',
    request: 'taskId, sessionId, agentGroupId, seriesId, kinds, severities, since, before, beforeId, around, limit',
    response: `EventsResponse (${WIRE})`,
  },
  issues: {
    path: '/api/runtime-board/issues',
    purpose: 'Problems grouped from runtime events; `complete=false` means the list is cut.',
    request: 'states (e.g. firing), owners, agentGroupId, sessionId, taskId, eventId, limit',
    response: `IssuesResponse (${WIRE})`,
  },
  'issue-detail': {
    path: '/api/runtime-board/issues/:issueKey',
    purpose: 'One problem with its stages and evidence.',
    response: `IssueGroupView (${WIRE}); 404 when unknown`,
  },
  'event-chain': {
    path: '/api/runtime-board/events/:eventId/chain',
    purpose: 'The causal chain an event belongs to.',
    response: 'EventChainResponse (core/runtime-board/queries.ts)',
  },
  'session-drawer': {
    path: '/api/runtime-board/sessions/:sessionId',
    purpose: 'Session header: state, heartbeat, current tool, recent errors.',
    response: `SessionDrawerResponse (${DETAIL_WIRE})`,
  },
  'session-conversation': {
    path: '/api/runtime-board/sessions/:sessionId/conversation',
    purpose: 'Conversation messages of a session with their evidence.',
    request: 'cursor, limit',
    response: `SessionConversationResponse (${DETAIL_WIRE})`,
  },
  'session-transcript': {
    path: '/api/runtime-board/sessions/:sessionId/transcript',
    purpose: 'Raw model transcript of a session, paged.',
    request: 'cursor, limit',
    response: `SessionTranscriptResponse (${DETAIL_WIRE})`,
  },
  'session-turns': {
    path: '/api/runtime-board/sessions/:sessionId/turns',
    purpose: 'Messages and each turn trace of a session, paged by turn.',
    request: 'cursor, limit',
    response: `SessionTurnPage (${DETAIL_WIRE})`,
  },
  'session-logs': {
    path: '/api/runtime-board/sessions/:sessionId/logs',
    purpose: 'Container log lines of a session.',
    request: 'cursor, limit',
    response: `SessionLogsResponse (${DETAIL_WIRE})`,
  },
  'session-usage': {
    path: '/api/runtime-board/sessions/:sessionId/usage',
    purpose: 'Token and cost usage of a session per turn.',
    request: 'cursor, limit',
    response: `LedgerSessionUsageResult (${DETAIL_WIRE})`,
  },
  'session-attachment': {
    path: '/api/runtime-board/sessions/:sessionId/attachments/:area/:messageId/:name',
    purpose: 'A file the session received (area inbox) or is sending (area outbox).',
    example: '/api/runtime-board/sessions/s1/attachments/inbox/m1/file.txt',
    response: 'File bytes with their content type; 404 when missing',
  },
  'usage-series': {
    path: '/api/runtime-board/usage/series',
    purpose: 'Usage over time, grouped as asked.',
    request: 'granularity, from, to, groupBy, cursor, limit',
    response: 'UsageSeriesRow[] (core/runtime-board/usage-ledger.ts)',
  },
  'usage-summary': {
    path: '/api/runtime-board/usage/summary',
    purpose: 'Usage totals for today, this week and this month.',
    response: 'UsageSummary (core/runtime-board/usage-ledger.ts)',
  },
  'task-series': {
    path: '/api/runtime-board/tasks',
    purpose: 'Task runs over time by series.',
    request: 'seriesId, agentGroupId, windowMs, count, limit, cursor',
    response: 'TaskSeriesResponse (core/runtime-board/queries.ts)',
  },
  'agent-runs': {
    path: '/api/runtime-board/agent-groups/:agentGroupId/runs',
    purpose:
      'Runs of one agent group in the last 30 days outside conversations: task runs, Soul wakes and background sessions, newest first, with segment counts and source filter options.',
    request:
      'segment (all, failed, running; sent and not-sent for Soul), source (task series key, or a Soul wake source), before (cursor from nextBefore), limit (default 50, max 200)',
    response:
      'AgentRunsResponse (shared/contracts/shared/agent-runs-wire.ts); 400 for bad input, 404 when the group is unknown',
  },
  'perf-summary': {
    path: '/api/runtime-board/perf/summary',
    purpose: 'Request, upstream and page timing aggregates kept in memory.',
    request: 'minutes (default 60)',
    response: 'PerfSummary (shared/runtime-board/perf-metrics.ts)',
  },
  deployments: {
    path: '/api/runtime-board/deployments',
    purpose:
      'Host starts with their build commit, newest first; with `pr` or `revision`, whether that commit is in the running build and since which start.',
    request:
      'limit (default 20, max 200); pr (PR number, resolved to its merge commit) or revision (4 to 40 hex characters), not both',
    response:
      'DeploymentsResponse (core/runtime-board/deployments.ts); 400 for bad input, 404 when the PR or revision names no commit, 409 when a PR has several merge commits',
  },
  viewpoints: {
    path: '/api/runtime-board/viewpoints',
    purpose: 'Saved viewpoints for the 观点 page.',
    request: 'offset, limit',
    response: 'ViewpointsResponse (core/runtime-board/viewpoints.ts)',
  },
  'group-configs': {
    path: '/api/runtime-board/group-configs',
    purpose: 'Configuration of every agent group (secrets redacted) and the route outlets.',
    response: '{groups: GroupConfigView[], outlets} (core/runtime-board/group-config-read.ts)',
  },
  'group-config': {
    path: '/api/runtime-board/group-configs/:agentGroupId',
    purpose: 'Configuration of one agent group, secrets redacted.',
    response: 'GroupConfigView (core/runtime-board/group-config-read.ts); 404 when unknown',
  },
  'groups-list': {
    path: '/api/runtime-board/groups',
    purpose: 'Agent groups for the management list.',
    request: 'includeArchived=1',
    response: '{groups: GroupListItem[]} (core/runtime-board/groups-list.ts)',
  },
  'handbook-list': {
    path: '/api/runtime-board/handbook',
    purpose: 'Handbook collections and their documents.',
    response: 'HandbookCatalog (shared/runtime-board/handbook.ts)',
  },
  'handbook-chapter': {
    path: '/api/runtime-board/handbook/:slug',
    purpose: 'One system handbook chapter (older alias of the documents path).',
    response: 'HandbookChapter (shared/runtime-board/handbook.ts)',
  },
  'handbook-versions': {
    path: '/api/runtime-board/handbook/:slug/versions',
    purpose: 'Git versions of a system handbook chapter (older alias).',
    response: 'HandbookChapterVersion[] (shared/runtime-board/handbook-git.ts)',
  },
  'handbook-diff': {
    path: '/api/runtime-board/handbook/:slug/diff',
    purpose: 'Base and current markdown of a system chapter for a word diff (older alias).',
    request: 'base (commit)',
    response: '{base, current} (shared/runtime-board/handbook-git.ts)',
  },
  'handbook-document': {
    path: '/api/runtime-board/handbook/documents/:collection/:slug',
    purpose: 'One handbook document; collection is system, learning or operations.',
    example: '/api/runtime-board/handbook/documents/system/intro',
    response: 'HandbookChapter (shared/runtime-board/handbook.ts)',
  },
  'handbook-document-versions': {
    path: '/api/runtime-board/handbook/documents/:collection/:slug/versions',
    purpose: 'Git versions of a handbook document.',
    example: '/api/runtime-board/handbook/documents/system/intro/versions',
    response: 'HandbookChapterVersion[] (shared/runtime-board/handbook-git.ts)',
  },
  'handbook-document-diff': {
    path: '/api/runtime-board/handbook/documents/:collection/:slug/diff',
    purpose: 'Base and current markdown of a handbook document for a word diff.',
    example: '/api/runtime-board/handbook/documents/system/intro/diff',
    request: 'base (commit)',
    response: '{base, current} (shared/runtime-board/handbook-git.ts)',
  },
};

export const CORE_WRITE_ENDPOINTS: { readonly [K in WriteRoute['kind']]: BoardEndpoint } = {
  'delivery-cancel': {
    method: 'POST',
    path: '/api/runtime-board/sessions/:sessionId/delivery/:messageId/cancel',
    access: 'write',
    purpose: 'Cancel an outbound message that has not been delivered.',
    request: `opId, confirm. ${CONFIRM}`,
    response: 'WriteOpReceipt / DeliveryOpResult (core/runtime-board/write-routes.ts)',
  },
  'delivery-retry-now': {
    method: 'POST',
    path: '/api/runtime-board/sessions/:sessionId/delivery/:messageId/retry-now',
    access: 'write',
    purpose: 'Retry an outbound message now instead of at its next attempt.',
    request: 'opId',
    response: 'DeliveryOpResult (core/runtime-board/write-routes.ts)',
  },
  'suggested-accept': {
    method: 'POST',
    path: '/api/runtime-board/sessions/:sessionId/suggested-jobs/:suggestionId/accept',
    access: 'write',
    purpose: 'Accept a suggested scheduled job.',
    request: 'opId',
    response: 'SuggestedJobOpResult (core/runtime-board/write-routes.ts)',
  },
  'suggested-dismiss': {
    method: 'POST',
    path: '/api/runtime-board/sessions/:sessionId/suggested-jobs/:suggestionId/dismiss',
    access: 'write',
    purpose: 'Dismiss a suggested scheduled job.',
    request: 'opId',
    response: 'SuggestedJobOpResult (core/runtime-board/write-routes.ts)',
  },
  backup: {
    method: 'POST',
    path: '/api/runtime-board/backup',
    access: 'write',
    purpose: 'Run a full backup of the central and session databases and config.',
    request: `opId, confirm. ${CONFIRM}`,
    response: 'BackupOpResult (core/runtime-board/write-routes.ts)',
  },
  'backup-status': {
    method: 'GET',
    path: '/api/runtime-board/backup/status',
    access: 'read',
    purpose: 'Backup archives on disk.',
    response: '{ok, ...BackupStatus} (core/runtime-board/write-routes.ts)',
  },
  'spawn-pause-set': {
    method: 'POST',
    path: '/api/runtime-board/spawn-pause',
    access: 'write',
    purpose: 'Pause or resume starting new containers.',
    request: 'opId, on (boolean), reason',
    response: 'SpawnPauseStateView (core/runtime-board/write-routes.ts)',
  },
  'spawn-pause-status': {
    method: 'GET',
    path: '/api/runtime-board/spawn-pause',
    access: 'read',
    purpose: 'Whether starting new containers is paused.',
    response: '{ok, ...SpawnPauseStateView} (core/runtime-board/write-routes.ts)',
  },
  'stop-container': {
    method: 'POST',
    path: '/api/runtime-board/sessions/:sessionId/stop-container',
    access: 'write',
    purpose: 'Stop the container of a session, interrupting its turn.',
    request: `opId, confirm. ${CONFIRM}`,
    response: 'StopContainerOpResult (core/runtime-board/write-routes.ts)',
  },
  'cancel-current-task': {
    method: 'POST',
    path: '/api/runtime-board/sessions/:sessionId/tasks/:taskId/cancel-current',
    access: 'write',
    purpose: 'Cancel the current run of a background task, not its series.',
    request: `opId, confirm. ${CONFIRM}`,
    response: 'CancelCurrentTaskResult (core/runtime-board/write-routes.ts)',
  },
  'group-config-save': {
    method: 'POST',
    path: '/api/runtime-board/group-configs/:agentGroupId',
    access: 'write',
    purpose: 'Save an agent group configuration; risky changes ask for confirmation first.',
    request: 'opId, config, expectedRevisionId, confirm',
    response: 'GroupConfigSaveResult (core/runtime-board/write-routes.ts)',
  },
  'wizard-create': {
    method: 'POST',
    path: '/api/runtime-board/groups',
    access: 'write',
    purpose: 'Create an agent group.',
    request: 'opId, config (validateWizardCreateInput in core/runtime-board/wizard-create.ts)',
    response: 'WizardCreateResult (core/runtime-board/write-routes.ts)',
  },
  'group-delete': {
    method: 'POST',
    path: '/api/runtime-board/groups/:agentGroupId/delete',
    access: 'write',
    purpose: 'Delete an agent group; refused while its container runs.',
    request: `opId, confirm. ${CONFIRM}`,
    response: 'GroupDeleteInfo (core/runtime-board/write-routes.ts)',
  },
  'group-rebuild': {
    method: 'POST',
    path: '/api/runtime-board/groups/:agentGroupId/rebuild',
    access: 'write',
    purpose: 'Rebuild the image of a group and restart its containers.',
    request: `opId, confirm. ${CONFIRM}`,
    response: 'RebuildGroupOpResult (core/runtime-board/write-routes.ts)',
  },
  'widgets-delete': {
    method: 'POST',
    path: '/api/runtime-board/widgets/:widgetId/delete',
    access: 'write',
    purpose: 'Delete a widget from the gallery, keeping only its id and metadata.',
    request: `opId, confirm. ${CONFIRM}`,
    response: 'WidgetDeleteOpResult (core/runtime-board/write-routes.ts)',
  },
  'group-archive-set': {
    method: 'POST',
    path: '/api/runtime-board/groups/:agentGroupId/archive',
    access: 'write',
    purpose: 'Archive or unarchive an agent group.',
    request: 'opId, archived (boolean), reason',
    response: 'GroupArchiveOpResult (core/runtime-board/write-routes.ts)',
  },
  'issue-ack-set': {
    method: 'POST',
    path: '/api/runtime-board/issues/:issueKey/ack',
    access: 'write',
    purpose: 'Set or clear the operator acknowledgement of a problem.',
    request: 'opId, until (ISO time, or null to clear), reason',
    response: 'IssueAckOpResult (core/runtime-board/write-routes.ts)',
  },
  'public-access-status': {
    method: 'GET',
    path: '/api/runtime-board/public-access',
    access: 'read',
    purpose: 'Public listener settings and state; local listener only.',
    response: 'PublicAccessState (shared/runtime-board/public-access-settings.ts)',
  },
  'public-access-set': {
    method: 'POST',
    path: '/api/runtime-board/public-access',
    access: 'write',
    purpose: 'Change the public listener settings; local listener only.',
    request: 'opId, origin, port',
    response: 'PublicAccessState (shared/runtime-board/public-access-settings.ts)',
  },
};

const LOCAL_SESSION: GateAuth = { local: 'host', public: 'open' };
const RECENT_AUTH = 'On the public listener needs a recent sign-in; the local listener may only read.';

export const CORE_OTHER_ENDPOINTS: readonly CoreEndpoint[] = [
  {
    route: 'auth',
    method: 'GET',
    path: '/api/auth/session',
    access: 'read',
    purpose: 'Who is signed in.',
    response: 'SessionInfo (shared/dashboard-auth/gateway.ts)',
    fixedAuth: LOCAL_SESSION,
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/login',
    access: 'write',
    purpose:
      'Sign in on the local listener, where it always succeeds. The public listener does not serve this path; it signs in with a passkey.',
    fixedAuth: { local: 'host', public: 'denied' },
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/logout',
    access: 'write',
    purpose: 'Sign out.',
    fixedAuth: LOCAL_SESSION,
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/passkey/login/options',
    access: 'read',
    purpose: 'Passkey sign-in challenge (public listener).',
    fixedAuth: { local: 'refused', public: 'open' },
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/passkey/login/verify',
    access: 'write',
    purpose: 'Finish a passkey sign-in (public listener).',
    request: 'response',
    fixedAuth: { local: 'refused', public: 'open' },
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/passkey/register/options',
    access: 'read',
    purpose: 'Passkey registration challenge (public listener).',
    request: 'enrollCode',
    fixedAuth: { local: 'refused', public: 'open' },
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/passkey/register/verify',
    access: 'write',
    purpose: 'Register a passkey (public listener).',
    request: 'response, deviceLabel, enrollCode',
    fixedAuth: { local: 'refused', public: 'open' },
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/totp/login',
    access: 'write',
    purpose: 'Sign in with an authenticator code (public listener).',
    request: 'code',
    fixedAuth: { local: 'refused', public: 'open' },
  },
  {
    route: 'auth',
    method: 'POST',
    path: '/api/auth/recovery/login',
    access: 'write',
    purpose: 'Sign in with a recovery code (public listener).',
    request: 'code',
    fixedAuth: { local: 'refused', public: 'open' },
  },
  {
    route: 'passkeys',
    method: 'GET',
    path: '/api/auth/passkeys',
    access: 'read',
    purpose: 'Registered passkeys.',
    response: '{passkeys: PasskeySummary[]}',
  },
  {
    route: 'passkeys',
    method: 'POST',
    path: '/api/auth/passkeys/enroll-link',
    access: 'write',
    purpose: 'Issue a one-time link for registering another device.',
    auth: RECENT_AUTH,
  },
  {
    route: 'passkeys',
    method: 'GET',
    path: '/api/auth/passkeys/sync',
    access: 'read',
    purpose: 'Passkeys the browser should keep or drop (public listener).',
  },
  {
    route: 'passkeys',
    method: 'DELETE',
    path: '/api/auth/passkeys/:credentialId',
    access: 'write',
    purpose: 'Remove a passkey.',
    auth: RECENT_AUTH,
  },
  {
    route: 'passkeys',
    method: 'PATCH',
    path: '/api/auth/passkeys/:credentialId',
    access: 'write',
    purpose: 'Rename a passkey.',
    request: 'deviceLabel',
    auth: RECENT_AUTH,
  },
  {
    route: 'fallbacks',
    method: 'GET',
    path: '/api/auth/fallbacks',
    access: 'read',
    purpose: 'Authenticator-code and recovery-code sign-in state.',
  },
  {
    route: 'fallbacks',
    method: 'POST',
    path: '/api/auth/totp/setup',
    access: 'write',
    purpose: 'Start setting up an authenticator app.',
    auth: RECENT_AUTH,
  },
  {
    route: 'fallbacks',
    method: 'POST',
    path: '/api/auth/totp/confirm',
    access: 'write',
    purpose: 'Finish authenticator setup and receive recovery codes.',
    request: 'setupId, code',
    auth: RECENT_AUTH,
  },
  {
    route: 'fallbacks',
    method: 'POST',
    path: '/api/auth/recovery/regenerate',
    access: 'write',
    purpose: 'Replace the recovery codes.',
    auth: RECENT_AUTH,
  },
  {
    route: 'realtime',
    method: 'GET',
    path: '/api/runtime-board/stream',
    access: 'read',
    stream: 'sse',
    purpose: 'Push signals (such as snapshot-dirty) that tell the panel to read again.',
  },
  {
    route: 'realtime',
    method: 'GET',
    path: '/api/runtime-board/sessions/:sessionId/stream',
    access: 'read',
    stream: 'sse',
    purpose: 'Push signals for one session.',
  },
  {
    route: 'perf-beacon',
    method: 'POST',
    path: '/api/runtime-board/perf/beacon',
    access: 'write',
    purpose: 'Page timing the browser reports; rate limited, not audited.',
  },
];

export interface PanelApiGates {
  readonly tokenExempt: (method: string, pathname: string) => boolean;
  readonly localOpen: (method: string, pathname: string) => boolean;
  readonly publicDenied: (method: string, pathname: string) => boolean;
  readonly publicOpen: (method: string, pathname: string) => boolean;
  readonly personOnly: (method: string, pathname: string) => boolean;
}

function gateAuth(
  endpoint: BoardEndpoint,
  gates: PanelApiGates,
  mode: LocalBrowserAuthMode,
  fixed?: GateAuth,
  route?: Pick<BoardRoute, 'machineToken'>,
): PanelApiAuth {
  const sample = endpointSamplePath(endpoint);
  const legacyLocal: PanelApiAuth['local'] =
    fixed?.local ?? (!sample.startsWith('/api/') || gates.tokenExempt(endpoint.method, sample) ? 'host' : 'token');
  const local: PanelApiAuth['local'] =
    mode === 'legacy' || legacyLocal === 'refused' || legacyLocal === 'credential'
      ? legacyLocal
      : gates.localOpen(endpoint.method, sample)
        ? 'host'
        : 'credential';
  const publicGate: PanelApiAuth['public'] =
    fixed?.public ??
    (gates.publicDenied(endpoint.method, sample)
      ? 'denied'
      : gates.publicOpen(endpoint.method, sample)
        ? 'open'
        : 'session');
  const machineToken =
    route?.machineToken && route.machineToken.allows(endpoint.method, sample) ? route.machineToken.prefix : undefined;
  return {
    local,
    public: publicGate,
    agentCredential: !gates.personOnly(endpoint.method, sample),
    ...(machineToken ? { machineToken } : {}),
    ...(endpoint.auth ? { note: endpoint.auth } : {}),
  };
}

function entry(endpoint: BoardEndpoint, module: string, route: string, auth: PanelApiAuth): PanelApiEntry {
  return {
    method: endpoint.method,
    path: endpoint.path,
    access: endpoint.access,
    module,
    route,
    purpose: endpoint.purpose,
    auth,
    ...(endpoint.request ? { request: endpoint.request } : {}),
    ...(endpoint.response ? { response: endpoint.response } : {}),
    ...(endpoint.stream ? { stream: endpoint.stream } : {}),
  };
}

export const PANEL_API_AUTH_LEGEND: Readonly<Record<string, string>> = {
  'local=token':
    'Local listener in the legacy browser mode: send Authorization: Bearer with an agent panel credential (npa_..., issued with ncl panel-credentials), or the x-nanoclaw-loopback-token header of the /runtime/ page.',
  'local=credential':
    'Local listener in the credentials mode: send Authorization: Bearer with an agent panel credential (npa_...) or the route machine credential, or the browser session cookie from POST /api/agent-browser-session. Pages carry no token.',
  'local=host':
    'Local listener: only the Host header check (legacy mode: static pages, header-less browser streams and images; credentials mode: public files only).',
  'local=refused': 'Not served on the local listener.',
  'public=session': 'Public listener: needs a signed-in website session.',
  'public=open': 'Public listener: served without a session.',
  'public=denied': 'Public listener: answered 404; local callers only.',
  agentCredential:
    'Whether an agent panel credential, or a browser session made from one, may call it; a read-scoped credential only sends GET and HEAD. Sign-in, server login and public access settings are for people only.',
  localBrowserAuth:
    'How the local listener admits browsers: credentials (no page token; credentials or agent browser sessions only) or legacy (pages carry the loopback token).',
  machineToken: 'A machine credential with this prefix may call the endpoint with Authorization: Bearer.',
  note: 'Checks the handler makes beyond the gates.',
};

export function coreEndpoints(): readonly CoreEndpoint[] {
  const reads = Object.entries(CORE_READ_ENDPOINTS).map(([kind, doc]): CoreEndpoint => ({
    ...doc,
    method: 'GET',
    access: 'read',
    route: kind,
  }));
  const writes = Object.entries(CORE_WRITE_ENDPOINTS).map(([kind, endpoint]): CoreEndpoint => ({
    ...endpoint,
    route: kind,
  }));
  return [...reads, ...writes, ...CORE_OTHER_ENDPOINTS];
}

const AGENT_BROWSER_SESSION_ENDPOINT: CoreEndpoint = {
  route: 'agent-browser-session',
  method: 'POST',
  path: '/api/agent-browser-session',
  access: 'write',
  purpose:
    'Exchange an agent panel credential for a browser session cookie with the same scope and audit identity, for an agent-driven browser.',
  request: 'Authorization: Bearer npa_...',
  response: '{actorId, scope, expiresAt, cookie}; the session itself arrives in Set-Cookie (HttpOnly, SameSite=Strict)',
  auth: 'Writes in the session also need the x-nanoclaw-panel-request header; revoking the credential ends the session.',
  fixedAuth: { local: 'credential', public: 'denied' },
};

export function buildPanelApiIndex(input: {
  readonly extensionRoutes: readonly { readonly module: string; readonly route: BoardRoute }[];
  readonly gates: PanelApiGates;
  readonly localBrowserAuth: LocalBrowserAuthMode;
}): PanelApiIndexResponse {
  const mode = input.localBrowserAuth;
  const coreList = mode === 'credentials' ? [...coreEndpoints(), AGENT_BROWSER_SESSION_ENDPOINT] : coreEndpoints();
  const core = coreList.map((endpoint) =>
    entry(endpoint, 'core', endpoint.route, gateAuth(endpoint, input.gates, mode, endpoint.fixedAuth)),
  );
  const extensions = input.extensionRoutes.flatMap(({ module, route }) =>
    route.endpoints.map((endpoint) =>
      entry(endpoint, module, route.name, gateAuth(endpoint, input.gates, mode, undefined, route)),
    ),
  );
  return {
    version: 1,
    localBrowserAuth: mode,
    authLegend: PANEL_API_AUTH_LEGEND,
    endpoints: [...core, ...extensions],
  };
}
