import fs from 'fs';

export const DEFAULT_CLAUDE_CODE_EXECUTABLES = ['/pnpm/bin/claude', '/pnpm/claude', '/usr/local/bin/claude'];

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveClaudeCodeExecutable(
  env: Record<string, string | undefined> = process.env,
  exists: (file: string) => boolean = isExecutable,
): string {
  const configured = env.NANOCLAW_CLAUDE_CODE_EXECUTABLE || env.CLAUDE_CODE_EXECUTABLE;
  if (configured) return configured;

  return DEFAULT_CLAUDE_CODE_EXECUTABLES.find((file) => exists(file)) ?? DEFAULT_CLAUDE_CODE_EXECUTABLES[0]!;
}
