import fs from 'node:fs';
import path from 'node:path';

export interface TrustedPnpmInvocation {
  command: string;
  args: string[];
}

export type TrustedCommandRunner = (command: string, args: string[], cwd: string) => void;

function ordinarySingletonFile(targetInput: string, description: string): string {
  const target = path.resolve(targetInput);
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new Error(`${description} is not an ordinary singleton file: ${target}`);
  }
  if (fs.realpathSync(target) !== target) throw new Error(`${description} is not canonical: ${target}`);
  return target;
}

export function trustedPnpmInvocation(
  args: readonly string[],
  nodeExecutableInput: string = process.execPath,
): TrustedPnpmInvocation {
  const nodeExecutable = ordinarySingletonFile(fs.realpathSync(nodeExecutableInput), 'Trusted Node executable');
  const pnpmShim = path.join(path.dirname(nodeExecutable), 'pnpm');
  const pnpmEntry = ordinarySingletonFile(fs.realpathSync(pnpmShim), 'Trusted pnpm entry');
  return { command: nodeExecutable, args: [pnpmEntry, ...args] };
}

export function runTrustedPnpm(run: TrustedCommandRunner, args: readonly string[], cwd: string): void {
  const invocation = trustedPnpmInvocation(args);
  run(invocation.command, invocation.args, cwd);
}
