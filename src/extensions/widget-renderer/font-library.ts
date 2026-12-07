import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

export interface WidgetFontFace {
  weight: number;
  style: 'normal' | 'italic';
  css: string;
}

export interface WidgetFont {
  id: string;
  family: string;
  note: string;
  package: string;
  version: string;
  license: string;
  faces: readonly WidgetFontFace[];
}

const face = (weight: number, css: string, style: WidgetFontFace['style'] = 'normal'): WidgetFontFace => ({
  weight,
  style,
  css,
});
const fontsource = (weights: number[], italic: number[] = []): WidgetFontFace[] => [
  ...weights.map((weight) => face(weight, `${weight}.css`)),
  ...italic.map((weight) => face(weight, `${weight}-italic.css`, 'italic')),
];

export const WIDGET_FONTS: readonly WidgetFont[] = [
  {
    id: 'noto-serif-sc',
    family: 'Noto Serif SC',
    note: '思源宋体，报刊、经济',
    package: '@fontsource/noto-serif-sc',
    version: '5.3.1',
    license: 'OFL-1.1',
    faces: fontsource([400, 700, 900]),
  },
  {
    id: 'noto-sans-sc',
    family: 'Noto Sans SC',
    note: '思源黑体，技术、蓝图',
    package: '@fontsource/noto-sans-sc',
    version: '5.3.1',
    license: 'OFL-1.1',
    faces: fontsource([300, 400, 500, 700, 900]),
  },
  {
    id: 'lxgw-wenkai',
    family: 'LXGW WenKai',
    note: '霞鹜文楷，人文、历史',
    package: 'lxgw-wenkai-webfont',
    version: '1.7.0',
    license: 'OFL-1.1',
    faces: [face(400, 'lxgwwenkai-regular.css'), face(700, 'lxgwwenkai-bold.css')],
  },
  {
    id: 'lxgw-marker-gothic',
    family: 'LXGW Marker Gothic',
    note: '霞鹜漫黑，手绘',
    package: '@fontsource/lxgw-marker-gothic',
    version: '5.3.1',
    license: 'OFL-1.1',
    faces: fontsource([400]),
  },
  {
    id: 'smiley-sans',
    family: 'Smiley Sans',
    note: '得意黑，海报、粗野',
    package: '@chinese-fonts/dyh',
    version: '3.0.0',
    license: 'OFL-1.1',
    faces: [face(400, 'dist/SmileySans-Oblique/result.css')],
  },
  {
    id: 'chill-round',
    family: 'Chill Round',
    note: '寒蝉全圆体，柔和',
    package: '@chinese-fonts/hcqyt',
    version: '2.0.0',
    license: 'OFL-1.1',
    faces: [face(400, 'dist/ChillRoundFRegular/result.css'), face(700, 'dist/ChillRoundFBold/result.css')],
  },
  {
    id: 'zcool-kuaile',
    family: 'ZCOOL KuaiLe',
    note: '站酷快乐体，复古、轻松',
    package: '@fontsource/zcool-kuaile',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400]),
  },
  {
    id: 'zcool-qingke-huangyou',
    family: 'ZCOOL QingKe HuangYou',
    note: '庆科黄油体，复古、轻松',
    package: '@fontsource/zcool-qingke-huangyou',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400]),
  },
  {
    id: 'newsreader',
    family: 'Newsreader',
    note: '西文报刊衬线',
    package: '@fontsource/newsreader',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400, 600, 700], [400]),
  },
  {
    id: 'source-serif-4',
    family: 'Source Serif 4',
    note: '西文报刊衬线',
    package: '@fontsource/source-serif-4',
    version: '5.3.1',
    license: 'OFL-1.1',
    faces: fontsource([400, 600, 700], [400]),
  },
  {
    id: 'eb-garamond',
    family: 'EB Garamond',
    note: '西文古典衬线，人文、历史',
    package: '@fontsource/eb-garamond',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400, 600], [400]),
  },
  {
    id: 'ibm-plex-mono',
    family: 'IBM Plex Mono',
    note: '西文等宽，技术、蓝图',
    package: '@fontsource/ibm-plex-mono',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400, 600]),
  },
  {
    id: 'archivo-black',
    family: 'Archivo Black',
    note: '西文粗黑，海报、粗野',
    package: '@fontsource/archivo-black',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400]),
  },
  {
    id: 'fraunces',
    family: 'Fraunces',
    note: '西文柔和衬线',
    package: '@fontsource/fraunces',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400, 700, 900]),
  },
  {
    id: 'caveat',
    family: 'Caveat',
    note: '西文手写',
    package: '@fontsource/caveat',
    version: '5.3.0',
    license: 'OFL-1.1',
    faces: fontsource([400, 700]),
  },
];

export const WIDGET_FONT_ASSET_PREFIX = '/assets/fonts/';
export const WIDGET_FONT_STYLESHEET = 'font.css';

export function widgetFontStylesheetPath(font: WidgetFont): string {
  return `${WIDGET_FONT_ASSET_PREFIX}${font.id}/${font.version}/${WIDGET_FONT_STYLESHEET}`;
}

export function findWidgetFontById(id: string): WidgetFont | undefined {
  return WIDGET_FONTS.find((font) => font.id === id);
}

export function findWidgetFontByFamily(family: string): WidgetFont | undefined {
  const wanted = family.trim().toLowerCase();
  return WIDGET_FONTS.find((font) => font.family.toLowerCase() === wanted);
}

const SEGMENT = /^[a-z0-9][a-z0-9.-]*$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:woff2|css)$/;

export function resolveWidgetFontAsset(fontRoot: string, pathname: string): string | null {
  if (!pathname.startsWith(WIDGET_FONT_ASSET_PREFIX)) return null;
  const parts = pathname.slice(WIDGET_FONT_ASSET_PREFIX.length).split('/');
  if (parts.length !== 3) return null;
  const [id, version, file] = parts as [string, string, string];
  if (!SEGMENT.test(id) || !SEGMENT.test(version) || !FILE.test(file)) return null;
  return path.join(fontRoot, id, version, file);
}

interface ParsedFace {
  file: string;
  unicodeRange: string | null;
}

function parsePackageFaces(css: string, cssPath: string): ParsedFace[] {
  const faces: ParsedFace[] = [];
  for (const block of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const body = block[1]!;
    const url = /url\(\s*["']?([^"')]+\.woff2)["']?\s*\)/.exec(body)?.[1];
    if (!url) throw new Error(`no woff2 source in an @font-face of ${cssPath}`);
    const range = /unicode-range\s*:\s*([^;]+)/.exec(body)?.[1]?.trim() ?? null;
    faces.push({ file: url, unicodeRange: range });
  }
  if (faces.length === 0) throw new Error(`no @font-face in ${cssPath}`);
  return faces;
}

export async function materializeWidgetFonts(
  fontRoot: string,
  fonts: readonly WidgetFont[] = WIDGET_FONTS,
): Promise<{ written: string[] }> {
  const written: string[] = [];
  for (const font of fonts) {
    const target = path.join(fontRoot, font.id, font.version);
    if (await exists(target)) continue;
    const packageJson = require.resolve(`${font.package}/package.json`);
    const packageDir = path.dirname(packageJson);
    const installed = (JSON.parse(await fs.readFile(packageJson, 'utf8')) as { version: string }).version;
    if (!font.version.startsWith(installed)) {
      throw new Error(`font ${font.id} is catalogued as ${font.version} but ${font.package} ${installed} is installed`);
    }
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
    await fs.mkdir(temp, { recursive: true });
    try {
      const rules: string[] = [];
      for (const fontFace of font.faces) {
        const cssPath = path.join(packageDir, fontFace.css);
        const parsed = parsePackageFaces(await fs.readFile(cssPath, 'utf8'), cssPath);
        for (const { file, unicodeRange } of parsed) {
          const source = path.resolve(path.dirname(cssPath), file);
          const name = `${fontFace.weight}${fontFace.style === 'italic' ? 'i' : ''}-${path.basename(source)}`;
          await fs.copyFile(source, path.join(temp, name));
          rules.push(
            `@font-face{font-family:'${font.family}';font-style:${fontFace.style};font-weight:${fontFace.weight};` +
              `font-display:swap;src:url(./${name}) format('woff2');` +
              (unicodeRange ? `unicode-range:${unicodeRange};` : '') +
              '}',
          );
        }
      }
      await fs.writeFile(path.join(temp, WIDGET_FONT_STYLESHEET), `${rules.join('\n')}\n`);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(temp, target);
      written.push(`${font.id}/${font.version}`);
    } catch (error) {
      await fs.rm(temp, { recursive: true, force: true });
      throw error;
    }
  }
  return { written };
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}
