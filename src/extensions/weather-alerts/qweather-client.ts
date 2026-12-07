import { instrumentedFetchJson } from '../../shared/util/instrumented-fetch.js';
import fs from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';
import { reserveQWeatherRequest, type QWeatherBudget } from './qweather-budget.js';

export const QWEATHER_ENV_KEYS = [
  'QWEATHER_API_HOST',
  'QWEATHER_KEY_ID',
  'QWEATHER_DEVELOPER_ID',
  'QWEATHER_PROJECT_ID',
  'QWEATHER_PRIVATE_KEY_PATH',
  'QWEATHER_BUDGET_ACCOUNT',
  'QWEATHER_BUDGET_MONTH',
  'QWEATHER_INITIAL_USAGE',
];
let configuredEnv: Record<string, string | undefined> = {};

export function configureQWeatherRuntime(env: Record<string, string | undefined>): void {
  configuredEnv = Object.fromEntries(QWEATHER_ENV_KEYS.map((key) => [key, env[key]]));
}

export interface QWeatherConfig {
  host: string;
  keyId: string;
  developerId: string;
  projectId: string;
  privateKeyPath: string;
  budget: QWeatherBudget;
}

export function readQWeatherConfig(): QWeatherConfig | null {
  const value = (key: string) => configuredEnv[key] ?? '';
  if (!QWEATHER_ENV_KEYS.some((key) => value(key))) return null;
  if (QWEATHER_ENV_KEYS.some((key) => !value(key))) throw new Error('QWeather configuration is incomplete');
  const host = value('QWEATHER_API_HOST');
  if (!/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.qweatherapi\.com$/.test(host)) throw new Error('Invalid QWeather API host');
  return {
    host,
    keyId: value('QWEATHER_KEY_ID'),
    developerId: value('QWEATHER_DEVELOPER_ID'),
    projectId: value('QWEATHER_PROJECT_ID'),
    privateKeyPath: value('QWEATHER_PRIVATE_KEY_PATH'),
    budget: {
      account: value('QWEATHER_BUDGET_ACCOUNT'),
      month: value('QWEATHER_BUDGET_MONTH'),
      initialUsage: Number(value('QWEATHER_INITIAL_USAGE')),
    },
  };
}

export function qweatherToken(config: QWeatherConfig, now = Date.now()): string {
  const key = createPrivateKey(fs.readFileSync(config.privateKeyPath));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('QWeather requires an Ed25519 private key');
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(now / 1000) - 30;
  const payload = `${encode({ alg: 'EdDSA', kid: config.keyId })}.${encode({ iss: config.developerId, sub: config.projectId, iat, exp: iat + 900 })}`;
  return `${payload}.${sign(null, Buffer.from(payload), key).toString('base64url')}`;
}

const COORDINATE = String.raw`-?\d+(?:\.\d+)?\/-?\d+(?:\.\d+)?`;
export const QWEATHER_ENDPOINTS: readonly RegExp[] = [
  new RegExp(String.raw`^\/weather\/v1\/daily\/${COORDINATE}\?days=3&lang=zh$`),
  new RegExp(String.raw`^\/weather\/v1\/hourly\/${COORDINATE}\?hours=96&lang=zh$`),
  new RegExp(String.raw`^\/weatheralert\/v1\/current\/${COORDINATE}\?lang=zh$`),
];

export async function requestQWeather(
  config: QWeatherConfig,
  endpoint: string,
  fetchHttp: typeof fetch = fetch,
  now = new Date(),
): Promise<unknown> {
  if (
    !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.qweatherapi\.com$/.test(config.host) ||
    !QWEATHER_ENDPOINTS.some((pattern) => pattern.test(endpoint))
  )
    throw new Error('Invalid QWeather request destination');
  const token = qweatherToken(config, now.getTime());
  reserveQWeatherRequest(config.budget, endpoint, now);
  return instrumentedFetchJson(`https://${config.host}${endpoint}`, {
    source: endpoint.startsWith('/weatheralert/')
      ? 'qweather-alert'
      : endpoint.includes('/daily/')
        ? 'qweather-daily'
        : 'qweather-hourly',
    label: 'QWeather',
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    timeoutMs: 8_000,
    events: false,
    fetchImpl: fetchHttp,
  });
}
