import { homedir } from 'node:os';
import { setupClaudeCodeToken } from '../extensions/server-login/claude-code-token.js';
import { serverLoginResources } from '../shared/i18n/server-login-copy.js';

const language = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '';
const locale = /^zh_(TW|HK)/i.test(language)
  ? 'zh-HK'
  : /^zh/i.test(language)
    ? 'zh-CN'
    : /^ja/i.test(language)
      ? 'ja'
      : 'en';
const copy = serverLoginResources[locale].translation.serverLogin;
process.stdout.write(copy.tokenStarting + '\n');
void setupClaudeCodeToken(process.argv[2], homedir(), process.env).then(
  () => process.stdout.write(copy.tokenSaved + '\n'),
  () => {
    process.stderr.write(copy.tokenFailed + '\n');
    process.exitCode = 1;
  },
);
