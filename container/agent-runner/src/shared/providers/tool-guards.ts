import fs from 'fs';
import path from 'path';

const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.gpg', '.aws', '.azure', '.gcloud', '.kube']);

const SENSITIVE_BASENAMES_EXACT = new Set([
  '.npmrc',
  '.netrc',
  '.pgpass',
  '.pypirc',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'shadow',
  '.htpasswd',
]);

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.kdbx', '.p12', '.pfx']);

export interface SensitivePathExtras {
  dirSegments?: readonly string[];
  files?: readonly string[];
  variables?: Readonly<Record<string, string>>;
}

export function matchesSensitivePathPattern(candidatePath: string, extras?: SensitivePathExtras): string | null {
  const segments = candidatePath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return null;

  for (const segment of segments) {
    const lowerSegment = segment.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lowerSegment)) return lowerSegment;
    if (extras?.dirSegments?.includes(lowerSegment)) return lowerSegment;
  }

  const basename = segments[segments.length - 1];
  const lower = basename.toLowerCase();

  if (SENSITIVE_BASENAMES_EXACT.has(lower)) return lower;
  if (lower === '.env' || lower.startsWith('.env.')) return '.env*';
  if (lower === 'credentials' || lower.startsWith('credentials.') || lower === '.credentials.json') {
    return 'credentials*';
  }

  const ext = path.extname(lower);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) return ext;

  return null;
}

export function resolveEffectivePath(rawPath: string, cwd: string): string {
  const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
  try {
    return fs.realpathSync(abs);
  } catch {}

  const tail: string[] = [path.basename(abs)];
  let dir = path.dirname(abs);
  for (let hops = 0; hops < 64; hops++) {
    try {
      return path.join(fs.realpathSync(dir), ...tail);
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) break;
    tail.unshift(path.basename(dir));
    dir = parent;
  }
  return abs;
}

export function tokenizeShellish(text: string): string[] {
  return text.split(/[\s"'`=]+/).filter(Boolean);
}

function tokenizeForPathScan(text: string): string[] {
  return tokenizeShellish(text).flatMap((token) => token.split(/[;|&<>()]+/).filter(Boolean));
}

function expandShellVariables(token: string, variables: Readonly<Record<string, string>> | undefined): string {
  if (!variables) return token;
  let t = token;
  if (variables['~'] !== undefined && (t === '~' || t.startsWith('~/'))) t = variables['~'] + t.slice(1);
  return t.replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced: string | undefined, bare: string | undefined) => {
    const value = variables[(braced ?? bare) as string];
    return value === undefined ? whole : value;
  });
}

const QUOTED_GLOB_CHARS: Readonly<Record<string, string>> = { '*': '\u0001', '?': '\u0002', '[': '\u0003' };
const UNQUOTED_GLOB_CHAR = /[*?[]/;
const MAX_GLOB_MATCHES = 256;

function hideQuotedGlobChars(command: string): string {
  let out = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === null && c === '\\' && i + 1 < command.length) {
      const next = command[++i]!;
      out += QUOTED_GLOB_CHARS[next] ?? next;
    } else if (quote === null && (c === '"' || c === "'")) {
      quote = c;
      out += c;
    } else if (quote !== null && c === quote) {
      quote = null;
      out += c;
    } else {
      out += quote !== null ? (QUOTED_GLOB_CHARS[c] ?? c) : c;
    }
  }
  return out;
}

function restoreQuotedGlobChars(text: string): string {
  return text.replace(/[\u0001-\u0003]/g, (c) => ({ '\u0001': '*', '\u0002': '?', '\u0003': '[' })[c]!);
}

type VariableCandidates = Record<string, string[]>;

const MAX_VARIABLE_EXPANSIONS = 64;

function expandVariableCandidates(token: string, candidates: Readonly<VariableCandidates>): string[] {
  const expand = (text: string): string[] => {
    const m = /\$\{(\w+)\}|\$(\w+)/.exec(text);
    if (!m) return [text];
    const head = text.slice(0, m.index);
    const known = candidates[(m[1] ?? m[2]) as string];
    const values = known && known.length > 0 ? known : [m[0]];
    const out: string[] = [];
    for (const rest of expand(text.slice(m.index + m[0].length))) {
      for (const value of values) {
        if (out.length < MAX_VARIABLE_EXPANSIONS) out.push(head + value + rest);
      }
    }
    return out;
  };
  const tilde = candidates['~'] ?? [];
  const starts =
    tilde.length > 0 && (token === '~' || token.startsWith('~/'))
      ? tilde.map((home) => home + token.slice(1))
      : [token];
  return starts.flatMap(expand).slice(0, MAX_VARIABLE_EXPANSIONS);
}

function variableCandidates(command: string, variables: Readonly<Record<string, string>>): VariableCandidates {
  const candidates: VariableCandidates = {};
  for (const [name, value] of Object.entries(variables)) candidates[name] = [value];
  const add = (name: string, value: string) => {
    const list = (candidates[name] ??= []);
    if (!list.includes(value) && list.length < MAX_VARIABLE_EXPANSIONS) list.push(value);
  };
  const pattern = /(?:^|[\s;&|(])([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|()<>]*))/g;
  for (const m of command.matchAll(pattern)) {
    const name = m[1]!;
    const values = m[3] !== undefined ? [m[3]] : expandVariableCandidates(m[2] ?? m[4] ?? '', candidates);
    for (const value of values) {
      add(name, value);
      if (name === 'HOME') add('~', value);
    }
  }
  return candidates;
}

function changedDirectories(command: string, cwd: string, candidates: Readonly<VariableCandidates>): string[] {
  const dirs = [cwd];
  for (const m of command.matchAll(/(?:^|[\s;&|(])(?:cd|pushd)\s+(?:"([^"]*)"|'([^']*)'|([^\s;&|()<>]+))/g)) {
    const targets = m[2] !== undefined ? [m[2]] : expandVariableCandidates(m[1] ?? m[3] ?? '', candidates);
    for (const target of targets) {
      if (!target || target.startsWith('-')) continue;
      for (const base of [...dirs]) {
        const dir = path.resolve(base, target);
        if (!dirs.includes(dir) && dirs.length < MAX_VARIABLE_EXPANSIONS) dirs.push(dir);
      }
    }
  }
  return dirs;
}

function globSegmentPattern(segment: string): RegExp | null {
  let source = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (c === '*') {
      source += '[^/]*';
    } else if (c === '?') {
      source += '[^/]';
    } else if (c === '[') {
      let j = i + 1;
      if (segment[j] === '!' || segment[j] === '^') j++;
      if (segment[j] === ']') j++;
      const close = segment.indexOf(']', j);
      if (close === -1) {
        source += '\\[';
        continue;
      }
      const negated = segment[i + 1] === '!' || segment[i + 1] === '^';
      const members = restoreQuotedGlobChars(segment.slice(negated ? i + 2 : i + 1, close)).replace(/[\\\]]/g, '\\$&');
      source += `[${negated ? '^' : ''}${members}]`;
      i = close;
    } else {
      source += restoreQuotedGlobChars(c).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
  }
  try {
    return new RegExp(`^${source}$`);
  } catch {
    return null;
  }
}

function expandGlob(word: string, cwd: string): string[] {
  if (!UNQUOTED_GLOB_CHAR.test(word)) return [];
  const absolute = word.startsWith('/') ? word : `${cwd}/${word}`;
  let bases = ['/'];
  for (const segment of absolute.split('/').filter(Boolean)) {
    const pattern = UNQUOTED_GLOB_CHAR.test(segment) ? globSegmentPattern(segment) : null;
    const next: string[] = [];
    if (!pattern) {
      for (const base of bases) next.push(path.join(base, restoreQuotedGlobChars(segment)));
    } else {
      for (const base of bases) {
        let entries: string[];
        try {
          entries = fs.readdirSync(base);
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.startsWith('.') && !segment.startsWith('.')) continue;
          if (pattern.test(entry)) next.push(path.join(base, entry));
          if (next.length >= MAX_GLOB_MATCHES) break;
        }
        if (next.length >= MAX_GLOB_MATCHES) break;
      }
    }
    if (next.length === 0) return [];
    bases = next;
  }
  return bases;
}

/**
 * Whole-path entries compare without letter case. Directories bind-mounted
 * from a Mac are case-insensitive, so `AUTH.JSON` opens `auth.json`, and on
 * Linux realpath keeps whatever case the caller wrote. A different file that
 * differs only in case can exist only inside these few credential
 * directories, so refusing it too costs nothing.
 */
function matchesSensitiveFile(effectivePath: string, extras: SensitivePathExtras | undefined): string | null {
  const candidate = effectivePath.toLowerCase();
  for (const file of extras?.files ?? []) {
    if (candidate === file.toLowerCase() || candidate === resolveEffectivePath(file, '/').toLowerCase()) {
      return path.basename(file);
    }
  }
  return null;
}

const AGENTLY_STATE_FILES = ['config.json', 'bootstrap_token.enc', 'master.key'];

export function containerSensitiveExtras(env: NodeJS.ProcessEnv = process.env): SensitivePathExtras {
  const home = env.HOME || '/home/node';
  const agentlyDirs = new Set([path.join(home, '.local', 'share', 'agently-cli')]);
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && /^[A-Za-z_]\w*$/.test(name)) variables[name] = value;
  }
  variables['~'] = home;
  variables.HOME = home;
  if (env.AGENTLY_CLI_CONFIG_DIR) agentlyDirs.add(env.AGENTLY_CLI_CONFIG_DIR);
  return {
    files: [...agentlyDirs].flatMap((dir) => AGENTLY_STATE_FILES.map((name) => path.join(dir, name))),
    variables,
  };
}

export function mergeSensitiveExtras(...all: readonly SensitivePathExtras[]): SensitivePathExtras {
  return {
    dirSegments: all.flatMap((extras) => extras.dirSegments ?? []),
    files: all.flatMap((extras) => extras.files ?? []),
    variables: Object.assign({}, ...all.map((extras) => extras.variables ?? {})),
  };
}

function sensitiveHit(effectivePath: string, extras: SensitivePathExtras | undefined): string | null {
  return matchesSensitivePathPattern(effectivePath, extras) ?? matchesSensitiveFile(effectivePath, extras);
}

/**
 * Paths a Codex `apply_patch` envelope touches. The patch text names every
 * file on `*** Add File:` / `*** Update File:` / `*** Delete File:` /
 * `*** Move to:` header lines; content lines never start with `***`.
 */
export function extractApplyPatchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const m = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/.exec(line);
    if (m?.[1]) paths.push(m[1]);
  }
  return paths;
}

export function detectSensitiveFileAccess(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  cwd: string,
  extras?: SensitivePathExtras,
): string | null {
  if (toolName === 'Read' || toolName === 'Write' || toolName === 'Edit') {
    const rawPath = typeof toolInput?.file_path === 'string' ? toolInput.file_path : null;
    if (rawPath === null) return null;
    const hit = sensitiveHit(resolveEffectivePath(expandShellVariables(rawPath, extras?.variables), cwd), extras);
    return hit ? `${toolName} target "${rawPath}" matches protected pattern "${hit}"` : null;
  }

  if (toolName === 'apply_patch') {
    const patch =
      typeof toolInput?.command === 'string'
        ? toolInput.command
        : typeof toolInput?.input === 'string'
          ? toolInput.input
          : '';
    for (const rawPath of extractApplyPatchPaths(patch)) {
      const hit = sensitiveHit(resolveEffectivePath(expandShellVariables(rawPath, extras?.variables), cwd), extras);
      if (hit) return `apply_patch target "${rawPath}" matches protected pattern "${hit}"`;
    }
    return null;
  }

  if (toolName === 'Bash') {
    const command = typeof toolInput?.command === 'string' ? toolInput.command : '';
    const candidates = variableCandidates(command, extras?.variables ?? {});
    const directories = changedDirectories(command, cwd, candidates);
    for (const markedToken of tokenizeForPathScan(hideQuotedGlobChars(command))) {
      const rawToken = restoreQuotedGlobChars(markedToken);
      for (const markedExpansion of expandVariableCandidates(markedToken, candidates)) {
        const token = restoreQuotedGlobChars(markedExpansion);
        const hit = sensitiveHit(token, extras);
        if (hit) return `Bash command references protected pattern "${hit}" (token "${rawToken}")`;

        if (token.startsWith('-')) continue;
        for (const dir of directories) {
          const resolvedHit = sensitiveHit(resolveEffectivePath(token, dir), extras);
          if (resolvedHit) {
            return `Bash command references protected pattern "${resolvedHit}" (token "${rawToken}" resolves to a sensitive path)`;
          }
          for (const match of expandGlob(markedExpansion, dir)) {
            const globHit = sensitiveHit(match, extras) ?? sensitiveHit(resolveEffectivePath(match, dir), extras);
            if (globHit) {
              return `Bash command references protected pattern "${globHit}" (wildcard "${rawToken}" matches "${match}")`;
            }
          }
        }
      }
    }
    return null;
  }

  return null;
}

const HARD_BLOCK_PROTECTED_ROOTS = [
  '/home/node',
  '/home/node/.claude',
  '/home/node/.codex',
  '/home/node/.local/share/agently-cli',
  '/workspace',
  '/workspace/agent',
  '/workspace/global',
  '/workspace/extra',
  '/workspace/repo',
  '/app',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/var',
  '/boot',
];

function discoverExtraMountRoots(): string[] {
  const extraBase = '/workspace/extra';
  const roots: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(extraBase);
  } catch {
    return roots;
  }
  for (const entry of entries) {
    const fullPath = path.join(extraBase, entry);
    try {
      if (fs.statSync(fullPath).isDirectory()) roots.push(fullPath);
    } catch {}
  }
  return roots;
}

function isProtectedRmTarget(effectivePath: string, extraRoots: string[]): boolean {
  if (effectivePath === '/') return true;
  for (const root of HARD_BLOCK_PROTECTED_ROOTS) {
    if (effectivePath === root) return true;
    if (root.startsWith(`${effectivePath}/`)) return true;
  }
  for (const root of extraRoots) {
    if (effectivePath === root) return true;
    if (root.startsWith(`${effectivePath}/`)) return true;
  }
  return false;
}

function anchorRmToken(token: string, cwd: string): string {
  let t = token;
  if (t === '~' || t.startsWith('~/')) {
    t = path.posix.join('/home/node', t.slice(1));
  } else if (t === '$HOME' || t.startsWith('$HOME/')) {
    t = path.posix.join('/home/node', t.slice('$HOME'.length));
  } else if (t === '${HOME}' || t.startsWith('${HOME}/')) {
    t = path.posix.join('/home/node', t.slice('${HOME}'.length));
  }

  if (!t.startsWith('/')) {
    t = path.posix.join(cwd, t);
  }
  return t;
}

function resolveRmTargetToken(token: string, cwd: string): string | null {
  let t = token;
  if (t === '*') {
    t = '.';
  } else if (t.endsWith('/*')) {
    t = t.slice(0, -2) || '/';
  }
  return path.posix.normalize(anchorRmToken(t, cwd));
}

function hasRecursiveDeleteFlag(tokens: string[]): boolean {
  return tokens.some((t) => {
    if (t === '--recursive') return true;
    if (t.length > 1 && t[0] === '-' && !t.startsWith('--')) return /[rR]/.test(t.slice(1));
    return false;
  });
}

function ancestorChain(p: string): string[] {
  const parts = p.split('/').filter(Boolean);
  const chain: string[] = ['/'];
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    chain.push(cur);
  }
  return chain;
}

function globTokenMatchesProtectedRoot(token: string, cwd: string, roots: string[]): string | null {
  if (!/[*?]/.test(token)) return null;
  const anchored = path.posix.normalize(anchorRmToken(token, cwd));
  const pattern = anchored
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  let re: RegExp;
  try {
    re = new RegExp(`^${pattern}$`);
  } catch {
    return null;
  }
  for (const root of roots) {
    if (ancestorChain(root).some((candidate) => re.test(candidate))) return root;
  }
  return null;
}

export function classifyDestructiveBashCommand(command: string, cwd: string): string | null {
  const statements = command.split(/&&|\|\||[;|\n]/);

  let extraRoots: string[] | null = null;

  for (const statement of statements) {
    const tokens = tokenizeShellish(statement);
    if (!tokens.includes('rm')) continue;
    if (!hasRecursiveDeleteFlag(tokens)) continue;

    if (extraRoots === null) extraRoots = discoverExtraMountRoots();
    const allRoots = [...HARD_BLOCK_PROTECTED_ROOTS, ...extraRoots];

    for (const token of tokens) {
      if (token === 'rm' || token.startsWith('-')) continue;
      const resolved = resolveRmTargetToken(token, cwd);
      if (resolved && isProtectedRmTarget(resolved, extraRoots)) {
        return `recursive rm targeting protected path "${resolved}" (from argument "${token}")`;
      }
      const globHit = globTokenMatchesProtectedRoot(token, cwd, allRoots);
      if (globHit) {
        return `recursive rm targeting protected path "${globHit}" via wildcard argument "${token}"`;
      }
    }
  }

  return null;
}

export interface ToolGuardVerdict {
  kind: 'destructive' | 'sensitive';
  reason: string;
  stopReason: string;
}

function sensitiveVerdict(reason: string): ToolGuardVerdict {
  return {
    kind: 'sensitive',
    reason,
    stopReason: `Blocked: ${reason}. Credential/secret files are protected even inside a mounted directory — ask the user to share the specific value you need instead.`,
  };
}

export function guardOutboundFile(
  toolName: string,
  rawPath: string,
  cwd: string,
  extras?: SensitivePathExtras,
): { effectivePath: string; verdict: ToolGuardVerdict | null } {
  const lexicalPath = path.resolve(cwd, rawPath);
  const effectivePath = resolveEffectivePath(lexicalPath, cwd);
  const hit = sensitiveHit(lexicalPath, extras) ?? sensitiveHit(effectivePath, extras);
  return {
    effectivePath,
    verdict: hit ? sensitiveVerdict(`${toolName} target "${rawPath}" matches protected pattern "${hit}"`) : null,
  };
}

export type OutboundFileOpen =
  | { fd: number; effectivePath: string }
  | { verdict: ToolGuardVerdict }
  | { error: 'not-found' | 'not-regular' | 'changed' };

export function openOutboundFile(
  toolName: string,
  rawPath: string,
  cwd: string,
  extras?: SensitivePathExtras,
): OutboundFileOpen {
  const lexicalPath = path.resolve(cwd, rawPath);
  const before = guardOutboundFile(toolName, rawPath, cwd, extras);
  if (before.verdict) return { verdict: before.verdict };

  let fd: number;
  try {
    fd = fs.openSync(lexicalPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return { error: 'not-found' };
  }
  let keep = false;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return { error: 'not-regular' };
    const after = guardOutboundFile(toolName, rawPath, cwd, extras);
    if (after.verdict) return { verdict: after.verdict };
    let named: fs.BigIntStats;
    try {
      named = fs.statSync(after.effectivePath, { bigint: true });
    } catch {
      return { error: 'changed' };
    }
    if (named.dev !== opened.dev || named.ino !== opened.ino) return { error: 'changed' };
    keep = true;
    return { fd, effectivePath: after.effectivePath };
  } finally {
    if (!keep) fs.closeSync(fd);
  }
}

export function guardToolCall(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  cwd: string,
  extras?: SensitivePathExtras,
): ToolGuardVerdict | null {
  if (toolName === 'Bash') {
    const command = typeof toolInput?.command === 'string' ? toolInput.command : '';
    const reason = classifyDestructiveBashCommand(command, cwd);
    if (reason) {
      return {
        kind: 'destructive',
        reason,
        stopReason: `Blocked: ${reason}. This is an unconditional security block on recursively deleting mount roots, HOME, or system directories — it cannot be approved or bypassed.`,
      };
    }
  }

  const reason = detectSensitiveFileAccess(toolName, toolInput, cwd, extras);
  return reason ? sensitiveVerdict(reason) : null;
}
