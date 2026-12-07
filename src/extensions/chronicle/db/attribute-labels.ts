export type LabelLocale = 'zh-CN' | 'en' | 'zh-HK' | 'ja';
const LABEL_LOCALES: readonly string[] = ['zh-CN', 'en', 'zh-HK', 'ja'];

type Labels = Readonly<Record<Exclude<LabelLocale, 'zh-CN'>, string>>;

const OWN: Readonly<Record<string, Labels>> = {
  name: { en: 'Names', 'zh-HK': '名字', ja: '名前' },
  addressed_as: { en: 'Addressed as', 'zh-HK': '稱呼', ja: '呼び方' },
  misheard_as: { en: 'Misrecognized as', 'zh-HK': '識別錯字', ja: '誤認識' },
  gender: { en: 'Gender', 'zh-HK': '性別', ja: '性別' },
  birth_date: { en: 'Date of birth', 'zh-HK': '出生日期', ja: '生年月日' },
  death_date: { en: 'Date of death', 'zh-HK': '去世日期', ja: '没年月日' },
  birth_order: { en: 'Birth order', 'zh-HK': '排行', ja: '兄弟姉妹の順' },
  parent_of: { en: 'Children', 'zh-HK': '子女', ja: '子ども' },
  sibling_of: { en: 'Siblings', 'zh-HK': '兄弟姐妹', ja: 'きょうだい' },
  spouse_of: { en: 'Spouse', 'zh-HK': '配偶', ja: '配偶者' },
  partner_of: { en: 'Partner', 'zh-HK': '戀人', ja: 'パートナー' },
  member_of: { en: 'Belongs to', 'zh-HK': '所屬', ja: '所属' },
  lives_in: { en: 'Lives in', 'zh-HK': '住在', ja: '居住地' },
  studied_at: { en: 'Studied at', 'zh-HK': '讀書', ja: '学校' },
  works_at: { en: 'Works at', 'zh-HK': '工作', ja: '勤務先' },
  occupation: { en: 'Occupation', 'zh-HK': '職業', ja: '職業' },
  located_in: { en: 'Took place at', 'zh-HK': '發生地點', ja: '発生場所' },
  fulfills: { en: 'Plan fulfilled', 'zh-HK': '計劃兌現', ja: '実現した計画' },
};

const INCOMING: Readonly<Record<string, Labels>> = {
  addressed_as: { en: 'Called this', 'zh-HK': '稱呼', ja: '呼び方' },
  parent_of: { en: 'Parents', 'zh-HK': '父母', ja: '親' },
  sibling_of: { en: 'Siblings', 'zh-HK': '兄弟姐妹', ja: 'きょうだい' },
  spouse_of: { en: 'Spouse', 'zh-HK': '配偶', ja: '配偶者' },
  partner_of: { en: 'Partner', 'zh-HK': '戀人', ja: 'パートナー' },
  member_of: { en: 'Members', 'zh-HK': '成員', ja: 'メンバー' },
  lives_in: { en: 'People who live here', 'zh-HK': '住在這裏的人', ja: 'ここに住む人' },
  studied_at: { en: 'People who study here', 'zh-HK': '在這裏讀書的人', ja: 'ここで学ぶ人' },
  works_at: { en: 'People who work here', 'zh-HK': '在這裏工作的人', ja: 'ここで働く人' },
  located_in: { en: 'Happenings here', 'zh-HK': '在這裏發生的事', ja: 'ここで起きたこと' },
  fulfills: { en: 'Plans fulfilled', 'zh-HK': '兌現的計劃', ja: '実現した計画' },
};

export function labelLocale(raw: unknown): LabelLocale {
  return typeof raw === 'string' && LABEL_LOCALES.includes(raw) ? (raw as LabelLocale) : 'zh-CN';
}

export function attributeLabel(key: string, side: 'own' | 'incoming', locale: LabelLocale, zhLabel: string): string {
  if (locale === 'zh-CN') return zhLabel;
  return (side === 'own' ? OWN : INCOMING)[key]?.[locale] ?? zhLabel;
}
