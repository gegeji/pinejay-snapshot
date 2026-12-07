import { describe, expect, it } from 'vitest';

import { isL2BrowserReadCommand, isWriteCommand, resolveBrowserGatewayPolicy } from './policy.js';

describe('browser gateway policy — L0/L1 allow', () => {
  it('allows first-version read commands', () => {
    expect(resolveBrowserGatewayPolicy({ site: 'google-scholar', command: 'search' })?.riskLevel).toBe('login_read');
    expect(resolveBrowserGatewayPolicy({ site: 'twitter', command: 'bookmarks' })?.preferredTool).toBe('auto');
    expect(resolveBrowserGatewayPolicy({ site: 'notebooklm', command: 'summary' })?.toolFallbacks).toEqual(['opencli']);
    expect(resolveBrowserGatewayPolicy({ site: 'arxiv', command: 'paper' })?.riskLevel).toBe('public_read');
  });

  it('sets safe defaults and per-site defaultItems', () => {
    const tw = resolveBrowserGatewayPolicy({ site: 'twitter', command: 'timeline' });
    expect(tw).toMatchObject({
      foregroundAllowed: false,
      browserActionsAllowed: false,
      defaultItems: 20,
      maxItems: 50,
      maxChars: 12000,
      redactionProfile: 'twitter_read',
    });

    const notebook = resolveBrowserGatewayPolicy({ site: 'notebooklm', command: 'source-fulltext' });
    expect(notebook?.maxChars).toBe(20000);
  });
});

describe('browser gateway policy — denials', () => {
  it('returns null for sites or commands outside the allowlist', () => {
    expect(resolveBrowserGatewayPolicy({ site: 'wanfang', command: 'search' })).toBeNull();
    expect(resolveBrowserGatewayPolicy({ site: 'baidu-scholar', command: 'search' })).toBeNull();
    expect(resolveBrowserGatewayPolicy({ site: 'twitter', command: 'unknown-thing' })).toBeNull();
    expect(resolveBrowserGatewayPolicy({ site: 'notebooklm', command: 'source-add' })).toBeNull();
  });

  it('flags explicitly write-like commands separately from unknown commands', () => {
    expect(isWriteCommand('twitter', 'post')).toBe(true);
    expect(isWriteCommand('twitter', 'like')).toBe(true);
    expect(isWriteCommand('twitter', 'retweet')).toBe(true);
    expect(isWriteCommand('twitter', 'follow')).toBe(true);
    expect(isWriteCommand('twitter', 'dm-read')).toBe(true);
    expect(isWriteCommand('twitter', 'dm-send')).toBe(true);
    expect(isWriteCommand('notebooklm', 'source-add')).toBe(true);
    expect(isWriteCommand('notebooklm', 'note-update')).toBe(true);
    expect(isWriteCommand('twitter', 'timeline')).toBe(false);
    expect(isWriteCommand('arxiv', 'search')).toBe(false);
  });
});

describe('browser gateway policy — L2 browser primitives', () => {
  it('allows allowlisted Level-2 browser-read commands under site=browser', () => {
    const policy = resolveBrowserGatewayPolicy({ site: 'browser', command: 'state' });
    expect(policy?.riskLevel).toBe('browser_read');
    expect(policy?.foregroundAllowed).toBe(false);
    expect(policy?.browserActionsAllowed).toBe(false);
    expect(isL2BrowserReadCommand('browser', 'state')).toBe(true);
    expect(isL2BrowserReadCommand('browser', 'get-title')).toBe(true);
    expect(isL2BrowserReadCommand('browser', 'get-url')).toBe(true);
    expect(isL2BrowserReadCommand('browser', 'get-html')).toBe(true);
    expect(isL2BrowserReadCommand('browser', 'network')).toBe(true);
  });

  it('blocks browser-write primitives under site=browser', () => {
    expect(resolveBrowserGatewayPolicy({ site: 'browser', command: 'click' })).toBeNull();
    expect(resolveBrowserGatewayPolicy({ site: 'browser', command: 'fill' })).toBeNull();
    expect(resolveBrowserGatewayPolicy({ site: 'browser', command: 'type' })).toBeNull();
    expect(resolveBrowserGatewayPolicy({ site: 'browser', command: 'keys' })).toBeNull();
    expect(resolveBrowserGatewayPolicy({ site: 'browser', command: 'select' })).toBeNull();
    expect(isWriteCommand('browser', 'click')).toBe(true);
    expect(isWriteCommand('browser', 'fill')).toBe(true);
    expect(isWriteCommand('browser', 'eval')).toBe(true);
  });

  it('site=web is L1 (web/read), not L2', () => {
    expect(resolveBrowserGatewayPolicy({ site: 'web', command: 'read' })?.riskLevel).toBe('login_read');
    expect(resolveBrowserGatewayPolicy({ site: 'web', command: 'state' })).toBeNull();
    expect(isL2BrowserReadCommand('web', 'state')).toBe(false);
  });
});
