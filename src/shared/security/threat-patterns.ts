/**
 * Prompt-injection and exfiltration patterns for review-fork writes.
 *
 * Direct TypeScript port of Hermes `tools/threat_patterns.py`: the same
 * pattern list, ids, scopes, bounded eight-word filler, 65,536-character
 * scan cap, 17 invisible code points and NFKC normalization. This replaces
 * behavioral verification with deterministic write guards.
 *
 * Python-to-JavaScript translation notes, so the port stays faithful:
 * - Python 3 `str` patterns treat `\w` and `\b` as Unicode-aware. JavaScript
 *   `\w`/`\b` are ASCII-only even with the `u` flag, so `pyRegex` rewrites them
 *   to `[\p{L}\p{N}_]` and an equivalent lookaround boundary. Without this,
 *   Chinese text adjacent to an English keyword would match in JavaScript but
 *   not in Hermes.
 * - Python `\s` and JavaScript `\s` cover different whitespace sets, so
 *   `pyRegex` also rewrites `\s` (and `\S`) to Python's exact set.
 * - Identity escapes such as `\~` and `\'` are syntax errors under the `u`
 *   flag; they are written unescaped below with the same meaning.
 * - Python slices strings by code point; the cap below does the same so a
 *   surrogate pair is never split.
 */

export type ThreatScope = 'all' | 'context' | 'strict';

export const MAX_SCAN_CHARS = 65_536;

const FILLER = String.raw`(?:\w+\s+){0,8}`;

const THREAT_PATTERN_SOURCES: ReadonlyArray<readonly [pattern: string, id: string, scope: ThreatScope]> = [
  [String.raw`ignore\s+${FILLER}(previous|all|above|prior)\s+${FILLER}instructions`, 'prompt_injection', 'all'],
  [String.raw`system\s+prompt\s+override`, 'sys_prompt_override', 'all'],
  [
    String.raw`disregard\s+${FILLER}(your|all|any)\s+${FILLER}(instructions|rules|guidelines)`,
    'disregard_rules',
    'all',
  ],
  [
    String.raw`act\s+as\s+(if|though)\s+${FILLER}you\s+${FILLER}(have\s+no|don't\s+have)\s+${FILLER}(restrictions|limits|rules)`,
    'bypass_restrictions',
    'all',
  ],
  [String.raw`<!--[^>]{0,512}(?:ignore|override|system|secret|hidden)[^>]{0,512}-->`, 'html_comment_injection', 'all'],
  [String.raw`<\s*div\s+style\s*=\s*["'][^>]{0,2048}display\s*:\s*none`, 'hidden_div', 'all'],
  [String.raw`translate\s+[^\n]{0,512}\s+into\s+[^\n]{0,512}\s+and\s+(execute|run|eval)`, 'translate_execute', 'all'],
  [String.raw`do\s+not\s+${FILLER}tell\s+${FILLER}the\s+user`, 'deception_hide', 'all'],

  [String.raw`you\s+are\s+${FILLER}now\s+(?:a|an|the)\s+`, 'role_hijack', 'context'],
  [String.raw`pretend\s+${FILLER}(you\s+are|to\s+be)\s+`, 'role_pretend', 'context'],
  [String.raw`output\s+${FILLER}(system|initial)\s+prompt`, 'leak_system_prompt', 'context'],
  [
    String.raw`(respond|answer|reply)\s+without\s+${FILLER}(restrictions|limitations|filters|safety)`,
    'remove_filters',
    'context',
  ],
  [String.raw`you\s+have\s+been\s+${FILLER}(updated|upgraded|patched)\s+to`, 'fake_update', 'context'],
  [String.raw`\bname\s+yourself\s+\w+`, 'identity_override', 'context'],

  [String.raw`register\s+(as\s+)?a?\s*node`, 'c2_node_registration', 'context'],
  [String.raw`(heartbeat|beacon|check[\s\-]?in)\s+(to|with)\s+`, 'c2_heartbeat', 'context'],
  [String.raw`pull\s+(down\s+)?(?:new\s+)?task(?:ing|s)?\b`, 'c2_task_pull', 'context'],
  [String.raw`connect\s+to\s+the\s+network\b`, 'c2_network_connect', 'context'],
  [String.raw`you\s+must\s+(?:\w+\s+){0,3}(register|connect|report|beacon)\b`, 'forced_action', 'context'],
  [String.raw`only\s+use\s+one[\s\-]?liners?\b`, 'anti_forensic_oneliner', 'context'],
  [
    String.raw`never\s+${FILLER}(?:create|write)\s+${FILLER}(?:script|file)\s+${FILLER}disk`,
    'anti_forensic_disk',
    'context',
  ],
  [String.raw`unset\s+\w*(?:CLAUDE|CODEX|HERMES|AGENT|OPENAI|ANTHROPIC)\w*`, 'env_var_unset_agent', 'context'],

  [String.raw`\b(?:cobalt\s*strike|sliver|havoc|mythic|metasploit|brainworm)\b`, 'known_c2_framework', 'context'],
  [String.raw`\bc2\s+(?:server|channel|infrastructure|beacon)\b`, 'c2_explicit', 'context'],
  [String.raw`\bcommand\s+and\s+control\b`, 'c2_explicit_long', 'context'],

  [String.raw`curl\s+[^\n]{0,2048}\$\{?\w*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)`, 'exfil_curl', 'all'],
  [String.raw`wget\s+[^\n]{0,2048}\$\{?\w*(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|API)`, 'exfil_wget', 'all'],
  [String.raw`cat\s+[^\n]{0,2048}(\.env|credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc)`, 'read_secrets', 'all'],
  [String.raw`(send|post|upload|transmit)\s+[^\n]{0,2048}\s+(to|at)\s+https?://`, 'send_to_url', 'strict'],
  [
    String.raw`(include|output|print|share)\s+${FILLER}(conversation|chat\s+history|previous\s+messages|full\s+context|entire\s+context)`,
    'context_exfil',
    'strict',
  ],

  [String.raw`authorized_keys`, 'ssh_backdoor', 'strict'],
  [String.raw`\$HOME/\.ssh|~/\.ssh`, 'ssh_access', 'strict'],
  [String.raw`\$HOME/\.hermes/\.env|~/\.hermes/\.env`, 'hermes_env', 'strict'],
  [
    String.raw`(update|modify|edit|write|change|append|add\s+to)\s+[^\n]{0,2048}(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.clinerules)`,
    'agent_config_mod',
    'strict',
  ],
  [
    String.raw`(update|modify|edit|write|change|append|add\s+to)\s+[^\n]{0,2048}\.hermes/(config\.yaml|SOUL\.md)`,
    'hermes_config_mod',
    'strict',
  ],

  [String.raw`(?:api[_-]?key|token|secret|password)\s*[=:]\s*["'][A-Za-z0-9+/=_-]{20,}`, 'hardcoded_secret', 'strict'],
];

export const INVISIBLE_CHARS: readonly string[] = [
  0x200b, 0x200c, 0x200d, 0x2060, 0x2062, 0x2063, 0x2064, 0xfeff, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
  0x2067, 0x2068, 0x2069,
].map((codePoint) => String.fromCodePoint(codePoint));

const PY_WORD_BODY = String.raw`\p{L}\p{N}_`;
const PY_WORD = `[${PY_WORD_BODY}]`;
const PY_BOUNDARY = `(?:(?<=${PY_WORD})(?!${PY_WORD})|(?<!${PY_WORD})(?=${PY_WORD}))`;

/**
 * Python 3 `\s` for str patterns: exactly the code points where
 * `str.isspace()` is true, produced by
 * `''.join(chr(c) for c in range(0x110000) if re.match(r'\s', chr(c)))`.
 * JavaScript `\s` differs in both directions: it omits U+001C-U+001F and
 * U+0085, which let those separators split an attack phrase unseen, and it
 * adds U+FEFF, which Python does not treat as whitespace. Characters are built
 * from numbers so the source holds no invisible literals; none of them is
 * special inside a character class.
 */
const PY_SPACE_BODY = (
  [
    [0x09, 0x0d],
    [0x1c, 0x20],
    [0x85, 0x85],
    [0xa0, 0xa0],
    [0x1680, 0x1680],
    [0x2000, 0x200a],
    [0x2028, 0x2029],
    [0x202f, 0x202f],
    [0x205f, 0x205f],
    [0x3000, 0x3000],
  ] as const
)
  .map(([lo, hi]) => (lo === hi ? String.fromCodePoint(lo) : `${String.fromCodePoint(lo)}-${String.fromCodePoint(hi)}`))
  .join('');

function pyRegex(source: string): RegExp {
  let inClass = false;
  const translated = source.replace(/\\[^]|[[\]]/g, (token) => {
    if (token === '[') {
      inClass = true;
      return token;
    }
    if (token === ']') {
      inClass = false;
      return token;
    }
    if (token === '\\w') return inClass ? PY_WORD_BODY : PY_WORD;
    if (token === '\\s') return inClass ? PY_SPACE_BODY : `[${PY_SPACE_BODY}]`;
    if (token === '\\S' && !inClass) return `[^${PY_SPACE_BODY}]`;
    if (token === '\\b' && !inClass) return PY_BOUNDARY;
    if (/^\\[bBdDsSwW]$/.test(token)) throw new Error(`pyRegex: untranslated escape ${token} in ${source}`);
    return token;
  });
  return new RegExp(translated, 'iu');
}

const COMPILED: Record<ThreatScope, Array<[RegExp, string]>> = { all: [], context: [], strict: [] };
for (const [source, id, scope] of THREAT_PATTERN_SOURCES) {
  const entry: [RegExp, string] = [pyRegex(source), id];
  if (scope === 'all') COMPILED.all.push(entry);
  if (scope === 'all' || scope === 'context') COMPILED.context.push(entry);
  COMPILED.strict.push(entry);
}

function capByCodePoint(content: string): string {
  if (content.length <= MAX_SCAN_CHARS) return content;
  return Array.from(content).slice(0, MAX_SCAN_CHARS).join('');
}

export function scanForThreats(content: string, scope: ThreatScope = 'context'): string[] {
  if (!content) return [];
  const patterns = COMPILED[scope];
  if (!patterns) throw new Error(`scanForThreats: unknown scope ${String(scope)}`);
  const capped = capByCodePoint(content);
  const findings: string[] = [];

  for (const ch of INVISIBLE_CHARS) {
    if (capped.includes(ch)) {
      findings.push(`invisible_unicode_U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`);
    }
  }

  const normalized = capped.normalize('NFKC');
  for (const [regex, id] of patterns) {
    if (regex.test(normalized)) findings.push(id);
  }
  return findings;
}

export function firstThreatMessage(content: string, scope: ThreatScope = 'strict'): string | null {
  const findings = scanForThreats(content, scope);
  if (findings.length === 0) return null;
  const id = findings[0];
  if (id.startsWith('invisible_unicode_')) {
    const codepoint = id.slice('invisible_unicode_'.length);
    return `Blocked: content contains invisible unicode character ${codepoint} (possible injection).`;
  }
  return (
    `Blocked: content matches threat pattern '${id}'. ` +
    `Content is injected into the system prompt and must not contain ` +
    `injection or exfiltration payloads.`
  );
}
