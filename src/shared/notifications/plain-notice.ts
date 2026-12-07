import { formatReadingText, readingBold, readingPlainValue } from '../util/reading-navigation.js';

export interface NoticeButton {
  text: string;
  callbackData?: string;
  url?: string;
}

export interface PlainNotice {
  headline: string;
  body?: readonly string[];
  buttons?: ReadonlyArray<ReadonlyArray<NoticeButton>>;
}

export type NoticeKeyboardButton = { text: string; callback_data: string } | { text: string; url: string };
export type NoticeKeyboard = NoticeKeyboardButton[][];

export interface NoticeContent {
  text: string;
  reading_rich_html: string;
  reading_markdown_v2: string;
  inline_keyboard: NoticeKeyboard;
}

export function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function excerpt(text: string, max: number): string {
  return Array.from(flatten(text)).slice(0, max).join('').trim();
}

export function noticeText(notice: Pick<PlainNotice, 'headline' | 'body'>): string {
  return [readingBold(notice.headline), ...(notice.body ?? []).map(readingPlainValue)].join('\n');
}

export function plainNoticeText(marked: string): string {
  return formatReadingText(marked, 'plain');
}

function keyboard(buttons: PlainNotice['buttons']): NoticeKeyboard {
  return (buttons ?? [])
    .map((row) =>
      row.flatMap((button): NoticeKeyboardButton[] => {
        if (button.callbackData) return [{ text: button.text, callback_data: button.callbackData }];
        if (button.url && /^https?:\/\//i.test(button.url)) return [{ text: button.text, url: button.url }];
        return [];
      }),
    )
    .filter((row) => row.length);
}

export function noticeContent(marked: string, rows: NoticeKeyboard = []): NoticeContent {
  return {
    text: formatReadingText(marked, 'plain'),
    reading_rich_html: formatReadingText(marked, 'html'),
    reading_markdown_v2: formatReadingText(marked, 'markdownV2'),
    inline_keyboard: rows,
  };
}

export function noticeContentWithExpandableQuote(input: {
  readonly body: string;
  readonly quote: string;
  readonly fallback: string;
  readonly rows?: NoticeKeyboard;
}): NoticeContent {
  const body = formatReadingText(input.body, 'html');
  const quote = formatReadingText(input.quote, 'html');
  return {
    text: formatReadingText(input.fallback, 'plain'),
    reading_rich_html: `${body}<blockquote expandable>${quote}</blockquote>`,
    reading_markdown_v2: formatReadingText(input.fallback, 'markdownV2'),
    inline_keyboard: input.rows ?? [],
  };
}

export function renderPlainNotice(notice: PlainNotice): NoticeContent {
  return noticeContent(noticeText(notice), keyboard(notice.buttons));
}

export function renderPlainNoticeEdit(notice: PlainNotice) {
  const content = renderPlainNotice(notice);
  return {
    text: content.text,
    rich_html: content.reading_rich_html,
    markdown_v2: content.reading_markdown_v2,
    reply_markup: { inline_keyboard: content.inline_keyboard },
  };
}

export function renderPlainLine(text: string): NoticeContent {
  return noticeContent(readingPlainValue(text));
}
