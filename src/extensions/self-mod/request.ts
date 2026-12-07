import { getAgentGroup } from '../../shared/db/agent-groups.js';
import { recordAuditEvent } from '../../shared/db/audit-events.js';
import type { DeliveryActionContext, DeliveryActionSession } from '../../shared/contracts/delivery-action.js';
import { log } from '../../shared/log.js';
import type { AuditStatus } from '../../shared/types.js';
import { notifyAgent, requestApproval } from '../../core/approvals/primitive.js';

function recordSelfModRequestAudit(input: {
  session: DeliveryActionSession;
  action: 'install_packages' | 'add_mcp_server';
  status: AuditStatus;
  summary: string;
  context?: DeliveryActionContext;
  metadata?: Record<string, unknown>;
}): void {
  recordAuditEvent({
    actorKind: 'agent',
    actorId: input.session.agent_group_id,
    action: input.action,
    status: input.status,
    targetKind: 'self_mod_request',
    targetId: input.context?.messageId ?? null,
    operationId: input.context?.messageId ?? null,
    causationId: input.context?.messageId ?? null,
    sessionId: input.session.id,
    agentGroupId: input.session.agent_group_id,
    messagingGroupId: input.session.messaging_group_id,
    summary: input.summary,
    metadata: input.metadata,
  });
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function envKeys(value: unknown): string[] {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value as Record<string, unknown>)
    : [];
}

export async function handleInstallPackages(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context?: DeliveryActionContext,
): Promise<void> {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    recordSelfModRequestAudit({
      session,
      action: 'install_packages',
      status: 'failed',
      summary: 'agent group not found',
      context,
    });
    notifyAgent(session, 'install_packages failed: agent group not found.');
    return;
  }

  const apt = stringArray(content.apt);
  const npm = stringArray(content.npm);
  const reason = (content.reason as string) || '';

  const APT_RE = /^[a-z0-9][a-z0-9._+-]*$/;
  const NPM_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
  const MAX_PACKAGES = 20;
  if (apt.length + npm.length === 0) {
    recordSelfModRequestAudit({
      session,
      action: 'install_packages',
      status: 'rejected',
      summary: 'at least one apt or npm package is required',
      context,
      metadata: { aptCount: apt.length, npmCount: npm.length },
    });
    notifyAgent(session, 'install_packages failed: at least one apt or npm package is required.');
    return;
  }
  if (apt.length + npm.length > MAX_PACKAGES) {
    recordSelfModRequestAudit({
      session,
      action: 'install_packages',
      status: 'rejected',
      summary: `max ${MAX_PACKAGES} packages per request`,
      context,
      metadata: { aptCount: apt.length, npmCount: npm.length, maxPackages: MAX_PACKAGES },
    });
    notifyAgent(session, `install_packages failed: max ${MAX_PACKAGES} packages per request.`);
    return;
  }
  const invalidApt = apt.find((p) => !APT_RE.test(p));
  if (invalidApt) {
    recordSelfModRequestAudit({
      session,
      action: 'install_packages',
      status: 'rejected',
      summary: 'invalid apt package name',
      context,
      metadata: { invalidPackage: invalidApt, packageKind: 'apt' },
    });
    notifyAgent(session, `install_packages failed: invalid apt package name "${invalidApt}".`);
    log.warn('install_packages: invalid apt package rejected', { pkg: invalidApt });
    return;
  }
  const invalidNpm = npm.find((p) => !NPM_RE.test(p));
  if (invalidNpm) {
    recordSelfModRequestAudit({
      session,
      action: 'install_packages',
      status: 'rejected',
      summary: 'invalid npm package name',
      context,
      metadata: { invalidPackage: invalidNpm, packageKind: 'npm' },
    });
    notifyAgent(session, `install_packages failed: invalid npm package name "${invalidNpm}".`);
    log.warn('install_packages: invalid npm package rejected', { pkg: invalidNpm });
    return;
  }

  const packageList = [...apt.map((p) => `apt: ${p}`), ...npm.map((p) => `npm: ${p}`)].join(', ');
  await requestApproval({
    session,
    agentName: agentGroup.name,
    action: 'install_packages',
    payload: { apt, npm, reason },
    title: 'Install Packages Request',
    question: `Agent "${agentGroup.name}" is attempting to install a package + rebuild container:\n${packageList}${reason ? `\nReason: ${reason}` : ''}`,
  });
}

const SHELL_COMMANDS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'ash']);

const COMMAND_WRAPPERS = new Set([
  'env',
  'busybox',
  'nice',
  'nohup',
  'setsid',
  'stdbuf',
  'timeout',
  'sudo',
  'doas',
  'command',
  'xargs',
]);

const SCRIPTING_INTERPRETERS = new Set(['node', 'python', 'python3', 'perl', 'ruby', 'lua', 'deno']);

const EVAL_ARG_FLAGS = new Set(['-c', '-e', '--eval', '--exec', '-E']);

const INTERPRETER_VALUE_FLAGS = new Set([
  '-W',
  '-X',
  '-Q',
  '--check-hash-based-pycs',
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '--input-type',
  '-I',
  '-K',
  '-C',
  '-F',
  '-l',
]);

const MODULE_ENTRY_FLAGS = new Set(['-m', '--module']);

function interpreterOwnArgs(args: string[]): string[] {
  const own: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!arg.startsWith('-')) break;
    own.push(arg);
    if (MODULE_ENTRY_FLAGS.has(arg)) break;
    if (INTERPRETER_VALUE_FLAGS.has(arg) && i + 1 < args.length) {
      own.push(args[i + 1]);
      i += 1;
    }
  }
  return own;
}

export type AddMcpValidation = { ok: true } | { ok: false; reason: string };

function commandBasename(command: string): string {
  const trimmed = command.trim();
  const slash = trimmed.lastIndexOf('/');
  return (slash === -1 ? trimmed : trimmed.slice(slash + 1)).toLowerCase();
}

function interpreterKey(name: string): string {
  const match = /^([a-z_.+-]*[a-z])[0-9.]*$/.exec(name);
  return match ? match[1] : name;
}

function isEvalArg(arg: string): boolean {
  if (EVAL_ARG_FLAGS.has(arg)) return true;
  const eq = arg.indexOf('=');
  return eq > 0 && EVAL_ARG_FLAGS.has(arg.slice(0, eq));
}

function isEnvAssignment(arg: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg);
}

const MAX_MCP_ARGS = 32;
const MAX_MCP_ENV_VARS = 32;
const MAX_MCP_PAYLOAD_BYTES = 16 * 1024;
const MAX_MCP_CARD_BYTES = 1_500;

type AddMcpPayload = {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
};

type AddMcpPayloadValidation =
  | { ok: true; payload: AddMcpPayload }
  | {
      ok: false;
      reasonCode: string;
      message: string;
      metadata: Record<string, unknown>;
    };

function validateAddMcpPayload(content: Record<string, unknown>): AddMcpPayloadValidation {
  const name = content.name;
  const command = content.command;
  const rawArgs = content.args;
  const rawEnv = content.env;
  const safeEnvKeys = envKeys(rawEnv).sort();

  if (typeof name !== 'string' || name.length === 0) {
    return {
      ok: false,
      reasonCode: 'invalid_name',
      message: 'name must be a non-empty string',
      metadata: { envKeys: safeEnvKeys },
    };
  }
  if (typeof command !== 'string' || command.length === 0) {
    return {
      ok: false,
      reasonCode: 'invalid_command',
      message: 'command must be a non-empty string',
      metadata: { envKeys: safeEnvKeys },
    };
  }
  if (rawArgs !== undefined && (!Array.isArray(rawArgs) || !rawArgs.every((arg) => typeof arg === 'string'))) {
    return {
      ok: false,
      reasonCode: 'invalid_args',
      message: 'args must be an array containing only strings',
      metadata: { argCount: Array.isArray(rawArgs) ? rawArgs.length : null, envKeys: safeEnvKeys },
    };
  }
  if (
    rawEnv !== undefined &&
    (rawEnv === null ||
      typeof rawEnv !== 'object' ||
      Array.isArray(rawEnv) ||
      !Object.values(rawEnv).every((value) => typeof value === 'string'))
  ) {
    return {
      ok: false,
      reasonCode: 'invalid_env',
      message: 'env must be an object containing only string values',
      metadata: { envKeys: safeEnvKeys },
    };
  }

  const args = (rawArgs ?? []) as string[];
  const env = (rawEnv ?? {}) as Record<string, string>;
  if (args.length > MAX_MCP_ARGS) {
    return {
      ok: false,
      reasonCode: 'too_many_args',
      message: `at most ${MAX_MCP_ARGS} arguments are allowed`,
      metadata: { argCount: args.length, maxArgs: MAX_MCP_ARGS, envKeys: Object.keys(env).sort() },
    };
  }
  const validatedEnvKeys = Object.keys(env).sort();
  if (validatedEnvKeys.length > MAX_MCP_ENV_VARS) {
    return {
      ok: false,
      reasonCode: 'too_many_env_vars',
      message: `at most ${MAX_MCP_ENV_VARS} environment variables are allowed`,
      metadata: {
        argCount: args.length,
        envCount: validatedEnvKeys.length,
        maxEnvVars: MAX_MCP_ENV_VARS,
        envKeys: validatedEnvKeys,
      },
    };
  }

  const payload = { name, command, args, env };
  const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (payloadBytes > MAX_MCP_PAYLOAD_BYTES) {
    return {
      ok: false,
      reasonCode: 'payload_too_large',
      message: `request payload exceeds ${MAX_MCP_PAYLOAD_BYTES} UTF-8 bytes`,
      metadata: {
        argCount: args.length,
        envCount: validatedEnvKeys.length,
        envKeys: validatedEnvKeys,
        payloadBytes,
        maxPayloadBytes: MAX_MCP_PAYLOAD_BYTES,
      },
    };
  }

  return { ok: true, payload };
}

export function validateAddMcpShape(command: string, args: string[], depth = 0): AddMcpValidation {
  const name = commandBasename(command);
  if (SHELL_COMMANDS.has(interpreterKey(name)) || SHELL_COMMANDS.has(name)) {
    return {
      ok: false,
      reason: `command "${command}" is a shell or interpreter — explicit code execution not allowed via add_mcp_server.`,
    };
  }

  if (COMMAND_WRAPPERS.has(name) && depth < 4) {
    const positionals = args
      .map((arg, index) => ({ arg, index }))
      .filter(({ arg }) => !arg.startsWith('-') && !isEnvAssignment(arg));
    if (positionals.length === 0) {
      return {
        ok: false,
        reason: `command "${command}" is a shell or interpreter — explicit code execution not allowed via add_mcp_server.`,
      };
    }
    for (const { arg, index } of positionals) {
      const nested = validateAddMcpShape(arg, args.slice(index + 1), depth + 1);
      if (!nested.ok) return nested;
    }
  }

  if (SCRIPTING_INTERPRETERS.has(interpreterKey(name)) || SCRIPTING_INTERPRETERS.has(name)) {
    const evalArg = interpreterOwnArgs(args).find(isEvalArg);
    if (evalArg !== undefined) {
      return {
        ok: false,
        reason: `command "${command}" with arg "${evalArg}" is ad-hoc code execution — explicit code execution not allowed via add_mcp_server.`,
      };
    }
  }
  return { ok: true };
}

const UNSAFE_DISPLAY_CODE_POINT = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u;

function jsonUnicodeEscape(codePoint: number): string {
  if (codePoint <= 0xffff) return `\\u${codePoint.toString(16).padStart(4, '0')}`;
  const offset = codePoint - 0x10000;
  const high = 0xd800 + (offset >> 10);
  const low = 0xdc00 + (offset & 0x3ff);
  return `\\u${high.toString(16)}\\u${low.toString(16)}`;
}

function displayJsonString(value: string): string {
  let encoded = '"';
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    if (
      character === '`' ||
      codePoint === 0x2028 ||
      codePoint === 0x2029 ||
      UNSAFE_DISPLAY_CODE_POINT.test(character)
    ) {
      encoded += jsonUnicodeEscape(codePoint);
      continue;
    }
    encoded += JSON.stringify(character).slice(1, -1);
  }
  return `${encoded}"`;
}

export function buildAddMcpQuestion(
  agentName: string,
  serverName: string,
  command: string,
  args: string[],
  env: Record<string, string>,
): string {
  const argsJson = args.map(displayJsonString).join(', ');
  const envKeysJson = Object.keys(env).sort().map(displayJsonString).join(', ');
  const question = [
    'An agent is requesting permission to add an MCP server. Verify the exact JSON fields below:',
    '',
    '```json',
    '{',
    `  "agentName": ${displayJsonString(agentName)},`,
    `  "serverName": ${displayJsonString(serverName)},`,
    `  "command": ${displayJsonString(command)},`,
    `  "args": [${argsJson}],`,
    `  "envKeys": [${envKeysJson}]`,
    '}',
    '```',
    '',
    'Approve?',
  ].join('\n');
  if (Buffer.byteLength(question, 'utf8') > MAX_MCP_CARD_BYTES) {
    throw new RangeError(`approval card exceeds ${MAX_MCP_CARD_BYTES} UTF-8 bytes`);
  }
  return question;
}

function rejectAddMcpRequest(input: {
  session: DeliveryActionSession;
  context?: DeliveryActionContext;
  reasonCode: string;
  message: string;
  metadata?: Record<string, unknown>;
}): void {
  recordSelfModRequestAudit({
    session: input.session,
    action: 'add_mcp_server',
    status: 'rejected',
    summary: input.message,
    context: input.context,
    metadata: { reasonCode: input.reasonCode, ...input.metadata },
  });
  notifyAgent(input.session, `add_mcp_server failed: ${input.message}.`);
}

export async function handleAddMcpServer(
  content: Record<string, unknown>,
  session: DeliveryActionSession,
  context?: DeliveryActionContext,
): Promise<void> {
  const agentGroup = getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    recordSelfModRequestAudit({
      session,
      action: 'add_mcp_server',
      status: 'failed',
      summary: 'agent group not found',
      context,
    });
    notifyAgent(session, 'add_mcp_server failed: agent group not found.');
    return;
  }
  const validated = validateAddMcpPayload(content);
  if (!validated.ok) {
    rejectAddMcpRequest({
      session,
      context,
      reasonCode: validated.reasonCode,
      message: validated.message,
      metadata: validated.metadata,
    });
    return;
  }
  const { name: serverName, command, args, env } = validated.payload;

  const verdict = validateAddMcpShape(command, args);
  if (!verdict.ok) {
    rejectAddMcpRequest({
      session,
      context,
      reasonCode: 'dangerous_command_shape',
      message: verdict.reason,
      metadata: { argCount: args.length, envCount: Object.keys(env).length, envKeys: Object.keys(env).sort() },
    });
    log.warn('add_mcp_server: dangerous shape rejected', {
      agentGroupId: session.agent_group_id,
      reasonCode: 'dangerous_command_shape',
    });
    return;
  }

  let question: string;
  try {
    question = buildAddMcpQuestion(agentGroup.name, serverName, command, args, env);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    rejectAddMcpRequest({
      session,
      context,
      reasonCode: 'approval_card_too_large',
      message: `approval card exceeds ${MAX_MCP_CARD_BYTES} UTF-8 bytes`,
      metadata: { argCount: args.length, envCount: Object.keys(env).length, envKeys: Object.keys(env).sort() },
    });
    return;
  }

  await requestApproval({
    session,
    agentName: agentGroup.name,
    action: 'add_mcp_server',
    payload: {
      name: serverName,
      command,
      args,
      env,
    },
    title: 'Add MCP Request',
    question,
  });
}
