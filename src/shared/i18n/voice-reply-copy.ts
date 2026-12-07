export const voiceReplyCopyDefinitions = {
  'voiceReply.reread.label': {},
  'voiceReply.reread.running': {},
  'voiceReply.reread.done': {},
  'voiceReply.reread.budget': {},
  'voiceReply.reread.failed': {},
  'voiceReply.notice.expressiveBudget': {},
  'voiceReply.notice.expressiveUnconfigured': {},
  'voiceReply.notice.standardBudget': {},
  'voiceReply.notice.synthesisFailed': {},
  'voiceReply.notice.unavailable': { reason: 'string' },
  'voiceReply.reason.missingApiKey': {},
  'voiceReply.caption.expressive': {},
} as const;

export const voiceReplyCopyZhCN = {
  voiceReply: {
    reread: {
      label: '使用“表现力”模式重新朗读',
      running: '正在重新朗读…',
      done: '已经重新朗读',
      budget: '本月“表现力”模式 API额度已用完， 将于下月 1 日恢复',
      failed: '重读失败，可再试一次',
    },
    notice: {
      expressiveBudget: '本月表现力额度已用完，改用标准音色',
      expressiveUnconfigured: '表现力语音未配置，改用标准音色',
      standardBudget: '⚠️ 本月语音额度已用完，改为发送文字。',
      synthesisFailed: '⚠️ 语音合成失败，改为发送文字。',
      unavailable: '⚠️ 语音回复不可用，改为发送文字。{{reason}}',
    },
    reason: {
      missingApiKey: '这台主机没有配置 Google 语音合成凭据（GOOGLE_TTS_API_KEY）。',
    },
    caption: {
      expressive: '表现力：',
    },
  },
} as const;

export const voiceReplyCopyEn = {
  voiceReply: {
    reread: {
      label: 'Read again in Expressive mode',
      running: 'Reading again…',
      done: 'Already read again',
      budget: 'This month’s Expressive mode API quota is used up. It resets on the 1st of next month',
      failed: 'Re-read failed, you can try again',
    },
    notice: {
      expressiveBudget: 'This month’s Expressive quota is used up, using the standard voice',
      expressiveUnconfigured: 'Expressive voice is not set up, using the standard voice',
      standardBudget: '⚠️ This month’s voice quota is used up, sending text instead.',
      synthesisFailed: '⚠️ Speech synthesis failed, sending text instead.',
      unavailable: '⚠️ Voice replies are unavailable, sending text instead. {{reason}}',
    },
    reason: {
      missingApiKey: 'This host has no Google speech synthesis credential (GOOGLE_TTS_API_KEY).',
    },
    caption: {
      expressive: 'Expressive:',
    },
  },
} as const;

export const voiceReplyCopyZhHK = {
  voiceReply: {
    reread: {
      label: '使用「表現力」模式重新朗讀',
      running: '正在重新朗讀…',
      done: '已經重新朗讀',
      budget: '本月「表現力」模式 API 額度已用完，將於下月 1 日恢復',
      failed: '重讀失敗，可再試一次',
    },
    notice: {
      expressiveBudget: '本月表現力額度已用完，改用標準音色',
      expressiveUnconfigured: '表現力語音未設定，改用標準音色',
      standardBudget: '⚠️ 本月語音額度已用完，改為發送文字。',
      synthesisFailed: '⚠️ 語音合成失敗，改為發送文字。',
      unavailable: '⚠️ 語音回覆不可用，改為發送文字。{{reason}}',
    },
    reason: {
      missingApiKey: '這部主機沒有設定 Google 語音合成憑證（GOOGLE_TTS_API_KEY）。',
    },
    caption: {
      expressive: '表現力：',
    },
  },
} as const;

export const voiceReplyCopyJa = {
  voiceReply: {
    reread: {
      label: '「表現力」モードで読み直す',
      running: '読み直しています…',
      done: '読み直し済みです',
      budget: '今月の「表現力」モードの API 枠を使い切りました。来月 1 日に戻ります',
      failed: '読み直しに失敗しました。もう一度お試しください',
    },
    notice: {
      expressiveBudget: '今月の表現力の枠を使い切ったため、標準の声で読み上げます',
      expressiveUnconfigured: '表現力の音声が未設定のため、標準の声で読み上げます',
      standardBudget: '⚠️ 今月の音声の枠を使い切ったため、テキストで送ります。',
      synthesisFailed: '⚠️ 音声合成に失敗したため、テキストで送ります。',
      unavailable: '⚠️ 音声返信が使えないため、テキストで送ります。{{reason}}',
    },
    reason: {
      missingApiKey: 'このホストには Google 音声合成の認証情報（GOOGLE_TTS_API_KEY）が設定されていません。',
    },
    caption: {
      expressive: '表現力：',
    },
  },
} as const;

export const voiceReplyCopyResources = {
  'zh-CN': { translation: voiceReplyCopyZhCN },
  en: { translation: voiceReplyCopyEn },
  'zh-HK': { translation: voiceReplyCopyZhHK },
  ja: { translation: voiceReplyCopyJa },
} as const;
