import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { MemoryRouter, useLocation } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { semanticCopyResources } from '../../../../src/shared/i18n/semantic-copy';
import { eventDetailResources } from '../../../../src/shared/i18n/event-detail-copy';
import { supportedLocales } from '../../../../src/shared/i18n/messages';
import { EntityLink } from './EntityLink';
import { EventDetailView } from './EventDetailView';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webI18n } from '../../i18n';
import { useSemanticProjection } from '../../hooks/useSemanticProjection';

import { projectSemanticValue } from '../../lib/semantic-projection';
import { SemanticDiffView, SemanticValueView } from './SemanticValueView';

afterEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});

describe('SemanticValueView', () => {
  it('reprojects generated labels and units on locale change while preserving source values and media handling', async () => {
    function Sample() {
      const projection = useSemanticProjection();
      return (
        <SemanticValueView
          value={projection.project({
            title: '是',
            enabled: true,
            durationMs: 1001,
            source: 'data:image/png;base64,QUJDRA==',
          })}
        />
      );
    }
    const { container } = render(<Sample />);
    expect(screen.getByText('1.0 秒')).toBeInTheDocument();
    expect(screen.getAllByText('是')).toHaveLength(2);
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByText('Title')).toBeInTheDocument();
    expect(screen.getByText('是')).toBeInTheDocument();
    expect(screen.getByText('Yes')).toBeInTheDocument();
    expect(screen.getByText('1.0 s')).toBeInTheDocument();
    expect(screen.getByText('image/png, 4 B decoded, base64 hidden')).toBeInTheDocument();
    expect(container.textContent).not.toContain('QUJDRA==');
    expect(projectSemanticValue(true)).toMatchObject({ text: '是', raw: true });
    expect(webI18n.language).toBe('en');
  });

  it('keeps raw diff values as controlled nodes and log source unchanged across locales', async () => {
    const line = '[12:00:00] INFO Spawning container containerName="原始容器" count=1';
    function Sample() {
      const projection = useSemanticProjection();
      const log = projection.hostLog(line);
      return (
        <>
          <SemanticDiffView changes={projection.diff({ title: '旧 <value>' }, { title: '新 <value>' })} />
          <p>{log.headline}</p>
          <p data-log-source>{log.raw}</p>
          <SemanticValueView value={log.fields[0].value} />
        </>
      );
    }
    const { container } = render(<Sample />);
    expect(screen.getByLabelText('字段变化')).toHaveTextContent('从 旧 <value> 改为 新 <value>。');
    await act(() => webI18n.changeLanguage('en'));
    expect(screen.getByLabelText('Field changes')).toHaveTextContent('Changed from 旧 <value> to 新 <value>.');
    expect(screen.getByText('Starting the Agent container')).toBeInTheDocument();
    expect(screen.getByText('原始容器')).toBeInTheDocument();
    expect(container.querySelector('[data-log-source]')).toHaveTextContent(line);
    expect(container.querySelector('value, before, after')).toBeNull();
  });

  it('renders HTML in a bounded, two-axis scrolling code surface', () => {
    const value = projectSemanticValue('<div><span>route</span></div>', { path: ['html'] });
    const { container } = render(<SemanticValueView value={value} />);
    const code = container.querySelector('pre');

    expect(code).not.toBeNull();
    expect(code).toHaveTextContent('<div> <span>route</span> </div>');
    expect(code).toHaveAttribute('aria-label', '代码内容');
    expect(code).toHaveAttribute('tabindex', '0');
    expect(code).toHaveClass(
      'box-border',
      'w-full',
      'min-w-0',
      'max-w-full',
      'max-h-80',
      'overflow-auto',
      'whitespace-pre',
    );
    expect(container.querySelector('span.font-mono')).toBeNull();
  });

  it('keeps media block fields queryable without rendering the base64 payload', () => {
    const payload = 'QUJDRA==';
    const value = projectSemanticValue({ type: 'image', data: payload, mimeType: 'image/png' });
    const { container } = render(<SemanticValueView value={value} />);

    expect(screen.getByText('类型')).toBeInTheDocument();
    expect(screen.getByText('数据')).toBeInTheDocument();
    expect(screen.getByText('MIME 类型')).toBeInTheDocument();
    expect(screen.getByText('image/png，解码后 4 B，base64 已隐藏')).toBeInTheDocument();
    expect(container.textContent).not.toContain(payload);
  });

  it('never renders an embedded media payload inside HTML code', () => {
    const payload = 'QUJDRA==';
    const value = projectSemanticValue(`<img src="data:image/png;base64,${payload}">`, { path: ['html'] });
    const { container } = render(<SemanticValueView value={value} />);

    expect(container.textContent).toContain('image/png，解码后 4 B，base64 已隐藏');
    expect(container.textContent).not.toContain(payload);
  });

  it('shows localized Widget labels and the finalized draft state', () => {
    const value = projectSemanticValue({ artifactKind: 'map', isStreaming: false, title: '路线图' });
    render(<SemanticValueView value={value} />);

    expect(screen.getByText('可视化类型')).toBeInTheDocument();
    expect(screen.getByText('草稿输入')).toBeInTheDocument();
    expect(screen.getByText('已结束')).toBeInTheDocument();
    expect(screen.getByText('标题')).toBeInTheDocument();
  });
});

describe('shared display isolated four-language integration', () => {
  it('switches real shared components in place without changing payload, selection, disclosure or navigation', async () => {
    const engine = i18next.createInstance().use(initReactI18next);
    const resources = Object.fromEntries(
      Object.keys(semanticCopyResources).map((locale) => [
        locale,
        {
          translation: {
            ...semanticCopyResources[locale as keyof typeof semanticCopyResources].translation,
            ...eventDetailResources[locale as keyof typeof eventDetailResources].translation,
          },
        },
      ]),
    );
    await engine.init({ resources, lng: 'zh-CN', fallbackLng: false, interpolation: { escapeValue: false } });
    const request = vi.spyOn(globalThis, 'fetch');
    const payload = { source: 'inbound', status: 'never', enabled: false, input_tokens: 0 };
    const before = structuredClone(payload);
    const rawTimestamp = '2026-01-01T00:00:00Z';
    function SharedSample() {
      const projection = useSemanticProjection();
      const location = useLocation();
      return (
        <>
          <SemanticValueView
            value={projection.project(
              {
                input_tokens: 1234,
                enabled: true,
                absent: undefined,
                explicit: null,
                timestamp: rawTimestamp,
                durationMs: 1000,
              },
              { timeZone: 'UTC' },
            )}
          />
          <SemanticValueView value={projection.project(payload, { rawFieldNames: true })} />
          <EntityLink kind="session" id="sess-demo" />
          <EventDetailView
            event={{
              id: 'evt-demo',
              kind: 'observability.snapshot-parse-error',
              severity: 'error',
              occurredAt: '2026-01-01T00:00:00Z',
              agentGroupId: null,
              sessionId: null,
              taskId: null,
              causationId: null,
              summary: 'raw summary',
              detail: { source: 'inbound', error: 'raw parse error' },
            }}
          />
          <details data-testid="disclosure">
            <summary>raw disclosure</summary>
            <input aria-label="raw selection" defaultValue="user payload" />
          </details>
          <output data-testid="location">{location.pathname}</output>
        </>
      );
    }
    const { container } = render(
      <I18nextProvider i18n={engine}>
        <MemoryRouter initialEntries={['/problems/demo']}>
          <SharedSample />
        </MemoryRouter>
      </I18nextProvider>,
    );
    const disclosure = screen.getByTestId('disclosure') as HTMLDetailsElement;
    disclosure.open = true;
    const input = screen.getByLabelText('raw selection') as HTMLInputElement;
    input.focus();
    input.setSelectionRange(1, 5);
    const root = container.firstChild;
    const expected = [
      ['zh-CN', '1,234 token', '未提供', '空值', '传入快照', '会话: sess-demo'],
      ['en', '1,234 tokens', 'Not provided', 'Null', 'Inbound snapshot', 'Session: sess-demo'],
      ['zh-HK', '1,234 個 token', '未提供', '空值', '傳入快照', '會話: sess-demo'],
      ['ja', '1,234トークン', '未指定', 'null値', '受信スナップショット', 'セッション: sess-demo'],
    ];
    for (const [locale, tokens, missing, empty, source, entity] of expected) {
      await act(() => engine.changeLanguage(locale));
      expect(screen.getByText(tokens)).toBeInTheDocument();
      expect(screen.getByTitle(rawTimestamp)).toHaveTextContent(
        new Intl.DateTimeFormat(locale, {
          dateStyle: 'medium',
          timeStyle: 'medium',
          hour12: false,
          timeZone: 'UTC',
        })
          .format(new Date(rawTimestamp))
          .replace(/\s+/g, ' '),
      );
      expect(screen.getByText(locale === 'en' ? '1 s' : locale === 'ja' ? '1秒' : '1 秒')).toBeInTheDocument();
      expect(screen.getByText(missing)).toBeInTheDocument();
      expect(screen.getByText(empty)).toBeInTheDocument();
      expect(screen.getByText(source)).toHaveAttribute('data-protocol-value', 'inbound');
      expect(screen.getByRole('button', { name: new RegExp(entity) })).toBeInTheDocument();
      expect(screen.getByText('never')).toBeInTheDocument();
      expect(screen.getByText('inbound', { selector: 'span:not([title])' })).toBeInTheDocument();
      expect(screen.getByText('input_tokens')).toBeInTheDocument();
      expect(screen.getByText('raw parse error')).toBeInTheDocument();
      expect(disclosure.open).toBe(true);
      expect(screen.getByLabelText('raw selection')).toBe(input);
      expect(input.selectionStart).toBe(1);
      expect(input.selectionEnd).toBe(5);
      expect(container.firstChild).toBe(root);
      expect(engine.exists('memoryDetail.titleFallback', { lng: locale })).toBe(false);
    }
    await userEvent.click(screen.getByRole('button', { name: /sess-demo/ }));
    expect(screen.getByTestId('location')).toHaveTextContent('/sessions/sess-demo');
    expect(payload).toEqual(before);
    expect(request).not.toHaveBeenCalled();
    request.mockRestore();
    expect(supportedLocales).toEqual(['zh-CN', 'en', 'zh-HK', 'ja']);
  });
});
