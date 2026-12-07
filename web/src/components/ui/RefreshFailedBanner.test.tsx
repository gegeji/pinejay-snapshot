import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import { describe, expect, it, vi } from 'vitest';

import { translationResources } from '../../../../src/shared/i18n/resources';
import { RefreshFailedBanner } from './RefreshFailedBanner';

async function instance(lng: string) {
  const i18n = i18next.createInstance();
  await i18n.init({ lng, fallbackLng: 'en', resources: translationResources, interpolation: { escapeValue: false } });
  return i18n;
}

describe('RefreshFailedBanner', () => {
  it('shows a warning banner with the failure sentence and a retry button that retries once per click', async () => {
    const onRetry = vi.fn();
    render(
      <I18nextProvider i18n={await instance('zh-CN')}>
        <RefreshFailedBanner onRetry={onRetry} />
      </I18nextProvider>,
    );
    const banner = screen.getByRole('status');
    expect(banner).toHaveAttribute('data-notice', 'warn');
    expect(banner).toHaveTextContent('刷新失败，网络可能不稳定。');
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['en', "Couldn't refresh. The network may be unstable.", 'Retry'],
    ['zh-HK', '重新整理失敗，網絡可能不穩定。', '重試'],
    ['ja', '更新できませんでした。ネットワークが不安定な可能性があります。', '再試行'],
  ])('reads in %s', async (lng, text, retry) => {
    render(
      <I18nextProvider i18n={await instance(lng)}>
        <RefreshFailedBanner onRetry={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent(text);
    expect(screen.getByRole('button', { name: retry })).toBeInTheDocument();
  });
});
