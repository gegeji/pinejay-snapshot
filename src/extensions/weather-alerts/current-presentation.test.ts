import { describe, expect, it } from 'vitest';
import { currentWeatherPresentation } from './assets/visuals.mjs';

const weather = (code: number) => ({ code, isDay: true });
const alert = (type: string, level = '黄色') => ({ type, level });
const present = (code: number, alerts: ReturnType<typeof alert>[], partial = false) =>
  currentWeatherPresentation({
    weather: weather(code),
    alerts,
    provider: 'china-weather',
    partial,
  });

describe('current weather and applicable warning presentation', () => {
  it.each([
    ['坪山 2026-10-02 16:10', [alert('雷电'), alert('雷雨大风')], 'thunderstorm', '雷雨预警'],
    ['坪山 2026-10-02 20:40', [alert('暴雨', '橙色'), alert('雷电'), alert('雷雨大风')], 'heavy-rain', '暴雨预警'],
    ['高明 2026-10-02 09:08', [alert('雷雨大风'), alert('暴雨', '红色')], 'heavy-rain', '暴雨预警'],
  ])('shows the weather risk from the retained %s snapshot', (_name, alerts, kind, label) => {
    expect(present(3, alerts)).toEqual({ kind, label });
    expect(present(3, [...alerts].reverse())).toEqual({ kind, label });
  });

  it('does not rename lightning as rain, and preserves partial-area meaning', () => {
    expect(present(3, [alert('雷电')], true)).toEqual({
      kind: 'lightning',
      label: '部分地区雷电预警',
    });
  });

  it('uses only the selected warning coverage for the partial-area label', () => {
    const input = {
      weather: weather(3),
      provider: 'china-weather',
      alerts: [
        { ...alert('暴雨', '橙色'), partial: true },
        { ...alert('雷电'), partial: false },
      ],
    };
    expect(currentWeatherPresentation(input)).toEqual({
      kind: 'heavy-rain',
      label: '部分地区暴雨预警',
    });
    input.alerts[0].partial = false;
    input.alerts[1].partial = true;
    expect(currentWeatherPresentation(input)).toEqual({
      kind: 'heavy-rain',
      label: '暴雨预警',
    });
  });

  it.each([
    [95, '暴雨', '橙色', 'thunderstorm', '暴雨预警'],
    [71, '大风', '黄色', 'snow', '大风预警'],
    [65, '大雾', '黄色', 'heavy-rain', '大雾预警'],
    [66, '暴雨', '红色', 'freezing-rain', '暴雨预警'],
    [96, '雷电', '黄色', 'thunder-hail', '雷电预警'],
    [61, '暴雨', '橙色', 'heavy-rain', '暴雨预警'],
    [51, '雷雨大风', '黄色', 'thunderstorm', '雷雨预警'],
    [95, '冰雹', '黄色', 'thunder-hail', '冰雹预警'],
  ])('preserves or strengthens code %s with %s', (code, type, level, kind, label) => {
    expect(present(code, [alert(type, level)])).toEqual({ kind, label });
  });

  it('keeps non-weather hazards in badges instead of inventing weather', () => {
    expect(present(3, [alert('洪水', '红色'), alert('地质灾害', '红色'), alert('道路结冰')])).toEqual({
      kind: 'overcast',
      label: null,
    });
  });

  it('uses the warning provider for severity, including QWeather Chinese colours', () => {
    expect(
      currentWeatherPresentation({
        weather: weather(3),
        provider: 'open-meteo',
        alerts: [
          { ...alert('雷雨大风'), sourceProvider: 'qweather' },
          { ...alert('暴雨', '橙色'), sourceProvider: 'qweather' },
        ],
      }),
    ).toEqual({ kind: 'heavy-rain', label: '暴雨预警' });
    expect(
      currentWeatherPresentation({
        weather: weather(3),
        provider: 'nws',
        alerts: [alert('Thunderstorm', 'Moderate'), alert('Heavy Rain', 'Severe')],
      }),
    ).toEqual({ kind: 'heavy-rain', label: '暴雨预警' });
  });

  it('still displays applicable weather risks when the weather reading is missing', () => {
    expect(
      currentWeatherPresentation({
        alerts: [alert('暴雨', '橙色')],
        provider: 'china-weather',
      }),
    ).toEqual({ kind: 'heavy-rain', label: '暴雨预警' });
    expect(currentWeatherPresentation({ alerts: [], provider: 'china-weather' })).toEqual({
      kind: 'unknown',
      label: null,
    });
  });

  it('retains ordinary weather when no applicable weather warning exists', () => {
    expect(present(3, [])).toEqual({ kind: 'overcast', label: null });
    expect(present(95, [])).toEqual({ kind: 'thunderstorm', label: null });
  });
});
