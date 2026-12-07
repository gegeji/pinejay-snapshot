import { describe, expect, it } from 'vitest';
import { projectHostLogLine } from './host-log-projection';

describe('projectHostLogLine', () => {
  it('turns pino output into a headline and typed fields', () => {
    const item = projectHostLogLine(
      '[22:32:55.344] INFO Message routed via logical channel sessionId="sess-1" created=false count=2',
    );
    expect(item.headline).toBe('消息已路由至 Agent');
    expect(item.time).toBe('22:32:55.344');
    expect(item.fields.map((field) => [field.key, field.value.kind])).toEqual([
      ['sessionId', 'identifier'],
      ['created', 'boolean'],
      ['count', 'number'],
    ]);
  });

  it('parses array fields without showing JSON as the primary value', () => {
    const item = projectHostLogLine(
      '[09:00:00.000] INFO Spawning container argsHead=["run","--name","[secret-redacted]","--label","nanoclaw-install=nanoclaw"] argsTail=["target=/home/node/.codex","bash"]',
    );
    expect(item.headline).toBe('正在启动 Agent 容器');
    expect(item.fields.map((field) => field.key)).toEqual(['argsHead', 'argsTail']);
    expect(item.fields[0].value.kind).toBe('list');
  });

  it('keeps a nested error object intact and gives retry failures readable copy', () => {
    const item = projectHostLogLine(
      '[23:30:53.896] WARN nmem-export: push failed (will retry) sessionId="sess-1" err={"type":"Error","message":"command [nested] failed","code":1}',
    );
    expect(item.headline).toBe('会话记忆同步失败，系统将重试');
    expect(item.fields.map((field) => field.key)).toEqual(['sessionId', 'err']);
    expect(item.fields[1].value.kind).toBe('record');
  });

  it('parses pino Error inspection objects without evaluating them', () => {
    const item = projectHostLogLine(
      '[23:30:53.896] WARN nmem-export: push failed (will retry) err={ type: "Error", message: "command [{\\"role\\":\\"assistant\\"}] failed", code: 1 }',
    );
    expect(item.fields[0].value.kind).toBe('record');
    if (item.fields[0].value.kind === 'record') {
      expect(item.fields[0].value.fields.map((field) => field.key)).toEqual(['type', 'message', 'code']);
    }
  });

  it('marks a multi-line Error object as incomplete instead of dumping its object syntax', () => {
    const item = projectHostLogLine(
      '[23:30:53.896] WARN nmem-export: push failed (will retry) err={ type: "Error", message: "command started',
    );
    expect(item.fields[0].value.kind).toBe('record');
    if (item.fields[0].value.kind === 'record') {
      expect(item.fields[0].value.fields.at(-1)?.key).toBe('record_status');
    }
  });
});
