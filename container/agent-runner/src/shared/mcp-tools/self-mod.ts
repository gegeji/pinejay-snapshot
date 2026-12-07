import { writeMessageOut } from '../../core/db/messages-out.js';
import { newId } from '@shared/ids.js';
import { registerModuleTools } from './server.js';
import { z } from 'zod';

import { defineTool, err, ok } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return newId('msg');
}

const APT_RE = /^[a-z0-9][a-z0-9._+-]*$/;
const NPM_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const MAX_PACKAGES = 20;

export const installPackages = defineTool({
  name: 'install_packages',
  description:
    'Install apt and/or npm packages into YOUR per-agent container image. Requires admin approval; fire-and-forget. On approval, the image is rebuilt and the container is restarted automatically.',
  input: z.object({
    apt: z.array(z.string()).optional().describe('apt packages to install (names only, no version specs or flags)'),
    npm: z.array(z.string()).optional().describe('npm packages to install globally (names only, no version specs)'),
    reason: z.string().optional().describe('Why these packages are needed'),
  }),
  async handler(input) {
    const apt = input.apt ?? [];
    const npm = input.npm ?? [];
    if (apt.length === 0 && npm.length === 0) return err('At least one apt or npm package is required');
    if (apt.length + npm.length > MAX_PACKAGES) return err(`Maximum ${MAX_PACKAGES} packages per request`);

    const invalidApt = apt.find((p) => !APT_RE.test(p));
    if (invalidApt)
      return err(`Invalid apt package name: "${invalidApt}". Only lowercase letters, digits, and ._+- allowed.`);
    const invalidNpm = npm.find((p) => !NPM_RE.test(p));
    if (invalidNpm) return err(`Invalid npm package name: "${invalidNpm}". No version specs or shell characters.`);

    const requestId = generateId();
    writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'install_packages',
        apt,
        npm,
        reason: input.reason || '',
      }),
    });

    log(`install_packages: ${requestId} → apt=[${apt.join(',')}] npm=[${npm.join(',')}]`);
    return ok(`Package install request submitted. You will be notified when admin approves or rejects.`);
  },
});

export const addMcpServer = defineTool({
  name: 'add_mcp_server',
  description:
    'Wire an EXISTING third-party MCP server into YOUR per-agent runtime config — you must already know the exact `command` + `args` to invoke it (e.g. `npx @modelcontextprotocol/server-github`). Requires admin approval; fire-and-forget.',
  input: z.object({
    name: z.string().describe('MCP server name (unique identifier)'),
    command: z.string().describe('Command to run the MCP server'),
    args: z.array(z.string()).optional().describe('Command arguments'),
    env: z.record(z.string(), z.unknown()).optional().describe('Environment variables for the server'),
  }),
  async handler({ name, command, args: commandArgs, env }) {
    if (!name || !command) return err('name and command are required');

    const requestId = generateId();
    writeMessageOut({
      id: requestId,
      kind: 'system',
      content: JSON.stringify({
        action: 'add_mcp_server',
        name,
        command,
        args: commandArgs ?? [],
        env: env ?? {},
      }),
    });

    log(`add_mcp_server: ${requestId} → "${name}" (${command})`);
    return ok(`MCP server request submitted. You will be notified when admin approves or rejects.`);
  },
});

registerModuleTools('self-mod', 'self-mod', [installPackages, addMcpServer]);
