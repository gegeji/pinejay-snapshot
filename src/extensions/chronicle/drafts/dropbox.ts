import { DraftSourceFormatError } from './purewriter-sync.js';

const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;

export class DraftSourceAuthError extends Error {
  override readonly name = 'DraftSourceAuthError';
}

export interface DropboxEntry {
  path: string;
  name: string;
  folder: string;
  contentHash: string;
  serverModified: string;
}

export interface DropboxSource {
  list(): Promise<DropboxEntry[]>;
  download(path: string): Promise<Uint8Array>;
}

export interface DropboxCredentials {
  appKey: string;
  appSecret: string;
  refreshToken: string;
  root: string;
}

type Fetch = typeof fetch;

export function createDropboxSource(credentials: DropboxCredentials, fetchImpl: Fetch = fetch): DropboxSource {
  let token: { value: string; expiresAt: number } | null = null;

  const accessToken = async (): Promise<string> => {
    if (token && token.expiresAt > Date.now() + 60_000) return token.value;
    const res = await fetchImpl('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${credentials.appKey}:${credentials.appSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken }),
    });
    if (res.status === 400 || res.status === 401)
      throw new DraftSourceAuthError(`token refresh refused (${res.status})`);
    if (!res.ok) throw new Error(`token refresh failed (${res.status})`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return token.value;
  };

  const rpc = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await fetchImpl(`https://api.dropboxapi.com/2/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await accessToken()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      token = null;
      throw new DraftSourceAuthError(`request refused (${res.status})`);
    }
    if (!res.ok) throw new Error(`${path} failed (${res.status})`);
    return (await res.json()) as T;
  };

  const root = credentials.root.replace(/\/+$/, '');

  return {
    async list() {
      interface Page {
        entries: Array<{
          '.tag': string;
          name: string;
          path_display?: string;
          content_hash?: string;
          server_modified?: string;
        }>;
        cursor: string;
        has_more: boolean;
      }
      let page = await rpc<Page>('files/list_folder', { path: root, recursive: true });
      const entries = [...page.entries];
      while (page.has_more) {
        page = await rpc<Page>('files/list_folder/continue', { cursor: page.cursor });
        entries.push(...page.entries);
      }
      return entries.flatMap((entry) => {
        if (entry['.tag'] !== 'file' || !entry.path_display) return [];
        const path = entry.path_display.slice(root.length).replace(/^\/+/, '');
        const parts = path.split('/');
        if (parts.length !== 2) return [];
        return [
          {
            path,
            name: entry.name,
            folder: parts[0]!,
            contentHash: entry.content_hash ?? '',
            serverModified: entry.server_modified ?? '',
          },
        ];
      });
    },
    async download(path) {
      const res = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await accessToken()}`,
          'dropbox-api-arg': JSON.stringify({ path: `${root}/${path}` }).replace(
            /[\u007f-￿]/g,
            (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
          ),
        },
      });
      if (res.status === 401) {
        token = null;
        throw new DraftSourceAuthError(`download refused (${res.status})`);
      }
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > MAX_DOWNLOAD_BYTES) throw new DraftSourceFormatError(`${path} is too large`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > MAX_DOWNLOAD_BYTES) throw new DraftSourceFormatError(`${path} is too large`);
      return bytes;
    },
  };
}
