import type { SwitchableChannel, SwitchResult } from './index.js';

export type ChCommand = { kind: 'list' } | { kind: 'switch'; selector: string } | { kind: 'help' };

const CH_PREFIX = /^\/ch(\s|$)/i;

export function parseChCommand(raw: string): ChCommand | null {
  const trimmed = raw.trim();
  if (!CH_PREFIX.test(trimmed)) return null;

  const tail = trimmed.replace(/^\/ch\s*/i, '');
  if (tail === '') return { kind: 'list' };
  if (tail.toLowerCase() === 'help') return { kind: 'help' };
  return { kind: 'switch', selector: tail };
}

const MAX_ECHO_LENGTH = 80;

function echo(input: string): string {
  const chars = Array.from(input);
  return chars.length <= MAX_ECHO_LENGTH ? input : `${chars.slice(0, MAX_ECHO_LENGTH).join('')}…`;
}

function formatEntry(channel: SwitchableChannel): string {
  return `${channel.index}. ${channel.name}`;
}

const SWITCH_HINT = '/ch <序号> 或 /ch <名字> 切换';

export function formatList(channels: SwitchableChannel[]): string {
  if (channels.length === 0) return formatNoChannels();
  const current = channels.find((c) => c.isCurrent);
  const header = current ? `当前: ${formatEntry(current)}` : '当前: (未绑定)';
  const body = channels
    .map((c) => `${c.isCurrent ? '*' : ' '} ${formatEntry(c)}${c.isCurrent ? ' (当前)' : ''}`)
    .join('\n');
  return `${header}\n可用（${SWITCH_HINT}）:\n${body}`;
}

export function formatSwitch(result: Extract<SwitchResult, { ok: true }>): string {
  if (result.unchanged) return `已经在 ${result.current}`;
  if (result.previous === null) return `已绑定到 ${result.current}`;
  return `已绑定到 ${result.current}（之前: ${result.previous}）`;
}

export function formatNotFound(requested: string, suggestions: SwitchableChannel[], total: number): string {
  if (total === 0) return formatNoChannels();
  const lines = [`没有 logical_channel "${echo(requested)}"。`];
  if (suggestions.length > 0) {
    lines.push('相近的:', ...suggestions.map((c) => `  ${formatEntry(c)}`));
  }
  lines.push(`发 /ch 查看全部 ${total} 个，${SWITCH_HINT}`);
  return lines.join('\n');
}

export function formatAmbiguous(requested: string, candidates: SwitchableChannel[]): string {
  const lines = candidates.map((c) => {
    const notes = [`创建于 ${c.createdAt.slice(0, 10)}`, ...(c.isCurrent ? ['当前'] : [])].join('，');
    return `  ${formatEntry(c)}（${notes}）`;
  });
  return [`"${echo(requested)}" 匹配到 ${candidates.length} 个 logical_channel，没有切换。用序号选择:`, ...lines].join(
    '\n',
  );
}

export function formatIndexOutOfRange(index: number, total: number): string {
  if (total === 0) return formatNoChannels();
  return `没有序号 ${index}，当前共 ${total} 个。发 /ch 查看列表`;
}

export function formatNoChannels(): string {
  return '当前没有任何 logical_channel。先用 /manage-channels 建一条';
}

export function formatHelp(): string {
  return [
    '/ch          列出可用的 logical_channels（带序号）',
    '/ch <name>   按名字切换，名字可含空格、中文和标点，不分大小写',
    '/ch <n>      按 /ch 列表里的序号切换；有渠道就叫这个数字时按名字',
    '/ch #<n>     总是按序号切换；名字叫 help 的渠道也用它选',
    '/ch help     这条帮助',
  ].join('\n');
}
