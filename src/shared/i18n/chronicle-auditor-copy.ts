export const chronicleAuditorCopyDefinitions = {
  'chronicleAuditor.loading': {},
  'chronicleAuditor.entityType.person': {},
  'chronicleAuditor.entityType.place': {},
  'chronicleAuditor.entityType.organization': {},
  'chronicleAuditor.entityType.concept': {},
  'chronicleRecordAudit.column_name.canonical_name': {},
  'chronicleRecordAudit.column_name.display_name': {},
  'chronicleRecordAudit.column_name.aliases': {},
  'chronicleRecordAudit.column_name.metadata': {},
  'chronicleRecordAudit.column_name.title': {},
  'chronicleRecordAudit.column_name.summary': {},
  'chronicleRecordAudit.column_name.date_text': {},
  'chronicleRecordAudit.column_name.content': {},
} as const;
export const chronicleAuditorPluralParameters = {} as const;
export const chronicleAuditorCopyZhCN = {
  chronicleAuditor: {
    loading: '加载中…',
    entityType: { person: '人物', place: '地点', organization: '组织', concept: '概念' },
  },
  chronicleRecordAudit: {
    column_name: {
      canonical_name: '标准名',
      display_name: '显示名',
      aliases: '别名',
      metadata: '附加信息',
      title: '标题',
      summary: '摘要',
      date_text: '日期描述',
      content: '内容',
    },
  },
} as const;
export const chronicleAuditorCopyEn = {
  chronicleAuditor: {
    loading: 'Loading…',
    entityType: { person: 'Person', place: 'Place', organization: 'Organization', concept: 'Concept' },
  },
  chronicleRecordAudit: {
    column_name: {
      canonical_name: 'Canonical name',
      display_name: 'Display name',
      aliases: 'Aliases',
      metadata: 'Extra details',
      title: 'Title',
      summary: 'Summary',
      date_text: 'Date text',
      content: 'Content',
    },
  },
} as const;
export const chronicleAuditorCopyZhHK = {
  chronicleAuditor: {
    loading: '載入中…',
    entityType: {
      person: '人物',
      place: '地點',
      organization: '組織',
      concept: '概念',
    },
  },
  chronicleRecordAudit: {
    column_name: {
      canonical_name: '標準名稱',
      display_name: '顯示名稱',
      aliases: '別名',
      metadata: '附加資料',
      title: '標題',
      summary: '摘要',
      date_text: '日期描述',
      content: '內容',
    },
  },
} as const;
export const chronicleAuditorCopyJa = {
  chronicleAuditor: {
    loading: '読み込み中…',
    entityType: {
      person: '人物',
      place: '場所',
      organization: '組織',
      concept: '概念',
    },
  },
  chronicleRecordAudit: {
    column_name: {
      canonical_name: '正式名',
      display_name: '表示名',
      aliases: '別名',
      metadata: '追加情報',
      title: 'タイトル',
      summary: '要約',
      date_text: '日付の記述',
      content: '内容',
    },
  },
} as const;
export const chronicleAuditorCopyResources = {
  'zh-CN': { translation: chronicleAuditorCopyZhCN },
  en: { translation: chronicleAuditorCopyEn },
  'zh-HK': { translation: chronicleAuditorCopyZhHK },
  ja: { translation: chronicleAuditorCopyJa },
} as const;
