import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface AccessTokenRecord {
  id: string;
  label: string;
  sha256: string;
  createdAt: string;
  revokedAt: string | null;
}

interface AccessTokenFile {
  version: 1;
  tokens: AccessTokenRecord[];
}

export type AccessTokenSummary = Omit<AccessTokenRecord, 'sha256'>;

const TOKEN_PREFIX = 'nwa_';
const TOKEN_PATTERN = /^nwa_[A-Za-z0-9_-]{43}$/;

export function accessTokenFile(workStoreFile: string): string {
  return path.join(path.dirname(workStoreFile), 'work-authority-tokens.json');
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function readTokens(file: string): AccessTokenFile {
  if (!fs.existsSync(file)) return { version: 1, tokens: [] };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AccessTokenFile>;
  if (parsed.version !== 1 || !Array.isArray(parsed.tokens)) throw new Error(`Unsupported access token file: ${file}`);
  return parsed as AccessTokenFile;
}

function writeTokens(file: string, data: AccessTokenFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

function summary({ sha256: _sha256, ...rest }: AccessTokenRecord): AccessTokenSummary {
  return rest;
}

export function issueAccessToken(file: string, label: string): { token: string; record: AccessTokenSummary } {
  if (typeof label !== 'string' || !label.trim()) throw new Error('label is required');
  const data = readTokens(file);
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const record: AccessTokenRecord = {
    id: randomBytes(4).toString('hex'),
    label: label.trim(),
    sha256: digest(token),
    createdAt: new Date().toISOString(),
    revokedAt: null,
  };
  data.tokens.push(record);
  writeTokens(file, data);
  return { token, record: summary(record) };
}

export function listAccessTokens(file: string): AccessTokenSummary[] {
  return readTokens(file).tokens.map(summary);
}

export function revokeAccessToken(file: string, id: string): AccessTokenSummary {
  const data = readTokens(file);
  const record = data.tokens.find((token) => token.id === id);
  if (!record) throw new Error(`Unknown access token: ${id}`);
  record.revokedAt ??= new Date().toISOString();
  writeTokens(file, data);
  return summary(record);
}

export function createAccessTokenVerifier(file: string): (token: string | undefined) => { id: string } | null {
  let loadedFrom = '';
  let active: Array<{ id: string; sha256: Buffer }> = [];
  return (token) => {
    let stamp = 'missing';
    try {
      const stat = fs.statSync(file);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {}
    if (stamp !== loadedFrom) {
      active =
        stamp === 'missing'
          ? []
          : readTokens(file)
              .tokens.filter((record) => !record.revokedAt)
              .map((record) => ({ id: record.id, sha256: Buffer.from(record.sha256, 'hex') }));
      loadedFrom = stamp;
    }
    if (!token || !TOKEN_PATTERN.test(token)) return null;
    const presented = Buffer.from(digest(token), 'hex');
    let match: { id: string } | null = null;
    for (const record of active)
      if (record.sha256.length === presented.length && timingSafeEqual(record.sha256, presented))
        match = { id: record.id };
    return match;
  };
}
