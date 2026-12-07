import { productFailure, type ProductFailure } from '../../shared/i18n/product-errors.js';
import { stripLeadingInternalReferences } from './summary-shape.js';
import Database from 'better-sqlite3';

import { getDb } from '../../shared/db/connection.js';
import { getAllAgentGroups } from '../../shared/db/agent-groups.js';
import { loadLearningDomainAdapter } from './adapter.js';
import { courseStudyTime, type CourseStudyTime } from './study-time.js';
import { readDeliveryReceipts, sessionReplyDelivery, type DeliveryReceipt } from './delivery-receipts.js';
import { getLearningCourseStages } from './course.js';
import type {
  LearningCourseOutcome,
  LearningCoursePathEntry,
  LearningCourseStatus,
  LearningDomainAdapter,
} from './types.js';
import { sessionDir } from '../../core/session/session-manager.js';
import { usageAccountingCutoverAt } from '../../core/runtime-board/usage-ledger.js';
import type { AgentGroup } from '../../shared/types.js';

export interface CourseReadError {
  source: string;
  message: string;
  failure?: ProductFailure;
}

export interface CourseOutcomeView {
  id: string;
  description: string;
}

export interface CoursePathEntryView {
  id: string;
  label: string;
  description: string | null;
  concepts: string[];
}

export interface CourseCurrentPosition {
  state: LearningCourseStatus | 'unknown';
  pathEntryId: string | null;
  pathEntryLabel: string | null;
  focusOutcomes: Array<{ id: string; label: string }>;
  detourQuestion: string | null;
  lastDeliverySummary: string | null;
  updatedAt: string | null;
}

export interface LearnedSectionSummary {
  id: string;
  ordinal: number;
  sessionId: string;
  sourceMessageId: string | null;
  createdAt: string;
  summary: string;
  deliveryKind: string | null;
  navigationEvent: string | null;
  lane: number;
  goalIds: string[];
  relatedConcepts: string[];
  pathEntryId: string | null;
  pathEntryLabel: string | null;
  branchLabel: string | null;
  conversationTurnCount: number | null;
  assessmentStatus: 'not_recorded';
}

export interface LearnedSectionEdge {
  id: string;
  source: string;
  target: string;
  kind: 'main' | 'detour' | 'return';
}

export interface CourseUsageRollup {
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheReadKnownTurns: number;
  cacheWriteKnownTurns: number;
  costUsd: number;
  costKnown: boolean;
  costKnownTurns: number;
  estimatedCostUsd: number;
  turnCount: number;
  hasPreCutoverTurns: boolean;
}

export interface CourseUsageBreakdown extends CourseUsageRollup {
  provider: string;
  modelId: string;
}

export interface CourseUsageView {
  allTime: CourseUsageRollup;
  last7d: CourseUsageRollup;
  byProviderModel: CourseUsageBreakdown[];
}

export interface CourseListItem {
  courseKey: string;
  title: string;
  planMode: 'runtime' | 'static' | 'unknown';
  lifecycleStatus: LearningCourseStatus | 'unknown';
  purpose: string;
  currentPosition: CourseCurrentPosition;
  learnedSectionCount: number;
  usage: Pick<CourseUsageView, 'allTime' | 'last7d'>;
  studyTime: CourseStudyTime;
  updatedAt: string | null;
  readErrors: CourseReadError[];
}

export interface CourseListResponse {
  courses: CourseListItem[];
  usageAccountingCutoverAt: string;
}

export interface CourseDetailResponse extends CourseListItem {
  usageAccountingCutoverAt: string;
  learnerKey: string | null;
  outcomes: CourseOutcomeView[];
  mainPath: CoursePathEntryView[];
  preferences: string[];
  teachingGuidance: string[];
  correctionGuidance: string[];
  latestRevisionSummary: string | null;
  activeStage: CourseStageView | null;
  stages: CourseStageView[];
  usage: CourseUsageView;
  sections: LearnedSectionSummary[];
  edges: LearnedSectionEdge[];
}

export interface CourseStageView {
  id: string;
  stageKey: string;
  ordinal: number;
  title: string;
  status: 'active' | 'completed' | 'redirected';
  entryKind: 'initial' | 'progression' | 'redirection' | 'legacy_import';
  exitKind: 'completed' | 'redirected' | null;
  purpose: string;
  outcomeCount: number;
  moduleCount: number;
  transitionReason: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface CourseConversationMessage {
  id: string;
  role: 'learner' | 'tutor';
  kind: string;
  createdAt: string;
  text: string;
  voiceScene: Array<{ speaker: string; text: string }> | null;
  figures?: CourseConversationFigure[];
  files?: CourseSentFile[];
}

export interface CourseSentFile {
  name: string;
  kind: 'image' | 'file';
}

export interface CourseConversationFigure {
  widgetId: string;
  title: string;
}

export interface CourseSectionDetailResponse {
  courseKey: string;
  section: LearnedSectionSummary;
  conversation: CourseConversationMessage[];
  readErrors: CourseReadError[];
}

interface LearningCourseRow {
  course_key: string;
  learner_key: string;
  status: LearningCourseStatus;
  version: number;
  purpose: string;
  outcomes_json: string;
  main_path_json: string;
  learning_preferences_json: string;
  latest_revision_summary: string;
  created_at: string;
  updated_at: string;
}

interface FrontierRow {
  main_path_position: string;
  focus_outcomes_json: string;
  detour_stack_json: string;
  last_delivery_json: string;
  updated_at: string;
}

export interface CourseSessionRow {
  id: string;
  agent_group_id: string;
  created_at: string;
}

export interface OutboundRow {
  id: string;
  seq: number;
  timestamp: string;
  kind: string;
  content: string;
  in_reply_to: string | null;
}

interface InboundRow {
  id: string;
  seq: number;
  timestamp: string;
  kind: string;
  content: string;
}

export interface QueryDeps {
  db?: Database.Database;
  groups?: AgentGroup[];
  loadAdapter?: (group: AgentGroup) => LearningDomainAdapter | null;
  sessionDirFor?: (agentGroupId: string, sessionId: string) => string;
  nowMs?: number;
}

interface ResolvedCourse {
  group: AgentGroup;
  adapter: LearningDomainAdapter | null;
  course: LearningCourseRow | null;
  learnerKey: string | null;
  title: string;
  planMode: CourseListItem['planMode'];
  lifecycleStatus: CourseListItem['lifecycleStatus'];
  purpose: string;
  outcomes: CourseOutcomeView[];
  mainPath: CoursePathEntryView[];
  preferences: string[];
  errors: CourseReadError[];
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson<T>(raw: string, fallback: T, errors: CourseReadError[], source: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    errors.push({ source, message: messageOf(err), failure: productFailure('course_record_read_failed', {}) });
    return fallback;
  }
}

function normalizeOutcomes(value: unknown): CourseOutcomeView[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== 'string') return [];
    const description = typeof entry.description === 'string' ? entry.description : '';
    return [{ id: entry.id, description }];
  });
}

function normalizeMainPath(value: unknown): CoursePathEntryView[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== 'string') return [];
    const label = typeof entry.label === 'string' ? entry.label : entry.id;
    const concepts = Array.isArray(entry.concepts)
      ? entry.concepts.filter((concept): concept is string => typeof concept === 'string')
      : [];
    return [
      {
        id: entry.id,
        label,
        description: typeof entry.description === 'string' ? entry.description : null,
        concepts,
      },
    ];
  });
}

function staticPreferences(adapter: LearningDomainAdapter | null): string[] {
  if (!adapter) return [];
  return Object.entries(adapter.learner_profile).flatMap(([key, value]) => {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return [`${key}: ${String(value)}`];
    }
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      return [`${key}: ${value.join(', ')}`];
    }
    return [];
  });
}

function loadCourseRows(db: Database.Database, courseKey: string): LearningCourseRow[] {
  return db
    .prepare(
      `SELECT course_key, learner_key, status, version, purpose,
              outcomes_json, main_path_json, learning_preferences_json,
              latest_revision_summary, created_at, updated_at
         FROM learning_courses
        WHERE course_key = ?
        ORDER BY CASE WHEN learner_key = 'owner' THEN 0 ELSE 1 END,
                 updated_at DESC, learner_key ASC`,
    )
    .all(courseKey) as LearningCourseRow[];
}

function resolveCourse(
  group: AgentGroup,
  adapter: LearningDomainAdapter | null,
  db: Database.Database,
  inheritedErrors: CourseReadError[] = [],
): ResolvedCourse {
  const errors = [...inheritedErrors];
  const rows = loadCourseRows(db, group.id);
  const adapterLearnerKey = adapter?.learner_key ?? null;
  let course = rows.find((row) => row.learner_key === 'owner') ?? null;
  if (!course && adapterLearnerKey) course = rows.find((row) => row.learner_key === adapterLearnerKey) ?? null;
  if (!course && rows.length === 1) course = rows[0];
  if (!course && rows.length > 1) {
    errors.push({
      source: 'learning_courses',
      message: 'Multiple learner scopes exist and none matches owner or the adapter learner key.',
      failure: productFailure('course_learner_scope_ambiguous', {}),
    });
  }

  const planMode = adapter?.course_plan_mode === 'runtime' || course ? 'runtime' : adapter ? 'static' : 'unknown';
  const outcomesRaw = course
    ? parseJson<LearningCourseOutcome[]>(course.outcomes_json, [], errors, 'learning_courses.outcomes_json')
    : (adapter?.course_design?.outcomes ?? []);
  const mainPathRaw = course
    ? parseJson<LearningCoursePathEntry[]>(course.main_path_json, [], errors, 'learning_courses.main_path_json')
    : (adapter?.course_design?.main_path ?? []);
  const preferences = course
    ? parseJson<string[]>(
        course.learning_preferences_json,
        [],
        errors,
        'learning_courses.learning_preferences_json',
      ).filter((item): item is string => typeof item === 'string')
    : staticPreferences(adapter);

  return {
    group,
    adapter,
    course,
    learnerKey: course?.learner_key ?? adapterLearnerKey,
    title: adapter?.label || group.name,
    planMode,
    lifecycleStatus: course?.status ?? (adapter ? 'active' : 'unknown'),
    purpose: course?.purpose || adapter?.anchor_goal || '',
    outcomes: normalizeOutcomes(outcomesRaw),
    mainPath: normalizeMainPath(mainPathRaw),
    preferences,
    errors,
  };
}

function resolveCourseByKey(courseKey: string, deps: QueryDeps): ResolvedCourse | null {
  const db = deps.db ?? getDb();
  const groups = deps.groups ?? getAllAgentGroups();
  const group = groups.find((candidate) => candidate.id === courseKey);
  if (!group) return null;
  const loadAdapter = deps.loadAdapter ?? loadLearningDomainAdapter;
  let adapter: LearningDomainAdapter | null = null;
  const errors: CourseReadError[] = [];
  try {
    adapter = loadAdapter(group);
  } catch (err) {
    errors.push({
      source: 'learning-domain.json',
      message: messageOf(err),
      failure: productFailure('course_record_read_failed', {}),
    });
  }
  const rows = loadCourseRows(db, group.id);
  if (!adapter && rows.length === 0) return null;
  return resolveCourse(group, adapter, db, errors);
}

export function courseSessions(db: Database.Database, courseKey: string): CourseSessionRow[] {
  return db
    .prepare(
      `SELECT id, agent_group_id, created_at
         FROM sessions
        WHERE logical_channel_id = ?
           OR (logical_channel_id IS NULL AND agent_group_id = ?)
        ORDER BY created_at ASC, id ASC`,
    )
    .all(courseKey, courseKey) as CourseSessionRow[];
}

function pathLabel(entries: CoursePathEntryView[], id: string | null): string | null {
  if (!id) return null;
  return entries.find((entry) => entry.id === id)?.label ?? id;
}

function currentPosition(resolved: ResolvedCourse, db: Database.Database): CourseCurrentPosition {
  const errors = resolved.errors;
  let frontier: FrontierRow | undefined;
  if (resolved.learnerKey) {
    frontier = db
      .prepare(
        `SELECT main_path_position, focus_outcomes_json, detour_stack_json,
                last_delivery_json, updated_at
           FROM learning_frontiers
          WHERE course_key = ? AND learner_key = ?`,
      )
      .get(resolved.group.id, resolved.learnerKey) as FrontierRow | undefined;
  }

  const initial = resolved.adapter?.initial_frontier;
  const pathEntryId = frontier?.main_path_position || initial?.main_path_position || null;
  const focusIds = frontier
    ? parseJson<string[]>(frontier.focus_outcomes_json, [], errors, 'learning_frontiers.focus_outcomes_json')
    : (initial?.focus_outcomes ?? []);
  const detours = frontier
    ? parseJson<Array<Record<string, unknown>>>(
        frontier.detour_stack_json,
        [],
        errors,
        'learning_frontiers.detour_stack_json',
      )
    : (initial?.detour_stack ?? []);
  const lastDelivery = frontier
    ? parseJson<Record<string, unknown> | null>(
        frontier.last_delivery_json,
        null,
        errors,
        'learning_frontiers.last_delivery_json',
      )
    : (initial?.last_delivery ?? null);
  const outcomeLabels = new Map(resolved.outcomes.map((outcome) => [outcome.id, outcome.description || outcome.id]));

  return {
    state: resolved.lifecycleStatus,
    pathEntryId,
    pathEntryLabel: pathLabel(resolved.mainPath, pathEntryId),
    focusOutcomes: focusIds
      .filter((id): id is string => typeof id === 'string')
      .map((id) => ({ id, label: outcomeLabels.get(id) ?? id })),
    detourQuestion:
      detours.length > 0 && typeof detours[detours.length - 1]?.question === 'string'
        ? (detours[detours.length - 1].question as string)
        : null,
    lastDeliverySummary:
      lastDelivery && typeof lastDelivery.summary === 'string' ? (lastDelivery.summary as string) : null,
    updatedAt: frontier?.updated_at ?? resolved.course?.updated_at ?? null,
  };
}

function openSessionDatabase(file: string): Database.Database {
  return new Database(file, { readonly: true, fileMustExist: true });
}

type ProjectedSectionCommand = Omit<
  LearnedSectionSummary,
  'ordinal' | 'lane' | 'conversationTurnCount' | 'assessmentStatus'
>;

function parseSectionCommand(
  row: OutboundRow,
  mainPath: CoursePathEntryView[],
  visibleSummary = '',
): ProjectedSectionCommand | null {
  let payload: unknown;
  try {
    payload = JSON.parse(row.content);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const update =
    payload.type === 'learning_turn' && isRecord(payload.learning_turn) && isRecord(payload.learning_turn.state_update)
      ? payload.learning_turn.state_update
      : payload.type === 'update_learning_state' && isRecord(payload.update)
        ? payload.update
        : null;
  if (!update) return null;
  const events = new Set(['teaching_delivered', 'enter_detour', 'return_to_main', 'advance_main_path']);
  if (typeof update.event !== 'string' || !events.has(update.event)) return null;
  const delivery = isRecord(update.delivery) ? update.delivery : null;
  const summary =
    typeof delivery?.summary === 'string' && delivery.summary.trim()
      ? stripLeadingInternalReferences(delivery.summary.trim())
      : stripLeadingInternalReferences(visibleSummary.trim());
  if (!summary) return null;
  const pathEntryId = typeof update.main_path_position === 'string' ? update.main_path_position : null;
  return {
    id: row.id,
    sessionId: '',
    sourceMessageId: row.in_reply_to,
    createdAt: row.timestamp,
    summary,
    deliveryKind: typeof delivery?.kind === 'string' ? delivery.kind : update.event,
    navigationEvent: update.event,
    goalIds: Array.isArray(delivery?.goal_ids)
      ? delivery.goal_ids.filter((id): id is string => typeof id === 'string')
      : [],
    relatedConcepts: Array.isArray(update.related_concepts)
      ? update.related_concepts.filter((concept): concept is string => typeof concept === 'string')
      : [],
    pathEntryId,
    pathEntryLabel: pathLabel(mainPath, pathEntryId),
    branchLabel:
      update.event === 'enter_detour' && typeof update.detour_question === 'string' && update.detour_question.trim()
        ? update.detour_question.trim()
        : null,
  };
}

type ProjectedSection = Omit<LearnedSectionSummary, 'lane'> & { silent?: boolean };

function scanSections(
  resolved: ResolvedCourse,
  sessions: CourseSessionRow[],
  central: Database.Database,
  sessionDirFor: (agentGroupId: string, sessionId: string) => string,
  nowMs: number,
): { visible: Array<Omit<LearnedSectionSummary, 'lane'>>; replay: ProjectedSection[] } {
  const projected: Array<
    ProjectedSectionCommand &
      Pick<LearnedSectionSummary, 'conversationTurnCount' | 'assessmentStatus'> & {
        sessionCreatedAt: string;
        seq: number;
        silent?: boolean;
      }
  > = [];
  const lessonAnnotations = new Set(
    (
      central
        .prepare(
          `SELECT visible_message_out_id
             FROM learning_history_annotations
            WHERE course_key = ? AND classification = 'lesson'`,
        )
        .all(resolved.group.id) as Array<{ visible_message_out_id: string }>
    ).map((row) => row.visible_message_out_id),
  );
  for (const session of sessions) {
    let visibleInboundIds: Set<string> | null = null;
    let inboundReadError: CourseReadError | null = null;
    let receipts: ReadonlyMap<string, DeliveryReceipt> = new Map();
    let inbound: Database.Database | null = null;
    try {
      inbound = openSessionDatabase(`${sessionDirFor(session.agent_group_id, session.id)}/inbound.db`);
      receipts = readDeliveryReceipts(inbound);
      const rows = inbound
        .prepare(
          `SELECT id, seq, timestamp, kind, content
             FROM messages_in
            WHERE kind IN ('chat', 'chat-sdk')`,
        )
        .all() as InboundRow[];
      visibleInboundIds = new Set(
        rows.flatMap((row) => {
          const visible = parseVisibleText(row.content);
          return visible && !visible.synthetic ? [row.id] : [];
        }),
      );
    } catch (err) {
      inboundReadError = {
        source: `session:${session.id}:inbound.db`,
        message: messageOf(err),
        failure: productFailure('course_record_read_failed', {}),
      };
    } finally {
      inbound?.close();
    }

    let db: Database.Database | null = null;
    let outboundReadable = false;
    try {
      db = openSessionDatabase(`${sessionDirFor(session.agent_group_id, session.id)}/outbound.db`);
      const rows = db
        .prepare(
          `SELECT id, seq, timestamp, kind, content, in_reply_to
             FROM messages_out
            WHERE kind IN ('learning_command', 'chat', 'chat-sdk')
            ORDER BY timestamp ASC, seq ASC, id ASC`,
        )
        .all() as OutboundRow[];
      outboundReadable = true;
      const deliveryOf = sessionReplyDelivery(receipts, db, nowMs);
      const visibleRows = rows.filter((row) => {
        if (row.kind !== 'chat' && row.kind !== 'chat-sdk') return false;
        const visible = parseVisibleText(row.content);
        return Boolean(visible && !visible.synthetic);
      });
      const deliveredRows = visibleRows.filter((row) => deliveryOf(row) === 'delivered');
      const sectionFacts = (sourceMessageId: string | null) => ({
        assessmentStatus: 'not_recorded' as const,
        conversationTurnCount:
          sourceMessageId && visibleInboundIds
            ? (visibleInboundIds.has(sourceMessageId) ? 1 : 0) +
              deliveredRows.filter((candidate) => candidate.in_reply_to === sourceMessageId).length
            : null,
      });
      for (const row of rows) {
        if (row.kind === 'chat' || row.kind === 'chat-sdk') {
          const visible = parseVisibleText(row.content);
          if (!visible || visible.synthetic) continue;
          if (deliveryOf(row) !== 'delivered') continue;
          const section = parseSectionCommand(row, resolved.mainPath, visible.text);
          if (section) {
            projected.push({
              ...section,
              ...sectionFacts(section.sourceMessageId),
              sessionId: session.id,
              sessionCreatedAt: session.created_at,
              seq: row.seq,
            });
          } else if (lessonAnnotations.has(row.id)) {
            projected.push({
              id: row.id,
              sessionId: session.id,
              sourceMessageId: row.in_reply_to,
              createdAt: row.timestamp,
              summary: visible.text,
              deliveryKind: 'historical_visible',
              navigationEvent: null,
              goalIds: [],
              relatedConcepts: [],
              pathEntryId: null,
              pathEntryLabel: null,
              branchLabel: null,
              ...sectionFacts(row.in_reply_to),
              sessionCreatedAt: session.created_at,
              seq: row.seq,
            });
          }
          continue;
        }
        if (row.kind !== 'learning_command' || !row.in_reply_to) continue;
        const nearby = visibleRows
          .filter((candidate) => candidate.in_reply_to === row.in_reply_to && Math.abs(candidate.seq - row.seq) <= 4)
          .sort((a, b) => {
            const aAfter = a.seq > row.seq ? 1 : 0;
            const bAfter = b.seq > row.seq ? 1 : 0;
            if (aAfter !== bAfter) return aAfter - bAfter;
            return Math.abs(a.seq - row.seq) - Math.abs(b.seq - row.seq);
          });
        const paired = nearby.find((candidate) => deliveryOf(candidate) === 'delivered');
        const visible = paired ? parseVisibleText(paired.content) : null;
        if (!visible) {
          const unseen = nearby[0] ? parseVisibleText(nearby[0].content) : null;
          if (!unseen || deliveryOf(row) !== 'delivered') continue;
          const hidden = parseSectionCommand(row, resolved.mainPath, unseen.text);
          if (hidden)
            projected.push({
              ...hidden,
              ...sectionFacts(hidden.sourceMessageId),
              sessionId: session.id,
              sessionCreatedAt: session.created_at,
              seq: row.seq,
              silent: true,
            });
          continue;
        }
        const section = parseSectionCommand(row, resolved.mainPath, visible.text);
        if (section)
          projected.push({
            ...section,
            ...sectionFacts(section.sourceMessageId),
            sessionId: session.id,
            sessionCreatedAt: session.created_at,
            seq: row.seq,
          });
      }
    } catch (err) {
      resolved.errors.push({
        source: `session:${session.id}:outbound.db`,
        message: messageOf(err),
        failure: productFailure('course_record_read_failed', {}),
      });
    } finally {
      db?.close();
    }
    if (inboundReadError && outboundReadable) resolved.errors.push(inboundReadError);
  }
  projected.sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) ||
      a.sessionCreatedAt.localeCompare(b.sessionCreatedAt) ||
      a.seq - b.seq ||
      a.id.localeCompare(b.id),
  );
  const seenVisibleReplies = new Set<string>();
  const visible = projected.filter((section) => {
    if (section.silent) return true;
    const key = `${section.sessionId}\0${section.sourceMessageId ?? section.id}`;
    if (seenVisibleReplies.has(key)) return false;
    seenVisibleReplies.add(key);
    return true;
  });
  const placed = inheritMainPathPositions(
    visible,
    resolved.mainPath,
    resolved.adapter?.initial_frontier?.main_path_position,
  );
  let ordinal = 0;
  const replay = placed.map(({ sessionCreatedAt: _sessionCreatedAt, seq: _seq, ...section }) => ({
    ...section,
    ordinal: section.silent ? 0 : ++ordinal,
  }));
  return { visible: replay.filter((section) => !section.silent), replay };
}

function inheritMainPathPositions<T extends { navigationEvent: string | null; pathEntryId: string | null }>(
  sections: T[],
  mainPath: CoursePathEntryView[],
  initialPosition: string | undefined,
): Array<T & { pathEntryLabel: string | null }> {
  const declared = new Set(mainPath.map((entry) => entry.id));
  const known = (id: string | null | undefined): id is string => typeof id === 'string' && declared.has(id);
  let current: string | null = known(initialPosition) ? initialPosition : null;
  let anchors: Array<string | null> = [];
  return sections.map((section) => {
    const explicit = known(section.pathEntryId) ? section.pathEntryId : null;
    if (section.navigationEvent === 'return_to_main' && anchors.length > 0) {
      current = anchors[anchors.length - 1] ?? current;
      anchors = anchors.slice(0, -1);
    } else {
      if (explicit) current = explicit;
      if (section.navigationEvent === 'enter_detour') anchors = [...anchors, current];
      else if (section.navigationEvent === 'advance_main_path') anchors = [];
    }
    return { ...section, pathEntryId: current, pathEntryLabel: pathLabel(mainPath, current) };
  });
}

export interface LearningGraph {
  sections: LearnedSectionSummary[];
  edges: LearnedSectionEdge[];
}

export function buildLearningGraph(sections: ProjectedSection[]): LearningGraph {
  const placed: LearnedSectionSummary[] = [];
  const edges: LearnedSectionEdge[] = [];
  let tips: LearnedSectionSummary[] = [];
  let depth = 0;
  let questions: Array<string | null> = [];
  const labelAt = (lane: number): string | null => (lane > 0 ? (questions[lane] ?? null) : null);
  let silentlyClosedTip: LearnedSectionSummary | undefined;
  const closeSilentArc = (node: LearnedSectionSummary) => {
    if (silentlyClosedTip && silentlyClosedTip !== tips[node.lane]) connect(silentlyClosedTip, node, 'return');
    silentlyClosedTip = undefined;
  };

  const connect = (
    source: LearnedSectionSummary | undefined,
    target: LearnedSectionSummary,
    kind: LearnedSectionEdge['kind'],
  ) => {
    if (!source) return;
    edges.push({ id: `${kind}:${source.id}:${target.id}`, source: source.id, target: target.id, kind });
  };

  for (const section of sections) {
    const event = section.navigationEvent;
    if (section.silent) {
      if (event === 'enter_detour') {
        depth += 1;
        questions = questions.slice(0, depth);
        questions[depth] = section.branchLabel;
        tips = tips.slice(0, depth);
        tips[depth] = tips[depth - 1];
      } else if (event === 'return_to_main' || event === 'advance_main_path') {
        const closedTip = depth > 0 ? tips[depth] : undefined;
        depth = event === 'advance_main_path' ? 0 : Math.max(0, depth - 1);
        questions = questions.slice(0, depth + 1);
        if (closedTip && closedTip !== tips[depth]) silentlyClosedTip = closedTip;
        tips = tips.slice(0, depth + 1);
      }
      continue;
    }
    if (event === 'enter_detour') {
      depth += 1;
      questions = questions.slice(0, depth);
      questions[depth] = section.branchLabel;
      const node: LearnedSectionSummary = { ...section, lane: depth, branchLabel: labelAt(depth) };
      connect(tips[depth - 1], node, 'detour');
      silentlyClosedTip = undefined;
      tips = tips.slice(0, depth);
      tips[depth] = node;
      placed.push(node);
      continue;
    }
    if (event === 'return_to_main' || event === 'advance_main_path') {
      const closedTip = depth > 0 ? tips[depth] : undefined;
      depth = event === 'advance_main_path' ? 0 : Math.max(0, depth - 1);
      questions = questions.slice(0, depth + 1);
      const node: LearnedSectionSummary = { ...section, lane: depth, branchLabel: labelAt(depth) };
      connect(tips[depth], node, depth === 0 ? 'main' : 'detour');
      if (closedTip && closedTip !== tips[depth]) connect(closedTip, node, 'return');
      else closeSilentArc(node);
      silentlyClosedTip = undefined;
      tips = tips.slice(0, depth + 1);
      tips[depth] = node;
      placed.push(node);
      continue;
    }
    const node: LearnedSectionSummary = { ...section, lane: depth, branchLabel: labelAt(depth) };
    connect(tips[depth], node, depth === 0 ? 'main' : 'detour');
    closeSilentArc(node);
    tips[depth] = node;
    placed.push(node);
  }
  return { sections: placed, edges };
}

interface UsageAggregateRow {
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_read_known_turns: number;
  cache_write_known_turns: number;
  cost_usd: number;
  cost_known_turns: number;
  estimated_cost_usd: number;
  turn_count: number;
  has_pre_cutover_turns: number;
}

const USAGE_AGGREGATE_COLUMNS = `
  COALESCE(SUM(tokens_in), 0) AS tokens_in,
  COALESCE(SUM(tokens_out), 0) AS tokens_out,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN 1 ELSE 0 END) AS cache_read_known_turns,
  SUM(CASE WHEN cache_write_tokens IS NOT NULL THEN 1 ELSE 0 END) AS cache_write_known_turns,
  COALESCE(SUM(cost_usd), 0) AS cost_usd,
  SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS cost_known_turns,
  COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL AND cost_estimated = 1 THEN cost_usd ELSE 0 END), 0)
    AS estimated_cost_usd,
  COUNT(*) AS turn_count,
  MAX(CASE WHEN created_at < ? THEN 1 ELSE 0 END) AS has_pre_cutover_turns`;

function emptyUsageRollup(): CourseUsageRollup {
  return {
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheReadKnownTurns: 0,
    cacheWriteKnownTurns: 0,
    costUsd: 0,
    costKnown: false,
    costKnownTurns: 0,
    estimatedCostUsd: 0,
    turnCount: 0,
    hasPreCutoverTurns: false,
  };
}

function mapUsage(row: UsageAggregateRow | undefined): CourseUsageRollup {
  if (!row) return emptyUsageRollup();
  return {
    tokensIn: row.tokens_in ?? 0,
    tokensOut: row.tokens_out ?? 0,
    cacheReadTokens: row.cache_read_tokens ?? 0,
    cacheWriteTokens: row.cache_write_tokens ?? 0,
    cacheReadKnownTurns: row.cache_read_known_turns ?? 0,
    cacheWriteKnownTurns: row.cache_write_known_turns ?? 0,
    costUsd: row.cost_usd ?? 0,
    costKnown: (row.cost_known_turns ?? 0) > 0,
    costKnownTurns: row.cost_known_turns ?? 0,
    estimatedCostUsd: row.estimated_cost_usd ?? 0,
    turnCount: row.turn_count ?? 0,
    hasPreCutoverTurns: (row.has_pre_cutover_turns ?? 0) > 0,
  };
}

function queryCourseUsage(
  db: Database.Database,
  agentGroupId: string,
  nowMs: number,
  errors: CourseReadError[],
): CourseUsageView {
  try {
    const allTime = db
      .prepare(`SELECT ${USAGE_AGGREGATE_COLUMNS} FROM usage_turns WHERE agent_group_id = ?`)
      .get(usageAccountingCutoverAt(), agentGroupId) as UsageAggregateRow | undefined;
    const cutoff = new Date(nowMs - 7 * 86_400_000).toISOString();
    const last7d = db
      .prepare(
        `SELECT ${USAGE_AGGREGATE_COLUMNS}
           FROM usage_turns
          WHERE agent_group_id = ? AND created_at >= ?`,
      )
      .get(usageAccountingCutoverAt(), agentGroupId, cutoff) as UsageAggregateRow | undefined;
    const breakdown = db
      .prepare(
        `SELECT COALESCE(provider, '(unknown)') AS provider,
                COALESCE(model_id, '(unknown)') AS model_id,
                ${USAGE_AGGREGATE_COLUMNS}
           FROM usage_turns
          WHERE agent_group_id = ?
          GROUP BY provider, model_id
          ORDER BY (COALESCE(SUM(tokens_in), 0) + COALESCE(SUM(tokens_out), 0)) DESC,
                   provider ASC, model_id ASC`,
      )
      .all(usageAccountingCutoverAt(), agentGroupId) as Array<
      UsageAggregateRow & { provider: string; model_id: string }
    >;
    return {
      allTime: mapUsage(allTime),
      last7d: mapUsage(last7d),
      byProviderModel: breakdown.map((row) => ({ provider: row.provider, modelId: row.model_id, ...mapUsage(row) })),
    };
  } catch (err) {
    errors.push({
      source: 'usage_turns',
      message: messageOf(err),
      failure: productFailure('course_record_read_failed', {}),
    });
    return { allTime: emptyUsageRollup(), last7d: emptyUsageRollup(), byProviderModel: [] };
  }
}

function queryCourseListUsage(
  db: Database.Database,
  agentGroupIds: string[],
  nowMs: number,
): { byGroup: Map<string, Pick<CourseUsageView, 'allTime' | 'last7d'>>; error: string | null } {
  const byGroup = new Map<string, Pick<CourseUsageView, 'allTime' | 'last7d'>>();
  if (agentGroupIds.length === 0) return { byGroup, error: null };
  const placeholders = agentGroupIds.map(() => '?').join(', ');
  const rowMap = (rows: Array<UsageAggregateRow & { agent_group_id: string }>): Map<string, CourseUsageRollup> =>
    new Map(rows.map((row) => [row.agent_group_id, mapUsage(row)]));
  try {
    const allTime = rowMap(
      db
        .prepare(
          `SELECT agent_group_id, ${USAGE_AGGREGATE_COLUMNS}
             FROM usage_turns
            WHERE agent_group_id IN (${placeholders})
            GROUP BY agent_group_id`,
        )
        .all(usageAccountingCutoverAt(), ...agentGroupIds) as Array<UsageAggregateRow & { agent_group_id: string }>,
    );
    const cutoff = new Date(nowMs - 7 * 86_400_000).toISOString();
    const last7d = rowMap(
      db
        .prepare(
          `SELECT agent_group_id, ${USAGE_AGGREGATE_COLUMNS}
             FROM usage_turns
            WHERE agent_group_id IN (${placeholders}) AND created_at >= ?
            GROUP BY agent_group_id`,
        )
        .all(usageAccountingCutoverAt(), ...agentGroupIds, cutoff) as Array<
        UsageAggregateRow & { agent_group_id: string }
      >,
    );
    for (const id of agentGroupIds) {
      byGroup.set(id, {
        allTime: allTime.get(id) ?? emptyUsageRollup(),
        last7d: last7d.get(id) ?? emptyUsageRollup(),
      });
    }
    return { byGroup, error: null };
  } catch (err) {
    return { byGroup, error: messageOf(err) };
  }
}

function isLearnerVisibleMessage(content: string): boolean {
  const visible = parseVisibleText(content);
  return visible !== null && !visible.synthetic;
}

function listItem(
  resolved: ResolvedCourse,
  db: Database.Database,
  learnedSectionCount: number,
  usage: Pick<CourseUsageView, 'allTime' | 'last7d'>,
  studyTime: CourseStudyTime,
): CourseListItem {
  const position = currentPosition(resolved, db);
  return {
    courseKey: resolved.group.id,
    title: resolved.title,
    planMode: resolved.planMode,
    lifecycleStatus: resolved.lifecycleStatus,
    purpose: resolved.purpose,
    currentPosition: position,
    learnedSectionCount,
    usage,
    studyTime,
    updatedAt: position.updatedAt ?? resolved.course?.updated_at ?? resolved.group.created_at,
    readErrors: [...resolved.errors],
  };
}

export function queryCourseList(deps: QueryDeps = {}): CourseListResponse {
  const db = deps.db ?? getDb();
  const groups = deps.groups ?? getAllAgentGroups();
  const loadAdapter = deps.loadAdapter ?? loadLearningDomainAdapter;
  const courses: CourseListItem[] = [];
  const nowMs = deps.nowMs ?? Date.now();
  const listUsage = queryCourseListUsage(
    db,
    groups.map((group) => group.id),
    nowMs,
  );

  for (const group of groups) {
    let adapter: LearningDomainAdapter | null = null;
    const errors: CourseReadError[] = [];
    try {
      adapter = loadAdapter(group);
    } catch (err) {
      errors.push({
        source: 'learning-domain.json',
        message: messageOf(err),
        failure: productFailure('course_record_read_failed', {}),
      });
    }
    const rows = loadCourseRows(db, group.id);
    if (!adapter && rows.length === 0) continue;
    const resolved = resolveCourse(group, adapter, db, errors);
    if (listUsage.error)
      resolved.errors.push({
        source: 'usage_turns',
        message: listUsage.error,
        failure: productFailure('course_record_read_failed', {}),
      });
    const sessions = courseSessions(db, group.id);
    const sections = scanSections(resolved, sessions, db, deps.sessionDirFor ?? sessionDir, nowMs).visible;
    const usage = listUsage.byGroup.get(group.id) ?? {
      allTime: emptyUsageRollup(),
      last7d: emptyUsageRollup(),
    };
    const study = courseStudyTime(sessions, deps.sessionDirFor ?? sessionDir, isLearnerVisibleMessage, nowMs);
    courses.push(listItem(resolved, db, sections.length, usage, study));
  }

  courses.sort((a, b) => {
    const aTime = a.updatedAt ?? '';
    const bTime = b.updatedAt ?? '';
    return bTime.localeCompare(aTime) || a.title.localeCompare(b.title) || a.courseKey.localeCompare(b.courseKey);
  });
  return { courses, usageAccountingCutoverAt: usageAccountingCutoverAt() };
}

export function queryCourseSections(
  courseKey: string,
  deps: QueryDeps = {},
): {
  sections: LearnedSectionSummary[];
  sessions: CourseSessionRow[];
  learnerKey: string | null;
  readErrors: CourseReadError[];
} | null {
  if (!courseKey) return null;
  const db = deps.db ?? getDb();
  const resolved = resolveCourseByKey(courseKey, deps);
  if (!resolved) return null;
  const sessions = courseSessions(db, courseKey);
  const graph = buildLearningGraph(
    scanSections(resolved, sessions, db, deps.sessionDirFor ?? sessionDir, deps.nowMs ?? Date.now()).replay,
  );
  return {
    sections: graph.sections,
    sessions,
    learnerKey: resolved.learnerKey,
    readErrors: [...resolved.errors],
  };
}

export function queryCourseDetail(courseKey: string, deps: QueryDeps = {}): CourseDetailResponse | null {
  if (!courseKey) return null;
  const db = deps.db ?? getDb();
  const resolved = resolveCourseByKey(courseKey, deps);
  if (!resolved) return null;
  const sessions = courseSessions(db, courseKey);
  const graph = buildLearningGraph(
    scanSections(resolved, sessions, db, deps.sessionDirFor ?? sessionDir, deps.nowMs ?? Date.now()).replay,
  );
  const sections = graph.sections;
  const position = currentPosition(resolved, db);
  const usage = queryCourseUsage(db, courseKey, deps.nowMs ?? Date.now(), resolved.errors);
  const studyTime = courseStudyTime(
    sessions,
    deps.sessionDirFor ?? sessionDir,
    isLearnerVisibleMessage,
    deps.nowMs ?? Date.now(),
  );
  const stages = resolved.learnerKey
    ? getLearningCourseStages(courseKey, resolved.learnerKey, db).map((stage): CourseStageView => ({
        id: stage.id,
        stageKey: stage.stage_key,
        ordinal: stage.ordinal,
        title: stage.title,
        status: stage.status,
        entryKind: stage.entry_kind,
        exitKind: stage.exit_kind,
        purpose: stage.purpose,
        outcomeCount: stage.outcomes.length,
        moduleCount: stage.main_path.length,
        transitionReason: stage.transition_reason,
        startedAt: stage.started_at,
        endedAt: stage.ended_at,
      }))
    : [];
  return {
    courseKey,
    usageAccountingCutoverAt: usageAccountingCutoverAt(),
    title: resolved.title,
    planMode: resolved.planMode,
    lifecycleStatus: resolved.lifecycleStatus,
    purpose: resolved.purpose,
    currentPosition: position,
    learnedSectionCount: sections.length,
    studyTime,
    updatedAt: position.updatedAt ?? resolved.course?.updated_at ?? resolved.group.created_at,
    readErrors: [...resolved.errors],
    learnerKey: resolved.learnerKey,
    outcomes: resolved.outcomes,
    mainPath: resolved.mainPath,
    preferences: resolved.preferences,
    teachingGuidance: resolved.adapter?.representation_rules ?? [],
    correctionGuidance: resolved.adapter?.evidence_rules ?? [],
    latestRevisionSummary: resolved.course?.latest_revision_summary || null,
    activeStage: stages.find((stage) => stage.status === 'active') ?? null,
    stages,
    usage,
    sections,
    edges: graph.edges,
  };
}

export function parseVisibleText(
  raw: string,
): { text: string; synthetic: boolean; voiceScene: Array<{ speaker: string; text: string }> | null } | null {
  const reply = parseTutorReply(raw);
  return reply && reply.text ? { text: reply.text, synthetic: reply.synthetic, voiceScene: reply.voiceScene } : null;
}

function isSafeSentFileName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
}

const SENT_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

export function parseTutorReply(raw: string): {
  text: string;
  synthetic: boolean;
  voiceScene: Array<{ speaker: string; text: string }> | null;
  files: CourseSentFile[];
} | null {
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const synthetic =
    typeof payload.type === 'string' && payload.type.startsWith('learning_') && payload.type !== 'learning_turn';
  const text =
    typeof payload.text === 'string' ? payload.text : typeof payload.markdown === 'string' ? payload.markdown : '';
  const voiceReply = isRecord(payload.voice_reply) ? payload.voice_reply : null;
  const voiceScene = Array.isArray(voiceReply?.scene)
    ? voiceReply.scene.flatMap((turn) =>
        isRecord(turn) && typeof turn.speaker === 'string' && typeof turn.text === 'string'
          ? [{ speaker: turn.speaker, text: turn.text }]
          : [],
      )
    : null;
  const files: CourseSentFile[] = [];
  for (const name of Array.isArray(payload.files) ? payload.files : []) {
    if (typeof name !== 'string' || !isSafeSentFileName(name) || files.some((file) => file.name === name)) continue;
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 ? name.slice(dot).toLowerCase() : '';
    files.push({ name, kind: SENT_IMAGE_EXTENSIONS.has(extension) ? 'image' : 'file' });
  }
  const shown = text.trim() ? text : '';
  if (!shown && files.length === 0) return null;
  return { text: shown, synthetic, voiceScene, files };
}

export function attachTurnFigures(
  outbound: Database.Database,
  tutorRows: Array<CourseConversationMessage & { seq: number }>,
  sourceMessageId: string,
  inboundCreatedAt: string | null,
): void {
  if (tutorRows.length === 0) return;
  const toMs = (value: string | null): number => (value ? Date.parse(value) : Number.NaN);
  const firstReplyMs = toMs(tutorRows[0].createdAt);
  const lastReplyMs = toMs(tutorRows[tutorRows.length - 1].createdAt);
  if (Number.isNaN(firstReplyMs) || Number.isNaN(lastReplyMs)) return;
  let lowerMs = toMs(inboundCreatedAt);
  if (Number.isNaN(lowerMs)) return;
  const previous = outbound
    .prepare(
      `SELECT timestamp FROM messages_out
        WHERE kind IN ('chat', 'chat-sdk') AND in_reply_to IS NOT NULL AND in_reply_to <> ?
          AND timestamp < ?
        ORDER BY timestamp DESC LIMIT 1`,
    )
    .get(sourceMessageId, tutorRows[0].createdAt) as { timestamp: string } | undefined;
  const previousMs = toMs(previous?.timestamp ?? null);
  if (!Number.isNaN(previousMs) && previousMs > lowerMs) lowerMs = previousMs;
  const widgetRows = outbound
    .prepare(
      `SELECT id, seq, timestamp, kind, content, in_reply_to
         FROM messages_out
        WHERE kind = 'widget_attachment' AND in_reply_to IS NULL
        ORDER BY timestamp ASC, seq ASC, id ASC`,
    )
    .all() as OutboundRow[];
  for (const row of widgetRows) {
    const at = toMs(row.timestamp);
    if (Number.isNaN(at) || at > lastReplyMs || at < lowerMs) continue;
    let content: unknown;
    try {
      content = JSON.parse(row.content);
    } catch {
      continue;
    }
    if (!isRecord(content) || typeof content.widget_id !== 'string' || !content.widget_id) continue;
    const target = tutorRows.find((candidate) => toMs(candidate.createdAt) >= at);
    if (!target) continue;
    const title =
      typeof content.title === 'string' && content.title.trim()
        ? content.title.trim()
        : typeof content.caption === 'string'
          ? content.caption.trim()
          : '';
    (target.figures ??= []).push({ widgetId: content.widget_id, title });
  }
}

export function queryCourseSectionDetail(
  courseKey: string,
  sectionId: string,
  deps: QueryDeps = {},
): CourseSectionDetailResponse | null {
  if (!courseKey || !sectionId) return null;
  const detail = queryCourseDetail(courseKey, deps);
  if (!detail) return null;
  const section = detail.sections.find((candidate) => candidate.id === sectionId);
  if (!section) return null;
  const db = deps.db ?? getDb();
  const session = courseSessions(db, courseKey).find((candidate) => candidate.id === section.sessionId);
  if (!session) return null;

  const errors = [...detail.readErrors];
  const directory = (deps.sessionDirFor ?? sessionDir)(session.agent_group_id, session.id);
  const conversation: Array<CourseConversationMessage & { seq: number }> = [];
  let receipts: ReadonlyMap<string, DeliveryReceipt> = new Map();
  if (section.sourceMessageId) {
    let sourceInboundAt: string | null = null;
    let inbound: Database.Database | null = null;
    try {
      inbound = openSessionDatabase(`${directory}/inbound.db`);
      receipts = readDeliveryReceipts(inbound);
      const row = inbound
        .prepare(
          `SELECT id, seq, timestamp, kind, content
             FROM messages_in
            WHERE id = ? AND kind IN ('chat', 'chat-sdk')`,
        )
        .get(section.sourceMessageId) as InboundRow | undefined;
      sourceInboundAt = row?.timestamp ?? null;
      const parsed = row ? parseVisibleText(row.content) : null;
      if (row && parsed && !parsed.synthetic) {
        conversation.push({
          id: row.id,
          role: 'learner',
          kind: row.kind,
          createdAt: row.timestamp,
          text: parsed.text,
          voiceScene: parsed.voiceScene,
          seq: row.seq,
        });
      }
    } catch (err) {
      errors.push({
        source: `session:${session.id}:inbound.db`,
        message: messageOf(err),
        failure: productFailure('course_record_read_failed', {}),
      });
    } finally {
      inbound?.close();
    }

    let outbound: Database.Database | null = null;
    try {
      outbound = openSessionDatabase(`${directory}/outbound.db`);
      const rows = outbound
        .prepare(
          `SELECT id, seq, timestamp, kind, content, in_reply_to
             FROM messages_out
            WHERE in_reply_to = ? AND kind IN ('chat', 'chat-sdk')
            ORDER BY timestamp ASC, seq ASC, id ASC`,
        )
        .all(section.sourceMessageId) as OutboundRow[];
      const tutorRows: Array<CourseConversationMessage & { seq: number }> = [];
      const deliveryOf = sessionReplyDelivery(receipts, outbound, deps.nowMs ?? Date.now());
      for (const row of rows) {
        const parsed = parseTutorReply(row.content);
        if (!parsed || parsed.synthetic || deliveryOf(row) !== 'delivered') continue;
        tutorRows.push({
          id: row.id,
          role: 'tutor',
          kind: row.kind,
          createdAt: row.timestamp,
          text: parsed.text,
          voiceScene: parsed.voiceScene,
          ...(parsed.files.length > 0 ? { files: parsed.files } : {}),
          seq: row.seq,
        });
      }
      attachTurnFigures(outbound, tutorRows, section.sourceMessageId, sourceInboundAt);
      conversation.push(...tutorRows);
    } catch (err) {
      errors.push({
        source: `session:${session.id}:outbound.db`,
        message: messageOf(err),
        failure: productFailure('course_record_read_failed', {}),
      });
    } finally {
      outbound?.close();
    }
  }

  conversation.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq || a.id.localeCompare(b.id));
  return {
    courseKey,
    section,
    conversation: conversation.map(({ seq: _seq, ...message }) => message),
    readErrors: errors,
  };
}
