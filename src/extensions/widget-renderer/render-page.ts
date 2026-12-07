import { injectWidgetShell, THEME_CSS } from './inject.js';
import {
  POLL_INTERVAL_MS,
  RUN_SCRIPTS_DELAY_MS,
  IFRAME_MIN_HEIGHT,
  IFRAME_MAX_HEIGHT,
  WIDGET_VIEWPORT_WIDTH,
  IFRAME_MAX_WIDTH,
  LEGACY_WIDGET_THEMES,
  WIDGET_THEME_STORAGE_KEY,
  WIDGET_THEMES,
  WIDGET_THEME_LABELS,
  type WidgetTheme,
} from './constants.js';
import type { RuledDesignCase, StyleCheckRun, WidgetStyle } from './db.js';
import { DESIGN_REQUEST_LABELS } from './style-sets/design-case.js';
import { STYLE_CHECK_KEYS, STYLE_CHECK_LABELS, type StyleCheckResult } from './style-sets/checks.js';
import { describeChoice } from './style-sets/present.js';
import type {
  FeedbackDecision,
  FeedbackDimension,
  FeedbackKind,
  FeedbackOutcome,
  FeedbackStatus,
  ReviewTrail,
  ReviewTrailCapture,
  ReviewTrailCheck,
  ReviewTrailIndexItem,
  ReviewTrailRaised,
  ReviewTrailResponse,
  ReviewTrailReviewStep,
  ReviewTrailStep,
} from './review-trail.js';

export interface WidgetRenderInput {
  id: string;
  title: string | null;
  html: string;
  isStreaming: boolean;
  publicationId?: string;
  captureId?: string;
  stateSnapshot?: string;
  theme: WidgetTheme;
  mapboxPublicToken?: string;
  loopbackToken?: string;
  reviewRecord?: ReviewRecordInput;
}

export interface ReviewRecordInput {
  style: WidgetStyle | null;
  designCase: RuledDesignCase | null;
  kind?: string | null;
  sampleUrl?: string | null;
  sketchUrl?: string | null;
  styleChecks?: StyleCheckRun[];
  trail: ReviewTrail;
  current?: CurrentVisualReview;
}

export interface CurrentVisualReview {
  htmlRevision: number;
  stateVersion: number;
  designJustification: string;
  informationJustification: string;
  aestheticsJustification: string;
  kindJustification: string;
  styleJustification: string;
  copyJustification?: string;
  aestheticsStatus?: 'pass' | 'revise';
  designLayer?: ReviewPanelDesignLayer;
}

interface ReviewPanelDesignAnswer {
  answer: boolean;
  justification: string;
}

export interface ReviewPanelDesignLayer {
  followsDirection: ReviewPanelDesignAnswer;
  resemblesRecent: ReviewPanelDesignAnswer;
  advice: string;
}
export type RenderMode = 'standard' | 'rasterize' | 'review' | 'snapshot';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const RECORD_TEXT = {
  basisTitle: '制作依据',
  basisNone: '这件作品创建时没有抽选风格。',
  style: '风格',
  specLink: '规格和样张',
  variant: (label: string) => `可变项取${label}。`,
  conclusion: '结论',
  boldMove: '大胆的一笔',
  boldMovePlain: '本色：',
  requests: '其他申请',
  sketch: '草图',
  sketchTitle: '设计案草图',
  approved: '批准',
  rejected: '驳回',
  stepDraw: '抽风格',
  stepCase: '交设计案',
  stepRuling: '批设计案',
  drawn: (set: string, variant: string | null) => `Host 抽中 ${set}${variant ? `，可变项取${variant}` : ''}。`,
  caseSubmitted: (requests: number) =>
    `作者交设计案：结论、大胆的一笔、${requests > 0 ? `${requests} 项申请` : '没有其他申请'}和草图。内容见上方制作依据。`,
  ruled: (total: number, approved: number) =>
    approved === total
      ? `批复 ${total} 项，全部批准。`
      : `批复 ${total} 项：${approved} 项批准，${total - approved} 项驳回。驳回的那项照批复改，不用重交设计案。`,
  rulingPassed: '通过',
  checkFailedTag: 'Host 校验未过',
  checkFailedFirst: (version: number, count: number) =>
    `作者完成第 ${version} 版，Host 校验发现 ${count} 处不合规格而退回。`,
  checkFailedAgain: (count: number) => `再交，Host 校验发现 ${count} 处不合规格而退回。`,
  checkPassedAfter: (review: number) => `作者修正后再交，校验通过，进入第 ${review} 次评审。`,
  checkPassedLane: 'Host 校验通过',
  stepSubmitVersion: (version: number) => `提交第 ${version} 版`,
  stepRevisionVersion: (version: number) => `修订为第 ${version} 版`,
  thumbCaption: (version: number) => `第 ${version} 版缩略图（点击放大）`,
  styleSummary: (cases: number, reviews: number, items: number) =>
    `设计案 ${cases} 版，成稿评审 ${reviews} 次，${items} 条意见`,
  implementedChip: (count: number) => `${count} 条已落实`,
  returnedChip: (count: number) => `Host 校验退回 ${count} 次`,
  hostChecks: 'Host 校验',
  categoriesTitle: '评审意见类别',
  blockingGroup: '阻断类',
  adviceGroup: '建议类',
  adviceGroupNote: '只作建议，不影响能否发布',
  blockingPassed: '阻断类全部通过',
  noAdvice: '无意见',
  followsSet: '执行抽中的风格和设计案',
  resemblesRecent: '与近期作品雷同',
  trailTitle: '评审过程',
  trailHow: '作者每次修订时，同时提交新版本和对每条意见的回应。下一次评审先复核这些回应，再提出新意见。',
  trailNoRounds: '没有评审记录。',
  stepSubmit: '提交',
  stepReview: (number: number) => `第 ${number} 次评审`,
  reviewedBy: (reviewer: string, author: string | null) =>
    author ? `由 ${reviewer} 评审，作者是 ${author}` : `由 ${reviewer} 评审`,
  stepRevision: '修订',
  stepPublication: '发布',
  versionLabel: (version: number) => `第 ${version} 版`,
  submitted: (version: number) => `作者完成第 ${version} 版，请求评审。`,
  revised: (version: number, answered: number) =>
    answered > 0 ? `作者提交第 ${version} 版，同时回应 ${answered} 条意见` : `作者提交第 ${version} 版`,
  answeredOnly: (version: number, answered: number) => `作者保留第 ${version} 版，回应 ${answered} 条意见`,
  published: (version: number | null, declined: number) =>
    (version === null ? '作者发布' : `作者发布第 ${version} 版`) +
    (declined > 0 ? `，没有采纳 ${declined} 条建议` : ''),
  checkedTitle: '复核上次的回应',
  raisedTitle: '新意见',
  reopened: '阻断意见，作者需要再修订一次',
  noRecheck: '建议不影响发布。发布后没有再评审，这条理由没有经过复核。',
  mainView: '默认视图',
  viewsNote: '视图由作者声明，最多 4 个。每个视图按当时的 HTML 和对应状态重绘。',
  captureMissing: '这一版 HTML 没有保存，无法重绘。',
  legacyIntro: '这件作品评审时还没有记录逐条意见和作者回应。下面是当时评审给出的整段意见。',
  legacyInstructions: '修改说明',
  legacyAdvice: '设计建议',
  legacyNone: '当时评审没有给出整段意见。',
  legacyNoResponse: '作者回应未记录',
  indexTitle: '按意见查看',
  indexSource: '每条意见的最终结果。点一行，时间线高亮它出现的每一步。',
  currentTitle: '当前版本评审',
  currentSource: (review: number | null, version: number | null, state: number) => {
    const stateText = state > 0 ? `状态第 ${state} 版` : '';
    if (review !== null && version !== null)
      return `第 ${review} 次评审的结论，对应第 ${version} 版${stateText ? `和${stateText}` : ''}。`;
    if (version !== null) return `对应第 ${version} 版${stateText ? `和${stateText}` : ''}的评审结论。`;
    return `对应当前版本${stateText ? `和${stateText}` : ''}的评审结论。`;
  },
  currentStale: (review: number | null) =>
    `页面状态在发布后改变过，这里没有与当前状态对应的评审；发布时的结论见评审过程的${
      review === null ? '最后一次评审' : `第 ${review} 次评审`
    }。`,
  allPassed: (count: number) => `${VERDICT_COUNT_LABELS[count] ?? count}项全部通过`,
  passedWithAdvice: (passed: number, advised: number) =>
    `${VERDICT_COUNT_LABELS[passed] ?? passed}项通过，${VERDICT_COUNT_LABELS[advised] ?? advised}项为建议修改`,
  adviceRevise: '需修改，只作建议',
  designLayerTitle: '设计层',
  designLayerNote: '只作建议，不影响能否发布。',
  designLayerItems: (labels: string[]) => `建议已拆成上面的意见 ${labels.join('、')}。`,
};

const VERDICT_COUNT_LABELS: Record<number, string> = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六' };
const TIMES_LABELS: Record<number, string> = { 2: '两', 3: '三', 4: '四', 5: '五', 6: '六' };

const DIMENSION_LABELS: Record<FeedbackDimension, string> = {
  design: '设计层级',
  informationAccuracy: '信息准确性',
  aesthetics: '审美',
  kindClassification: '类型一致性',
  styleCompliance: '风格合规',
  copyTone: '文案',
  designLayer: '设计',
};
const KIND_LABELS: Record<FeedbackKind, string> = { blocking: '阻断', advice: '建议' };
const VERDICT_LABELS = { pass: '通过', revise: '需修改' } as const;

type Tone = 'ok' | 'warn' | 'bad' | 'adopt' | 'neutral';
const DECISION_TAGS: Record<FeedbackDecision, [string, Tone]> = {
  adopt: ['采纳', 'adopt'],
  decline: ['不采纳', 'warn'],
  dispute: ['有异议', 'warn'],
};
const OUTCOME_TAGS: Record<FeedbackOutcome, [string, Tone]> = {
  implemented: ['已落实', 'ok'],
  not_implemented: ['未落实', 'bad'],
  reason_accepted: ['理由成立', 'ok'],
  reason_rejected: ['理由不成立', 'bad'],
};
const STATUS_TAGS: Record<FeedbackStatus, [string, Tone]> = {
  implemented: ['已落实', 'ok'],
  reason_accepted: ['理由成立', 'ok'],
  declined_at_publication: ['未采纳', 'warn'],
  not_implemented: ['未落实', 'bad'],
  reason_rejected: ['理由不成立', 'bad'],
  awaiting_response: ['待回应', 'bad'],
  awaiting_check: ['待复核', 'warn'],
};

export function modelDisplayName(model: string): string {
  const id = model.toLowerCase();
  if (/(^|[/_-])gpt/.test(id)) return 'GPT';
  for (const tier of ['opus', 'sonnet', 'haiku', 'fable']) {
    if (id.includes(tier)) return tier[0].toUpperCase() + tier.slice(1);
  }
  return model;
}

function tag(text: string, tone: Tone, extra = ''): string {
  return `<span class="wr-tag${extra}" data-tone="${tone}">${text}</span>`;
}

function kindTag(kind: FeedbackKind): string {
  return tag(KIND_LABELS[kind], kind === 'blocking' ? 'bad' : 'neutral');
}

export function reviewTrailSummary(trail: ReviewTrail): string {
  const { summary } = trail;
  if (summary.reviews === 0) return RECORD_TEXT.trailNoRounds;
  let text = `${summary.reviews} 次评审`;
  if (summary.revisions > 0) text += `，${summary.revisions} 次修订`;
  if (summary.lastVerdict === 'pass') {
    text +=
      summary.publishedVersion !== null && summary.publishedVersion === summary.lastVersion
        ? `，最后在第 ${summary.lastVersion} 版通过并发布。`
        : `，最后在第 ${summary.lastVersion} 版通过。`;
  } else {
    text += '，最后一次评审判需修改。';
  }
  if (!trail.feedbackRecorded) return text;
  if (summary.items === 0) return `${text}评审没有提出意见。`;
  if (summary.implemented === summary.items) return `${text}${summary.items} 条意见全部落实。`;
  const parts = (
    [
      [summary.implemented, '条已落实'],
      [summary.reasonAccepted, '条不采纳的理由成立'],
      [summary.declinedAtPublication, '条建议在发布时没有采纳'],
      [summary.notImplemented, '条建议未落实'],
      [summary.reasonRejected, '条建议不采纳的理由不成立'],
      [summary.open, '条待回应或待复核'],
    ] as Array<[number, string]>
  )
    .filter(([count]) => count > 0)
    .map(([count, label]) => `${count} ${label}`);
  return `${text}${summary.items} 条意见中 ${parts.join('，')}。`;
}

export function reviewStepSentence(step: ReviewTrailReviewStep): string {
  const head = `评审第 ${step.version} 版`;
  if (!step.feedbackRecorded) return head;
  const raised = step.raised.length;
  if (step.checks.length === 0) return raised === 0 ? `${head}，没有提出意见` : `${head}，提出 ${raised} 条意见`;
  const checks = step.checks;
  const implemented = checks.filter((check) => check.outcome === 'implemented').length;
  let checked: string;
  if (implemented === checks.length) {
    checked = checks.length === 1 ? '已落实' : '全部落实';
  } else {
    const named = (outcome: FeedbackOutcome) =>
      checks
        .filter((check) => check.outcome === outcome)
        .map((check) => check.label)
        .join('、');
    const accepted = checks.filter((check) => check.outcome === 'reason_accepted').length;
    checked = [
      implemented > 0 ? `${implemented} 条已落实` : '',
      accepted > 0 ? `${accepted} 条理由成立` : '',
      named('not_implemented') ? `${named('not_implemented')} 未落实` : '',
      named('reason_rejected') ? `${named('reason_rejected')} 理由不成立` : '',
    ]
      .filter(Boolean)
      .join('，');
  }
  const more =
    raised === 0
      ? '没有提出新意见'
      : step.raised.every((item) => item.kind === 'advice')
        ? `另提 ${raised} 条建议`
        : `另提 ${raised} 条新意见`;
  return `${head}。复核 ${checks.length} 条，${checked}；${more}`;
}

export function reviewIndexNote(item: ReviewTrailIndexItem): string {
  const last = item.checks.at(-1);
  const failed = (check: { review: number; outcome: FeedbackOutcome }) =>
    `第 ${check.review} 次评审判${check.outcome === 'not_implemented' ? '未落实' : '理由不成立'}`;
  switch (item.status) {
    case 'implemented':
    case 'reason_accepted': {
      if (!last) return '';
      const confirmed = `第 ${last.review} 次评审确认`;
      if (item.checks.length === 1) return confirmed;
      const times = item.revisionDecisions.length;
      const verb = item.revisionDecisions.every((decision) => decision === 'adopt') ? '改了' : '回应了';
      const earlier = item.checks.slice(0, -1).map(failed);
      return `${verb}${TIMES_LABELS[times] ?? times}次。${[...earlier, confirmed].join('，')}`;
    }
    case 'declined_at_publication':
      return '发布时说明理由，没有复核';
    case 'not_implemented':
    case 'reason_rejected':
      return last ? failed(last) : '';
    case 'awaiting_response':
      return last ? `${failed(last)}，等作者再修订` : '等作者回应';
    case 'awaiting_check':
      return '作者已回应，等下一次评审复核';
  }
}

function sectionHead(id: string, title: string, source: string, badge = ''): string {
  return `<div class="wr-head">
      <h2 id="${id}">${title}</h2>
      ${badge}
      <p class="wr-source">${source}</p>
    </div>`;
}

function field(name: string, value: string): string {
  return `<div class="wr-field"><span class="wr-field-label">${name}</span><span class="wr-field-value">${value}</span></div>`;
}

function rulingLine(ruling: { approved: boolean; reply: string }): string {
  return `<span class="wr-ruling">${tag(ruling.approved ? RECORD_TEXT.approved : RECORD_TEXT.rejected, ruling.approved ? 'ok' : 'bad')}<span class="wr-ruling-reply">${escapeHtml(ruling.reply)}</span></span>`;
}

const KIND_NAMES: Record<string, string> = {
  infographic: '信息图',
  diagram: '关系图',
  art: '插图',
  interactive: '交互图',
  chart: '图表',
  map: '地图',
  mockup: '界面原型',
};

function buildBasisSection(record: ReviewRecordInput): string {
  const style = record.style;
  const ruled = record.designCase;
  if (!style || !ruled) {
    return `
  <section class="wr-card" data-record="basis" aria-labelledby="widget-record-basis">
    ${sectionHead('widget-record-basis', RECORD_TEXT.basisTitle, RECORD_TEXT.basisNone)}
  </section>`;
  }
  const choice = describeChoice(style);
  const kind = record.kind ? KIND_NAMES[record.kind] : null;
  const { designCase, rulings } = ruled;
  const bold = designCase.boldMove;
  const boldText = bold.plain
    ? `${RECORD_TEXT.boldMovePlain}${escapeHtml(bold.why)}`
    : escapeHtml([bold.what, bold.where].filter(Boolean).join('，'));
  const requests = designCase.requests
    .map(
      (request, index) => `<div class="wr-request">
          <span class="wr-field-text"><strong>${DESIGN_REQUEST_LABELS[request.type]}：</strong>${escapeHtml(request.detail)}</span>
          ${rulings.requests[index] ? rulingLine(rulings.requests[index]!) : ''}
        </div>`,
    )
    .join('');
  const rows = [
    field(
      RECORD_TEXT.style,
      `<span class="wr-style-line"><span class="wr-style-name">${escapeHtml(kind ? `${kind}，${choice.set}` : choice.set)}</span>${
        record.sampleUrl
          ? `<a class="wr-link" href="${escapeHtml(record.sampleUrl)}" target="_blank" rel="noopener">${RECORD_TEXT.specLink}</a>`
          : ''
      }</span><span class="wr-field-note">${escapeHtml(`${choice.variant ? RECORD_TEXT.variant(choice.variant) : ''}${choice.categoryNote}`)}</span>`,
    ),
    field(
      RECORD_TEXT.conclusion,
      `<span class="wr-field-text">${escapeHtml(designCase.conclusion)}</span>${rulings.conclusion.approved ? '' : rulingLine(rulings.conclusion)}`,
    ),
    field(RECORD_TEXT.boldMove, `<span class="wr-field-text">${boldText}</span>${rulingLine(rulings.boldMove)}`),
    designCase.requests.length > 0 ? field(RECORD_TEXT.requests, `<span class="wr-requests">${requests}</span>`) : '',
    record.sketchUrl
      ? field(
          RECORD_TEXT.sketch,
          `<span class="wr-sketch"><a class="wr-thumb wr-sketch-thumb" href="${escapeHtml(record.sketchUrl)}" target="_blank" rel="noopener" aria-label="${RECORD_TEXT.sketchTitle}">
            <iframe class="wr-thumb-frame" data-src="${escapeHtml(record.sketchUrl)}?mode=snapshot" loading="lazy" tabindex="-1" aria-hidden="true" title="${RECORD_TEXT.sketchTitle}"></iframe>
          </a>${designCase.sketchNote ? `<span class="wr-field-note">${escapeHtml(designCase.sketchNote)}</span>` : ''}</span>`,
        )
      : '',
  ].join('');
  return `
  <section class="wr-card" data-record="basis" aria-labelledby="widget-record-basis">
    <div class="wr-head"><h2 id="widget-record-basis">${RECORD_TEXT.basisTitle}</h2></div>
    <div class="wr-fields">${rows}</div>
  </section>`;
}

function formatTime(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16) + ' UTC';
}

function snapshotHref(widgetId: string, captureId: string): string {
  return `/widget/${widgetId}?mode=snapshot&amp;capture=${encodeURIComponent(captureId)}`;
}

function buildThumb(widgetId: string, capture: ReviewTrailCapture, title: string): string {
  if (!capture.redrawable)
    return `<div class="wr-thumb" data-missing="true"><span>${RECORD_TEXT.captureMissing}</span></div>`;
  const href = snapshotHref(widgetId, capture.id);
  return `<a class="wr-thumb" href="${href}" target="_blank" rel="noopener" aria-label="${escapeHtml(title)}">
          <iframe class="wr-thumb-frame" data-src="${href}" loading="lazy" tabindex="-1" aria-hidden="true"
            title="${escapeHtml(title)}"></iframe>
        </a>`;
}

function buildViews(widgetId: string, version: number, captures: ReviewTrailCapture[]): string {
  if (captures.length < 2) return '';
  const views = captures
    .slice(1)
    .map((capture) => {
      const label = capture.label ?? RECORD_TEXT.mainView;
      return `<figure class="wr-view">
          ${buildThumb(widgetId, capture, `${RECORD_TEXT.versionLabel(version)} ${label}`)}
          <figcaption>${escapeHtml(label)}</figcaption>
        </figure>`;
    })
    .join('');
  return `<div class="wr-views">${views}</div><p class="wr-views-note">${RECORD_TEXT.viewsNote}</p>`;
}

function buildRows(rows: string[]): string {
  return rows.length > 0 ? `<ol class="wr-rows">${rows.join('')}</ol>` : '';
}

function responseRow(response: ReviewTrailResponse, extra = ''): string {
  const [text, tone] = DECISION_TAGS[response.decision];
  return `<li class="wr-row" data-item="${response.label}">
          <span class="wr-row-id">${response.label}</span>
          <span class="wr-row-tag">${tag(text, tone)}</span>
          <span class="wr-row-text">${escapeHtml(response.note)}${extra}</span>
        </li>`;
}

function checkRow(check: ReviewTrailCheck): string {
  const [text, tone] = OUTCOME_TAGS[check.outcome];
  return `<li class="wr-row" data-item="${check.label}"${check.reopened ? ' data-reopened="true"' : ''}>
          <span class="wr-row-id">${check.label}</span>
          <span class="wr-row-tag">${tag(text, tone)}</span>
          <span class="wr-row-text">${escapeHtml(check.justification)}${
            check.reopened ? `<span class="wr-reopened">${RECORD_TEXT.reopened}</span>` : ''
          }</span>
        </li>`;
}

function raisedRow(item: ReviewTrailRaised): string {
  return `<li class="wr-row wr-row-raised" data-item="${item.label}">
          <span class="wr-row-id">${item.label}</span>
          <span class="wr-row-tag">${kindTag(item.kind)}</span>
          <span class="wr-row-dim">${DIMENSION_LABELS[item.dimension]}</span>
          <span class="wr-row-text">${escapeHtml(item.text)}</span>
        </li>`;
}

function buildLegacy(step: ReviewTrailReviewStep): string {
  const row = (label: string, value: string) =>
    `<div class="wr-field"><span class="wr-field-label">${label}</span><span class="wr-field-value">${escapeHtml(value)}</span></div>`;
  const rows = [
    step.legacy.revisionInstructions ? row(RECORD_TEXT.legacyInstructions, step.legacy.revisionInstructions) : '',
    step.legacy.advice ? row(RECORD_TEXT.legacyAdvice, step.legacy.advice) : '',
  ].join('');
  return `<div class="wr-legacy">
        <p class="wr-legacy-intro">${RECORD_TEXT.legacyIntro}</p>
        ${rows ? `<div class="wr-fields">${rows}</div>` : `<p class="wr-empty">${RECORD_TEXT.legacyNone}</p>`}
        <p class="wr-empty">${RECORD_TEXT.legacyNoResponse}</p>
      </div>`;
}

function stepGroup(title: string, rows: string[]): string {
  return `<div class="wr-group"><h4 class="wr-sub">${title}</h4>${buildRows(rows)}</div>`;
}

interface StepChecks {
  failed: StyleCheckRun[];
  passed: StyleCheckRun | null;
  reviewNumber: number | null;
}

function checkRows(run: StyleCheckRun): string {
  return `<div class="wr-check-rows">${run.results
    .filter((result) => !result.passed)
    .map(
      (result) =>
        `<div class="wr-check-fail"><span class="wr-check-label">${STYLE_CHECK_LABELS[result.key]}</span><span class="wr-check-detail">${escapeHtml(result.detail)}</span></div>`,
    )
    .join('')}</div>`;
}

function clock(ms: number): string {
  return `<time datetime="${new Date(ms).toISOString()}">${formatTime(ms)}</time>`;
}

function buildStep(widgetId: string, step: ReviewTrailStep, checks?: StepChecks): string {
  let name: string;
  let tone: string;
  let thumb = '';
  let head: string;
  let body = '';
  let by = '';
  let laneTime = clock(step.at);
  switch (step.type) {
    case 'submit':
    case 'revision': {
      tone = step.type;
      const main = step.captures[0];
      if (main) thumb = buildThumb(widgetId, main, RECORD_TEXT.versionLabel(step.version));
      let sentence =
        step.type === 'submit'
          ? RECORD_TEXT.submitted(step.version)
          : step.htmlChanged
            ? RECORD_TEXT.revised(step.version, step.responses.length)
            : RECORD_TEXT.answeredOnly(step.version, step.responses.length);
      let checkBody = '';
      if (checks) {
        name =
          step.type === 'submit'
            ? RECORD_TEXT.stepSubmitVersion(step.version)
            : RECORD_TEXT.stepRevisionVersion(step.version);
        if (main) thumb += `<span class="wr-thumb-caption">${RECORD_TEXT.thumbCaption(step.version)}</span>`;
        if (checks.failed.length > 0) {
          tone = 'returned';
          const first = checks.failed[0]!;
          laneTime = `<span class="wr-lane-tag">${tag(RECORD_TEXT.checkFailedTag, 'warn')}${clock(first.createdAt)}</span>`;
          sentence = RECORD_TEXT.checkFailedFirst(
            step.version,
            first.results.filter((result) => !result.passed).length,
          );
          checkBody =
            checkRows(first) +
            checks.failed
              .slice(1)
              .map(
                (run) =>
                  `<p class="wr-step-note">${clock(run.createdAt)} ${RECORD_TEXT.checkFailedAgain(run.results.filter((result) => !result.passed).length)}</p>${checkRows(run)}`,
              )
              .join('') +
            (checks.passed && checks.reviewNumber !== null
              ? `<p class="wr-step-note">${clock(checks.passed.createdAt)} ${RECORD_TEXT.checkPassedAfter(checks.reviewNumber)}</p>`
              : '');
        } else if (checks.passed) {
          laneTime = `<span class="wr-lane-time">${clock(checks.passed.createdAt)}<span>${RECORD_TEXT.checkPassedLane}</span></span>`;
        }
      } else {
        name = step.type === 'submit' ? RECORD_TEXT.stepSubmit : RECORD_TEXT.stepRevision;
      }
      head = `<span>${sentence}</span>`;
      body =
        checkBody +
        buildViews(widgetId, step.version, step.captures) +
        (step.type === 'revision' ? buildRows(step.responses.map((response) => responseRow(response))) : '');
      break;
    }
    case 'review': {
      name = RECORD_TEXT.stepReview(step.number);
      tone = step.status;
      head = `${tag(VERDICT_LABELS[step.status], step.status === 'pass' ? 'ok' : 'bad', ' wr-verdict')}<span>${reviewStepSentence(step)}</span>`;
      if (step.reviewerModel) {
        const text = RECORD_TEXT.reviewedBy(
          modelDisplayName(step.reviewerModel),
          step.authorModel ? modelDisplayName(step.authorModel) : null,
        );
        by = `<p class="wr-step-by">${escapeHtml(text)}</p>`;
      }
      if (!step.feedbackRecorded) body = buildLegacy(step);
      else if (step.checks.length === 0) body = buildRows(step.raised.map(raisedRow));
      else
        body =
          stepGroup(RECORD_TEXT.checkedTitle, step.checks.map(checkRow)) +
          (step.raised.length > 0 ? stepGroup(RECORD_TEXT.raisedTitle, step.raised.map(raisedRow)) : '');
      break;
    }
    case 'publication': {
      name = RECORD_TEXT.stepPublication;
      tone = 'publication';
      head = `<span>${RECORD_TEXT.published(step.version, step.declines.length)}</span>`;
      body = buildRows(
        step.declines.map((response) =>
          responseRow(response, `<span class="wr-row-aside">${RECORD_TEXT.noRecheck}</span>`),
        ),
      );
      break;
    }
  }
  return stepItem(step.type, tone, name, laneTime, by, thumb, head, body);
}

function stepItem(
  type: string,
  tone: string,
  name: string,
  laneTime: string,
  by: string,
  thumb: string,
  head: string,
  body: string,
): string {
  return `<li class="wr-step" data-step="${type}" data-tone="${tone}">
      <div class="wr-step-lane">
        <h3>${name}</h3>
        ${laneTime}
        ${by}
        ${thumb}
      </div>
      <span class="wr-step-rail" aria-hidden="true"><span class="wr-step-dot"></span></span>
      <div class="wr-step-body">
        <p class="wr-step-head">${head}</p>
        ${body}
      </div>
    </li>`;
}

function buildIndex(trail: ReviewTrail): string {
  if (trail.items.length === 0) return '';
  const rows = trail.items
    .map((item) => {
      const [text, tone] = STATUS_TAGS[item.status];
      const note = reviewIndexNote(item);
      return `<li><button type="button" class="wr-index-row" data-item="${item.label}" aria-pressed="false">
          <span class="wr-row-id">${item.label}</span>
          <span class="wr-row-tag">${kindTag(item.kind)}</span>
          <span class="wr-row-dim">${DIMENSION_LABELS[item.dimension]}</span>
          <span class="wr-index-result">${tag(text, tone)}${note ? `<span class="wr-index-note">${note}</span>` : ''}</span>
        </button></li>`;
    })
    .join('');
  return `<aside class="wr-index" aria-labelledby="widget-record-index">
      <div class="wr-index-head">
        <h3 id="widget-record-index">${RECORD_TEXT.indexTitle}</h3>
        <p class="wr-source">${RECORD_TEXT.indexSource}</p>
      </div>
      <ol class="wr-index-list">${rows}</ol>
    </aside>`;
}

function checksBySteps(trail: ReviewTrail, runs: StyleCheckRun[]): Map<ReviewTrailStep, StepChecks> {
  const result = new Map<ReviewTrailStep, StepChecks>();
  const steps = trail.steps;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.type !== 'submit' && step.type !== 'revision') continue;
    const previous = steps
      .slice(0, i)
      .filter((entry): entry is ReviewTrailReviewStep => entry.type === 'review')
      .at(-1);
    const next = steps.slice(i + 1).find((entry): entry is ReviewTrailReviewStep => entry.type === 'review');
    const from = previous?.at ?? -Infinity;
    const to = next?.at ?? Infinity;
    const window = runs.filter((run) => run.createdAt > from && run.createdAt <= to);
    result.set(step, {
      failed: window.filter((run) => !run.passed),
      passed: window.filter((run) => run.passed).at(-1) ?? null,
      reviewNumber: next?.number ?? null,
    });
  }
  return result;
}

function designSteps(record: ReviewRecordInput): string {
  const style = record.style;
  const ruled = record.designCase;
  if (!style || !ruled) return '';
  const choice = describeChoice(style);
  const items = [
    ...(ruled.rulings.conclusion.approved ? [] : [[RECORD_TEXT.conclusion, ruled.rulings.conclusion] as const]),
    [RECORD_TEXT.boldMove, ruled.rulings.boldMove] as const,
    ...ruled.designCase.requests.map(
      (request, index) => [DESIGN_REQUEST_LABELS[request.type], ruled.rulings.requests[index]!] as const,
    ),
  ];
  const total = 2 + ruled.designCase.requests.length;
  const approved = [ruled.rulings.conclusion, ruled.rulings.boldMove, ...ruled.rulings.requests].filter(
    (ruling) => ruling.approved,
  ).length;
  const rows = items
    .map(
      ([label, ruling]) =>
        `<div class="wr-ruling-row"><span class="wr-check-label">${label}</span><span class="wr-ruling-tag">${tag(
          ruling.approved ? RECORD_TEXT.approved : RECORD_TEXT.rejected,
          ruling.approved ? 'ok' : 'bad',
        )}</span><span class="wr-check-detail">${escapeHtml(ruling.reply)}</span></div>`,
    )
    .join('');
  const drawnAt = Math.min(ruled.submittedAt, ruled.ruledAt);
  return [
    stepItem(
      'draw',
      'draw',
      RECORD_TEXT.stepDraw,
      '',
      '',
      '',
      `<span>${escapeHtml(RECORD_TEXT.drawn(choice.set, choice.variant))}</span>`,
      '',
    ),
    stepItem(
      'case',
      'case',
      RECORD_TEXT.stepCase,
      clock(drawnAt),
      '',
      '',
      `<span>${RECORD_TEXT.caseSubmitted(ruled.designCase.requests.length)}</span>`,
      '',
    ),
    stepItem(
      'ruling',
      'pass',
      RECORD_TEXT.stepRuling,
      `<span class="wr-lane-tag">${tag(RECORD_TEXT.rulingPassed, 'ok')}${clock(ruled.ruledAt)}</span>`,
      '',
      '',
      `<span>${RECORD_TEXT.ruled(total, approved)}</span>`,
      `<div class="wr-check-rows">${rows}</div>`,
    ),
  ].join('');
}

function buildTrailSection(widgetId: string, record: ReviewRecordInput): string {
  const trail = record.trail;
  const index = buildIndex(trail);
  const styled = !!record.style && !!record.designCase;
  const runs = record.styleChecks ?? [];
  const checks = styled ? checksBySteps(trail, runs) : new Map<ReviewTrailStep, StepChecks>();
  const returned = runs.filter((run) => !run.passed).length;
  const top = styled
    ? `<div class="wr-summary-line"><p class="wr-summary">${RECORD_TEXT.styleSummary(1, trail.summary.reviews, trail.summary.items)}</p>${
        trail.summary.implemented > 0
          ? tag(RECORD_TEXT.implementedChip(trail.summary.implemented), 'ok', ' wr-chip')
          : ''
      }${returned > 0 ? tag(RECORD_TEXT.returnedChip(returned), 'warn', ' wr-chip') : ''}</div>`
    : `<p class="wr-summary">${reviewTrailSummary(trail)}</p>
      ${trail.steps.length > 0 ? `<p class="wr-source">${RECORD_TEXT.trailHow}</p>` : ''}`;
  const steps =
    (styled ? designSteps(record) : '') +
    trail.steps.map((step) => buildStep(widgetId, step, checks.get(step))).join('');
  return `
  <section class="wr-card wr-card-trail" data-record="trail" aria-labelledby="widget-record-trail">
    <div class="wr-trail-top">
      <h2 id="widget-record-trail">${RECORD_TEXT.trailTitle}</h2>
      ${top}
    </div>
    ${
      steps
        ? `<div class="wr-trail-body"${index ? ' data-indexed="true"' : ''}>
      ${index}
      <ol class="wr-steps">${steps}</ol>
    </div>`
        : ''
    }
  </section>`;
}

const CHECK_ICON =
  '<svg class="wr-check" width="16" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function buildDesignLayer(layer: ReviewPanelDesignLayer | undefined, itemLabels: string[]): string {
  if (!layer) return '';
  const row = (question: string, answer: string, reason: string) =>
    `<div class="wr-layer-row"><span class="wr-layer-q">${question}</span><span class="wr-layer-a">${answer}</span><span class="wr-layer-r">${escapeHtml(reason)}</span></div>`;
  return `
    <div class="wr-layer" aria-labelledby="widget-review-design-layer">
      <div class="wr-layer-head">
        <h3 id="widget-review-design-layer">${RECORD_TEXT.designLayerTitle}</h3>
        <span>${RECORD_TEXT.designLayerNote}${itemLabels.length > 0 ? RECORD_TEXT.designLayerItems(itemLabels) : ''}</span>
      </div>
      ${row(RECORD_TEXT.followsSet, layer.followsDirection.answer ? '是' : '否', layer.followsDirection.justification)}
      ${row(RECORD_TEXT.resemblesRecent, layer.resemblesRecent.answer ? '雷同' : '不雷同', layer.resemblesRecent.justification)}
      ${itemLabels.length === 0 && layer.advice.trim() ? row(RECORD_TEXT.legacyAdvice, '', layer.advice) : ''}
    </div>`;
}

function buildCurrentSection(review: CurrentVisualReview | undefined, trail: ReviewTrail): string {
  const reviews = trail.steps.filter((entry): entry is ReviewTrailReviewStep => entry.type === 'review');
  if (!review) {
    const published = reviews.filter((entry) => entry.status === 'pass').at(-1);
    return `
  <section class="wr-card" data-record="current" aria-labelledby="widget-record-current">
    ${sectionHead('widget-record-current', RECORD_TEXT.currentTitle, RECORD_TEXT.currentStale(published?.number ?? null))}
  </section>`;
  }
  const round = reviews
    .filter(
      (entry) =>
        entry.status === 'pass' &&
        entry.htmlRevision === review.htmlRevision &&
        entry.stateVersion === review.stateVersion,
    )
    .at(-1);
  const version = reviews.find((entry) => entry.htmlRevision === review.htmlRevision)?.version ?? null;
  const rows: Array<[string, string, 'pass' | 'revise']> = [
    ['设计层级', review.designJustification, 'pass'],
    ['信息准确性', review.informationJustification, 'pass'],
    ['审美与可读性', review.aestheticsJustification, review.aestheticsStatus ?? 'pass'],
    ['类型一致性', review.kindJustification, 'pass'],
    ['风格合规', review.styleJustification, 'pass'],
  ];
  if (review.copyJustification) rows.push(['文案', review.copyJustification, 'pass']);
  const advised = rows.filter((row) => row[2] === 'revise').length;
  const layerItems = (round?.raised ?? []).filter((item) => item.dimension === 'designLayer').map((item) => item.label);
  return `
  <section class="wr-card" data-record="current" aria-labelledby="widget-record-current">
    ${sectionHead(
      'widget-record-current',
      RECORD_TEXT.currentTitle,
      RECORD_TEXT.currentSource(round?.number ?? null, version, review.stateVersion),
      advised === 0
        ? tag(RECORD_TEXT.allPassed(rows.length), 'ok', ' wr-badge')
        : tag(RECORD_TEXT.passedWithAdvice(rows.length - advised, advised), 'warn', ' wr-badge'),
    )}
    <div class="wr-verdicts">
      ${rows
        .map(([label, justification, status]) =>
          status === 'pass'
            ? `<div class="wr-verdict-row">${CHECK_ICON}<span class="wr-verdict-name">${label}</span><span class="wr-verdict-reason">${escapeHtml(justification)}</span></div>`
            : `<div class="wr-verdict-row" data-status="advice"><span class="wr-check" aria-hidden="true"></span><span class="wr-verdict-name">${label}</span><span class="wr-verdict-reason">${tag(RECORD_TEXT.adviceRevise, 'warn', ' wr-verdict-tag')}${escapeHtml(justification)}</span></div>`,
        )
        .join('')}
    </div>
    ${buildDesignLayer(review.designLayer, layerItems)}
  </section>`;
}

function adviceRow(label: string, dimension: FeedbackDimension, trail: ReviewTrail, extra = ''): string {
  const items = trail.items.filter((item) => item.dimension === dimension);
  const raised = new Map<string, { review: number; text: string }>();
  for (const step of trail.steps) {
    if (step.type !== 'review') continue;
    for (const item of step.raised) raised.set(item.label, { review: step.number, text: item.text });
  }
  let chip: string;
  let text = '';
  if (items.length === 0) {
    chip = tag(RECORD_TEXT.noAdvice, 'neutral');
  } else {
    const adopted = items.filter((item) => item.status === 'implemented');
    chip =
      adopted.length === items.length
        ? tag('已采纳', 'adopt')
        : tag(STATUS_TAGS[items.find((item) => item.status !== 'implemented')!.status][0], 'warn');
    text = items
      .map((item) => {
        const origin = raised.get(item.label);
        const note = reviewIndexNote(item);
        return `${origin ? `第 ${origin.review} 次评审的 ${item.label}：${escapeHtml(origin.text)}` : item.label}${note ? `。${note}。` : ''}`;
      })
      .join(' ');
  }
  return `<div class="wr-advice-row"><span class="wr-check" aria-hidden="true"></span><span class="wr-verdict-name">${label}</span><span class="wr-advice-tag">${chip}</span><span class="wr-verdict-reason">${text}${extra}</span></div>`;
}

function buildStyleCurrentSection(record: ReviewRecordInput): string {
  const review = record.current;
  if (!review) return buildCurrentSection(undefined, record.trail);
  const run = (record.styleChecks ?? [])
    .filter((entry) => entry.passed && entry.htmlRevision === review.htmlRevision)
    .at(-1);
  const results = new Map<string, StyleCheckResult>((run?.results ?? []).map((result) => [result.key, result]));
  const verdict = (label: string, justification: string) =>
    `<div class="wr-verdict-row">${CHECK_ICON}<span class="wr-verdict-name">${label}</span><span class="wr-verdict-reason">${escapeHtml(justification)}</span></div>`;
  const checks = run
    ? `<div class="wr-group"><h3 class="wr-sub">${RECORD_TEXT.hostChecks}</h3><div class="wr-verdicts">${STYLE_CHECK_KEYS.map(
        (key) => verdict(STYLE_CHECK_LABELS[key], results.get(key)?.detail ?? ''),
      ).join('')}</div></div>`
    : '';
  const blocking = [
    verdict('设计层级', review.designJustification),
    verdict('信息准确性', review.informationJustification),
    verdict('类型一致性', review.kindJustification),
    verdict('风格合规', review.styleJustification),
    ...(review.copyJustification ? [verdict('文案', review.copyJustification)] : []),
  ].join('');
  const layer = review.designLayer;
  const layerLines = layer
    ? `<span class="wr-layer-lines"><span><strong>${RECORD_TEXT.followsSet}：</strong>${layer.followsDirection.answer ? '是' : '否'}。${escapeHtml(layer.followsDirection.justification)}</span><span><strong>${RECORD_TEXT.resemblesRecent}：</strong>${layer.resemblesRecent.answer ? '雷同' : '不雷同'}。${escapeHtml(layer.resemblesRecent.justification)}</span></span>`
    : '';
  return `
  <section class="wr-card" data-record="current" aria-labelledby="widget-record-current">
    <div class="wr-head wr-head-row"><h2 id="widget-record-current">${RECORD_TEXT.currentTitle}</h2>${tag(RECORD_TEXT.blockingPassed, 'ok', ' wr-badge')}</div>
    ${checks}
    <div class="wr-group wr-group-ruled">
      <h3 class="wr-sub">${RECORD_TEXT.categoriesTitle}</h3>
      <p class="wr-group-label">${RECORD_TEXT.blockingGroup}</p>
      <div class="wr-verdicts">${blocking}</div>
      <p class="wr-group-label"><strong>${RECORD_TEXT.adviceGroup}</strong>\u3000${RECORD_TEXT.adviceGroupNote}</p>
      <div class="wr-verdicts">
        ${adviceRow('审美', 'aesthetics', record.trail)}
        ${adviceRow('设计', 'designLayer', record.trail, layerLines)}
      </div>
    </div>
  </section>`;
}

function buildReviewRecord(widgetId: string, record: ReviewRecordInput | undefined): string {
  if (!record) return '';
  const styled = !!record.style && !!record.designCase;
  return `
  <div class="widget-record">
    ${buildBasisSection(record)}
    ${buildTrailSection(widgetId, record)}
    ${styled ? buildStyleCurrentSection(record) : buildCurrentSection(record.current, record.trail)}
  </div>`;
}

function buildRecordScript(): string {
  return `
    (function() {
      var pad = function(n) { return (n < 10 ? '0' : '') + n; };
      var times = document.querySelectorAll('.widget-record time[datetime]');
      var dates = [];
      for (var i = 0; i < times.length; i++) dates.push(new Date(times[i].getAttribute('datetime')));
      var sameDay = dates.every(function(d) { return d.toDateString() === dates[0].toDateString(); });
      for (var k = 0; k < times.length; k++) {
        var d = dates[k];
        if (isNaN(d.getTime())) continue;
        var clock = pad(d.getHours()) + ':' + pad(d.getMinutes());
        times[k].textContent = sameDay ? clock : (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 ' + clock;
      }
      var frames = document.querySelectorAll('.wr-thumb-frame');
      function load() {
        var theme = document.documentElement.getAttribute('data-theme') || '';
        for (var j = 0; j < frames.length; j++) {
          var src = frames[j].getAttribute('data-src').replace(/&amp;/g, '&') + '&theme=' + encodeURIComponent(theme);
          if (frames[j].getAttribute('src') !== src) frames[j].setAttribute('src', src);
        }
      }
      load();
      new MutationObserver(load).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      function fit(frame) {
        var box = frame.parentNode;
        var h = Number(frame.dataset.contentHeight || ${TRAIL_FRAME_DEFAULT_HEIGHT});
        var s = Math.min(box.clientWidth / ${WIDGET_VIEWPORT_WIDTH}, box.clientHeight / h);
        frame.style.height = h + 'px';
        frame.style.transform = 'translate(' + ((box.clientWidth - ${WIDGET_VIEWPORT_WIDTH} * s) / 2) + 'px,' + ((box.clientHeight - h * s) / 2) + 'px) scale(' + s + ')';
      }
      for (var f = 0; f < frames.length; f++) fit(frames[f]);
      window.addEventListener('resize', function() { for (var r = 0; r < frames.length; r++) fit(frames[r]); });
      var indexRows = document.querySelectorAll('.wr-index-row');
      var marked = null;
      function mark(label) {
        marked = label;
        var first = null;
        var rows = document.querySelectorAll('.wr-steps [data-item]');
        for (var a = 0; a < rows.length; a++) {
          if (label && rows[a].getAttribute('data-item') === label) {
            rows[a].setAttribute('data-highlight', 'true');
            if (!first) first = rows[a];
          } else {
            rows[a].removeAttribute('data-highlight');
          }
        }
        for (var b = 0; b < indexRows.length; b++) {
          indexRows[b].setAttribute('aria-pressed', String(indexRows[b].getAttribute('data-item') === label));
        }
        if (first) {
          var box = first.getBoundingClientRect();
          if (box.top < 0 || box.bottom > window.innerHeight) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      }
      for (var c = 0; c < indexRows.length; c++) {
        indexRows[c].addEventListener('click', function() {
          var label = this.getAttribute('data-item');
          mark(marked === label ? null : label);
        });
      }
      window.addEventListener('message', function(e) {
        var m = e.data || {};
        if (m.type !== 'widget-snapshot-size') return;
        for (var q = 0; q < frames.length; q++) {
          if (frames[q].contentWindow !== e.source) continue;
          frames[q].dataset.contentHeight = String(Math.max(${TRAIL_FRAME_MIN_HEIGHT}, Math.min(m.height | 0, ${TRAIL_FRAME_MAX_HEIGHT})));
          fit(frames[q]);
        }
      });
    })();
  `;
}

const TRAIL_FRAME_DEFAULT_HEIGHT = 560;
const TRAIL_FRAME_MIN_HEIGHT = 160;
const TRAIL_FRAME_MAX_HEIGHT = 2400;

const RECORD_CSS = `
    .widget-record { max-width: 1472px; margin: 32px auto 2rem; padding: 0 16px; box-sizing: border-box;
      display: flex; flex-direction: column; gap: 32px; container-type: inline-size;
      --wr-ok-fg: var(--panel-positive); --wr-ok-bg: var(--panel-positive-soft);
      --wr-warn-fg: var(--panel-text); --wr-warn-bg: var(--panel-warning-soft);
      --wr-bad-fg: var(--panel-danger-text); --wr-bad-bg: var(--panel-danger-soft);
      --wr-adopt-fg: var(--panel-accent-text); --wr-adopt-bg: var(--panel-accent-soft);
      --wr-neutral-fg: var(--panel-text-secondary); --wr-neutral-bg: var(--panel-tag-bg);
      /* Inset areas tint the card toward the text color. The panel sidebar
         ground would sink below the page ground in the dark theme. */
      --wr-inset: color-mix(in srgb, var(--panel-text) 4%, transparent); }
    .widget-record h2, .widget-record h3, .widget-record h4, .widget-record p, .widget-record ol,
    .widget-record figure { margin: 0; padding: 0; }
    .widget-record ol { list-style: none; }
    .wr-card { background: var(--panel-bg-surface); color: var(--panel-text); border: 1px solid var(--panel-border);
      border-radius: 16px; padding: 24px 28px; box-sizing: border-box; display: flex; flex-direction: column;
      gap: 16px; font-size: 13px; line-height: 20px; overflow-wrap: anywhere; min-width: 0; }
    .wr-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; grid-template-areas: "title badge" "source source";
      align-items: start; gap: 4px 16px; }
    .wr-head h2 { grid-area: title; }
    .wr-head .wr-badge { grid-area: badge; }
    .wr-head .wr-source { grid-area: source; }
    .wr-head h2, .wr-trail-top h2 { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--panel-text); }
    .wr-source, .wr-empty { font-size: 13px; line-height: 20px; color: var(--panel-text-muted); }
    .wr-tag { display: inline-block; flex: 0 0 auto; padding: 0 6px; border-radius: 6px; font-size: 12px;
      line-height: 20px; font-weight: 500; white-space: nowrap; color: var(--wr-neutral-fg); background: var(--wr-neutral-bg); }
    .wr-tag[data-tone="ok"] { color: var(--wr-ok-fg); background: var(--wr-ok-bg); }
    .wr-tag[data-tone="warn"] { color: var(--wr-warn-fg); background: var(--wr-warn-bg); }
    .wr-tag[data-tone="bad"] { color: var(--wr-bad-fg); background: var(--wr-bad-bg); }
    .wr-tag[data-tone="adopt"] { color: var(--wr-adopt-fg); background: var(--wr-adopt-bg); }
    .wr-badge { padding: 2px 10px; font-size: 13px; }
    .wr-fields { display: flex; flex-direction: column; gap: 10px; }
    .wr-field { display: flex; gap: 16px; }
    .wr-field-label { flex: 0 0 96px; color: var(--panel-text-muted); }
    .wr-field-value { flex: 1 1 0; min-width: 0; color: var(--panel-text); }
    .wr-field-value { display: flex; flex-direction: column; gap: 6px; }
    .wr-field-note { color: var(--panel-text-muted); }
    .wr-style-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 12px; }
    .wr-style-name { font-weight: 600; }
    .wr-link { color: var(--panel-link, var(--panel-accent-text)); text-decoration: none; }
    .wr-link:hover { text-decoration: underline; }
    .wr-ruling { display: flex; align-items: flex-start; gap: 10px; }
    .wr-ruling-reply { flex: 1 1 0; min-width: 0; color: var(--panel-text-muted); }
    .wr-requests { display: flex; flex-direction: column; gap: 12px; }
    .wr-request { display: flex; flex-direction: column; gap: 6px; }
    .wr-request strong { font-weight: 600; }
    .wr-sketch { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 16px; }
    /* Two classes: the generic .wr-thumb rule comes later and would otherwise undo the sketch size and ground.
       The sketch page paints its own light paper; this ground shows around it and until it loads. */
    .wr-thumb.wr-sketch-thumb { width: 200px; height: 124px; margin-top: 0; background: var(--panel-bg-hover); border-radius: 10px; }
    :root[data-theme='dark'] .wr-thumb.wr-sketch-thumb { background: var(--panel-border); }
    .wr-thumb-caption { display: block; margin-top: 4px; font-size: 12px; line-height: 18px; color: var(--panel-text-muted); }
    .wr-head-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
    .wr-summary-line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
    .wr-summary-line .wr-summary { font-size: 13px; line-height: 20px; font-weight: 600; }
    .wr-chip { padding: 2px 8px; font-size: 13px; font-weight: 400; }
    .wr-lane-tag, .wr-lane-time { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 12px;
      line-height: 18px; color: var(--panel-text-muted); }
    .wr-check-rows { display: flex; flex-direction: column; gap: 6px; }
    .wr-check-fail, .wr-ruling-row { display: flex; gap: 12px; align-items: flex-start; }
    .wr-check-label { flex: 0 0 88px; color: var(--panel-text-muted); }
    .wr-ruling-tag { flex: 0 0 48px; display: flex; }
    .wr-check-detail { flex: 1 1 0; min-width: 0; color: var(--panel-text); }
    .wr-step-note { color: var(--panel-text-muted); }
    .wr-step[data-tone="draw"] .wr-step-dot { background: var(--panel-bg-surface); border: 1.5px solid var(--panel-text-muted); }
    .wr-step[data-tone="case"] .wr-step-dot { background: var(--panel-accent); }
    .wr-step[data-tone="returned"] .wr-step-dot { background: var(--panel-warning, var(--wr-warn-fg)); }
    .wr-group-ruled { gap: 10px; padding-top: 18px; border-top: 1px solid var(--panel-border); }
    .wr-group-ruled .wr-sub, .widget-record .wr-card > .wr-group > .wr-sub { padding-left: 0; font-size: 13px; line-height: 20px;
      font-weight: 600; color: var(--panel-text); }
    .wr-group-label { padding-top: 4px; font-size: 12px; line-height: 18px; color: var(--panel-text-muted); }
    .wr-group-label strong { font-weight: 700; }
    .wr-advice-row { display: flex; gap: 12px; align-items: flex-start; }
    .wr-advice-tag { flex: 0 0 56px; display: flex; }
    .wr-layer-lines { display: flex; flex-direction: column; gap: 4px; }
    .wr-layer-lines strong { font-weight: 500; color: var(--panel-text); }

    .wr-card-trail { gap: 28px; container: wr-trail / inline-size; }
    .wr-trail-top { display: flex; flex-direction: column; gap: 6px; }
    .wr-summary { font-size: 14px; line-height: 22px; color: var(--panel-text); }
    .wr-trail-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 28px; align-items: start; }
    .wr-steps { display: flex; flex-direction: column; min-width: 0; }
    .wr-step { display: grid; grid-template-columns: 112px 16px minmax(0, 1fr); grid-template-areas: "lane rail body";
      column-gap: 16px; padding-bottom: 28px; }
    .wr-step:last-child { padding-bottom: 0; }
    .wr-step-lane { grid-area: lane; display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .wr-step-lane h3 { font-size: 13px; line-height: 22px; font-weight: 600; color: var(--panel-text); }
    .wr-step-lane time { font-size: 12px; line-height: 18px; color: var(--panel-text-muted); }
    .wr-step-lane .wr-step-by { font-size: 12px; line-height: 18px; color: var(--panel-text-muted); }
    .wr-step-rail { grid-area: rail; position: relative; margin-bottom: -28px; }
    .wr-step:last-child .wr-step-rail { margin-bottom: 0; }
    .wr-step-rail::before { content: ""; position: absolute; left: 7px; top: 0; bottom: 0; width: 1px;
      background: var(--panel-border); }
    .wr-step:first-child .wr-step-rail::before { top: 11px; }
    .wr-step:last-child .wr-step-rail::before { bottom: auto; height: 11px; }
    .wr-step-dot { position: absolute; left: 3px; top: 7px; width: 9px; height: 9px; border-radius: 50%;
      box-sizing: border-box; background: var(--panel-text-muted); box-shadow: 0 0 0 3px var(--panel-bg-surface); }
    .wr-step[data-tone="submit"] .wr-step-dot { background: var(--panel-bg-surface); border: 1.5px solid var(--panel-text-muted); }
    .wr-step[data-tone="revise"] .wr-step-dot { background: var(--wr-bad-fg); }
    .wr-step[data-tone="pass"] .wr-step-dot { background: var(--wr-ok-fg); }
    .wr-step[data-tone="revision"] .wr-step-dot { background: var(--panel-accent); }
    .wr-step-body { grid-area: body; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
    .wr-step-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 14px; line-height: 22px;
      color: var(--panel-text); }
    .wr-verdict { padding: 0 8px; }
    .wr-thumb { position: relative; display: block; width: 112px; height: 72px; margin-top: 8px; flex: 0 0 auto;
      overflow: hidden; border: 1px solid var(--panel-border); border-radius: 8px; background: var(--panel-bg-surface);
      box-sizing: border-box; }
    .wr-thumb:hover { border-color: var(--panel-border-strong); }
    .wr-thumb[data-missing] { display: flex; align-items: center; justify-content: center; padding: 6px; text-align: center;
      font-size: 11px; line-height: 15px; color: var(--panel-text-muted); }
    .wr-thumb-frame { position: absolute; left: 0; top: 0; width: ${WIDGET_VIEWPORT_WIDTH}px; height: ${TRAIL_FRAME_DEFAULT_HEIGHT}px;
      border: 0; transform-origin: 0 0; pointer-events: none; }
    .wr-views { display: flex; flex-wrap: wrap; gap: 12px; }
    .wr-view { display: flex; flex-direction: column; gap: 4px; width: 160px; }
    .wr-view .wr-thumb { width: 160px; height: 100px; margin-top: 0; }
    .wr-view figcaption { font-size: 12px; line-height: 18px; color: var(--panel-text); }
    .wr-views-note { font-size: 12px; line-height: 18px; color: var(--panel-text-muted); }
    .wr-group { display: flex; flex-direction: column; gap: 4px; }
    .wr-group + .wr-group { margin-top: 6px; }
    .wr-sub { padding-left: 12px; font-size: 12px; line-height: 18px; font-weight: 400; color: var(--panel-text-muted); }
    .wr-rows { display: flex; flex-direction: column; gap: 4px; }
    .wr-row { display: grid; grid-template-columns: 28px 76px minmax(0, 1fr); gap: 12px; align-items: start;
      padding: 4px 12px; border-radius: 8px; }
    .wr-row-raised { grid-template-columns: 28px 76px 80px minmax(0, 1fr); padding: 7px 12px; background: var(--wr-inset); }
    .wr-row[data-reopened] { padding: 8px 12px; background: var(--wr-bad-bg); }
    .wr-row-id { font-size: 13px; line-height: 20px; font-weight: 500; color: var(--panel-text); }
    .wr-row-tag { display: flex; }
    .wr-row-dim { color: var(--panel-text-muted); }
    .wr-row-text { color: var(--panel-text-secondary); }
    .wr-row-raised .wr-row-text { color: var(--panel-text); }
    .wr-reopened { display: block; margin-top: 2px; font-size: 12px; line-height: 18px; font-weight: 500; color: var(--wr-bad-fg); }
    .wr-row-aside { display: block; margin-top: 2px; font-size: 12px; line-height: 18px; color: var(--panel-text-muted); }
    .wr-row[data-highlight] { box-shadow: inset 0 0 0 1.5px var(--panel-accent); }
    .wr-row[data-highlight]:not([data-reopened]) { background: var(--wr-adopt-bg); }
    .wr-legacy { display: flex; flex-direction: column; gap: 10px; }
    .wr-legacy-intro { color: var(--panel-text); }

    .wr-index { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
    .wr-index-head h3 { font-size: 13px; line-height: 22px; font-weight: 600; color: var(--panel-text); }
    .wr-index-head .wr-source { font-size: 12px; line-height: 18px; }
    .wr-index-list { display: flex; flex-direction: column; padding: 4px; border-radius: 12px; background: var(--wr-inset); }
    .wr-index-row { appearance: none; width: 100%; display: grid; grid-template-columns: 28px 48px 76px minmax(0, 1fr);
      gap: 10px; align-items: start; padding: 8px 10px; border: 0; border-radius: 8px; background: transparent;
      font: inherit; text-align: left; color: inherit; cursor: pointer; }
    .wr-index-row:hover { background: var(--panel-nav-current); }
    .wr-index-row[aria-pressed="true"] { background: var(--panel-item-current); box-shadow: inset 0 0 0 1.5px var(--panel-accent); }
    .wr-index-row:focus-visible { outline: 2px solid var(--panel-accent); outline-offset: -2px; }
    .wr-index-result { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-width: 0; }
    .wr-index-note { font-size: 12px; line-height: 18px; color: var(--panel-text-muted); }

    .wr-verdicts { display: flex; flex-direction: column; gap: 12px; }
    .wr-verdict-row { display: flex; gap: 12px; align-items: flex-start; }
    .wr-check { flex: 0 0 16px; color: var(--wr-ok-fg); }
    .wr-verdict-name { flex: 0 0 96px; font-weight: 500; color: var(--panel-text); }
    .wr-verdict-reason { flex: 1 1 0; min-width: 0; color: var(--panel-text-secondary); }
    .wr-verdict-row[data-status="advice"] .wr-verdict-name { color: var(--wr-warn-fg); }
    .wr-verdict-tag { margin-right: 8px; }
    .wr-layer { display: flex; flex-direction: column; gap: 12px; padding-top: 16px; border-top: 1px solid var(--panel-border); }
    .wr-layer-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 12px; color: var(--panel-text-muted); }
    .wr-layer-head h3 { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--panel-text); }
    .wr-layer-row { display: flex; gap: 12px; }
    .wr-layer-q { flex: 0 0 124px; color: var(--panel-text-muted); }
    .wr-layer-a { flex: 0 0 48px; font-weight: 500; color: var(--panel-text); }
    .wr-layer-r { flex: 1 1 0; min-width: 0; color: var(--panel-text-secondary); }
    @container (max-width: 959px) {
      .wr-card { padding: 20px 16px; }
      .wr-field { flex-direction: column; gap: 4px; }
      .wr-field-label { flex-basis: auto; font-size: 12px; line-height: 18px; }
      .wr-verdict-row { display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 2px 12px; }
      .wr-verdict-reason { grid-column: 2; }
      .wr-layer-row { flex-wrap: wrap; gap: 2px 12px; }
      .wr-layer-q { flex-basis: auto; }
      .wr-layer-r { flex-basis: 100%; }
      .wr-advice-row { display: grid; grid-template-columns: 16px auto minmax(0, 1fr); gap: 2px 12px; }
      .wr-advice-row .wr-verdict-reason { grid-column: 2 / -1; }
      .wr-check-fail, .wr-ruling-row { flex-wrap: wrap; gap: 2px 12px; }
      .wr-check-detail { flex-basis: 100%; }
    }
    @container wr-trail (min-width: 1100px) {
      .wr-trail-body[data-indexed] { grid-template-columns: minmax(0, 1fr) 420px; column-gap: 48px; }
      .wr-trail-body[data-indexed] .wr-steps { grid-column: 1; grid-row: 1; }
      .wr-trail-body[data-indexed] .wr-index { grid-column: 2; grid-row: 1; position: sticky; top: 16px;
        max-height: calc(100vh - 32px); overflow-y: auto; }
    }
    @container wr-trail (max-width: 719px) {
      .wr-step { grid-template-columns: 16px minmax(0, 1fr); grid-template-areas: "rail lane" "rail body";
        column-gap: 12px; row-gap: 6px; }
      .wr-step-lane { flex-direction: row; flex-wrap: wrap; align-items: baseline; gap: 0 8px; }
      .wr-step-lane .wr-step-by { flex-basis: 100%; }
      .wr-thumb { flex-basis: 100%; width: 100%; height: 140px; margin-top: 4px; }
      .wr-view { width: calc(50% - 6px); }
      .wr-view .wr-thumb { width: 100%; height: 100px; }
      .wr-row { grid-template-columns: auto minmax(0, 1fr); gap: 4px 8px; padding: 6px 10px; }
      .wr-row .wr-row-text { grid-column: 1 / -1; }
      .wr-row-raised { grid-template-columns: auto auto minmax(0, 1fr); }
      .wr-row-raised .wr-row-dim { font-size: 12px; }
      .wr-index-row { grid-template-columns: 24px 44px minmax(0, 1fr); }
      .wr-index-row .wr-index-result { grid-column: 2 / -1; }
    }
`;

function buildSnapshotSizeScript(): string {
  return `
    (function() {
      var iframe = document.getElementById('widget-frame');
      function report() {
        if (window.parent === window) return;
        // The frame grows to its content; the page itself is as tall as the box showing it.
        window.parent.postMessage({ type: 'widget-snapshot-size', height: iframe.offsetHeight }, '*');
      }
      window.addEventListener('message', function(e) {
        if (e.source !== iframe.contentWindow) return;
        var t = (e.data || {}).type;
        if (t === 'widget-resize' || t === 'widget-ready') setTimeout(report, 0);
      });
    })();
  `;
}

function sourceQuery(widget: WidgetRenderInput, part: 'html' | 'state'): string {
  if (widget.publicationId) return `?publication=${encodeURIComponent(widget.publicationId)}`;
  if (widget.captureId) return `?capture=${encodeURIComponent(widget.captureId)}`;
  if (part === 'state' && widget.stateSnapshot) return `?stateSnapshot=${encodeURIComponent(widget.stateSnapshot)}`;
  return '';
}

function buildPollScript(id: string, reviewDraft = false, query = ''): string {
  return pollScript(`/api/widgets/${id}/html${query}`, reviewDraft);
}

function pollScript(source: string, reviewDraft: boolean): string {
  return `
    (function() {
      var iframe = document.getElementById('widget-frame');
      var ran = false;
      function poll() {
        fetch(${JSON.stringify(source).replace(/</g, '\\u003c')}, { headers: widgetRequestHeaders() }).then(function(r) { return r.json(); }).then(function(d) {
          iframe.contentWindow.postMessage({ type: 'set-content', html: d.html }, '*');
          if ((!d.isStreaming || ${reviewDraft ? 'true' : 'false'}) && !ran) {
            ran = true;
            setTimeout(function() {
              iframe.contentWindow.postMessage({ type: 'run-scripts' }, '*');
            }, ${RUN_SCRIPTS_DELAY_MS});
            return;
          }
          if (d.isStreaming && !${reviewDraft ? 'true' : 'false'}) setTimeout(poll, ${POLL_INTERVAL_MS});
        }).catch(function(e) { console.error('[widget poll]', e); });
      }
      iframe.addEventListener('load', poll);

      window.addEventListener('message', function(e) {
        if (e.source !== iframe.contentWindow) return;
        var d = e.data || {};
        if (d.type === 'widget-ready') {
          document.documentElement.dataset.widgetReady = 'true';
          delete document.documentElement.dataset.widgetRenderError;
        } else if (d.type === 'widget-render-error') {
          document.documentElement.dataset.widgetRenderError = String(d.message || 'widget render failed');
        } else if (d.type === 'widget-resize') {
          // Viewport-height content reports at least the current frame height.
          // Adding padding here feeds that height back into the next resize,
          // growing 100vh widgets until their content leaves the first screen.
          var h = Math.max(${IFRAME_MIN_HEIGHT}, Math.min(d.height|0, ${IFRAME_MAX_HEIGHT}));
          iframe.style.height = h + 'px';
          // Grow horizontally only for content wider than the base viewport, so
          // narrow/responsive widgets keep the centered max-width frame while a
          // wide diagram is shown in full (and captured fully by the rasterizer).
          // Overriding max-width is required: the standard page caps the iframe at
          // the base width via CSS, which would otherwise clip wide content.
          var w = d.width|0;
          if (w > ${WIDGET_VIEWPORT_WIDTH}) {
            var cw = Math.min(w, ${IFRAME_MAX_WIDTH});
            iframe.style.width = cw + 'px';
            iframe.style.maxWidth = 'none';
          }
        } else if (d.type === 'open-link') {
          window.open(d.url, '_blank', 'noopener,noreferrer');
        }
      });
    })();
  `;
}

function buildPromptStatusScript(id: string): string {
  return `
    (function() {
      var iframe = document.getElementById('widget-frame');
      var banner = document.getElementById('agent-request-status');
      var current = 'idle';
      var timer = null;
      var toastTimer = null;
      var channel = null;
      try { channel = new BroadcastChannel('nanoclaw-widget-prompt-${id}'); } catch (e) {}
      function showToast(text) {
        var t = document.getElementById('send-prompt-toast');
        if (!t) {
          t = document.createElement('div');
          t.id = 'send-prompt-toast';
          t.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);'
            + 'background:var(--card,#fff);color:var(--foreground,#333);'
            + 'border:1px solid var(--border,#ccc);border-radius:999px;'
            + 'padding:0.5rem 1.1rem;font-size:0.85rem;line-height:1.4;z-index:10;'
            + 'box-shadow:0 2px 8px rgba(0,0,0,0.18);pointer-events:none;'
            + 'transition:opacity 0.25s;opacity:0;max-width:80vw;';
          document.body.appendChild(t);
        }
        t.textContent = text;
        t.style.opacity = '1';
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function() { t.style.opacity = '0'; }, 2600);
      }
      function postStatus() {
        if (iframe && iframe.contentWindow) {
          iframe.contentWindow.postMessage({ type: 'agent-request-status', status: current }, '*');
        }
      }
      function applyStatus(status, broadcast) {
        current = status === 'pending' ? 'pending' : 'idle';
        if (banner) banner.hidden = current !== 'pending';
        postStatus();
        if (broadcast !== false && channel) channel.postMessage({ status: current });
      }
      if (channel) channel.onmessage = function(e) { applyStatus((e.data || {}).status, false); schedule(); };
      function schedule() {
        if (timer) clearTimeout(timer);
        timer = setTimeout(refresh, current === 'pending' ? 1200 : 4000);
      }
      function refresh() {
        fetch('/api/widgets/${id}/prompt-status', { cache: 'no-store', headers: widgetRequestHeaders() })
          .then(function(r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); })
          .then(function(d) { applyStatus(d.status, true); schedule(); })
          .catch(function(e) { console.error('[widget prompt status]', e); schedule(); });
      }
      if (iframe) iframe.addEventListener('load', function() { postStatus(); refresh(); });
      refresh();
      window.addEventListener('message', function(e) {
        if (!iframe || e.source !== iframe.contentWindow) return;
        var d = e.data || {};
        if (d.type !== 'send-prompt') return;
        if (current === 'pending') {
          showToast('Agent 正在处理上一个请求');
          postStatus();
          return;
        }
        // Optimistic projection closes the same-tab double-click window. The
        // server independently checks durable state and serializes admissions.
        applyStatus('pending', true);
        fetch('/api/widgets/${id}/send-prompt', {
          method: 'POST', headers: widgetRequestHeaders(),
          body: JSON.stringify({text: d.text}),
        }).then(function(r) {
          if (r.status === 409) {
            showToast('Agent 正在处理上一个请求');
            return;
          }
          if (!r.ok) throw new Error('HTTP ' + r.status);
          showToast('已提交，Agent 正在研究');
        }).catch(function(e) {
          showToast('发送失败：' + e.message);
        }).then(function() { refresh(); });
      });
    })();
  `;
}

function buildStateScript(id: string, live: boolean, query = ''): string {
  return `
    (function() {
      var iframe = document.getElementById('widget-frame');
      function postState(d) {
        if (iframe && iframe.contentWindow) {
          iframe.contentWindow.postMessage({ type: 'set-state', state: d.state, version: d.version|0 }, '*');
        }
      }
      function hydrate() {
        fetch('/api/widgets/${id}/state${query}', { headers: widgetRequestHeaders() }).then(function(r){ return r.json(); }).then(postState)
          .catch(function(e){ console.error('[widget state hydrate]', e); });
      }
      // The widget registers its 'nanoclaw:state' listener only after
      // run-scripts, so an immediate hydrate on iframe 'load' can land before
      // that listener exists. Rather than guess a fixed warm-up window (a
      // widget that awaits a slow external <script src> before its inline
      // script runs could register the listener arbitrarily later, and a
      // fixed window would silently miss it, baking hardcoded defaults into
      // the render), hydrate again on the bridge's own 'widget-ready' signal
      // — posted only once run-scripts has finished, so the listener is
      // guaranteed to exist by then. The widget re-project is idempotent, so
      // two hydrates (or the load-then-ready pair racing) are harmless.
      iframe.addEventListener('load', hydrate);
      window.addEventListener('message', function(e) {
        if (e.source !== iframe.contentWindow) return;
        if ((e.data || {}).type === 'widget-ready') hydrate();
      });
      ${
        live
          ? `
      // Live pushes (agent update_widget_state, or another viewer's edit).
      try {
        var es = new EventSource('/api/widgets/${id}/state-stream');
        es.onmessage = function(ev) { try { postState(JSON.parse(ev.data)); } catch (e) {} };
      } catch (e) { console.error('[widget state sse]', e); }
      // Persist a user-driven change (slider drag) — last-writer-wins (no version
      // sent), which is correct for a single interactive surface. The resulting
      // SSE echo re-pushes the same state; the widget re-project is idempotent.
      window.addEventListener('message', function(e) {
        if (e.source !== iframe.contentWindow) return;
        var d = e.data || {};
        if (d.type === 'state-change') {
          fetch('/api/widgets/${id}/state', {
            method: 'PUT', headers: widgetRequestHeaders(),
            body: JSON.stringify({ state: d.state }),
          }).catch(function(err){ console.error('[widget state persist]', err); });
        }
      });`
          : ''
      }
    })();
  `;
}

function buildThemeSwitcher(): string {
  const buttons = WIDGET_THEMES.map(
    (theme) =>
      `<button class="theme-btn" type="button" data-theme-option="${theme}" aria-pressed="false">${WIDGET_THEME_LABELS[theme]}</button>`,
  ).join('');
  return `<div class="theme-seg" role="group" aria-label="主题">${buttons}</div>`;
}

function buildThemeBootstrap(): string {
  return `
    (function() {
      var THEMES = ${JSON.stringify(WIDGET_THEMES)};
      var LEGACY = ${JSON.stringify(LEGACY_WIDGET_THEMES)};
      var KEY = ${JSON.stringify(WIDGET_THEME_STORAGE_KEY)};
      var iframe = document.getElementById('widget-frame');
      function tellIframe() {
        if (iframe && iframe.contentWindow) {
          iframe.contentWindow.postMessage({ type: 'set-theme', theme: document.documentElement.getAttribute('data-theme') }, '*');
        }
      }
      function pickInitial() {
        var saved = null;
        try { saved = localStorage.getItem(KEY); } catch (e) {}
        if (saved && THEMES.indexOf(saved) !== -1) return saved;
        if (saved && Object.prototype.hasOwnProperty.call(LEGACY, saved)) {
          try { localStorage.setItem(KEY, LEGACY[saved]); } catch (e) {}
          return LEGACY[saved];
        }
        var dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        return dark ? 'dark' : 'light';
      }
      function apply(theme, persist) {
        document.documentElement.setAttribute('data-theme', theme);
        var btns = document.querySelectorAll('.theme-btn');
        for (var i = 0; i < btns.length; i++) {
          btns[i].setAttribute('aria-pressed', btns[i].getAttribute('data-theme-option') === theme ? 'true' : 'false');
        }
        if (persist) { try { localStorage.setItem(KEY, theme); } catch (e) {} }
        tellIframe();
      }
      apply(pickInitial(), false);
      if (iframe) iframe.addEventListener('load', tellIframe);
      var btns = document.querySelectorAll('.theme-btn');
      for (var i = 0; i < btns.length; i++) {
        btns[i].addEventListener('click', function() { apply(this.getAttribute('data-theme-option'), true); });
      }
    })();
  `;
}

function requestBootstrapHtml(loopbackToken: string | undefined): string {
  const meta = loopbackToken ? `<meta name="nanoclaw-loopback-token" content="${escapeHtml(loopbackToken)}">\n` : '';
  return `${meta}<script>function widgetRequestHeaders() { var headers = {'Content-Type':'application/json','x-nanoclaw-panel-request':'1'}; var meta = document.querySelector('meta[name="nanoclaw-loopback-token"]'); if (meta && meta.content) headers['x-nanoclaw-loopback-token'] = meta.content; return headers; }</script>`;
}

export function buildStaticRenderPage(input: {
  title: string;
  sourcePath: string;
  loopbackToken?: string;
  isotypeSprite?: boolean;
}): string {
  const srcdoc = injectWidgetShell('', DEFAULT_STATIC_THEME, {
    snapSystemFontWeights: true,
    isotypeSprite: input.isotypeSprite,
  });
  return `<!doctype html>
<html data-theme="${DEFAULT_STATIC_THEME}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(input.title)}</title>
${requestBootstrapHtml(input.loopbackToken)}
<style>${THEME_CSS}</style>
<style>html,body{margin:0;padding:0;background:var(--background)}#widget-frame{width:100%;max-width:${WIDGET_VIEWPORT_WIDTH}px;margin:0 auto;border:0;display:block}</style>
</head>
<body>
<iframe id="widget-frame" sandbox="allow-scripts" srcdoc="${escapeHtml(srcdoc)}"></iframe>
<script>${pollScript(input.sourcePath, true)}</script>
<script>${buildSnapshotSizeScript()}</script>
</body></html>`;
}

const DEFAULT_STATIC_THEME: WidgetTheme = 'light';

export function buildRenderPage(widget: WidgetRenderInput, mode: RenderMode): string {
  const srcdoc = injectWidgetShell('', widget.theme, {
    mapboxPublicToken: widget.mapboxPublicToken,
    capabilityHtml: widget.html,
    snapSystemFontWeights: mode === 'standard' || mode === 'rasterize',
  });
  const safeTitle = escapeHtml(widget.title ?? 'Widget');
  const srcdocAttr = escapeHtml(srcdoc);
  const requestBootstrap = requestBootstrapHtml(widget.loopbackToken);

  const pageCss = `
    /* Holds the last section's margin inside the body, so a panel frame sized
       to the body's height shows all of it. */
    body { display: flow-root; }
    .widget-page-header {
      max-width: ${WIDGET_VIEWPORT_WIDTH}px; margin: 0 auto; padding: 1rem;
      display: flex; align-items: center; justify-content: space-between; gap: 1rem;
    }
    .widget-page-header h1 { margin: 0; font-size: 1.25rem; font-weight: 600; }
    /* Two-segment theme switch, as in the panel: a sunken track on the
       sidebar ground, the chosen segment raised on the card surface. */
    .theme-seg { display: inline-flex; padding: 3px; flex-shrink: 0; box-sizing: border-box;
      border: 1px solid var(--panel-border); border-radius: 10px; background: var(--panel-bg-sidebar); }
    .theme-btn { appearance: none; border: 0; background: transparent; color: var(--panel-text-muted);
      font: inherit; font-size: 13px; line-height: 20px; font-weight: 400;
      padding: 4px 14px; border-radius: 8px; cursor: pointer; }
    .theme-btn:hover { color: var(--panel-text); }
    .theme-btn:focus-visible { outline: 2px solid var(--panel-accent); outline-offset: 1px; }
    .theme-btn[aria-pressed="true"] { background: var(--panel-bg-surface); color: var(--panel-text);
      font-weight: 500; box-shadow: 0 1px 2px #18181b14; }
    :root[data-theme='dark'] .theme-btn[aria-pressed="true"] { background: var(--panel-border); box-shadow: none; }
    @media (max-width: 640px) {
      .theme-btn { font-size: 12px; line-height: 18px; padding: 3px 10px; }
      .theme-btn[aria-pressed="true"] { box-shadow: none; }
    }
    #widget-frame { width: 100%; max-width: ${WIDGET_VIEWPORT_WIDTH}px; margin: 0 auto; display: block; border: 0; }
    ${RECORD_CSS}
    .agent-request-status { max-width: ${WIDGET_VIEWPORT_WIDTH - 32}px; margin: 0 auto 0.75rem;
      padding: 0.7rem 0.9rem; box-sizing: border-box; display: flex; align-items: center; gap: 0.65rem;
      border: 1px solid var(--border); border-radius: 0.75rem; background: var(--card); color: var(--foreground);
      font-size: 0.88rem; }
    .agent-request-status[hidden] { display: none; }
    .agent-request-status-dot { width: 0.55rem; height: 0.55rem; border-radius: 50%; flex: 0 0 auto;
      background: var(--primary); animation: agent-status-pulse 1.4s ease-in-out infinite; }
    .agent-request-status-detail { color: var(--muted-foreground); margin-left: auto; font-size: 0.8rem; }
    @keyframes agent-status-pulse { 50% { opacity: 0.35; transform: scale(0.8); } }
    @media (prefers-reduced-motion: reduce) { .agent-request-status-dot { animation: none; } }
    @media (max-width: 640px) {
      .agent-request-status-detail { display: none; }
    }
  `;

  if (mode === 'rasterize' || mode === 'review' || mode === 'snapshot') {
    return `<!doctype html>
<html data-theme="${widget.theme}">
<head><meta charset="utf-8"><title>${safeTitle}</title>
${requestBootstrap}
<style>${THEME_CSS}</style>
<style>html,body{margin:0;padding:0;background:var(--background)}#widget-frame{width:100%;border:0;display:block}</style>
</head>
<body>
<iframe id="widget-frame" sandbox="allow-scripts" srcdoc="${srcdocAttr}"></iframe>
<script>${buildPollScript(widget.id, mode === 'review', sourceQuery(widget, 'html'))}</script>
<script>${buildStateScript(widget.id, false, sourceQuery(widget, 'state'))}</script>
${mode === 'snapshot' ? `<script>${buildSnapshotSizeScript()}</script>` : ''}
</body></html>`;
  }

  return `<!doctype html>
<html data-theme="${widget.theme}">
<head>
  ${requestBootstrap}
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle} — NanoClaw</title>
  <style>${THEME_CSS}</style>
  <style>${pageCss}</style>
</head>
<body>
  <header class="widget-page-header">
    <h1>${safeTitle}</h1>
    ${buildThemeSwitcher()}
  </header>
  <div id="agent-request-status" class="agent-request-status" role="status" aria-live="polite" hidden>
    <span class="agent-request-status-dot" aria-hidden="true"></span>
    <span>Agent 正在研究并回复你的上一个请求</span>
    <span class="agent-request-status-detail">仍可查看地图和切换视图</span>
  </div>
  <iframe id="widget-frame" sandbox="allow-scripts" srcdoc="${srcdocAttr}" style="height:${IFRAME_MIN_HEIGHT}px"></iframe>
  ${buildReviewRecord(widget.id, widget.reviewRecord)}
  <script>${buildPollScript(widget.id)}</script>
  <script>${buildPromptStatusScript(widget.id)}</script>
  <script>${buildThemeBootstrap()}</script>
  <script>${buildStateScript(widget.id, true)}</script>
  ${widget.reviewRecord ? `<script>${buildRecordScript()}</script>` : ''}
</body>
</html>`;
}
