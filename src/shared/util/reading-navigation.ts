export const READING_BOLD_OPEN = '\u0002';
export const READING_BOLD_CLOSE = '\u0003';
export const readingBold = (text: string): string =>
  `${READING_BOLD_OPEN}${readingPlainValue(text)}${READING_BOLD_CLOSE}`;
export function readingPlainValue(text: string): string {
  return text.replaceAll(READING_BOLD_OPEN, '').replaceAll(READING_BOLD_CLOSE, '');
}
export type ReadingTextFormat = 'html' | 'markdownV2' | 'plain';
export function formatReadingText(text: string, format: ReadingTextFormat): string {
  const [open, close] = format === 'html' ? ['<b>', '</b>'] : format === 'markdownV2' ? ['*', '*'] : ['', ''];
  const escape = (char: string): string =>
    format === 'html'
      ? (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\n': '<br>' } as Record<string, string>)[char] ?? char)
      : format === 'markdownV2' && '_*[]()~`>#+-=|{}.!\\'.includes(char)
        ? `\\${char}`
        : char;
  let bold = false;
  let opened = false;
  let out = '';
  for (const char of text) {
    if (char === READING_BOLD_OPEN) bold = true;
    else if (char === READING_BOLD_CLOSE) {
      if (opened) out += close;
      bold = opened = false;
    } else {
      if (bold && !opened) out += open;
      opened = bold;
      out += escape(char);
    }
  }
  return opened ? out + close : out;
}
export interface ReadingItem {
  id: string;
  ordinal: number;
  title: string;
  label?: string;
  body: string;
  sourceIds: number[];
  original?: string;
  children?: Array<{ title: string; body: string }>;
  metadata?: Record<string, string>;
}
export interface ReadingDocument {
  id: string;
  title: string;
  overview: string;
  overviewFirst?: boolean;
  items: ReadingItem[];
  textFormat?: 'reader';
  groups?: Array<{ label: string; start: number; end: number }>;
  appendix?: { label: string; entries: string[] };
}
export function readingTextFromLegacyMarkdown(markdown: string): string {
  const source = readingPlainValue(markdown);
  const closes = (marker: string, from: number): number => {
    const end = source.indexOf(marker, from + 1);
    const newline = source.indexOf('\n', from + 1);
    return end > from + 1 && (newline === -1 || end < newline) ? end : -1;
  };
  let out = '';
  let bold = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '\\' && '_*`['.includes(source[i + 1] ?? '')) {
      out += source[++i];
      continue;
    }
    const url = /^https?:\/\/\S+/.exec(source.slice(i, i + 4096));
    if (url) {
      out += url[0];
      i += url[0].length - 1;
      continue;
    }
    const link = char === '[' ? /^\[([^\]\n]*)\]\(([^)\s]+)\)/.exec(source.slice(i)) : null;
    if (link) {
      out += `${link[1]} ${link[2]}`;
      i += link[0].length - 1;
    } else if (
      char === '*' &&
      (bold || closes(source.startsWith('**', i) ? '**' : '*', source.startsWith('**', i) ? i + 1 : i) !== -1)
    ) {
      out += bold ? READING_BOLD_CLOSE : READING_BOLD_OPEN;
      bold = !bold;
      if (source[i + 1] === '*') i++;
    } else if ((char === '_' || char === '`') && closes(char, i) !== -1) {
      const end = closes(char, i);
      out += source.slice(i + 1, end);
      i = end;
    } else out += char;
  }
  return bold ? out + READING_BOLD_CLOSE : out;
}
export interface ReadingPosition {
  view: 'overview' | 'directory' | 'detail' | 'pages' | 'original' | 'appendix' | 'collapsed';
  item: number;
  page: number;
  group: number;
  window: number;
  pageGroup: number;
  content?: 'body' | 'original';
  restoredView?: Exclude<ReadingPosition['view'], 'collapsed'>;
  pageWindow?: number;
  child?: number;
  childrenDirectory?: boolean;
  panel?: string;
  category?: number;
}
export const initialReadingPosition = (): ReadingPosition => ({
  view: 'overview',
  item: 0,
  page: 0,
  group: 0,
  window: 0,
  pageGroup: 0,
});
export interface ReadingButton {
  text: string;
  callback_data: string;
}
export function readingRanges(total: number): Array<{ start: number; end: number; label: string }> {
  return Array.from({ length: Math.ceil(total / 10) }, (_, group) => {
    const start = group * 10 + 1;
    const end = Math.min(start + 9, total);
    return { start, end, label: start === end ? `${start}` : `${start}-${end}` };
  });
}
export function readingPages(body: string, budget = 3000): string[] {
  const chars = Array.from(body);
  if (!chars.length) return ['没有可显示内容。'];
  const pages: string[] = [];
  let bold = false;
  for (let start = 0; start < chars.length; start += budget) {
    const slice = chars.slice(start, start + budget);
    const opened = bold;
    for (const char of slice)
      if (char === READING_BOLD_OPEN) bold = true;
      else if (char === READING_BOLD_CLOSE) bold = false;
    pages.push(
      `${opened ? READING_BOLD_OPEN : ''}${slice.join('')}${bold && start + budget < chars.length ? READING_BOLD_CLOSE : ''}`,
    );
  }
  return pages;
}
export function readingCallback(documentId: string, action: string, target = 0): string {
  const value = `rr:${documentId}:${action}:${target}`;
  if (Buffer.byteLength(value, 'utf8') > 64) throw new Error('Reading callback exceeds Telegram limit');
  return value;
}
export function parseReadingCallback(value: string): { documentId: string; action: string; target: number } | null {
  const match = /^rr:([A-Za-z0-9_-]+):([a-z]+):(\d+)$/.exec(value);
  if (!match || Buffer.byteLength(value, 'utf8') > 64) return null;
  return { documentId: match[1], action: match[2], target: Number(match[3]) };
}
export function moveReadingPosition(
  document: ReadingDocument,
  old: ReadingPosition,
  action: string,
  target: number,
): ReadingPosition {
  const next = { ...old };
  const total = document.items.length;
  const selectedItem = document.items[old.item];
  const pages = selectedItem
    ? readingPages(readingItemSource(document, selectedItem, old.content === 'original', old.child)).length
    : 1;
  if (action === 'item' && target >= 1 && target <= total) {
    Object.assign(next, {
      view: 'detail',
      content: 'body',
      item: target - 1,
      page: 0,
      group: Math.floor((target - 1) / 10),
      window: Math.floor((target - 1) / 50),
      child: undefined,
      childrenDirectory: false,
    });
  } else if (action === 'directory' && target < Math.ceil(total / 10)) {
    Object.assign(next, { view: 'directory', group: target, window: Math.floor(target / 5), category: undefined });
    if (target * 10 === total - 1) return moveReadingPosition(document, next, 'item', total);
  } else if (action === 'category' && document.groups?.[target]) {
    const group = document.groups[target];
    const ordinal = old.view === 'overview' ? group.start : (selectedItem?.ordinal ?? group.start);
    const page = ordinal >= group.start && ordinal <= group.end ? Math.floor((ordinal - group.start) / 10) : 0;
    Object.assign(next, { view: 'directory', category: target, group: page });
  } else if (
    action === 'categorypage' &&
    old.category !== undefined &&
    document.groups?.[old.category] &&
    target < Math.ceil((document.groups[old.category].end - document.groups[old.category].start + 1) / 10)
  )
    Object.assign(next, { view: 'directory', group: target });
  else if (action === 'appendix' && document.appendix && target < Math.ceil(document.appendix.entries.length / 10))
    Object.assign(next, { view: 'appendix', page: target, category: undefined });
  else if (action === 'page' && target < pages)
    Object.assign(next, { view: old.content === 'original' ? 'original' : 'detail', page: target });
  else if (action === 'pages') Object.assign(next, { view: 'pages', pageGroup: Math.floor(old.page / 10) });
  else if (action === 'pagegroup' && target < Math.ceil(pages / 10))
    Object.assign(next, { view: 'pages', pageGroup: target });
  else if (action === 'original' && document.items[old.item]?.original)
    Object.assign(next, { view: 'original', content: 'original', child: undefined, childrenDirectory: false, page: 0 });
  else if (action === 'summary')
    Object.assign(next, { view: 'detail', content: 'body', child: undefined, childrenDirectory: false, page: 0 });
  else if (action === 'children' && selectedItem?.children?.length)
    Object.assign(next, { view: 'detail', content: 'body', child: undefined, childrenDirectory: true, page: 0 });
  else if (action === 'child' && selectedItem?.children?.[target])
    Object.assign(next, { view: 'detail', content: 'body', child: target, childrenDirectory: false, page: 0 });
  else if (action === 'childgroup' && selectedItem?.children && target < Math.ceil(selectedItem.children.length / 10))
    Object.assign(next, { view: 'detail', childrenDirectory: true, page: target });
  else if (action === 'window' && target < Math.ceil(total / 50))
    Object.assign(next, { view: 'directory', window: target, group: target * 5 });
  else if (action === 'overview') Object.assign(next, { view: 'overview', page: 0, category: undefined });
  else if (action === 'overviewpage' && target < readingPages(documentReaderText(document, document.overview)).length)
    Object.assign(next, { view: 'overview', page: target });
  else if (action === 'collapse') {
    next.restoredView = old.view === 'collapsed' ? old.restoredView : old.view;
    next.view = 'collapsed';
  } else if (action === 'resume') next.view = old.restoredView ?? 'overview';
  return next;
}
function readingItemSource(document: ReadingDocument, item: ReadingItem, original: boolean, child?: number): string {
  const childEntry = child === undefined ? undefined : item.children?.[child];
  const body =
    childEntry?.body ??
    (original && item.original !== undefined
      ? readingPlainValue(item.original)
      : documentReaderText(document, item.body));
  return `${readingBold(childEntry?.title ?? item.title)}\n\n${body}`;
}
function documentReaderText(document: ReadingDocument, text: string): string {
  return document.textFormat === 'reader' ? text : readingTextFromLegacyMarkdown(text);
}
export function renderReading(
  document: ReadingDocument,
  position: ReadingPosition,
): { text: string; keyboard: ReadingButton[][] } {
  const total = document.items.length;
  if (!total && !document.appendix?.entries.length) return { text: '本批暂无内容', keyboard: [] };
  const item = document.items[position.item] ??
    document.items[0] ?? { id: '', ordinal: 0, title: '', body: '', sourceIds: [] };
  const button = (text: string, action: string, target = 0): ReadingButton => ({
    text,
    callback_data: readingCallback(document.id, action, target),
  });
  if (position.view === 'collapsed')
    return { text: `${readingBold(document.title)}\n已收起`, keyboard: [[button('继续阅读', 'resume')]] };
  const keyboard: ReadingButton[][] = [];
  const ranges = readingRanges(total);
  const addNumbers = (start: number, end: number, action: string): void => {
    for (let n = start; n <= end; n += 5)
      keyboard.push(
        Array.from({ length: Math.min(5, end - n + 1) }, (_, offset) => button(`${n + offset}`, action, n + offset)),
      );
  };
  const groups = document.groups ?? [];
  const groupOf = (ordinal: number): number => groups.findIndex((g) => ordinal >= g.start && ordinal <= g.end);
  if (total > 10 && !groups.length) {
    keyboard.push(
      ranges
        .slice(position.window * 5, position.window * 5 + 5)
        .map((range, offset) => button(range.label, 'directory', position.window * 5 + offset)),
    );
    const windows: ReadingButton[] = [];
    if (position.window > 0) windows.push(button(`前 ${Math.min(50, total)} 项`, 'window', position.window - 1));
    if ((position.window + 1) * 50 < total)
      windows.push(button(`后 ${Math.min(50, total - (position.window + 1) * 50)} 项`, 'window', position.window + 1));
    if (windows.length) keyboard.push(windows);
  }
  let text: string;
  const view = total === 1 && position.view === 'overview' && !document.overviewFirst ? 'detail' : position.view;
  if (view === 'overview') {
    const overviewPages = readingPages(documentReaderText(document, document.overview));
    const overviewPage = Math.min(position.page, overviewPages.length - 1);
    text = `${readingBold(Array.from(document.title).slice(0, 100).join(''))}\n共 ${total} 项${overviewPages.length > 1 ? ` · 总览第 ${overviewPage + 1}/${overviewPages.length} 页` : ''}\n\n${overviewPages[overviewPage]}`;
    const row: ReadingButton[] = [];
    if (overviewPage > 0) row.push(button('上一页总览', 'overviewpage', overviewPage - 1));
    if (overviewPage + 1 < overviewPages.length) row.push(button('下一页总览', 'overviewpage', overviewPage + 1));
    if (row.length) keyboard.push(row);
    if (groups.length)
      keyboard.push(
        groups.map((g, i) => button(`${readingPlainValue(g.label)} ${g.end - g.start + 1}`, 'category', i)),
      );
    if (document.appendix?.entries.length)
      keyboard.push([
        button(`${readingPlainValue(document.appendix.label)} ${document.appendix.entries.length}`, 'appendix', 0),
      ]);
    if (total === 1) keyboard.push([button('查看详情', 'item', 1)]);
    if (total <= 10 && total > 1 && !groups.length) addNumbers(1, total, 'item');
  } else if (view === 'directory') {
    const group = position.category === undefined ? undefined : groups[position.category];
    const first = group ? group.start - 1 : 0;
    const last = group ? group.end : total;
    const start = first + position.group * 10;
    const entryLine = (entry: ReadingItem): string =>
      `${entry.ordinal}${entry.ordinal === item.ordinal ? ' ●' : ''}  ${Array.from(readingPlainValue(entry.title)).slice(0, 100).join('')}${Array.from(readingPlainValue(entry.title)).length > 100 ? '…' : ''}`;
    text = `${readingBold(`${document.title} · ${group ? readingPlainValue(group.label) : '目录'}`)}\n\n${document.items
      .slice(start, Math.min(start + 10, last))
      .map(entryLine)
      .join('\n')}`;
    addNumbers(start + 1, Math.min(start + 10, last), 'item');
    if (group) {
      const row: ReadingButton[] = [];
      if (position.group > 0) row.push(button('上一页', 'categorypage', position.group - 1));
      if (start + 10 < last) row.push(button('下一页', 'categorypage', position.group + 1));
      if (row.length) keyboard.push(row);
    }
  } else if (view === 'appendix' && document.appendix) {
    const entries = document.appendix.entries;
    const pageCount = Math.ceil(entries.length / 10);
    const page = Math.min(position.page, pageCount - 1);
    text = `${readingBold(`${document.title} · ${readingPlainValue(document.appendix.label)}`)}${pageCount > 1 ? `\n第 ${page + 1} / ${pageCount} 页` : ''}\n\n${entries.slice(page * 10, page * 10 + 10).join('\n\n')}`;
    const row: ReadingButton[] = [];
    if (page > 0) row.push(button('上一页', 'appendix', page - 1));
    if (page + 1 < pageCount) row.push(button('下一页', 'appendix', page + 1));
    if (row.length) keyboard.push(row);
  } else {
    const original = position.content === 'original' || view === 'original';
    const child = position.child === undefined ? undefined : item.children?.[position.child];
    const pages = readingPages(readingItemSource(document, item, original, position.child));
    const page = Math.min(position.page, pages.length - 1);
    text = `${readingBold(Array.from(document.title).slice(0, 100).join(''))}\n${item.label ? `${readingPlainValue(item.label)} · ` : ''}第 ${item.ordinal} / ${total} 项${original ? ' · 私密原文' : ''}${child ? ` · 论文 ${position.child! + 1}` : ''}${pages.length > 1 ? ` · 本项第 ${page + 1} / ${pages.length} 页` : ''}\n\n${pages[page]}`;
    if (position.childrenDirectory && item.children) {
      const childPage = position.page;
      text = `${readingBold(document.title)}\n第 ${item.ordinal} 项 · 论文目录\n\n${item.children
        .slice(childPage * 10, childPage * 10 + 10)
        .map(
          (entry, i) =>
            `${childPage * 10 + i + 1}. ${Array.from(readingPlainValue(entry.title)).slice(0, 100).join('')}`,
        )
        .join('\n')}`;
      for (let i = childPage * 10; i < Math.min(childPage * 10 + 10, item.children.length); i += 5)
        keyboard.push(
          Array.from({ length: Math.min(5, item.children.length - i, childPage * 10 + 10 - i) }, (_, offset) =>
            button(`${i + offset + 1}`, 'child', i + offset),
          ),
        );
      const row: ReadingButton[] = [];
      if (childPage > 0) row.push(button('上一组论文', 'childgroup', childPage - 1));
      if ((childPage + 1) * 10 < item.children.length) row.push(button('下一组论文', 'childgroup', childPage + 1));
      if (row.length) keyboard.push(row);
    }
    if (!position.childrenDirectory && view === 'pages') {
      text = `${readingBold(document.title)}\n第 ${item.ordinal} 项 · 正文第几页（共 ${pages.length} 页）`;
      const pageRanges = readingRanges(pages.length);
      const pageWindow = Math.floor(position.pageGroup / 5);
      if (pages.length > 10)
        keyboard.push(
          pageRanges
            .slice(pageWindow * 5, pageWindow * 5 + 5)
            .map((range, offset) => button(range.label, 'pagegroup', pageWindow * 5 + offset)),
        );
      const pageWindows: ReadingButton[] = [];
      if (pageWindow > 0) pageWindows.push(button('前 50 页', 'pagegroup', (pageWindow - 1) * 5));
      if ((pageWindow + 1) * 50 < pages.length)
        pageWindows.push(
          button(`后 ${Math.min(50, pages.length - (pageWindow + 1) * 50)} 页`, 'pagegroup', (pageWindow + 1) * 5),
        );
      if (pageWindows.length) keyboard.push(pageWindows);
      for (let p = position.pageGroup * 10; p < Math.min(position.pageGroup * 10 + 10, pages.length); p += 5)
        keyboard.push(
          Array.from({ length: Math.min(5, Math.min(position.pageGroup * 10 + 10, pages.length) - p) }, (_, offset) =>
            button(`${p + offset + 1}`, 'page', p + offset),
          ),
        );
    } else if (!position.childrenDirectory && pages.length > 1) {
      const row: ReadingButton[] = [];
      if (page > 0) row.push(button('上一页', 'page', page - 1));
      row.push(button('正文页码', 'pages'));
      if (page < pages.length - 1) row.push(button('下一页', 'page', page + 1));
      keyboard.push(row);
    }
    if (item.original && !original) keyboard.push([button('查看原文', 'original')]);
    if (original || child || position.childrenDirectory) keyboard.push([button('返回摘要', 'summary')]);
    if (item.children?.length && !position.childrenDirectory) keyboard.push([button('论文目录', 'children')]);
    if (total > 1) {
      const row: ReadingButton[] = [];
      if (position.item > 0) row.push(button('上一项', 'item', item.ordinal - 1));
      row.push(
        groupOf(item.ordinal) >= 0
          ? button('目录', 'category', groupOf(item.ordinal))
          : button('目录', 'directory', Math.floor((item.ordinal - 1) / 10)),
      );
      if (position.item < total - 1) row.push(button('下一项', 'item', item.ordinal + 1));
      keyboard.push(row);
    }
  }
  if ((total > 1 || document.overviewFirst) && view !== 'overview') keyboard.push([button('返回总览', 'overview')]);
  keyboard.push([button('收起', 'collapse')]);
  return { text, keyboard };
}
