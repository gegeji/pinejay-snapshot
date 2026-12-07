import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type Page } from '@playwright/test';
import { createServer } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WRITE_GAP_MS = 31_000;
const results: Array<{ step: string; ok: boolean; detail?: string }> = [];

function check(step: string, ok: boolean, detail?: string): void {
  results.push({ step, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${step}${detail ? ` (${detail})` : ''}`);
}

interface Dump {
  records: Array<{ id: string; owner: string; json: string }>;
}

const dump = (page: Page): Promise<Dump> =>
  page.evaluate(
    () =>
      new Promise<Dump>((resolve, reject) => {
        const open = indexedDB.open('pinejay-snapshots');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const all = db.transaction('queries').objectStore('queries').getAll();
          all.onsuccess = () => {
            db.close();
            resolve({ records: all.result as Dump['records'] });
          };
        };
      }),
  );

const countPuts = (page: Page): Promise<number> =>
  page.evaluate(() => ((window as unknown as { __puts: string[] }).__puts ?? []).length);

async function main(): Promise<void> {
  const vite = await createServer({
    configFile: path.join(ROOT, 'web/vite.config.ts'),
    root: path.join(ROOT, 'web'),
    server: { port: 5199, strictPort: false },
    logLevel: 'error',
  });
  await vite.listen();
  const base = `${new URL(vite.resolvedUrls?.local[0] ?? 'http://localhost:5199').origin}/runtime`;
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    let session: Record<string, unknown> = {
      configured: true,
      authenticated: true,
      username: 'alice',
      provider: 'passkey',
    };
    let groupName = 'AliceGroupSecret';
    const shell = {
      schemaVersion: 2,
      entities: { agentGroups: [], sessions: [] },
      view: 'shell',
      taskLabels: {},
      summary: {},
      usage: { readError: null },
      readErrors: [],
      generatedAt: new Date().toISOString(),
    };
    const groups = () => ({
      groups: [
        {
          agentGroupId: 'g1',
          name: groupName,
          folder: 'dm-x',
          createdAt: '2026-01-01T00:00:00Z',
          provider: 'x',
          modelRoutes: [],
          effort: null,
          hasConfigRow: true,
          boundChannels: 0,
          sessions: 0,
          activeSessions: 0,
          lastActive: null,
          archivedAt: null,
          category: 'dm',
        },
      ],
    });
    await context.route('**/api/**', async (route) => {
      const url = new URL(route.request().url());
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.pathname === '/api/auth/session') return json(session);
      if (url.pathname === '/api/auth/logout') {
        session = { configured: true, authenticated: false };
        return json({ ok: true });
      }
      if (url.pathname === '/api/runtime-board/snapshot') return json({ ...shell, taskLabels: { x: groupName } });
      if (url.pathname === '/api/auth/passkeys') return json({ passkeys: [] });
      if (url.pathname === '/api/runtime-board/groups') return json(groups());
      if (url.pathname === '/api/runtime-board/modules') return json({ contractVersion: 1, contributions: [] });
      return json({}, 404);
    });
    await context.addInitScript(() => {
      const w = window as unknown as { __puts: string[] };
      w.__puts = [];
      const transaction = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (
        this: IDBDatabase,
        ...args: Parameters<IDBDatabase['transaction']>
      ) {
        if (args[1] === 'readwrite') w.__puts.push(String(args[0]));
        return transaction.apply(this, args);
      } as IDBDatabase['transaction'];
    });

    const pageA = await context.newPage();
    const pageB = await context.newPage();
    const pageC = await context.newPage();
    await pageC.addInitScript(() => {
      delete (window as unknown as { BroadcastChannel?: unknown }).BroadcastChannel;
    });
    for (const page of [pageA, pageB, pageC]) {
      page.on('pageerror', (err) => console.log('pageerror', String(err.stack).slice(0, 300)));
      await page.goto(`${base}/groups`);
    }
    for (const page of [pageA, pageB, pageC]) await page.waitForTimeout(2500);
    const first = await dump(pageA);
    check(
      'all pages signed in as the first identity store records for it',
      first.records.length > 1,
      `${first.records.length} records`,
    );
    check(
      'every record names the first identity',
      first.records.every((r) => r.owner === 'passkey:alice'),
    );

    await pageA.goto(`${base}/settings/passkeys`);
    const logout = pageA.getByRole('button', { name: /退出登录|Sign out/ }).first();
    await logout.waitFor({ timeout: 15_000 }).catch(async (err) => {
      console.log(await pageA.evaluate(() => document.body.innerText.slice(0, 600)));
      throw err;
    });
    await logout.click({ force: true });
    await pageA.waitForTimeout(2000);
    check('sign-out empties the database', (await dump(pageA)).records.length === 0);
    const putsB = await countPuts(pageB);
    const putsC = await countPuts(pageC);

    await pageA.waitForTimeout(WRITE_GAP_MS);
    const afterLogout = await dump(pageA);
    check(
      'old pages leave no record after the sign-out',
      afterLogout.records.length === 0,
      `${afterLogout.records.length} records`,
    );
    check('page B, told by the broadcast, tried to store nothing more', (await countPuts(pageB)) === putsB);
    check(
      'page C, without the broadcast, did try to store, and the transaction refused',
      (await countPuts(pageC)) > putsC,
      `${(await countPuts(pageC)) - putsC} attempts`,
    );

    session = { configured: true, authenticated: true, username: 'bob', provider: 'passkey' };
    groupName = 'BobGroup';
    await pageA.goto(`${base}/groups`);
    await pageA.waitForTimeout(2500);
    const putsC2 = await countPuts(pageC);
    await pageA.waitForTimeout(WRITE_GAP_MS);
    const afterSwitch = await dump(pageA);
    check('after the second sign-in the database holds records of the second identity', afterSwitch.records.length > 1);
    check(
      'and only of it',
      afterSwitch.records.every((r) => r.owner === 'passkey:bob'),
      [...new Set(afterSwitch.records.map((r) => r.owner))].join(','),
    );
    check('nothing of the first identity data remains', !JSON.stringify(afterSwitch).includes('AliceGroupSecret'));
    check('page C tried again and was refused', (await countPuts(pageC)) > putsC2);
  } finally {
    await browser.close();
    await vite.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

await main();
