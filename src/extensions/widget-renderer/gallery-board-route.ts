import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { knownErrorBody, sendBoardJson } from '../../core/runtime-board/http-errors.js';
import { InvalidWidgetCursorError } from './db.js';
import { widgetService, type WidgetGalleryPage, type WidgetGalleryQuery } from './service.js';

const GALLERY_PATH = '/api/runtime-board/widgets';
const WIDGET_DETAIL_RE = /^\/api\/runtime-board\/widgets\/([^/]+)$/;

export function queryRuntimeBoardWidgets(input: WidgetGalleryQuery = {}): WidgetGalleryPage {
  return widgetService.listGallery(input);
}

export function queryRuntimeBoardWidget(widgetId: string): ReturnType<typeof widgetService.getGalleryEntry> {
  return widgetService.getGalleryEntry(widgetId);
}

function detailId(pathname: string): string | null {
  const match = WIDGET_DETAIL_RE.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function readFailure(err: unknown): ReturnType<typeof knownErrorBody> {
  return knownErrorBody(err instanceof Error ? err.message : String(err), 'tools_widgets_read_failed');
}

export const widgetGalleryBoardRoute: BoardRoute = {
  name: 'widget gallery',
  pathPrefix: GALLERY_PATH,
  endpoints: [
    {
      method: 'GET',
      path: '/api/runtime-board/widgets',
      access: 'read',
      purpose: 'Widget gallery, newest first.',
      request: 'limit, cursor, agentGroupId, origin (host or agent)',
      response: 'WidgetGalleryPage (extensions/widget-renderer/service.ts)',
    },
    {
      method: 'GET',
      path: '/api/runtime-board/widgets/:widgetId',
      access: 'read',
      purpose: 'One gallery widget.',
      response: '{widget: WidgetGalleryEntry}; 410 when deleted',
    },
  ],
  matches: (method, pathname) => method === 'GET' && (pathname === GALLERY_PATH || detailId(pathname) !== null),
  async handle(_method, pathname, req, res) {
    if (pathname === GALLERY_PATH) {
      const sp = new URL(req.url ?? pathname, 'http://board').searchParams;
      const limitRaw = Number.parseInt(sp.get('limit') ?? '', 10);
      try {
        sendBoardJson(
          res,
          200,
          queryRuntimeBoardWidgets({
            limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
            cursor: sp.get('cursor') || null,
            agentGroupId: sp.get('agentGroupId') ?? undefined,
            origin: sp.get('origin') === 'host' ? 'host' : 'agent',
          }),
        );
      } catch (err) {
        if (err instanceof InvalidWidgetCursorError) sendBoardJson(res, 400, { error: 'invalid_cursor' });
        else sendBoardJson(res, 500, readFailure(err));
      }
      return true;
    }
    const widgetId = detailId(pathname);
    if (widgetId === null) return false;
    try {
      const lookup = queryRuntimeBoardWidget(widgetId);
      if (lookup.state === 'found') sendBoardJson(res, 200, { widget: lookup.widget });
      else if (lookup.state === 'deleted') sendBoardJson(res, 410, { error: 'widget_deleted' });
      else sendBoardJson(res, 404, knownErrorBody('widget_not_found', 'tools_widget_not_found'));
    } catch (err) {
      sendBoardJson(res, 500, readFailure(err));
    }
    return true;
  },
};
