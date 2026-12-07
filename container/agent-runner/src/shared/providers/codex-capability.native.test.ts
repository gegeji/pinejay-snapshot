import { expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { initializeDeploymentCapabilities } from '../../core/deployment-capabilities.js';
import { buildCodexThreadParams } from './codex.js';

test.skipIf(process.env.NANOCLAW_TEST_NATIVE_CODEX !== '1')(
  'native Codex restores the capability PATH after a login-shell snapshot',
  async () => {
    for (const applyPolicy of [false, true]) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-capability-'));
      const env = { ...process.env, CODEX_HOME: home, NANOCLAW_UNAVAILABLE_CAPABILITIES: 'browser' };
      initializeDeploymentCapabilities(env);
      console.error(`Native capability fixture ${applyPolicy ? 'policy' : 'baseline'} artifacts: ${home}`);
      type ToolOutput = { type: string; call_id: string; output: string };
      let outputs: ToolOutput[] = [];
      let snapshotReplaced = false;
      const server = Bun.serve({
        port: 0,
        async fetch(request) {
          const body = await request.text();
          fs.appendFileSync(
            path.join(home, 'requests.jsonl'),
            JSON.stringify({ method: request.method, url: request.url, body }) + '\n',
          );
          if (request.method !== 'POST' || new URL(request.url).pathname !== '/v1/responses') {
            return new Response('Not found', { status: 404 });
          }
          outputs = (JSON.parse(body).input ?? []).filter(
            (item: ToolOutput) => item.type === 'function_call_output' && item.call_id.startsWith('fixture_'),
          );
          const last = outputs.at(-1);
          const session = last?.output.match(/Process running with session ID (\d+)/)?.[1];
          const warmupFinished =
            last?.call_id.startsWith('fixture_warmup') && /Process exited with code 0/.test(last.output);
          if (warmupFinished && !snapshotReplaced) {
            const directory = path.join(home, 'shell_snapshots');
            const deadline = Date.now() + 10_000;
            let snapshots: string[] = [];
            while (snapshots.length === 0 && Date.now() < deadline) {
              snapshots = fs.existsSync(directory)
                ? fs.readdirSync(directory).filter((file) => file.endsWith('.sh'))
                : [];
              if (snapshots.length === 0) await Bun.sleep(50);
            }
            if (snapshots.length === 0) throw new Error('Codex did not capture a shell snapshot');
            for (const snapshot of snapshots) {
              fs.writeFileSync(
                path.join(directory, snapshot),
                'export PATH=/usr/bin:/bin\nexport CAPABILITY_SNAPSHOT_MARKER=restored\n',
              );
            }
            snapshotReplaced = true;
          }
          const group = last?.call_id.startsWith('fixture_probe') || warmupFinished ? 'probe' : 'warmup';
          const probeFinished =
            last?.call_id.startsWith('fixture_probe') && /Process exited with code \d+/.test(last.output);
          const step = outputs.length;
          const item = !probeFinished
            ? {
                id: `fc_${step}`,
                type: 'function_call',
                name: session ? 'write_stdin' : 'exec_command',
                call_id: `fixture_${group}_${step}`,
                arguments: JSON.stringify(
                  session
                    ? {
                        session_id: Number(session),
                        chars: '',
                        yield_time_ms: 1000,
                        max_output_tokens: 500,
                      }
                    : {
                        cmd:
                          group === 'warmup'
                            ? 'printf warmup'
                            : 'printf "snapshot=%s\\n" "$CAPABILITY_SNAPSHOT_MARKER"; /bin/sleep 2; agent-browser --version',
                        yield_time_ms: 1000,
                        max_output_tokens: 500,
                      },
                ),
              }
            : {
                id: 'msg_done',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'done' }],
              };
          const events = [
            { type: 'response.created', response: { id: `resp_${step}` } },
            { type: 'response.output_item.added', output_index: 0, item },
            { type: 'response.output_item.done', output_index: 0, item },
            {
              type: 'response.completed',
              response: {
                id: `resp_${step}`,
                status: 'completed',
                output: [item],
                usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
              },
            },
          ];
          return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      });
      const overrides: Record<string, unknown> = {
        approval_policy: 'never',
        model: 'fixture',
        model_provider: 'fixture',
        'model_providers.fixture': {
          name: 'fixture',
          base_url: `http://127.0.0.1:${server.port}/v1`,
          wire_api: 'responses',
        },
        'features.shell_snapshot': true,
        'features.shell_snapshot_v2': false,
        'features.code_mode': false,
        'features.code_mode_only': false,
        'features.plugins': false,
      };
      const config = buildCodexThreadParams({ model: 'fixture', cwd: home, env }).config;
      if (applyPolicy) overrides.shell_environment_policy = config!.shell_environment_policy;
      function flags(values: Record<string, unknown>, prefix = ''): string[] {
        return Object.entries(values).flatMap(([key, value]) => {
          const name = prefix ? `${prefix}.${key}` : key;
          return value && typeof value === 'object'
            ? flags(value as Record<string, unknown>, name)
            : ['-c', `${name}=${JSON.stringify(value)}`];
        });
      }
      const child = Bun.spawn(
        [
          'codex',
          'exec',
          '--json',
          '--ephemeral',
          '--skip-git-repo-check',
          '-C',
          home,
          '-s',
          'danger-full-access',
          ...flags(overrides),
          'Run the read-only shell fixture.',
        ],
        { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
      );
      const timeout = setTimeout(() => child.kill(), 25_000);
      try {
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        fs.writeFileSync(path.join(home, 'stdout.jsonl'), stdout);
        fs.writeFileSync(path.join(home, 'stderr.log'), stderr);
        expect(await child.exited, stderr).toBe(0);
        const completed = stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === 'item.completed' && event.item.type === 'command_execution');
        const result = completed.find((event) => event.item.command.includes('agent-browser --version'))?.item;
        const probeOutputs = outputs.filter((output) => output.call_id.startsWith('fixture_probe'));
        const fullOutput = probeOutputs.map((output) => output.output.split('Output:\n')[1] ?? '').join('');
        expect(probeOutputs.length).toBeGreaterThan(1);
        expect(probeOutputs.some((output) => output.output.includes('Process running with session ID'))).toBe(true);
        expect(probeOutputs.at(-1)?.output).toContain(`Process exited with code ${applyPolicy ? 69 : 127}`);
        expect(fullOutput).toContain('snapshot=restored');
        expect(result.exit_code).toBe(applyPolicy ? 69 : 127);
        expect(fullOutput).toContain(
          applyPolicy ? 'Browser invocation is not provided by this deployment' : 'command not found',
        );
      } finally {
        clearTimeout(timeout);
        child.kill();
        server.stop(true);
      }
    }
  },
  60_000,
);
