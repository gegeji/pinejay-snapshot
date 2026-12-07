import { describe, expect, it } from 'vitest';
import { coversWeatherPlace, hasAreaWideScope, warningCoversRegisteredArea } from './map-coverage.js';
import type { NormalizedWeatherAlert } from './types.js';
const alert = (
  areaName: string,
  content: string,
  signal: { type: string; level: string } = { type: '雷电', level: '黄色' },
): NormalizedWeatherAlert => ({
  areaName,
  content,
  headline: signal.type + signal.level + '预警',
  file: 'a',
  identifier: 'a',
  reference: 'a',
  type: signal.type,
  level: signal.level,
  issuedAt: null,
  expiresAt: null,
  detailAvailable: true,
  sourceUrl: 'https://www.weather.com.cn/alarm/a',
});
const gaomingTown = (name: string) => ({
  id: name,
  name,
  fullName: '广东省佛山市高明区' + name,
  city: '佛山市',
  district: '高明区',
  latitude: 22.9,
  longitude: 112.9,
  source: 'fixture',
});
const GAOMING_OWN_NAME =
  '【高明区雷雨大风黄色预警信号】目前我区正受雷雨云团影响，预计未来1到2小时我区有强雷雨，伴有短时强降水和8级左右阵风。' +
  '高明区气象台于2026年9月21日8时10分发布高明区雷雨大风黄色预警信号。区应急局、区气象局特别提醒：请注意防御雷暴、' +
  '局地大风等强对流天气及其引发的次生灾害。（预警信息来源：国家预警信息发布中心）';
const town = (name: string) => ({
  id: name,
  name,
  fullName: '广东省佛山市南海区' + name,
  city: '佛山市',
  district: '南海区',
  latitude: 23,
  longitude: 113,
  source: 'fixture',
});
describe('official weather coverage', () => {
  it('recognizes a city-wide Shenzhen warning as local to Pingshan', () => {
    expect(
      warningCoversRegisteredArea(
        alert('广东省深圳市', '深圳市气象台发布全市雷电黄色预警信号。'),
        '广东省深圳市坪山区',
      ),
    ).toBe(true);
  });
  it('does not spread a named-town warning to unrelated towns', () => {
    const a = alert('广东省佛山市南海区', '发布桂城、丹灶、狮山、大沥、里水暴雨黄色预警信号。', {
      type: '暴雨',
      level: '黄色',
    });
    expect(coversWeatherPlace(a, town('丹灶镇'))).toBe('covered');
    expect(coversWeatherPlace(a, town('西樵镇'))).toBe('excluded');
  });
  it('does not read forecast direction or safety advice as affected-town evidence', () => {
    const a = alert('广东省佛山市南海区', '预计西南部有雨。发布桂城、丹灶暴雨黄色预警信号。提醒西樵镇做好准备。', {
      type: '暴雨',
      level: '黄色',
    });
    expect(coversWeatherPlace(a, town('西樵镇'))).toBe('excluded');
  });
  it('keeps a headline without a coverage clause unknown', () => {
    expect(coversWeatherPlace(alert('广东省佛山市南海区', '预计未来有雨。'), town('西樵镇'))).toBe('unknown');
  });
  it('does not call a partial city warning local to every district', () => {
    expect(
      warningCoversRegisteredArea(alert('广东省深圳市', '发布福田区、南山区雷电黄色预警信号。'), '广东省深圳市坪山区'),
    ).toBe(false);
  });
  it('reads a district warning that repeats its own name as covering the whole district', () => {
    const a = alert('广东省佛山市高明区', GAOMING_OWN_NAME, { type: '雷雨大风', level: '黄色' });
    expect(hasAreaWideScope(a)).toBe(true);
    expect(warningCoversRegisteredArea(a, '广东省佛山市高明区')).toBe(true);
  });
  it('still limits a district warning that lists its own towns after the district name', () => {
    const rain = { type: '雷雨大风', level: '黄色' };
    const a = alert('广东省佛山市高明区', '高明区气象台发布高明区明城镇、更合镇雷雨大风黄色预警信号。', rain);
    expect(hasAreaWideScope(a)).toBe(false);
    expect(coversWeatherPlace(a, gaomingTown('明城镇'))).toBe('covered');
    expect(coversWeatherPlace(a, gaomingTown('杨和镇'))).toBe('excluded');
  });
  it('does not read a single sub-area after the issuing area name as the whole area', () => {
    const rain = { type: '暴雨', level: '黄色' };
    const city = alert('广东省佛山市', '佛山市气象台发布佛山市禅城区暴雨黄色预警信号。', rain);
    expect(hasAreaWideScope(city)).toBe(false);
    expect(warningCoversRegisteredArea(city, '广东省佛山市高明区')).toBe(false);
    const district = alert('广东省佛山市南海区', '南海区气象台发布南海区桂城暴雨黄色预警信号。', rain);
    expect(hasAreaWideScope(district)).toBe(false);
    expect(coversWeatherPlace(district, town('西樵镇'))).toBe('unknown');
    const province = alert('广东省', '广东省气象台发布广东省韶关市暴雨黄色预警信号。', rain);
    expect(hasAreaWideScope(province)).toBe(false);
  });
  it('keeps an own-name upgrade area-wide although the clause quotes the level being replaced', () => {
    const a = alert(
      '广东省佛山市高明区',
      '高明区气象台于2026年9月21日9时30分将高明区雷雨大风黄色预警信号升级为雷雨大风橙色预警信号。',
      { type: '雷雨大风', level: '橙色' },
    );
    expect(hasAreaWideScope(a)).toBe(true);
    expect(warningCoversRegisteredArea(a, '广东省佛山市高明区')).toBe(true);
  });
  it('reads an own-name scope through the quotation marks some bureaus put around the signal', () => {
    const a = alert('广东省佛山市高明区', '高明区气象台发布高明区“大雾黄色预警信号”。', {
      type: '大雾',
      level: '黄色',
    });
    expect(hasAreaWideScope(a)).toBe(true);
  });
  it('falls back to the town branch when the detail page carried no type or level', () => {
    const a = { ...alert('广东省佛山市高明区', GAOMING_OWN_NAME), type: null, level: null };
    expect(hasAreaWideScope(a)).toBe(false);
  });
});
