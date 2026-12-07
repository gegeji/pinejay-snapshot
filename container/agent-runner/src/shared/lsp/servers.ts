import fs from 'fs';
import path from 'path';

export type LspLanguage = 'typescript' | 'python';

export type LspDiagnosticsTransport = 'pull' | 'push';

interface LspServerSpec {
  packageName: string;
  binName: string;
  args: string[];
  diagnosticsTransport: LspDiagnosticsTransport;
}

const EXTENSION_TO_LANGUAGE: Record<string, LspLanguage> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.py': 'python',
};

const LEGACY_TYPESCRIPT_SERVER: LspServerSpec = {
  packageName: 'typescript-language-server',
  binName: 'typescript-language-server',
  args: ['--stdio'],
  diagnosticsTransport: 'push',
};

const SERVER_SPECS: Record<Exclude<LspLanguage, 'typescript'>, LspServerSpec> = {
  python: {
    packageName: 'pyright',
    binName: 'pyright-langserver',
    args: ['--stdio'],
    diagnosticsTransport: 'push',
  },
};

export function languageForFile(filePath: string): LspLanguage | null {
  return EXTENSION_TO_LANGUAGE[path.extname(filePath).toLowerCase()] ?? null;
}

export function languageIdForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tsx') return 'typescriptreact';
  if (ext === '.py') return 'python';
  return 'typescript';
}

interface ResolvedPackageBin {
  command: string;
  version: string | undefined;
}

function resolvePackageBin(startDir: string, packageName: string, binName: string): ResolvedPackageBin | null {
  let pkgJsonPath: string;
  try {
    pkgJsonPath = Bun.resolveSync(`${packageName}/package.json`, startDir);
  } catch {
    return null;
  }
  let pkg: { bin?: string | Record<string, string>; version?: string };
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return null;
  }
  const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[binName];
  if (!rel) return null;
  const resolved = path.join(path.dirname(pkgJsonPath), rel);
  return fs.existsSync(resolved) ? { command: resolved, version: pkg.version } : null;
}

function isTypeScript7OrNewer(version: string | undefined): boolean {
  const major = Number(version?.split('.', 1)[0]);
  return Number.isInteger(major) && major >= 7;
}

export interface LspServerCommand {
  command: string;
  args: string[];
  diagnosticsTransport: LspDiagnosticsTransport;
}

function resolveFromSpec(startDir: string, spec: LspServerSpec): LspServerCommand | null {
  const bin = resolvePackageBin(startDir, spec.packageName, spec.binName);
  if (!bin) return null;
  return { command: bin.command, args: spec.args, diagnosticsTransport: spec.diagnosticsTransport };
}

function resolveTypeScriptServer(startDir: string): LspServerCommand | null {
  const native = resolvePackageBin(startDir, 'typescript', 'tsc');
  if (native && isTypeScript7OrNewer(native.version)) {
    return {
      command: native.command,
      args: ['--lsp', '--stdio'],
      diagnosticsTransport: 'pull',
    };
  }

  return resolveFromSpec(startDir, LEGACY_TYPESCRIPT_SERVER);
}

export function resolveServerCommand(language: LspLanguage, startDir: string): LspServerCommand | null {
  if (language === 'typescript') return resolveTypeScriptServer(startDir);
  return resolveFromSpec(startDir, SERVER_SPECS[language]);
}
