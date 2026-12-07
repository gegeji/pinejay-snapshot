import type { ExtensionEventKind } from '../../shared/contracts/host-hooks.js';
import { message } from '../../shared/i18n/messages.js';

export const WIKI_EVENT_KINDS: readonly ExtensionEventKind[] = [
  {
    kind: 'wiki.memory-written',
    description: 'A topic page was written to the memory store, or a deleted page was removed from it.',
    successOnly: true,
  },
  {
    kind: 'wiki.memory-writeback-failed',
    description: 'Writing a topic page to the memory store, or removing a deleted one, failed.',
    recovery: {
      recoveredBy: { kind: 'wiki.memory-written', dims: [{ detail: 'pageId' }] },
      expireAfterDays: 3,
      nextStep:
        '按 reason 判断：cli-failed 或 missing-cli 看 error，检查记忆库地址、密钥和 Host 上的 nmem 命令行，恢复后会自动重试；label-mismatch 说明这一页编号下的记忆被改过标签，Host 不覆盖也不删除，到记忆库里看这条记忆，删掉或补回“百科页”和页面标签后会重试；rejected 说明记忆库拒收了这一版的内容（error 里是 400、413 或 422），这一版不再重试，页面改出新版本后自动再写，同一页反复出现就登记问题。要停掉写回，把 NANOCLAW_WIKI_MEMORY_WRITEBACK 设为 off。',
      nextStepMessage: message('problemCopy.recovery.wikiMemoryWritebackFailed', {}),
    },
  },
];
