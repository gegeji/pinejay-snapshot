import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-route-')), 'development.sqlite');
fs.writeFileSync(marker, '');

vi.mock('./store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store.js')>()),
  workStorePath: () => marker,
}));
vi.mock('./development-reads.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./development-reads.js')>();
  const pending = () => Promise.reject(new actual.DevelopmentReadPendingError());
  return {
    ...actual,
    createDevelopmentReads: () => ({ list: pending, groups: pending, dispose: () => {} }),
  };
});

import { createDevelopmentBoardRoute } from './board-route.js';

function respond() {
  return {
    statusCode: 0,
    body: '',
    writeHead(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader() {},
    end(text: string) {
      this.body = text;
    },
  };
}

describe('development reads route', () => {
  it.each(['/api/runtime-board/development', '/api/runtime-board/development/groups'])(
    'answers 202 with a pending marker, not an error, while the first read is still running: %s',
    async (pathname) => {
      const route = createDevelopmentBoardRoute({ accessToken: () => null });
      const res = respond();
      await route.handle('GET', pathname, { url: pathname } as never, res as never, {} as never);
      expect(res.statusCode).toBe(202);
      expect(JSON.parse(res.body)).toEqual({ pending: true, code: 'development_read_pending' });
    },
  );
});
