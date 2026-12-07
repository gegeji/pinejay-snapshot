import type Database from 'better-sqlite3';

import { createWidget, patchWidgetHtml, publishWidget, writeScreenshotCapture, writeVisualReview } from '../db.js';
import {
  listFeedback,
  parseFeedbackChecks,
  parseFeedbackResponses,
  recordFeedbackResponses,
  type FeedbackCheckInput,
  type FeedbackDecision,
  type ReviewFeedbackInput,
} from '../review-trail.js';

const pass = { status: 'pass' as const, justification: 'Visible evidence supports this verdict.' };
const revise = { status: 'revise' as const, justification: 'Visible evidence shows a problem to fix.' };

type Dimension = 'design' | 'styleCompliance';

function review(
  db: Database.Database,
  widgetId: string,
  revised: Dimension[],
  feedback: ReviewFeedbackInput[],
  checks: FeedbackCheckInput[] = [],
) {
  const row = db.prepare('SELECT html_revision, state_version FROM widgets WHERE id=?').get(widgetId) as {
    html_revision: number;
    state_version: number;
  };
  const capture = writeScreenshotCapture(db, widgetId, row.html_revision, row.state_version, 'c'.repeat(64));
  const priorChecks = parseFeedbackChecks(
    checks,
    listFeedback(db, widgetId).filter((item) => item.status === 'awaiting_check'),
  );
  return writeVisualReview(db, widgetId, capture.id, {
    design: revised.includes('design') ? revise : pass,
    informationAccuracy: pass,
    aesthetics: pass,
    kindClassification: { observedKind: 'chart', matchesDeclaredKind: true, justification: 'It is visibly a chart.' },
    styleCompliance: { ...(revised.includes('styleCompliance') ? revise : pass), almaLikeComposition: false },
    copyTone: pass,
    feedback,
    priorChecks,
  } as any);
}

function revision(
  db: Database.Database,
  widgetId: string,
  version: number,
  answers: Array<[string, FeedbackDecision, string]>,
) {
  patchWidgetHtml(db, widgetId, `<p>version ${version} draft a</p>`);
  patchWidgetHtml(db, widgetId, `<p>version ${version} draft b</p>`);
  const patched = patchWidgetHtml(db, widgetId, `<p>version ${version}</p>`);
  const parsed = parseFeedbackResponses(
    answers.map(([id, decision, note]) => ({ id, decision, note })),
    listFeedback(db, widgetId),
    'revision',
  );
  recordFeedbackResponses(db, widgetId, parsed, {
    source: 'revision',
    htmlRevision: patched.htmlRevision,
    stateVersion: 0,
  });
}

const implemented = (id: string, justification: string): FeedbackCheckInput => ({
  id,
  outcome: 'implemented',
  justification,
});

export function buildSampleTrail(db: Database.Database, advance: (ms: number) => void): string {
  const widget = createWidget(db, { agentGroupId: 'g', html: '<p>version 1</p>' });
  const id = widget.id;
  advance(60_000);
  review(
    db,
    id,
    ['design', 'styleCompliance'],
    [
      { dimension: 'design', text: 'The title says a relation map, but only two text columns show.' },
      { dimension: 'styleCompliance', text: 'Both channels end in event boxes with arrows; draw stop marks.' },
      { dimension: 'design', text: 'Make one main figure of the narrowing space, not stacked paragraphs.' },
      { dimension: 'aesthetics', text: 'Shorten each paragraph into a short label on the figure.' },
      { dimension: 'designLayer', text: 'Do not repeat the three-brake chart already published.' },
    ],
  );
  advance(3 * 60_000);
  revision(db, id, 2, [
    ['F1', 'adopt', '改为两条真实的事件关系链。'],
    ['F2', 'adopt', '两路都以终止符结束。'],
    ['F3', 'adopt', '以逐渐变窄的通道为主图。'],
    ['F4', 'adopt', '每个节点一到两行短标注。'],
    ['F5', 'adopt', '采用收窄的双通道。'],
  ]);
  advance(60_000);
  review(
    db,
    id,
    ['styleCompliance'],
    [
      { dimension: 'styleCompliance', text: 'Draw a node at each event on both wedges, with arrows between them.' },
      { dimension: 'designLayer', text: 'Turn the domestic channel into a step at the May 15 date.' },
    ],
    [
      implemented('F1', 'Two chains with stop marks replace the text cards.'),
      {
        id: 'F2',
        outcome: 'not_implemented',
        justification: 'The international channel has arrows but no event nodes.',
      },
      implemented('F3', 'The narrowing wedge is now the main figure.'),
      implemented('F4', 'Each event keeps a bold label and one or two lines.'),
      implemented('F5', 'The narrowing channel replaces the three-brake layout.'),
    ],
  );
  advance(60_000);
  revision(db, id, 3, [
    ['F2', 'adopt', '两条通道各有三个事件节点。'],
    ['F6', 'adopt', '放大六个节点并加粗连接线。'],
    ['F7', 'adopt', '国内通道改为阶梯式骤缩。'],
  ]);
  review(
    db,
    id,
    ['design'],
    [{ dimension: 'design', text: 'The red step block covers the top of the headline; leave 12px.' }],
    [
      implemented('F2', 'Both channels have three event nodes and end marks.'),
      implemented('F6', 'Three nodes on the red band, joined by a line.'),
      implemented('F7', 'The domestic band drops as a step, not a slope.'),
    ],
  );
  advance(60_000);
  revision(db, id, 4, [['F8', 'adopt', '色带下边缘上移 20px。']]);
  review(
    db,
    id,
    [],
    [{ dimension: 'aesthetics', text: 'Mark the Shanghai battle on the 1932 position of the channel.' }],
    [implemented('F8', 'The new capture leaves space between the step and the title.')],
  );
  advance(60_000);
  publishWidget(db, id, {
    declines: parseFeedbackResponses(
      [{ id: 'F9', decision: 'decline', note: '上海停战属于另一套机制，单独列出更清楚。' }],
      listFeedback(db, id),
      'publication',
    ),
  });
  return id;
}
