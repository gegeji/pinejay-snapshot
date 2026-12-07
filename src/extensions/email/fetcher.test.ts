import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../../shared/log.js';
import type { EmailAccountConfig } from './config.js';

interface ImapMock {
  capturedOptions: Record<string, unknown> | null;
  messages: Array<{ uid: number; source: Buffer }>;
  subscribedEvents: string[];
  lastInstance: { emit: (event: string, arg: unknown) => void } | null;
}
const imapMock: ImapMock = { capturedOptions: null, messages: [], subscribedEvents: [], lastInstance: null };

vi.mock('imapflow', () => ({
  ImapFlow: class {
    handlers: Record<string, ((arg: unknown) => void)[]> = {};
    constructor(options: Record<string, unknown>) {
      imapMock.capturedOptions = options;
      imapMock.lastInstance = this;
    }
    on(event: string, handler: (arg: unknown) => void): this {
      imapMock.subscribedEvents.push(event);
      (this.handlers[event] ??= []).push(handler);
      return this;
    }
    emit(event: string, arg: unknown): void {
      for (const h of this.handlers[event] ?? []) h(arg);
    }
    async connect(): Promise<void> {}
    async mailboxOpen(): Promise<void> {}
    async search(): Promise<number[]> {
      return imapMock.messages.map((message) => message.uid);
    }
    async *fetch() {
      yield* imapMock.messages;
    }
    async logout(): Promise<void> {}
  },
}));

interface GmailMock {
  capturedClientOptions: Record<string, unknown> | null;
  listIds: string[];
  failIds: Set<string>;
  rateLimitIds: Set<string>;
  getCalls: Array<Record<string, unknown>>;
}
const gmailMock: GmailMock = {
  capturedClientOptions: null,
  listIds: [],
  failIds: new Set(),
  rateLimitIds: new Set(),
  getCalls: [],
};

vi.mock('@googleapis/gmail', () => ({
  gmail: (options: Record<string, unknown>) => {
    gmailMock.capturedClientOptions = options;
    return {
      users: {
        messages: {
          list: async () => ({ data: { messages: gmailMock.listIds.map((id) => ({ id })) } }),
          get: async (params: { id: string }, options?: Record<string, unknown>) => {
            gmailMock.getCalls.push({ ...params, ...options });
            if (gmailMock.rateLimitIds.has(params.id)) {
              throw Object.assign(new Error('Quota exceeded'), {
                status: 429,
                response: { status: 429, headers: { 'retry-after': '120' } },
              });
            }
            if (gmailMock.failIds.has(params.id)) {
              throw new Error(`transient get failure for ${params.id}`);
            }
            return {
              data: {
                id: params.id,
                internalDate: String(Date.parse('2026-06-12T00:00:00.000Z')),
                payload: {
                  headers: [{ name: 'Message-ID', value: `<${params.id}@example.test>` }],
                  mimeType: 'text/plain',
                  body: { data: Buffer.from(`body ${params.id}`).toString('base64url') },
                },
              },
            };
          },
        },
      },
    };
  },
}));

interface OAuthMock {
  tokenListeners: Array<(tokens: Record<string, unknown>) => void>;
}
const oauthMock: OAuthMock = { tokenListeners: [] };

vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    setCredentials(): void {}
    on(event: string, listener: (tokens: Record<string, unknown>) => void): void {
      if (event === 'tokens') oauthMock.tokenListeners.push(listener);
    }
  },
}));

import {
  _resetAccountCooldownsForTest,
  fetchConfiguredEmails,
  fetchEmailAccount,
  fetchGmailAccount,
  fetchImapAccount,
  fetchOutlookGraphAccount,
  fetchOutlookOauthAccount,
  gmailMessageToEmailItem,
  imapMessageIsSince,
  isGmailRateLimit,
  stripEmailHtml,
  type EmailAccountFetchResult,
  type EmailAccountRunner,
} from './fetcher.js';

const imapAccount = (id: string): EmailAccountConfig => ({
  id,
  type: 'imap',
  label: id,
  host: 'imap.example.test',
  port: 993,
  user: `${id}@example.test`,
  passwordFile: `/tmp/${id}-password`,
  tls: true,
});

beforeEach(() => {
  imapMock.capturedOptions = null;
  imapMock.messages = [];
  gmailMock.capturedClientOptions = null;
  gmailMock.listIds = [];
  gmailMock.failIds = new Set();
  gmailMock.rateLimitIds = new Set();
  gmailMock.getCalls = [];
  oauthMock.tokenListeners = [];
  _resetAccountCooldownsForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function gmailAccount(credentialsDir: string): Extract<EmailAccountConfig, { type: 'gmail' }> {
  return {
    id: 'gmail',
    type: 'gmail',
    label: 'Gmail',
    credentialsDir,
  };
}

function writeGmailCredentials(dir: string, credentials: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(dir, 'gcp-oauth.keys.json'),
    JSON.stringify({ installed: { client_id: 'cid', client_secret: 'secret', redirect_uris: ['http://localhost'] } }),
  );
  fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify(credentials));
}

describe('fetchConfiguredEmails', () => {
  it('fetches each account and isolates one account failure', async () => {
    const accounts = [imapAccount('good'), imapAccount('bad')];
    const since = new Date('2026-05-08T00:00:00.000Z');
    const runner = vi.fn<EmailAccountRunner>(async (account) => {
      if (account.id === 'bad') {
        throw new Error('login failed');
      }

      return [
        {
          account: 'good',
          account_label: 'good',
          message_id: 'm1',
          from_email: 'sender@example.test',
          from_name: 'Sender',
          subject: 'Subject',
          body: 'Body',
          received_at: '2026-05-08T01:00:00.000Z',
          fetched_at: '2026-05-08T01:01:00.000Z',
          importance: 'normal',
          starred: false,
        },
      ];
    });

    const result = await fetchConfiguredEmails(accounts, since, { runner });

    expect(result).toEqual([
      expect.objectContaining({
        account: 'good',
        message_id: 'm1',
      }),
    ]);
    expect(runner).toHaveBeenCalledTimes(2);
  });
});

describe('fetchOutlookGraphAccount', () => {
  it('names the token cache field of another type and still reports a cache without a token as before', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-graph-token-'));
    const tokenCachePath = path.join(tmpDir, 'token.json');
    const account: EmailAccountConfig = {
      id: 'work',
      type: 'outlook-graph',
      label: 'Work',
      user: 'me@example.test',
      clientId: 'client',
      tenantId: 'tenant',
      tokenCachePath,
    };
    fs.writeFileSync(tokenCachePath, '{invalid');
    await expect(fetchOutlookGraphAccount(account, new Date('2026-05-08T00:00:00.000Z'))).rejects.toThrow(
      'token.json is not valid JSON',
    );
    fs.writeFileSync(tokenCachePath, JSON.stringify({ access_token: 42 }));
    await expect(fetchOutlookGraphAccount(account, new Date('2026-05-08T00:00:00.000Z'))).rejects.toThrow(
      'token.json does not have the expected fields: access_token',
    );
    fs.writeFileSync(tokenCachePath, JSON.stringify({ refresh_token: 'kept elsewhere' }));
    await expect(fetchOutlookGraphAccount(account, new Date('2026-05-08T00:00:00.000Z'))).rejects.toThrow(
      'token cache is missing access_token',
    );
  });

  it('follows Graph nextLink pages', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-graph-token-'));
    const tokenCachePath = path.join(tmpDir, 'token.json');
    fs.writeFileSync(tokenCachePath, JSON.stringify({ access_token: 'token-1' }));
    const account: EmailAccountConfig = {
      id: 'work',
      type: 'outlook-graph',
      label: 'Work',
      user: 'me@example.test',
      clientId: 'client',
      tenantId: 'tenant',
      tokenCachePath,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          value: [
            {
              id: 'm1',
              internetMessageId: '<m1@example.test>',
              from: { emailAddress: { address: 'a@example.test', name: 'A' } },
              subject: 'First',
              body: { contentType: 'text', content: 'Body 1' },
              receivedDateTime: '2026-05-08T01:00:00.000Z',
              importance: 'normal',
            },
          ],
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next-page',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          value: [
            {
              id: 'm2',
              internetMessageId: '<m2@example.test>',
              from: { emailAddress: { address: 'b@example.test', name: 'B' } },
              subject: 'Second',
              body: { contentType: 'text', content: 'Body 2' },
              receivedDateTime: '2026-05-08T02:00:00.000Z',
              importance: 'high',
            },
          ],
        }),
      });
    vi.stubGlobal('fetch', fetchMock);

    try {
      const result = await fetchOutlookGraphAccount(account, new Date('2026-05-08T00:00:00.000Z'));

      expect(result.map((item) => item.message_id)).toEqual(['<m1@example.test>', '<m2@example.test>']);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://graph.microsoft.com/v1.0/next-page');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('fetchOutlookOauthAccount', () => {
  it('reads the cached access token and fetches the mailbox over IMAP OAuth', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-outlook-oauth-'));
    const tokenCachePath = path.join(tmpDir, 'token.json');
    fs.writeFileSync(tokenCachePath, JSON.stringify({ access_token: 'oauth-token-1' }));
    const account: EmailAccountConfig = {
      id: 'work-oauth',
      type: 'outlook-oauth',
      label: 'Work OAuth',
      host: 'outlook.office365.com',
      port: 993,
      user: 'me@example.test',
      clientId: 'client',
      tenantId: 'tenant',
      tokenCachePath,
    };

    try {
      const result = await fetchOutlookOauthAccount(account, new Date('2026-05-08T00:00:00.000Z'));
      expect(result).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(imapMock.capturedOptions).toMatchObject({
      auth: { user: 'me@example.test', accessToken: 'oauth-token-1' },
    });
  });

  it('throws when the token cache has no access_token, naming the provider', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-outlook-oauth-missing-'));
    const tokenCachePath = path.join(tmpDir, 'token.json');
    fs.writeFileSync(tokenCachePath, JSON.stringify({}));
    const account: EmailAccountConfig = {
      id: 'work-oauth',
      type: 'outlook-oauth',
      label: 'Work OAuth',
      host: 'outlook.office365.com',
      port: 993,
      user: 'me@example.test',
      clientId: 'client',
      tenantId: 'tenant',
      tokenCachePath,
    };

    try {
      await expect(fetchOutlookOauthAccount(account, new Date('2026-05-08T00:00:00.000Z'))).rejects.toThrow(
        /Outlook IMAP OAuth token cache is missing access_token/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('fetchEmailAccount dispatch', () => {
  it('routes each account.type to its dedicated fetcher', async () => {
    const gmailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-dispatch-gmail-'));
    writeGmailCredentials(gmailDir, { refresh_token: 'rt', access_token: 'at' });
    gmailMock.listIds = ['dispatch-1'];
    const gmailResult = await fetchEmailAccount(gmailAccount(gmailDir), new Date('2026-05-08T00:00:00.000Z'));
    fs.rmSync(gmailDir, { recursive: true, force: true });
    expect(gmailResult.map((item) => item.message_id)).toEqual(['<dispatch-1@example.test>']);

    const graphDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-dispatch-graph-'));
    const graphTokenPath = path.join(graphDir, 'token.json');
    fs.writeFileSync(graphTokenPath, JSON.stringify({ access_token: 'graph-token' }));
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ value: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const graphAccount: EmailAccountConfig = {
      id: 'work-graph',
      type: 'outlook-graph',
      label: 'Work Graph',
      user: 'me@example.test',
      clientId: 'client',
      tenantId: 'tenant',
      tokenCachePath: graphTokenPath,
    };
    const graphResult = await fetchEmailAccount(graphAccount, new Date('2026-05-08T00:00:00.000Z'));
    vi.unstubAllGlobals();
    fs.rmSync(graphDir, { recursive: true, force: true });
    expect(graphResult).toEqual([]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('graph.microsoft.com');

    const oauthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-dispatch-oauth-'));
    const oauthTokenPath = path.join(oauthDir, 'token.json');
    fs.writeFileSync(oauthTokenPath, JSON.stringify({ access_token: 'oauth-dispatch-token' }));
    const oauthAccount: EmailAccountConfig = {
      id: 'work-oauth',
      type: 'outlook-oauth',
      label: 'Work OAuth',
      host: 'outlook.office365.com',
      port: 993,
      user: 'me@example.test',
      clientId: 'client',
      tenantId: 'tenant',
      tokenCachePath: oauthTokenPath,
    };
    imapMock.capturedOptions = null;
    const oauthResult = await fetchEmailAccount(oauthAccount, new Date('2026-05-08T00:00:00.000Z'));
    fs.rmSync(oauthDir, { recursive: true, force: true });
    expect(oauthResult).toEqual([]);
    expect(imapMock.capturedOptions).toMatchObject({ auth: { accessToken: 'oauth-dispatch-token' } });

    const imapDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-dispatch-imap-'));
    const imapPasswordFile = path.join(imapDir, 'password');
    fs.writeFileSync(imapPasswordFile, 'secret\n');
    const dispatchImapAccount: EmailAccountConfig = {
      id: 'dispatch-imap',
      type: 'imap',
      label: 'dispatch-imap',
      host: 'imap.example.test',
      port: 993,
      user: 'dispatch-imap@example.test',
      passwordFile: imapPasswordFile,
      tls: true,
    };
    const imapResult = await fetchEmailAccount(dispatchImapAccount, new Date('2026-05-08T00:00:00.000Z'));
    fs.rmSync(imapDir, { recursive: true, force: true });
    expect(imapResult).toEqual([]);
  });
});

describe('imapMessageIsSince', () => {
  it('filters date-granular IMAP search results by exact internal timestamp', () => {
    const since = new Date('2026-05-08T18:00:00.000Z');

    expect(imapMessageIsSince({ internalDate: new Date('2026-05-08T17:59:59.999Z') }, since)).toBe(false);
    expect(imapMessageIsSince({ internalDate: new Date('2026-05-08T18:00:00.000Z') }, since)).toBe(true);
  });
});

describe('gmailMessageToEmailItem', () => {
  it('decodes Gmail encoded headers and charset-aware body parts', () => {
    const account: EmailAccountConfig = {
      id: 'gmail',
      type: 'gmail',
      label: 'Gmail',
      credentialsDir: '/tmp/gmail',
    };
    const latin1Cafe = Buffer.from([0x63, 0x61, 0x66, 0xe9]).toString('base64url');

    const item = gmailMessageToEmailItem(
      account,
      {
        id: 'gmail-message-1',
        internalDate: String(Date.parse('2026-05-08T18:00:00.000Z')),
        labelIds: ['IMPORTANT', 'STARRED'],
        payload: {
          headers: [
            { name: 'From', value: '=?UTF-8?B?Sm9zw6k=?= <jose@example.test>' },
            { name: 'Subject', value: '=?UTF-8?Q?Caf=C3=A9_update?=' },
            { name: 'Message-ID', value: '<gmail-message-1@example.test>' },
            { name: 'Content-Type', value: 'text/plain; charset=iso-8859-1' },
          ],
          mimeType: 'text/plain',
          body: { data: latin1Cafe },
        },
      },
      '2026-05-08T18:01:00.000Z',
    );

    expect(item).toMatchObject({
      message_id: '<gmail-message-1@example.test>',
      from_name: 'José',
      from_email: 'jose@example.test',
      subject: 'Café update',
      body: 'café',
      importance: 'high',
      starred: true,
    });
  });
});

describe('fetchImapAccount message priority', () => {
  it.each([
    ['X-Priority: 1', 'high'],
    ['X-Priority: 5', 'low'],
    ['Importance: high', 'high'],
    ['', 'normal'],
  ])('preserves priority from %s', async (header, importance) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinejay-mail-priority-'));
    const passwordFile = path.join(dir, 'password');
    fs.writeFileSync(passwordFile, 'test-password');
    imapMock.messages = [
      {
        uid: 1,
        source: Buffer.from(
          [
            'From: Sender <sender@example.test>',
            'To: recipient@example.test',
            'Subject: Priority test',
            'Date: Mon, 02 Nov 2026 00:00:00 +0000',
            ...(header ? [header] : []),
            '',
            'Synthetic message',
          ].join('\r\n'),
        ),
      },
    ];
    try {
      const items = await fetchImapAccount(
        {
          id: 'priority-test',
          type: 'imap',
          label: 'Test',
          host: 'imap.example.test',
          port: 993,
          user: 'recipient@example.test',
          passwordFile,
          tls: true,
        },
        new Date('2026-11-01T00:00:00Z'),
      );
      expect(items).toHaveLength(1);
      expect(items[0].importance).toBe(importance);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fetchImapAccount socket timeouts', () => {
  it('passes connection/greeting/socket timeouts to ImapFlow', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-imap-pass-'));
    const passwordFile = path.join(tmpDir, 'pass');
    fs.writeFileSync(passwordFile, 'secret\n');
    const account: EmailAccountConfig = {
      id: 'qq',
      type: 'imap',
      label: 'QQ',
      host: 'imap.qq.com',
      port: 993,
      user: 'owner@example.com',
      passwordFile,
      tls: true,
    };

    try {
      await fetchImapAccount(account, new Date('2026-06-12T00:00:00.000Z'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(imapMock.capturedOptions).toMatchObject({
      connectionTimeout: 30_000,
      greetingTimeout: 30_000,
      socketTimeout: 30_000,
    });
  });

  it('attaches an error handler so an async imap socket error cannot crash the host', async () => {
    imapMock.subscribedEvents = [];
    imapMock.lastInstance = null;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-imap-err-'));
    const passwordFile = path.join(tmpDir, 'pass');
    fs.writeFileSync(passwordFile, 'secret\n');
    const account: EmailAccountConfig = {
      id: 'qq',
      type: 'imap',
      label: 'QQ',
      host: 'imap.qq.com',
      port: 993,
      user: 'owner@example.com',
      passwordFile,
      tls: true,
    };

    try {
      await fetchImapAccount(account, new Date('2026-06-12T00:00:00.000Z'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(imapMock.subscribedEvents).toContain('error');
    expect(() => imapMock.lastInstance?.emit('error', new Error('Socket timeout'))).not.toThrow();
  });
});

describe('fetchGmailAccount robustness', () => {
  it('passes a request timeout to the gmail client', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-gmail-timeout-'));
    writeGmailCredentials(tmpDir, { refresh_token: 'rt', access_token: 'at' });
    gmailMock.listIds = ['m1'];

    try {
      await fetchGmailAccount(gmailAccount(tmpDir), new Date('2026-06-12T00:00:00.000Z'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(gmailMock.capturedClientOptions).toMatchObject({ timeout: 30_000 });
    expect(gmailMock.getCalls[0]).toMatchObject({ timeout: 30_000 });
  });

  it('skips a transient mid-batch get() failure instead of rejecting the whole batch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-gmail-skip-'));
    writeGmailCredentials(tmpDir, { refresh_token: 'rt', access_token: 'at' });
    gmailMock.listIds = ['ok1', 'boom', 'ok2'];
    gmailMock.failIds = new Set(['boom']);

    let items;
    try {
      items = await fetchGmailAccount(gmailAccount(tmpDir), new Date('2026-06-12T00:00:00.000Z'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(items.map((item) => item.message_id)).toEqual(['<ok1@example.test>', '<ok2@example.test>']);
    expect(gmailMock.getCalls).toHaveLength(3);
  });

  it('registers a tokens listener that persists refreshed credentials without clobbering refresh_token', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-gmail-token-'));
    writeGmailCredentials(tmpDir, { refresh_token: 'rt-original', access_token: 'at-old', expiry_date: 1 });
    gmailMock.listIds = [];

    try {
      await fetchGmailAccount(gmailAccount(tmpDir), new Date('2026-06-12T00:00:00.000Z'));

      expect(oauthMock.tokenListeners).toHaveLength(1);

      oauthMock.tokenListeners[0]!({ access_token: 'at-new', expiry_date: 2 });
      let written: Record<string, unknown> = {};
      for (let i = 0; i < 50; i++) {
        written = JSON.parse(fs.readFileSync(path.join(tmpDir, 'credentials.json'), 'utf8')) as Record<string, unknown>;
        if (written.access_token === 'at-new') break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(written.access_token).toBe('at-new');
      expect(written.expiry_date).toBe(2);
      expect(written.refresh_token).toBe('rt-original');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('fetchGmailAccount skips stored mail', () => {
  const since = new Date('2026-06-12T00:00:00.000Z');

  function withCredentials<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-gmail-stored-'));
    writeGmailCredentials(tmpDir, { refresh_token: 'rt', access_token: 'at' });
    return run(tmpDir).finally(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  }

  it('downloads only ids that are not stored yet and tags each item with its Gmail id', async () => {
    gmailMock.listIds = ['reply2', 'old1'];
    const asked: string[][] = [];
    const items = await withCredentials((dir) =>
      fetchGmailAccount(gmailAccount(dir), since, {
        storedProviderIds: (_account, ids) => {
          asked.push(ids);
          return new Set(['old1']);
        },
      }),
    );

    expect(asked).toEqual([['reply2', 'old1']]);
    expect(gmailMock.getCalls.map((call) => call.id)).toEqual(['reply2']);
    expect(items).toEqual([expect.objectContaining({ message_id: '<reply2@example.test>', provider_id: 'reply2' })]);
  });

  it('downloads at most 80 bodies per fetch, newest first', async () => {
    gmailMock.listIds = Array.from({ length: 85 }, (_, i) => `m${i}`);
    const reportIncomplete = vi.fn();
    const items = await withCredentials((dir) => fetchGmailAccount(gmailAccount(dir), since, { reportIncomplete }));

    expect(items).toHaveLength(80);
    expect(gmailMock.getCalls.at(-1)?.id).toBe('m79');
    expect(reportIncomplete).toHaveBeenCalledWith('gmail');
  });

  it('stops at a rate limit, keeps what it downloaded and backs the account off', async () => {
    gmailMock.listIds = ['a', 'limited', 'b'];
    gmailMock.rateLimitIds = new Set(['limited']);
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);

    const reportIncomplete = vi.fn();
    const first = await withCredentials((dir) =>
      fetchConfiguredEmails([gmailAccount(dir)], since, { reportIncomplete }),
    );
    const cooldownCall = warnSpy.mock.calls.find(
      (call) => call[0] === 'email: per-account fetch failed, entering cooldown',
    );
    const callsAfterFirst = gmailMock.getCalls.length;
    const second = await withCredentials((dir) => fetchConfiguredEmails([gmailAccount(dir)], since));
    warnSpy.mockRestore();

    expect(first.map((item) => item.provider_id)).toEqual(['a']);
    expect(callsAfterFirst).toBe(2);
    expect(cooldownCall?.[1]).toMatchObject({ cooldownMs: 120_000, keptItems: 1 });
    expect(reportIncomplete).toHaveBeenCalledWith('gmail');
    expect(second).toEqual([]);
    expect(gmailMock.getCalls).toHaveLength(callsAfterFirst);
  });
});

describe('fetchConfiguredEmails account results', () => {
  const since = new Date('2026-06-12T00:00:00.000Z');

  it('reports listing counts, rate limits and accounts skipped while backing off', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-gmail-results-'));
    writeGmailCredentials(tmpDir, { refresh_token: 'rt', access_token: 'at' });
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const results: EmailAccountFetchResult[] = [];
    try {
      gmailMock.listIds = ['stored', 'boom', 'ok', 'limited', 'later'];
      gmailMock.failIds = new Set(['boom']);
      gmailMock.rateLimitIds = new Set(['limited']);
      await fetchConfiguredEmails([gmailAccount(tmpDir)], since, {
        storedProviderIds: () => new Set(['stored']),
        onAccountResult: (result) => results.push(result),
      });
      await fetchConfiguredEmails([gmailAccount(tmpDir)], since, {
        onAccountResult: (result) => results.push(result),
      });
    } finally {
      warnSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    expect(results[0]).toMatchObject({
      account: 'gmail',
      status: 'rate-limited',
      fetched: 1,
      listed: 5,
      alreadyStored: 1,
      deferred: 2,
      failedMessages: 1,
      cooldownMs: 120_000,
    });
    expect(results[1]).toMatchObject({ account: 'gmail', status: 'cooldown', fetched: 0 });
    expect(results[1]!.cooldownMs).toBeGreaterThan(0);
  });

  it('reports fetchers that do not list first with null listing counts', async () => {
    const results: EmailAccountFetchResult[] = [];
    const runner = vi.fn<EmailAccountRunner>(async () => []);
    await fetchConfiguredEmails([imapAccount('qq')], since, { runner, onAccountResult: (r) => results.push(r) });

    expect(results).toEqual([
      {
        account: 'qq',
        type: 'imap',
        status: 'ok',
        fetched: 0,
        listed: null,
        alreadyStored: null,
        deferred: 0,
        failedMessages: 0,
        cooldownMs: null,
      },
    ]);
  });
});

describe('isGmailRateLimit', () => {
  it('treats 429 and 403 rate-limit reasons as throttling, other errors not', () => {
    expect(isGmailRateLimit({ response: { status: 429 } })).toBe(true);
    expect(isGmailRateLimit({ status: 403, errors: [{ reason: 'userRateLimitExceeded' }] })).toBe(true);
    expect(
      isGmailRateLimit({ response: { status: 403, data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } } } }),
    ).toBe(true);
    expect(isGmailRateLimit({ status: 403, errors: [{ reason: 'insufficientPermissions' }] })).toBe(false);
    expect(isGmailRateLimit(new Error('socket hang up'))).toBe(false);
  });
});

describe('fetchConfiguredEmails Gmail cooldown signal', () => {
  it('attaches a token-revocation hint when a Gmail account enters cooldown', async () => {
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const account: EmailAccountConfig = gmailAccount('/tmp/does-not-matter');
    const runner = vi.fn<EmailAccountRunner>(async () => {
      throw new Error('invalid_grant');
    });

    await fetchConfiguredEmails([account], new Date('2026-06-12T00:00:00.000Z'), { runner });

    const cooldownCall = warnSpy.mock.calls.find(
      (call) => call[0] === 'email: per-account fetch failed, entering cooldown',
    );
    warnSpy.mockRestore();

    expect(cooldownCall).toBeDefined();
    expect((cooldownCall![1] as { hint?: string }).hint).toMatch(/refresh_token revoked\/rotated/);
  });
});

describe('stripEmailHtml', () => {
  it('strips style/script blocks, converts block breaks to newlines, and decodes entities', () => {
    const html = [
      '<html><head><style>.a{color:red}</style></head><body>',
      '<p>Hello&nbsp;World &amp; friends</p><br><br>',
      '<div>Line2</div>',
      '<script>alert(1)</script>',
      '<li>Item &#39;quoted&#39;</li>',
      '',
      '',
      '',
      '<p>End &#x2019;s</p>',
      '</body></html>',
    ].join('\n');

    expect(stripEmailHtml(html)).toBe("Hello World & friends\n\nLine2\n\nItem 'quoted'\n\nEnd ’s");
  });

  it('strips remaining inline tags and trims surrounding whitespace', () => {
    expect(stripEmailHtml('  <span>Hi <b>there</b></span>  ')).toBe('Hi there');
  });
});
