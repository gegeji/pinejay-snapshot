import { describe, expect, test } from 'vitest';

import { buildRenderPage } from './render-page.js';

const streamingWidget = {
  id: 'widget_review',
  title: 'Review draft',
  html: '<script>document.body.dataset.ready = "yes"</script>',
  isStreaming: true,
  theme: 'light' as const,
};

describe('buildRenderPage review mode', () => {
  const reviewPage = buildRenderPage(streamingWidget, 'review');
  const rasterizePage = buildRenderPage(streamingWidget, 'rasterize');

  test('uses a bare iframe without user-facing chrome', () => {
    expect(reviewPage).toMatch(/<iframe[^>]*sandbox="allow-scripts"/);
    expect(reviewPage).not.toContain('class="theme-seg"');
    expect(reviewPage).not.toContain('powered by NanoClaw');
  });

  test('runs scripts for the current draft while normal rasterization waits for finalization', () => {
    expect(reviewPage).toContain('(!d.isStreaming || true)');
    expect(reviewPage).toContain("type: 'run-scripts'");
    expect(rasterizePage).toContain('(!d.isStreaming || false)');
  });
});
