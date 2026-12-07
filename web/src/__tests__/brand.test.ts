import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('Pinejay brand', () => {
  it('shows the Pinejay jay mark on the sign-in card from a 128px copy', () => {
    expect(existsSync(resolve(process.cwd(), 'assets/pinejay-logo.png'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'web/src/assets/pinejay-logo-128.png'))).toBe(true);
    // PNG header: width and height are the two big-endian words at byte 16 and 20.
    const png = readFileSync(resolve(process.cwd(), 'web/src/assets/pinejay-logo-128.png'));
    expect(Math.max(png.readUInt32BE(16), png.readUInt32BE(20))).toBe(128);
    const panels = read('web/src/components/PasskeyPanels.tsx');
    expect(panels).toContain("new URL('../assets/pinejay-logo-128.png', import.meta.url)");
    expect(panels).toMatch(/<img src=\{pinejayLogo\}/);
  });

  it('names the product Pinejay in the copy the panel shows', () => {
    for (const file of ['passkeys-copy', 'sessions-copy', 'chronicle-pages-copy', 'session-reading']) {
      const source = read(`src/shared/i18n/${file}.ts`);
      expect(source, file).not.toMatch(/(?:title|assistant|processingAria|agentRules): '[^']*NanoClaw/);
    }
    expect(read('web/index.html')).toContain('<title>Pinejay');
  });

  it('uses the system sans stack and bundled JetBrains Mono, with no retired families', () => {
    const entry = read('web/src/main.tsx');
    const css = read('web/src/index.css');
    expect(css).toMatch(/--font-sans:\s*-apple-system/);
    expect(css).toMatch(/--font-mono: 'JetBrains Mono'/);
    for (const text of [entry, css]) expect(text).not.toMatch(/Figtree|Myriad|Menlo/i);
  });

  it('bundles JetBrains Mono instead of relying on an installed copy', () => {
    const entry = read('web/src/main.tsx');
    for (const weight of [400, 600, 700]) expect(entry).toContain(`import '@fontsource/jetbrains-mono/${weight}.css';`);
    expect(JSON.parse(read('package.json')).dependencies['@fontsource/jetbrains-mono']).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
