import type Database from 'better-sqlite3';

import { recordDesignCase, recordDesignCaseRulings, recordStyleDraw } from './db.js';
import { styleSet, type StyleChoice } from './style-sets/catalog.js';
import { variantSample } from './style-sets/present.js';
import type { DesignCase, DesignCaseRulings } from './style-sets/design-case.js';
import { STYLE_REQUIRED_KINDS, widgetArtifactKindOf } from './visual-contract-validation.js';

export const TEST_STYLE: StyleChoice = { styleSetId: 'journal', variantId: null, category: 'function-relation' };

export const TEST_DESIGN_CASE: DesignCase = {
  conclusion: '价格上限压在均衡价以下时，差额就是短缺。',
  boldMove: {
    plain: false,
    what: '把短缺画成两线之间的一段，全图唯一上色',
    where: 'b 面板上限价那条线上',
    why: '结论直接成为一段看得见的距离',
    risk: '',
  },
  requests: [{ type: 'deviate', detail: '在图上方加标题，碰到成立条件第 2 条。' }],
  sketchHtml: '<div style="width:400px;height:200px;border:1px solid #A1A1AA"></div>',
  sketchNote: '紫色框为大胆的一笔落点之处。',
};

export const TEST_RULINGS: DesignCaseRulings = {
  conclusion: { approved: true, reply: '结论是一句判断，图能画出来。' },
  boldMove: { approved: true, reply: '短缺画成两线之间的一段，唯一上色。' },
  requests: [{ approved: false, reply: '不加图上标题，结论移到图注第一句。' }],
};

export const TEST_REVIEWER = { route: 'codex-oauth', model: 'gpt-6.1-sol' };

let sequence = 0;

export function ruledTestDraw(
  db: Database.Database,
  agentGroupId: string,
  choice: StyleChoice = TEST_STYLE,
  rulings: DesignCaseRulings = TEST_RULINGS,
): string {
  sequence += 1;
  const draw = recordStyleDraw(db, {
    agentGroupId,
    seed: `test-style-${sequence}-${Date.now()}`,
    topic: 'Synthetic test topic',
    draw: () => choice,
  });
  recordDesignCase(db, draw.id, TEST_DESIGN_CASE);
  return recordDesignCaseRulings(db, draw.id, rulings, TEST_REVIEWER).id;
}

export function withTestDirection(db: Database.Database, body: Record<string, unknown>): Record<string, unknown> {
  if ('directionId' in body || typeof body.html !== 'string' || typeof body.agentGroupId !== 'string') return body;
  const kind = widgetArtifactKindOf(body.html);
  if (!kind || !STYLE_REQUIRED_KINDS.includes(kind)) return body;
  return { ...body, directionId: ruledTestDraw(db, body.agentGroupId) };
}

export function styledTestHtml(
  body: string,
  options: { choice?: StyleChoice; kind?: 'interactive' | 'infographic' } = {},
): string {
  const choice = options.choice ?? TEST_STYLE;
  const set = styleSet(choice.styleSetId);
  const sample = variantSample(set, choice.variantId);
  const links = sample.match(/<link\b[^>]*>/gi) ?? [];
  const root = sample.match(/:root\s*\{[^}]*\}/)?.[0];
  const family = /font-family:\s*([^;"]+)/.exec(sample)?.[1]?.trim();
  if (!root || !family) throw new Error(`sample of ${set.id} has no palette or font family`);
  const [kind, style] =
    options.kind === 'infographic' ? ['infographic', 'directed'] : ['interactive', 'interactive-control'];
  return (
    `<div data-nanoclaw-contract="1" data-nanoclaw-kind="${kind}" data-nanoclaw-style="${style}" style="display:contents">` +
    `${links.join('')}<style>${root}</style>` +
    `<section data-nanoclaw-paper="fixed" style="background: var(--w-paper); color: var(--w-ink); font-family: ${family}; ` +
    `font-size: ${set.minFontPx}px; line-height: ${set.minLineHeight}">${body}</section></div>`
  );
}
