import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { LanguageSelect } from './LanguageSelect';
import { changeLocale, localeStorageKey, useMessage, webI18n } from '../../i18n';

afterEach(async () => {
  await act(() => webI18n.changeLanguage('zh-CN'));
  localStorage.clear();
});

function Probe() {
  const m = useMessage();
  const [draft, setDraft] = useState('');
  return (
    <>
      <LanguageSelect />
      <input aria-label="draft" value={draft} onChange={(event) => setDraft(event.target.value)} />
      <p data-testid="label">{m({ key: 'shell.themeLabel', params: {} })}</p>
    </>
  );
}

describe('LanguageSelect', () => {
  it('offers the four published languages, each named in itself', () => {
    render(<LanguageSelect />);
    const options = screen.getAllByRole('option').map((option) => [option.getAttribute('value'), option.textContent]);
    expect(options).toEqual([
      ['zh-CN', '简体中文'],
      ['en', 'English'],
      ['zh-HK', '繁體中文（香港）'],
      ['ja', '日本語'],
    ]);
  });

  it('switches in place, keeps local state, saves the choice and updates <html lang>', async () => {
    const user = userEvent.setup();
    render(<Probe />);
    await user.type(screen.getByLabelText('draft'), 'keep me');
    expect(screen.getByTestId('label')).toHaveTextContent('主题');

    await user.selectOptions(screen.getByRole('combobox', { name: '界面语言：简体中文' }), 'ja');
    await waitFor(() => expect(screen.getByTestId('label')).toHaveTextContent('テーマ'));
    expect(screen.getByRole('combobox', { name: '表示言語：日本語' })).toHaveValue('ja');
    expect(screen.getByLabelText('draft')).toHaveValue('keep me');
    expect(localStorage.getItem(localeStorageKey)).toBe('ja');
    expect(document.documentElement.lang).toBe('ja');

    await user.selectOptions(screen.getByRole('combobox'), 'zh-HK');
    await waitFor(() => expect(screen.getByTestId('label')).toHaveTextContent('主題'));
    expect(document.documentElement.lang).toBe('zh-HK');
  });

  it('still switches when storage rejects the write', async () => {
    const rejecting = {
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
    };
    await act(() => changeLocale('en', rejecting));
    expect(webI18n.language).toBe('en');
    expect(document.documentElement.lang).toBe('en');
  });

  it('lays the select over the current language on the settings row', () => {
    render(<LanguageSelect variant="row" />);
    const select = screen.getByRole('combobox', { name: '界面语言：简体中文' });
    expect(select).toHaveValue('zh-CN');
    expect(select.parentElement).toHaveTextContent('简体中文');
  });
});
