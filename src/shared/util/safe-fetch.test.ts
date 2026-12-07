import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { _internals, assertPublicHost, isPrivateAddress, safeFetch, SafeFetchError } from './safe-fetch.js';

describe('isPrivateAddress (IPv4)', () => {
  it.each([
    ['10.0.0.1', true],
    ['10.255.255.255', true],
    ['172.16.0.1', true],
    ['172.31.255.255', true],
    ['172.15.0.1', false],
    ['172.32.0.1', false],
    ['192.168.0.1', true],
    ['127.0.0.1', true],
    ['127.5.5.5', true],
    ['169.254.169.254', true],
    ['169.254.0.1', true],
    ['0.0.0.0', true],
    ['0.1.2.3', true],
    ['8.8.8.8', false],
    ['1.1.1.1', false],
    ['192.0.2.34', false],
    ['100.64.0.1', true],
    ['100.127.255.255', true],
    ['100.63.255.255', false],
    ['100.128.0.1', false],
  ])('classifies %s as private=%s', (ip, expected) => {
    expect(isPrivateAddress(ip)).toBe(expected);
  });

  it('treats malformed IPv4 as private (fail-closed)', () => {
    expect(isPrivateAddress('1.2.3')).toBe(true);
    expect(isPrivateAddress('999.999.999.999')).toBe(true);
    expect(isPrivateAddress('203.0.113.4.5')).toBe(true);
  });
});

describe('isPrivateAddress (IPv6)', () => {
  it.each([
    ['::1', true],
    ['::', true],
    ['fc00::1', true],
    ['fd00::1', true],
    ['fe80::1', true],
    ['febf::1', true],
    ['fec0::1', false],
    ['2001:db8::1', false],
    ['2606:4700:4700::1111', false],
    ['::ffff:127.0.0.1', true],
    ['::ffff:169.254.169.254', true],
    ['::ffff:8.8.8.8', false],
    ['::ffff:7f00:1', true],
    ['::ffff:a9fe:a9fe', true],
    ['::ffff:808:808', false],
    ['0:0:0:0:0:ffff:7f00:1', true],
    ['0000:0000:0000:0000:0000:ffff:127.0.0.1', true],
    ['[::ffff:7f00:1]', true],
    ['::127.0.0.1', true],
    ['::7f00:1', true],
    ['::a00:1', true],
    ['::808:808', false],
    ['::ffff:0:7f00:1', true],
    ['::ffff:0:808:808', false],
    ['64:ff9b::7f00:1', true],
    ['64:ff9b::10.0.0.1', true],
    ['64:ff9b::808:808', false],
    ['::ffff:100.64.0.1', true],
    ['fe80::1%eth0', true],
    ['0:0:0:0:0:0:0:0', true],
    ['0:0:0:0:0:0:0:1', true],
  ])('classifies %s as private=%s', (ip, expected) => {
    expect(isPrivateAddress(ip)).toBe(expected);
  });
});

describe('isPrivateAddress (malformed IPv6)', () => {
  it.each([
    '',
    ':',
    ':::',
    '1::2::3',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    'g::1',
    '12345::1',
    '::ffff:1.2.3',
    '::ffff:1.2.3.256',
    '::203.0.113.4:5',
    '1:2:3:4:5:6:7::8',
    'abc',
  ])('blocks %j', (ip) => {
    expect(_internals.isPrivateIpv6(ip)).toBe(true);
  });
});

describe('_internals.looksLikeIp', () => {
  it('recognises IPv4 dotted-decimal', () => {
    expect(_internals.looksLikeIp('203.0.113.4')).toBe(true);
    expect(_internals.looksLikeIp('169.254.169.254')).toBe(true);
  });
  it('recognises IPv6 by colon', () => {
    expect(_internals.looksLikeIp('::1')).toBe(true);
    expect(_internals.looksLikeIp('2001:db8::1')).toBe(true);
  });
  it('rejects hostnames', () => {
    expect(_internals.looksLikeIp('example.com')).toBe(false);
    expect(_internals.looksLikeIp('r.jina.ai')).toBe(false);
  });
});

describe('assertPublicHost — scheme + IP literal', () => {
  it('rejects file:// scheme', async () => {
    await expect(assertPublicHost('file:///etc/passwd')).rejects.toMatchObject({
      reason: 'scheme_blocked',
    });
  });

  it('rejects gopher:// scheme', async () => {
    await expect(assertPublicHost('gopher://example.com/')).rejects.toMatchObject({
      reason: 'scheme_blocked',
    });
  });

  it('rejects data: URLs', async () => {
    await expect(assertPublicHost('data:text/plain,hi')).rejects.toMatchObject({
      reason: 'scheme_blocked',
    });
  });

  it('rejects http://169.254.169.254 (cloud metadata)', async () => {
    await expect(assertPublicHost('http://169.254.169.254/latest/meta-data/')).rejects.toMatchObject({
      reason: 'private_ip',
    });
  });

  it('rejects http://10.0.0.1', async () => {
    await expect(assertPublicHost('http://10.0.0.1/')).rejects.toMatchObject({
      reason: 'private_ip',
    });
  });

  it('rejects http://127.0.0.1', async () => {
    await expect(assertPublicHost('http://127.0.0.1/')).rejects.toMatchObject({
      reason: 'private_ip',
    });
  });

  it('rejects http://[::1]', async () => {
    await expect(assertPublicHost('http://[::1]/')).rejects.toMatchObject({
      reason: 'private_ip',
    });
  });

  it('rejects http://192.168.1.1', async () => {
    await expect(assertPublicHost('http://192.168.1.1/')).rejects.toMatchObject({
      reason: 'private_ip',
    });
  });

  it('rejects invalid URL', async () => {
    await expect(assertPublicHost('not a url')).rejects.toMatchObject({
      reason: 'invalid_url',
    });
  });

  it.each([
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://[0:0:0:0:0:ffff:127.0.0.1]/',
    'http://[::127.0.0.1]/',
    'http://[::7f00:1]/',
    'http://[::ffff:0:7f00:1]/',
    'http://[64:ff9b::10.0.0.1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://100.64.0.1/',
  ])('rejects %s', async (url) => {
    await expect(assertPublicHost(url)).rejects.toMatchObject({ reason: 'private_ip' });
  });

  it('accepts http://[::ffff:8.8.8.8]/', async () => {
    await expect(assertPublicHost('http://[::ffff:8.8.8.8]/')).resolves.toBeInstanceOf(URL);
  });

  it('accepts http://8.8.8.8/', async () => {
    await expect(assertPublicHost('http://8.8.8.8/')).resolves.toBeInstanceOf(URL);
  });
});

describe('assertPublicHost — hostname resolution', () => {
  it('rejects hostname that resolves to a private IP', async () => {
    const dnsModule = await import('node:dns/promises');
    const spy = vi
      .spyOn(dnsModule.default, 'lookup')
      .mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }] as unknown as Awaited<
        ReturnType<typeof dnsModule.default.lookup>
      >);

    await expect(assertPublicHost('http://internal-service.example/')).rejects.toMatchObject({
      reason: 'private_ip',
    });
    spy.mockRestore();
  });

  it('rejects when any A record is private (dual-stack edge case)', async () => {
    const dnsModule = await import('node:dns/promises');
    const spy = vi.spyOn(dnsModule.default, 'lookup').mockResolvedValueOnce([
      { address: '192.0.2.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ] as unknown as Awaited<ReturnType<typeof dnsModule.default.lookup>>);

    await expect(assertPublicHost('http://dual-stack.example/')).rejects.toMatchObject({
      reason: 'private_ip',
    });
    spy.mockRestore();
  });

  it.each(['::ffff:7f00:1', '::127.0.0.1', '100.64.0.1', '64:ff9b::a00:1'])(
    'rejects hostname whose DNS answer is %s',
    async (address) => {
      const dnsModule = await import('node:dns/promises');
      const spy = vi
        .spyOn(dnsModule.default, 'lookup')
        .mockResolvedValueOnce([{ address, family: address.includes(':') ? 6 : 4 }] as unknown as Awaited<
          ReturnType<typeof dnsModule.default.lookup>
        >);

      await expect(assertPublicHost('http://answer.example/')).rejects.toMatchObject({ reason: 'private_ip' });
      spy.mockRestore();
    },
  );

  it('passes hostname resolving to public IPs only', async () => {
    const dnsModule = await import('node:dns/promises');
    const spy = vi
      .spyOn(dnsModule.default, 'lookup')
      .mockResolvedValueOnce([{ address: '192.0.2.34', family: 4 }] as unknown as Awaited<
        ReturnType<typeof dnsModule.default.lookup>
      >);

    await expect(assertPublicHost('http://example.com/')).resolves.toBeInstanceOf(URL);
    spy.mockRestore();
  });
});

describe('safeFetch — redirect revalidation', () => {
  let server: http.Server;
  let port: number;
  let served: string[];
  let lookupSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      served.push(req.url ?? '');
      const redirects: Record<string, string> = {
        '/to-loopback': `http://127.0.0.1:${port}/ok`,
        '/to-mapped-loopback': `http://[::ffff:127.0.0.1]:${port}/ok`,
        '/to-metadata': 'http://169.254.169.254/latest/meta-data/',
        '/to-shared-space': 'http://100.64.0.1/',
        '/loop': `http://localhost:${port}/loop`,
        '/to-ok': `http://localhost:${port}/ok`,
      };
      const location = redirects[req.url ?? ''];
      if (location) {
        res.writeHead(302, { Location: location });
        res.end();
        return;
      }
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('hello');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    served = [];
    const dnsModule = await import('node:dns/promises');
    lookupSpy = vi.spyOn(dnsModule.default, 'lookup').mockImplementation((async (hostname: string) => {
      if (hostname === 'localhost') return [{ address: '8.8.8.8', family: 4 }];
      throw new Error(`unexpected lookup ${hostname}`);
    }) as never);
  });

  afterEach(() => {
    lookupSpy.mockRestore();
  });

  it('follows a redirect to an allowed host', async () => {
    const res = await safeFetch(`http://localhost:${port}/to-ok`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello');
    expect(served).toEqual(['/to-ok', '/ok']);
  });

  it.each([
    ['loopback', '/to-loopback'],
    ['IPv4-mapped loopback', '/to-mapped-loopback'],
    ['cloud metadata', '/to-metadata'],
    ['shared address space', '/to-shared-space'],
  ])('rejects redirect whose Location is %s', async (_name, path) => {
    await expect(safeFetch(`http://localhost:${port}${path}`)).rejects.toMatchObject({ reason: 'private_ip' });
    expect(served).toEqual([path]);
  });

  it('rejects file:// at the entry point', async () => {
    await expect(safeFetch('file:///etc/passwd')).rejects.toMatchObject({
      reason: 'scheme_blocked',
    });
  });

  it('rejects too many redirects', async () => {
    await expect(safeFetch(`http://localhost:${port}/loop`, { maxRedirects: 2 })).rejects.toMatchObject({
      reason: 'too_many_redirects',
    });
    expect(served).toEqual(['/loop', '/loop', '/loop']);
  });
});

describe('safeFetch — error type', () => {
  it('throws SafeFetchError instances (not plain Error) so callers can branch on `reason`', async () => {
    await expect(safeFetch('http://10.0.0.1/')).rejects.toBeInstanceOf(SafeFetchError);
  });
});
