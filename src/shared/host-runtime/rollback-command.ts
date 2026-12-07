export type RollbackCommandVector = [command: string, ...args: string[]];

export const STAGE4D_ROLLBACK_COMMIT = '0'.repeat(40);

export function assertRollbackCommandVector(command: RollbackCommandVector, name: string): void {
  if (
    command.length === 0 ||
    command.some((part) => typeof part !== 'string' || part.length === 0 || part.includes('\0'))
  ) {
    throw new Error(`${name} must be a non-empty argv array of non-empty strings without NUL bytes`);
  }
}

export function parseRollbackCommandJson(source: string, name: string): RollbackCommandVector {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(`${name} must be valid JSON`, { cause: error });
  }
  if (!Array.isArray(parsed)) throw new Error(`${name} must be a JSON argv array`);
  const command = parsed as RollbackCommandVector;
  assertRollbackCommandVector(command, name);
  return command;
}

export function assertStage4eRollbackCommandShapes(
  codeCommand: RollbackCommandVector,
  buildCommand: RollbackCommandVector,
): void {
  assertRollbackCommandVector(codeCommand, 'code command');
  assertRollbackCommandVector(buildCommand, 'build command');
  if (
    codeCommand.length !== 6 ||
    codeCommand[0] !== 'git' ||
    codeCommand[1] !== '-c' ||
    codeCommand[2] !== 'core.hooksPath=/dev/null' ||
    codeCommand[3] !== 'switch' ||
    codeCommand[4] !== '--detach' ||
    codeCommand[5] !== STAGE4D_ROLLBACK_COMMIT
  ) {
    throw new Error(
      `code command must be exactly ["git","-c","core.hooksPath=/dev/null","switch","--detach","${STAGE4D_ROLLBACK_COMMIT}"]`,
    );
  }
  if (buildCommand.length !== 1 || buildCommand[0] !== 'build') {
    throw new Error('build operation must be exactly ["build"]');
  }
}
