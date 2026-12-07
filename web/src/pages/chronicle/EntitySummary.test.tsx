import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EntitySummary, summaryTime, type EntitySummaryData } from './EntitySummary';
import { webI18n } from '../../i18n';

const summary: EntitySummaryData = {
  text: '示例小满是示例杭州的自由插画师，和示例屿是伴侣。',
  generated_at: '2026-10-30T03:12:00Z',
  model: 'codex/gpt-test',
  based_on_count: 42,
  statement_ids: [1, 2, 3],
  regenerating: false,
};

beforeEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('EntitySummary', () => {
  it('shows the text with when it was written and how many statements it rests on', () => {
    render(<EntitySummary entityId={2} summary={summary} />);
    expect(screen.getByRole('heading', { name: '概要' })).toBeInTheDocument();
    expect(screen.getByText(summary.text)).toBeInTheDocument();
    expect(screen.getByText(`Agent 生成于 ${summaryTime(summary.generated_at)}，依据 42 条陈述`)).toBeInTheDocument();
    expect(summaryTime('not a time')).toBe('not a time');
  });

  it('asks for a second confirmation before sending, and cancelling sends nothing', async () => {
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, queued: true }) }));
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    render(<EntitySummary entityId={2} summary={summary} />);
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByRole('button', { name: '重新生成' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
    fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('已请求'));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/chronicle/summary-actions/regenerate');
    expect(JSON.parse(String(init.body))).toMatchObject({ entityId: 2, opId: expect.any(String) });
    expect(screen.queryByRole('button', { name: '重新生成' })).toBeNull();
  });

  it('keeps the same operation identity when a failed request is confirmed again', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, json: async () => ({ ok: false, error: 'down' }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) });
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
    render(<EntitySummary entityId={2} summary={summary} />);
    fireEvent.click(screen.getByRole('button', { name: '重新生成' }));
    fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('没有提交成功');
    fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }));
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument());
    const ids = fetch.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)).opId);
    expect(ids[0]).toBe(ids[1]);
  });

  it('starts as requested while a rewrite the user asked for is still waiting', () => {
    render(<EntitySummary entityId={2} summary={{ ...summary, regenerating: true }} />);
    expect(screen.getByRole('status')).toHaveTextContent('已请求');
    expect(screen.queryByRole('button', { name: '重新生成' })).toBeNull();
  });
});
