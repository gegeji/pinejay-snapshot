import { spawn, type ChildProcess } from 'node:child_process';

export async function stopBrowser(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      resolve();
    };
    const timer = setTimeout(done, 5000);
    child.once('exit', done);
    child.kill('SIGTERM');
  });
}

export function startLoginChild(
  children: ChildProcess[],
  stop: () => Promise<void>,
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  essential = true,
): ChildProcess {
  const result = spawn(command, args, { env, stdio: 'ignore' });
  children.push(result);
  result.once('error', () => {
    void stop();
  });
  if (essential)
    result.once('exit', () => {
      void stop();
    });
  return result;
}
