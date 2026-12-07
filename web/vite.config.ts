import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const PRECOMPRESS_EXTENSIONS = new Set(['.js', '.css', '.svg']);
const PRECOMPRESS_MIN_BYTES = 1024;

function precompressAssets(): Plugin {
  let outDir = '';
  return {
    name: 'precompress-assets',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(file);
          else if (PRECOMPRESS_EXTENSIONS.has(path.extname(entry.name))) compress(file);
        }
      };
      const compress = (file: string): void => {
        const raw = fs.readFileSync(file);
        if (raw.length < PRECOMPRESS_MIN_BYTES) return;
        const br = zlib.brotliCompressSync(raw, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: zlib.constants.BROTLI_MAX_QUALITY,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
          },
        });
        const gz = zlib.gzipSync(raw, { level: 9 });
        if (br.length < raw.length) fs.writeFileSync(`${file}.br`, br);
        if (gz.length < raw.length) fs.writeFileSync(`${file}.gz`, gz);
      };
      if (fs.existsSync(outDir)) walk(outDir);
    },
  };
}

export default defineConfig({
  root: 'web',
  base: '/runtime/',
  plugins: [react(), tailwindcss(), precompressAssets()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3010',
    },
  },
});
