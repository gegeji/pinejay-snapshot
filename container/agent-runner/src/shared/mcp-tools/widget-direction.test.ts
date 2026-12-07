import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { chooseDirectionToolDef, handleChooseDirection, type ChooseDirectionInput } from './widget-direction.js';
import { resultText } from './test-helpers.js';

const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
const originalNow = Date.now;
const DIRECTION_ID = `style_${'a'.repeat(32)}`;
const REDRAW_ID = `style_${'b'.repeat(32)}`;

beforeEach(() => {
  process.env.NANOCLAW_HOST_WIDGET_URL = 'http://host:3200';
  process.env.NANOCLAW_AGENT_GROUP_ID = 'main';
  globalThis.setTimeout = ((handler: () => void) => {
    queueMicrotask(handler);
    return 0;
  }) as unknown as typeof setTimeout;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  Date.now = originalNow;
  delete process.env.NANOCLAW_HOST_WIDGET_URL;
});

function drawBody(overrides: Record<string, unknown> = {}) {
  return {
    directionId: DIRECTION_ID,
    category: 'function-relation',
    styleSet: {
      id: 'journal',
      label: '04 期刊图版',
      rootPalette: ':root { --w-paper: #FFFFFF; --w-ink: #000000; }',
      conditions: ['1. 纯白底，两到四个面板'],
      sampleHtml: '<section data-nanoclaw-paper="fixed">sample</section>',
      sampleUrl: 'https://viewer.test/widget/style-sets/journal?variant=two-stacked',
    },
    redrawOf: null,
    designCase: { status: 'awaiting' },
    ...overrides,
  };
}

const DESIGN_CASE: NonNullable<ChooseDirectionInput['designCase']> = {
  conclusion: '价格上限压在均衡价以下时，差额就是短缺。',
  boldMove: { what: '短缺画成两线之间的一段', where: 'b 面板上限价线上', why: '结论成为看得见的距离' },
  requests: [{ type: 'redraw', detail: '期刊图版装不下这个叙事。' }],
  sketchHtml: '<div style="width:400px;height:200px"></div>',
};

const RULED = {
  status: 'ruled',
  rulings: {
    conclusion: { approved: true, reply: '结论是一句判断，图能画出来。' },
    boldMove: { approved: false, reply: '不加阴影，只把那一段上色。' },
    requests: [{ approved: false, reply: '这一套能承载这个内容，不重抽。' }],
  },
  ruledBy: { route: 'codex-oauth', model: 'gpt-6.1-sol' },
};

function hostRuling(posted: Record<string, unknown>, polls: Array<Record<string, unknown>>) {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (init?.method === 'POST') return Response.json(posted, { status: 202 });
    return Response.json(polls.shift() ?? polls.at(-1));
  }) as unknown as typeof fetch;
  return calls;
}

describe('choose_widget_direction', () => {
  test('draw sends the topic and category with the tool call id as seed and returns the drawn set', async () => {
    let posted: any;
    let postedUrl = '';
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
      postedUrl = String(url);
      posted = JSON.parse(String(init?.body));
      return Response.json(drawBody());
    }) as unknown as typeof fetch;

    const result = await handleChooseDirection(
      { action: 'draw', topic: 'Bond price and yield', category: 'function-relation' },
      { toolUseId: 'toolu_42' },
    );
    expect(postedUrl).toBe('http://host:3200/api/widgets/directions');
    expect(posted).toEqual({
      agentGroupId: 'main',
      seed: expect.stringMatching(/^direction:[a-f0-9]{64}$/),
      topic: 'Bond price and yield',
      category: 'function-relation',
    });
    expect(result.isError).toBeFalsy();
    const text = resultText(result);
    expect(text).toContain(`04 期刊图版 for directionId "${DIRECTION_ID}"`);
    expect(text).toContain('--w-paper: #FFFFFF');
    expect(text).toContain('纯白底');
    expect(text).toContain('rendered at https://viewer.test/widget/style-sets/journal?variant=two-stacked');
    expect(text).toContain('<section data-nanoclaw-paper="fixed">sample</section>');
    expect(text).toContain('action "submit"');
  });

  test('an artwork plate draw carries its skeleton to the Host', async () => {
    let posted: any;
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      posted = JSON.parse(String(init?.body));
      return Response.json(drawBody({ category: 'artwork-plate' }));
    }) as unknown as typeof fetch;
    await handleChooseDirection(
      { topic: 'Monet water lilies', category: 'artwork-plate', skeleton: 'full-and-detail' },
      { toolUseId: 'toolu_art' },
    );
    expect(posted).toMatchObject({ category: 'artwork-plate', skeleton: 'full-and-detail' });
  });

  test('short numeric progress tokens satisfy Host validation and remain stable only for the same call', async () => {
    const seeds: string[] = [];
    globalThis.fetch = mock(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      seeds.push(body.seed);
      expect(body.seed.length).toBeGreaterThanOrEqual(8);
      expect(body.seed.length).toBeLessThanOrEqual(200);
      return Response.json(drawBody());
    }) as unknown as typeof fetch;
    await handleChooseDirection({ topic: 'x topic', category: 'icon-count' }, { toolUseId: '0' });
    await handleChooseDirection({ topic: 'x topic', category: 'icon-count' }, { toolUseId: '0' });
    await handleChooseDirection({ topic: 'x topic', category: 'icon-count' }, { toolUseId: '1' });
    expect(seeds[0]).toBe(seeds[1]);
    expect(seeds[2]).not.toBe(seeds[0]);
  });

  test('a draw the Host refuses is corrective text, not a tool fault', async () => {
    globalThis.fetch = mock(async () =>
      Response.json(
        { error: { code: 'DIRECTION_INVALID', message: 'category must be one of quantity-comparison, …' } },
        { status: 400 },
      ),
    ) as unknown as typeof fetch;
    const result = await chooseDirectionToolDef.handler(
      { topic: 'x topic', category: 'poster' },
      { toolUseId: 'toolu_bad' },
    );
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('Invalid arguments for choose_widget_direction: category');
  });

  test('submit posts the design case, waits for the ruling and reports every item', async () => {
    const calls = hostRuling(drawBody({ designCase: { status: 'ruling' } }), [
      drawBody({ designCase: { status: 'ruling' } }),
      drawBody({ designCase: RULED }),
    ]);
    const result = await handleChooseDirection(
      { action: 'submit', directionId: DIRECTION_ID, designCase: DESIGN_CASE },
      {},
    );
    expect(calls[0]).toEqual({
      url: `http://host:3200/api/widgets/directions/${DIRECTION_ID}/design-case`,
      method: 'POST',
      body: { agentGroupId: 'main', designCase: DESIGN_CASE },
    });
    expect(calls.slice(1).map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET http://host:3200/api/widgets/directions/${DIRECTION_ID}?agentGroupId=main`,
      `GET http://host:3200/api/widgets/directions/${DIRECTION_ID}?agentGroupId=main`,
    ]);
    expect(result.isError).toBeFalsy();
    const text = resultText(result);
    expect(text).toContain('- conclusion: approved — 结论是一句判断，图能画出来。');
    expect(text).toContain('- boldMove: rejected — 不加阴影，只把那一段上色。');
    expect(text).toContain('- request 1 (redraw): rejected — 这一套能承载这个内容，不重抽。');
    expect(text).toContain(`pass directionId "${DIRECTION_ID}" on the first widgetRenderer call`);
  });

  test('a case already ruled when submitted is reported without polling', async () => {
    const calls = hostRuling(drawBody({ designCase: RULED }), []);
    const result = await handleChooseDirection(
      { action: 'submit', directionId: DIRECTION_ID, designCase: DESIGN_CASE },
      {},
    );
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(result.content)).toContain('boldMove: rejected');
  });

  test('a granted redraw returns the new set and points the author at the new directionId', async () => {
    const granted = {
      ...RULED,
      rulings: { ...RULED.rulings, requests: [{ approved: true, reply: '期刊图版装不下这段叙事，重抽。' }] },
    };
    hostRuling(drawBody({ designCase: { status: 'ruling' } }), [
      drawBody({
        designCase: granted,
        redraw: drawBody({
          directionId: REDRAW_ID,
          redrawOf: DIRECTION_ID,
          styleSet: { ...drawBody().styleSet, id: 'blueprint', label: '05 工程蓝图' },
        }),
      }),
    ]);
    const result = await handleChooseDirection(
      { action: 'submit', directionId: DIRECTION_ID, designCase: DESIGN_CASE },
      {},
    );
    expect(result.isError).toBeFalsy();
    const text = resultText(result);
    expect(text).toContain('request 1 (redraw): approved');
    expect(text).toContain('The redraw was granted');
    expect(text).toContain(`05 工程蓝图 for directionId "${REDRAW_ID}"`);
    expect(text).toContain(`Submit a new design case for directionId "${REDRAW_ID}"`);
    expect(text).not.toContain(`pass directionId "${DIRECTION_ID}"`);
  });

  test('a failed ruling fails the tool closed and says how to retry', async () => {
    hostRuling(drawBody({ designCase: { status: 'ruling' } }), [
      drawBody({
        designCase: {
          status: 'failed',
          error: { code: 'REVIEWER_ROUTE_UNKNOWN', message: "the author's route is unknown" },
        },
      }),
    ]);
    const result = await handleChooseDirection(
      { action: 'submit', directionId: DIRECTION_ID, designCase: DESIGN_CASE },
      {},
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("the author's route is unknown");
    expect(JSON.stringify(result.content)).toContain('Submit the same directionId again');
  });

  test('a ruling that never arrives fails closed at the deadline', async () => {
    let clock = 0;
    Date.now = () => (clock += 60_000);
    const calls = hostRuling(drawBody({ designCase: { status: 'ruling' } }), [
      drawBody({ designCase: { status: 'ruling' } }),
    ]);
    const result = await handleChooseDirection(
      { action: 'submit', directionId: DIRECTION_ID, designCase: DESIGN_CASE },
      {},
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('no ruling from the Host');
    expect(calls.length).toBeGreaterThan(1);
  });

  test('a design case the Host refuses is corrective text, other Host failures are tool errors', async () => {
    for (const code of ['DESIGN_CASE_INVALID', 'DESIGN_CASE_ALREADY_SUBMITTED', 'DESIGN_CASE_ALREADY_RULED']) {
      globalThis.fetch = mock(async () =>
        Response.json(
          { error: { code, message: `refused: ${code}` } },
          { status: code === 'DESIGN_CASE_INVALID' ? 400 : 409 },
        ),
      ) as unknown as typeof fetch;
      const result = await handleChooseDirection(
        { action: 'submit', directionId: DIRECTION_ID, designCase: DESIGN_CASE },
        {},
      );
      expect(result.isError, code).toBeFalsy();
      expect(JSON.stringify(result.content)).toContain(`refused: ${code}`);
    }
    globalThis.fetch = mock(async () =>
      Response.json(
        { error: { code: 'REVIEWER_UNAVAILABLE', message: 'the Host reviewer is not configured' } },
        { status: 503 },
      ),
    ) as unknown as typeof fetch;
    const unavailable = await handleChooseDirection(
      { action: 'submit', directionId: DIRECTION_ID, designCase: DESIGN_CASE },
      {},
    );
    expect(unavailable.isError).toBe(true);
    expect(JSON.stringify(unavailable.content)).toContain('not configured');
  });

  test('submit needs the directionId from draw', async () => {
    globalThis.fetch = mock(async () => {
      throw new Error('must not reach the Host');
    }) as unknown as typeof fetch;
    const result = await handleChooseDirection({ action: 'submit', directionId: 'direction_1' }, {});
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('directionId returned by action');
  });

  test('schema offers draw and submit with the Host category list and a closed design case', () => {
    const properties = (chooseDirectionToolDef.tool.inputSchema as any).properties;
    expect(properties.action.enum).toEqual(['draw', 'submit']);
    expect(properties.category.enum).toEqual([
      'quantity-comparison',
      'function-relation',
      'process-structure',
      'definition-conclusion',
      'ranking-grouping',
      'icon-count',
      'humanities-narrative',
      'artwork-plate',
    ]);
    expect(properties.designCase.required).toEqual(['conclusion', 'boldMove', 'sketchHtml']);
    expect(properties.designCase.additionalProperties).toBe(false);
    expect(properties.designCase.properties.requests.maxItems).toBe(4);
    expect(properties.designCase.properties.requests.items.properties.type.enum).toEqual([
      'deviate',
      'redraw',
      'format',
      'material',
      'illustrative',
    ]);
    for (const removed of ['dimension', 'reason', 'direction', 'candidates', 'seriousData']) {
      expect(properties[removed]).toBeUndefined();
    }
  });
});
