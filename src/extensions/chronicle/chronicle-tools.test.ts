import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const LOCAL_INSTRUCTIONS = path.resolve('groups/chronicle_agent/.agent-instructions/CLAUDE.local.md');
const HAS_LOCAL_INSTRUCTIONS = fs.existsSync(LOCAL_INSTRUCTIONS);

function localInstructions(): string {
  return fs.readFileSync(LOCAL_INSTRUCTIONS, 'utf8');
}

describe('agent container image', () => {
  it('ships sqlite3 for local DB inspection in the agent image', () => {
    const dockerfile = fs.readFileSync(path.resolve('container/Dockerfile'), 'utf8');

    expect(dockerfile).toMatch(/apt-get install[\s\S]*\bsqlite3\b/);
  });
});

describe('chronicle agent instructions', () => {
  it.skipIf(!HAS_LOCAL_INSTRUCTIONS)('use the v2 /workspace/agent mount for live DB commands', () => {
    const instructions = localInstructions();

    expect(instructions).toContain('/workspace/agent/chronicle.db');
    expect(instructions).not.toContain('/workspace/group/chronicle.db');
  });

  it('assign raw chat capture to the Host and statement extraction to the compiler', () => {
    const compiler = fs.readFileSync(path.resolve('groups/chronicle_compiler/RECORDING.md'), 'utf8');
    const protocols = fs.readFileSync(path.resolve('groups/chronicle_agent/references/protocols.md'), 'utf8');

    if (HAS_LOCAL_INSTRUCTIONS) {
      const local = localInstructions();
      expect(local).toContain('runner 自动写入');
      expect(local).toContain('不要再为当前用户消息调用 `add-fragment`');
      expect(local).not.toContain('每轮对话结束时调用一次');
    }

    expect(protocols).toContain('普通消息由 Host 自动入库，不重复写片段');
    expect(compiler).toContain('原话已由 Host 存入片段，不要重复入库');
    expect(compiler).toContain('query-fragment-batches');
    expect(compiler).toContain('statement_status IS NULL');
  });

  it('separates narrative pending topics from factual clarification requests', () => {
    const compiler = fs.readFileSync(path.resolve('groups/chronicle_compiler/RECORDING.md'), 'utf8');
    const protocols = fs.readFileSync(path.resolve('groups/chronicle_agent/references/protocols.md'), 'utf8');

    expect(protocols).toContain('pending_topics 只表示用户想以后展开的故事，不表示事实待核对');
    expect(protocols).toContain('核对问题通过 add-clarification-request 登记');
    expect(protocols).toContain('由 Host 投递');
    expect(protocols).toContain('用户明确不知道时标为 user_unknown，不重复追问');
    expect(compiler).toContain('核查请求只登记，由 Host 安排询问，你不直接向用户发消息或标记已询问');
  });

  it.skipIf(!HAS_LOCAL_INSTRUCTIONS)('keeps clarification feedback paths operational in the agent instructions', () => {
    const local = localInstructions();
    expect(local).toContain('明确纠错');
    expect(local).toContain('resolve-clarification-request');
    expect(local).toContain('user_unknown');
    expect(local).toContain('事实核对回复是写命令例外');
    expect(local).toContain('按当前回复文本和最近提问匹配');
  });
});
