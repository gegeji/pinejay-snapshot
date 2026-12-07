export const VALUE_LABELS: Record<string, string> = {
  family: '家庭',
  health: '健康',
  education: '教育',
  academic: '学术',
  work: '工作',
  career: '职业',
  life: '人生',
  paper: '论文',
  project: '项目',
  social: '社交',
  research: '研究',
  daily_life: '日常生活',
  daily: '日常',
  personal_reflection: '个人反思',
  personal: '个人',
  phd: '博士',
  relationship: '关系',
  academic_admin: '学术行政',
  reflection: '反思',
  childhood_memory: '童年记忆',
  people: '人物',
  memory: '回忆',
  food: '饮食',
  school: '校园',
  neighbors: '邻里',
  research_reflection: '科研反思',
  artifact: '物件',
  digital: '数字生活',
  digital_life: '数字生活',
  digital_tools: '数字工具',
  dream: '梦境',
  'education/work': '教育／工作',
  health_admin: '健康事务',
  knowledge: '知识',
  meta: '元信息',
  pending: '待整理',
  self_development: '自我成长',
  social_memory: '社交回忆',
  research_status: '科研状态',
  computer_role_change: '家庭电脑用途变化',
  detail: '详情',
  impression: '印象',
  status: '状态',
  interpretation: '解读',
  assessment: '评估',
  childhood_impression: '童年印象',
  collaboration_boundary: '协作边界',
  health_status: '健康状态',
  profile: '概况',
  relationship_status: '关系状态',
  user_assessment: '用户评估',
  milestone: '里程碑',
  other: '其他',
  observation: '观察',
  leisure: '休闲',
  emotion: '情感',
  feeling: '感受',
  family_history: '家族史',
  technology: '技术',
  travel: '旅行',
  administrative: '行政',
  conference: '会议',
  entertainment: '娱乐',
  finance: '财务',
  media: '媒体',
  wellbeing: '身心状态',
  political: '政治',
  military: '军事',
  cultural: '文化',
  biographical: '传记',
  reported: '已记录',
  inferred: '推断',
  disputed: '有争议',
  uncertain: '存疑',
  low: '低',
  medium: '中',
  high: '高',
  day: '日',
  month: '月',
  year: '年',
  person: '人物',
  place: '地点',
  organization: '组织',
  concept: '概念',
  self: '本人记录',
  hearsay: '转述',
  ai_generated: 'Agent 总结',
  archival: '档案材料',
  unclassified: '来源未标注',
  events: '事件',
  entities: '人物地点',
  fragments: '原始档案',
  protagonist: '主角',
  participant: '参与者',
  mentioned: '被提及',
  affected: '受影响者',
  location: '地点',
  context: '背景',
  subject: '主题对象',
  venue: '场所',
  supporting: '支持者',
  co_author: '合作者',
  'co-author': '合作者',
  advisor: '导师',
  interlocutor: '对话者',
  context_for: '背景',
  related: '相关',
  led_to: '导致',
  updates: '旧“更新”关系（待重分类）',
  evidence_for: '为此提供证据',
  resolves: '解决',
  outcome_of: '是其实际结果',
  supersedes: '取代',
  continues: '延续',
  thematic_parallel: '主题平行',
  expands: '展开',
  example_of: '作为例证',
  contrast: '对照',
  same_day_context: '同日背景',
  precedes: '发生在前',
  source_detail: '来源细节',
  resolved_by: '旧“由此解决”关系（待重分类）',
  parallel_context: '平行背景',
  contrasts_with: '与之对照',
  thematic_echo: '主题呼应',
  thematic_context: '主题背景',
  structural_context: '结构背景',
  source_material: '来源材料',
  revisits: '再次涉及',
  related_work_context: '相关工作背景',
  related_to: '相关',
  prepares_for: '为此准备',
  follow_up: '后续',
  elaborates: '进一步说明',
  echoes: '呼应',
  corrects: '修正',
  concurrent: '同期',
  caused: '造成',
  background_for: '背景',
  'host-miner:temporal-cluster': '系统自动关联：同一实体的事件在 7 天内发生',
  legacy: '历史数据',
  compiler: '编纂器',
  auditor: '审计官',
  dialogue: '对话写入',
  restored: '恢复记录',
  reviewable: '可核查',
  missing_event_endpoint: '事件端点缺失',
  clean: '无规则异常',
  missing_evidence: '缺少原文证据',
  noncanonical_symmetric_direction: '对称关系方向未规范',
  wrong_direction: '方向错误',
  conflicting_multi_edge: '同一事件对有多条关系，待核查是否重复或冲突',
  legacy_type: '旧关系类型待复核',
  duplicate: '重复关系',
  self_edge: '自关联',
  unknown_type: '未知关系类型',
  stale_review: '语义核查已过时',
  verified: '已验证',
  corrected: '已修正',
  removed: '已移除',
  wrong_type: '类型错误',
  unsupported: '缺少原文支持',
  missing_relation: '缺少关系',
  inconclusive: '无法确定',
  stale_input: '输入已过时',
  support: '支持现有关系',
  contradict: '不支持现有关系',
  none: '无需操作',
  revise: '修改关系',
  add: '新增关系',
  remove: '移除关系',
  escalate: '请用户判断',
  applied: '已应用',
  stale: '已过时',
  rejected: '未采纳',
  disagreed: '未达成一致',
  event_relation_semantic_v1: '语义核查规则 v1',
  'event-relation-semantic-v1': '语义核查规则 v1',
  'event-relation-semantic-v2': '语义核查规则 v2',
  'event-relation-semantic-v3': '语义核查规则 v3',
  'event-relation-discovery-v1': '关系候选发现规则 v1',
  continuation_cue: '存在延续线索',
  'record-text-integrity-v1': '记录文本规则 v1',
  replacement_char: '解码失败替换符',
  control_char: '控制字符',
  lone_surrogate: '孤立代理项',
  private_use: '私有区字符',
  mojibake_latin1: '编码错乱（按 Latin-1 解码）',
  invisible_char: '不可见字符',
  literal_escape: '未解码的转义序列',
  html_entity: '未解码的 HTML 实体',
  repeated_char: '同一字符异常重复',
  repeated_span: '整段内容异常重复',
  unbalanced_delimiter: '括号或引号不配对',
  truncated_tail: '结尾疑似截断',
  placeholder_value: '占位内容未填写',
  invalid_json: 'JSON 无法解析',
  observations: '观察记录',
  canonical_name: '标准名',
  display_name: '显示名',
  aliases: '别名',
  metadata: '附加信息',
  title: '标题',
  summary: '摘要',
  date_text: '日期描述',
  content: '内容',
};

export const OBSERVATION_FAMILY_LABELS: Record<string, string> = {
  feeling: '感受',
  preference: '偏好',
  intention: '意向',
  status: '状态',
  impression: '印象',
  assessment: '评价',
  interpretation: '解读',
};

export function isObservationFamily(value: unknown): boolean {
  return Object.hasOwn(OBSERVATION_FAMILY_LABELS, String(value ?? '').trim());
}

export function observationAspectLabel(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '未分类观察';
  if (isObservationFamily(raw)) return OBSERVATION_FAMILY_LABELS[raw];
  const base = raw.replace(/_\d{4}(?:_\d{2}_\d{2})?$/, '');
  const labelled = labelValue(base);
  if (labelled !== base || /[\u3400-\u9fff]/.test(base)) return labelled;
  if (!/^[a-z0-9_:/.-]+$/i.test(base)) return base;
  return base
    .replace(/[_:/.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function observationCategoryCaption(family: unknown, aspect: unknown): string {
  const effective = String(family ?? '').trim() || String(aspect ?? '').trim();
  return isObservationFamily(effective) ? '观察类别' : '历史主题';
}

function labelMachineValue(raw: string): string {
  const lexical = raw.match(/^lexical_overlap:(\d+)$/);
  if (lexical) return `词语重合 ${lexical[1]} 项`;
  const chainGap = raw.match(/^relation_chain_gap:via_event_(\d+)$/);
  if (chainGap) return `关系链缺口（经事件 #${chainGap[1]}）`;
  return VALUE_LABELS[raw] ?? raw;
}

export function labelValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string' || typeof item === 'number')) {
        return [...new Set(parsed.map((item) => labelMachineValue(String(item))).filter(Boolean))].join('、');
      }
    } catch {}
  }
  return labelMachineValue(raw);
}

const CSV_LIST_COLUMNS = new Set(['source_flags', 'categories', 'category', 'related_people']);

export function labelCellValue(col: string, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (!CSV_LIST_COLUMNS.has(col)) return labelValue(value);
  const raw = String(value);
  if (raw.startsWith('[')) return labelValue(raw);
  const labels = raw
    .split(',')
    .map((part) => labelMachineValue(part.trim()))
    .filter((label) => label !== '');
  return [...new Set(labels)].join('、');
}

export function labelBadgeValue(value: unknown): string {
  return labelCellValue('category', value);
}
export function eventRelationSentence(relation: string, direction: 'outbound' | 'inbound' | null): string {
  if (!direction) return '关系方向未记录';
  const phrases: Record<string, [string, string]> = {
    led_to: ['本事件促成了该事件', '该事件促成了本事件'],
    context_for: ['本事件为该事件提供背景', '该事件为本事件提供背景'],
    prepared_for: ['本事件为该事件做准备', '该事件为本事件做准备'],
    outcome_of: ['本事件是该事件的结果', '该事件是本事件的结果'],
    evidence_for: ['本事件为该事件提供证据', '该事件为本事件提供证据'],
    resolves: ['本事件解决了该事件中的问题', '该事件解决了本事件中的问题'],
    supersedes: ['本事件取代了该事件', '该事件取代了本事件'],
    followed_by: ['该事件发生在本事件之后', '该事件发生在本事件之前'],
    co_occurred: ['该事件与本事件同期发生', '该事件与本事件同期发生'],
    related: ['该事件与本事件相关', '该事件与本事件相关'],
  };
  return phrases[relation]?.[direction === 'outbound' ? 0 : 1] ?? '存在已记录关系';
}
