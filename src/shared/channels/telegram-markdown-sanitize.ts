const CODE_PATTERN = /```[\s\S]*?```|`[^`\n]*`/g;
const URL_PATTERN = /https?:\/\/\S+/g;
const PLACEHOLDER_PREFIX = '\x00CODE';
const PLACEHOLDER_SUFFIX = '\x00';
const URL_PLACEHOLDER_PREFIX = '\x00URL';

export interface LegacyMarkdownSanitizeResult {
  text: string;
  markdownSafe: boolean;
}

export function sanitizeTelegramLegacyMarkdown(input: string): string {
  return sanitizeTelegramLegacyMarkdownWithSafety(input).text;
}

export function sanitizeTelegramLegacyMarkdownWithSafety(input: string): LegacyMarkdownSanitizeResult {
  if (!input) return { text: input, markdownSafe: true };

  const codeSegments: string[] = [];
  let text = input.replace(CODE_PATTERN, (m) => {
    codeSegments.push(m);
    return `${PLACEHOLDER_PREFIX}${codeSegments.length - 1}${PLACEHOLDER_SUFFIX}`;
  });

  const urlSegments: string[] = [];
  text = text.replace(URL_PATTERN, (m) => {
    urlSegments.push(m);
    return `${URL_PLACEHOLDER_PREFIX}${urlSegments.length - 1}${PLACEHOLDER_SUFFIX}`;
  });

  text = text.replace(/^(\s*)[-+]\s+/gm, '$1• ');

  text = text.replace(/^[ \t]*[-_*]{3,}[ \t]*$/gm, '⎯⎯⎯');

  text = text.replace(/\*\*([^*\n]+?)\*\*/g, '*$1*');
  text = text.replace(/__([^_\n]+?)__/g, '_$1_');

  const starCount = (text.match(/\*/g) ?? []).length;
  const underCount = (text.match(/_/g) ?? []).length;
  if (starCount % 2 !== 0 || underCount % 2 !== 0) {
    text = text.replace(/[*_]/g, '');
  }

  const openBrackets = (text.match(/\[/g) ?? []).length;
  const closeBrackets = (text.match(/\]/g) ?? []).length;
  if (openBrackets !== closeBrackets) {
    text = text.replace(/[[\]]/g, '');
  }

  text = text.replace(
    new RegExp(`${URL_PLACEHOLDER_PREFIX}(\\d+)${PLACEHOLDER_SUFFIX}`, 'g'),
    (_, i) => urlSegments[Number(i)],
  );

  const markdownSafe =
    (text.match(/\*/g) ?? []).length % 2 === 0 &&
    (text.match(/_/g) ?? []).length % 2 === 0 &&
    (text.match(/\[/g) ?? []).length === (text.match(/\]/g) ?? []).length;

  return {
    text: text.replace(
      new RegExp(`${PLACEHOLDER_PREFIX}(\\d+)${PLACEHOLDER_SUFFIX}`, 'g'),
      (_, i) => codeSegments[Number(i)],
    ),
    markdownSafe,
  };
}
