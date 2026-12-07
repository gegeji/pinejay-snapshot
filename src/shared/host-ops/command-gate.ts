import type { HostCommand } from '../contracts/host-command.js';
import { getDb } from '../db/connection.js';
import { assertUserRolesTablePresent } from '../../core/permissions/user-roles-presence.js';

export const PERMISSION_DENIED_TEXT = '这个操作只有管理员可以用。';

export type GateResult =
  { action: 'pass' } | { action: 'filter'; command: string } | { action: 'deny'; command: string };

export type ParsedHostCommand = {
  command: string;
  args: string;
};

export function parseHostCommand(text: string): ParsedHostCommand | null {
  const trimmed = text.trim();
  const rawToken = trimmed.split(/\s/, 1)[0] ?? '';
  const token = rawToken.toLowerCase();
  if (!token?.startsWith('/')) return null;
  return {
    command: token.replace(/@[a-z0-9_]+$/, ''),
    args: trimmed.slice(rawToken.length).trim(),
  };
}

const FILTERED_COMMANDS = new Set(['/start', '/help', '/login', '/logout', '/doctor', '/config', '/remote-control']);
const CONTAINER_ADMIN_COMMANDS = new Set(['/clear', '/resume', '/compact', '/context', '/cost', '/files']);

let hostCommands: ReadonlyMap<string, HostCommand> = new Map();

export function installHostCommands(commands: readonly HostCommand[]): void {
  const byName = new Map<string, HostCommand>();
  for (const command of commands) {
    if (!/^\/[a-z0-9][a-z0-9_]*$/.test(command?.name ?? '') || typeof command.handle !== 'function') {
      throw new Error(`Invalid Host command: ${String(command?.name)}`);
    }
    for (const spelling of [command.name, ...(command.aliases ?? [])]) {
      if (!/^\/[a-z0-9][a-z0-9_-]*$/.test(spelling)) throw new Error(`Invalid Host command: ${spelling}`);
      if (FILTERED_COMMANDS.has(spelling) || CONTAINER_ADMIN_COMMANDS.has(spelling)) {
        throw new Error(`Host command shadows a gate command: ${spelling}`);
      }
      if (byName.has(spelling)) throw new Error(`Duplicate Host command: ${spelling}`);
      byName.set(spelling, command);
    }
  }
  hostCommands = byName;
}

export function findHostCommand(text: string): { command: HostCommand; parsed: ParsedHostCommand } | null {
  const parsed = parseHostCommand(text);
  const command = parsed ? hostCommands.get(parsed.command) : undefined;
  return command && parsed ? { command, parsed } : null;
}

export function gateCommand(content: string, userId: string | null, agentGroupId: string): GateResult {
  let text: string;
  try {
    const parsed = JSON.parse(content);
    text = (parsed.text || '').trim();
  } catch {
    text = content.trim();
  }

  if (!text.startsWith('/')) return { action: 'pass' };

  const command = parseHostCommand(text)?.command;
  if (!command) return { action: 'pass' };

  if (FILTERED_COMMANDS.has(command)) return { action: 'filter', command };

  if (CONTAINER_ADMIN_COMMANDS.has(command) || hostCommands.get(command)?.adminOnly) {
    if (isAdmin(userId, agentGroupId)) {
      return { action: 'pass' };
    }
    return { action: 'deny', command };
  }

  return { action: 'pass' };
}

function isAdmin(userId: string | null, agentGroupId: string): boolean {
  if (!userId) return false;
  const db = getDb();
  if (!assertUserRolesTablePresent(db, 'command-gate')) return false;
  const row = db
    .prepare(
      `SELECT 1 FROM user_roles
       WHERE user_id = ?
         AND (role = 'owner' OR role = 'admin')
         AND (agent_group_id IS NULL OR agent_group_id = ?)
       LIMIT 1`,
    )
    .get(userId, agentGroupId);
  return row != null;
}
