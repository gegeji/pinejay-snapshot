import { homedir } from 'node:os';
import path from 'node:path';

import { completeClaudeCodeLogin } from '../extensions/server-login/claude-code-login.js';

const repair = process.argv[2] === '--repair';
void completeClaudeCodeLogin(
  !repair,
  process.env.CLAUDE_CONFIG_DIR || homedir(),
  process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'),
  process.env,
).then(
  (ok) => {
    process.exitCode = ok ? 0 : 1;
  },
  () => {
    process.stderr.write('Could not finish Claude Code setup.\n');
    process.exitCode = 1;
  },
);
