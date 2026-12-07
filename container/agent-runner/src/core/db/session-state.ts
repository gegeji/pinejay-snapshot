import { getOutboundDb } from './connection.js';

const LEGACY_KEY = 'sdk_session_id';

export interface SavedContinuation {
  id: string;
  savedAt: string;
}

function continuationKey(providerName: string): string {
  return `continuation:${providerName.toLowerCase()}`;
}

function savedContinuationPrefix(providerName: string): string {
  return `saved-continuation:${providerName.toLowerCase()}:`;
}

function savedContinuationKey(providerName: string, id: string): string {
  return `${savedContinuationPrefix(providerName)}${id}`;
}

function transcriptHistoryKey(providerName: string, id: string): string {
  return `transcript-history:${providerName.toLowerCase()}:${id}`;
}

function skillManifestFingerprintKey(providerName: string): string {
  return `skill-manifest-fingerprint:${providerName.toLowerCase()}`;
}

function getValue(key: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT value FROM session_state WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value;
}

function setValue(key: string, value: string): void {
  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(key, value, new Date().toISOString());
}

function deleteValue(key: string): void {
  getOutboundDb().prepare('DELETE FROM session_state WHERE key = ?').run(key);
}

export function migrateLegacyContinuation(providerName: string): string | undefined {
  const legacy = getValue(LEGACY_KEY);
  const currentKey = continuationKey(providerName);
  const current = getValue(currentKey);
  if (current !== undefined) recordTranscriptHistory(providerName, current);

  if (legacy === undefined) return current;

  deleteValue(LEGACY_KEY);

  if (current !== undefined) return current;

  setValue(currentKey, legacy);
  recordTranscriptHistory(providerName, legacy);
  return legacy;
}

const LAST_CHAT_PROVIDER_KEY = 'last-chat-provider';

export function getLastChatProvider(): string | undefined {
  return getValue(LAST_CHAT_PROVIDER_KEY);
}

export function setLastChatProvider(providerName: string): void {
  setValue(LAST_CHAT_PROVIDER_KEY, providerName.toLowerCase());
}

export function listContinuationProviders(): string[] {
  const rows = getOutboundDb().prepare("SELECT key FROM session_state WHERE key LIKE 'continuation:%'").all() as Array<{
    key: string;
  }>;
  return rows.map((row) => row.key.slice('continuation:'.length));
}

export function getContinuation(providerName: string): string | undefined {
  return getValue(continuationKey(providerName));
}

export function setContinuation(providerName: string, id: string): void {
  setValue(continuationKey(providerName), id);
  recordTranscriptHistory(providerName, id);
}

export function recordTranscriptHistory(providerName: string, id: string): void {
  if (!id) return;
  getOutboundDb()
    .prepare('INSERT OR IGNORE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(transcriptHistoryKey(providerName, id), id, new Date().toISOString());
}

export function listTranscriptHistory(providerName: string): string[] {
  const prefix = `transcript-history:${providerName.toLowerCase()}:`;
  return (
    getOutboundDb()
      .prepare(
        `SELECT value FROM session_state
          WHERE substr(key, 1, ?) = ?
          ORDER BY updated_at ASC, value ASC`,
      )
      .all(prefix.length, prefix) as Array<{ value: string }>
  ).map((row) => row.value);
}

export function clearContinuation(providerName: string): void {
  deleteValue(continuationKey(providerName));
}

export function rememberContinuationForResume(
  providerName: string,
  id: string,
  savedAt = new Date().toISOString(),
): void {
  if (!id) return;
  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(savedContinuationKey(providerName, id), id, savedAt);
}

export function listSavedContinuations(providerName: string): SavedContinuation[] {
  const prefix = savedContinuationPrefix(providerName);
  return getOutboundDb()
    .prepare(
      `SELECT value AS id, updated_at AS savedAt
         FROM session_state
         WHERE substr(key, 1, ?) = ?
         ORDER BY updated_at DESC, value ASC`,
    )
    .all(prefix.length, prefix) as SavedContinuation[];
}

export function getSkillManifestFingerprint(providerName: string): string | undefined {
  return getValue(skillManifestFingerprintKey(providerName));
}

export function setSkillManifestFingerprint(providerName: string, fingerprint: string): void {
  setValue(skillManifestFingerprintKey(providerName), fingerprint);
}
