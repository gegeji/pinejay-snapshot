import { describe, expect, it } from 'bun:test';

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { registeredModuleTools } from '../shared/mcp-tools/server.js';
import {
  buildHostBridgeEnv,
  codexToolNamingNote,
  HOST_BRIDGE_ENV_KEYS,
  WIDGET_CAMEL_CASE_TOOLS,
} from './runtime-bridge.js';

describe('buildHostBridgeEnv', () => {
  it('forwards the provider-independent host endpoints the host injected', () => {
    const env = {
      NANOCLAW_HOST_BRIDGE_FORWARD_KEYS:
        'NANOCLAW_HOST_CHRONICLE_URL,NANOCLAW_CHRONICLE_BEARER,NANOCLAW_HOST_FEED_URL,NANOCLAW_HOST_WIDGET_URL,NANOCLAW_WIDGET_WRITE_BEARER,NANOCLAW_HOST_WEATHER_URL,NANOCLAW_HOST_SERVICE_BEARER',
      NANOCLAW_HOST_CHRONICLE_URL: 'http://gateway.test:4321/chronicle',
      NANOCLAW_HOST_FEED_URL: 'http://gateway.test:4321/feed',
      NANOCLAW_HOST_WEATHER_URL: 'http://gateway.test:4321/weather-alerts',
      NANOCLAW_HOST_WIDGET_URL: 'http://gateway.test:4321/widgets',
      NANOCLAW_WIDGET_WRITE_BEARER: 'widget-bearer',
      NANOCLAW_HOST_SERVICE_BEARER: 'service-bearer',
      NANOCLAW_CHRONICLE_BEARER: 'bearer-xyz',
      UNRELATED: 'should-not-leak',
    } as NodeJS.ProcessEnv;

    expect(buildHostBridgeEnv(env)).toEqual({
      NANOCLAW_HOST_CHRONICLE_URL: 'http://gateway.test:4321/chronicle',
      NANOCLAW_HOST_FEED_URL: 'http://gateway.test:4321/feed',
      NANOCLAW_HOST_WEATHER_URL: 'http://gateway.test:4321/weather-alerts',
      NANOCLAW_HOST_WIDGET_URL: 'http://gateway.test:4321/widgets',
      NANOCLAW_WIDGET_WRITE_BEARER: 'widget-bearer',
      NANOCLAW_HOST_SERVICE_BEARER: 'service-bearer',
      NANOCLAW_CHRONICLE_BEARER: 'bearer-xyz',
    });
  });

  it('forwards extension service keys only when the host declared them', () => {
    const env = {
      NANOCLAW_HOST_CHRONICLE_URL: 'http://gateway.test:4321/chronicle',
      NANOCLAW_CHRONICLE_BEARER: 'bearer-xyz',
    } as NodeJS.ProcessEnv;
    expect(buildHostBridgeEnv(env)).toEqual({});
    expect(
      buildHostBridgeEnv({
        ...env,
        NANOCLAW_HOST_BRIDGE_FORWARD_KEYS: ' NANOCLAW_HOST_CHRONICLE_URL ,bad-name,,PATH=x',
      } as NodeJS.ProcessEnv),
    ).toEqual({ NANOCLAW_HOST_CHRONICLE_URL: 'http://gateway.test:4321/chronicle' });
  });

  it('keeps ANTHROPIC_BASE_URL as a legacy fallback but drops empty values', () => {
    const env = {
      ANTHROPIC_BASE_URL: 'http://gateway.test:4321/zenmux',
      NANOCLAW_HOST_FEED_URL: '',
    } as NodeJS.ProcessEnv;
    const out = buildHostBridgeEnv(env);
    expect(out).toEqual({ ANTHROPIC_BASE_URL: 'http://gateway.test:4321/zenmux' });
    expect('NANOCLAW_HOST_FEED_URL' in out).toBe(false);
  });

  it('returns an empty object when no host-bridge keys are present', () => {
    expect(buildHostBridgeEnv({} as NodeJS.ProcessEnv)).toEqual({});
  });

  it('declares ANTHROPIC_BASE_URL last so explicit endpoints take precedence in host-fetch', () => {
    expect(HOST_BRIDGE_ENV_KEYS[HOST_BRIDGE_ENV_KEYS.length - 1]).toBe('ANTHROPIC_BASE_URL');
  });

  it('forwards NANOCLAW_AGENT_GROUP_ID/SESSION_ID so widgetRenderer works under codex', () => {
    expect(HOST_BRIDGE_ENV_KEYS).toContain('NANOCLAW_AGENT_GROUP_ID');
    expect(HOST_BRIDGE_ENV_KEYS).toContain('NANOCLAW_SESSION_ID');
    const out = buildHostBridgeEnv({
      NANOCLAW_AGENT_GROUP_ID: 'chronicle_web_agent',
      NANOCLAW_SESSION_ID: 'sess-abc',
    } as NodeJS.ProcessEnv);
    expect(out).toEqual({ NANOCLAW_AGENT_GROUP_ID: 'chronicle_web_agent', NANOCLAW_SESSION_ID: 'sess-abc' });
  });

  it('forwards the egress proxy route so MCP children reach model hosts under codex', () => {
    const out = buildHostBridgeEnv({
      HTTPS_PROXY: 'http://host.docker.internal:7890',
      NO_PROXY: 'host.docker.internal,localhost',
    } as NodeJS.ProcessEnv);
    expect(out).toEqual({
      HTTPS_PROXY: 'http://host.docker.internal:7890',
      NO_PROXY: 'host.docker.internal,localhost',
    });
  });

  it('forwards the container incarnation so the Codex MCP child accepts current_turn', () => {
    expect(HOST_BRIDGE_ENV_KEYS).toContain('NANOCLAW_CONTAINER_INCARNATION_ID');
    const out = buildHostBridgeEnv({
      NANOCLAW_CONTAINER_INCARNATION_ID: 'inc-current-turn-1',
    } as NodeJS.ProcessEnv);
    expect(out).toEqual({ NANOCLAW_CONTAINER_INCARNATION_ID: 'inc-current-turn-1' });
  });

  it('forwards nMem, browser-gateway, video and image keys only as the host declared them', () => {
    const env: Record<string, string> = {
      NANOCLAW_NMEM_CAPABILITY: 'curate',
      NMEM_API_URL: 'http://gateway.test:14242',
      NMEM_API_KEY: 'secret',
      NANOCLAW_HOST_BROWSER_GATEWAY_URL: 'http://192.0.2.11:3001/browser-gateway',
      NANOCLAW_BROWSER_GATEWAY_BEARER: 'bg-bearer-xyz',
      NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL: 'http://gateway/video-transcription',
      NANOCLAW_VIDEO_TRANSCRIPTION_BEARER: 'video-bearer',
      NANOCLAW_HOST_IMAGE_GENERATION_URL: 'http://gateway/image-generation',
      NANOCLAW_IMAGE_GENERATION_BEARER: 'image-bearer',
    };
    for (const key of Object.keys(env)) expect(HOST_BRIDGE_ENV_KEYS as readonly string[]).not.toContain(key);
    expect(buildHostBridgeEnv(env)).toEqual({});
    expect(buildHostBridgeEnv({ ...env, NANOCLAW_HOST_BRIDGE_FORWARD_KEYS: Object.keys(env).join(',') })).toEqual(env);
  });

  it('forwards the weather endpoint and bearer only as declared extension service keys', () => {
    expect(HOST_BRIDGE_ENV_KEYS).not.toContain('NANOCLAW_HOST_WEATHER_URL');
    expect(HOST_BRIDGE_ENV_KEYS).not.toContain('NANOCLAW_HOST_SERVICE_BEARER');
    const env = {
      NANOCLAW_HOST_WEATHER_URL: 'http://192.0.2.11:3001/weather-alerts',
      NANOCLAW_HOST_SERVICE_BEARER: 'weather-bearer',
    } as NodeJS.ProcessEnv;
    expect(buildHostBridgeEnv(env)).toEqual({});
    expect(
      buildHostBridgeEnv({
        ...env,
        NANOCLAW_HOST_BRIDGE_FORWARD_KEYS: 'NANOCLAW_HOST_WEATHER_URL,NANOCLAW_HOST_SERVICE_BEARER',
      }),
    ).toEqual({
      NANOCLAW_HOST_WEATHER_URL: 'http://192.0.2.11:3001/weather-alerts',
      NANOCLAW_HOST_SERVICE_BEARER: 'weather-bearer',
    });
  });
});

describe('codexToolNamingNote of disabled extensions', () => {
  it('leaves out the video and widget notes when their extensions are disabled', () => {
    const full = codexToolNamingNote('codex', []);
    expect(full).toContain('widgetRenderer');
    expect(full).toContain('read_video_transcript');
    const noWidget = codexToolNamingNote('codex', ['widget']);
    expect(noWidget).not.toContain('widgetRenderer');
    expect(noWidget).toContain('read_video_transcript');
    const neither = codexToolNamingNote('codex', ['widget', 'video-transcription']);
    expect(neither).not.toContain('widgetRenderer');
    expect(neither).not.toContain('transcribe_video');
    expect(neither).toContain('mcp__nanoclaw__chronicle_write');
  });
});

describe('codexToolNamingNote', () => {
  it('tells codex groups to use the namespaced MCP tool names exposed by the current app-server', () => {
    const note = codexToolNamingNote('codex');
    expect(note).not.toContain('BARE names');
    expect(note).toContain('mcp__nanoclaw__chronicle_query');
    expect(note).toContain('mcp__nanoclaw__transcribe_video');
    expect(note).toContain('mcp__nanoclaw__get_video_transcription_job');
    expect(note).toContain('mcp__nanoclaw__read_video_transcript');
    expect(note).toContain('before anonymous page research');
  });

  it('does not forward a widget reviewer credential; the Host runs the reviewer', () => {
    expect(
      buildHostBridgeEnv({
        NANOCLAW_WIDGET_REVIEWER_BASE_URL: 'http://gateway/claude-oauth',
        NANOCLAW_WIDGET_REVIEWER_TOKEN: 'per-container-bearer',
      } as NodeJS.ProcessEnv),
    ).toEqual({});
  });

  it('names widgetRenderer by its exact namespaced camelCase name and nudges codex to use it', () => {
    const note = codexToolNamingNote('codex');
    expect(note).toContain('widgetRenderer');
    expect(note).toContain('camelCase');
    expect(note).toContain('timeline');
    expect(note).toContain('mermaid');
  });

  it('names every camelCase tool the widget modules register, with its snake_case guess refused', async () => {
    const dir = join(import.meta.dir, '../shared/mcp-tools');
    const widgetModules = readdirSync(dir).filter(
      (file) =>
        file.endsWith('.ts') &&
        !file.endsWith('.test.ts') &&
        /registerModuleTools\(\s*'[\w-]+',\s*'widget'/.test(readFileSync(join(dir, file), 'utf8')),
    );
    expect(widgetModules).toContain('charts.ts');
    for (const file of widgetModules) await import(join(dir, file));
    const registered = registeredModuleTools();
    const camelCase = widgetModules
      .flatMap((file) => registered[file.replace(/\.ts$/, '')] ?? [])
      .filter((name) => /[A-Z]/.test(name));
    expect([...camelCase].sort()).toEqual([...WIDGET_CAMEL_CASE_TOOLS].sort());
    const note = codexToolNamingNote('codex', []);
    for (const name of camelCase) {
      expect(note).toContain(`\`mcp__nanoclaw__${name}\``);
    }
    expect(note).toContain('`mcp__nanoclaw__pie_chart`');
    expect(note).toContain('`mcp__nanoclaw__bar_chart`');
    expect(codexToolNamingNote('codex', ['widget'])).not.toContain('pieChart');
  });

  it('is empty for non-codex providers (Claude uses the namespaced names)', () => {
    expect(codexToolNamingNote('claude')).toBe('');
    expect(codexToolNamingNote('gemini')).toBe('');
    expect(codexToolNamingNote('opencode')).toBe('');
  });
});
