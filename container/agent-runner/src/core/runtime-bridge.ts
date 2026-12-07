import { DISABLED_EXTENSIONS_ENV, ownerEnabled, parseDisabledExtensionsEnv } from '@shared/extension-features.js';

export const HOST_BRIDGE_ENV_KEYS = [
  'NANOCLAW_AGENT_GROUP_ID',
  'NANOCLAW_SESSION_ID',
  'NANOCLAW_CONTAINER_INCARNATION_ID',
  'NANOCLAW_UNAVAILABLE_CAPABILITIES',
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
  'ANTHROPIC_BASE_URL',
] as const;

export const HOST_BRIDGE_FORWARD_KEYS_ENV = 'NANOCLAW_HOST_BRIDGE_FORWARD_KEYS';

export function buildHostBridgeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const declared = (env[HOST_BRIDGE_FORWARD_KEYS_ENV] ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter((key) => /^[A-Z][A-Z0-9_]*$/.test(key));
  const out: Record<string, string> = {};
  for (const key of [...declared, ...HOST_BRIDGE_ENV_KEYS]) {
    const value = env[key];
    if (value) out[key] = value;
  }
  return out;
}

const VIDEO_NOTE_OWNER = 'video-transcription';
const WIDGET_NOTE_OWNER = 'widget';

export const WIDGET_CAMEL_CASE_TOOLS: readonly string[] = ['widgetRenderer', 'pieChart', 'barChart'];

function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

export function codexToolNamingNote(
  providerName: string,
  disabled: readonly string[] = parseDisabledExtensionsEnv(process.env[DISABLED_EXTENSIONS_ENV]),
): string {
  if (providerName !== 'codex') return '';
  const video = ownerEnabled(VIDEO_NOTE_OWNER, disabled);
  const widget = ownerEnabled(WIDGET_NOTE_OWNER, disabled);
  const examples = [
    '`mcp__nanoclaw__send_message`',
    '`mcp__nanoclaw__schedule_task`',
    '`mcp__nanoclaw__chronicle_query`',
    '`mcp__nanoclaw__chronicle_write`',
    ...(video
      ? [
          '`mcp__nanoclaw__transcribe_video`',
          '`mcp__nanoclaw__get_video_transcription_job`',
          '`mcp__nanoclaw__read_video_transcript`',
        ]
      : []),
  ];
  const camel = WIDGET_CAMEL_CASE_TOOLS.map((name) => `\`mcp__nanoclaw__${name}\``);
  const guessed = WIDGET_CAMEL_CASE_TOOLS.map((name) => `\`mcp__nanoclaw__${snakeCase(name)}\``);
  const naming =
    'Tool naming: NanoClaw MCP tools are exposed under their namespaced names ' +
    (widget
      ? `(e.g. ${examples.join(', ')}, and the widget tools ${camel.join(', ')} — ` +
        `note these remain camelCase, NOT ${guessed.join(', ')}). `
      : `(e.g. ${examples.join(', ')}). `) +
    'Call each by the exact name shown in ALL_TOOLS; do not strip the `mcp__nanoclaw__` prefix.';
  const transcription = video
    ? ' When a user asks to transcribe a Bilibili or YouTube URL, try `mcp__nanoclaw__transcribe_video` before anonymous page research.'
    : '';
  const visualization = widget
    ? '\n\n' +
      'Visualizations: whenever a request would be clearer as a visual — a timeline ' +
      '("用时间轴"/timeline), chart, diagram, comparison table, or any data ' +
      'visualization — you MUST call the `mcp__nanoclaw__widgetRenderer` tool to actually render it. ' +
      'This component IS available to you. CRITICAL: the chat surface renders ONLY ' +
      'the PNG that widgetRenderer produces — it does NOT render Markdown, ' +
      '```mermaid``` blocks, code fences, ASCII art, or HTML you put in your text ' +
      'reply. So emitting a ```mermaid timeline``` (or any code-block/ASCII diagram) ' +
      'reaches the user as useless raw source, NOT a picture. Do not do that. ' +
      'Instead pass real HTML/SVG to `mcp__nanoclaw__widgetRenderer` (you may use a chart/mermaid ' +
      'library INSIDE that HTML) so the user gets an actual image. Never describe the ' +
      'visual in prose or claim it is "已渲染"/"rendered"/"unavailable" without first ' +
      'calling `mcp__nanoclaw__widgetRenderer`. Fall back to text only if the tool call itself errors.'
    : '';
  return naming + transcription + visualization;
}
