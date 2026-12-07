import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { commonControlsResources } from '../../../../src/shared/i18n/resources';
import { useMessage } from '../../i18n';
import { ConfirmDialog } from '../ui/ConfirmDialog';

describe('ConfirmDialog four-language interaction', () => {
  it('preserves an entered value, open dialog and busy state during hot switching without confirming or cancelling', async () => {
    const engine = i18next.createInstance();
    await engine.init({
      resources: commonControlsResources,
      lng: 'zh-CN',
      supportedLngs: ['zh-CN', 'en', 'zh-HK', 'ja'],
      fallbackLng: false,
      interpolation: { escapeValue: false },
    });
    const confirm = vi.fn();
    const cancel = vi.fn();
    function Probe({ busy }: { busy: boolean }) {
      const m = useMessage();
      const [value, setValue] = useState('');
      return (
        <ConfirmDialog
          title={m({ key: 'detail.actions', params: {} })}
          ariaLabel={m({ key: 'detail.actions', params: {} })}
          description={
            <input aria-label="raw input" value={value} onChange={(event) => setValue(event.target.value)} />
          }
          confirmLabel={m({ key: 'action.execute', params: {} })}
          busy={busy}
          onConfirm={confirm}
          onCancel={cancel}
        />
      );
    }
    const view = render(
      <I18nextProvider i18n={engine}>
        <Probe busy={false} />
      </I18nextProvider>,
    );
    await userEvent.setup().type(screen.getByRole('textbox'), '原文・user input');
    const dialog = screen.getByRole('dialog');
    const input = screen.getByRole('textbox');
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('dialog')).toBe(dialog);
      expect(screen.getByRole('textbox')).toBe(input);
      expect(input).toHaveValue('原文・user input');
      expect(
        screen.getByRole('button', { name: commonControlsResources[locale].translation.common.cancel }),
      ).toBeEnabled();
      expect(
        screen.getByRole('button', { name: commonControlsResources[locale].translation.action.execute }),
      ).toBeEnabled();
    }
    view.rerender(
      <I18nextProvider i18n={engine}>
        <Probe busy />
      </I18nextProvider>,
    );
    for (const locale of ['zh-CN', 'en', 'zh-HK', 'ja'] as const) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByRole('dialog')).toBe(dialog);
      expect(input).toHaveValue('原文・user input');
      expect(
        screen.getByRole('button', { name: commonControlsResources[locale].translation.common.cancel }),
      ).toBeDisabled();
      const busyConfirm = screen.getByRole('button', {
        name: commonControlsResources[locale].translation.action.execute,
      });
      expect(busyConfirm).toHaveAttribute('aria-busy', 'true');
      expect(busyConfirm).toHaveAttribute('aria-disabled', 'true');
    }
    expect(confirm).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe('ConfirmDialog while a request runs', () => {
  function renderDialog(props: { busy?: boolean; error?: string }) {
    const confirm = vi.fn();
    const cancel = vi.fn();
    render(
      <ConfirmDialog
        title="Delete the agent?"
        ariaLabel="Delete the agent"
        description="Two running sessions stop."
        confirmLabel="Delete"
        onConfirm={confirm}
        onCancel={cancel}
        {...props}
      />,
    );
    return { confirm, cancel };
  }

  it('stays open on Escape and backdrop clicks, and ignores a second confirm', async () => {
    const user = userEvent.setup();
    const { confirm, cancel } = renderDialog({ busy: true });
    await user.keyboard('{Escape}');
    const backdrop = document.querySelector('[data-scrim]');
    expect(backdrop).not.toBeNull();
    await user.click(backdrop as Element);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(cancel).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getAllByRole('button')[0]).toBeDisabled();
  });

  it('closes on Escape when idle', async () => {
    const user = userEvent.setup();
    const { cancel } = renderDialog({});
    await user.keyboard('{Escape}');
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('shows a failure inside the dialog and lets the user retry', async () => {
    const user = userEvent.setup();
    const { confirm } = renderDialog({ error: 'The request failed.' });
    expect(screen.getByRole('dialog')).toContainElement(screen.getByRole('alert'));
    expect(screen.getByRole('alert')).toHaveTextContent('The request failed.');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
