#!/usr/bin/env tsx
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertRunningUnderHostMaintenanceLease } from '../src/shared/host-runtime/maintenance-lock.js';
import { sameHostProcessIdentity } from '../src/shared/host-runtime/process-identity.js';
import { emitStatus as defaultEmitStatus } from './status.js';
import {
  parseWhatsAppAuthArgs,
  persistAndVerifyWhatsAppCredentials,
  preparePrivateWhatsAppState,
  readPersistedWhatsAppCredentials,
  removePrivatePairingCode,
  secureAndVerifyPrivateAuthTree,
  writePrivatePairingCode,
  type WhatsAppPrivateStatePaths,
  type WhatsAppStateWriteAuthority,
} from './whatsapp-auth-contract.js';

export interface WhatsAppConnectionUpdate {
  connection?: 'open' | 'close' | string;
  lastDisconnect?: { error?: unknown };
  qr?: string;
}

export interface WhatsAppAuthSocket {
  ev: {
    on(event: 'connection.update', listener: (update: WhatsAppConnectionUpdate) => void): void;
    on(event: 'creds.update', listener: () => void): void;
  };
  requestPairingCode(phone: string): Promise<string>;
  end(error?: unknown): void;
}

export interface WhatsAppAuthDependencies {
  Browsers: { macOS(name: string): unknown };
  DisconnectReason: { loggedOut: number; timedOut: number };
  logger: unknown;
  fetchLatestWaWebVersion(options: Record<string, never>): Promise<{ version?: unknown }>;
  makeCacheableSignalKeyStore(keys: unknown, logger: unknown): unknown;
  makeWASocket(options: Record<string, unknown>): WhatsAppAuthSocket;
  useMultiFileAuthState(directory: string): Promise<{
    state: { creds: { registered?: boolean }; keys: unknown };
    saveCreds: () => Promise<void>;
  }>;
}

export interface WhatsAppAuthRunOptions {
  projectRoot?: string;
  timeoutMs?: number;
  pairingDelayMs?: number;
  persistenceTimeoutMs?: number;
  emitStatus?: (type: string, fields: Record<string, string>) => void;
  authority?: WhatsAppStateWriteAuthority;
}

type BaileysModule = Omit<WhatsAppAuthDependencies, 'logger'>;

async function loadDefaultDependencies(): Promise<WhatsAppAuthDependencies> {
  const require = createRequire(import.meta.url);
  const baileys = require('@whiskeysockets/baileys') as BaileysModule;
  type PinoFactory = (options: { level: string }) => unknown;
  const pinoModule = require('pino') as
    | PinoFactory
    | {
        pino?: PinoFactory;
        default?: PinoFactory;
      };
  const createLogger = typeof pinoModule === 'function' ? pinoModule : (pinoModule.pino ?? pinoModule.default);
  if (!createLogger) throw new Error('pino does not export a logger factory');

  try {
    const { proto } = require('@whiskeysockets/baileys') as {
      proto: { DeviceProps: { PlatformType: Record<string, string | number | undefined> } };
    };
    const generics = require('@whiskeysockets/baileys/lib/Utils/generics') as Record<string, unknown>;
    generics.getPlatformId = (browser: string): string => {
      const platformType = proto.DeviceProps.PlatformType[browser.toUpperCase()];
      return platformType ? platformType.toString() : '1';
    };
  } catch {}

  return { ...baileys, logger: createLogger({ level: 'silent' }) };
}

function disconnectStatusCode(error: unknown): number | undefined {
  return (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
}

function acquireWhatsAppStateWriteAuthority(projectRoot: string): WhatsAppStateWriteAuthority {
  const pinned = assertRunningUnderHostMaintenanceLease(projectRoot);
  const assertOwned = (): void => {
    const current = assertRunningUnderHostMaintenanceLease(projectRoot);
    if (!sameHostProcessIdentity(current, pinned)) {
      throw new Error('Host maintenance lock ownership changed during WhatsApp authentication');
    }
  };
  assertOwned();
  return { assertOwned };
}

export async function runWhatsAppAuth(
  args: string[],
  injectedDependencies?: WhatsAppAuthDependencies,
  options: WhatsAppAuthRunOptions = {},
): Promise<void> {
  const emit = options.emitStatus ?? defaultEmitStatus;
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const authority = options.authority ?? acquireWhatsAppStateWriteAuthority(projectRoot);
  const previousUmask = process.umask(0o077);
  let privateState: WhatsAppPrivateStatePaths | undefined;

  try {
    privateState = preparePrivateWhatsAppState(projectRoot, authority);
    const { method, phone } = parseWhatsAppAuthArgs(args);
    try {
      const credentials = readPersistedWhatsAppCredentials(privateState.credentialsPath);
      secureAndVerifyPrivateAuthTree(projectRoot, privateState.authDir, authority);
      emit('WHATSAPP_AUTH', {
        STATUS: 'skipped',
        REASON: 'already-authenticated',
        AUTH_DIR: privateState.authDir,
        ACCOUNT: credentials.me.id,
      });
      return;
    } catch (error) {
      const code = (error as { cause?: NodeJS.ErrnoException }).cause?.code;
      if (code !== 'ENOENT') {
        try {
          readPersistedWhatsAppCredentials(privateState.credentialsPath);
        } catch (readError) {
          if ((readError as { cause?: NodeJS.ErrnoException }).cause?.code !== 'ENOENT') throw readError;
        }
      }
    }

    const dependencies = injectedDependencies ?? (await loadDefaultDependencies());
    await new Promise<void>((resolve, reject) => {
      const sockets = new Set<WhatsAppAuthSocket>();
      const pairingTimers = new Set<NodeJS.Timeout>();
      let activeSocket: WhatsAppAuthSocket | null = null;
      let reconnecting = false;
      let terminal = false;
      let finishing = false;
      let acceptedSaveTail = Promise.resolve();

      const queueAcceptedSave = (saveCreds: () => Promise<void>): Promise<void> => {
        const save = async (): Promise<void> => {
          authority.assertOwned();
          await saveCreds();
          authority.assertOwned();
        };
        const accepted = acceptedSaveTail.then(save, save);
        acceptedSaveTail = accepted;
        return accepted;
      };

      const closeSockets = (): void => {
        for (const timer of pairingTimers) clearTimeout(timer);
        pairingTimers.clear();
        for (const socket of sockets) {
          try {
            socket.end(undefined);
          } catch {}
        }
        sockets.clear();
      };

      const cleanupPairingCode = (): void => {
        removePrivatePairingCode(projectRoot, privateState!.pairingCodeFile, authority);
      };

      const timeout = setTimeout(() => {
        void fail('timeout');
      }, options.timeoutMs ?? 120_000);

      const fail = async (reason: string, cause?: unknown): Promise<void> => {
        if (terminal) return;
        terminal = true;
        clearTimeout(timeout);
        closeSockets();
        let terminalReason = reason;
        let terminalCause = cause;
        try {
          cleanupPairingCode();
        } catch (cleanupError) {
          terminalReason = 'pairing_code_cleanup_failed';
          terminalCause = cleanupError;
        }
        emit('WHATSAPP_AUTH', { STATUS: 'failed', ERROR: terminalReason });
        reject(new Error(`WhatsApp authentication failed: ${terminalReason}`, { cause: terminalCause }));
      };

      const succeed = async (saveCreds: () => Promise<void>): Promise<void> => {
        if (terminal || finishing) return;
        finishing = true;
        try {
          await persistAndVerifyWhatsAppCredentials(() => queueAcceptedSave(saveCreds), {
            credentialsPath: privateState!.credentialsPath,
            timeoutMs: options.persistenceTimeoutMs,
            beforeVerify: () => secureAndVerifyPrivateAuthTree(projectRoot, privateState!.authDir, authority),
          });
          await acceptedSaveTail;
          secureAndVerifyPrivateAuthTree(projectRoot, privateState!.authDir, authority);
          readPersistedWhatsAppCredentials(privateState!.credentialsPath);
          cleanupPairingCode();
        } catch (error) {
          await fail('credential_persistence_failed', error);
          return;
        }
        if (terminal) return;
        terminal = true;
        clearTimeout(timeout);
        closeSockets();
        emit('WHATSAPP_AUTH', { STATUS: 'success' });
        resolve();
      };

      const connectSocket = async (): Promise<void> => {
        if (terminal) return;
        await acceptedSaveTail;
        if (terminal) return;
        authority.assertOwned();
        const { state, saveCreds } = await dependencies.useMultiFileAuthState(privateState!.authDir);
        authority.assertOwned();
        if (terminal) return;
        const { version } = await dependencies.fetchLatestWaWebVersion({}).catch(() => ({
          version: undefined,
        }));
        if (terminal) return;
        const socket = dependencies.makeWASocket({
          version,
          auth: {
            creds: state.creds,
            keys: dependencies.makeCacheableSignalKeyStore(state.keys, dependencies.logger),
          },
          printQRInTerminal: false,
          logger: dependencies.logger,
          browser: dependencies.Browsers.macOS('Chrome'),
        });
        sockets.add(socket);
        activeSocket = socket;
        if (method === 'pairing-code' && phone && !state.creds.registered) {
          const pairingTimer = setTimeout(() => {
            pairingTimers.delete(pairingTimer);
            if (terminal || socket !== activeSocket) return;
            void socket
              .requestPairingCode(phone)
              .then((code) => {
                if (terminal || socket !== activeSocket) return;
                writePrivatePairingCode(projectRoot, privateState!.pairingCodeFile, code, authority);
                emit('WHATSAPP_AUTH_PAIRING_CODE', { CODE: code });
              })
              .catch((error: unknown) => {
                void fail(error instanceof Error ? error.message : String(error), error);
              });
          }, options.pairingDelayMs ?? 3_000);
          pairingTimers.add(pairingTimer);
        }

        socket.ev.on('connection.update', (update) => {
          if (terminal || socket !== activeSocket) return;
          if (update.qr && method === 'qr') emit('WHATSAPP_AUTH_QR', { QR: update.qr });
          if (update.connection === 'open') {
            void succeed(saveCreds);
            return;
          }
          if (update.connection !== 'close') return;
          const reason = disconnectStatusCode(update.lastDisconnect?.error);
          if (reason === dependencies.DisconnectReason.loggedOut) {
            void fail('logged_out', update.lastDisconnect?.error);
          } else if (reason === dependencies.DisconnectReason.timedOut) {
            void fail('qr_timeout', update.lastDisconnect?.error);
          } else if (reason === 515) {
            if (reconnecting) return;
            reconnecting = true;
            activeSocket = null;
            sockets.delete(socket);
            try {
              socket.end(undefined);
            } catch {}
            void connectSocket()
              .catch((error: unknown) => {
                void fail(error instanceof Error ? error.message : String(error), error);
              })
              .finally(() => {
                reconnecting = false;
              });
          } else {
            void fail(`disconnected_${reason ?? 'unknown'}`, update.lastDisconnect?.error);
          }
        });

        socket.ev.on('creds.update', () => {
          if (terminal || finishing || socket !== activeSocket) return;
          void queueAcceptedSave(saveCreds).catch((error: unknown) => {
            void fail('credential_persistence_failed', error);
          });
        });
      };

      void connectSocket().catch((error: unknown) => {
        void fail(error instanceof Error ? error.message : String(error), error);
      });
    });
  } finally {
    try {
      if (privateState) removePrivatePairingCode(projectRoot, privateState.pairingCodeFile, authority);
    } finally {
      process.umask(previousUmask);
    }
  }
}

export async function run(args: string[]): Promise<void> {
  await runWhatsAppAuth(args);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
