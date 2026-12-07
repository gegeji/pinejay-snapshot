export const AGENTLY_LIST_LIMIT_MAX = 50;
export const AGENTLY_QUERY_MAX_LENGTH = 200;

const MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:=-]{0,199}$/;

type FlagCheck = (value: string) => string | null;

interface CommandShape {
  readonly prefix: readonly string[];
  readonly flags: Readonly<Record<string, FlagCheck>>;
  readonly required: readonly string[];
}

function checkLimit(value: string): string | null {
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > AGENTLY_LIST_LIMIT_MAX) {
    return `--limit must be a whole number from 1 to ${AGENTLY_LIST_LIMIT_MAX}`;
  }
  return null;
}

function checkId(value: string): string | null {
  return MESSAGE_ID.test(value) ? null : '--id must be a message id from the list or search result';
}

function checkQuery(value: string): string | null {
  if (value.trim().length === 0) return '--q must not be empty';
  if (value.length > AGENTLY_QUERY_MAX_LENGTH) return `--q must be at most ${AGENTLY_QUERY_MAX_LENGTH} characters`;
  if (value.startsWith('-')) return '--q must not start with "-"';
  if ([...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f))
    return '--q must not contain control characters';
  return null;
}

const COMMANDS: readonly CommandShape[] = [
  { prefix: ['+me'], flags: {}, required: [] },
  { prefix: ['message', '+list'], flags: { '--limit': checkLimit }, required: [] },
  { prefix: ['message', '+read'], flags: { '--id': checkId }, required: ['--id'] },
  { prefix: ['message', '+search'], flags: { '--q': checkQuery }, required: ['--q'] },
];

export type AgentlyCommandCheck =
  | { readonly ok: true; readonly args: string[]; readonly command: string }
  | { readonly ok: false; readonly error: string };

export function checkAgentlyCommand(raw: unknown): AgentlyCommandCheck {
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((part) => typeof part !== 'string')) {
    return { ok: false, error: 'args must be a non-empty array of strings' };
  }
  const args = raw as string[];
  const shape = COMMANDS.find((candidate) => candidate.prefix.every((part, index) => args[index] === part));
  if (!shape) {
    return {
      ok: false,
      error: `only these read-only commands are allowed: ${COMMANDS.map((c) => c.prefix.join(' ')).join(', ')}`,
    };
  }
  const command = shape.prefix.join(' ');
  const rest = args.slice(shape.prefix.length);
  if (rest.length % 2 !== 0) return { ok: false, error: `${command} takes --flag value pairs` };
  const seen = new Set<string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    const check = Object.hasOwn(shape.flags, flag) ? shape.flags[flag] : undefined;
    if (!check) return { ok: false, error: `${command} does not accept ${flag}` };
    if (seen.has(flag)) return { ok: false, error: `${flag} given more than once` };
    seen.add(flag);
    const problem = check(value);
    if (problem) return { ok: false, error: problem };
  }
  const missing = shape.required.filter((flag) => !seen.has(flag));
  if (missing.length > 0) return { ok: false, error: `${command} needs ${missing.join(', ')}` };
  return { ok: true, args: [...args], command };
}
