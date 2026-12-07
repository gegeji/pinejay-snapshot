import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderWidgetAttachment } from './attachment.js';

const SERVICE = 'http://127.0.0.1:3010';
const originalFetch = globalThis.fetch;

function stubFetch(response: () => Response | Promise<Response>): string[] {
  const urls: string[] = [];
  globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
    urls.push(String(url));
    return response();
  }) as unknown as typeof fetch;
  return urls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('renderWidgetAttachment', () => {
  it("fetches the publication's fixed PNG and links the interactive viewer", async () => {
    const urls = stubFetch(() => new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47]), { status: 200 }));
    const publicationId = `pub_${'a'.repeat(32)}`;
    const rendered = await renderWidgetAttachment(
      { widget_id: 'widget_abc', publication_id: publicationId },
      { serviceUrl: SERVICE },
    );
    expect(urls).toEqual([`${SERVICE}/api/widgets/widget_abc.png?publication=${publicationId}`]);
    expect(rendered.text).toBe(`${SERVICE}/widget/widget_abc`);
    expect(rendered.files).toHaveLength(1);
    expect(rendered.files[0]).toMatchObject({ filename: 'widget.png', mimeType: 'image/png' });
    expect(rendered.files[0].data[0]).toBe(0x89);
  });

  it('keeps an explicit caption, never the authoring title, and uses the public link base', async () => {
    const urls = stubFetch(() => new Response(Buffer.from('png'), { status: 200 }));
    const rendered = await renderWidgetAttachment(
      { widget_id: 'widget_abc', title: 'Side-by-side comparison', caption: ' A demo ' },
      { serviceUrl: SERVICE, publicBaseUrl: 'https://claw.example' },
    );
    expect(urls).toEqual([`${SERVICE}/api/widgets/widget_abc.png`]);
    expect(rendered.text).toBe('A demo\nhttps://claw.example/widget/widget_abc');
    expect(rendered.text).not.toContain('Side-by-side');
  });

  it('reads the PNG in process when the service offers a reader, without any HTTP request', async () => {
    const urls = stubFetch(() => new Response('unexpected', { status: 500 }));
    const reads: Array<[string, string | undefined]> = [];
    const rendered = await renderWidgetAttachment(
      { widget_id: 'widget_abc', publication_id: 'pub_1' },
      {
        serviceUrl: SERVICE,
        readPng: async (widgetId, publicationId) => {
          reads.push([widgetId, publicationId]);
          return new Response(Buffer.from([0x89, 0x50]), { status: 200 });
        },
      },
    );
    expect(urls).toEqual([]);
    expect(reads).toEqual([['widget_abc', 'pub_1']]);
    expect(rendered.files[0].data[0]).toBe(0x89);
  });

  it('throws once, without quoting itself, when the PNG is unavailable', async () => {
    stubFetch(() => new Response('renderer busy', { status: 503 }));
    await expect(renderWidgetAttachment({ widget_id: 'widget_abc' }, { serviceUrl: SERVICE })).rejects.toThrow(
      'widget final screenshot unavailable (HTTP 503: renderer busy)',
    );
    stubFetch(() => {
      throw new TypeError('fetch failed');
    });
    await expect(renderWidgetAttachment({ widget_id: 'widget_abc' }, { serviceUrl: SERVICE })).rejects.toThrow(
      'widget final screenshot unavailable: fetch failed',
    );
  });
});
