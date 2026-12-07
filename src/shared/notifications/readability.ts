const ITEM_ID = /\b(?:DEV|BUG|OPS|DEBT|I18N)-[0-9A-Za-z]+/i;
const CONDITION_ID = /(?<![\w-])c\d{1,3}(?![\w-])/;
const COMMIT_ID = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/i;
const LOCAL_ADDRESS = /(?:127\.0\.0\.1|\blocalhost\b|\b0\.0\.0\.0\b|\[::1\])/i;
const FILE_PATH =
  /(?:^|[\s(「"“'`])(?:~|\.{1,2})?\/[\w.@-]+(?:\/[\w.@-]+)+|\b[\w.-]+(?:\/[\w.-]+)+\.(?:ts|tsx|js|mjs|json|md|sh|py|db|sql|yml|yaml)\b/;
const EVENT_NAME =
  /\b(?:agent|schedule|chronicle|delivery|container|runtime|host|session|channel|sdk|weather|hermes)\.[a-z][\w-]*|\b[a-z]+\.[a-z]+-[a-z-]+\b/i;
const INTERFACE_NAME =
  /\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/|\/api\/|\b[A-Za-z_]\w*\(\)|(?<![\w-])--[a-z][\w-]*|\bpnpm\s+\w/;
const GLYPHS = /[·…]/;

const URL_IN_TEXT = /https?:\/\/[^\s)）」"”]+/g;

export interface ReadabilityOptions {
  maxLength?: number;
}

export function internalWordingProblems(text: string): string[] {
  const problems: string[] = [];
  const plain = text.replace(URL_IN_TEXT, ' ');
  const check = (label: string, pattern: RegExp, subject = plain) => {
    const match = pattern.exec(subject);
    if (match) problems.push(`${label}: ${match[0].trim()}`);
  };
  check('work item id', ITEM_ID);
  check('condition id', CONDITION_ID);
  check('commit id', COMMIT_ID);
  check('local address', LOCAL_ADDRESS, text);
  check('file path', FILE_PATH);
  check('event name', EVENT_NAME);
  check('interface or command name', INTERFACE_NAME);
  check('text symbol', GLYPHS);
  return problems;
}

export function readabilityProblems(text: string, options: ReadabilityOptions = {}): string[] {
  const problems = internalWordingProblems(text);
  const length = Array.from(text).length;
  if (options.maxLength !== undefined && length > options.maxLength)
    problems.push(`too long: ${length} characters, at most ${options.maxLength}`);
  if (!text.trim()) problems.push('empty');
  return problems;
}

export function assertReadable(text: string, options: ReadabilityOptions = {}): void {
  const problems = readabilityProblems(text, options);
  if (problems.length) throw new Error(`Notice is not readable (${problems.join('; ')}):\n${text}`);
}
