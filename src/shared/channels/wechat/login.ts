import { DEFAULT_BASE_URL, IlinkApi, type FetchLike } from './protocol.js';

const BOT_TYPE = '3';
const QR_POLL_TIMEOUT_MS = 35_000;
const MAX_QR_CODES = 3;
const DEFAULT_LOGIN_TIMEOUT_MS = 480_000;

type QrStatus =
  | 'wait'
  | 'scaned'
  | 'confirmed'
  | 'expired'
  | 'scaned_but_redirect'
  | 'need_verifycode'
  | 'verify_code_blocked'
  | 'binded_redirect';

interface QrStatusResponse {
  status: QrStatus;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

export interface QrLoginResult {
  botToken: string;
  accountId: string;
  baseUrl?: string;
  userId?: string;
}

export interface QrLoginOptions {
  onQRCode(url: string): void;
  readVerifyCode(prompt: string): Promise<string>;
  onStatus?(status: QrStatus): void;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

async function fetchQrCode(api: IlinkApi): Promise<{ qrcode: string; url: string }> {
  const raw = await api.post(
    `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`,
    { local_token_list: [] },
    { label: 'fetchQRCode', timeoutMs: 15_000, baseUrl: DEFAULT_BASE_URL },
  );
  const parsed = JSON.parse(raw) as { qrcode?: string; qrcode_img_content?: string };
  if (!parsed.qrcode || !parsed.qrcode_img_content) throw new Error('WeChat returned no QR code');
  return { qrcode: parsed.qrcode, url: parsed.qrcode_img_content };
}

async function pollStatus(api: IlinkApi, baseUrl: string, qrcode: string, verifyCode?: string) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  try {
    const raw = await api.get(endpoint, { label: 'pollQRStatus', timeoutMs: QR_POLL_TIMEOUT_MS, baseUrl });
    return JSON.parse(raw) as QrStatusResponse;
  } catch {
    return { status: 'wait' } as QrStatusResponse;
  }
}

export async function loginWithQr(opts: QrLoginOptions): Promise<QrLoginResult> {
  const api = new IlinkApi({ fetchImpl: opts.fetchImpl });
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  let qr = await fetchQrCode(api);
  let codesShown = 1;
  let pollBaseUrl = DEFAULT_BASE_URL;
  let verifyCode: string | undefined;
  opts.onQRCode(qr.url);

  const refresh = async (why: string) => {
    codesShown += 1;
    if (codesShown > MAX_QR_CODES) throw new Error(`WeChat login stopped: ${why} ${MAX_QR_CODES} times`);
    qr = await fetchQrCode(api);
    pollBaseUrl = DEFAULT_BASE_URL;
    verifyCode = undefined;
    opts.onQRCode(qr.url);
  };

  while (Date.now() < deadline) {
    const resp = await pollStatus(api, pollBaseUrl, qr.qrcode, verifyCode);
    opts.onStatus?.(resp.status);
    switch (resp.status) {
      case 'wait':
        break;
      case 'scaned':
        verifyCode = undefined;
        break;
      case 'need_verifycode':
        verifyCode = await opts.readVerifyCode(
          verifyCode
            ? 'The number did not match. Enter the number shown in WeChat: '
            : 'Enter the number shown in WeChat: ',
        );
        continue;
      case 'verify_code_blocked':
        await refresh('the verification number was refused');
        break;
      case 'expired':
        await refresh('the QR code expired');
        break;
      case 'scaned_but_redirect':
        if (resp.redirect_host) pollBaseUrl = `https://${resp.redirect_host}`;
        break;
      case 'binded_redirect':
        throw new Error('WeChat reports this bot is already bound to a client; no new credentials were issued');
      case 'confirmed':
        if (!resp.bot_token || !resp.ilink_bot_id) {
          throw new Error('WeChat confirmed the login without a bot token or bot id');
        }
        return {
          botToken: resp.bot_token,
          accountId: resp.ilink_bot_id,
          ...(resp.baseurl ? { baseUrl: resp.baseurl } : {}),
          ...(resp.ilink_user_id ? { userId: resp.ilink_user_id } : {}),
        };
      default:
        break;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  throw new Error('WeChat login timed out waiting for the QR scan');
}
