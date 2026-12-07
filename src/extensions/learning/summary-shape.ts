const fold = (text: string): string => text.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
const MESSAGE_NUMBER = /(?<![a-z])(?:message|msg)_?\d+/i;
const LEADING_MESSAGE_NUMBER = /^\s*(?:message|msg)[\s_-]?\d+/i;
const PATH_CODE = /(?:继续|回应)\s*m\d+(?![a-z0-9])|(?<![a-z0-9])m\d+\s*(?:继续|回应)/i;
const TAG_LIKE_HEADER = /^\s*<\/?[a-z][\w-]*[\s>]/i;

export function isInternalPromptSummary(summary: string): boolean {
  const text = fold(summary);
  return (
    MESSAGE_NUMBER.test(text) || LEADING_MESSAGE_NUMBER.test(text) || PATH_CODE.test(text) || TAG_LIKE_HEADER.test(text)
  );
}

const LEADING_PUNCTUATION = '[\\s，,、:：;；。.\\-]*';
const LEADING_REFERENCES = [
  new RegExp(`^\\s*(?:message|msg)[\\s_-]?\\d+\\s*继续\\s*m\\d+${LEADING_PUNCTUATION}`, 'i'),
  new RegExp(`^\\s*回应\\s*(?:message|msg)[\\s_-]?\\d+${LEADING_PUNCTUATION}`, 'i'),
];

export function stripLeadingInternalReferences(summary: string): string {
  const text = fold(summary);
  for (const pattern of LEADING_REFERENCES) {
    const match = pattern.exec(text);
    if (!match) continue;
    const rest = summary.slice(match[0].length).trim();
    return rest ? rest : summary;
  }
  return summary;
}
