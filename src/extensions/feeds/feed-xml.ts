const CDATA_SPAN = /<!\[CDATA\[[\s\S]*?\]\]>/g;

function maskCdata(xml: string): string {
  return xml.replace(CDATA_SPAN, (whole) => ' '.repeat(whole.length));
}

function openTagPattern(tagName: string): string {
  return `<${tagPattern(tagName)}\\b[^>]*(?<!/)>`;
}

export function extractBlocks(xml: string, tagName: string): string[] {
  const masked = maskCdata(xml);
  const re = new RegExp(`${openTagPattern(tagName)}([\\s\\S]*?)</${tagPattern(tagName)}>`, 'gid');
  const blocks: string[] = [];
  for (const match of masked.matchAll(re)) {
    const range = (match as RegExpMatchArray & { indices?: Array<[number, number] | undefined> }).indices?.[1];
    blocks.push(range ? xml.slice(range[0], range[1]) : (match[1] ?? ''));
  }
  return blocks;
}

export function firstBlock(xml: string, tagName: string): string | null {
  return extractBlocks(xml, tagName)[0] ?? null;
}

export function tagText(xml: string, tagName: string): string | null {
  const masked = maskCdata(xml);
  const re = new RegExp(`${openTagPattern(tagName)}([\\s\\S]*?)</${tagPattern(tagName)}>`, 'd');
  const match = re.exec(masked) as (RegExpExecArray & { indices?: Array<[number, number] | undefined> }) | null;
  if (!match?.[1]) return null;
  const range = match.indices?.[1];
  const captured = range ? xml.slice(range[0], range[1]) : match[1];
  return normalizeXmlText(captured);
}

export function atomLinkHref(xml: string): string | null {
  const links = [...xml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?link\b[^>]*\/?>/gi)].map((match) => match[0]);
  for (const link of links) {
    const href = attributeValue(link, 'href');
    if (!href) continue;
    const rel = attributeValue(link, 'rel') ?? 'alternate';
    if (rel === 'alternate') return href;
  }

  const firstHref = links.map((link) => attributeValue(link, 'href')).find((href): href is string => Boolean(href));
  return firstHref ?? null;
}

export function attributeValue(tag: string, attrName: string): string | null {
  const match = new RegExp(`\\b${escapeRegExp(attrName)}=(["'])(.*?)\\1`, 'i').exec(tag);
  return match?.[2] ? decodeXmlEntities(match[2].trim()) : null;
}

export function tagPattern(tagName: string): string {
  if (tagName.includes(':')) {
    return escapeRegExp(tagName);
  }
  return `(?:[A-Za-z_][\\w.-]*:)?${escapeRegExp(tagName)}`;
}

export function normalizeXmlText(value: string): string {
  return decodeXmlEntities(unwrapCdata(value).trim());
}

export function unwrapCdata(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.includes('<![CDATA[')) return value;
  return trimmed.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_match, inner: string) => inner);
}

export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_match, raw: string) => {
      const codePoint = raw.toLowerCase().startsWith('x')
        ? Number.parseInt(raw.slice(1), 16)
        : Number.parseInt(raw, 10);
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return _match;
      return String.fromCodePoint(codePoint);
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
