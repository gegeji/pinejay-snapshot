import { randomUUID } from 'node:crypto';

import i18next from 'i18next';

import { getOwners } from '../../core/permissions/db/user-roles.js';
import { getDb } from '../../shared/db/connection.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { coursesResources } from '../../shared/i18n/courses-copy.js';
import { message } from '../../shared/i18n/messages.js';
import { renderMessage } from '../../shared/i18n/render.js';
import { log } from '../../shared/log.js';
import { loadLearningDomainAdapter } from './adapter.js';
import { notifyCourseChanged } from './course-events.js';
import { learningHost } from './host-context.js';

export const WEB_MESSAGE_MAX_CHARS = 4096;
const WEB_LEARNER_KEY = 'owner';
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const WEB_MESSAGE_ORIGIN = 'web';
export const WEB_MIRROR_CONTENT_TYPE = 'learning_web_mirror';

const engine = i18next.createInstance();
void engine.init({
  resources: coursesResources,
  lng: 'zh-CN',
  fallbackLng: false,
  initAsync: false,
  interpolation: { escapeValue: false },
});

export function webMirrorText(text: string): string {
  return renderMessage(engine, message('courses.ui.webQuestionMirror', { text }), undefined, 'zh-CN');
}

export type CourseWebMessageResult =
  | { status: 202; body: { messageId: string; created: boolean } }
  | { status: 400 | 403 | 404 | 409; body: { error: string } };

interface CourseChannel {
  logicalChannelId: string;
  learnerKeys: string[];
}

function resolveCourseChannel(courseKey: string): CourseChannel | null {
  const db = getDb();
  const group = getAgentGroup(courseKey);
  if (!group) return null;
  const adapter = (() => {
    try {
      return loadLearningDomainAdapter(group);
    } catch {
      return null;
    }
  })();
  if (!adapter) return null;
  const current = db
    .prepare(
      `SELECT logical_channel_id AS id FROM sessions
        WHERE agent_group_id = ? AND logical_channel_id IS NOT NULL AND status = 'active'
        ORDER BY COALESCE(last_active, created_at) DESC LIMIT 1`,
    )
    .get(courseKey) as { id: string } | undefined;
  const fallback = db
    .prepare('SELECT id FROM logical_channels WHERE agent_group_id = ? ORDER BY created_at ASC, id ASC LIMIT 1')
    .get(courseKey) as { id: string } | undefined;
  const logicalChannelId = current?.id ?? fallback?.id;
  if (!logicalChannelId) return { logicalChannelId: '', learnerKeys: [adapter.learner_key ?? WEB_LEARNER_KEY] };
  const frontier = db
    .prepare('SELECT learner_key FROM learning_frontiers WHERE course_key = ?')
    .all(logicalChannelId) as Array<{ learner_key: string }>;
  return {
    logicalChannelId,
    learnerKeys:
      frontier.length > 0 ? frontier.map((row) => row.learner_key) : [adapter.learner_key ?? WEB_LEARNER_KEY],
  };
}

export async function postCourseWebMessage(courseKey: string, body: unknown): Promise<CourseWebMessageResult> {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const text = typeof record.text === 'string' ? record.text.trim() : '';
  if (!text) return { status: 400, body: { error: 'text_required' } };
  if (text.length > WEB_MESSAGE_MAX_CHARS) return { status: 400, body: { error: 'text_too_long' } };
  const clientId = record.requestId;
  if (clientId !== undefined && (typeof clientId !== 'string' || !REQUEST_ID_RE.test(clientId))) {
    return { status: 400, body: { error: 'invalid_request_id' } };
  }

  const course = resolveCourseChannel(courseKey);
  if (!course) return { status: 404, body: { error: 'course_not_found' } };
  if (course.learnerKeys.some((key) => key !== WEB_LEARNER_KEY))
    return { status: 403, body: { error: 'course_read_only' } };
  const owner = getOwners()[0];
  if (!owner) return { status: 403, body: { error: 'owner_required' } };
  if (!course.logicalChannelId) return { status: 409, body: { error: 'course_channel_unavailable' } };

  const host = learningHost.get();
  const result = await host.logicalChannels.injectInbound({
    agentGroupId: courseKey,
    logicalChannelId: course.logicalChannelId,
    actorUserId: owner.user_id,
    text,
    origin: WEB_MESSAGE_ORIGIN,
    requestId: `web-${clientId ?? randomUUID()}`,
  });
  if (result.status === 'no_channel') return { status: 404, body: { error: 'course_not_found' } };
  if (result.status === 'forbidden') return { status: 403, body: { error: 'owner_required' } };
  if (result.status !== 'accepted') return { status: 409, body: { error: 'course_channel_unavailable' } };

  if (result.created) {
    try {
      host.messages.send(courseKey, result.sessionId, {
        id: `learning-web-mirror:${result.messageId}`,
        kind: 'chat',
        platformId: result.route.platformId,
        channelType: result.route.channelType,
        threadId: result.route.threadId,
        content: JSON.stringify({ type: WEB_MIRROR_CONTENT_TYPE, text: webMirrorText(text) }),
      });
    } catch (err) {
      log.warn('course web message: mirror line was not queued', { courseKey, messageId: result.messageId, err });
    }
    notifyCourseChanged(courseKey);
  }
  return { status: 202, body: { messageId: result.messageId, created: result.created } };
}
