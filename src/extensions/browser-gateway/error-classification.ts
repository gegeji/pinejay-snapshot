import { isLegitimateFileMissing } from '../../shared/util/legitimate-missing.js';
import type { BrowserGatewayError } from './types.js';

interface MaybeErrno {
  code?: string | number;
  message?: string;
}

const PATTERNS: ReadonlyArray<{
  code: BrowserGatewayError['code'];
  regex: RegExp;
  user_action?: string;
  retryable: boolean;
}> = [
  {
    code: 'AUTH_REQUIRED',
    regex: /\b(login required|not signed in|please log in|authentication required|sign in to)\b/i,
    user_action: 'Sign into the site in your normal Chrome window, then retry the request.',
    retryable: true,
  },
  {
    code: 'BROWSER_BRIDGE_UNAVAILABLE',
    regex:
      /\b((chrome|browser bridge) extension (is )?not connected|browser bridge unavailable|opencli extension not detected|chrome is not running|socket connection (was )?closed( unexpectedly)?|web ?socket( connection)? (closed|disconnected)|bridge (connection|socket) closed)\b/i,
    user_action: 'Open Google Chrome with the OpenCLI extension installed, then retry.',
    retryable: true,
  },
  {
    code: 'NEEDS_FOREGROUND_APPROVAL',
    regex:
      /\b(captcha required|foreground interaction required|verify manually|please verify manually|manual interaction needed)\b/i,
    user_action: 'Approval is required to bring Chrome to the foreground for this request.',
    retryable: true,
  },
  {
    code: 'RATE_LIMITED',
    regex: /\b(HTTP 429|too many requests|rate limit exceeded|rate-limited)\b/i,
    user_action: 'Wait and retry. The site rate-limited the request.',
    retryable: true,
  },
  {
    code: 'SITE_CHANGED',
    regex:
      /\b(adapter selector failed|adapter outdated|site layout has changed|selector not found|element_not_found)\b/i,
    user_action: 'Site layout changed; the adapter may need an update.',
    retryable: false,
  },
];

export function classifyExecutorError(err: unknown, stderr: string): BrowserGatewayError {
  if (isLegitimateFileMissing(err)) {
    return {
      code: 'CLI_NOT_INSTALLED',
      message: 'CLI binary is not installed on PATH.',
      user_action: 'Install opencli/autocli or set OPENCLI_BIN / AUTOCLI_BIN to the binary path.',
      retryable: false,
    };
  }

  const haystack = `${(err as MaybeErrno).message ?? ''}\n${stderr}`;
  for (const pat of PATTERNS) {
    if (pat.regex.test(haystack)) {
      return {
        code: pat.code,
        message: firstNonEmptyLine(stderr) || (err as MaybeErrno).message || pat.code,
        ...(pat.user_action ? { user_action: pat.user_action } : {}),
        retryable: pat.retryable,
      };
    }
  }

  return {
    code: 'CLI_FAILED',
    message: firstNonEmptyLine(stderr) || (err as MaybeErrno).message || 'CLI failed without further detail.',
    retryable: true,
  };
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}
