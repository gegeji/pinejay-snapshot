import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  fetchOfficialAlertList,
  parseDailyForecast,
  parseOfficialAlertDetail,
  parseOfficialAlertList,
} from './sources.js';

describe('official weather source parsing', () => {
  it('normalizes both full-map and fallback warning-list envelopes', () => {
    const row = [
      '广东省广州市南沙区',
      '101280112-20260826055200-9302.html',
      '113.5',
      '22.7',
      'identifier-1',
      'reference-1',
      '广东省广州市南沙区发布雷雨大风黄色预警信号',
    ];
    expect(parseOfficialAlertList(JSON.stringify({ status: 'success', result: { count: '1', data: [row] } }))).toEqual([
      {
        areaName: '广东省广州市南沙区',
        file: '101280112-20260826055200-9302.html',
        identifier: 'identifier-1',
        reference: 'reference-1',
        headline: '广东省广州市南沙区发布雷雨大风黄色预警信号',
        latitude: 22.7,
        longitude: 113.5,
      },
    ]);
    expect(parseOfficialAlertList(`var alarminfo=${JSON.stringify({ count: '1', data: [row] })};`)).toHaveLength(1);
  });

  it('extracts official warning detail fields', () => {
    expect(
      parseOfficialAlertDetail(
        'var alarminfo={"head":"南沙区发布雷雨大风黄色预警信号","SIGNALTYPE":"雷雨大风","SIGNALLEVEL":"黄色","ISSUETIME":"2026-08-26 05:52:00","ISSUECONTENT":"局部伴强降水和8级短时大风","RELIEVETIME":"","identifier":"id-1","references":"ref-1"}',
      ),
    ).toMatchObject({
      type: '雷雨大风',
      level: '黄色',
      issuedAt: '2026-08-26 05:52:00',
      content: '局部伴强降水和8级短时大风',
      identifier: 'id-1',
    });
  });

  it('extracts day/night forecast, temperature and wind from the official page shape', () => {
    const html = `<!doctype html><html><body>
      <div id="today"><input id="fc_24h_internal_update_time" value="2026-08-26 08:00" />
        <ul class="clearfix">
          <li><h1>26日白天</h1><p class="wea" title="中雨">中雨</p>
            <p class="tem"><span>31</span><em>°C</em></p>
            <p class="win"><span title="东南风">&lt;3级</span></p></li>
          <li><h1>26日夜间</h1><p class="wea" title="雷阵雨">雷阵雨</p>
            <p class="tem"><span>25</span><em>°C</em></p>
            <p class="win"><span title="南风">3级</span></p></li>
        </ul>
      </div></body></html>`;
    expect(
      parseDailyForecast(html, {
        areaName: '广东省佛山市高明区',
        sourceLocationId: '101280804',
        sourceUrl: 'https://www.weather.com.cn/weather1d/101280804.shtml',
      }),
    ).toMatchObject({
      dayWeather: '中雨',
      nightWeather: '雷阵雨',
      highC: '31',
      lowC: '25',
      dayWind: '东南风 <3级',
      nightWind: '南风 3级',
      publishedAt: '2026-08-26 08:00',
      sourceProvider: 'china-weather',
      sourceLocationId: '101280804',
      forecastLocalDate: '2026-08-26',
      timeZone: 'Asia/Shanghai',
    });
  });
});

describe('official warning-list fetching', () => {
  const row = ['广东省广州市南沙区', 'a.html', '113.5', '22.7', 'id-1', 'ref-1', '南沙区发布雷雨大风黄色预警信号'];
  const body = `var alarminfo=${JSON.stringify({ count: '1', data: [row] })};`;
  const ok = () => new Response(body);
  const urlOf = (call: unknown[]): string => String(call[0]);

  afterEach(() => vi.useRealTimers());

  it('asks the compact list first and leaves the map list alone when it answers', async () => {
    const fetchHttp = vi.fn(async () => ok());
    const onSourceResult = vi.fn();
    await expect(fetchOfficialAlertList({ fetchHttp, onSourceResult })).resolves.toHaveLength(1);
    expect(fetchHttp).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchHttp.mock.calls[0])).toContain('grepalarm_cn.php');
    expect(onSourceResult).toHaveBeenCalledOnce();
    expect(onSourceResult).toHaveBeenCalledWith('china-weather-primary', expect.any(String), null);
  });

  it('retries a timeout once after a pause and records only the final outcome', async () => {
    vi.useFakeTimers();
    const fetchHttp = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
      .mockResolvedValueOnce(ok());
    const onSourceResult = vi.fn();
    const pending = fetchOfficialAlertList({ fetchHttp, onSourceResult });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toHaveLength(1);
    expect(fetchHttp).toHaveBeenCalledTimes(2);
    expect(onSourceResult.mock.calls).toEqual([['china-weather-primary', expect.any(String), null]]);
  });

  it('retries an HTTP 5xx once, then moves to the map list and records the primary failure', async () => {
    vi.useFakeTimers();
    const fetchHttp = vi.fn<typeof fetch>(async (url) =>
      String(url).includes('grepalarm_cn') ? new Response('', { status: 503 }) : ok(),
    );
    const onSourceResult = vi.fn();
    const pending = fetchOfficialAlertList({ fetchHttp, onSourceResult });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toHaveLength(1);
    expect(fetchHttp.mock.calls.map(urlOf).map((u) => (u.includes('grepalarm_cn') ? 'compact' : 'map'))).toEqual([
      'compact',
      'compact',
      'map',
    ]);
    expect(onSourceResult.mock.calls.map(([source, , error]) => [source, error === null])).toEqual([
      ['china-weather-primary', false],
      ['china-weather-fallback', true],
    ]);
  });

  it('does not retry a 4xx answer', async () => {
    const fetchHttp = vi.fn<typeof fetch>(async () => new Response('', { status: 404 }));
    await expect(fetchOfficialAlertList({ fetchHttp })).rejects.toThrow('HTTP 404');
    expect(fetchHttp).toHaveBeenCalledTimes(2);
  });

  it('does not refetch when the body fails to parse', async () => {
    const fetchHttp = vi.fn<typeof fetch>(async () => new Response('not json'));
    await expect(fetchOfficialAlertList({ fetchHttp })).rejects.toThrow();
    expect(fetchHttp).toHaveBeenCalledTimes(2);
  });

  it('ends on shutdown without recording a source failure or trying the other list', async () => {
    const controller = new AbortController();
    const fetchHttp = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
        }),
    );
    const onSourceResult = vi.fn();
    const pending = fetchOfficialAlertList({ fetchHttp, onSourceResult, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(fetchHttp).toHaveBeenCalledTimes(1);
    expect(onSourceResult).not.toHaveBeenCalled();
  });
});
