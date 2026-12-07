import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium, type BrowserContext, type CDPSession, type Page, type Route } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ORIGIN = 'https://nano.example.test';
const HOST = 'nano.example.test';
const results: Array<{ step: string; ok: boolean; detail?: string }> = [];

async function load<T>(relative: string): Promise<T> {
  return (await import(pathToFileURL(path.join(ROOT, relative)).href)) as T;
}

function check(step: string, ok: boolean, detail?: string): void {
  results.push({ step, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}${detail ? ` — ${detail}` : ''}`);
}

function forward(port: number) {
  return async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers: Record<string, string> = { ...(await request.allHeaders()), host: HOST };
    delete headers[':authority'];
    const body = request.postDataBuffer();
    const answer = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>(
      (resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: `${url.pathname}${url.search}`, method: request.method(), headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
            );
          },
        );
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
      },
    );
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(answer.headers)) {
      if (value === undefined || name === 'content-length' || name === 'transfer-encoding') continue;
      out[name] = Array.isArray(value) ? value.join(name === 'set-cookie' ? '\n' : ', ') : value;
    }
    await route.fulfill({ status: answer.status, headers: out, body: answer.body });
  };
}

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of input.replace(/\s/g, '')) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

async function credentials(cdp: CDPSession, authenticatorId: string): Promise<string[]> {
  const { credentials: list } = (await cdp.send('WebAuthn.getCredentials', { authenticatorId })) as {
    credentials: Array<{ credentialId: string }>;
  };
  return list.map((c) => Buffer.from(c.credentialId, 'base64').toString('base64url'));
}

const signedIn = (url: URL) => !/^\/runtime\/(login|passkey)/.test(url.pathname);

async function signOut(page: Page): Promise<void> {
  await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST' }));
  await page.goto(`${ORIGIN}/runtime/login`);
}

const SHOTS = path.join(os.tmpdir(), 'pinejay-auth-recovery');

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
}

async function main(): Promise<void> {
  const webDistDir = path.join(ROOT, 'web', 'dist');
  if (!fs.existsSync(path.join(webDistDir, 'index.html'))) throw new Error('run pnpm build:web first');

  const connection = await load<{ initTestDb: () => unknown }>('src/shared/db/connection.ts');
  const migrations = await load<{ runMigrations: (db: unknown) => void }>('src/shared/db/migrations/index.ts');
  migrations.runMigrations(connection.initTestDb());
  const { PasskeyService } = await load<{ PasskeyService: new (c: { origin: URL }) => any }>(
    'src/shared/dashboard-auth/passkey.ts',
  );
  const { FallbackService } = await load<{
    FallbackService: new (c: { origin: URL; persistentSecret: Buffer | null }) => any;
  }>('src/shared/dashboard-auth/fallbacks.ts');
  const { DashboardAuthGateway } = await load<{ DashboardAuthGateway: new (c: Record<string, unknown>) => any }>(
    'src/shared/dashboard-auth/gateway.ts',
  );
  const { hotp, totpStep } = await load<{ hotp: (s: Buffer, c: number) => string; totpStep: (n: number) => number }>(
    'src/shared/dashboard-auth/totp.ts',
  );
  const { startRuntimeBoardServer } = await load<{ startRuntimeBoardServer: (o: Record<string, unknown>) => any }>(
    'src/core/runtime-board/server.ts',
  );

  const origin = new URL(ORIGIN);
  const secret = crypto.randomBytes(32);
  const passkeys = new PasskeyService({ origin });
  const fallbacks = new FallbackService({ origin, persistentSecret: secret });
  const methods = () => ({
    passkey: passkeys.hasPasskeys(),
    totp: fallbacks.hasTotp(),
    recovery: fallbacks.hasRecoveryCodes(),
  });
  const gateway = new DashboardAuthGateway({
    secret,
    isConfigured: () => Object.values(methods()).some(Boolean),
    methods,
  });
  const board = await startRuntimeBoardServer({
    host: '127.0.0.1',
    port: 0,
    webDistDir,
    loopbackToken: crypto.randomBytes(16).toString('hex'),
    publicListener: { origin, port: 0, gateway, passkeys, fallbacks },
  });
  const publicPort = Number(new URL(board.publicListenerUrl).port);

  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const browser = await chromium.launch({ executablePath: fs.existsSync(chrome) ? chrome : undefined });
  const context: BrowserContext = await browser.newContext();
  await context.route(`${ORIGIN}/**`, forward(publicPort));
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = (await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })) as { authenticatorId: string };

  try {
    await page.goto(passkeys.issueEnrollmentLink('synthetic-operator').url);
    await page.getByRole('button', { name: '用指纹或面容登记' }).click();
    await page.waitForURL(signedIn, { timeout: 15_000 });
    const [first] = await credentials(cdp, authenticatorId);
    check('enroll the first passkey', !!first && passkeys.list().length === 1);

    await page.goto(`${ORIGIN}/runtime/settings/passkeys`);
    await shot(page, 'devices-before-bind');
    await page.getByRole('button', { name: '绑定验证器' }).click();
    await page.getByText('1. 用验证器 App 扫描二维码').waitFor();
    await shot(page, 'devices-binding');
    const manualKey =
      (await page
        .locator('code')
        .filter({ hasText: /^[A-Z2-7 ]+$/ })
        .first()
        .textContent()) ?? '';
    check('authenticator is not enabled before its first code', !fallbacks.hasTotp());
    const totpKey = base32Decode(manualKey);
    await page.getByPlaceholder('6 位数字').fill(hotp(totpKey, totpStep(Math.floor(Date.now() / 1000))));
    await page.getByRole('button', { name: '确认绑定' }).click();
    await page.getByText('保存这 10 个备用码').waitFor();
    await shot(page, 'devices-codes-once');
    const codes = await page.locator('li.font-mono').allTextContents();
    check('authenticator enabled and ten recovery codes shown', fallbacks.hasTotp() && codes.length === 10);
    await page.getByRole('button', { name: '我已保存' }).click();
    check('recovery codes gone after "I saved them"', (await page.locator('li.font-mono').count()) === 0);

    await signOut(page);
    await shot(page, 'login-no-default');
    await page.getByRole('button', { name: /选择已有 Passkey/ }).click();
    await page.waitForURL(signedIn);
    const remembered = await page.evaluate(() => localStorage.getItem('nanoclaw-passkey-default'));
    check('the passkey that signed in is remembered', remembered === first);

    const store = await load<{ insertDashboardPasskey: (p: Record<string, unknown>) => void }>(
      'src/shared/db/dashboard-passkeys.ts',
    );
    store.insertDashboardPasskey({
      credentialId: crypto.randomBytes(16).toString('base64url'),
      publicKey: new Uint8Array(crypto.randomBytes(65)),
      signCount: 0,
      transports: [],
      deviceLabel: 'Synthetic other device',
      createdAt: new Date().toISOString(),
    });
    passkeys.remove(first, 'synthetic-operator');
    await signOut(page);
    await page.getByRole('button', { name: /使用 Passkey 登录/ }).click();
    await page.getByText('这个浏览器记住的 Passkey 已失效').waitFor();
    await shot(page, 'login-stale');
    check(
      'a revoked remembered passkey is explained and forgotten',
      (await page.evaluate(() => localStorage.getItem('nanoclaw-passkey-default'))) === null,
    );
    await page.waitForTimeout(500);
    const afterSignal = await credentials(cdp, authenticatorId);
    check(
      'virtual authenticator after signalUnknownCredential',
      true,
      afterSignal.includes(first)
        ? 'still holds the revoked credential (signal not applied here)'
        : 'dropped the revoked credential',
    );

    await page.waitForTimeout(31_000 - (Date.now() % 30_000));
    await page.getByPlaceholder('6 位数字').fill(hotp(totpKey, totpStep(Math.floor(Date.now() / 1000))));
    await page.getByRole('button', { name: '用验证码登录' }).click();
    await page.waitForURL(signedIn);
    check('authenticator-code sign-in', true);

    await page.goto(`${ORIGIN}/runtime/settings/passkeys`);
    const link = passkeys.issueEnrollmentLink('synthetic-operator').url;
    await page.goto(link);
    await page.getByRole('button', { name: '用指纹或面容登记' }).click();
    await page.waitForURL(signedIn, { timeout: 15_000 });
    const second = passkeys
      .list()
      .find((p: { deviceLabel: string }) => p.deviceLabel !== 'Synthetic other device')?.credentialId;
    check('replacement passkey registered', !!second && second !== first && passkeys.list().length === 2);

    await signOut(page);
    if (afterSignal.includes(first))
      await cdp.send('WebAuthn.removeCredential', {
        authenticatorId,
        credentialId: Buffer.from(first, 'base64url').toString('base64'),
      });
    await page.getByRole('button', { name: /选择已有 Passkey/ }).click();
    await page.waitForURL(signedIn);
    const requests: unknown[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/auth/passkey/login/verify')) requests.push(request.postDataJSON());
    });
    await signOut(page);
    await shot(page, 'login-remembered');
    await page.getByRole('button', { name: /使用 Passkey 登录/ }).click();
    await page.waitForURL(signedIn);
    const sent = requests.at(-1) as { response?: { id?: string } } | undefined;
    check('remembered passkey signs in', sent?.response?.id === second);

    await signOut(page);
    await page.getByRole('button', { name: '使用备用码' }).click();
    await page.getByPlaceholder('XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX').fill(codes[0]);
    await page.getByRole('button', { name: '用备用码登录' }).click();
    await page.waitForURL(signedIn);
    await signOut(page);
    await page.getByRole('button', { name: '使用备用码' }).click();
    await page.getByPlaceholder('XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX').fill(codes[0]);
    await page.getByRole('button', { name: '用备用码登录' }).click();
    await page.getByText('备用码无效或已用过').waitFor();
    check('a recovery code signs in once and is refused the second time', true);

    await shot(page, 'login-recovery-reused');
  } catch (err) {
    check('run', false, err instanceof Error ? err.message : String(err));
    await page.screenshot({ path: path.join(os.tmpdir(), 'pinejay-auth-recovery-failure.png'), fullPage: true });
  } finally {
    await browser.close();
    await board.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} passed`);
  process.exitCode = failed.length ? 1 : 0;
}

await main();
