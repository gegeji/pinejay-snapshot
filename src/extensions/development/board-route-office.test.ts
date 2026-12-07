import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { afterAll, describe, expect, it, vi } from 'vitest';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-office-route-'));
const file = path.join(directory, 'development.sqlite');

vi.mock('./store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./store.js')>();
  return {
    ...actual,
    workStorePath: () => file,
    openWorkStore: (_root: string, options: { readonly?: boolean }) =>
      new actual.WorkStore(file, { readonly: options.readonly }),
  };
});

import { createDevelopmentBoardRoute } from './board-route.js';
import { WorkStore } from './store.js';

const seed = new WorkStore(file);
const [desk] = seed.checkIn({ machine: 'host-a' });
seed.close();
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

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
function request(pathname: string, body?: unknown) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & {
    url: string;
    headers: Record<string, string>;
  };
  stream.url = pathname;
  stream.headers = { 'content-type': 'application/json' };
  return stream;
}
const person = { websiteSession: { humanSession: true, username: 'owner' } };

describe('development office route', () => {
  it('reads the desks with their state and the events after a sequence number', async () => {
    const route = createDevelopmentBoardRoute({ accessToken: () => null });
    const res = respond();
    const pathname = '/api/runtime-board/development/office';
    await route.handle('GET', pathname, request(`${pathname}?after=0`) as never, res as never, {} as never);
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.desks).toEqual([expect.objectContaining({ id: desk.id, name: 'host-a', state: 'present' })]);
    expect(body.events).toEqual([expect.objectContaining({ kind: 'desk-added', desk: desk.id })]);
    expect(body.lastEvent).toBe(body.events[0].seq);
    const bad = respond();
    await route.handle('GET', pathname, request(`${pathname}?after=-2`) as never, bad as never, {} as never);
    expect(bad.statusCode).toBe(400);
  });

  it('lets only a signed-in person change a desk', async () => {
    const route = createDevelopmentBoardRoute({ accessToken: () => null });
    const pathname = `/api/runtime-board/development/office/desks/${desk.id}`;
    expect(route.matches?.('POST', pathname)).toBe(true);
    const refused = respond();
    await route.handle('POST', pathname, request(pathname, { name: 'Host A' }) as never, refused as never, {} as never);
    expect(refused.statusCode).toBe(403);
    const invalid = respond();
    await route.handle('POST', pathname, request(pathname, { name: '' }) as never, invalid as never, person as never);
    expect(invalid.statusCode).toBe(400);
    const renamed = respond();
    await route.handle(
      'POST',
      pathname,
      request(pathname, { name: 'Host A', order: 3 }) as never,
      renamed as never,
      person as never,
    );
    expect(renamed.statusCode).toBe(200);
    expect(JSON.parse(renamed.body).desk).toMatchObject({ id: desk.id, name: 'Host A', order: 3 });
  });
});
