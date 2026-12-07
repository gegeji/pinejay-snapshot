import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';

import { DATA_DIR } from '../src/shared/config.js';
import { CONTAINER_RUNTIME_BIN } from '../src/core/container/container-runtime.js';
import { defaultEnvFile, readEnvFile } from '../src/shared/env.js';
import { inspectHostStatus } from '../src/host-runtime/control-cli.js';
import { log } from '../src/shared/log.js';
import { credentialStatusFromEnvContent } from './auth.js';
import { runtimeStatus } from './container.js';
import { pingCliAgent } from './lib/agent-ping.js';
import { emitStatus } from './status.js';

export function serviceStateFromHostStatus(status: {
  exitCode: number;
  body: Record<string, unknown>;
}): 'running' | 'stopped' {
  return status.exitCode === 0 && status.body.state === 'ready' ? 'running' : 'stopped';
}

export async function run(_args: string[]): Promise<void> {
  const projectRoot = process.cwd();
  const homeDir = os.homedir();

  log.info('Starting verification');

  let service: 'not_found' | 'stopped' | 'running' = 'not_found';
  let hostIdentity: unknown = null;
  try {
    const hostStatus = inspectHostStatus(projectRoot);
    service = serviceStateFromHostStatus(hostStatus);
    hostIdentity = hostStatus.body.owner ?? null;
  } catch (error) {
    log.warn('Could not read install-scoped Host status', { error });
  }

  log.info('Service status', { service, hostIdentity });

  const containerRuntime = runtimeStatus() === 'ok' ? CONTAINER_RUNTIME_BIN : 'none';

  let credentials: 'configured' | 'missing' = 'missing';
  const envFile = defaultEnvFile();
  if (fs.existsSync(envFile)) {
    const envContent = fs.readFileSync(envFile, 'utf-8');
    const status = credentialStatusFromEnvContent(envContent);
    if (status.status === 'configured') {
      credentials = 'configured';
    }
  }

  const envVars = readEnvFile([
    'TELEGRAM_BOT_TOKEN',
    'DISCORD_BOT_TOKEN',
    'GITHUB_TOKEN',
    'LINEAR_API_KEY',
    'GCHAT_CREDENTIALS',
    'TEAMS_APP_ID',
    'TEAMS_APP_PASSWORD',
    'WEBEX_BOT_TOKEN',
    'MATRIX_ACCESS_TOKEN',
    'RESEND_API_KEY',
    'WHATSAPP_ACCESS_TOKEN',
    'IMESSAGE_ENABLED',
  ]);

  const has = (key: string) => !!(process.env[key] || envVars[key]);
  const channelAuth: Record<string, string> = {};

  const authDir = path.join(projectRoot, 'store', 'auth');
  if (fs.existsSync(authDir) && fs.readdirSync(authDir).length > 0) {
    channelAuth.whatsapp = 'authenticated';
  }

  if (has('DISCORD_BOT_TOKEN')) channelAuth.discord = 'configured';
  if (has('TELEGRAM_BOT_TOKEN')) channelAuth.telegram = 'configured';
  if (has('GITHUB_TOKEN')) channelAuth.github = 'configured';
  if (has('LINEAR_API_KEY')) channelAuth.linear = 'configured';
  if (has('GCHAT_CREDENTIALS')) channelAuth.gchat = 'configured';
  if (has('TEAMS_APP_ID') && has('TEAMS_APP_PASSWORD')) channelAuth.teams = 'configured';
  if (has('WEBEX_BOT_TOKEN')) channelAuth.webex = 'configured';
  if (has('MATRIX_ACCESS_TOKEN')) channelAuth.matrix = 'configured';
  if (has('RESEND_API_KEY')) channelAuth.resend = 'configured';
  if (has('WHATSAPP_ACCESS_TOKEN')) channelAuth['whatsapp-cloud'] = 'configured';
  if (has('IMESSAGE_ENABLED')) channelAuth.imessage = 'configured';

  const configuredChannels = Object.keys(channelAuth);
  const anyChannelConfigured = configuredChannels.length > 0;

  let registeredGroups = 0;
  const dbPath = path.join(DATA_DIR, 'v2.db');
  if (fs.existsSync(dbPath)) {
    try {
      const db = new Database(dbPath, { readonly: true });
      const row = db
        .prepare(
          `SELECT COUNT(DISTINCT ag.id) as count FROM agent_groups ag
           JOIN messaging_group_agents mga ON mga.agent_group_id = ag.id`,
        )
        .get() as { count: number };
      registeredGroups = row.count;
      db.close();
    } catch {}
  }

  let mountAllowlist = 'missing';
  if (fs.existsSync(path.join(homeDir, '.config', 'nanoclaw', 'mount-allowlist.json'))) {
    mountAllowlist = 'configured';
  }

  let agentPing: 'ok' | 'no_reply' | 'socket_error' | 'skipped' = 'skipped';
  if (service === 'running' && registeredGroups > 0) {
    log.info('Pinging CLI agent');
    agentPing = await pingCliAgent();
    log.info('Agent ping result', { agentPing });
  }

  const status =
    service === 'running' &&
    credentials !== 'missing' &&
    registeredGroups > 0 &&
    (agentPing === 'ok' || agentPing === 'skipped')
      ? 'success'
      : 'failed';

  log.info('Verification complete', { status, channelAuth, anyChannelConfigured });

  emitStatus('VERIFY', {
    SERVICE: service,
    CONTAINER_RUNTIME: containerRuntime,
    CREDENTIALS: credentials,
    CONFIGURED_CHANNELS: configuredChannels.join(','),
    CHANNEL_AUTH: JSON.stringify(channelAuth),
    REGISTERED_GROUPS: registeredGroups,
    MOUNT_ALLOWLIST: mountAllowlist,
    AGENT_PING: agentPing,
    STATUS: status,
    LOG: 'logs/setup.log',
  });

  if (status === 'failed') process.exit(1);
}
