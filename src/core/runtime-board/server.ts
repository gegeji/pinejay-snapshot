import { UsageSeriesQueryError } from './usage-ledger.js';
import { knownErrorBody, productErrorBody, readBoardJsonBody as readJsonBody } from './http-errors.js';
import crypto from 'crypto';
import http, { type IncomingMessage, type ServerResponse } from 'http';
import type { Duplex } from 'node:stream';

import { log } from '../../shared/log.js';

import {
  InvalidQueryError,
  queryRuntimeBoardEventChain,
  queryRuntimeBoardEvents,
  queryRuntimeBoardSessionDrawer,
  querySessionConversation,
  queryRuntimeBoardSnapshotBody,
  queryRuntimeBoardTaskSeries,
  querySessionLogs,
  querySessionTranscript,
} from './queries.js';
import { AgentRunsGroupNotFoundError, queryAgentRuns } from './agent-runs.js';
import { buildPanelApiIndex } from './api-index.js';
import { DeploymentTargetAmbiguousError, DeploymentTargetNotFoundError, queryDeployments } from './deployments.js';
import { matchRuntimeBoardRoute, type RuntimeBoardRoute } from './routes.js';
import { isRuntimeStaticFile, serveRuntimeApp } from './static-assets.js';
import {
  AGENT_BROWSER_SESSION_PATH,
  agentBrowserSessionCookieName,
  createAgentBrowserSessions,
  LOCAL_CREDENTIAL_REQUIRED_TEXT,
  PANEL_REQUEST_HEADER,
  publicEntranceLocation,
  resolveLocalBrowserAuthMode,
  serializeAgentBrowserSessionCookie,
  type BrowserSessionIdentity,
  type LocalBrowserAuthMode,
} from './local-browser-auth.js';
import { parseCookies } from '../../shared/dashboard-auth/cookies.js';
import { PANEL_LOCAL_BROWSER_AUTH } from '../../shared/config.js';
import { clearRendererSiteCookie, setRendererSiteCookie } from '../../shared/headless-render/renderer.js';
import { querySessionTurns } from './session-turns.js';
import { resolveSessionAttachment, streamAttachment } from './session-attachments.js';
import { getRuntimeNowSnapshot } from '../../shared/runtime-board/now-sampler.js';
import { queryRuntimeBoardIssueForLink, queryRuntimeBoardIssues } from './query-issues.js';
import {
  queryUsageSeries,
  queryUsageSummary,
  queryUsageSessionTurns,
  parseSessionUsageQuery,
  parseUsageSeriesQuery,
} from './usage-ledger.js';
import { queryGroupConfig, queryGroupConfigs, redactGroupConfigView } from './group-config-read.js';
import { queryGroupsList } from './groups-list.js';
import { queryViewpoints } from './viewpoints.js';
import { listHandbookCatalog, readHandbookChapter, readHandbookDocument } from '../../shared/runtime-board/handbook.js';
import {
  listHandbookChapterVersions,
  listHandbookDocumentVersions,
  readHandbookDiffSource,
  readHandbookDocumentDiffSource,
} from '../../shared/runtime-board/handbook-git.js';
import { isTestRoutesEnabled, registerTestRoutes } from './test-routes.js';
import type { BoardRoute, BoardRouteContext, BoardWriteBackends } from '../../shared/contracts/host-service.js';
import { isSessionProvider, type DashboardAuthGateway } from '../../shared/dashboard-auth/gateway.js';
import type { FallbackAuthenticator } from '../../shared/dashboard-auth/fallbacks.js';
import type { PasskeyAuthenticator } from '../../shared/dashboard-auth/passkey.js';
import { recordAuditEvent, type RecordAuditEventInput } from '../../shared/db/audit-events.js';
import { realtimeHub } from './realtime-hub.js';
import { handleRuntimeBoardStreamRoute, matchRuntimeBoardStreamTopic } from './realtime-routes.js';
import type {
  PublicAccessBackend,
  RuntimeBoardWriteBackends,
  RuntimeBoardWriteRouter,
  WriteOpReceipt,
} from './write-routes.js';
import { createRuntimeBoardWriteRouter } from './write-backends.js';
import {
  applyPublicAccessGate,
  publicClientIp,
  rejectByPublicGate,
  type PublicListenerConfig,
} from './public-access.js';
import { createPublicRejectionLog, type PublicRejectionLog } from './public-rejections.js';
import { compressJsonResponses, entityTagForRequest } from './http-compression.js';
import { createBeaconLimiter, handlePerfBeacon, PERF_BEACON_PATH } from './perf-beacon.js';
import { instrumentRequest } from './request-timing.js';
import { summarizePerf } from '../../shared/runtime-board/perf-metrics.js';
import { PUBLIC_ACCESS_PATH } from '../../shared/runtime-board/public-access-settings.js';
import { invalidateSnapshotCache } from './snapshot-cache.js';
import { panelModulesResponse, type PanelContribution } from '../../shared/contracts/shared/panel.js';
import {
  createPublicPasskeyRoutes,
  handleFallbackManagementRoute,
  handlePasskeyManagementRoute,
} from './passkey-routes.js';
import type { AuditStatus } from '../../shared/types.js';
import {
  AGENT_CREDENTIAL_PREFIX,
  AGENT_REQUEST_AUDIT_ACTION,
  agentCredentialFile,
  createAgentCredentialVerifier,
  type AgentCredentialCheck,
  type AgentCredentialIdentity,
} from '../../shared/runtime-board/agent-credentials.js';

export interface RuntimeBoardServer {
  url: string;
  publicListenerUrl?: string;
  localBrowserAuth: LocalBrowserAuthMode;
  hostBrowserCookie?: { name: string; value: string; url: string };
  close: () => Promise<void>;
}

export interface RuntimeBoardServerOptions {
  host: string;
  port: number;
  webDistDir: string;
  /**
   * Extension route families served before the GET-only guard, so they may
   * accept POST and hold SSE streams. A path no route claims falls through to
   * the GET-only guard. Routes are matched by path prefix in list order.
   *
   * A route backed by the in-process `web` adapter needs that adapter
   * initialized before this server accepts requests. src/index.ts starts that
   * one adapter first, binds required listeners, then starts external ingress.
   */
  extensionRoutes?: readonly BoardRoute[];
  extensionRouteModules?: ReadonlyMap<BoardRoute, string>;
  panelContributions?: readonly PanelContribution[];
  sessionEvidenceReaders?: readonly import('../../shared/contracts/host-service.js').SessionEvidenceReader[];
  deploymentsRoot?: string;
  boardWriteBackends?: BoardWriteBackends;
  loopbackToken?: string;
  localBrowserAuth?: LocalBrowserAuthMode;
  agentCredentials?: {
    enabled?: boolean;
    verify?: (secret: string) => AgentCredentialCheck;
    recordAudit?: (input: RecordAuditEventInput) => void;
  };
  writeRouter?: RuntimeBoardWriteRouter;
  runtimeBoardWrite?: {
    backends?: RuntimeBoardWriteBackends;
    publicAccess?: PublicAccessBackend;
    recordAudit?: (input: RecordAuditEventInput) => void;
    publishReceipt?: (receipt: WriteOpReceipt) => void;
  };
  publicListener?: PublicListenerConfig & {
    gateway: DashboardAuthGateway;
    passkeys: PasskeyAuthenticator;
    fallbacks?: FallbackAuthenticator;
    rejections?: PublicRejectionLog;
  };
}

type ListenerEntry = { kind: 'local' } | { kind: 'public'; origin: URL };

const LOOPBACK_TOKEN_HEADER = 'x-nanoclaw-loopback-token';

export function isTrustedLocalBindHost(host: string): boolean {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.trim().toLowerCase());
}

function isLoopbackHostAllowed(hostHeader: string, port: number): boolean {
  const allowed = new Set<string>();
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    allowed.add(host);
    allowed.add(`${host}:${port}`);
  }
  return allowed.has(hostHeader);
}

function isCookieAuthSseRequest(method: string, pathname: string): boolean {
  if (method !== 'GET') return false;
  return (
    /^\/api\/chronicle\/conversations\/[^/]+\/stream$/.test(pathname) ||
    pathname === '/api/runtime-board/stream' ||
    /^\/api\/runtime-board\/sessions\/[^/]+\/stream$/.test(pathname)
  );
}

function isPersonOnlyRequest(method: string, pathname: string): boolean {
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);
  if (under('/api/auth') || under('/api/server-login')) return true;
  return pathname === PUBLIC_ACCESS_PATH && method !== 'GET' && method !== 'HEAD';
}

function rejectByLoopbackGate(
  req: IncomingMessage,
  res: ServerResponse,
  requestUrl: URL,
  port: number,
  loopbackToken: string,
  extensionTokenExempt: (method: string, pathname: string) => boolean,
  admitBearer: () => 'admitted' | 'rejected' | 'none',
): boolean {
  if (!isLoopbackHostAllowed(req.headers.host ?? '', port)) {
    sendJson(res, 403, knownErrorBody('host_not_allowed', 'auth_host_not_allowed'));
    return true;
  }

  const pathname = requestUrl.pathname;
  if (!pathname.startsWith('/api/')) return false;
  const bearer = admitBearer();
  if (bearer === 'rejected') return true;
  if (bearer === 'admitted') return false;
  if (isCookieAuthSseRequest(req.method ?? 'GET', pathname)) return false;
  if (extensionTokenExempt(req.method ?? 'GET', pathname)) return false;

  const provided = req.headers[LOOPBACK_TOKEN_HEADER];
  if (typeof provided !== 'string' || provided !== loopbackToken) {
    sendJson(res, 403, knownErrorBody('invalid_loopback_token', 'auth_loopback_token_invalid'));
    return true;
  }
  return false;
}

function send(res: ServerResponse, status: number, body: string, contentType: string): void {
  res.writeHead(status, {
    'content-type': contentType,
    'cache-control': status === 200 && contentType === 'application/json' ? 'no-store' : 'no-cache',
  });
  res.end(body);
}

function ifNoneMatchHits(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  return (Array.isArray(header) ? header.join(',') : header)
    .split(',')
    .some((tag) => tag.trim() === '*' || bare(tag) === bare(etag));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body), 'application/json');
}

function runtimeSpaRedirectPath(pathname: string, search: string): string | null {
  if (pathname === '/chronicle' || pathname.startsWith('/chronicle/')) {
    return `/runtime${pathname}${search}`;
  }
  return null;
}

function handleTrustedLocalAuthRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  username: string,
): boolean {
  const method = req.method ?? 'GET';
  if (pathname === '/api/auth/session') {
    if (method !== 'GET') {
      send(res, 405, 'method not allowed', 'text/plain; charset=utf-8');
      return true;
    }
    sendJson(res, 200, {
      configured: true,
      authenticated: true,
      username,
      provider: 'local',
    });
    return true;
  }

  if (pathname === '/api/auth/login' || pathname === '/api/auth/logout') {
    if (method !== 'POST') {
      send(res, 405, 'method not allowed', 'text/plain; charset=utf-8');
      return true;
    }
    sendJson(res, 200, { ok: true, local: true });
    return true;
  }

  return false;
}

function serveDeployments(root: string, requestUrl: URL, res: ServerResponse): void {
  try {
    sendJson(res, 200, queryDeployments(root, requestUrl.searchParams));
  } catch (err) {
    if (err instanceof InvalidQueryError) {
      sendJson(res, 400, { error: err.message });
    } else if (err instanceof DeploymentTargetNotFoundError) {
      sendJson(res, 404, { error: err.message, notFound: err.target });
    } else if (err instanceof DeploymentTargetAmbiguousError) {
      sendJson(res, 409, { error: err.message, commits: err.commits });
    } else {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

type HandbookGitRoute = Extract<
  RuntimeBoardRoute,
  { kind: 'handbook-versions' | 'handbook-diff' | 'handbook-document-versions' | 'handbook-document-diff' }
>;

async function serveHandbookGitRoute(route: HandbookGitRoute, requestUrl: URL, res: ServerResponse): Promise<void> {
  try {
    if (route.kind === 'handbook-versions' || route.kind === 'handbook-document-versions') {
      const versions =
        route.kind === 'handbook-versions'
          ? await listHandbookChapterVersions(route.slug)
          : await listHandbookDocumentVersions(route.collection, route.slug);
      if (versions === null) {
        const what = route.kind === 'handbook-versions' ? 'handbook chapter' : 'handbook document';
        sendJson(res, 404, knownErrorBody(`${what} not found`, 'handbook_not_found'));
        return;
      }
      sendJson(res, 200, { versions });
      return;
    }
    const base = requestUrl.searchParams.get('base');
    const result =
      route.kind === 'handbook-diff'
        ? await readHandbookDiffSource(route.slug, base)
        : await readHandbookDocumentDiffSource(route.collection, route.slug, base);
    if (!result.ok) {
      sendJson(res, result.status, {
        error: result.error,
        errorCode: result.failure.code,
        errorMessage: result.failure.message,
      });
      return;
    }
    sendJson(res, 200, result.value);
  } catch (err) {
    sendJson(res, 500, knownErrorBody(err instanceof Error ? err.message : String(err), 'handbook_read_failed'));
  }
}

export async function startRuntimeBoardServer(options: RuntimeBoardServerOptions): Promise<RuntimeBoardServer> {
  const writeRouter =
    options.writeRouter ?? createRuntimeBoardWriteRouter(options.boardWriteBackends, options.runtimeBoardWrite);

  const testRoutes = isTestRoutesEnabled() ? registerTestRoutes() : null;

  const panelModules = panelModulesResponse(options.panelContributions ?? []);
  const loopbackToken =
    options.loopbackToken ??
    process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN ??
    crypto.randomBytes(32).toString('hex');
  let boundPort = options.port;
  if (!isTrustedLocalBindHost(options.host)) {
    throw new Error(
      `Runtime Board local listener must bind a loopback address, got ${options.host}; use NANOCLAW_DASHBOARD_PUBLIC_ORIGIN and NANOCLAW_DASHBOARD_PUBLIC_PORT for remote access`,
    );
  }
  const publicAccess = options.publicListener;
  const publicPasskeyRoutes = publicAccess
    ? createPublicPasskeyRoutes({
        gateway: publicAccess.gateway,
        passkeys: publicAccess.passkeys,
        fallbacks: publicAccess.fallbacks ?? null,
        readJsonBody,
      })
    : null;
  let publicRejections: PublicRejectionLog | null = null;
  const agentCredentialsEnabled =
    options.agentCredentials?.enabled ?? process.env.NANOCLAW_PANEL_AGENT_CREDENTIALS !== 'off';
  const verifyAgentCredential =
    options.agentCredentials?.verify ?? createAgentCredentialVerifier(agentCredentialFile());
  const recordAgentAudit = options.agentCredentials?.recordAudit ?? recordAuditEvent;
  const localBrowserAuth = resolveLocalBrowserAuthMode(
    options.localBrowserAuth ?? PANEL_LOCAL_BROWSER_AUTH,
    !!options.publicListener,
  );
  const credentialsOnly = localBrowserAuth === 'credentials';
  const personOnly = (method: string, pathname: string): boolean =>
    !(credentialsOnly && pathname === '/api/auth/session' && (method === 'GET' || method === 'HEAD')) &&
    isPersonOnlyRequest(method, pathname);
  const pageLoopbackToken = credentialsOnly ? null : loopbackToken;
  const browserSessions = credentialsOnly ? createAgentBrowserSessions({ verify: verifyAgentCredential }) : null;
  const hostBrowserSession = browserSessions?.issueInternal('renderer') ?? null;
  const agentOfRequest = new WeakMap<IncomingMessage, AgentCredentialIdentity>();
  const requestActorId = (req: IncomingMessage, entry: ListenerEntry): string => {
    if (entry.kind === 'local') return agentOfRequest.get(req)?.actorId ?? 'local-operator';
    return publicAccess?.gateway.sessionInfo({ cookie: req.headers.cookie }).username ?? 'dashboard-operator';
  };

  const requestWebsiteSession = (req: IncomingMessage, entry: ListenerEntry): BoardRouteContext['websiteSession'] => {
    if (entry.kind !== 'public') return null;
    const principal = publicAccess?.gateway.sessionInfo({ cookie: req.headers.cookie });
    if (!principal?.authenticated || !principal.username) return null;
    return {
      username: principal.username,
      provider: String(principal.provider),
      humanSession: isSessionProvider(principal.provider),
    };
  };

  const extensionTokenExempt = (method: string, pathname: string): boolean =>
    (options.extensionRoutes ?? []).some(
      (route) => pathname.startsWith(route.pathPrefix) && route.tokenExempt?.(method, pathname) === true,
    );
  const extensionPublicDenied = (method: string, pathname: string): boolean =>
    (options.extensionRoutes ?? []).some(
      (route) => pathname.startsWith(route.pathPrefix) && route.publicDenied?.(method, pathname) === true,
    );

  const extensionPublic = (method: string, pathname: string): boolean =>
    (options.extensionRoutes ?? []).some(
      (route) => pathname.startsWith(route.pathPrefix) && route.publicExempt?.(method, pathname) === true,
    );

  let apiIndex: ReturnType<typeof buildPanelApiIndex> | null = null;
  const panelApiIndex = () =>
    (apiIndex ??= buildPanelApiIndex({
      extensionRoutes: (options.extensionRoutes ?? []).map((route) => ({
        module: options.extensionRouteModules?.get(route) ?? 'extension',
        route,
      })),
      localBrowserAuth,
      gates: {
        tokenExempt: (method, pathname) =>
          isCookieAuthSseRequest(method, pathname) || extensionTokenExempt(method, pathname),
        localOpen: (method, pathname) => extensionPublic(method, pathname),
        publicDenied: (method, pathname) => pathname === PUBLIC_ACCESS_PATH || extensionPublicDenied(method, pathname),
        publicOpen: (method, pathname) => extensionPublic(method, pathname),
        personOnly,
      },
    }));

  const beaconLimiter = createBeaconLimiter();
  const extensionPrefixes = (): string[] => (options.extensionRoutes ?? []).map((route) => route.pathPrefix);

  const auditAgentRequest = (
    identity: AgentCredentialIdentity,
    method: string,
    pathname: string,
    status: number,
    outcome: AuditStatus,
    via: 'bearer' | 'browser-session' = 'bearer',
  ): void => {
    if ((identity as Partial<BrowserSessionIdentity>).internal) return;
    try {
      recordAgentAudit({
        actorKind: 'agent',
        actorId: identity.actorId,
        actorDisplay: identity.name,
        action: AGENT_REQUEST_AUDIT_ACTION,
        status: outcome,
        targetKind: 'panel_api',
        targetPath: pathname,
        summary: `${method} ${pathname} ${status}`,
        metadata: {
          credentialId: identity.id,
          scope: identity.scope,
          method,
          status,
          ...(via === 'browser-session' ? { via } : {}),
        },
      });
    } catch (err) {
      log.warn('Agent credential request audit failed', { err, credentialId: identity.id });
    }
  };

  const admitAgentCredential = (
    req: IncomingMessage,
    res: ServerResponse,
    requestUrl: URL,
    secret: string,
  ): 'admitted' | 'rejected' => {
    const method = req.method ?? 'GET';
    const pathname = requestUrl.pathname;
    if (!agentCredentialsEnabled) {
      sendJson(res, 403, { error: 'agent_credentials_disabled' });
      return 'rejected';
    }
    let check: AgentCredentialCheck;
    try {
      check = verifyAgentCredential(secret);
    } catch (err) {
      log.warn('Agent credential file could not be read', { err });
      sendJson(res, 503, { error: 'agent_credentials_unavailable' });
      return 'rejected';
    }
    if (check.kind === 'unknown') {
      sendJson(res, 401, { error: 'invalid_agent_credential' });
      return 'rejected';
    }
    const identity = check.identity;
    const refuse = (status: number, error: string): 'rejected' => {
      auditAgentRequest(identity, method, pathname, status, 'rejected');
      sendJson(res, status, { error });
      return 'rejected';
    };
    if (check.kind === 'revoked') return refuse(401, 'agent_credential_revoked');
    if (personOnly(method, pathname)) return refuse(403, 'agent_credential_not_allowed');
    if (identity.scope === 'read' && method !== 'GET' && method !== 'HEAD') {
      return refuse(403, 'agent_credential_read_only');
    }
    agentOfRequest.set(req, identity);
    res.once('close', () =>
      auditAgentRequest(identity, method, pathname, res.statusCode, res.statusCode < 400 ? 'succeeded' : 'failed'),
    );
    return 'admitted';
  };

  const exchangeAgentBrowserSession = (res: ServerResponse, bearer: string | null): void => {
    const pathname = AGENT_BROWSER_SESSION_PATH;
    if (!bearer?.startsWith(AGENT_CREDENTIAL_PREFIX)) {
      sendJson(res, 401, { error: 'agent_credential_required' });
      return;
    }
    if (!agentCredentialsEnabled) {
      sendJson(res, 403, { error: 'agent_credentials_disabled' });
      return;
    }
    let check: AgentCredentialCheck;
    try {
      check = verifyAgentCredential(bearer);
    } catch (err) {
      log.warn('Agent credential file could not be read', { err });
      sendJson(res, 503, { error: 'agent_credentials_unavailable' });
      return;
    }
    if (check.kind === 'unknown') {
      sendJson(res, 401, { error: 'invalid_agent_credential' });
      return;
    }
    if (check.kind === 'revoked') {
      auditAgentRequest(check.identity, 'POST', pathname, 401, 'rejected');
      sendJson(res, 401, { error: 'agent_credential_revoked' });
      return;
    }
    const identity = check.identity;
    const session = browserSessions!.issue(bearer, identity);
    res.setHeader(
      'set-cookie',
      serializeAgentBrowserSessionCookie(
        agentBrowserSessionCookieName(boundPort),
        session.token,
        browserSessions!.ttlSeconds,
      ),
    );
    auditAgentRequest(identity, 'POST', pathname, 200, 'succeeded');
    sendJson(res, 200, {
      actorId: identity.actorId,
      scope: identity.scope,
      expiresAt: new Date(session.expiresAt).toISOString(),
      cookie: agentBrowserSessionCookieName(boundPort),
    });
  };

  const admitBrowserSession = (
    req: IncomingMessage,
    res: ServerResponse,
    requestUrl: URL,
  ): 'admitted' | 'rejected' | 'none' => {
    const token = parseCookies(req.headers.cookie)[agentBrowserSessionCookieName(boundPort)];
    if (!token || !browserSessions) return 'none';
    let lookup: ReturnType<typeof browserSessions.lookup>;
    try {
      lookup = browserSessions.lookup(token);
    } catch (err) {
      log.warn('Agent credential file could not be read', { err });
      sendJson(res, 503, { error: 'agent_credentials_unavailable' });
      return 'rejected';
    }
    if (lookup.kind === 'unknown') return 'none';
    const method = req.method ?? 'GET';
    const pathname = requestUrl.pathname;
    const identity = lookup.identity;
    const refuse = (status: number, error: string): 'rejected' => {
      auditAgentRequest(identity, method, pathname, status, 'rejected', 'browser-session');
      sendJson(res, status, { error });
      return 'rejected';
    };
    if (lookup.kind === 'revoked') return refuse(401, 'agent_credential_revoked');
    if (personOnly(method, pathname)) return refuse(403, 'agent_credential_not_allowed');
    const read = method === 'GET' || method === 'HEAD';
    if (!read) {
      const origin = req.headers.origin;
      if (
        typeof req.headers[PANEL_REQUEST_HEADER] !== 'string' ||
        (origin !== undefined && origin !== `http://${req.headers.host}`)
      ) {
        return refuse(403, 'cross_site_request_refused');
      }
      if (identity.scope === 'read') return refuse(403, 'agent_credential_read_only');
    }
    agentOfRequest.set(req, identity);
    res.once('close', () =>
      auditAgentRequest(
        identity,
        method,
        pathname,
        res.statusCode,
        res.statusCode < 400 ? 'succeeded' : 'failed',
        'browser-session',
      ),
    );
    return 'admitted';
  };

  const rejectByLocalCredentialGate = (
    req: IncomingMessage,
    res: ServerResponse,
    requestUrl: URL,
    bearerValue: string | null,
    admitBearer: () => 'admitted' | 'rejected' | 'none',
  ): boolean => {
    if (!isLoopbackHostAllowed(req.headers.host ?? '', boundPort)) {
      sendJson(res, 403, knownErrorBody('host_not_allowed', 'auth_host_not_allowed'));
      return true;
    }
    const method = req.method ?? 'GET';
    const { pathname, search } = requestUrl;
    if (pathname === AGENT_BROWSER_SESSION_PATH) {
      if (method !== 'POST') send(res, 405, 'method not allowed', 'text/plain; charset=utf-8');
      else exchangeAgentBrowserSession(res, bearerValue);
      return true;
    }
    const bearer = admitBearer();
    if (bearer === 'rejected') return true;
    if (bearer === 'admitted') return false;
    const session = admitBrowserSession(req, res, requestUrl);
    if (session === 'rejected') return true;
    if (session === 'admitted') return false;
    const read = method === 'GET' || method === 'HEAD';
    if (read && (isRuntimeStaticFile(options.webDistDir, pathname) || extensionPublic(method, pathname))) return false;
    if (pathname.startsWith('/api/')) {
      sendJson(res, 401, { error: 'local_credential_required' });
    } else if (read && options.publicListener) {
      res.writeHead(302, {
        location: publicEntranceLocation(options.publicListener.origin, pathname, search),
        'cache-control': 'no-store',
      });
      res.end();
    } else {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(LOCAL_CREDENTIAL_REQUIRED_TEXT);
    }
    return true;
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse, entry: ListenerEntry): void =>
    instrumentRequest(req, res, { extensionPrefixes }, () => routeRequest(req, res, entry));

  const routeRequest = (req: IncomingMessage, res: ServerResponse, entry: ListenerEntry): void => {
    const requestUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    compressJsonResponses(req, res);

    const bearerValue = /^Bearer\s+(\S+)/i.exec(req.headers.authorization ?? '')?.[1] ?? null;
    const machineTokenIssuer = bearerValue
      ? (options.extensionRoutes ?? []).find(
          (route) => route.machineToken && bearerValue.startsWith(route.machineToken.prefix),
        )
      : undefined;
    if (machineTokenIssuer && !machineTokenIssuer.machineToken!.allows(req.method ?? 'GET', requestUrl.pathname)) {
      sendJson(res, 403, { error: 'machine_token_not_allowed' });
      return;
    }

    if (entry.kind === 'public') {
      if (rejectByPublicGate(req, res, entry.origin, publicRejections!)) return;
      if (
        applyPublicAccessGate(req, res, requestUrl, {
          gateway: publicAccess!.gateway,
          passkeyRoutes: publicPasskeyRoutes!,
          rejections: publicRejections!,
          extensionDenied: (method, pathname) =>
            pathname === PUBLIC_ACCESS_PATH || extensionPublicDenied(method, pathname),
          extensionPublic,
        }) === 'handled'
      ) {
        return;
      }
    } else {
      const admitBearer = (): 'admitted' | 'rejected' | 'none' => {
        if (!bearerValue) return 'none';
        if (machineTokenIssuer) return 'admitted';
        if (bearerValue.startsWith(AGENT_CREDENTIAL_PREFIX))
          return admitAgentCredential(req, res, requestUrl, bearerValue);
        return 'none';
      };
      if (
        credentialsOnly
          ? rejectByLocalCredentialGate(req, res, requestUrl, bearerValue, admitBearer)
          : rejectByLoopbackGate(req, res, requestUrl, boundPort, loopbackToken, extensionTokenExempt, admitBearer)
      ) {
        return;
      }
      if (
        handleTrustedLocalAuthRoute(req, res, requestUrl.pathname, agentOfRequest.get(req)?.actorId ?? 'local-operator')
      )
        return;
    }

    if (
      handlePasskeyManagementRoute(req, res, requestUrl.pathname, {
        passkeys: publicAccess?.passkeys ?? null,
        actorId: () => requestActorId(req, entry),
        readJsonBody,
        context: () => (entry.kind === 'public' ? { clientIp: publicClientIp(req) } : {}),
        hasRecentAuth: () =>
          entry.kind === 'public' && (publicAccess?.gateway.hasRecentAuth({ cookie: req.headers.cookie }) ?? false),
        publicEntry: entry.kind === 'public',
      })
    ) {
      return;
    }
    if (
      handleFallbackManagementRoute(req, res, requestUrl.pathname, {
        fallbacks: publicAccess?.fallbacks ?? null,
        actorId: () => requestActorId(req, entry),
        readJsonBody,
        context: () => (entry.kind === 'public' ? { clientIp: publicClientIp(req) } : {}),
        hasRecentAuth: () =>
          entry.kind === 'public' && (publicAccess?.gateway.hasRecentAuth({ cookie: req.headers.cookie }) ?? false),
      })
    ) {
      return;
    }

    if (req.method === 'POST' && requestUrl.pathname.startsWith('/__test/')) {
      if (!testRoutes || !isTestRoutesEnabled()) {
        send(res, 404, 'not found', 'text/plain; charset=utf-8');
        return;
      }
      void (async () => {
        try {
          if (requestUrl.pathname === '/__test/inject-event') {
            const body = await readJsonBody(req);
            const result = await testRoutes.injectEvent(body as Parameters<typeof testRoutes.injectEvent>[0]);
            sendJson(res, 200, result);
          } else if (requestUrl.pathname === '/__test/clear-events') {
            const result = await testRoutes.clearEvents();
            sendJson(res, 200, result);
          } else if (requestUrl.pathname === '/__test/seed-group') {
            const body = await readJsonBody(req);
            sendJson(res, 200, testRoutes.seedGroup(body as Parameters<typeof testRoutes.seedGroup>[0]));
          } else if (requestUrl.pathname === '/__test/seed-long-session') {
            const body = await readJsonBody(req);
            sendJson(res, 200, testRoutes.seedLongSession(body as Parameters<typeof testRoutes.seedLongSession>[0]));
          } else {
            send(res, 404, 'not found', 'text/plain; charset=utf-8');
            return;
          }
          invalidateSnapshotCache();
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
      })();
      return;
    }

    const extensionRoute = options.extensionRoutes?.find(
      (route) =>
        requestUrl.pathname.startsWith(route.pathPrefix) &&
        (route.matches?.(req.method ?? 'GET', requestUrl.pathname) ?? true),
    );
    if (extensionRoute) {
      void (async () => {
        try {
          const handled = await extensionRoute.handle(req.method ?? 'GET', requestUrl.pathname, req, res, {
            actorId: requestActorId(req, entry),
            recordAudit: options.runtimeBoardWrite?.recordAudit ?? recordAuditEvent,
            listener: entry.kind,
            loopbackToken: entry.kind === 'local' ? pageLoopbackToken : null,
            websiteSession: requestWebsiteSession(req, entry),
            bearer: /^Bearer\s+\S/i.test(req.headers.authorization ?? '') || agentOfRequest.has(req),
          });
          if (!handled) send(res, 404, 'not found', 'text/plain; charset=utf-8');
        } catch (err) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      })();
      return;
    }

    const streamTopic = req.method === 'GET' ? matchRuntimeBoardStreamTopic(requestUrl.pathname) : null;
    if (streamTopic) {
      handleRuntimeBoardStreamRoute(streamTopic, res, realtimeHub);
      return;
    }

    if (req.method === 'POST' && requestUrl.pathname === PERF_BEACON_PATH) {
      void handlePerfBeacon(req, res, {
        limiter: beaconLimiter,
        clientKey: entry.kind === 'public' ? `public:${publicClientIp(req)}` : 'local',
        extensionPrefixes: extensionPrefixes(),
      }).catch((err) => {
        log.warn('Runtime board timing beacon failed', { err });
        if (!res.headersSent) sendJson(res, 500, { error: 'beacon failed' });
      });
      return;
    }

    const isRuntimeBoardWrite =
      requestUrl.pathname.startsWith('/api/runtime-board/') &&
      (req.method === 'POST' ||
        (req.method === 'GET' &&
          (requestUrl.pathname === '/api/runtime-board/backup/status' ||
            requestUrl.pathname === '/api/runtime-board/spawn-pause' ||
            requestUrl.pathname === PUBLIC_ACCESS_PATH)));
    if (isRuntimeBoardWrite) {
      void (async () => {
        let body: Record<string, unknown> = {};
        if (req.method === 'POST') {
          try {
            const parsed = await readJsonBody(req);
            if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
          } catch {}
        }
        const actorId = requestActorId(req, entry);
        try {
          const result = await writeRouter.handle({
            method: req.method ?? 'GET',
            pathname: requestUrl.pathname,
            body,
            entry: entry.kind,
            actorId,
          });
          if (result) sendJson(res, result.status, result.body);
          else send(res, 404, 'not found', 'text/plain; charset=utf-8');
        } catch (err) {
          log.warn('Runtime board write request failed', { err });
          sendJson(res, 500, productErrorBody(err));
        }
      })();
      return;
    }

    if (req.method !== 'GET') {
      send(res, 405, 'method not allowed', 'text/plain; charset=utf-8');
      return;
    }

    const route = matchRuntimeBoardRoute(requestUrl.pathname);
    if (route) {
      try {
        switch (route.kind) {
          case 'modules':
            sendJson(res, 200, panelModules);
            return;
          case 'api-index':
            sendJson(res, 200, panelApiIndex());
            return;
          case 'snapshot': {
            const { body, etag } = queryRuntimeBoardSnapshotBody(requestUrl.searchParams);
            if (ifNoneMatchHits(req.headers['if-none-match'], etag)) {
              res.writeHead(304, {
                etag: entityTagForRequest(req, etag, Buffer.byteLength(body)),
                'cache-control': 'no-cache',
              });
              res.end();
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache', etag });
            res.end(body);
            return;
          }
          case 'now':
            sendJson(res, 200, getRuntimeNowSnapshot());
            return;
          case 'events':
            sendJson(res, 200, queryRuntimeBoardEvents(requestUrl.searchParams));
            return;
          case 'issues':
            sendJson(res, 200, queryRuntimeBoardIssues(requestUrl.searchParams));
            return;
          case 'issue-detail': {
            const issue = queryRuntimeBoardIssueForLink(route.issueKey);
            sendJson(res, issue ? 200 : 404, issue ?? { error: 'problem not found' });
            return;
          }
          case 'event-chain':
            sendJson(res, 200, queryRuntimeBoardEventChain(route.eventId));
            return;
          case 'session-drawer':
            sendJson(res, 200, queryRuntimeBoardSessionDrawer(route.sessionId));
            return;
          case 'session-conversation':
            sendJson(
              res,
              200,
              querySessionConversation(route.sessionId, requestUrl.searchParams, {
                sessionEvidenceReaders: options.sessionEvidenceReaders,
              }),
            );
            return;
          case 'session-transcript':
            sendJson(res, 200, querySessionTranscript(route.sessionId, requestUrl.searchParams));
            return;
          case 'session-turns':
            sendJson(
              res,
              200,
              querySessionTurns(route.sessionId, requestUrl.searchParams, {
                sessionEvidenceReaders: options.sessionEvidenceReaders,
              }),
            );
            return;
          case 'session-logs':
            sendJson(res, 200, querySessionLogs(route.sessionId, requestUrl.searchParams));
            return;
          case 'session-attachment': {
            const attachment = resolveSessionAttachment(route.sessionId, route.area, route.messageId, route.name);
            if (!attachment.ok) {
              send(res, attachment.status, 'not found', 'text/plain; charset=utf-8');
              return;
            }
            res.writeHead(200, attachment.headers);
            streamAttachment(res, attachment.fd);
            return;
          }
          case 'session-usage':
            sendJson(
              res,
              200,
              queryUsageSessionTurns(route.sessionId, parseSessionUsageQuery(requestUrl.searchParams)),
            );
            return;
          case 'usage-series':
            sendJson(res, 200, queryUsageSeries(parseUsageSeriesQuery(requestUrl.searchParams)));
            return;
          case 'usage-summary':
            sendJson(res, 200, queryUsageSummary({ nowMs: Date.now() }));
            return;
          case 'perf-summary': {
            const raw = requestUrl.searchParams.get('minutes');
            const minutes = raw === null ? 60 : Number(raw);
            if (!Number.isInteger(minutes) || minutes < 1)
              throw new InvalidQueryError('minutes must be a positive integer');
            sendJson(res, 200, summarizePerf(minutes));
            return;
          }
          case 'task-series':
            sendJson(res, 200, queryRuntimeBoardTaskSeries(requestUrl.searchParams));
            return;
          case 'agent-runs':
            try {
              sendJson(res, 200, queryAgentRuns(route.agentGroupId, requestUrl.searchParams));
            } catch (err) {
              if (!(err instanceof AgentRunsGroupNotFoundError)) throw err;
              sendJson(res, 404, { error: 'group not found' });
            }
            return;
          case 'deployments':
            serveDeployments(options.deploymentsRoot ?? process.cwd(), requestUrl, res);
            return;
          case 'viewpoints':
            {
              const offset = Number.parseInt(requestUrl.searchParams.get('offset') ?? '', 10);
              const limit = Number.parseInt(requestUrl.searchParams.get('limit') ?? '', 10);
              try {
                sendJson(
                  res,
                  200,
                  queryViewpoints({
                    offset: Number.isFinite(offset) ? offset : 0,
                    limit: Number.isFinite(limit) ? limit : undefined,
                  }),
                );
              } catch (err) {
                sendJson(
                  res,
                  500,
                  knownErrorBody(err instanceof Error ? err.message : String(err), 'tools_viewpoints_read_failed'),
                );
              }
            }
            return;
          case 'group-configs':
            {
              const { groups, outlets } = queryGroupConfigs();
              sendJson(res, 200, { groups: groups.map(redactGroupConfigView), outlets });
            }
            return;
          case 'group-config': {
            const view = queryGroupConfig(route.agentGroupId);
            if (!view) {
              sendJson(res, 404, { error: 'group not found' });
              return;
            }
            sendJson(res, 200, redactGroupConfigView(view));
            return;
          }
          case 'handbook-list':
            sendJson(res, 200, listHandbookCatalog());
            return;
          case 'handbook-document': {
            const chapter = readHandbookDocument(route.collection, route.slug);
            if (!chapter) {
              sendJson(res, 404, knownErrorBody('handbook document not found', 'handbook_not_found'));
              return;
            }
            sendJson(res, 200, chapter);
            return;
          }
          case 'handbook-document-versions':
          case 'handbook-document-diff':
            void serveHandbookGitRoute(route, requestUrl, res);
            return;
          case 'handbook-chapter': {
            const chapter = readHandbookChapter(route.slug);
            if (!chapter) {
              sendJson(res, 404, knownErrorBody('handbook chapter not found', 'handbook_not_found'));
              return;
            }
            sendJson(res, 200, chapter);
            return;
          }
          case 'handbook-versions':
          case 'handbook-diff':
            void serveHandbookGitRoute(route, requestUrl, res);
            return;
          case 'groups-list':
            sendJson(
              res,
              200,
              queryGroupsList({ includeArchived: requestUrl.searchParams.get('includeArchived') === '1' }),
            );
            return;
        }
      } catch (err) {
        if (route.kind.startsWith('handbook')) {
          sendJson(res, 500, knownErrorBody(err instanceof Error ? err.message : String(err), 'handbook_read_failed'));
          return;
        }
        if (route.kind === 'usage-series' || route.kind === 'usage-summary') {
          const code =
            err instanceof UsageSeriesQueryError
              ? err.failure.code
              : route.kind === 'usage-series'
                ? 'usage_series_read_failed'
                : 'usage_summary_read_failed';
          sendJson(
            res,
            err instanceof InvalidQueryError ? 400 : 500,
            knownErrorBody(err instanceof Error ? err.message : String(err), code),
          );
          return;
        }
        if (route.kind.startsWith('session-')) {
          const code =
            err instanceof InvalidQueryError
              ? 'session_query_invalid'
              : route.kind === 'session-transcript'
                ? 'session_trace_read_failed'
                : route.kind === 'session-logs'
                  ? 'session_logs_read_failed'
                  : route.kind === 'session-conversation' || route.kind === 'session-turns'
                    ? 'session_conversation_read_failed'
                    : 'session_read_failed';
          sendJson(
            res,
            err instanceof InvalidQueryError ? 400 : 500,
            knownErrorBody(err instanceof Error ? err.message : String(err), code),
          );
          return;
        }
        if (err instanceof InvalidQueryError) {
          sendJson(res, 400, { error: err.message });
          return;
        }
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }

    if (requestUrl.pathname.startsWith('/api/runtime-board/')) {
      send(res, 404, 'not found', 'text/plain; charset=utf-8');
      return;
    }

    if (requestUrl.pathname === '/runtime' || requestUrl.pathname.startsWith('/runtime/')) {
      serveRuntimeApp(
        req,
        res,
        options.webDistDir,
        requestUrl.pathname,
        entry.kind === 'local' ? pageLoopbackToken : null,
      );
      return;
    }

    const redirectPath = runtimeSpaRedirectPath(requestUrl.pathname, requestUrl.search);
    if (redirectPath) {
      res.writeHead(302, {
        location: redirectPath,
        'cache-control': 'no-cache',
      });
      res.end();
      return;
    }

    send(res, 404, 'not found', 'text/plain; charset=utf-8');
  };

  const attachUpgrades = (target: http.Server, entry: ListenerEntry) => {
    target.on('upgrade', (req, socket: Duplex, head) => {
      const refuse = (status: number) => socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`);
      try {
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        const route = options.extensionRoutes?.find((r) => pathname.startsWith(r.pathPrefix));
        if (!route?.upgrade || req.method !== 'GET') {
          refuse(404);
          return;
        }
        const publicEntry = entry.kind === 'public';
        if (!publicEntry && credentialsOnly) {
          refuse(401);
          return;
        }
        const origin = publicEntry ? entry.origin.origin : `http://${req.headers.host}`;
        if (req.headers.origin !== origin) {
          refuse(403);
          return;
        }
        const allowed = () =>
          publicEntry
            ? req.headers.host === entry.origin.host &&
              !extensionPublicDenied('GET', pathname) &&
              !!publicAccess?.gateway.sessionInfo({ cookie: req.headers.cookie }).authenticated
            : ['127.0.0.1', 'localhost', '[::1]'].some((host) => req.headers.host === `${host}:${boundPort}`) &&
              extensionTokenExempt('GET', pathname);
        if (!allowed()) {
          refuse(401);
          return;
        }
        route.upgrade(
          req,
          socket,
          head,
          {
            actorId: requestActorId(req, entry),
            listener: entry.kind,
            loopbackToken: publicEntry ? null : pageLoopbackToken,
            recordAudit: options.runtimeBoardWrite?.recordAudit ?? recordAuditEvent,
            websiteSession: requestWebsiteSession(req, entry),
          },
          allowed,
        );
      } catch {
        refuse(403);
      }
    });
  };
  const server = http.createServer((req, res) => handleRequest(req, res, { kind: 'local' }));
  attachUpgrades(server, { kind: 'local' });
  boundPort = await listenWithHandlers(server, options.port, options.host);

  let publicServer: http.Server | null = null;
  let publicListenerUrl: string | undefined;
  if (options.publicListener) {
    const entry: ListenerEntry = { kind: 'public', origin: options.publicListener.origin };
    publicRejections = options.publicListener.rejections ?? createPublicRejectionLog();
    publicServer = http.createServer((req, res) => handleRequest(req, res, entry));
    attachUpgrades(publicServer, entry);
    try {
      const publicPort = await listenWithHandlers(publicServer, options.publicListener.port, '127.0.0.1');
      publicListenerUrl = `http://127.0.0.1:${publicPort}`;
    } catch (err) {
      publicRejections?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw err;
    }
  }

  const closeServer = (target: http.Server) =>
    new Promise<void>((resolve, reject) => {
      target.close((err) => (err ? reject(err) : resolve()));
    });

  const url = `http://${options.host}:${boundPort}`;
  const hostBrowserCookie = hostBrowserSession
    ? { name: agentBrowserSessionCookieName(boundPort), value: hostBrowserSession, url }
    : undefined;
  if (hostBrowserCookie) setRendererSiteCookie(hostBrowserCookie);
  return {
    url,
    publicListenerUrl,
    localBrowserAuth,
    ...(hostBrowserCookie ? { hostBrowserCookie } : {}),
    close: async () => {
      if (hostBrowserCookie) clearRendererSiteCookie(hostBrowserCookie);
      for (const route of options.extensionRoutes ?? []) route.closeStreams?.();
      await Promise.all([closeServer(server), ...(publicServer ? [closeServer(publicServer)] : [])]);
      publicRejections?.close();
    },
  };
}

function listenWithHandlers(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      server.on('error', (err) => {
        log.error('runtime-board server post-listen error', {
          err: err instanceof Error ? err.message : String(err),
          code: (err as NodeJS.ErrnoException).code,
        });
      });
      server.on('clientError', (err, socket) => {
        log.warn('runtime-board clientError', { err: err instanceof Error ? err.message : String(err) });
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        else socket.destroy();
      });
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : port);
    });
  });
}
