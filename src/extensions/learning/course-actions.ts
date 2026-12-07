import type Database from 'better-sqlite3';

import type { ReplyMarkupEdit } from '../../shared/contracts/host-capabilities.js';
import { getOwners } from '../../core/permissions/db/user-roles.js';
import { getDb } from '../../shared/db/connection.js';
import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { getLearningHandoffActionContext } from './handoff.js';
import { learningHost } from './host-context.js';
import { log } from '../../shared/log.js';
import {
  completeLearningAction,
  type LearningActionFamily,
  type LearningActionOutcome,
  type LearningActionReceipt,
} from './index.js';
import { disabledSelectionRows } from './selection-keyboard.js';
import { getLearningActionContext } from './store.js';
import type { LearningActivityManifest } from './types.js';

const WEB_LEARNER_KEY = 'owner';

export interface CourseActionOption {
  key: string;
  label: string;
  token: string;
}

export interface CourseActionsView {
  canSelect: boolean;
  handoff: { id: string; actions: CourseActionOption[] } | null;
  practice: {
    id: string;
    move: string;
    title: string;
    prompt: string;
    responseKind: LearningActivityManifest['response_kind'];
    options: CourseActionOption[];
    expectsText: boolean;
  } | null;
}

export type CourseActionsResult = { status: 200; body: CourseActionsView } | { status: 404; body: { error: string } };

type PendingHandoffRow = { id: string; learner_key: string };
type PendingActivityRow = { id: string; learner_key: string; move: string; manifest_json: string };

export function listCourseActions(courseKey: string, db: Database.Database = getDb()): CourseActionsResult {
  if (!getAgentGroup(courseKey)) return { status: 404, body: { error: 'course_not_found' } };

  const handoff = db
    .prepare(
      `SELECT id, learner_key FROM learning_handoffs
        WHERE agent_group_id = ? AND status = 'pending'
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(courseKey) as PendingHandoffRow | undefined;
  const handoffActions = handoff
    ? (db
        .prepare(
          `SELECT token, action_key AS key, label FROM learning_handoff_actions
            WHERE handoff_id = ? AND status = 'pending' ORDER BY rowid`,
        )
        .all(handoff.id) as CourseActionOption[])
    : [];

  const activity = db
    .prepare(
      `SELECT a.id, a.learner_key, a.move, a.manifest_json
         FROM learning_activities a
         JOIN learning_frontiers f
           ON f.course_key = a.course_key AND f.learner_key = a.learner_key AND f.active_activity_id = a.id
        WHERE a.agent_group_id = ? AND a.status = 'pending' AND f.episode_phase = 'awaiting_response'
        ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`,
    )
    .get(courseKey) as PendingActivityRow | undefined;
  const manifest = activity ? (JSON.parse(activity.manifest_json) as LearningActivityManifest) : null;
  const options =
    activity && manifest
      ? (db
          .prepare(
            `SELECT token, action_key AS key, label FROM learning_actions
              WHERE activity_id = ? AND status = 'pending' ORDER BY rowid`,
          )
          .all(activity.id) as CourseActionOption[])
      : [];

  const learnerKeys = [handoff?.learner_key, activity?.learner_key].filter((key): key is string => !!key);
  return {
    status: 200,
    body: {
      canSelect: learnerKeys.every((key) => key === WEB_LEARNER_KEY),
      handoff: handoff ? { id: handoff.id, actions: handoffActions } : null,
      practice:
        activity && manifest
          ? {
              id: activity.id,
              move: activity.move,
              title: manifest.title,
              prompt: manifest.prompt,
              responseKind: manifest.response_kind,
              options,
              expectsText: manifest.response_kind === 'text_reply' || manifest.response_kind === 'voice_reply',
            }
          : null,
    },
  };
}

export interface CourseActionCompletion {
  status: LearningActionOutcome['status'];
  selectedLabel: string | null;
  selectedVia: 'web' | 'telegram' | null;
}

export type CourseActionCompletionResult =
  { status: 200 | 404 | 409; body: CourseActionCompletion } | { status: 403; body: { error: string } };

interface FoundAction {
  family: LearningActionFamily;
  learnerKey: string;
  message: {
    route: { channelType: string | null; platformId: string | null; threadId: string | null };
    platformMessageId: string | null;
  };
}

function findFamily(courseKey: string, token: string): FoundAction | null {
  const handoff = getLearningHandoffActionContext(token);
  if (handoff) {
    const row = handoff.handoff;
    return row.agent_group_id === courseKey
      ? {
          family: 'handoff',
          learnerKey: row.learner_key,
          message: {
            route: { channelType: row.channel_type, platformId: row.platform_id, threadId: row.thread_id },
            platformMessageId: row.platform_message_id,
          },
        }
      : null;
  }
  const activity = getLearningActionContext(token);
  if (!activity || activity.activity.agent_group_id !== courseKey) return null;
  const row = activity.activity;
  return {
    family: 'response',
    learnerKey: row.learner_key,
    message: {
      route: { channelType: row.channel_type, platformId: row.platform_id, threadId: row.thread_id },
      platformMessageId: row.platform_message_id,
    },
  };
}

function webReceipt(found: FoundAction): LearningActionReceipt | undefined {
  const { route, platformMessageId } = found.message;
  if (!platformMessageId || !route.channelType || !route.platformId) return undefined;
  const edit = (buttons: ReplyMarkupEdit['buttons']) =>
    learningHost
      .get()
      .messages.editReplyMarkup(route, platformMessageId, { buttons })
      .then(() => undefined);
  return {
    selected: async (selection) => {
      try {
        await edit(
          disabledSelectionRows(selection).map((row) => row.map((text) => ({ text, disabled: true as const }))),
        );
      } catch (err) {
        log.warn('learning: channel refused disabled buttons; removing the keyboard', { err });
        await edit([]);
      }
    },
    cleared: () => edit([]),
  };
}

function completedSelection(
  family: LearningActionFamily,
  token: string,
  db: Database.Database,
): { label: string; via: 'web' | 'telegram' } | null {
  const sql =
    family === 'handoff'
      ? `SELECT sibling.selected_label AS label, sibling.callback_query_id AS request
           FROM learning_handoff_actions own
           JOIN learning_handoff_actions sibling
             ON sibling.handoff_id = own.handoff_id AND sibling.status = 'completed'
          WHERE own.token = ?`
      : `SELECT sibling.selected_label AS label, sibling.callback_query_id AS request
           FROM learning_actions own
           JOIN learning_actions sibling
             ON sibling.activity_id = own.activity_id AND sibling.status = 'completed'
          WHERE own.token = ?`;
  const row = db.prepare(sql).get(token) as { label: string; request: string | null } | undefined;
  if (!row) return null;
  return { label: row.label, via: row.request?.startsWith('web:') ? 'web' : 'telegram' };
}

export async function completeCourseWebAction(
  courseKey: string,
  token: string,
  db: Database.Database = getDb(),
): Promise<CourseActionCompletionResult> {
  const found = findFamily(courseKey, token);
  if (!found) return { status: 404, body: { status: 'unknown', selectedLabel: null, selectedVia: null } };
  if (found.learnerKey !== WEB_LEARNER_KEY) return { status: 403, body: { error: 'course_read_only' } };
  const owner = getOwners()[0];
  if (!owner) return { status: 403, body: { error: 'owner_required' } };

  const outcome = await completeLearningAction({
    family: found.family,
    token,
    origin: 'web',
    actorUserId: owner.user_id,
    requestId: `web:${token}`,
    receipt: webReceipt(found),
  });
  const selection = outcome.status === 'unknown' ? null : completedSelection(found.family, token, db);
  return {
    status: outcome.status === 'unknown' ? 404 : outcome.status === 'stale' ? 409 : 200,
    body: {
      status: outcome.status,
      selectedLabel: selection?.label ?? (outcome.status === 'stale' ? null : outcome.selectedLabel),
      selectedVia: selection?.via ?? null,
    },
  };
}
