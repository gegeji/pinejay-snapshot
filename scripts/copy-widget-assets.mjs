#!/usr/bin/env node
import { readdirSync, mkdirSync, copyFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const src = join(__dirname, '..', 'src', 'extensions', 'widget-renderer', 'assets');
const dest = join(__dirname, '..', 'dist', 'extensions', 'widget-renderer', 'assets');

mkdirSync(dest, { recursive: true });
for (const f of readdirSync(src)) {
  const srcPath = join(src, f);
  if (statSync(srcPath).isFile()) {
    copyFileSync(srcPath, join(dest, f));
  }
}
console.log(`copied widget-renderer assets → ${dest}`);

const weatherSrc = join(__dirname, '..', 'src', 'extensions', 'weather-alerts', 'assets');
const weatherDest = join(__dirname, '..', 'dist', 'extensions', 'weather-alerts', 'assets');
mkdirSync(weatherDest, { recursive: true });
for (const filename of readdirSync(weatherSrc)) {
  if (statSync(join(weatherSrc, filename)).isFile())
    copyFileSync(join(weatherSrc, filename), join(weatherDest, filename));
}
console.log(`copied fixed weather assets → ${weatherDest}`);
