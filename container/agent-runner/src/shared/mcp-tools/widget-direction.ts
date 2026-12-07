import type { CallToolResult } from '@modelcontextprotocol/server';
import { createHash } from 'node:crypto';

import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';
import { parseHostError, SOFT_WIDGET_REJECTION_CODES, widgetBaseUrl, widgetWriteHeaders } from './widget-client.js';

const CATEGORIES = [
  'quantity-comparison',
  'function-relation',
  'process-structure',
  'definition-conclusion',
  'ranking-grouping',
  'icon-count',
  'humanities-narrative',
  'artwork-plate',
] as const;
const REQUEST_TYPES = ['deviate', 'redraw', 'format', 'material', 'illustrative'] as const;
const ARTWORK_SKELETONS = [
  'single-numbered',
  'image-above-text',
  'full-and-detail',
  'side-by-side',
  'scroll-segments',
] as const;

const DIRECTION_ID_PATTERN = /^style_[0-9a-f]{32}$/;
const RULING_POLL_INTERVAL_MS = 2_000;
const RULING_POLL_DEADLINE_MS = 10 * 60 * 1000;

const directionCallScope = newId('direction-scope');

interface Ruling {
  approved: boolean;
  reply: string;
}

interface DrawBody {
  directionId: string;
  category: string;
  styleSet: Record<string, unknown> & { label: string; sampleHtml: string; sampleUrl: string };
  redrawOf: string | null;
  designCase:
    | { status: 'awaiting' | 'ruling' }
    | { status: 'failed'; error: { code: string; message: string } }
    | { status: 'ruled'; rulings: { conclusion: Ruling; boldMove: Ruling; requests: Ruling[] } };
  redraw?: DrawBody;
}

const designCase = z
  .strictObject({
    conclusion: z.string().max(120).describe('The claim the picture shows, in one sentence.'),
    boldMove: z.strictObject({
      plain: z.boolean().optional().describe('True for 「本色」: the set alone carries the conclusion.'),
      what: z.string().max(200).optional().describe('What is drawn.'),
      where: z.string().max(120).optional().describe('The one place it sits.'),
      why: z.string().max(200).describe('Why it makes the conclusion readable (or why plain).'),
      risk: z.string().max(160).optional().describe('The condition of the set it may touch, if any.'),
    }),
    requests: z
      .array(
        z.strictObject({
          type: z.enum(REQUEST_TYPES),
          detail: z.string().max(300).describe('What you ask for, naming the condition it breaks.'),
        }),
      )
      .max(4)
      .optional(),
    sketchHtml: z
      .string()
      .describe('Grey-box HTML of the layout skeleton, the bold move spot marked; no color, no real data.'),
    sketchNote: z.string().max(120).optional().describe('One sentence under the sketch.'),
  })
  .describe('submit: the design case for the drawn set.');

const chooseDirectionInput = z.strictObject({
  action: z.enum(['draw', 'submit']).default('draw'),
  topic: z.string().max(200).optional().describe('draw: one line naming what the widget shows.'),
  category: z
    .enum(CATEGORIES)
    .optional()
    .describe(
      'draw: quantity-comparison 数量对照, function-relation 函数关系, process-structure 流程结构, definition-conclusion 定义与结论, ranking-grouping 排行与分组, icon-count 图标计数, humanities-narrative 人文叙述, artwork-plate 作品图版.',
    ),
  skeleton: z
    .enum(ARTWORK_SKELETONS)
    .optional()
    .describe('draw, artwork-plate only: the plate skeleton chosen by content.'),
  directionId: z.string().optional().describe('submit: the directionId returned by draw.'),
  designCase: designCase.optional(),
});

export type ChooseDirectionInput = z.input<typeof chooseDirectionInput>;

async function call(
  path: string,
  init: { method: 'GET' } | { method: 'POST'; payload: unknown },
): Promise<{ body: DrawBody } | { result: CallToolResult }> {
  const response = await fetch(`${widgetBaseUrl()}${path}`, {
    method: init.method,
    headers: widgetWriteHeaders(init.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    ...(init.method === 'POST' ? { body: JSON.stringify(init.payload) } : {}),
  });
  if (!response.ok) {
    const parsed = await parseHostError(response);
    const message = parsed?.message ?? `host style request returned ${response.status}`;
    if (parsed?.code && SOFT_WIDGET_REJECTION_CODES.has(parsed.code)) {
      return { result: ok(`Style request rejected: ${message}`) };
    }
    return { result: err(message) };
  }
  return { body: (await response.json()) as DrawBody };
}

function describeDraw(body: DrawBody): string {
  const { sampleHtml, sampleUrl, ...spec } = body.styleSet;
  return (
    `The Host drew style set ${body.styleSet.label} for directionId "${body.directionId}".\n` +
    `Spec (binding; copy rootPalette and fontLinks verbatim, change only the drawn variable):\n` +
    `${JSON.stringify(spec, null, 2)}\n` +
    `Sample (rendered at ${sampleUrl}):\n${sampleHtml}\n`
  );
}

function rulingLines(
  body: DrawBody & { designCase: { status: 'ruled' } },
  designCase: ChooseDirectionInput['designCase'],
): string {
  const rulings = body.designCase.rulings;
  const requests = designCase?.requests ?? [];
  const line = (label: string, ruling: Ruling) =>
    `- ${label}: ${ruling.approved ? 'approved' : 'rejected'} — ${ruling.reply}`;
  return [
    line('conclusion', rulings.conclusion),
    line('boldMove', rulings.boldMove),
    ...rulings.requests.map((ruling, index) =>
      line(`request ${index + 1} (${requests[index]?.type ?? 'request'})`, ruling),
    ),
  ].join('\n');
}

async function waitForRuling(
  path: string,
  agentGroupId: string,
): Promise<{ body: DrawBody } | { result: CallToolResult }> {
  const deadline = Date.now() + RULING_POLL_DEADLINE_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, RULING_POLL_INTERVAL_MS));
    let polled;
    try {
      polled = await call(`${path}?agentGroupId=${encodeURIComponent(agentGroupId)}`, { method: 'GET' });
    } catch {
      continue;
    }
    if ('result' in polled) return polled;
    const status = polled.body.designCase.status;
    if (status === 'ruled' || status === 'failed') return polled;
  }
  return {
    result: err(`design case ruling failed closed: no ruling from the Host within ${RULING_POLL_DEADLINE_MS / 1000}s`),
  };
}

export async function handleChooseDirection(
  input: ChooseDirectionInput,
  ctx: { toolUseId?: string },
): Promise<CallToolResult> {
  const agentGroupId = process.env.NANOCLAW_AGENT_GROUP_ID;
  if (!agentGroupId) return err('NANOCLAW_AGENT_GROUP_ID not set');
  const action = input.action ?? 'draw';
  try {
    if (action === 'draw') {
      const seed =
        ctx.toolUseId === undefined
          ? newId('direction-seed')
          : `direction:${createHash('sha256').update(directionCallScope).update('\0').update(ctx.toolUseId).digest('hex')}`;
      const sent = await call('/api/widgets/directions', {
        method: 'POST',
        payload: {
          agentGroupId,
          seed,
          topic: input.topic,
          category: input.category,
          ...(input.skeleton !== undefined ? { skeleton: input.skeleton } : {}),
        },
      });
      if ('result' in sent) return sent.result;
      return ok(
        describeDraw(sent.body) +
          `Next: call choose_widget_direction with action "submit", this directionId and a designCase: the ` +
          `conclusion in one sentence; the one boldMove (what, where, why it shows the conclusion, which condition ` +
          `it may touch — or plain: true with why the set alone is enough); requests for anything outside the spec ` +
          `(deviate, redraw, format, material, illustrative); and a grey-box sketchHtml of the layout with the bold ` +
          `move's spot marked, no color and no real data. The Host rules on each item before you make the widget.`,
      );
    }
    if (action !== 'submit') return ok('Style request rejected: action must be draw or submit.');
    if (typeof input.directionId !== 'string' || !DIRECTION_ID_PATTERN.test(input.directionId)) {
      return ok('Style request rejected: pass the directionId returned by action "draw".');
    }
    const path = `/api/widgets/directions/${input.directionId}`;
    const sent = await call(`${path}/design-case`, {
      method: 'POST',
      payload: { agentGroupId, designCase: input.designCase },
    });
    if ('result' in sent) return sent.result;
    const ruled = sent.body.designCase.status === 'ruled' ? sent : await waitForRuling(path, agentGroupId);
    if ('result' in ruled) return ruled.result;
    const body = ruled.body;
    if (body.designCase.status === 'failed') {
      return err(
        `design case ruling failed closed: ${body.designCase.error.message}. Submit the same directionId again to retry the ruling.`,
      );
    }
    if (body.designCase.status !== 'ruled') return err('design case ruling did not finish');
    const lines = rulingLines(body as DrawBody & { designCase: { status: 'ruled' } }, input.designCase);
    if (body.redraw) {
      return ok(
        `The Host ruled on the design case:\n${lines}\nThe redraw was granted. ${describeDraw(body.redraw)}` +
          `Submit a new design case for directionId "${body.redraw.directionId}"; make the widget with that one.`,
      );
    }
    return ok(
      `The Host ruled on the design case:\n${lines}\n` +
        `Make the widget now: pass directionId "${body.directionId}" on the first widgetRenderer call. Carry out ` +
        `every approved item as approved and every rejected item as its reply says; do not resubmit. The Host checks ` +
        `colors, fonts, sizes, paper and icons against the spec before each review, and the reviewer checks the ` +
        `conditions and these rulings.`,
    );
  } catch (error) {
    return err(`host widget service unreachable: ${(error as Error).message}`);
  }
}

export const chooseDirectionToolDef = defineTool({
  name: 'choose_widget_direction',
  description: `Required before the first widgetRenderer call of a new infographic, diagram, art or interactive
widget (chart, mockup, map, pieChart and barChart need none). Step 1, action "draw" with a one-line topic and the
content category: the Host draws one whole style set suited to it and returns its full spec, the :root palette,
font links and a sample. An art lesson about a work uses category artwork-plate with a skeleton; it is never
drawn. Step 2, action "submit" with the directionId and your design case; the tool waits while the Host has a
reviewer from the other model family rule on each item, and returns the rulings. Then make the widget with that
directionId. See the widget-author skill.`,
  input: chooseDirectionInput,
  handler: async (input, ctx) => handleChooseDirection(input, { toolUseId: ctx.toolUseId }),
});

registerModuleTools('widget-direction', 'widget', [chooseDirectionToolDef]);
