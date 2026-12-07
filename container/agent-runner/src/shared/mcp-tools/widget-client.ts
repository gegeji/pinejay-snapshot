import { getDeliveredMessage, writeMessageOutIdempotent } from '../../core/db/messages-out.js';
import { getSessionRouting } from '../../core/db/session-routing.js';
import { deriveHostUrl } from './host-fetch.js';

const DEFAULT_HOST_WIDGET_URL = 'http://host.docker.internal:3001/widgets';

export function widgetBaseUrl(): string {
  return deriveHostUrl(
    'NANOCLAW_HOST_WIDGET_URL',
    DEFAULT_HOST_WIDGET_URL,
    (url) => {
      url.pathname = '/widgets';
      url.search = '';
      url.hash = '';
    },
    (resolved) => resolved.replace(/\/$/, ''),
  );
}

export interface CreateWidgetInput {
  title?: string;
  description?: string;
  html: string;
  initialState?: unknown;
  directionId?: string;
  replacesWidgetId?: string;
}

export type WidgetClientResult<T> = T | { error: string; code?: string };

export const SOFT_WIDGET_REJECTION_CODES = new Set([
  'THEME_TOKEN_REQUIRED',
  'VISUAL_CONTRACT_INVALID',
  'FINALIZED',
  'DIRECTION_INVALID',
  'DIRECTION_NOT_FOUND',
  'DIRECTION_REQUIRED',
  'DIRECTION_REDRAWN',
  'DESIGN_CASE_INVALID',
  'DESIGN_CASE_NOT_RULED',
  'DESIGN_CASE_ALREADY_SUBMITTED',
  'DESIGN_CASE_ALREADY_RULED',
  'REPLACEMENT_INVALID',
  'REPLACED_UNAVAILABLE',
]);

export async function parseHostError(response: Response): Promise<{ code?: string; message: string } | null> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };
    if (typeof body.error?.message === 'string') {
      return {
        message: body.error.message,
        ...(typeof body.error.code === 'string' ? { code: body.error.code } : {}),
      };
    }
  } catch {}
  return null;
}

export async function parseHostErrorMessage(response: Response): Promise<string | null> {
  return (await parseHostError(response))?.message ?? null;
}

async function hostError(response: Response, operation: string): Promise<{ error: string; code?: string }> {
  const parsed = await parseHostError(response);
  return {
    error: parsed?.message ?? `host ${operation} returned ${response.status}`,
    ...(parsed?.code ? { code: parsed.code } : {}),
  };
}

export function widgetWriteHeaders(base: Record<string, string> = {}): Record<string, string> {
  const bearer = process.env.NANOCLAW_WIDGET_WRITE_BEARER;
  return bearer ? { ...base, Authorization: `Bearer ${bearer}` } : base;
}

export async function createWidget(
  base: string,
  agentGroupId: string,
  sessionId: string | undefined,
  input: CreateWidgetInput,
): Promise<WidgetClientResult<{ id: string; url: string }>> {
  const r = await fetch(`${base}/api/widgets`, {
    method: 'POST',
    headers: widgetWriteHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      agentGroupId,
      sessionId: sessionId ?? null,
      title: input.title,
      description: input.description,
      html: input.html,
      initialState: input.initialState,
      directionId: input.directionId,
      replacesWidgetId: input.replacesWidgetId,
    }),
  });
  if (!r.ok) return hostError(r, 'POST');
  return (await r.json()) as { id: string; url: string };
}

export interface WidgetPublication {
  id: string;
  htmlRevision: number;
  stateVersion: number;
  attachmentMessageId: string;
}

export async function publishWidget(
  base: string,
  widgetId: string,
  html?: string,
  declinedAdvice?: Array<{ id: string; note: string }>,
): Promise<
  WidgetClientResult<{
    created: boolean;
    attachmentOwner: boolean;
    publication: WidgetPublication;
    replaced: ReplacedWidget | null;
  }>
> {
  const r = await fetch(`${base}/api/widgets/${widgetId}/finalize`, {
    method: 'POST',
    headers: widgetWriteHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      ...(html === undefined ? {} : { html }),
      ...(declinedAdvice?.length ? { declinedAdvice } : {}),
    }),
  });
  if (!r.ok) return hostError(r, 'finalize');
  const body = (await r.json()) as {
    didFinalize?: boolean;
    attachmentOwner?: boolean;
    publication?: Partial<WidgetPublication>;
    replaced?: Partial<ReplacedWidget>;
  };
  const publication = body.publication;
  if (
    !publication ||
    typeof publication.id !== 'string' ||
    typeof publication.attachmentMessageId !== 'string' ||
    typeof publication.htmlRevision !== 'number' ||
    typeof publication.stateVersion !== 'number'
  ) {
    return { error: 'host finalize response omitted the publication record' };
  }
  return {
    created: body.didFinalize === true,
    attachmentOwner: body.attachmentOwner !== false,
    publication: publication as WidgetPublication,
    replaced:
      typeof body.replaced?.widgetId === 'string'
        ? {
            widgetId: body.replaced.widgetId,
            attachmentMessageId: body.replaced.attachmentMessageId ?? null,
            sessionId: body.replaced.sessionId ?? null,
          }
        : null,
  };
}

export function emitWidgetAttachment(
  widgetId: string,
  publication: WidgetPublication,
  title: string | undefined,
): boolean {
  const routing = getSessionRouting();
  const result = writeMessageOutIdempotent({
    id: publication.attachmentMessageId,
    kind: 'widget_attachment',
    platform_id: routing.platform_id,
    channel_type: routing.channel_type,
    thread_id: routing.thread_id,
    content: JSON.stringify({ widget_id: widgetId, publication_id: publication.id, title }),
  });
  return !result.deduped;
}

export interface WidgetImage {
  widgetId: string;
  attachmentMessageId: string | null;
  sessionId: string | null;
}

export type ReplacedWidget = WidgetImage;

/** Telegram lets a bot delete its own messages for 48 hours; an hour is kept in hand. */
export const TELEGRAM_DELETE_WINDOW_MS = 47 * 60 * 60 * 1000;

export type WidgetImageOutcome = 'deleting' | 'other-session' | 'not-delivered' | 'too-old' | 'unsupported-channel';

export function deleteWidgetImage(image: WidgetImage, now: number = Date.now()): WidgetImageOutcome {
  if (!image.attachmentMessageId || image.sessionId !== (process.env.NANOCLAW_SESSION_ID ?? null)) {
    return 'other-session';
  }
  const sent = getDeliveredMessage(image.attachmentMessageId);
  if (!sent || !sent.platformId) return 'not-delivered';
  if (sent.channelType !== 'telegram') return 'unsupported-channel';
  if (now - sent.deliveredAt > TELEGRAM_DELETE_WINDOW_MS) return 'too-old';
  writeMessageOutIdempotent({
    id: `${image.attachmentMessageId}-delete`,
    kind: 'chat',
    platform_id: sent.platformId,
    channel_type: sent.channelType,
    thread_id: sent.threadId,
    content: JSON.stringify({ operation: 'delete', messageId: sent.platformMessageId }),
  });
  return 'deleting';
}

export interface WithdrawnWidget {
  widgetIds: string[];
  title: string | null;
  alreadyWithdrawn: boolean;
  images: WidgetImage[];
}

export async function withdrawWidget(
  base: string,
  widgetId: string,
  agentGroupId: string,
): Promise<WidgetClientResult<WithdrawnWidget>> {
  const r = await fetch(`${base}/api/widgets/${widgetId}/withdraw`, {
    method: 'POST',
    headers: widgetWriteHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ agentGroupId }),
  });
  if (!r.ok) return hostError(r, 'withdraw');
  const body = (await r.json()) as Partial<WithdrawnWidget>;
  if (!Array.isArray(body.widgetIds) || !Array.isArray(body.images)) {
    return { error: 'host withdraw response omitted the withdrawn versions' };
  }
  return {
    widgetIds: body.widgetIds,
    title: body.title ?? null,
    alreadyWithdrawn: body.alreadyWithdrawn === true,
    images: body.images,
  };
}
