import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

import {
  CDN_BASE_URL,
  WechatHttpError,
  WechatPermanentError,
  type CDNMedia,
  type FetchLike,
  type IlinkApi,
} from './protocol.js';

const UPLOAD_ATTEMPTS = 3;
const CDN_TIMEOUT_MS = 60_000;
export const MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
const PERMANENT_UPLOAD_STATUSES = new Set([400, 413, 415]);

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

export function buildCdnUploadUrl(uploadParam: string, filekey: string, cdnBaseUrl = CDN_BASE_URL): string {
  return `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
}

export function buildCdnDownloadUrl(encryptQueryParam: string, cdnBaseUrl = CDN_BASE_URL): string {
  return `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
}

export interface UploadedMedia {
  downloadParam: string;
  aeskey: Buffer;
  plaintextSize: number;
  ciphertextSize: number;
}

export async function uploadMedia(
  api: IlinkApi,
  params: { data: Buffer; toUserId: string; mediaType: number },
  cdnBaseUrl = CDN_BASE_URL,
): Promise<UploadedMedia> {
  const { data, toUserId, mediaType } = params;
  const aeskey = randomBytes(16);
  const filekey = randomBytes(16).toString('hex');
  const ciphertextSize = aesEcbPaddedSize(data.length);
  const resp = await api.getUploadUrl({
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize: data.length,
    rawfilemd5: createHash('md5').update(data).digest('hex'),
    filesize: ciphertextSize,
    no_need_thumb: true,
    aeskey: aeskey.toString('hex'),
  });

  const fullUrl = resp.upload_full_url?.trim();
  const uploadParam = resp.upload_param?.trim();
  if (!fullUrl && !uploadParam) {
    throw new WechatPermanentError(
      `getUploadUrl returned neither upload_full_url nor upload_param: ${JSON.stringify(resp).slice(0, 300)}`,
      'wechat-upload-url-missing',
    );
  }
  const url = fullUrl || buildCdnUploadUrl(uploadParam!, filekey, cdnBaseUrl);
  const downloadParam = await postCiphertext(api.fetch, url, encryptAesEcb(data, aeskey));
  return { downloadParam, aeskey, plaintextSize: data.length, ciphertextSize };
}

async function postCiphertext(fetchImpl: FetchLike, url: string, ciphertext: Buffer): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(ciphertext),
        signal: AbortSignal.timeout(CDN_TIMEOUT_MS),
      });
    } catch (err) {
      lastError = err;
      continue;
    }
    if (res.status >= 400 && res.status < 500) {
      const detail = res.headers.get('x-error-message') ?? (await res.text()).slice(0, 300);
      const message = `CDN upload refused with HTTP ${res.status}: ${detail}`;
      if (PERMANENT_UPLOAD_STATUSES.has(res.status)) {
        throw new WechatPermanentError(message, 'wechat-upload-rejected');
      }
      throw new WechatHttpError('CDN upload', res.status, detail);
    }
    if (res.status !== 200) {
      lastError = new WechatHttpError('CDN upload', res.status, res.headers.get('x-error-message') ?? '');
      continue;
    }
    const downloadParam = res.headers.get('x-encrypted-param');
    if (downloadParam) return downloadParam;
    lastError = new Error('CDN upload response has no x-encrypted-param header');
  }
  throw lastError instanceof Error ? lastError : new Error(`CDN upload failed after ${UPLOAD_ATTEMPTS} attempts`);
}

export function parseAesKey(input: { hex?: string; base64?: string }): Buffer {
  if (input.hex && /^[0-9a-fA-F]{32}$/.test(input.hex)) return Buffer.from(input.hex, 'hex');
  if (input.base64) {
    const decoded = Buffer.from(input.base64, 'base64');
    if (decoded.length === 16) return decoded;
    const text = decoded.toString('ascii');
    if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(text)) return Buffer.from(text, 'hex');
    throw new Error(`aes_key decodes to ${decoded.length} bytes, expected 16 raw bytes or 32 hex characters`);
  }
  throw new Error('media has no aes key');
}

async function readLimited(res: Response, limit: number): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`media is more than ${limit} bytes, above the limit`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export async function downloadMedia(
  fetchImpl: FetchLike,
  media: CDNMedia,
  key: Buffer | null,
  cdnBaseUrl = CDN_BASE_URL,
): Promise<Buffer> {
  const url =
    media.full_url?.trim() ||
    (media.encrypt_query_param ? buildCdnDownloadUrl(media.encrypt_query_param, cdnBaseUrl) : '');
  if (!url) throw new Error('media has neither full_url nor encrypt_query_param');
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(CDN_TIMEOUT_MS) });
  if (!res.ok) throw new WechatHttpError('CDN download', res.status, (await res.text()).slice(0, 300));
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_INBOUND_MEDIA_BYTES) {
    await res.body?.cancel();
    throw new Error(`media is ${declared} bytes, above the ${MAX_INBOUND_MEDIA_BYTES} byte limit`);
  }
  const body = await readLimited(res, MAX_INBOUND_MEDIA_BYTES);
  return key ? decryptAesEcb(body, key) : body;
}
