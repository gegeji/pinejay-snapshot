import type { BoardRoute } from '../../shared/contracts/host-service.js';
import { idsMergedInto } from './db/linked-entities.js';

export const WIKI_TOPICS_PREFIX = '/api/chronicle/wiki-topics/';

export interface WikiTopicRow {
  readonly pageId: string;
  readonly title: string;
  readonly note: string;
  readonly updatedAt: string;
}

export function chronicleWikiTopicsRoute(deps: {
  topics: () => ((ids: readonly number[]) => readonly WikiTopicRow[]) | null;
  mergedInto?: (entityId: number) => number[];
}): BoardRoute {
  return {
    name: 'chronicle wiki topics',
    pathPrefix: WIKI_TOPICS_PREFIX,
    endpoints: [
      {
        method: 'GET',
        path: '/api/chronicle/wiki-topics/:entityId',
        access: 'read',
        purpose: 'Wiki topic pages that name an entity; empty while the wiki is disabled.',
        response: '{ok, payload: {topics: WikiTopicRow[]}} (extensions/chronicle/wiki-topics-route.ts)',
      },
    ],
    matches: (method) => method === 'GET',
    async handle(_method, pathname, _req, res) {
      const tail = pathname.slice(WIKI_TOPICS_PREFIX.length).replace(/\/$/, '');
      const id = /^\d{1,15}$/.test(tail) ? Number(tail) : null;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (id === null || id <= 0) {
        send(400, { ok: false, error: 'invalid id' });
        return true;
      }
      const lookup = deps.topics();
      const topics = lookup
        ? lookup((deps.mergedInto ?? idsMergedInto)(id)).map((topic) => ({
            pageId: topic.pageId,
            title: topic.title,
            note: topic.note,
            updatedAt: topic.updatedAt,
          }))
        : [];
      send(200, { ok: true, payload: { topics } });
      return true;
    },
  };
}
