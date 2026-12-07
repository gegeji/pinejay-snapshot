type PreviewLocale = 'zh-CN' | 'zh-HK' | 'en' | 'ja';

interface PreviewCopy {
  status: { ok: string; failed: string; running: string };
  withDetail: string;
  tools: Record<string, string>;
  elapsed: string;
  seconds: string;
  minutes: string;
  done: string;
  interrupted: string;
}

export const streamingPreviewCopy: Record<PreviewLocale, PreviewCopy> = {
  'zh-CN': {
    status: { ok: '完成', failed: '失败', running: '进行中' },
    withDetail: '{label}：{detail}',
    elapsed: '正在处理，已用 {time}',
    seconds: '{s} 秒',
    minutes: '{m} 分 {s} 秒',
    done: '已完成',
    interrupted: '服务重启，已中断，稍后重新处理',
    tools: {
      Bash: '运行命令',
      Read: '读取文件',
      Write: '写入文件',
      Edit: '修改文件',
      Grep: '搜索内容',
      Glob: '查找文件',
      WebSearch: '搜索网页',
      WebFetch: '读取网页',
      Task: '子任务',
      Agent: '子任务',
    },
  },
  'zh-HK': {
    status: { ok: '完成', failed: '失敗', running: '進行中' },
    withDetail: '{label}：{detail}',
    elapsed: '正在處理，已用 {time}',
    seconds: '{s} 秒',
    minutes: '{m} 分 {s} 秒',
    done: '已完成',
    interrupted: '服務重啟，已中斷，稍後重新處理',
    tools: {
      Bash: '執行指令',
      Read: '讀取檔案',
      Write: '寫入檔案',
      Edit: '修改檔案',
      Grep: '搜尋內容',
      Glob: '尋找檔案',
      WebSearch: '搜尋網頁',
      WebFetch: '讀取網頁',
      Task: '子任務',
      Agent: '子任務',
    },
  },
  en: {
    status: { ok: 'Done', failed: 'Failed', running: 'Running' },
    withDetail: '{label}: {detail}',
    elapsed: 'Working, {time} elapsed',
    seconds: '{s}s',
    minutes: '{m}m {s}s',
    done: 'Done',
    interrupted: 'Service restarted. Interrupted, will retry shortly.',
    tools: {
      Bash: 'Run command',
      Read: 'Read file',
      Write: 'Write file',
      Edit: 'Edit file',
      Grep: 'Search content',
      Glob: 'Find files',
      WebSearch: 'Search the web',
      WebFetch: 'Read web page',
      Task: 'Subtask',
      Agent: 'Subtask',
    },
  },
  ja: {
    status: { ok: '完了', failed: '失敗', running: '実行中' },
    withDetail: '{label}：{detail}',
    elapsed: '処理中、経過 {time}',
    seconds: '{s}秒',
    minutes: '{m}分{s}秒',
    done: '完了',
    interrupted: 'サービス再起動のため中断しました。後ほど再処理します。',
    tools: {
      Bash: 'コマンド実行',
      Read: 'ファイル読み込み',
      Write: 'ファイル書き込み',
      Edit: 'ファイル編集',
      Grep: '内容を検索',
      Glob: 'ファイル検索',
      WebSearch: 'Web 検索',
      WebFetch: 'Web ページ読み込み',
      Task: 'サブタスク',
      Agent: 'サブタスク',
    },
  },
};

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (slot, key: string) => values[key] ?? slot);
}

export function previewToolLabel(locale: PreviewLocale, reportedName: string): string {
  const known = streamingPreviewCopy[locale].tools[reportedName];
  if (known) return known;
  const mcp = /^mcp__.+?__(.+)$/.exec(reportedName);
  return (mcp?.[1] ?? reportedName).trim() || reportedName;
}

export function previewToolText(
  locale: PreviewLocale,
  reportedName: string,
  detail?: string,
  escape: (text: string) => string = (text) => text,
): string {
  const label = escape(previewToolLabel(locale, reportedName));
  return detail ? fill(streamingPreviewCopy[locale].withDetail, { label, detail: escape(detail) }) : label;
}

export function previewStatusWord(locale: PreviewLocale, status: 'running' | 'ok' | 'failed'): string {
  return streamingPreviewCopy[locale].status[status];
}

export function previewElapsedLine(locale: PreviewLocale, elapsedMs: number): string {
  const copy = streamingPreviewCopy[locale];
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  const time =
    total < 60
      ? fill(copy.seconds, { s: String(total) })
      : fill(copy.minutes, { m: String(Math.floor(total / 60)), s: String(total % 60) });
  return fill(copy.elapsed, { time });
}

export function previewDoneLine(locale: PreviewLocale): string {
  return streamingPreviewCopy[locale].done;
}

export function previewInterruptedLine(locale: PreviewLocale): string {
  return streamingPreviewCopy[locale].interrupted;
}

export type { PreviewLocale };
