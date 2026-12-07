import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb, closeDb } from '../../shared/db/connection.js';
import { startRuntimeBoardServer, type RuntimeBoardServer } from './server.js';
import { parseProductFailure } from '../../shared/i18n/product-errors.js';
import { initMigratedTestDb } from '../../shared/db/__tests__/migrated-test-db.js';

let board: RuntimeBoardServer | undefined;
const token = 'synthetic-usage-test-token';
const previous = process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN;
beforeEach(async () => {
  process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN = token;
  initMigratedTestDb();
  board = await startRuntimeBoardServer({ host: '127.0.0.1', port: 0, webDistDir: os.tmpdir() });
});
afterEach(async () => {
  await board?.close();
  closeDb();
  if (previous === undefined) delete process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN;
  else process.env.NANOCLAW_RUNTIME_BOARD_LOOPBACK_TOKEN = previous;
});
async function request(route: string) {
  return fetch(`${board!.url}/api/runtime-board/usage/${route}`, { headers: { 'x-nanoclaw-loopback-token': token } });
}
describe('usage HTTP presentation contract', () => {
  it.each([
    [
      'granularity=week&from=2026-01-01&to=2026-02-01',
      'usage_granularity_invalid',
      "'granularity' must be one of day|month",
    ],
    [
      'groupBy=nope&from=2026-01-01&to=2026-02-01',
      'usage_group_by_invalid',
      "'groupBy' must be one of agent_group|provider|model|kind",
    ],
    ['from=nope&to=2026-02-01', 'usage_from_invalid', "'from' must be an ISO date (YYYY-MM-DD)"],
    ['from=2026-01-01&to=nope', 'usage_to_invalid', "'to' must be an ISO date (YYYY-MM-DD)"],
    ['from=2026-02-01&to=2026-01-01', 'usage_range_invalid', "'from' must be <= 'to'"],
  ])('preserves a 400 and legacy diagnostic while carrying the exact %s failure', async (query, code, error) => {
    const res = await request(`series?${query}`);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; errorCode: string; errorMessage: unknown };
    expect(body.error).toBe(error);
    expect(parseProductFailure({ code: body.errorCode, message: body.errorMessage })?.code).toBe(code);
  });
  it('keeps DATE_RE permissive and reads the empty ledger normally', async () => {
    const res = await request('series?from=2026-02-30&to=2026-02-31');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
    const summary = await request('summary');
    expect(summary.status).toBe(200);
    expect(((await summary.json()) as { today: { turnCount: number } }).today.turnCount).toBe(0);
  });
  it.each(['summary', 'series?from=2026-01-01&to=2026-02-01'])(
    'labels DB failure by the operation for %s',
    async (route) => {
      getDb().exec('DROP TABLE usage_turns');
      const res = await request(route);
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string; errorCode: string; errorMessage: unknown };
      expect(body.errorCode).toBe(route === 'summary' ? 'usage_summary_read_failed' : 'usage_series_read_failed');
      expect(parseProductFailure({ code: body.errorCode, message: body.errorMessage })).not.toBeNull();
    },
  );
});
