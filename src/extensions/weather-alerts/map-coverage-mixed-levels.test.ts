import { expect, it } from 'vitest';
import { coversWeatherPlace, registeredAreaWarningCoverage, weatherWarningVariants } from './map-coverage.js';
import type { NormalizedWeatherAlert } from './types.js';

const gaoming = '广东省佛山市高明区';
const nanhai = '广东省佛山市南海区';
const place = (area: string, name: string) => ({
  id: area + name,
  name,
  fullName: area + name,
  district: area.slice(6),
  latitude: 23,
  longitude: 113,
  source: 'fixture',
});
const alert = (areaName: string, level: string, content: string) =>
  ({
    areaName,
    type: '暴雨',
    level,
    content,
    detailAvailable: true,
    headline: '暴雨' + level + '预警',
    file: 'observed-20261002',
  }) as NormalizedWeatherAlert;

const gaomingContent =
  '【高明区分镇街暴雨红色预警信号】预计未来1-2小时我区更合镇降雨加强，高明区气象台2026年10月2日8时39分将更合镇暴雨黄色预警信号升级为橙色，荷城街道暴雨红色预警信号、杨和镇、明城镇暴雨橙色预警信号继续生效。';
const nanhaiContent =
  '预计未来1到2小时九江、西樵有强降水，并伴有雷电，南海区气象台2026年10月2日6时27分发布九江暴雨橙色和西樵暴雨黄色预警信号，桂城暴雨橙色预警信号继续生效，区应急管理局、区气象局提醒您：请注意防御暴雨可能引发的城镇内涝、山体滑坡等灾害。';

it('creates map-only active-level variants without retaining the replaced upgrade level', () => {
  const original = alert(gaoming, '红色', gaomingContent);
  const variants = weatherWarningVariants(original);
  expect(variants.map((a) => a.level)).toEqual(['橙色', '红色']);
  expect(variants.every((a) => a.file === original.file && a.identifier === original.identifier)).toBe(true);
  expect(variants.find((a) => a.level === '红色')).toBe(original);
  expect(original.level).toBe('红色');
  const orange = variants.find((a) => a.level === '橙色')!;
  expect(coversWeatherPlace(orange, place(gaoming, '明城镇'))).toBe('covered');
  expect(coversWeatherPlace(orange, place(gaoming, '荷城街道'))).toBe('excluded');
  expect(weatherWarningVariants(alert(nanhai, '橙色', nanhaiContent)).map((a) => a.level)).toEqual(['黄色', '橙色']);
});

it('preserves unknown levels or absent scope evidence instead of inventing variants', () => {
  const unknown = alert(gaoming, '未确认', gaomingContent);
  expect(weatherWarningVariants(unknown)).toEqual([unknown]);
  const missing = alert(gaoming, '红色', '预计局地仍有强降水。');
  expect(weatherWarningVariants(missing)).toEqual([missing]);
});

it('keeps the red Gaoming scope at Hecheng despite a shared continuation suffix', () => {
  const a = alert(gaoming, '红色', gaomingContent);
  expect(registeredAreaWarningCoverage(a, gaoming)).toBe('partial');
  expect(coversWeatherPlace(a, place(gaoming, '荷城街道'))).toBe('covered');
  for (const town of ['杨和镇', '明城镇', '更合镇'])
    expect(coversWeatherPlace(a, place(gaoming, town))).toBe('excluded');
});
it('separates the orange continuation and upgrade from the red continuation', () => {
  const a = alert(gaoming, '橙色', gaomingContent);
  for (const town of ['杨和镇', '明城镇', '更合镇'])
    expect(coversWeatherPlace(a, place(gaoming, town))).toBe('covered');
  expect(coversWeatherPlace(a, place(gaoming, '荷城街道'))).toBe('excluded');
});
it('separates Nanhai levels sharing a warning suffix', () => {
  const orange = alert(nanhai, '橙色', nanhaiContent),
    yellow = alert(nanhai, '黄色', nanhaiContent);
  for (const town of ['九江镇', '桂城街道']) expect(coversWeatherPlace(orange, place(nanhai, town))).toBe('covered');
  expect(coversWeatherPlace(orange, place(nanhai, '西樵镇'))).not.toBe('covered');
  expect(coversWeatherPlace(yellow, place(nanhai, '西樵镇'))).toBe('covered');
  for (const town of ['九江镇', '桂城街道'])
    expect(coversWeatherPlace(yellow, place(nanhai, town))).not.toBe('covered');
});
