import { getDb } from '../../shared/db/connection.js';
import { weatherHost } from './host.js';

export const QWEATHER_MONTH_LIMIT = 45_000;
const WARNING_AT = 40_000;
const DAILY_LIMIT = 1_000;

export interface QWeatherBudget {
  account: string;
  month: string;
  initialUsage: number;
}

export function reserveQWeatherRequest(config: QWeatherBudget, operation: string, now = new Date()): void {
  const month = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
  }).format(now);
  if (
    !config.account ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(config.month) ||
    config.month > month ||
    !Number.isSafeInteger(config.initialUsage) ||
    config.initialUsage < 0
  )
    throw new Error('QWeather requires a confirmed current-month usage baseline');
  const db = getDb();
  const initialUsage = config.month === month ? config.initialUsage : 0;
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const permitted = db
    .transaction(() => {
      db.prepare('INSERT OR IGNORE INTO weather_request_daily(account,day) VALUES (?,?)').run(config.account, day);
      const daily = db
        .prepare('SELECT used,stopped FROM weather_request_daily WHERE account=? AND day=?')
        .get(config.account, day) as { used: number; stopped: number };
      if (daily.used >= DAILY_LIMIT) {
        if (!daily.stopped) {
          weatherHost().recordEvent({
            severity: 'warn',
            summary: '和风天气当日请求过多，已暂停至次日',
            detail: {
              kind: 'weather.budget-exhausted',
              account: config.account,
              month: day,
              used: daily.used,
              limit: DAILY_LIMIT,
              operation,
              error: 'Daily request budget exhausted',
            },
          });
          db.prepare('UPDATE weather_request_daily SET stopped=1 WHERE account=? AND day=?').run(config.account, day);
        }
        return false;
      }
      db.prepare('INSERT OR IGNORE INTO weather_request_budgets(account,month,used) VALUES (?,?,?)').run(
        config.account,
        month,
        initialUsage,
      );
      db.prepare('UPDATE weather_request_budgets SET used=MAX(used,?) WHERE account=? AND month=?').run(
        initialUsage,
        config.account,
        month,
      );
      const row = db
        .prepare('SELECT used,warned,stopped FROM weather_request_budgets WHERE account=? AND month=?')
        .get(config.account, month) as { used: number; warned: number; stopped: number };
      const allowed = row.used < QWEATHER_MONTH_LIMIT;
      if (allowed)
        db.prepare('UPDATE weather_request_daily SET used=used+1 WHERE account=? AND day=?').run(config.account, day);
      const used = row.used + (allowed ? 1 : 0);
      db.prepare('UPDATE weather_request_budgets SET used=? WHERE account=? AND month=?').run(
        used,
        config.account,
        month,
      );
      const kind = !allowed ? 'weather.budget-exhausted' : used >= WARNING_AT ? 'weather.budget-warning' : null;
      if (kind && !(allowed ? row.warned : row.stopped)) {
        weatherHost().recordEvent({
          severity: 'warn',
          summary: allowed ? '和风天气月用量接近上限' : '和风天气已停止请求，避免超出免费额度',
          detail: {
            kind,
            account: config.account,
            month,
            used,
            limit: QWEATHER_MONTH_LIMIT,
            operation,
            error: allowed ? '' : 'Monthly request budget exhausted',
          },
        });
        db.prepare(
          `UPDATE weather_request_budgets SET ${allowed ? 'warned' : 'stopped'}=1 WHERE account=? AND month=?`,
        ).run(config.account, month);
      }
      return allowed;
    })
    .immediate();
  if (!permitted) throw new Error('QWeather request budget exhausted');
}
