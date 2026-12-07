import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { trustedPnpmInvocation } from './trusted-package-manager.js';

export const HOST_MAINTENANCE_CHANNELS = [
  'discord',
  'gchat',
  'github',
  'imessage',
  'linear',
  'matrix',
  'resend',
  'teams',
  'telegram',
  'webex',
  'whatsapp-cloud',
  'wechat',
] as const;

export type HostMaintenanceChannel = (typeof HOST_MAINTENANCE_CHANNELS)[number];
export type HostMaintenanceOptionalFeature =
  | 'install-emacs'
  | 'remove-emacs'
  | 'install-dashboard'
  | 'remove-dashboard'
  | 'install-statusbar'
  | 'remove-statusbar';
export type HostMaintenanceChannelState =
  'wechat-reauth' | 'whatsapp-auth' | 'whatsapp-own-number' | 'whatsapp-session-repair' | 'remove-wechat';
export type HostMaintenanceLifecycleOperation = 'add-whatsapp' | 'install-whatsapp';

export type HostMaintenanceOperation =
  | { kind: 'build' }
  | {
      kind: 'promotion';
      revision: string;
      expectedBranch: 'main';
      expectedHead: string;
      expectedRevision: string;
    }
  | {
      kind: 'optional-feature';
      operation: 'install-emacs';
      emacsPort?: string;
      emacsPlatformId?: string;
    }
  | { kind: 'optional-feature'; operation: 'remove-emacs' }
  | {
      kind: 'optional-feature';
      operation: 'install-dashboard';
      dashboardPort?: string;
    }
  | { kind: 'optional-feature'; operation: 'remove-dashboard' }
  | { kind: 'optional-feature'; operation: 'install-statusbar' | 'remove-statusbar' }
  | { kind: 'channel-state'; operation: Exclude<HostMaintenanceChannelState, 'whatsapp-auth'> }
  | { kind: 'channel-state'; operation: 'whatsapp-auth'; method: 'qr' }
  | {
      kind: 'channel-state';
      operation: 'whatsapp-auth';
      method: 'pairing-code';
      phone: string;
    }
  | {
      kind: 'channel-install';
      channel: HostMaintenanceChannel;
      persistEnv: boolean;
    }
  | {
      kind: 'channel-uninstall';
      channel: Exclude<HostMaintenanceChannel, 'wechat'>;
    }
  | { kind: 'lifecycle-script'; operation: HostMaintenanceLifecycleOperation }
  | { kind: 'rollback' };

export interface ResolvedHostMaintenanceWorker {
  command: string;
  args: string[];
}

const INTERPRETER_STARTUP_ENVIRONMENT = ['NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV'] as const;
const CHANNEL_SET = new Set<string>(HOST_MAINTENANCE_CHANNELS);
const CHANNEL_STATE_SET = new Set<string>([
  'wechat-reauth',
  'whatsapp-auth',
  'whatsapp-own-number',
  'whatsapp-session-repair',
  'remove-wechat',
]);
const OPTIONAL_FEATURE_SET = new Set<string>([
  'install-emacs',
  'remove-emacs',
  'install-dashboard',
  'remove-dashboard',
  'install-statusbar',
  'remove-statusbar',
]);
const LIFECYCLE_OPERATION_SET = new Set<string>(['add-whatsapp', 'install-whatsapp']);

function trustedMaintenancePath(): string {
  return [path.dirname(fs.realpathSync(process.execPath)), '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    .filter((entry, index, entries) => entries.indexOf(entry) === index)
    .join(path.delimiter);
}

export function sanitizedMaintenanceEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const key of INTERPRETER_STARTUP_ENVIRONMENT) delete env[key];
  env.PATH = trustedMaintenancePath();
  return env;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Host maintenance operation must be an object');
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const expected = new Set([...required, ...optional]);
  const extra = Object.keys(value).filter((key) => !expected.has(key));
  const missing = required.filter((key) => !(key in value));
  if (extra.length > 0 || missing.length > 0) {
    throw new Error(
      `Host maintenance operation fields are invalid${extra.length > 0 ? `; extra: ${extra.join(', ')}` : ''}${missing.length > 0 ? `; missing: ${missing.join(', ')}` : ''}`,
    );
  }
}

function stringField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== 'string' || field.length === 0 || field.includes('\0')) {
    throw new Error(`Host maintenance ${key} must be a non-empty string without NUL bytes`);
  }
  return field;
}

function optionalStringField(value: Record<string, unknown>, key: string): string | undefined {
  if (!(key in value)) return undefined;
  return stringField(value, key);
}

function canonicalPort(value: string, key: string): string {
  if (!/^\d{1,5}$/.test(value)) throw new Error(`${key} must be an integer port`);
  const port = Number(value);
  if (port < 1 || port > 65535) throw new Error(`${key} is outside 1..65535`);
  return String(port);
}

function canonicalPlatformId(value: string): string {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw new Error('EMACS_PLATFORM_ID contains unsupported characters');
  }
  return value;
}

function normalizedOperation(value: unknown): HostMaintenanceOperation {
  const operation = record(value);
  const kind = stringField(operation, 'kind');
  if (kind === 'build' || kind === 'rollback') {
    exactKeys(operation, ['kind']);
    return { kind };
  }
  if (kind === 'promotion') {
    exactKeys(operation, ['kind', 'revision', 'expectedBranch', 'expectedHead', 'expectedRevision']);
    const revision = stringField(operation, 'revision');
    if (revision.startsWith('--')) throw new Error('Promotion revision cannot begin with --');
    const expectedBranch = stringField(operation, 'expectedBranch');
    if (expectedBranch !== 'main') throw new Error('Promotion expectedBranch must be main');
    const expectedHead = stringField(operation, 'expectedHead');
    const expectedRevision = stringField(operation, 'expectedRevision');
    if (!/^[0-9a-f]{40}$/.test(expectedHead) || !/^[0-9a-f]{40}$/.test(expectedRevision)) {
      throw new Error('Promotion expectations must be full lowercase commit ids');
    }
    return { kind, revision, expectedBranch, expectedHead, expectedRevision };
  }
  if (kind === 'optional-feature') {
    const feature = stringField(operation, 'operation');
    if (!OPTIONAL_FEATURE_SET.has(feature)) throw new Error(`Unsupported optional-feature operation: ${feature}`);
    if (feature === 'install-emacs') {
      exactKeys(operation, ['kind', 'operation'], ['emacsPort', 'emacsPlatformId']);
      const emacsPort = optionalStringField(operation, 'emacsPort');
      const emacsPlatformId = optionalStringField(operation, 'emacsPlatformId');
      return {
        kind,
        operation: feature,
        ...(emacsPort === undefined ? {} : { emacsPort: canonicalPort(emacsPort, 'EMACS_CHANNEL_PORT') }),
        ...(emacsPlatformId === undefined ? {} : { emacsPlatformId: canonicalPlatformId(emacsPlatformId) }),
      };
    }
    if (feature === 'install-dashboard') {
      exactKeys(operation, ['kind', 'operation'], ['dashboardPort']);
      const dashboardPort = optionalStringField(operation, 'dashboardPort');
      return {
        kind,
        operation: feature,
        ...(dashboardPort === undefined ? {} : { dashboardPort: canonicalPort(dashboardPort, 'DASHBOARD_PORT') }),
      };
    }
    exactKeys(operation, ['kind', 'operation']);
    return {
      kind,
      operation: feature as 'remove-emacs' | 'remove-dashboard' | 'install-statusbar' | 'remove-statusbar',
    };
  }
  if (kind === 'channel-state') {
    const stateOperation = stringField(operation, 'operation');
    if (!CHANNEL_STATE_SET.has(stateOperation)) {
      throw new Error(`Unsupported channel-state operation: ${stateOperation}`);
    }
    if (stateOperation !== 'whatsapp-auth') {
      exactKeys(operation, ['kind', 'operation']);
      return {
        kind,
        operation: stateOperation as Exclude<HostMaintenanceChannelState, 'whatsapp-auth'>,
      };
    }
    const method = stringField(operation, 'method');
    if (method === 'qr') {
      exactKeys(operation, ['kind', 'operation', 'method']);
      return { kind, operation: stateOperation, method };
    }
    if (method !== 'pairing-code') throw new Error(`Unsupported WhatsApp auth method: ${method}`);
    exactKeys(operation, ['kind', 'operation', 'method', 'phone']);
    const phone = stringField(operation, 'phone');
    if (!/^\d{8,15}$/.test(phone)) {
      throw new Error('WhatsApp pairing phone must contain 8 to 15 digits with country code');
    }
    return { kind, operation: stateOperation, method, phone };
  }
  if (kind === 'channel-install' || kind === 'channel-uninstall') {
    exactKeys(operation, kind === 'channel-install' ? ['kind', 'channel', 'persistEnv'] : ['kind', 'channel']);
    const channel = stringField(operation, 'channel');
    if (!CHANNEL_SET.has(channel)) throw new Error(`Unsupported maintenance channel: ${channel}`);
    if (kind === 'channel-install') {
      if (typeof operation.persistEnv !== 'boolean') {
        throw new Error('channel-install persistEnv must be boolean');
      }
      return { kind, channel: channel as HostMaintenanceChannel, persistEnv: operation.persistEnv };
    }
    if (channel === 'wechat') {
      throw new Error('WeChat uninstall must use the remove-wechat channel-state operation');
    }
    return { kind, channel: channel as Exclude<HostMaintenanceChannel, 'wechat'> };
  }
  if (kind === 'lifecycle-script') {
    exactKeys(operation, ['kind', 'operation']);
    const lifecycleOperation = stringField(operation, 'operation');
    if (!LIFECYCLE_OPERATION_SET.has(lifecycleOperation)) {
      throw new Error(`Unsupported lifecycle maintenance operation: ${lifecycleOperation}`);
    }
    return { kind, operation: lifecycleOperation as HostMaintenanceLifecycleOperation };
  }
  throw new Error(`Unsupported Host maintenance operation: ${kind}`);
}

export function canonicalOrdinaryProjectRoot(projectRootInput: string): string {
  const requested = path.resolve(projectRootInput);
  const stat = fs.lstatSync(requested);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Host maintenance project root is not an ordinary directory: ${requested}`);
  }
  const canonical = fs.realpathSync(requested);
  if (canonical !== requested) {
    throw new Error(`Host maintenance project root is not canonical: ${requested}`);
  }
  return canonical;
}

export function ordinarySingletonFile(targetInput: string, description: string): string {
  const target = path.resolve(targetInput);
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new Error(`${description} is not an ordinary singleton file: ${target}`);
  }
  if (fs.realpathSync(target) !== target) throw new Error(`${description} is not canonical: ${target}`);
  return target;
}

export function parseHostMaintenanceOperationJson(source: string): HostMaintenanceOperation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error('Host maintenance operation must be valid JSON', { cause: error });
  }
  return normalizedOperation(parsed);
}

function nodeWorker(projectRoot: string, script: string, args: string[]): ResolvedHostMaintenanceWorker {
  const worker = ordinarySingletonFile(path.join(projectRoot, 'scripts', script), `Maintenance worker ${script}`);
  return {
    command: process.execPath,
    args: ['--import', 'tsx', worker, ...args],
  };
}

export function resolveHostMaintenanceWorker(
  projectRootInput: string,
  operationInput: HostMaintenanceOperation,
): ResolvedHostMaintenanceWorker {
  const projectRoot = canonicalOrdinaryProjectRoot(projectRootInput);
  const operation = normalizedOperation(operationInput);
  switch (operation.kind) {
    case 'build':
      return trustedPnpmInvocation(['run', 'build']);
    case 'promotion':
      return nodeWorker(projectRoot, 'promote-code-revision.ts', [
        '--private-worker',
        '--project-root',
        projectRoot,
        '--revision',
        operation.revision,
        '--expected-branch',
        operation.expectedBranch,
        '--expected-head',
        operation.expectedHead,
        '--expected-revision',
        operation.expectedRevision,
      ]);
    case 'optional-feature': {
      const args = ['--private-worker', '--project-root', projectRoot, '--operation', operation.operation];
      if (operation.operation === 'install-emacs') {
        if (operation.emacsPort) args.push('--emacs-port', operation.emacsPort);
        if (operation.emacsPlatformId) args.push('--emacs-platform-id', operation.emacsPlatformId);
      }
      if (operation.operation === 'install-dashboard' && operation.dashboardPort) {
        args.push('--dashboard-port', operation.dashboardPort);
      }
      return nodeWorker(projectRoot, 'optional-feature-maintenance.ts', args);
    }
    case 'channel-state': {
      const args = [
        '__locked-channel-state-worker__',
        '--project-root',
        projectRoot,
        '--operation',
        operation.operation,
      ];
      if (operation.operation === 'whatsapp-auth') {
        args.push('--', '--method', operation.method);
        if (operation.method === 'pairing-code') args.push('--phone', operation.phone);
      }
      return nodeWorker(projectRoot, 'channel-state-maintenance.ts', args);
    }
    case 'channel-install':
      return nodeWorker(projectRoot, 'install-channel.ts', [
        '--project-root',
        projectRoot,
        '--channel',
        operation.channel,
        '--private-worker',
        ...(operation.persistEnv ? ['--persist-env'] : []),
      ]);
    case 'channel-uninstall':
      return nodeWorker(projectRoot, 'uninstall-channel.ts', [
        '--private-worker',
        '--project-root',
        projectRoot,
        '--channel',
        operation.channel,
      ]);
    case 'rollback':
      throw new Error('Rollback uses the dedicated fixed Stage 4e worker');
    case 'lifecycle-script':
      throw new Error('Lifecycle scripts use the fixed Host maintenance launcher directly');
  }
}

type LauncherExecutor = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: 'inherit'; env: NodeJS.ProcessEnv },
) => unknown;

export function runHostMaintenanceOperation(
  projectRootInput: string,
  operationInput: HostMaintenanceOperation,
  execute: LauncherExecutor = execFileSync,
): void {
  const operation = normalizedOperation(operationInput);
  const projectRoot = canonicalOrdinaryProjectRoot(projectRootInput);
  const launcher = operation.kind === 'rollback' ? 'launch-stage4e-rollback.ts' : 'launch-host-maintenance-command.ts';
  const launcherPath = ordinarySingletonFile(
    path.join(projectRoot, 'scripts', launcher),
    `Maintenance launcher ${launcher}`,
  );
  const args = ['--import', 'tsx', launcherPath, '--project-root', projectRoot];
  if (operation.kind !== 'rollback') args.push('--operation-json', JSON.stringify(operation));
  execute(process.execPath, args, {
    cwd: projectRoot,
    stdio: 'inherit',
    env: sanitizedMaintenanceEnvironment(),
  });
}
