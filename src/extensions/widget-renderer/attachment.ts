import { log } from '../../shared/log.js';

export interface WidgetAttachmentEndpoints {
  readonly serviceUrl: string;
  readonly publicBaseUrl?: string;
  readonly readPng?: (widgetId: string, publicationId?: string) => Promise<Response>;
}

export interface RenderedWidgetAttachment {
  readonly text: string;
  readonly files: readonly { readonly filename: string; readonly data: Buffer; readonly mimeType: string }[];
}

export async function renderWidgetAttachment(
  content: Readonly<Record<string, unknown>>,
  endpoints: WidgetAttachmentEndpoints,
): Promise<RenderedWidgetAttachment> {
  const widgetId = String(content.widget_id ?? '');
  const publicationId = typeof content.publication_id === 'string' ? content.publication_id : undefined;
  const caption = typeof content.caption === 'string' ? content.caption.trim() : '';
  const publicationQuery = publicationId ? `?publication=${encodeURIComponent(publicationId)}` : '';
  const pngUrl = `${endpoints.serviceUrl}/api/widgets/${widgetId}.png${publicationQuery}`;
  const linkBase = endpoints.publicBaseUrl || endpoints.serviceUrl;
  const widgetUrl = `${linkBase}/widget/${widgetId}`;

  let response: Response;
  try {
    response = endpoints.readPng ? await endpoints.readPng(widgetId, publicationId) : await fetch(pngUrl);
  } catch (err) {
    log.warn('widget_attachment png fetch failed', { widget_id: widgetId, err: (err as Error).message });
    throw new Error(`widget final screenshot unavailable: ${(err as Error).message}`, { cause: err });
  }
  if (!response.ok) {
    const responseText = (await response.text().catch(() => '')).slice(0, 300);
    log.warn('widget_attachment png fetch returned non-2xx', { widget_id: widgetId, status: response.status });
    throw new Error(
      `widget final screenshot unavailable (HTTP ${response.status}${responseText ? `: ${responseText}` : ''})`,
    );
  }
  let pngBytes: Buffer;
  try {
    pngBytes = Buffer.from(await response.arrayBuffer());
  } catch (err) {
    log.warn('widget_attachment png body read failed', { widget_id: widgetId, err: (err as Error).message });
    throw new Error(`widget final screenshot unavailable: ${(err as Error).message}`, { cause: err });
  }

  return {
    text: caption ? `${caption}\n${widgetUrl}` : widgetUrl,
    files: [{ filename: 'widget.png', data: pngBytes, mimeType: 'image/png' }],
  };
}
