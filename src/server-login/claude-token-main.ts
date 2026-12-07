import { createInterface } from 'node:readline/promises';

import { runClaudeTokenSetup } from '../extensions/server-login/claude-token.js';

void runClaudeTokenSetup(process.argv[2], process.env).catch(async () => {
  process.stdout.write('授权未完成，未更新系统凭据。请保留窗口并联系维护者，不要重复登录。\n');
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await input.question('按 Enter 关闭此终端。\n');
  } finally {
    input.close();
  }
});
