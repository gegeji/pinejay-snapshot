import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { SpeechTurn } from './turns.js';

export type TtsTier = 'standard' | 'expressive';

export interface TtsCacheIdentity {
  tier: TtsTier;
  model: string;
  voice: string;
  languageCode: string;
  style: string | null;
  text: string;
  turns: SpeechTurn[] | null;
}

export interface TtsDeliveryRecord {
  channelType: string;
  platformId: string;
  threadId: string | null;
  agentGroupId: string | null;
  sessionId: string | null;
  messageId: string | null;
}

export interface TtsCacheMetadata extends TtsCacheIdentity {
  key: string;
  createdAt: string;
  deliveries: Array<TtsDeliveryRecord & { at: string }>;
  files: { telegram_voice: string };
}

const AUDIO_FILE = 'telegram.ogg';
const MAX_DELIVERY_RECORDS = 20;
const METADATA_FILE = 'metadata.json';

export function cacheKey(identity: TtsCacheIdentity): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ format: 'google-ogg-opus-v1', ...identity }))
    .digest('hex')
    .slice(0, 32);
}

export class TtsAudioCache {
  constructor(
    private readonly root: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private dir(key: string): string {
    return path.join(this.root, 'audio', key);
  }

  read(key: string): Buffer | null {
    try {
      return fs.readFileSync(path.join(this.dir(key), AUDIO_FILE));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  write(key: string, audio: Buffer, identity: TtsCacheIdentity): void {
    const dir = this.dir(key);
    fs.mkdirSync(dir, { recursive: true });
    const temp = path.join(dir, `${AUDIO_FILE}.${process.pid}.tmp`);
    fs.writeFileSync(temp, audio);
    fs.renameSync(temp, path.join(dir, AUDIO_FILE));
    const metadata: TtsCacheMetadata = {
      ...identity,
      key,
      createdAt: this.now().toISOString(),
      deliveries: [],
      files: { telegram_voice: AUDIO_FILE },
    };
    this.writeMetadata(key, metadata);
  }

  metadata(key: string): TtsCacheMetadata | null {
    if (!/^[0-9a-f]{8,64}$/.test(key)) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir(key), METADATA_FILE), 'utf8')) as TtsCacheMetadata;
    } catch {
      return null;
    }
  }

  recordDelivery(key: string, delivery: TtsDeliveryRecord): void {
    const metadata = this.metadata(key);
    if (!metadata) return;
    const sameRoute = (d: TtsDeliveryRecord): boolean =>
      d.channelType === delivery.channelType &&
      d.platformId === delivery.platformId &&
      d.threadId === delivery.threadId;
    const others = (metadata.deliveries ?? []).filter((d) => !sameRoute(d));
    metadata.deliveries = [...others, { ...delivery, at: this.now().toISOString() }].slice(-MAX_DELIVERY_RECORDS);
    this.writeMetadata(key, metadata);
  }

  private writeMetadata(key: string, metadata: TtsCacheMetadata): void {
    const target = path.join(this.dir(key), METADATA_FILE);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(metadata, null, 2)}\n`);
    fs.renameSync(temp, target);
  }
}
