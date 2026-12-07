import { describe, expect, it, vi } from 'vitest';

import { loginWithQr } from './login.js';

function scripted(statuses: Record<string, unknown>[]) {
  const calls: string[] = [];
  let qr = 0;
  const impl = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('get_bot_qrcode')) {
      qr += 1;
      return new Response(
        JSON.stringify({ qrcode: `qr-${qr}`, qrcode_img_content: `https://qr.example.invalid/${qr}` }),
      );
    }
    return new Response(JSON.stringify(statuses.shift() ?? { status: 'wait' }));
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

describe('loginWithQr', () => {
  it('follows a data-centre redirect and answers the verification prompt', async () => {
    const { impl, calls } = scripted([
      { status: 'scaned_but_redirect', redirect_host: 'sh.example.invalid' },
      { status: 'need_verifycode' },
      {
        status: 'confirmed',
        bot_token: 'tok',
        ilink_bot_id: 'bot@im.bot',
        baseurl: 'https://base.example.invalid',
        ilink_user_id: 'op',
      },
    ]);
    const readVerifyCode = vi.fn().mockResolvedValue('27');
    const onQRCode = vi.fn();
    const result = await loginWithQr({ onQRCode, readVerifyCode, fetchImpl: impl, pollIntervalMs: 0 });
    expect(result).toEqual({
      botToken: 'tok',
      accountId: 'bot@im.bot',
      baseUrl: 'https://base.example.invalid',
      userId: 'op',
    });
    expect(onQRCode).toHaveBeenCalledWith('https://qr.example.invalid/1');
    const polls = calls.filter((url) => url.includes('get_qrcode_status'));
    expect(polls[1]).toMatch(/^https:\/\/sh\.example\.invalid\//);
    expect(polls[2]).toContain('verify_code=27');
  });

  it('shows a new QR code when one expires and gives up after three', async () => {
    const { impl } = scripted([{ status: 'expired' }, { status: 'expired' }, { status: 'expired' }]);
    const onQRCode = vi.fn();
    await expect(
      loginWithQr({ onQRCode, readVerifyCode: vi.fn(), fetchImpl: impl, pollIntervalMs: 0 }),
    ).rejects.toThrow(/expired 3 times/);
    expect(onQRCode.mock.calls.map(([url]) => url)).toEqual([
      'https://qr.example.invalid/1',
      'https://qr.example.invalid/2',
      'https://qr.example.invalid/3',
    ]);
  });

  it('fails without credentials when the bot is already bound elsewhere', async () => {
    const { impl } = scripted([{ status: 'binded_redirect' }]);
    await expect(
      loginWithQr({ onQRCode: vi.fn(), readVerifyCode: vi.fn(), fetchImpl: impl, pollIntervalMs: 0 }),
    ).rejects.toThrow(/already bound/);
  });
});
