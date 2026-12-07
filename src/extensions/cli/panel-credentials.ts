import { defineCliCommand, type CliCommand } from '../../shared/contracts/cli-resource.js';
import type { CallerContext } from '../../shared/contracts/shared/ncl-frame.js';
import {
  agentCredentialAudit,
  agentCredentialFile,
  issueAgentCredential,
  listAgentCredentials,
  revokeAgentCredential,
  revokeAllAgentCredentials,
} from '../../shared/runtime-board/agent-credentials.js';

function operatorOnly(ctx: CallerContext): void {
  if (ctx.caller !== 'host') throw new Error('Only the operator can manage panel credentials');
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function panelCredentialCommands(file: () => string = () => agentCredentialFile()): CliCommand[] {
  return [
    defineCliCommand({
      name: 'panel-credentials-issue',
      description:
        'Issue a panel credential for one agent: --name <agent name> --scope read|write. The secret is shown once; ' +
        'the agent sends it as "Authorization: Bearer <secret>" to the local panel listener.',
      access: 'hidden',
      parseArgs: (raw) => ({ name: raw.name, scope: raw.scope }),
      handler: async (args, ctx) => {
        operatorOnly(ctx);
        return issueAgentCredential(file(), { name: args.name, scope: args.scope, createdBy: 'operator' });
      },
    }),
    defineCliCommand({
      name: 'panel-credentials-list',
      description: 'The panel credentials with name, scope, created, last used and revoked times, without secrets.',
      access: 'hidden',
      parseArgs: () => ({}),
      handler: async (_args, ctx) => {
        operatorOnly(ctx);
        return { credentials: listAgentCredentials(file()) };
      },
    }),
    defineCliCommand({
      name: 'panel-credentials-revoke',
      description: 'Revoke one panel credential at once: --id <credential id>.',
      access: 'hidden',
      parseArgs: (raw) => ({ id: text(raw.id) }),
      handler: async (args, ctx) => {
        operatorOnly(ctx);
        if (!args.id) throw new Error('--id <credential id> is required; list them with panel-credentials list');
        return { credential: revokeAgentCredential(file(), args.id) };
      },
    }),
    defineCliCommand({
      name: 'panel-credentials-revoke-all',
      description: 'Revoke every active panel credential at once: --confirm. Browser use of the panel is unaffected.',
      access: 'hidden',
      parseArgs: (raw) => ({ confirm: raw.confirm === true || raw.confirm === 'true' }),
      handler: async (args, ctx) => {
        operatorOnly(ctx);
        if (!args.confirm) throw new Error('Add --confirm to revoke every panel credential');
        return { revoked: revokeAllAgentCredentials(file()) };
      },
    }),
    defineCliCommand({
      name: 'panel-credentials-audit',
      description:
        'The newest requests made with one panel credential: time, method, path and status, no bodies: ' +
        '--id <credential id> [--limit <N>, default 50].',
      access: 'hidden',
      parseArgs: (raw) => ({ id: text(raw.id), limit: raw.limit === undefined ? 50 : Number(raw.limit) }),
      handler: async (args, ctx) => {
        operatorOnly(ctx);
        if (!args.id) throw new Error('--id <credential id> is required; list them with panel-credentials list');
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 50;
        return { requests: agentCredentialAudit(file(), args.id, limit) };
      },
    }),
  ];
}
