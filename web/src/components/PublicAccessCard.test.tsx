import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PublicAccessCard, RESTART_COMMAND, restartCommand } from './PublicAccessCard';
import { webI18n } from '../i18n';

const base = { status: 'disabled', configured: null, fromEnvironment: false, rehearsal: false, localPort: 3010 };

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await act(async () => {
    await webI18n.changeLanguage('zh-CN');
  });
});

function stub(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const { status, body } = handler(url, init);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const posts = (fetch: ReturnType<typeof stub>) =>
  fetch.mock.calls
    .filter(([, init]) => init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init!.body)) as Record<string, unknown>);

describe('PublicAccessCard', () => {
  it('shows the page notice instead when the Host answers 404, as the public entry does', async () => {
    stub(() => ({ status: 404, body: {} }));
    render(<PublicAccessCard fallback={<p>page notice</p>} />);
    expect(await screen.findByText('page notice')).toBeVisible();
    expect(screen.queryByRole('button', { name: '启用公网访问' })).toBeNull();
  });

  it('offers the form, asks for a second confirmation, then saves and tells the Host restart is needed', async () => {
    let saved: { origin: string; port: number } | null = null;
    const fetch = stub((url, init) => {
      if (init?.method !== 'POST')
        return { status: 200, body: saved ? { ...base, status: 'pending', configured: saved } : base };
      const body = JSON.parse(String(init.body));
      if (body.confirm !== true)
        return { status: 200, body: { requiresConfirm: true, origin: body.origin, port: Number(body.port) } };
      saved = { origin: body.origin, port: Number(body.port) };
      return { status: 200, body: { ok: true, effective: 'host-restart', ...saved } };
    });
    render(<PublicAccessCard fallback={null} />);
    expect(await screen.findByText('公网访问未启用，只能在本机登录，没有设备可以登记。')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '启用公网访问' }));
    fireEvent.change(screen.getByLabelText('域名'), { target: { value: 'https://panel.example.com' } });
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '3011' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(/将保存 https:\/\/panel\.example\.com，端口 3011/)).toBeVisible();
    expect(posts(fetch)).toHaveLength(1);
    expect(posts(fetch)[0]).toMatchObject({ confirm: false });
    fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
    expect(await screen.findByText('已保存 https://panel.example.com，端口 3011，重启后生效。')).toBeVisible();
    expect(posts(fetch)).toHaveLength(2);
    expect(posts(fetch)[1]).toMatchObject({
      confirm: true,
      origin: 'https://panel.example.com',
      opId: posts(fetch)[0].opId,
    });
    expect(screen.getByText(RESTART_COMMAND)).toBeVisible();
    expect(screen.getByText(/面板不会重启 Host/)).toBeVisible();
  });

  it('names the checkout directory in the restart command when the Host reports it, and explains where to run it when not', async () => {
    const pending = { ...base, status: 'pending', configured: { origin: 'https://panel.example.com', port: 3011 } };
    stub(() => ({ status: 200, body: { ...pending, installDir: '/srv/pine jay' } }));
    const { unmount } = render(<PublicAccessCard fallback={null} />);
    expect(await screen.findByText(`cd '/srv/pine jay' && ${RESTART_COMMAND}`)).toBeVisible();
    expect(screen.queryByText('在 Host 的检出目录里运行。')).toBeNull();
    unmount();
    stub(() => ({ status: 200, body: pending }));
    render(<PublicAccessCard fallback={null} />);
    expect(await screen.findByText(RESTART_COMMAND)).toBeVisible();
    expect(screen.getByText('在 Host 的检出目录里运行。')).toBeVisible();
  });

  it('quotes a directory that holds a single quote', () => {
    expect(restartCommand("/srv/it's")).toBe(`cd '/srv/it'\\''s' && ${RESTART_COMMAND}`);
    expect(restartCommand(undefined)).toBe(RESTART_COMMAND);
  });

  it('says the listener is on and set by the environment once it runs, and pending when it does not yet', async () => {
    stub(() => ({ status: 200, body: { ...base, status: 'enabled', fromEnvironment: true } }));
    const { unmount } = render(<PublicAccessCard fallback={null} />);
    expect(await screen.findByText('公网访问已启用，由环境变量设置，面板不能修改。')).toBeVisible();
    expect(screen.queryByText(/重启后生效/)).toBeNull();
    unmount();
    stub(() => ({ status: 200, body: { ...base, status: 'pending', fromEnvironment: true } }));
    render(<PublicAccessCard fallback={null} />);
    expect(await screen.findByText(/重启后生效/)).toBeVisible();
  });

  it('copies the restart command', async () => {
    stub(() => ({
      status: 200,
      body: { ...base, status: 'pending', configured: { origin: 'https://panel.example.com', port: 3011 } },
    }));
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<PublicAccessCard fallback={null} />);
    fireEvent.click(await screen.findByRole('button', { name: '复制命令' }));
    expect(writeText).toHaveBeenCalledWith(RESTART_COMMAND);
    expect(await screen.findByRole('button', { name: '已复制' })).toBeVisible();
  });

  it.each([
    ['origin_not_https', '域名', '只支持 https 地址'],
    ['origin_host_invalid', '域名', '需要真实的域名，不能是 IP 地址或 localhost'],
    ['port_invalid', '端口', '端口要在 1 到 65535 之间'],
    ['port_conflict', '端口', '不能与本机面板端口 3010 相同'],
  ])('puts the Host reason %s beside its field and does not open the confirmation', async (error, field, text) => {
    stub((url, init) =>
      init?.method === 'POST' ? { status: 400, body: { ok: false, error } } : { status: 200, body: base },
    );
    render(<PublicAccessCard fallback={null} />);
    fireEvent.click(await screen.findByRole('button', { name: '启用公网访问' }));
    fireEvent.change(screen.getByLabelText('域名'), { target: { value: 'x' } });
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.getByLabelText(field)).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByRole('button', { name: '确认保存' })).toBeNull();
  });

  it('shows a general failure when the Host cannot store, and keeps the form open', async () => {
    stub((url, init) =>
      init?.method === 'POST'
        ? { status: 500, body: { ok: false, error: 'public_access_store_failed' } }
        : { status: 200, body: base },
    );
    render(<PublicAccessCard fallback={null} />);
    fireEvent.click(await screen.findByRole('button', { name: '启用公网访问' }));
    fireEvent.change(screen.getByLabelText('域名'), { target: { value: 'https://panel.example.com' } });
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '3011' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('没有保存成功，请稍后重试。')).toBeVisible();
    expect(screen.getByLabelText('域名')).toHaveValue('https://panel.example.com');
  });

  it('offers no button when the environment sets the listener or in a rehearsal', async () => {
    stub(() => ({ status: 200, body: { ...base, fromEnvironment: true } }));
    const { unmount } = render(<PublicAccessCard fallback={null} />);
    expect(await screen.findByText(/已在环境变量中设置/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '启用公网访问' })).toBeNull();
    unmount();
    stub(() => ({ status: 200, body: { ...base, rehearsal: true } }));
    render(<PublicAccessCard fallback={null} />);
    expect(await screen.findByText(/预演环境/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '启用公网访问' })).toBeNull();
  });

  it('writes its labels in all four languages', async () => {
    stub(() => ({ status: 200, body: base }));
    render(<PublicAccessCard fallback={null} />);
    await screen.findByRole('button', { name: '启用公网访问' });
    for (const [locale, enable] of [
      ['en', 'Enable public access'],
      ['zh-HK', '啟用公開存取'],
      ['ja', '公開アクセスを有効にする'],
    ] as const) {
      await act(async () => {
        await webI18n.changeLanguage(locale);
      });
      await waitFor(() => expect(screen.getByRole('button', { name: enable })).toBeVisible());
    }
  });
});
