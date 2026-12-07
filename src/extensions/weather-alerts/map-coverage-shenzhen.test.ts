import { describe, expect, it } from 'vitest';
import records from './__fixtures__/shenzhen-20261002.json' with { type: 'json' };
import {
  coversWeatherPlace,
  hasAreaWideScope,
  warningCoversRegisteredArea,
  registeredAreaWarningCoverage,
} from './map-coverage.js';
import type { NormalizedWeatherAlert } from './types.js';

const alerts = records as unknown as Record<string, NormalizedWeatherAlert>;
const pingshan = '广东省深圳市坪山区';
const place = (district: string, name: string) => ({
  id: name,
  name,
  district,
  fullName: `广东省深圳市${district}${name}`,
  latitude: 22.7,
  longitude: 114.3,
  source: 'fixture',
});

describe('Shenzhen official scopes observed on 2026-10-02', () => {
  it('retains whole-area street suffixes without treating partial-area phrases as whole', () => {
    const a = { ...alerts['104'], content: '深圳市气象台发布全市各镇雷电黄色预警信号。' };
    expect(hasAreaWideScope(a)).toBe(true);
    expect(registeredAreaWarningCoverage(a, pingshan)).toBe('full');
    const district = { ...a, areaName: pingshan, content: '发布全区各街道雷电黄色预警信号。' };
    expect(hasAreaWideScope(district)).toBe(true);
    expect(coversWeatherPlace(district, place('坪山区', '碧岭街道'))).toBe('covered');
    expect(hasAreaWideScope({ ...a, content: '发布全市部分地区雷电黄色预警信号。' })).toBe(false);
    expect(hasAreaWideScope({ ...district, content: '发布全区部分街道雷电黄色预警信号。' })).toBe(false);
  });
  it('distinguishes a whole district in parentheses from named streets in a sibling district', () => {
    const a = { ...alerts['104'], content: '发布坪山区（全区各街道）和龙岗区（坂田街道）雷电黄色预警信号。' };
    expect(registeredAreaWarningCoverage(a, pingshan)).toBe('full');
    expect(registeredAreaWarningCoverage(a, '广东省深圳市龙岗区')).toBe('partial');
    expect(coversWeatherPlace(a, place('坪山区', '碧岭街道'))).toBe('covered');
    expect(coversWeatherPlace(a, place('龙岗区', '园山街道'))).toBe('excluded');
  });
  it('includes Pingshan when a signal expands to its explicitly named district', () => {
    expect(warningCoversRegisteredArea(alerts['32'], pingshan)).toBe(true);
    expect(registeredAreaWarningCoverage(alerts['32'], pingshan)).toBe('full');
    expect(coversWeatherPlace(alerts['32'], place('坪山区', '坑梓街道'))).toBe('covered');
    expect(coversWeatherPlace(alerts['32'], place('龙岗区', '坂田街道'))).toBe('excluded');
  });
  it('binds expansion to the current warning type, not another warning in the same bulletin', () => {
    expect(hasAreaWideScope(alerts['104'])).toBe(true);
    expect(registeredAreaWarningCoverage(alerts['104'], pingshan)).toBe('full');
    const rain = { ...alerts['104'], type: '暴雨' };
    expect(hasAreaWideScope(rain)).toBe(false);
    expect(warningCoversRegisteredArea(rain, pingshan)).toBe(false);
    expect(coversWeatherPlace(rain, place('龙岗区', '园山街道'))).toBe('covered');
    expect(coversWeatherPlace(rain, place('龙岗区', '坂田街道'))).toBe('excluded');
  });
  it('resolves the actual prior area list but retains its limited streets', () => {
    expect(registeredAreaWarningCoverage(alerts['111'], pingshan)).toBe('partial');
    expect(warningCoversRegisteredArea(alerts['111'], pingshan)).toBe(true);
    expect(coversWeatherPlace(alerts['111'], place('坪山区', '坑梓街道'))).toBe('covered');
    expect(coversWeatherPlace(alerts['111'], place('坪山区', '碧岭街道'))).toBe('excluded');
    expect(coversWeatherPlace(alerts['111'], place('大鹏新区', '南澳街道'))).toBe('excluded');
    expect(coversWeatherPlace(alerts['111'], place('大鹏新区', '大鹏街道'))).toBe('covered');
  });
  it('keeps the 16:46 Longhua orange warning outside Pingshan', () => {
    expect(warningCoversRegisteredArea(alerts['98'], pingshan)).toBe(false);
    expect(coversWeatherPlace(alerts['98'], place('龙华区', '观澜街道'))).toBe('covered');
    expect(coversWeatherPlace(alerts['98'], place('龙华区', '民治街道'))).toBe('excluded');
    expect(warningCoversRegisteredArea(alerts['96'], pingshan)).toBe(false);
  });
  it('does not resolve an antecedent across a sentence boundary or from advice', () => {
    const a = {
      ...alerts['111'],
      content: '坪山区已出现暴雨。深圳市气象台在上述区域发布暴雨橙色预警信号。提醒坪山区做好准备。',
    };
    expect(registeredAreaWarningCoverage(a, pingshan)).toBe('unknown');
  });
  it('does not apply a different hazard or level upgrade to this signal', () => {
    const a = {
      ...alerts['111'],
      content: '将龙华区暴雨黄色预警信号升级为橙色，同时将坪山区雷电黄色预警信号扩展至全市。',
    };
    expect(warningCoversRegisteredArea(a, pingshan)).toBe(false);
    expect(hasAreaWideScope(a)).toBe(false);
    const yellow = { ...a, level: '黄色' };
    expect(warningCoversRegisteredArea(yellow, '广东省深圳市龙华区')).toBe(false);
  });
  it('uses the explicit ancestor issuer when the point fallback stores the subscribed district', () => {
    const point = (id: string): NormalizedWeatherAlert => ({
      ...alerts[id],
      sourceProvider: 'qweather',
      areaName: pingshan,
      headline: `深圳市气象台发布${alerts[id].type}${alerts[id].level}预警`,
    });
    expect(registeredAreaWarningCoverage(point('96'), pingshan)).toBe('excluded');
    expect(registeredAreaWarningCoverage(point('111'), pingshan)).toBe('partial');
    expect(registeredAreaWarningCoverage(point('104'), pingshan)).toBe('full');
    expect(coversWeatherPlace(point('111'), place('坪山区', '碧岭街道'))).toBe('excluded');
    expect(point('111').areaName).toBe(pingshan);
  });
  it('keeps the current red area separate from a different orange upgrade in the same bulletin', () => {
    const a = {
      ...alerts['111'],
      areaName: '广东省惠州市',
      level: '红色',
      content:
        '惠州市气象台将惠城区桥西街道、龙丰街道暴雨黄色预警信号升级为橙色，大亚湾区霞涌街道暴雨红色预警信号继续生效，大亚湾区澳头街道、西区街道暴雨橙色预警信号继续生效。',
    };
    const huizhou = (name: string) => ({ ...place('大亚湾区', name), fullName: `广东省惠州市大亚湾区${name}` });
    expect(coversWeatherPlace(a, huizhou('霞涌街道'))).toBe('covered');
    expect(coversWeatherPlace(a, huizhou('澳头街道'))).toBe('excluded');
  });
});
