import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const events = vi.hoisted(() => ({ recordRuntimeEvent: vi.fn() }));
vi.mock('../../shared/db/runtime-events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/db/runtime-events.js')>()),
  recordRuntimeEvent: events.recordRuntimeEvent,
}));

import type { PlaywrightModule, PlaywrightPage, PlaywrightResponse, XStorageState } from './session.js';
import { fetchXStatuses, renderTweetDetail } from './status.js';

function tweet(id: string, author: string, text: string, extra: Record<string, unknown> = {}) {
  return {
    rest_id: id,
    core: { user_results: { result: { core: { screen_name: author, name: `${author} name` } } } },
    legacy: { full_text: text, created_at: 'Tue Oct 06 08:00:00 +0000 2026', ...extra },
  };
}

function entry(result: Record<string, unknown>) {
  return { entryId: `tweet-${result.rest_id}`, content: { itemContent: { tweet_results: { result } } } };
}

const detailPayload = {
  data: {
    threaded_conversation_with_injections_v2: {
      instructions: [
        {
          type: 'TimelineAddEntries',
          entries: [
            entry(tweet('1', 'parent', 'the question')),
            entry({
              ...tweet('2', 'alice', 'the answer'),
              quoted_status_result: { result: tweet('9', 'quoted', 'quoted text') },
            }),
            entry(
              tweet('3', 'alice', 'part two', {
                in_reply_to_status_id_str: '2',
                extended_entities: { media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/a.jpg' }] },
              }),
            ),
            entry(tweet('4', 'bob', 'a stranger reply', { in_reply_to_status_id_str: '2' })),
            entry(tweet('5', 'alice', 'answering bob', { in_reply_to_status_id_str: '4' })),
          ],
        },
      ],
    },
  },
};

describe('renderTweetDetail', () => {
  it('keeps the chain above, the post, and only the author continuation below', () => {
    const rendered = renderTweetDetail(detailPayload, '2')!;
    expect(rendered.title).toBe('@alice: the answer');
    expect(rendered.content).toContain('## Reply chain above');
    expect(rendered.content).toContain('the question');
    expect(rendered.content).toContain('alice name @alice');
    expect(rendered.content).toContain('> Quoting quoted name @quoted');
    expect(rendered.content).toContain('> quoted text');
    expect(rendered.content).toContain('## Author continuation');
    expect(rendered.content).toContain('Media: https://pbs.twimg.com/a.jpg');
    expect(rendered.content).toContain('part two');
    expect(rendered.content).not.toContain('a stranger reply');
    expect(rendered.content).not.toContain('answering bob');
  });

  it('returns null when the requested post is not in the payload', () => {
    expect(renderTweetDetail(detailPayload, '77')).toBeNull();
  });
});

describe('fetchXStatuses', () => {
  let tmpDir: string;
  let file: string;

  const loggedIn: XStorageState = {
    cookies: [
      {
        name: 'auth_token',
        value: 'a',
        domain: '.x.com',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: 'None',
      },
    ],
    origins: [],
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'x-status-'));
    file = path.join(tmpDir, 'storage-state.json');
    fs.writeFileSync(file, JSON.stringify(loggedIn));
    events.recordRuntimeEvent.mockReset();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function fakeBrowser(landing: string, state: XStorageState, payload: unknown): PlaywrightModule {
    const response: PlaywrightResponse = {
      url: () => 'https://x.com/i/api/graphql/abc/TweetDetail?variables=1',
      status: () => 200,
      json: async () => payload,
    };
    const page: PlaywrightPage = {
      on: () => undefined,
      waitForResponse: async () => response,
      goto: async () => undefined,
      url: () => landing,
      waitForTimeout: async () => undefined,
      mouse: { wheel: async () => undefined },
      close: async () => undefined,
    };
    const context = { newPage: async () => page, storageState: async () => state, close: async () => undefined };
    return {
      chromium: {
        launch: async () => ({ newContext: async () => context, close: async () => undefined }),
        launchPersistentContext: vi.fn(),
      },
    };
  }

  it('reads a post with the stored login', async () => {
    const results = await fetchXStatuses(['https://x.com/alice/status/2'], {
      budgetMs: 10_000,
      entryPoint: 'test',
      env: { NANOCLAW_X_STORAGE_STATE: file },
      playwright: fakeBrowser('https://x.com/alice/status/2', loggedIn, detailPayload),
    });
    expect(results).toEqual([expect.objectContaining({ ok: true, title: '@alice: the answer' })]);
    expect(events.recordRuntimeEvent).not.toHaveBeenCalled();
  });

  it('reports an expired login once for every URL and records the event', async () => {
    const results = await fetchXStatuses(['https://x.com/alice/status/2', 'https://x.com/alice/status/3'], {
      budgetMs: 10_000,
      entryPoint: 'test',
      env: { NANOCLAW_X_STORAGE_STATE: file },
      playwright: fakeBrowser('https://x.com/i/flow/login?redirect_after_login=%2F', loggedIn, {}),
    });
    expect(results.map((result) => !result.ok && result.reason)).toEqual(['login-expired', 'login-expired']);
    expect(events.recordRuntimeEvent).toHaveBeenCalledTimes(1);
    expect(events.recordRuntimeEvent.mock.calls[0][0].detail).toMatchObject({
      kind: 'x-auth.session-expired',
      entryPoint: 'test',
      affectedUrls: 2,
    });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(loggedIn);
  });

  it('treats a page that lost auth_token as logged out even if it rendered', async () => {
    const results = await fetchXStatuses(['https://x.com/alice/status/2'], {
      budgetMs: 10_000,
      entryPoint: 'test',
      env: { NANOCLAW_X_STORAGE_STATE: file },
      playwright: fakeBrowser('https://x.com/alice/status/2', { cookies: [], origins: [] }, detailPayload),
    });
    expect(results).toEqual([expect.objectContaining({ ok: false, reason: 'login-expired' })]);
  });
});
