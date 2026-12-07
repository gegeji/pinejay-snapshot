import type http from 'http';

import type { BoardRoute, BoardRouteContext } from '../../shared/contracts/host-service.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { knownErrorBody, sendBoardJson } from '../../core/runtime-board/http-errors.js';
import { completeCourseWebAction, listCourseActions } from './course-actions.js';
import { courseEvents } from './course-events.js';
import { queryCourseDetail, queryCourseList, queryCourseSectionDetail } from './course-read.js';
import { queryCourseStream } from './course-stream.js';
import { postCourseWebMessage } from './course-web-message.js';

const COURSES_PATH = '/api/runtime-board/courses';
const COURSE_SECTION_DETAIL_RE = /^\/api\/runtime-board\/courses\/([^/]+)\/sections\/([^/]+)$/;
const COURSE_ACTIONS_RE = /^\/api\/runtime-board\/courses\/([^/]+)\/actions$/;
const COURSE_ACTION_RE = /^\/api\/runtime-board\/courses\/([^/]+)\/actions\/([^/]+)$/;
const COURSE_STREAM_RE = /^\/api\/runtime-board\/courses\/([^/]+)\/stream$/;
const COURSE_EVENTS_RE = /^\/api\/runtime-board\/courses\/([^/]+)\/events$/;
const COURSE_MESSAGES_RE = /^\/api\/runtime-board\/courses\/([^/]+)\/messages$/;
const MAX_MESSAGE_BODY_BYTES = 64 * 1024;
const COURSE_DETAIL_RE = /^\/api\/runtime-board\/courses\/([^/]+)$/;

type CourseRoute =
  | { kind: 'list' }
  | { kind: 'detail'; courseKey: string }
  | { kind: 'section'; courseKey: string; sectionId: string }
  | { kind: 'actions'; courseKey: string }
  | { kind: 'action'; courseKey: string; token: string }
  | { kind: 'stream' | 'events' | 'messages'; courseKey: string };

function decodeSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function matchCourseRoute(pathname: string): CourseRoute | null {
  if (pathname === COURSES_PATH) return { kind: 'list' };
  const section = COURSE_SECTION_DETAIL_RE.exec(pathname);
  if (section) {
    const courseKey = decodeSegment(section[1]);
    const sectionId = decodeSegment(section[2]);
    return courseKey === null || sectionId === null ? null : { kind: 'section', courseKey, sectionId };
  }
  const actions = COURSE_ACTIONS_RE.exec(pathname);
  if (actions) {
    const courseKey = decodeSegment(actions[1]);
    return courseKey === null ? null : { kind: 'actions', courseKey };
  }
  const action = COURSE_ACTION_RE.exec(pathname);
  if (action) {
    const courseKey = decodeSegment(action[1]);
    const token = decodeSegment(action[2]);
    return courseKey === null || token === null ? null : { kind: 'action', courseKey, token };
  }
  for (const [kind, re] of [
    ['stream', COURSE_STREAM_RE],
    ['events', COURSE_EVENTS_RE],
    ['messages', COURSE_MESSAGES_RE],
  ] as const) {
    const match = re.exec(pathname);
    if (match) {
      const courseKey = decodeSegment(match[1]);
      return courseKey === null ? null : { kind, courseKey };
    }
  }
  const detail = COURSE_DETAIL_RE.exec(pathname);
  if (detail) {
    const courseKey = decodeSegment(detail[1]);
    return courseKey === null ? null : { kind: 'detail', courseKey };
  }
  return null;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_MESSAGE_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function mayOperateCourses(context: BoardRouteContext): boolean {
  return context.listener === 'local' || context.websiteSession?.humanSession === true;
}

export const courseBoardRoute: BoardRoute = {
  name: 'courses',
  pathPrefix: COURSES_PATH,
  endpoints: [
    {
      method: 'GET',
      path: '/api/runtime-board/courses',
      access: 'read',
      purpose: 'Courses with their progress.',
      response: 'CourseListResponse (extensions/learning)',
    },
    {
      method: 'GET',
      path: '/api/runtime-board/courses/:course',
      access: 'read',
      purpose: 'One course with its sections.',
      response: 'CourseDetailResponse (extensions/learning)',
    },
    {
      method: 'GET',
      path: '/api/runtime-board/courses/:course/sections/:section',
      access: 'read',
      purpose: 'One course section.',
      response: 'CourseSectionDetailResponse (extensions/learning)',
    },
    {
      method: 'GET',
      path: '/api/runtime-board/courses/:course/actions',
      access: 'read',
      purpose: 'Actions open on a course.',
      response: 'CourseActionsView (extensions/learning)',
    },
    {
      method: 'GET',
      path: '/api/runtime-board/courses/:course/stream',
      access: 'read',
      purpose: 'Course conversation messages, paged.',
      request: 'cursor, limit',
      response: 'CourseStreamResponse (extensions/learning)',
    },
    {
      method: 'GET',
      path: '/api/runtime-board/courses/:course/events',
      access: 'read',
      purpose: 'Change signals for a course page.',
      response: 'SSE data {type: changed, cursor}',
      stream: 'sse',
    },
    {
      method: 'POST',
      path: '/api/runtime-board/courses/:course/actions/:token',
      access: 'write',
      purpose: 'Complete a course action.',
      response: 'CourseActionCompletion (extensions/learning)',
      auth: 'Writes need the local listener or a person signed in on the website.',
    },
    {
      method: 'POST',
      path: '/api/runtime-board/courses/:course/messages',
      access: 'write',
      purpose: 'Send a message to the course conversation.',
      request: 'text, requestId',
      response: '202 {messageId, created}',
      auth: 'Writes need the local listener or a person signed in on the website.',
    },
  ],
  matches: (method, pathname) => {
    const route = matchCourseRoute(pathname);
    if (!route) return false;
    return route.kind === 'action' || route.kind === 'messages' ? method === 'POST' : method === 'GET';
  },
  tokenExempt: (method, pathname) => method === 'GET' && matchCourseRoute(pathname)?.kind === 'events',
  closeStreams: () => courseEvents.closeAll(),
  async handle(method, pathname, req, res, context) {
    const route = matchCourseRoute(pathname);
    if (!route) return false;
    try {
      if (route.kind === 'action') {
        if (method !== 'POST') return false;
        if (!mayOperateCourses(context)) {
          sendBoardJson(res, 403, { error: 'website_login_required' });
          return true;
        }
        const result = await completeCourseWebAction(route.courseKey, route.token);
        sendBoardJson(res, result.status, result.body);
      } else if (route.kind === 'messages') {
        if (method !== 'POST') return false;
        if (!mayOperateCourses(context)) {
          sendBoardJson(res, 403, { error: 'website_login_required' });
          return true;
        }
        const body = await readJsonBody(req);
        if (body === null) {
          sendBoardJson(res, 400, { error: 'invalid_body' });
          return true;
        }
        const result = await postCourseWebMessage(route.courseKey, body);
        sendBoardJson(res, result.status, result.body);
      } else if (route.kind === 'stream') {
        const url = new URL(req.url ?? pathname, 'http://localhost');
        const limitParam = url.searchParams.get('limit');
        const result = queryCourseStream(route.courseKey, {
          cursor: url.searchParams.get('cursor'),
          limit: limitParam === null ? null : Number(limitParam),
        });
        sendBoardJson(res, result.status, result.body);
      } else if (route.kind === 'events') {
        if (!getAgentGroup(route.courseKey)) {
          sendBoardJson(res, 404, knownErrorBody('course not found', 'course_not_found'));
          return true;
        }
        courseEvents.subscribe(route.courseKey, res);
      } else if (route.kind === 'actions') {
        const result = listCourseActions(route.courseKey);
        sendBoardJson(res, result.status, result.body);
      } else if (route.kind === 'list') {
        sendBoardJson(res, 200, queryCourseList());
      } else if (route.kind === 'detail') {
        const course = queryCourseDetail(route.courseKey);
        if (course) sendBoardJson(res, 200, course);
        else sendBoardJson(res, 404, knownErrorBody('course not found', 'course_not_found'));
      } else if (route.kind === 'section') {
        const section = queryCourseSectionDetail(route.courseKey, route.sectionId);
        if (section) sendBoardJson(res, 200, section);
        else sendBoardJson(res, 404, knownErrorBody('course section not found', 'course_section_not_found'));
      }
    } catch (err) {
      sendBoardJson(res, 500, knownErrorBody(err instanceof Error ? err.message : String(err), 'course_read_failed'));
    }
    return true;
  },
};
