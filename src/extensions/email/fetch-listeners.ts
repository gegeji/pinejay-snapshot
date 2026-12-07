import type Database from 'better-sqlite3';

import { log } from '../../shared/log.js';

export interface EmailFetchCompleted {
  readonly db: Database.Database;
  readonly previousMaxId: number;
  readonly inserted: number;
}

export type EmailFetchListener = (event: EmailFetchCompleted) => void;

const listeners = new Map<string, EmailFetchListener>();

export function onEmailFetchCompleted(name: string, listener: EmailFetchListener): () => void {
  listeners.set(name, listener);
  return () => {
    if (listeners.get(name) === listener) listeners.delete(name);
  };
}

export function notifyEmailFetchCompleted(event: EmailFetchCompleted): void {
  for (const [name, listener] of listeners) {
    try {
      listener(event);
    } catch (err) {
      log.warn('email: fetch listener failed', { listener: name, err });
    }
  }
}
