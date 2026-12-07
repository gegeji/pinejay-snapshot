import { describe, expect, it } from 'vitest';

import type { CliResource } from '../../../shared/contracts/cli-resource.js';
import { defineHostExtension } from '../../../shared/contracts/host-extension.js';
import { composeHostExtensions } from '../compose.js';

function resource(plural: string, extra: Partial<CliResource> = {}): CliResource {
  return {
    name: plural.replace(/s$/, ''),
    plural,
    table: plural,
    description: `${plural} fixture`,
    idColumn: 'id',
    columns: [{ name: 'id', type: 'string', description: 'Id.', generated: true }],
    operations: { list: 'open' },
    ...extra,
  };
}

function extension(id: string, setup: Parameters<typeof defineHostExtension>[0]['setup']) {
  return defineHostExtension({ id, setup });
}

const compose = (...extensions: ReturnType<typeof extension>[]) =>
  composeHostExtensions(extensions, { recordEvent: () => 'event' });

describe('registerCliResource / registerCliCommand', () => {
  it('collects resources and commands in extension order', () => {
    const runtime = compose(
      extension('a', (api) => api.registerCliResource(resource('widgets'))),
      extension('b', (api) =>
        api.registerCliCommand({
          name: 'ping',
          description: 'Ping.',
          access: 'open',
          parseArgs: () => ({}),
          handler: async () => 'pong',
        }),
      ),
    );
    expect(runtime.cliResources.map((entry) => [entry.extensionId, entry.resource.plural])).toEqual([['a', 'widgets']]);
    expect(runtime.cliCommands.map((entry) => [entry.extensionId, entry.command.name])).toEqual([['b', 'ping']]);
  });

  it('refuses the same resource from two extensions', () => {
    expect(() =>
      compose(
        extension('a', (api) => api.registerCliResource(resource('widgets'))),
        extension('b', (api) => api.registerCliResource(resource('widgets'))),
      ),
    ).toThrow(/Duplicate CLI resource: widgets/);
  });

  it('refuses a command another resource already expands to', () => {
    expect(() =>
      compose(
        extension('a', (api) => api.registerCliResource(resource('widgets'))),
        extension('b', (api) =>
          api.registerCliCommand({
            name: 'widgets-list',
            description: 'Clash.',
            access: 'open',
            parseArgs: () => ({}),
            handler: async () => null,
          }),
        ),
      ),
    ).toThrow(/Duplicate CLI command: widgets-list/);
  });

  it('refuses two resources whose verbs expand to the same command name', () => {
    const verb = { access: 'open' as const, description: 'verb', handler: async () => null };
    expect(() =>
      compose(
        extension('a', (api) =>
          api.registerCliResource(resource('foo', { operations: {}, customOperations: { 'bar-baz': verb } })),
        ),
        extension('b', (api) =>
          api.registerCliResource(resource('foo-bar', { operations: {}, customOperations: { baz: verb } })),
        ),
      ),
    ).toThrow(/Duplicate CLI command: foo-bar-baz/);
  });

  it('keeps the core help commands to the core', () => {
    const command = (name: string) => ({
      name,
      description: 'Clash.',
      access: 'open' as const,
      parseArgs: () => ({}),
      handler: async () => null,
    });
    expect(() => compose(extension('a', (api) => api.registerCliCommand(command('help'))))).toThrow(
      /Duplicate CLI command: help/,
    );
    expect(() =>
      compose(
        extension('a', (api) => api.registerCliResource(resource('widgets'))),
        extension('b', (api) => api.registerCliCommand(command('widgets-help'))),
      ),
    ).toThrow(/Duplicate CLI command: widgets-help/);
  });
});
