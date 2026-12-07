import path from 'node:path';
import type http from 'node:http';

import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import type { ContainerServiceIdentity } from '../../shared/contracts/host-service.js';
import { getDb } from '../../shared/db/connection.js';
import { hasRejectedMapboxToken, resolveMapboxPublicToken } from '../geo/mapbox-token.js';
import { log } from '../../shared/log.js';
import type { BoardEndpoint } from '../../shared/contracts/shared/board-endpoints.js';
import { newId } from '../../shared/contracts/shared/ids.js';
import { renderWidgetAttachment } from './attachment.js';
import { IFRAME_MAX_WIDTH, STALE_DRAFT_SWEEP_INTERVAL_MS, WIDGET_VIEWPORT_WIDTH } from './constants.js';
import {
  createWidgetRequestHandler,
  startWidgetServer,
  type StartWidgetServerOptions,
  type WidgetServer,
} from './http-server.js';
import { materializeWidgetFonts, WIDGET_FONT_ASSET_PREFIX } from './font-library.js';
import { isWidgetJavascriptAsset } from './widget-assets.js';
import { createWidgetPrompts } from './prompts.js';
import { widgetGalleryBoardRoute } from './gallery-board-route.js';
import { bindWidgetChangeSignal, widgetService } from './service.js';
import { modelRouteOf, type ModelIdentity } from './reviewer.js';
import { CODEX_OAUTH_OUTLET } from '../../shared/providers/codex-home.js';

const BOARD_PREFIXES = ['/widget/', '/api/widgets', '/api/map-sources/', '/assets/'] as const;

const WIDGET_ENDPOINTS: readonly BoardEndpoint[] = [
  {
    method: 'GET',
    path: '/widget/:widgetId',
    access: 'read',
    purpose: 'Viewer page of a widget (HTML).',
    request: 'mode, capture, stateSnapshot, theme, publication',
    example: '/widget/widget_0123456789abcdef0123456789abcdef',
  },
  {
    method: 'GET',
    path: '/widget/style-sets/:set',
    access: 'read',
    purpose: 'Render page of a style set (HTML).',
    request: 'variant',
  },
  {
    method: 'GET',
    path: '/widget/style-sketches/:style',
    access: 'read',
    purpose: 'Render page of a design-case sketch (HTML).',
  },
  {
    method: 'GET',
    path: '/api/widgets',
    access: 'read',
    purpose: 'All widgets, for the admin.',
    request: 'limit, cursor, agentGroupId',
    response: '{widgets, nextCursor}',
    auth: 'Needs the dashboard secret as Bearer.',
  },
  {
    method: 'POST',
    path: '/api/widgets',
    access: 'write',
    purpose: 'Create a widget.',
    request: 'agentGroupId, html, title, description, sessionId, initialState, directionId',
    response: '201 {id, url, status, createdAt, htmlRevision}',
    auth: 'Container Bearer credential; the public listener answers 404.',
  },
  {
    method: 'PATCH',
    path: '/api/widgets/:widgetId',
    access: 'write',
    purpose: 'Stream an HTML update of a widget.',
    request: 'html, feedbackResponses',
    response: '{id, status, htmlRevision}',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef',
  },
  {
    method: 'GET',
    path: '/api/widgets/:image',
    access: 'read',
    purpose: 'Published PNG of a widget; the segment is <widgetId>.png.',
    request: 'publication',
    response: 'PNG',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef.png',
  },
  {
    method: 'GET',
    path: '/api/widgets/:widgetId/html',
    access: 'read',
    purpose: 'Viewer poll: the widget HTML and its review context.',
    request: 'capture, stateSnapshot, publication, include=visualContract',
    response: '{html, isStreaming, theme, description, ...}',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/html',
  },
  {
    method: 'GET',
    path: '/api/widgets/:widgetId/state',
    access: 'read',
    purpose: 'Widget state.',
    request: 'stateSnapshot, publication',
    response: '{state, version}',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/state',
  },
  {
    method: 'PUT',
    path: '/api/widgets/:widgetId/state',
    access: 'write',
    purpose: 'Save widget state and push it to viewers.',
    request: 'state, version',
    response: '{version}',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/state',
  },
  {
    method: 'GET',
    path: '/api/widgets/:widgetId/state-stream',
    access: 'read',
    purpose: 'State pushes of a widget.',
    response: 'SSE {state, version}',
    stream: 'sse',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/state-stream',
  },
  {
    method: 'GET',
    path: '/api/widgets/:widgetId/prompt-status',
    access: 'read',
    purpose: 'Agent activity for the widget.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/prompt-status',
  },
  {
    method: 'POST',
    path: '/api/widgets/:widgetId/send-prompt',
    access: 'write',
    purpose: 'Send a prompt to the session that owns the widget.',
    request: 'text',
    response: '202 {accepted, routed, status}; 409 AGENT_BUSY',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/send-prompt',
  },
  {
    method: 'POST',
    path: '/api/widgets/:widgetId/finalize',
    access: 'write',
    purpose: 'Publish a widget.',
    request: 'html, declinedAdvice',
    response: '{id, status, htmlRevision, didFinalize, attachmentOwner, publication}',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/finalize',
  },
  {
    method: 'POST',
    path: '/api/widgets/:widgetId/review-screenshot',
    access: 'write',
    purpose: 'Take a fresh review screenshot.',
    request: 'reviewKind, theme, view',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/review-screenshot',
  },
  {
    method: 'POST',
    path: '/api/widgets/:widgetId/review-requests',
    access: 'write',
    purpose: 'Start a Host review of a widget.',
    request: 'reviewKind, reviewViews',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/review-requests',
  },
  {
    method: 'GET',
    path: '/api/widgets/:widgetId/review-requests/:reviewId',
    access: 'read',
    purpose: 'Progress of a widget review.',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example:
      '/api/widgets/widget_0123456789abcdef0123456789abcdef/review-requests/review_0123456789abcdef0123456789abcdef',
  },
  {
    method: 'POST',
    path: '/api/widgets/:widgetId/visual-review',
    access: 'write',
    purpose: 'Retired; answers 403 REVIEW_VERDICT_HOST_ONLY.',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/visual-review',
  },
  {
    method: 'POST',
    path: '/api/widgets/:widgetId/verify-map-routes',
    access: 'write',
    purpose: 'Check the routes a map widget claims.',
    request: 'claims',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/verify-map-routes',
  },
  {
    method: 'POST',
    path: '/api/widgets/:widgetId/verify-map-markers',
    access: 'write',
    purpose: 'Check the markers a map widget claims.',
    request: 'claims',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/widget_0123456789abcdef0123456789abcdef/verify-map-markers',
  },
  {
    method: 'POST',
    path: '/api/widgets/directions',
    access: 'write',
    purpose: 'Draw a style set for a widget.',
    request: 'agentGroupId, seed, topic, category, skeleton',
    auth: 'Container Bearer credential; the public listener answers 404.',
  },
  {
    method: 'GET',
    path: '/api/widgets/directions/:styleId',
    access: 'read',
    purpose: 'Poll a style draw.',
    request: 'agentGroupId',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/directions/style_0123456789abcdef0123456789abcdef',
  },
  {
    method: 'POST',
    path: '/api/widgets/directions/:styleId/design-case',
    access: 'write',
    purpose: 'Submit a design case for a style draw.',
    request: 'agentGroupId and the case',
    response: '202',
    auth: 'Container Bearer credential; the public listener answers 404.',
    example: '/api/widgets/directions/style_0123456789abcdef0123456789abcdef/design-case',
  },
  {
    method: 'GET',
    path: '/api/widgets/style-sets/:set/sample',
    access: 'read',
    purpose: 'Sample HTML of a style set.',
    request: 'variant',
    response: '{html, isStreaming}',
  },
  {
    method: 'GET',
    path: '/api/widgets/style-sketches/:style',
    access: 'read',
    purpose: 'Sketch HTML of a design case.',
    response: '{html, isStreaming}',
  },
  {
    method: 'POST',
    path: '/api/map-sources/osm-route',
    access: 'write',
    purpose: 'Resolve the geometry of an OpenStreetMap relation.',
    request: 'sourceId, simplifyToleranceM',
    auth: 'Container Bearer credential; the public listener answers 404.',
  },
  {
    method: 'GET',
    path: '/assets/fonts/*',
    access: 'read',
    purpose: 'Font files widgets load; public and immutable.',
    example: '/assets/fonts/inter/1/inter.woff2',
  },
  {
    method: 'GET',
    path: '/assets/*',
    access: 'read',
    purpose: 'Pinned scripts the widget viewer loads (morphdom, MathJax and its fonts).',
    example: '/assets/morphdom/morphdom-umd.min.js',
  },
];

const LOOPBACK_TOKEN_HEADER = 'x-nanoclaw-loopback-token';

const WIDGET_ID = 'widget_[0-9a-f]{32}';

export function isWidgetBrowserCapabilityRead(method: string, pathname: string): boolean {
  if (method !== 'GET') return false;
  return new RegExp(`^/api/widgets/${WIDGET_ID}(/state-stream|\\.png)$`).test(pathname);
}

export function isAgentOnlyWidgetWrite(method: string, pathname: string): boolean {
  if (
    method === 'POST' &&
    (pathname === '/api/widgets' || pathname === '/api/widgets/directions' || pathname === '/api/map-sources/osm-route')
  )
    return true;
  if (method === 'POST' && /^\/api\/widgets\/directions\/style_[0-9a-f]{32}\/design-case$/.test(pathname)) return true;
  if (method === 'GET' && /^\/api\/widgets\/directions\/style_[0-9a-f]{32}$/.test(pathname)) return true;
  if (method === 'PATCH' && new RegExp(`^/api/widgets/${WIDGET_ID}$`).test(pathname)) return true;
  if (method === 'GET' && new RegExp(`^/api/widgets/${WIDGET_ID}/review-requests/review_[0-9a-f]{32}$`).test(pathname))
    return true;
  return (
    method === 'POST' &&
    new RegExp(
      `^/api/widgets/${WIDGET_ID}/(finalize|review-screenshot|review-requests|visual-review|verify-map-routes|verify-map-markers)$`,
    ).test(pathname)
  );
}

export function isPublicWidgetAsset(method: string, pathname: string): boolean {
  return method === 'GET' && (pathname.startsWith(WIDGET_FONT_ASSET_PREFIX) || isWidgetJavascriptAsset(pathname));
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function hostReviewerBaseUrl(bindHost: string | undefined, port: number, outlet: string): string {
  const host = !bindHost || bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}/${outlet}`;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  return Math.max(1, parseInt(raw || String(fallback), 10) || fallback);
}

function bearerOf(authorization: string | undefined): string | undefined {
  return /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
}

export const widgetHostExtension = defineHostExtension({
  id: 'widget',
  capabilities: ['agent', 'sessions', 'board', 'render'],
  setup(api) {
    const { bindHost: boardHost, port: boardPort } = api.install.runtimeBoard;
    const boardEnabled =
      (api.settings.get('NANOCLAW_RUNTIME_BOARD', { source: 'process' }) ??
        api.settings.get('NANOCLAW_RUNTIME_BOARD')) !== '0';
    const credentialProxyPort = positiveInt(api.settings.get('CREDENTIAL_PROXY_PORT'), 3001);
    const credentialProxyBindHost = api.settings.get('CREDENTIAL_PROXY_BIND_HOST');
    let widget: WidgetServer | undefined;
    let resolveBearer: ((bearer: string) => ContainerServiceIdentity | null) | undefined;
    let publicBaseUrl: string | undefined;
    let lastMaintenanceAt = Number.NEGATIVE_INFINITY;

    const markWidgetsDirty = () => {
      try {
        api.board.markDirty('widgets');
      } catch (err) {
        log.warn('Widget gallery refresh signal failed', { err: (err as Error).message });
      }
    };
    bindWidgetChangeSignal(markWidgetsDirty);
    const hasLiveBearer = (authorization: string | undefined): boolean => {
      const bearer = bearerOf(authorization);
      return !!bearer && !!resolveBearer?.(bearer);
    };
    const callerSession = (authorization: string | undefined): string | null => {
      const bearer = bearerOf(authorization);
      return (bearer && resolveBearer?.(bearer)?.sessionId) || null;
    };
    const reviewAuthor = (bearer: string | undefined): ModelIdentity | null => {
      const runtimeRoute = bearer ? resolveBearer?.(bearer)?.runtimeRoute : undefined;
      const route = runtimeRoute ? modelRouteOf(runtimeRoute) : null;
      return route && runtimeRoute ? { route, model: runtimeRoute.model } : null;
    };

    api.registerService<WidgetServer>({
      name: 'Widget server',
      phase: 'listen',
      failure: 'degrade',
      async start() {
        const setting = (key: string) => api.settings.get(key);
        publicBaseUrl = setting('WIDGET_PUBLIC_URL')?.replace(/\/+$/, '') || undefined;
        if (hasRejectedMapboxToken(setting)) {
          log.warn('Mapbox widget token ignored: browser rendering requires a public pk. token');
        }
        const fontRoot = path.join(api.install.storageRoots().stateRoot, 'widget-fonts');
        try {
          const { written } = await materializeWidgetFonts(fontRoot);
          if (written.length > 0) log.info('Widget font library versions written', { versions: written });
        } catch (error) {
          log.error('Widget font library materialization failed', { err: (error as Error).message });
        }
        const db = getDb();
        const prompts = createWidgetPrompts(db, {
          agent: api.agent,
          sessions: api.sessions,
          newMessageId: () => newId('msg'),
          now: () => new Date(),
        });
        const options: StartWidgetServerOptions = {
          host: boardHost,
          port: boardPort,
          db,
          dashboardSecret: setting('DASHBOARD_SECRET'),
          mapboxPublicToken: resolveMapboxPublicToken(setting),
          amapApiKey: setting('AMAP_API_KEY'),
          pngCacheDir: path.join(api.install.storageRoots().cacheRoot, 'widgets'),
          fontRoot,
          rasterizer: {
            rasterize: (url) =>
              api.render.rasterize(url, { viewportWidth: WIDGET_VIEWPORT_WIDTH, maxWidth: IFRAME_MAX_WIDTH }),
            shutdown: async () => undefined,
          },
          routeWidgetPrompt: (input) => prompts.route(input),
          getWidgetPromptStatus: (input) => prompts.status(input),
          writeAuth: hasLiveBearer,
          callerSession,
          reviewerBaseUrl: hostReviewerBaseUrl(credentialProxyBindHost, credentialProxyPort, 'claude-oauth'),
          codexReviewerBaseUrl: hostReviewerBaseUrl(credentialProxyBindHost, credentialProxyPort, CODEX_OAUTH_OUTLET),
          reviewerEnv: () => api.settings.processEnv(),
          reviewerEgressProxy: () => setting('NANOCLAW_AI_EGRESS_PROXY'),
          resolveReviewAuthor: reviewAuthor,
          onWidgetsChanged: markWidgetsDirty,
          viewerUrlBase: publicBaseUrl,
        };
        if (!boardEnabled) {
          widget = await startWidgetServer(options);
        } else {
          const boardUrl = `http://${boardHost}:${boardPort}`;
          widget = { url: boardUrl, ...createWidgetRequestHandler({ ...options, publicUrlBase: () => boardUrl }) };
        }
        log.info('Widget service started', { url: widget.url, sharedWithBoard: boardEnabled });
        return widget;
      },
      async stop(handle) {
        try {
          await handle.close();
        } finally {
          if (widget === handle) widget = undefined;
        }
      },
      probe: (handle) =>
        boardEnabled ? null : { name: 'widget', host: '127.0.0.1', port: Number(new URL(handle.url).port) },
    });

    api.registerContainerService({
      name: 'widgets',
      pathPrefix: '/widgets',
      urlEnv: 'NANOCLAW_HOST_WIDGET_URL',
      bearerEnv: 'NANOCLAW_WIDGET_WRITE_BEARER',
      createHandler({ resolveBearerIdentity }) {
        resolveBearer = resolveBearerIdentity;
        return (req, res) => {
          const bearer = bearerOf(req.headers.authorization);
          if (!bearer || !resolveBearerIdentity(bearer)) {
            sendJson(res, 401, { error: 'invalid_widget_bearer' });
            return;
          }
          if (!widget) {
            sendJson(res, 503, { error: 'widgets_not_ready' });
            return;
          }
          req.url = (req.url ?? '/').replace(/^\/widgets(?=\/|\?|$)/, '') || '/';
          void widget.handle(req, res);
        };
      },
    });

    for (const [index, pathPrefix] of BOARD_PREFIXES.entries()) {
      api.registerBoardRoute({
        name: `widget${pathPrefix}`,
        pathPrefix,
        endpoints: WIDGET_ENDPOINTS.filter((endpoint) => endpoint.path.startsWith(pathPrefix)),
        tokenExempt: isWidgetBrowserCapabilityRead,
        publicDenied: isAgentOnlyWidgetWrite,
        publicExempt: isPublicWidgetAsset,
        closeStreams: index === 0 ? () => widget?.closeStreams() : undefined,
        async handle(_method, _pathname, req, res, context) {
          if (context.loopbackToken) req.headers[LOOPBACK_TOKEN_HEADER] = context.loopbackToken;
          else delete req.headers[LOOPBACK_TOKEN_HEADER];
          if (!widget) {
            sendJson(res, 503, { error: 'widgets_not_ready' });
            return true;
          }
          await widget.handle(req, res);
          return true;
        },
      });
    }
    api.registerBoardRoute(widgetGalleryBoardRoute);
    api.registerBoardWriteBackends({ deleteWidget: (widgetId) => widgetService.softDelete(widgetId) });
    api.registerBoardRoute({
      name: 'widget-gallery-redirect',
      pathPrefix: '/widgets',
      endpoints: [
        {
          method: 'GET',
          path: '/widgets',
          access: 'read',
          purpose: 'Old gallery address; redirects to /runtime/widgets.',
        },
      ],
      async handle(method, pathname, _req, res) {
        if (method !== 'GET' || pathname !== '/widgets') return false;
        res.writeHead(302, { location: '/runtime/widgets' });
        res.end();
        return true;
      },
    });

    api.registerChannelOutboundKind({
      kind: 'widget_attachment',
      skipChannelTypes: ['web'],
      async render(content) {
        if (!widget) throw new Error('widget final screenshot unavailable: Widget service is not running');
        return renderWidgetAttachment(content, {
          serviceUrl: widget.url,
          publicBaseUrl,
          readPng: widget.publishedPng,
        });
      },
    });

    api.registerSweepJob({
      name: 'widget-storage-maintenance',
      failureLabel: 'Host sweep: Widget storage maintenance failed',
      run({ now }) {
        if (!widget) return;
        if (now.getTime() - lastMaintenanceAt < STALE_DRAFT_SWEEP_INTERVAL_MS) return;
        lastMaintenanceAt = now.getTime();
        return widget.maintain();
      },
    });
  },
});
