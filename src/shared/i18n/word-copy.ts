export const wordCopyDefinitions = {
  'wordPhrases.tab.eudic': {},
  'wordPhrases.tab.ai': {},
  'wordPhrases.column.phrase': {},
  'wordPhrases.column.quote': {},
  'wordPhrases.column.explanation': {},
  'wordPhrases.column.saved': {},
  'wordPhrases.order': {},
  'wordPhrases.entryCount': { n: 'number' },
  'wordPhrases.noSource': {},
  'wordPhrases.quote': { text: 'string' },
  'wordPhrases.rewrite': { text: 'string' },
  'wordPhrases.openInEudic': {},
  'wordPhrases.loadMore': { shown: 'number', total: 'number' },
  'wordPhrases.loadingMore': {},
  'wordPhrases.language.en': {},
  'wordPhrases.language.ja': {},
  'wordPhrases.language.zh': {},
  'wordPhrases.language.ko': {},
  'wordPhrases.language.fr': {},
  'wordPhrases.language.de': {},
  'wordPhrases.language.es': {},
} as const;

export const wordCopyPluralParameters = {
  'wordPhrases.entryCount': 'n',
} as const;

export const wordCopyZhCN = {
  wordPhrases: {
    tab: { eudic: '欧路生词', ai: 'AI 文章词组' },
    column: { phrase: '词组', quote: '原文', explanation: '解释', saved: '收录' },
    order: '按文章分组，最近收录在前',
    entryCount_other: '{{n, number}} 条',
    noSource: '未标注来源',
    quote: '「{{text}}」',
    rewrite: '简单说：{{text}}',
    openInEudic: '在欧路词典中打开',
    loadMore: '加载更多词组（已显示 {{shown, number}} / {{total, number}}）',
    loadingMore: '正在加载…',
    language: { en: '英语', ja: '日语', zh: '中文', ko: '韩语', fr: '法语', de: '德语', es: '西班牙语' },
  },
} as const;

export const wordCopyEn = {
  wordPhrases: {
    tab: { eudic: 'Eudic words', ai: 'AI article phrases' },
    column: { phrase: 'Phrase', quote: 'Original', explanation: 'Explanation', saved: 'Saved' },
    order: 'Grouped by article, most recent first',
    entryCount_one: '{{n, number}} entry',
    entryCount_other: '{{n, number}} entries',
    noSource: 'Source not recorded',
    quote: '“{{text}}”',
    rewrite: 'In short: {{text}}',
    openInEudic: 'Open in Eudic',
    loadMore: 'Load more phrases ({{shown, number}} / {{total, number}} shown)',
    loadingMore: 'Loading…',
    language: {
      en: 'English',
      ja: 'Japanese',
      zh: 'Chinese',
      ko: 'Korean',
      fr: 'French',
      de: 'German',
      es: 'Spanish',
    },
  },
} as const;

export const wordCopyZhHK = {
  wordPhrases: {
    tab: { eudic: '歐路生詞', ai: 'AI 文章詞組' },
    column: { phrase: '詞組', quote: '原文', explanation: '解釋', saved: '收錄' },
    order: '按文章分組，最近收錄在前',
    entryCount_other: '{{n, number}} 條',
    noSource: '未註明來源',
    quote: '「{{text}}」',
    rewrite: '簡單說：{{text}}',
    openInEudic: '在歐路詞典中開啟',
    loadMore: '載入更多詞組（已顯示 {{shown, number}} / {{total, number}}）',
    loadingMore: '正在載入…',
    language: { en: '英語', ja: '日語', zh: '中文', ko: '韓語', fr: '法語', de: '德語', es: '西班牙語' },
  },
} as const;
export const wordCopyJa = {
  wordPhrases: {
    tab: { eudic: 'Eudic単語', ai: 'AI記事のフレーズ' },
    column: { phrase: 'フレーズ', quote: '原文', explanation: '解説', saved: '保存日' },
    order: '記事ごとに表示、新しく保存した順',
    entryCount_other: '{{n, number}}件',
    noSource: '出典の記録なし',
    quote: '「{{text}}」',
    rewrite: '簡単に言うと：{{text}}',
    openInEudic: 'Eudicで開く',
    loadMore: 'さらに読み込む（{{total, number}}件中{{shown, number}}件を表示）',
    loadingMore: '読み込み中…',
    language: {
      en: '英語',
      ja: '日本語',
      zh: '中国語',
      ko: '韓国語',
      fr: 'フランス語',
      de: 'ドイツ語',
      es: 'スペイン語',
    },
  },
} as const;
export const wordCopyResources = {
  'zh-CN': { translation: wordCopyZhCN },
  en: { translation: wordCopyEn },
  'zh-HK': { translation: wordCopyZhHK },
  ja: { translation: wordCopyJa },
} as const;
