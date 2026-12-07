/**
 * Report which platform fonts Chromium picks for the text NanoClaw draws into
 * images: the widget `--font-sans` stack at every CSS weight, emoji, and each
 * `font-family` declared by the weather map. (The map hides every Mapbox
 * symbol layer, so no basemap text is drawn on its canvas.)
 *
 * Run the same command on the Mac and on the server and diff the output.
 * Identical lines mean both machines draw with the same font files.
 *
 *   pnpm exec tsx scripts/font-selection-probe.ts [--chrome <path>]
 *
 * The browser defaults to NANOCLAW_CHROMIUM_PATH and is launched with the
 * Rasterizer's arguments, so the answer matches what the renderer gets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const themeCss = fs.readFileSync(path.join(root, 'src/extensions/widget-renderer/assets/theme.css'), 'utf8');
const mapHtml = fs.readFileSync(path.join(root, 'src/extensions/weather-alerts/assets/map.html'), 'utf8');

const widgetStack = /--font-sans:\s*([^;]+);/.exec(themeCss)?.[1].replace(/\s+/g, ' ').trim();
if (!widgetStack) throw new Error('--font-sans not found in theme.css');
const mapStacks = [...new Set([...mapHtml.matchAll(/font-family:\s*([^;]+);/g)].map((m) => m[1].trim()))];
const mapFontLinks = [...mapHtml.matchAll(/<link href="(https:\/\/fonts\.googleapis\.com\/[^"]+)"/g)].map((m) => m[1]);

const TEXT = '今天天气预报：我们这里说的时间骨直，气温们说这 Weather 2026';
const EMOJI = '晴☀️雨🌧️雷⛈️👍🏽🇨🇳✅';
const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900];

type Probe = { label: string; family: string; weight: number; text: string };
const probes: Probe[] = [
  ...WEIGHTS.map((weight) => ({ label: `widget ${weight}`, family: widgetStack, weight, text: TEXT })),
  { label: 'widget emoji', family: widgetStack, weight: 400, text: EMOJI },
  ...mapStacks.flatMap((family) =>
    [400, 500, 600].map((weight) => ({ label: `map [${family}] ${weight}`, family, weight, text: TEXT })),
  ),
  { label: `map emoji [${mapStacks[0]}]`, family: mapStacks[0], weight: 400, text: EMOJI },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

async function main(): Promise<void> {
  const executablePath = arg('--chrome') ?? process.env.NANOCLAW_CHROMIUM_PATH;
  if (!executablePath) throw new Error('pass --chrome <path> or set NANOCLAW_CHROMIUM_PATH');
  const browser = await puppeteer.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<!doctype html><html lang="zh-CN"><head>' +
        mapFontLinks.map((href) => `<link href="${escapeAttr(href)}" rel="stylesheet">`).join('') +
        '</head><body>' +
        probes
          .map(
            (p, i) => `<p id="p${i}" style="font-family:${escapeAttr(p.family)};font-weight:${p.weight}">${p.text}</p>`,
          )
          .join('') +
        '</body></html>',
      { waitUntil: 'load' },
    );
    await page.evaluate('document.fonts.ready');
    const cdp = await page.createCDPSession();
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root: doc } = await cdp.send('DOM.getDocument');
    for (const [i, probe] of probes.entries()) {
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: doc.nodeId, selector: `#p${i}` });
      const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
      const used = fonts
        .map((f) => ({ name: f.isCustomFont ? `${f.familyName}(web)` : f.postScriptName, count: f.glyphCount }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .map((f) => `${f.name}:${f.count}`);
      console.log(`${probe.label}: ${used.join(' ')}`);
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
