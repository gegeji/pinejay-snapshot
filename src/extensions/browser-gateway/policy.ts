import type { BrowserGatewayPolicy, BrowserGatewayPolicyLookup } from './types.js';

const DEFAULT_ITEMS = 20;
const MAX_ITEMS = 50;
const DEFAULT_MAX_CHARS = 12_000;

interface PolicyBase {
  preferredTool: BrowserGatewayPolicy['preferredTool'];
  toolFallbacks: BrowserGatewayPolicy['toolFallbacks'];
  riskLevel: BrowserGatewayPolicy['riskLevel'];
  loginRequired: BrowserGatewayPolicy['loginRequired'];
  redactionProfile: BrowserGatewayPolicy['redactionProfile'];
  defaultItems?: number;
  maxItems?: number;
  maxChars?: number;
}

function entries(site: string, commands: string[], base: PolicyBase): BrowserGatewayPolicy[] {
  return commands.map((command) => ({
    site,
    command,
    preferredTool: base.preferredTool,
    toolFallbacks: base.toolFallbacks,
    riskLevel: base.riskLevel,
    loginRequired: base.loginRequired,
    defaultItems: base.defaultItems ?? DEFAULT_ITEMS,
    maxItems: base.maxItems ?? MAX_ITEMS,
    maxChars: base.maxChars ?? DEFAULT_MAX_CHARS,
    foregroundAllowed: false,
    browserActionsAllowed: false,
    redactionProfile: base.redactionProfile,
  }));
}

const POLICIES: BrowserGatewayPolicy[] = [
  ...entries('google-scholar', ['search', 'cite', 'profile'], {
    preferredTool: 'opencli',
    toolFallbacks: ['opencli'],
    riskLevel: 'login_read',
    loginRequired: true,
    redactionProfile: 'default',
  }),
  ...entries('twitter', ['search', 'thread', 'profile', 'timeline', 'bookmarks', 'list-tweets'], {
    preferredTool: 'auto',
    toolFallbacks: ['autocli', 'opencli'],
    riskLevel: 'login_read',
    loginRequired: true,
    redactionProfile: 'twitter_read',
  }),
  ...entries(
    'notebooklm',
    ['list', 'open', 'summary', 'source-list', 'source-get', 'source-fulltext', 'note-list', 'notes-get'],
    {
      preferredTool: 'opencli',
      toolFallbacks: ['opencli'],
      riskLevel: 'login_read',
      loginRequired: true,
      redactionProfile: 'notebooklm_text',
      maxChars: 20_000,
    },
  ),
  ...entries('arxiv', ['search', 'paper'], {
    preferredTool: 'opencli',
    toolFallbacks: ['opencli', 'autocli'],
    riskLevel: 'public_read',
    loginRequired: false,
    redactionProfile: 'default',
  }),
  ...entries('pubmed', ['search', 'article', 'author', 'citations', 'related'], {
    preferredTool: 'opencli',
    toolFallbacks: ['opencli'],
    riskLevel: 'public_read',
    loginRequired: false,
    redactionProfile: 'default',
  }),
  ...entries('openalex', ['search', 'work'], {
    preferredTool: 'opencli',
    toolFallbacks: ['opencli'],
    riskLevel: 'public_read',
    loginRequired: false,
    redactionProfile: 'default',
  }),
  ...entries('dblp', ['search', 'paper', 'author', 'venue'], {
    preferredTool: 'opencli',
    toolFallbacks: ['opencli'],
    riskLevel: 'public_read',
    loginRequired: false,
    redactionProfile: 'default',
  }),
  ...entries('web', ['read'], {
    preferredTool: 'auto',
    toolFallbacks: ['opencli', 'autocli'],
    riskLevel: 'login_read',
    loginRequired: true,
    redactionProfile: 'default',
  }),
  ...entries('browser', ['state', 'get-title', 'get-url', 'get-html', 'network'], {
    preferredTool: 'opencli',
    toolFallbacks: ['opencli'],
    riskLevel: 'browser_read',
    loginRequired: false,
    redactionProfile: 'network_shape_only',
  }),
];

const WRITE_COMMANDS: Record<string, ReadonlySet<string>> = {
  twitter: new Set([
    'post',
    'reply',
    'like',
    'unlike',
    'retweet',
    'unretweet',
    'follow',
    'unfollow',
    'bookmark-add',
    'bookmark-remove',
    'delete',
    'media-download',
    'dm-read',
    'dm-send',
  ]),
  notebooklm: new Set(['source-add', 'source-delete', 'note-add', 'note-update', 'note-delete']),
  browser: new Set(['click', 'fill', 'type', 'keys', 'select', 'eval', 'scroll']),
};

const L2_BROWSER_READ_COMMANDS: Record<string, ReadonlySet<string>> = {
  browser: new Set(['state', 'get-title', 'get-url', 'get-html', 'network']),
};

export function resolveBrowserGatewayPolicy(input: BrowserGatewayPolicyLookup): BrowserGatewayPolicy | null {
  const site = input.site.toLowerCase();
  const command = input.command.toLowerCase();
  const found = POLICIES.find((policy) => policy.site === site && policy.command === command);
  return found ? { ...found, toolFallbacks: [...found.toolFallbacks] } : null;
}

export function isWriteCommand(site: string, command: string): boolean {
  return WRITE_COMMANDS[site.toLowerCase()]?.has(command.toLowerCase()) ?? false;
}

export function isL2BrowserReadCommand(site: string, command: string): boolean {
  return L2_BROWSER_READ_COMMANDS[site.toLowerCase()]?.has(command.toLowerCase()) ?? false;
}
