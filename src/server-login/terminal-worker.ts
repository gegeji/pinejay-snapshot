import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFile, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { terminalConfig } from '../extensions/server-login/terminal-options.js';
import { completeClaudeCodeLogin } from '../extensions/server-login/claude-code-login.js';

const exec = promisify(execFile);
const directory = process.argv[2];
const hostUser = process.argv[3];
if (!path.isAbsolute(directory ?? '') || !/^[a-z_][a-z0-9_-]*$/.test(hostUser ?? '')) process.exit(1);
let child: ChildProcess | undefined;
let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  child?.kill('SIGTERM');
  process.exit(0);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
async function main(): Promise<void> {
  await completeClaudeCodeLogin(false, process.env.CLAUDE_CONFIG_DIR || homedir()).catch(() => false);
  await exec('/usr/bin/setfacl', ['-m', `u:${hostUser}:rx`, directory]);
  const credential = `operator:${randomBytes(32).toString('hex')}`;
  const config = path.join(directory, 'config');
  await writeFile(config, terminalConfig(0, credential), { mode: 0o600, flag: 'wx' });
  const socket = path.join(directory, 'tmux.sock');
  // tmux inherits control-process protection; every ordinary shell resets its own score.
  await exec('/usr/bin/tmux', [
    '-S',
    socket,
    'new-session',
    '-d',
    '-s',
    'shell',
    '/usr/local/libexec/pinejay-terminal-shell',
  ]);
  await exec('/usr/bin/tmux', [
    '-S',
    socket,
    'set-option',
    '-g',
    'default-shell',
    '/usr/local/libexec/pinejay-terminal-shell',
  ]);
  await exec('/usr/bin/tmux', ['-S', socket, 'set-option', '-g', 'remain-on-exit', 'failed']);
  child = spawn(
    '/opt/pinejay-terminal/gotty',
    ['--config', config, '/usr/bin/tmux', '-S', socket, 'attach-session', '-t', 'shell'],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  child.once('error', stop);
  child.once('exit', stop);
  let port: number | undefined;
  let buffered = '';
  child.stderr!.on('data', (data: Buffer) => {
    if (port) return;
    buffered = (buffered + data.toString()).slice(-4096);
    const match = /HTTP server is listening at: http:\/\/127\.0\.0\.1:(\d+)\//.exec(buffered);
    if (match) port = Number(match[1]);
  });
  for (let attempt = 0; attempt < 100 && !stopping; attempt++) {
    if (port) {
      const temporary = path.join(directory, 'ready.tmp');
      await writeFile(temporary, JSON.stringify({ port, credential }), { mode: 0o600, flag: 'wx' });
      await exec('/usr/bin/setfacl', ['-m', `u:${hostUser}:r`, temporary]);
      await rename(temporary, path.join(directory, 'ready.json'));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('terminal_start_failed');
}
void main().catch(stop);
