import { getDb, hasTable } from '../../shared/db/connection.js';
import {
  getWidget,
  listWidgets,
  countWidgets,
  currentWidgetId,
  type WidgetCounts,
  softDeleteWidget,
  type WidgetOrigin,
  type WidgetOriginFilter,
  type WidgetRow,
  type WidgetStatus,
} from './db.js';
import type { WidgetArtifactKind } from './visual-contract-validation.js';

export interface WidgetGalleryEntry {
  id: string;
  title: string | null;
  description: string | null;
  createdAt: number;
  status: WidgetStatus;
  createdByAgentGroup: string;
  createdBySession: string | null;
  origin: WidgetOrigin;
  artifactKind: WidgetArtifactKind | null;
  replacesWidgetId: string | null;
  replacedByWidgetId: string | null;
}

export interface WidgetGalleryPage {
  widgets: WidgetGalleryEntry[];
  nextCursor: string | null;
  counts: WidgetCounts;
}

export interface WidgetGalleryQuery {
  limit?: number;
  cursor?: string | null;
  agentGroupId?: string;
  origin?: WidgetOriginFilter;
}

export type WidgetGalleryLookup =
  { state: 'found'; widget: WidgetGalleryEntry } | { state: 'deleted' } | { state: 'not-found' };

export interface WidgetDeleteResult {
  found: boolean;
  alreadyDeleted: boolean;
  title: string | null;
}

function toGalleryEntry(widget: WidgetRow, currentId: string = widget.id): WidgetGalleryEntry {
  return {
    id: widget.id,
    title: widget.title,
    description: widget.description,
    createdAt: widget.createdAt,
    status: widget.status,
    createdByAgentGroup: widget.createdByAgentGroup,
    createdBySession: widget.createdBySession,
    origin: widget.origin,
    artifactKind: widget.artifactKind,
    replacesWidgetId: widget.replacesWidgetId,
    replacedByWidgetId: currentId === widget.id ? null : currentId,
  };
}

let changeSignal: (() => void) | undefined;

export function bindWidgetChangeSignal(signal: () => void): void {
  changeSignal = signal;
}

export const widgetService = Object.freeze({
  listGallery(query: WidgetGalleryQuery = {}): WidgetGalleryPage {
    const db = getDb();
    if (!hasTable(db, 'widgets'))
      return { widgets: [], nextCursor: null, counts: { total: 0, byAgentGroup: {}, names: {} } };
    const origin = query.origin ?? 'agent';
    const page = listWidgets(db, {
      agentGroupId: query.agentGroupId,
      limit: query.limit,
      cursor: query.cursor ?? null,
      origin,
    });
    return {
      widgets: page.widgets.map((widget) => toGalleryEntry(widget)),
      nextCursor: page.nextCursor,
      counts: countWidgets(db, origin),
    };
  },

  getGalleryEntry(widgetId: string): WidgetGalleryLookup {
    const db = getDb();
    if (!hasTable(db, 'widgets')) return { state: 'not-found' };
    const widget = getWidget(db, widgetId);
    if (!widget) return { state: 'not-found' };
    if (widget.status === 'deleted') return { state: 'deleted' };
    return { state: 'found', widget: toGalleryEntry(widget, currentWidgetId(db, widget.id)) };
  },

  softDelete(widgetId: string): WidgetDeleteResult {
    const result = softDeleteWidget(getDb(), widgetId);
    if (result.found && !result.alreadyDeleted) changeSignal?.();
    return result;
  },
});
