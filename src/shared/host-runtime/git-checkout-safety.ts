import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface CanonicalGitContext {
  projectRoot: string;
  gitDir: string;
  indexPath: string;
  env: NodeJS.ProcessEnv;
}

function sanitizedGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('GIT_')) env[key] = value;
  }
  env.LC_ALL = 'C';
  env.GIT_ATTR_NOSYSTEM = '1';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  return env;
}

export function safeGitArgs(context: CanonicalGitContext, args: readonly string[]): string[] {
  return [
    `--git-dir=${context.gitDir}`,
    `--work-tree=${context.projectRoot}`,
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'diff.external=',
    '-c',
    'core.attributesFile=/dev/null',
    '-c',
    'submodule.recurse=false',
    ...args,
  ];
}

export function safeGitOutputRaw(context: CanonicalGitContext, args: readonly string[], input?: string): string {
  return execFileSync('git', safeGitArgs(context, args), {
    cwd: context.projectRoot,
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: context.env,
  });
}

export function safeGitOutput(context: CanonicalGitContext, args: readonly string[]): string {
  return safeGitOutputRaw(context, args).trim();
}

export function safeGitWrite(context: CanonicalGitContext, args: readonly string[]): void {
  execFileSync('git', safeGitArgs(context, args), {
    cwd: context.projectRoot,
    stdio: 'inherit',
    env: context.env,
  });
}

export function safeGitWriteInput(context: CanonicalGitContext, args: readonly string[], input: string): void {
  execFileSync('git', safeGitArgs(context, args), {
    cwd: context.projectRoot,
    input,
    stdio: ['pipe', 'inherit', 'inherit'],
    env: context.env,
  });
}

export function canonicalGitContext(projectRootInput: string): CanonicalGitContext {
  const projectRoot = fs.realpathSync(path.resolve(projectRootInput));
  const gitDirEntry = path.join(projectRoot, '.git');
  const stat = fs.lstatSync(gitDirEntry);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Canonical checkout must own an ordinary .git directory: ${projectRoot}`);
  }
  const gitDir = fs.realpathSync(gitDirEntry);
  const indexPath = path.join(gitDir, 'index');
  const context = { projectRoot, gitDir, indexPath, env: sanitizedGitEnvironment() };
  assertCanonicalGitContext(context);
  return context;
}

export function assertCanonicalGitContext(context: CanonicalGitContext): void {
  if (safeGitOutput(context, ['rev-parse', '--show-toplevel']) !== context.projectRoot) {
    throw new Error(`Project root is not the Git top level: ${context.projectRoot}`);
  }
  if (fs.realpathSync(safeGitOutput(context, ['rev-parse', '--absolute-git-dir'])) !== context.gitDir) {
    throw new Error('Canonical Git directory changed during version switch');
  }
  const resolvedIndex = path.resolve(context.projectRoot, safeGitOutput(context, ['rev-parse', '--git-path', 'index']));
  if (resolvedIndex !== context.indexPath) throw new Error('Canonical Git index changed during version switch');
}

export function assertNoExternalCheckoutFilters(
  context: CanonicalGitContext,
  outgoing: string,
  incoming: string,
  operation = 'Code promotion',
): void {
  const outgoingPaths = safeGitOutputRaw(context, ['ls-tree', '-r', '--name-only', '-z', outgoing, '--'])
    .split('\0')
    .filter(Boolean);
  const incomingPaths = safeGitOutputRaw(context, ['ls-tree', '-r', '--name-only', '-z', incoming, '--'])
    .split('\0')
    .filter(Boolean);
  const indexPaths = safeGitOutputRaw(context, ['ls-files', '--cached', '-z', '--']).split('\0').filter(Boolean);
  const paths = [...new Set([...outgoingPaths, ...incomingPaths, ...indexPaths])];
  if (paths.length === 0) return;

  const input = `${paths.join('\0')}\0`;
  for (const [description, source] of [
    ['current checkout', undefined],
    ['incoming tree', incoming],
  ] as const) {
    const args = ['check-attr', '-z', '--stdin'];
    if (source) args.push(`--source=${source}`);
    args.push('filter');
    const attributes = safeGitOutputRaw(context, args, input).split('\0');
    if (attributes.at(-1) === '') attributes.pop();
    if (attributes.length % 3 !== 0) {
      throw new Error(`${operation} could not classify ${description} checkout attributes safely`);
    }
    for (let index = 0; index < attributes.length; index += 3) {
      const [file, attribute, value] = attributes.slice(index, index + 3);
      if (attribute !== 'filter' || value !== 'unspecified') {
        throw new Error(`${operation} refuses external checkout filter for ${file} in ${description}`);
      }
    }
  }
}
