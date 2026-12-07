import dnsPromises from 'node:dns/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeBrowserGatewayCommand } from './executor.js';
import type { BrowserGatewayPolicy } from './types.js';
import { hostExtensionSettings } from '../../shared/extension-host/host-settings.js';
import { browserGatewaySettings } from './host-context.js';

browserGatewaySettings.set(hostExtensionSettings);

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile: execFileMock }));

let dnsLookupSpy: ReturnType<typeof vi.spyOn>;

const policy: BrowserGatewayPolicy = {
  site: 'twitter',
  command: 'search',
  preferredTool: 'auto',
  toolFallbacks: ['autocli', 'opencli'],
  riskLevel: 'login_read',
  loginRequired: true,
  defaultItems: 20,
  maxItems: 50,
  maxChars: 12000,
  foregroundAllowed: false,
  browserActionsAllowed: false,
  redactionProfile: 'twitter_read',
};

beforeEach(() => {
  execFileMock.mockReset();
  delete process.env.OPENCLI_BIN;
  delete process.env.AUTOCLI_BIN;
  dnsLookupSpy = vi
    .spyOn(dnsPromises, 'lookup')
    .mockResolvedValue([{ address: '192.0.2.34', family: 4 }] as unknown as Awaited<
      ReturnType<typeof dnsPromises.lookup>
    >);
});

afterEach(() => {
  delete process.env.OPENCLI_BIN;
  delete process.env.AUTOCLI_BIN;
  dnsLookupSpy.mockRestore();
});

describe('browser gateway executor', () => {
  it('uses execFile with exact argv and no foreground flags by default', async () => {
    execFileMock.mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '{"items":[]}', ''));

    const result = await executeBrowserGatewayCommand({ policy, args: { query: 'llm', limit: 20 }, foreground: false });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('autocli');
      expect(result.stdout).toBe('{"items":[]}');
    }

    expect(execFileMock).toHaveBeenCalledWith(
      'autocli',
      ['twitter', 'search', 'llm', '--limit', '20', '--format', 'json'],
      expect.objectContaining({
        shell: false,
        timeout: 60000,
        env: expect.objectContaining({ OPENCLI_WINDOW_FOCUSED: '0', OPENCLI_LIVE: '0' }),
      }),
      expect.any(Function),
    );
  });

  it('falls back from missing autocli to opencli with the correct argv flag', async () => {
    const missing = Object.assign(new Error('spawn autocli ENOENT'), { code: 'ENOENT' });
    execFileMock
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(missing, '', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '{"ok":true}', ''));

    const result = await executeBrowserGatewayCommand({ policy, args: { query: 'llm' }, foreground: false });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('opencli');
    expect(execFileMock.mock.calls[1]?.[0]).toBe('opencli');
    expect(execFileMock.mock.calls[1]?.[1]).toEqual(['twitter', 'search', 'llm', '--limit', '20', '--format', 'json']);
  });

  it('returns a classified failure when all tools are missing', async () => {
    const missing = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    execFileMock
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(missing, '', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(missing, '', ''));

    const result = await executeBrowserGatewayCommand({ policy, args: { query: 'llm' }, foreground: false });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('CLI_NOT_INSTALLED');
  });

  it('classifies stderr-based AUTH_REQUIRED instead of throwing', async () => {
    execFileMock.mockImplementationOnce((_bin, _argv, _opts, cb) =>
      cb(Object.assign(new Error('command failed'), { code: 2 }), '', 'Error: login required for twitter\n'),
    );

    const result = await executeBrowserGatewayCommand({
      policy: { ...policy, toolFallbacks: ['autocli'] },
      args: { query: 'llm' },
      foreground: false,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('AUTH_REQUIRED');
  });

  it('honors OPENCLI_BIN / AUTOCLI_BIN env overrides', async () => {
    process.env.AUTOCLI_BIN = '/opt/custom/autocli';
    execFileMock.mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '[]', ''));

    await executeBrowserGatewayCommand({ policy, args: { query: 'llm' }, foreground: false });

    expect(execFileMock.mock.calls[0]?.[0]).toBe('/opt/custom/autocli');
  });

  it('enables foreground flags only when foreground=true', async () => {
    execFileMock.mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '[]', ''));

    await executeBrowserGatewayCommand({ policy, args: { query: 'llm' }, foreground: true });

    expect(execFileMock.mock.calls[0]?.[1]).toContain('--focus');
    expect(execFileMock.mock.calls[0]?.[2]).toMatchObject({
      env: expect.objectContaining({ OPENCLI_WINDOW_FOCUSED: '1', OPENCLI_LIVE: '0' }),
    });
  });

  it('builds `web read` with --url + a temp --output (no --limit) and returns body inline', async () => {
    const webPolicy: BrowserGatewayPolicy = {
      ...policy,
      site: 'web',
      command: 'read',
      preferredTool: 'opencli',
      toolFallbacks: ['opencli'],
      redactionProfile: 'default',
    };
    execFileMock
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '[]', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, 'https://example.com/a\n', ''));

    await executeBrowserGatewayCommand({
      policy: webPolicy,
      args: { url: 'https://example.com/a' },
      foreground: false,
    });

    expect(execFileMock.mock.calls[0]?.[0]).toBe('opencli');
    const argv = execFileMock.mock.calls[0]?.[1] as string[];
    expect(argv.slice(0, 4)).toEqual(['web', 'read', '--url', 'https://example.com/a']);
    expect(argv[4]).toBe('--output');
    expect(typeof argv[5]).toBe('string');
    expect(argv[5].length).toBeGreaterThan(0);
    expect(argv.slice(6)).toEqual(['--format', 'json']);
    expect(argv).not.toContain('--limit');
    expect(execFileMock.mock.calls[1]?.[1]).toEqual(['browser', 'get', 'url']);
  });

  it('self-heals once and retries when the bridge is unavailable', async () => {
    const l2Policy: BrowserGatewayPolicy = {
      ...policy,
      site: 'browser',
      command: 'get-html',
      preferredTool: 'opencli',
      toolFallbacks: ['opencli'],
      riskLevel: 'browser_read',
      redactionProfile: 'network_shape_only',
    };
    execFileMock
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, 'https://example.com\n', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) =>
        cb(Object.assign(new Error('failed'), { code: 1 }), '', 'socket connection was closed unexpectedly\n'),
      )
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, 'https://example.com\n', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '<h1>ok</h1>', ''));

    const healBridge = vi.fn(async () => true);
    const result = await executeBrowserGatewayCommand(
      { policy: l2Policy, args: { url: 'https://example.com' }, foreground: false },
      { healBridge },
    );

    expect(healBridge).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.stdout).toBe('<h1>ok</h1>');
  });

  it('does not retry when the heal fails (returns the bridge error)', async () => {
    const l2Policy: BrowserGatewayPolicy = {
      ...policy,
      site: 'browser',
      command: 'get-html',
      preferredTool: 'opencli',
      toolFallbacks: ['opencli'],
      riskLevel: 'browser_read',
      redactionProfile: 'network_shape_only',
    };
    execFileMock
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, 'https://example.com\n', ''))
      .mockImplementationOnce((_bin, _argv, _opts, cb) =>
        cb(Object.assign(new Error('failed'), { code: 1 }), '', 'socket connection was closed unexpectedly\n'),
      );

    const healBridge = vi.fn(async () => false);
    const result = await executeBrowserGatewayCommand(
      { policy: l2Policy, args: { url: 'https://example.com' }, foreground: false },
      { healBridge },
    );

    expect(healBridge).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('BROWSER_BRIDGE_UNAVAILABLE');
    expect(execFileMock).toHaveBeenCalledTimes(3);
  });

  describe('SSRF guard — private/loopback/link-local/cloud-metadata targets', () => {
    const l2Policy: BrowserGatewayPolicy = {
      ...policy,
      site: 'browser',
      command: 'get-html',
      preferredTool: 'opencli',
      toolFallbacks: ['opencli'],
      riskLevel: 'browser_read',
      redactionProfile: 'network_shape_only',
    };
    const webPolicy: BrowserGatewayPolicy = {
      ...policy,
      site: 'web',
      command: 'read',
      preferredTool: 'opencli',
      toolFallbacks: ['opencli'],
      redactionProfile: 'default',
    };

    it('blocks browser_read (`browser open`) navigation to an RFC1918 IP literal without ever spawning the CLI', async () => {
      const result = await executeBrowserGatewayCommand({
        policy: l2Policy,
        args: { url: 'http://192.168.1.1/admin' },
        foreground: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(result.error.retryable).toBe(false);
        expect(result.error.message).not.toContain('192.168.1.1');
      }
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('blocks browser_read navigation to the cloud-metadata address 169.254.169.254', async () => {
      const result = await executeBrowserGatewayCommand({
        policy: l2Policy,
        args: { url: 'http://169.254.169.254/latest/meta-data/' },
        foreground: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('blocks browser_read navigation to loopback ::1', async () => {
      const result = await executeBrowserGatewayCommand({
        policy: l2Policy,
        args: { url: 'http://[::1]:8080/' },
        foreground: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('blocks `web read --url` navigation to a private IP literal without allocating an --output dir CLI call', async () => {
      const result = await executeBrowserGatewayCommand({
        policy: webPolicy,
        args: { url: 'http://10.0.0.5/internal-dashboard' },
        foreground: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('blocks a hostname that only resolves to a private IP at lookup time (DNS-rebinding-shaped case, not a URL-string block)', async () => {
      dnsLookupSpy.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }] as unknown as Awaited<
        ReturnType<typeof dnsPromises.lookup>
      >);

      const result = await executeBrowserGatewayCommand({
        policy: webPolicy,
        args: { url: 'http://internal-service.example/' },
        foreground: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('blocks `web read` when a dual-stack hostname resolves one private and one public A record', async () => {
      dnsLookupSpy.mockResolvedValueOnce([
        { address: '192.0.2.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ] as unknown as Awaited<ReturnType<typeof dnsPromises.lookup>>);

      const result = await executeBrowserGatewayCommand({
        policy: webPolicy,
        args: { url: 'http://dual-stack.example/' },
        foreground: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('blocks non-http(s) schemes (e.g. file://) on `web read` even though the http-server L2 gate does not cover this site', async () => {
      const result = await executeBrowserGatewayCommand({
        policy: webPolicy,
        args: { url: 'file:///etc/passwd' },
        foreground: false,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('does not heal/retry a blocked-host failure (it is a policy verdict, not a dead bridge)', async () => {
      const healBridge = vi.fn(async () => true);
      const result = await executeBrowserGatewayCommand(
        { policy: l2Policy, args: { url: 'http://127.0.0.1/' }, foreground: false },
        { healBridge },
      );

      expect(result.ok).toBe(false);
      expect(healBridge).not.toHaveBeenCalled();
      expect(execFileMock).not.toHaveBeenCalled();
    });

    it('still allows browser_read navigation to a public IP literal (guard is not fail-open, but is not overbroad either)', async () => {
      execFileMock
        .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
        .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, 'http://8.8.8.8/\n', ''))
        .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '<h1>ok</h1>', ''));

      const result = await executeBrowserGatewayCommand({
        policy: l2Policy,
        args: { url: 'http://8.8.8.8/' },
        foreground: false,
      });

      expect(result.ok).toBe(true);
      expect(execFileMock).toHaveBeenCalledTimes(3);
    });

    describe('redirect-based SSRF (post-navigation landed-URL re-check)', () => {
      it('blocks browser_read when a public redirector 302s the live Chrome navigation to the cloud-metadata address, even though the pre-nav URL passed the initial guard', async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) =>
            cb(null, 'http://169.254.169.254/latest/meta-data/iam/security-credentials/some-role\n', ''),
          );

        const result = await executeBrowserGatewayCommand({
          policy: l2Policy,
          args: { url: 'https://public-redirector.example/x' },
          foreground: false,
        });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(execFileMock).toHaveBeenCalledTimes(2);
        expect(execFileMock.mock.calls[0]?.[1]).toEqual(['browser', 'open', 'https://public-redirector.example/x']);
        expect(execFileMock.mock.calls[1]?.[1]).toEqual(['browser', 'get', 'url']);
      });

      it("blocks `web read` when opencli's internal page.goto() follows a redirect to a private admin panel, even though the pre-nav URL passed the initial guard", async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '{"title":"internal dashboard"}', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, 'http://10.0.0.5/internal-dashboard\n', ''));

        const result = await executeBrowserGatewayCommand({
          policy: webPolicy,
          args: { url: 'https://public-redirector.example/x' },
          foreground: false,
        });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(execFileMock).toHaveBeenCalledTimes(2);
        expect(execFileMock.mock.calls[1]?.[1]).toEqual(['browser', 'get', 'url']);
      });
    });

    describe('no target URL (the landed-URL check still applies)', () => {
      it('blocks `web read` without a url when the page it reads is on a private address', async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '{"title":"router admin"}', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, 'http://192.168.1.1/admin\n', ''));

        const result = await executeBrowserGatewayCommand({ policy: webPolicy, args: {}, foreground: false });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(execFileMock.mock.calls[0]?.[1]).not.toContain('--url');
        expect(execFileMock.mock.calls[1]?.[1]).toEqual(['browser', 'get', 'url']);
      });

      it('blocks browser_read with an empty url when navigation lands on the cloud-metadata address', async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) =>
            cb(null, 'http://169.254.169.254/latest/meta-data/\n', ''),
          );

        const result = await executeBrowserGatewayCommand({ policy: l2Policy, args: { url: '' }, foreground: false });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(execFileMock).toHaveBeenCalledTimes(2);
      });

      it('blocks `web read` without a url when the landed URL is blank', async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '{"title":"ok"}', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '\n', ''));

        const result = await executeBrowserGatewayCommand({ policy: webPolicy, args: {}, foreground: false });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
      });
    });

    describe('blank landed URL (post-navigation `browser get url` returns nothing)', () => {
      it('blocks browser_read when `browser get url` returns an empty string after a successful `browser open`', async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''));

        const result = await executeBrowserGatewayCommand({
          policy: l2Policy,
          args: { url: 'https://example.com/x' },
          foreground: false,
        });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(execFileMock).toHaveBeenCalledTimes(2);
        expect(execFileMock.mock.calls[0]?.[1]).toEqual(['browser', 'open', 'https://example.com/x']);
        expect(execFileMock.mock.calls[1]?.[1]).toEqual(['browser', 'get', 'url']);
      });

      it('blocks browser_read when `browser get url` returns whitespace-only stdout', async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '   \n', ''));

        const result = await executeBrowserGatewayCommand({
          policy: l2Policy,
          args: { url: 'https://example.com/x' },
          foreground: false,
        });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(execFileMock).toHaveBeenCalledTimes(2);
      });

      it('blocks `web read` when `browser get url` returns an empty string even though opencli itself reported success', async () => {
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '{"title":"ok"}', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''));

        const result = await executeBrowserGatewayCommand({
          policy: webPolicy,
          args: { url: 'https://example.com/x' },
          foreground: false,
        });

        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error.code).toBe('COMMAND_NOT_ALLOWED');
        expect(execFileMock).toHaveBeenCalledTimes(2);
        expect(execFileMock.mock.calls[1]?.[1]).toEqual(['browser', 'get', 'url']);
      });

      it('does not heal/retry a blank-landed-url failure (it is a policy verdict, not a dead bridge)', async () => {
        const healBridge = vi.fn(async () => true);
        execFileMock
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''))
          .mockImplementationOnce((_bin, _argv, _opts, cb) => cb(null, '', ''));

        const result = await executeBrowserGatewayCommand(
          { policy: l2Policy, args: { url: 'https://example.com/x' }, foreground: false },
          { healBridge },
        );

        expect(result.ok).toBe(false);
        expect(healBridge).not.toHaveBeenCalled();
        expect(execFileMock).toHaveBeenCalledTimes(2);
      });
    });
  });
});
