#!/usr/bin/env tsx
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

import { loginWithQr, type QrLoginOptions, type QrLoginResult } from '../src/shared/channels/wechat/login.js';
import { installDataDir } from '../src/shared/storage/install-paths.js';
import { acquireChannelStateWriteAuthority } from '../scripts/channel-state-maintenance.js';

export async function authenticateWechat(
  directory: string,
  authority: { assertOwned(): void },
  login: (options: QrLoginOptions) => Promise<QrLoginResult> = loginWithQr,
  readVerifyCode: (prompt: string) => Promise<string> = readLineFromStdin,
): Promise<void> {
  authority.assertOwned();
  const result = await login({
    onQRCode(url) {
      authority.assertOwned();
      const fd = fs.openSync(
        path.join(directory, 'qr.txt'),
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW,
        0o600,
      );
      try {
        fs.writeFileSync(fd, url);
      } finally {
        fs.closeSync(fd);
      }
      process.stdout.write(`WeChat QR ready: ${url}\n`);
    },
    readVerifyCode,
  });
  authority.assertOwned();
  fs.writeFileSync(
    path.join(directory, 'auth.json'),
    JSON.stringify(
      {
        botToken: result.botToken,
        accountId: result.accountId,
        baseUrl: result.baseUrl,
        operatorUserId: result.userId,
      },
      null,
      2,
    ),
    { flag: 'wx', mode: 0o600 },
  );
}

async function readLineFromStdin(prompt: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  authenticateWechat(path.join(installDataDir(root), 'wechat'), acquireChannelStateWriteAuthority(root)).catch(
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
