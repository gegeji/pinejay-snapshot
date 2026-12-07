import { useMessage } from '../i18n';
import { productFailure, type ProductFailure } from '../../../src/shared/i18n/product-errors';
import { ApiError, httpError } from '../lib/apiError';
import { useCallback, useEffect, useRef, useState } from 'react';

import { apiFetch } from '../lib/apiFetch.js';

export interface CourseReadError {
  source: string;
  message: string;
  failure?: ProductFailure;
}

export interface CourseCurrentPosition {
  state: 'planning' | 'awaiting_start_confirmation' | 'active' | 'unknown';
  pathEntryId: string | null;
  pathEntryLabel: string | null;
  focusOutcomes: Array<{ id: string; label: string }>;
  detourQuestion: string | null;
  lastDeliverySummary: string | null;
  updatedAt: string | null;
}

export interface CourseListItem {
  courseKey: string;
  title: string;
  planMode: 'runtime' | 'static' | 'unknown';
  lifecycleStatus: CourseCurrentPosition['state'];
  purpose: string;
  currentPosition: CourseCurrentPosition;
  learnedSectionCount: number;
  usage: {
    allTime: CourseUsageRollup;
    last7d: CourseUsageRollup;
  };
  studyTime?: { last7dMinutes: number | null };
  updatedAt: string | null;
  readErrors: CourseReadError[];
}

export interface CourseListResponse {
  courses: CourseListItem[];
  usageAccountingCutoverAt?: string;
}

export interface CourseOutcome {
  id: string;
  description: string;
}

export interface CoursePathEntry {
  id: string;
  label: string;
  description: string | null;
  concepts: string[];
}

export interface CourseStage {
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
  hasPreCutoverTurns?: boolean;
}

export interface CourseUsageBreakdown extends CourseUsageRollup {
  provider: string;
  modelId: string;
}

export interface CourseDetail extends CourseListItem {
  usageAccountingCutoverAt?: string;
  learnerKey: string | null;
  outcomes: CourseOutcome[];
  mainPath: CoursePathEntry[];
  preferences: string[];
  teachingGuidance: string[];
  correctionGuidance: string[];
  latestRevisionSummary: string | null;
  activeStage: CourseStage | null;
  stages: CourseStage[];
  usage: {
    allTime: CourseUsageRollup;
    last7d: CourseUsageRollup;
    byProviderModel: CourseUsageBreakdown[];
  };
  sections: LearnedSectionSummary[];
  edges: LearnedSectionEdge[];
}

export interface CourseConversationMessage {
  id: string;
  role: 'learner' | 'tutor';
  kind: string;
  createdAt: string;
  text: string;
  voiceScene?: Array<{ speaker: string; text: string }> | null;
  figures?: Array<{ widgetId: string; title: string }>;
  files?: CourseSentFile[];
}

export interface CourseSentFile {
  name: string;
  kind: 'image' | 'file';
}

export interface CourseSectionDetail {
  courseKey: string;
  section: LearnedSectionSummary;
  conversation: CourseConversationMessage[];
  readErrors: CourseReadError[];
}

interface AsyncState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  failure: ProductFailure | null;
  status: number | null;
  refresh: () => Promise<void>;
}

function useCourseFetch<T>(url: string): AsyncState<T> {
  const m = useMessage();
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ProductFailure | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const requestId = useRef(0);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    try {
      const response = await apiFetch(url);
      if (!response.ok) throw await httpError(response);
      const next = (await response.json()) as T;
      if (id !== requestId.current) return;
      setData(next);
      setFailure(null);
      setStatus(null);
    } catch (err) {
      if (id !== requestId.current) return;
      setFailure(err instanceof ApiError ? err.failure : productFailure('course_read_failed', {}));
      setStatus(err instanceof ApiError ? err.status : null);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    void refresh();
    return () => {
      requestId.current += 1;
    };
  }, [refresh]);

  return { data, loading, error: failure ? m(failure.message) : null, failure, status, refresh };
}

export function useCourses(): {
  courses: CourseListItem[];
  usageAccountingCutoverAt: string | undefined;
  loading: boolean;
  error: string | null;
  failure: ProductFailure | null;
  status: number | null;
  refresh: () => Promise<void>;
} {
  const state = useCourseFetch<CourseListResponse>('/api/runtime-board/courses');
  return {
    courses: state.data?.courses ?? [],
    usageAccountingCutoverAt: state.data?.usageAccountingCutoverAt,
    loading: state.loading,
    error: state.error,
    failure: state.failure,
    status: state.status,
    refresh: state.refresh,
  };
}

export function useCourseDetail(courseKey: string): AsyncState<CourseDetail> {
  return useCourseFetch<CourseDetail>(`/api/runtime-board/courses/${encodeURIComponent(courseKey)}`);
}

export function useCourseSectionDetail(courseKey: string, sectionId: string | null): AsyncState<CourseSectionDetail> {
  const m = useMessage();
  const url = sectionId
    ? `/api/runtime-board/courses/${encodeURIComponent(courseKey)}/sections/${encodeURIComponent(sectionId)}`
    : '';
  const [data, setData] = useState<CourseSectionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<ProductFailure | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const requestId = useRef(0);

  const refresh = useCallback(async () => {
    if (!url) {
      setData(null);
      setLoading(false);
      setFailure(null);
      setStatus(null);
      return;
    }
    const id = ++requestId.current;
    setLoading(true);
    try {
      const response = await apiFetch(url);
      if (!response.ok) throw await httpError(response);
      const next = (await response.json()) as CourseSectionDetail;
      if (id !== requestId.current) return;
      setData(next);
      setFailure(null);
      setStatus(null);
    } catch (err) {
      if (id !== requestId.current) return;
      setFailure(err instanceof ApiError ? err.failure : productFailure('course_read_failed', {}));
      setStatus(err instanceof ApiError ? err.status : null);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    setData(null);
    if (url) void refresh();
    return () => {
      requestId.current += 1;
    };
  }, [refresh, url]);

  return { data, loading, error: failure ? m(failure.message) : null, failure, status, refresh };
}
