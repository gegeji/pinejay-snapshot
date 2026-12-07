import { getModelConnections, type ApiConnectionInput } from '../../../shared/credentials/model-connections.js';
import type { CallerContext } from '../../../shared/contracts/shared/ncl-frame.js';
import type { CliResource } from '../../../shared/contracts/cli-resource.js';

function requireHost(ctx: CallerContext): void {
  if (ctx.caller !== 'host') throw new Error('Model API configuration is available only through the Host CLI');
}

function parseConnection(raw: Record<string, unknown>): ApiConnectionInput {
  if (typeof raw.id !== 'string') throw new Error('--id is required');
  if (raw.runtime !== undefined && raw.runtime !== 'claude' && raw.runtime !== 'codex')
    throw new Error('--runtime must be claude or codex');
  if (raw.base_url !== undefined && typeof raw.base_url !== 'string') throw new Error('--base-url requires a value');
  if (raw.api_key !== undefined && typeof raw.api_key !== 'string') throw new Error('API key must be text');
  return {
    id: raw.id,
    runtime: raw.runtime,
    baseUrl: raw.base_url as string | undefined,
    apiKey: raw.api_key as string | undefined,
  };
}

export const apiResource: CliResource = {
  name: 'api',
  plural: 'api',
  table: 'api_outlets',
  idColumn: 'id',
  columns: [],
  operations: {},
  description: 'Host model API services. Configure the address and credential together, then query the loaded state.',
  customOperations: {
    list: {
      access: 'open',
      description: 'Host only: show loaded API services and credential availability, without secret values.',
      handler: async (_args, ctx) => {
        requireHost(ctx);
        return getModelConnections().list();
      },
    },
    configure: {
      access: 'open',
      description:
        'Host only: --id <service> --runtime claude|codex --base-url <URL> --key-file <path>. Existing services allow partial updates. Applies to the next request.',
      handler: async (args, ctx) => {
        requireHost(ctx);
        return getModelConnections().configure(parseConnection(args));
      },
    },
    reload: {
      access: 'open',
      description: 'Host only: reload saved model services and credentials together without restarting the Host.',
      handler: async (_args, ctx) => {
        requireHost(ctx);
        return getModelConnections().reload();
      },
    },
  },
};
