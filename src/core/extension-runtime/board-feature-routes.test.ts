import { describe, expect, it } from 'vitest';

import { chronicleReadBoardRoute } from '../../extensions/chronicle/panel/read-routes.js';
import { createDevelopmentBoardRoute } from '../../extensions/development/board-route.js';
import { courseBoardRoute } from '../../extensions/learning/course-board-route.js';
import { memoryActivityBoardRoute } from '../../extensions/nmem/memory-activity.js';
import { inspectionBoardRoute } from '../../extensions/problem-inspection/inspection-board-route.js';
import { widgetGalleryBoardRoute } from '../../extensions/widget-renderer/gallery-board-route.js';
import { createWordbankBoardRoute } from '../../extensions/word-daily/wordbank.js';

const claims = (route: { matches?: (method: string, pathname: string) => boolean }, path: string, method = 'GET') =>
  route.matches?.(method, path) ?? true;

describe('feature board routes', () => {
  it('development: reads, approval and condition decisions; malformed ids fall through', () => {
    const route = createDevelopmentBoardRoute({ accessToken: () => null });
    for (const path of ['', '/approvals', '/groups', '/KFT-60', '/KFT-60/sources/0']) {
      expect(claims(route, `/api/runtime-board/development${path}`)).toBe(true);
    }
    for (const path of ['/%ZZ', '/KFT-60/claim', '/KFT-60/sources/-1', '/KFT-60/sources/9007199254740992']) {
      expect(claims(route, `/api/runtime-board/development${path}`)).toBe(false);
    }
    expect(claims(route, '/api/runtime-board/development/KFT-60/approval', 'POST')).toBe(true);
    expect(claims(route, '/api/runtime-board/development/KFT-60/conditions/c1/waive', 'POST')).toBe(true);
    expect(claims(route, '/api/runtime-board/development/KFT-60', 'POST')).toBe(false);
  });

  it('widgets: the gallery list and one widget, never the write plane delete', () => {
    expect(claims(widgetGalleryBoardRoute, '/api/runtime-board/widgets')).toBe(true);
    expect(claims(widgetGalleryBoardRoute, '/api/runtime-board/widgets/a%20b')).toBe(true);
    expect(claims(widgetGalleryBoardRoute, '/api/runtime-board/widgets/widget_abc/delete', 'POST')).toBe(false);
    expect(claims(widgetGalleryBoardRoute, '/api/runtime-board/widgets/widget_abc/delete')).toBe(false);
    expect(claims(widgetGalleryBoardRoute, '/api/runtime-board/widgets/%E0%A4%A')).toBe(false);
  });

  it('courses: list, detail and nested section detail', () => {
    expect(claims(courseBoardRoute, '/api/runtime-board/courses')).toBe(true);
    expect(claims(courseBoardRoute, '/api/runtime-board/courses/course%20art')).toBe(true);
    expect(claims(courseBoardRoute, '/api/runtime-board/courses/course%20art/sections/lesson%2F1')).toBe(true);
    expect(claims(courseBoardRoute, '/api/runtime-board/courses/course/sections')).toBe(false);
    expect(claims(courseBoardRoute, '/api/runtime-board/courses/%')).toBe(false);
    expect(claims(courseBoardRoute, '/api/runtime-board/courses/course/sections/%')).toBe(false);
  });

  it('wordbank and memory activity: exact paths only', () => {
    const wordbank = createWordbankBoardRoute(() => '');
    expect(claims(wordbank, '/api/runtime-board/wordbank')).toBe(true);
    expect(claims(wordbank, '/api/runtime-board/wordbank', 'POST')).toBe(false);
    expect(claims(memoryActivityBoardRoute, '/api/runtime-board/memory-activity')).toBe(true);
    expect(claims(memoryActivityBoardRoute, '/api/runtime-board/memory-activity/feed_intel')).toBe(false);
  });

  it('inspection and chronicle reads leave their neighbours to the board and other routes', () => {
    expect(claims(inspectionBoardRoute, '/api/runtime-board/issues/k1/inspection', 'POST')).toBe(true);
    expect(claims(inspectionBoardRoute, '/api/runtime-board/issues/k1')).toBe(false);
    const chronicle = chronicleReadBoardRoute(() => ({ ok: true, payload: {}, durationMs: 0 }) as never);
    expect(claims(chronicle, '/api/chronicle/events')).toBe(true);
    expect(claims(chronicle, '/api/chronicle/conversations/c1/stream')).toBe(false);
    expect(claims(chronicle, '/api/chronicle/check-actions/x', 'POST')).toBe(false);
  });
});
