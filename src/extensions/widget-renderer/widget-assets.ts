import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

export const MORPHDOM_ASSET_PATH = '/assets/morphdom/morphdom-umd.min.js';
export const MATHJAX_ASSET_PATH = '/assets/mathjax/tex-svg.js';

const assets = new Map<string, Buffer>([
  [MORPHDOM_ASSET_PATH, readFileSync(require.resolve('morphdom/dist/morphdom-umd.min.js'))],
]);

const assetFiles = new Map<string, string>();
function indexJavascript(directory: string, urlPrefix: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    const url = `${urlPrefix}/${entry.name}`;
    if (entry.isDirectory()) indexJavascript(filename, url);
    else if (entry.isFile() && entry.name.endsWith('.js')) assetFiles.set(url, filename);
  }
}
const mathjaxRoot = path.dirname(require.resolve('mathjax/package.json'));
const fontRoot = path.dirname(require.resolve('@mathjax/mathjax-newcm-font/package.json', { paths: [mathjaxRoot] }));
indexJavascript(mathjaxRoot, '/assets/mathjax');
indexJavascript(path.join(fontRoot, 'svg'), '/assets/mathjax-fonts/mathjax-newcm-font/svg');

const mathjaxBootstrap = `(() => {
  const config = window.MathJax = window.MathJax || {};
  const loader = config.loader = config.loader || {};
  const origin = new URL(document.currentScript.src).origin;
  loader.paths = { ...loader.paths, mathjax: origin + '/assets/mathjax', fonts: origin + '/assets/mathjax-fonts' };
  const options = config.options = config.options || {};
  const menu = options.menuOptions = options.menuOptions || {};
  // Preserve v3's assistive MathML default; v4's speech workers cannot run
  // inside the existing opaque-origin widget sandbox.
  menu.settings = { ...menu.settings, enrich: false, speech: false, braille: false, assistiveMml: true };
})();\n`;
assets.set(
  MATHJAX_ASSET_PATH,
  Buffer.concat([Buffer.from(mathjaxBootstrap), readFileSync(require.resolve('mathjax/tex-svg.js'))]),
);

export function isWidgetJavascriptAsset(pathname: string): boolean {
  return assets.has(pathname) || assetFiles.has(pathname);
}

export function getWidgetJavascriptAsset(pathname: string): Buffer | undefined {
  const filename = assetFiles.get(pathname);
  if (!assets.has(pathname) && filename) assets.set(pathname, readFileSync(filename));
  return assets.get(pathname);
}
