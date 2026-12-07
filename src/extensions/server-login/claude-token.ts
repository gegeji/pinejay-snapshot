import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';

const validToken = (value: string) => /^sk-ant-oat01-[A-Za-z0-9_-]{40,256}$/.test(value);
const socketPath = (directory: string) => path.join(directory, 'credential.sock');

export async function serveClaudeToken(directory: string, save: (token: string) => void): Promise<() => Promise<void>> {
  const clients = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    clients.add(client);
    let input = '';
    client.setTimeout(5_000, () => client.destroy());
    client.on('error', () => client.destroy());
    client.on('close', () => clients.delete(client));
    client.on('data', (chunk: Buffer) => {
      input += chunk.toString('utf8');
      if (input.length > 512) client.destroy();
    });
    client.on('end', () => {
      try {
        if (!validToken(input)) throw new Error('invalid');
        save(input);
        client.end('saved');
      } catch {
        client.end('failed');
      } finally {
        input = '';
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath(directory), () => resolve());
  });
  await chmod(socketPath(directory), 0o600);
  return async () => {
    for (const client of clients) client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(socketPath(directory), { force: true });
  };
}

export async function deliverClaudeToken(directory: string, token: string): Promise<void> {
  if (!validToken(token)) throw new Error('login_token_invalid');
  await new Promise<void>((resolve, reject) => {
    const client = net.connect(socketPath(directory));
    let reply = '';
    const fail = () => {
      client.destroy();
      reject(new Error('login_token_save_failed'));
    };
    client.setTimeout(5_000, fail);
    client.once('error', fail);
    client.once('close', () => reject(new Error('login_token_save_failed')));
    client.once('connect', () => client.end(token));
    client.on('data', (chunk: Buffer) => {
      reply += chunk.toString('utf8');
      if (reply.length > 32) fail();
    });
    client.once('end', () => {
      client.destroy();
      reply === 'saved' ? resolve() : fail();
    });
  });
}

export async function captureSetupToken(start: () => ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = start();
    let output = '';
    let overflow = false;
    const collect = (chunk: Buffer) => {
      if (overflow) return;
      output += chunk.toString('utf8');
      if (output.length > 1024 * 1024) {
        overflow = true;
        output = '';
        child.kill('SIGTERM');
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', () => reject(new Error('login_cli_failed')));
    child.once('close', (code) => {
      const tokens = [...new Set(stripVTControlCharacters(output).match(/sk-ant-oat01-[A-Za-z0-9_-]+/g) ?? [])];
      output = '';
      if (code !== 0 || overflow || tokens.length !== 1 || !validToken(tokens[0]))
        reject(new Error('login_cli_failed'));
      else resolve(tokens[0]);
    });
  });
}

export async function runClaudeTokenSetup(directory: string, inheritedEnv: NodeJS.ProcessEnv): Promise<void> {
  const prompt = async (message: string) => {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      await input.question(message);
    } finally {
      input.close();
    }
  };
  await prompt('先在浏览器完成 Claude 登录，再按 Enter 开始授权并保存到 NanoClaw。\n');
  process.stdout.write('请在浏览器完成授权。关闭浏览器不会关闭此终端。\n');
  const env: NodeJS.ProcessEnv = { ...inheritedEnv, CLAUDE_CONFIG_DIR: path.join(directory, 'claude-config') };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ])
    delete env[key];
  const token = await captureSetupToken(() =>
    spawn('script', ['-qefc', 'stty cols 1000; exec claude setup-token', '/dev/null'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  );
  for (;;) {
    try {
      await deliverClaudeToken(directory, token);
      process.stdout.write('授权凭据已保存到 NanoClaw 并加载。尚未验证模型调用，也未更改任何 Agent 的渠道。\n');
      await prompt('现在可以关闭远程桌面。按 Enter 关闭此终端。\n');
      return;
    } catch {
      await prompt('凭据已取得，但系统尚未确认保存。请保留此窗口；按 Enter 仅重试保存，不重复授权。\n');
    }
  }
}
