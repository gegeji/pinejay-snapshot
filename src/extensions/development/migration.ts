import fs from 'node:fs';
import path from 'node:path';

import { developmentRoot } from './store.js';
import type { NewWorkItem, WorkItem } from './types.js';

interface ImportStore {
  importItem(input: NewWorkItem): WorkItem;
  markMigrated(): void;
}

export function migrateLegacy(store: ImportStore, root: string): { ids: string[] } {
  root = developmentRoot(root);
  const items: NewWorkItem[] = [];
  const topicsPath = path.join(root, 'coordination/topics.json');
  if (fs.existsSync(topicsPath)) {
    const data = JSON.parse(fs.readFileSync(topicsPath, 'utf8')) as {
      topics: Array<{ slug: string; status: string; plan: string | null; scope: string[] }>;
    };
    if (!Array.isArray(data.topics)) throw new Error('Workflow topics must contain a topics array');
    for (const topic of data.topics.filter((entry) => entry.status !== 'closed')) {
      items.push({
        id: `WF-${topic.slug}`,
        kind: 'debt',
        title: `历史开发主题：${topic.slug}`,
        module: '待核实的历史开发范围',
        purpose: '原工作主题及设计记录说明其用途，需在授权前确认。',
        impact: '主题尚未关闭，实际剩余工作和影响需要核实。',
        description: `历史主题状态不代表事项完成或执行授权。\n\n${JSON.stringify(topic, null, 2)}`,
        acceptance: ['核对原设计、已有提交及剩余范围，再明确可验证的完成条件。'],
        sources: ['coordination/topics.json', ...(topic.plan ? [topic.plan] : [])],
      });
    }
  }
  for (const item of items) store.importItem(item);
  store.markMigrated();
  return { ids: items.map((item) => item.id!) };
}
