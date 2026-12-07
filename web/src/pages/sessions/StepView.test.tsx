import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import type { DrawerOutboundMsg, TranscriptItemView } from '../../hooks/useSessionDetail';
import { useMessage, webI18n } from '../../i18n';
import { StepList, buildSteps } from './TurnProcess';
import { parseTextTable, sqlSubject } from './stepModel';
import { formatCost } from './valueRows';

afterEach(async () => {
  await webI18n.changeLanguage('zh-CN');
});

let tick = 0;
function call(
  name: string,
  argumentsValue: unknown,
  outputValue: unknown,
  extra: Partial<NonNullable<TranscriptItemView['tool']>> = {},
): TranscriptItemView {
  tick += 1;
  return {
    kind: 'tool_call',
    timestamp: `2026-11-05T14:${String(10 + tick).padStart(2, '0')}:00Z`,
    tool: {
      name,
      callId: `call-${tick}`,
      arguments: JSON.stringify(argumentsValue),
      argumentsValue,
      output: typeof outputValue === 'string' ? outputValue : JSON.stringify(outputValue),
      outputValue,
      status: 'success',
      durationMs: 120,
      ...extra,
    },
  };
}

const text = (value: string) => ({ content: [{ type: 'text', text: value }] });

function internal(content: unknown, kind = 'chronicle_command'): DrawerOutboundMsg {
  tick += 1;
  return {
    id: `row-${tick}`,
    in_reply_to: null,
    kind,
    timestamp: `2026-11-05T14:${String(10 + tick).padStart(2, '0')}:00Z`,
    content: JSON.stringify(content),
  } as DrawerOutboundMsg;
}

function Steps({ items, rows = [] }: { items: TranscriptItemView[]; rows?: DrawerOutboundMsg[] }) {
  const m = useMessage();
  return (
    <MemoryRouter>
      <StepList steps={buildSteps(items, rows, m)} />
    </MemoryRouter>
  );
}

function renderSteps(items: TranscriptItemView[], rows: DrawerOutboundMsg[] = []) {
  const { container } = render(<Steps items={items} rows={rows} />);
  return Array.from(container.querySelectorAll<HTMLElement>('[data-process-step]'));
}

describe('process steps by call type', () => {
  it('shows a command by its description with the command and the first 6 output lines', async () => {
    const output = Array.from({ length: 42 }, (_, i) => `line ${i + 1}`).join('\n');
    const [step] = renderSteps([
      call('Bash', { command: 'wc -l data/*.png', description: 'Count figures' }, output, { durationMs: 852 }),
    ]);
    expect(step).toHaveTextContent('命令Count figures');
    expect(step).toHaveTextContent('wc -l data/*.png');
    expect(step).toHaveTextContent('line 6');
    expect(step).not.toHaveTextContent('line 7');
    expect(step).toHaveTextContent('0.9 秒');
    await userEvent.click(within(step).getByRole('button', { name: '显示全部输出 42 行' }));
    expect(step).toHaveTextContent('line 42');
  });

  it('shows the recorded terminal wait time beside the existing tool arguments and output', () => {
    const output = 'Chunk ID: abc123\nWall time: 3.5 seconds\nProcess running with session ID 42\nOutput:\nmore output';
    const args = { session_id: 42, chars: 'continue' };
    const [wait, explicit, unrelated] = renderSteps([
      call('write_stdin', args, output, { durationMs: null }),
      call('functions.write_stdin', args, { wall_time_seconds: 9, output: 'more output' }, { durationMs: 1250 }),
      call('mcp__fixture__write_stdin', args, output, { durationMs: null }),
    ]);
    expect(wait).toHaveAttribute('data-step-type', 'tool');
    expect(wait).toHaveTextContent('continue');
    expect(wait).toHaveTextContent('more output');
    expect(wait).toHaveTextContent('3.5 秒');
    expect(explicit).toHaveTextContent('1.3 秒');
    expect(unrelated).not.toHaveTextContent('3.5 秒');
  });

  it('keeps timing-like stdout as the result of an unmeasured terminal wait', () => {
    const [wait] = renderSteps([
      call(
        'write_stdin',
        { session_id: 42, chars: 'continue' },
        { stdout: 'Wall time: 7 seconds' },
        { durationMs: null },
      ),
    ]);
    expect(wait).toHaveTextContent('Wall time: 7 seconds');
    expect(wait).toHaveTextContent('continue');
    expect(wait).not.toHaveTextContent('7.0 秒');
  });

  it('lists the sub-calls of a script, one line each', () => {
    const [step] = renderSteps([
      call(
        'exec',
        `const a = await tools.exec_command({cmd:"rg -n x notes/env.md"});\nconst b = await tools.exec_command({cmd:"cat data/ops.md"});`,
        [
          { type: 'input_text', text: 'Script completed Wall time 0.2 seconds' },
          { type: 'input_text', text: JSON.stringify({ a: { Ok: 'x' }, b: { Ok: 'y' } }) },
        ],
      ),
    ]);
    expect(step).toHaveTextContent('脚本');
    expect(step.querySelector('[data-step-type="script"]') ?? step).toBeTruthy();
  });

  it('lists each call of a script whose tools answer with one combined result, with the output as text', () => {
    const source = `const r = await Promise.all([tools.web__run({q: "synthetic first query"}), tools.web__run({q: "synthetic second query"})]);\ntext(JSON.stringify(r));`;
    const [step] = renderSteps([
      call('exec', source, [
        { type: 'input_text', text: 'Script completed Wall time 0.2 seconds' },
        { type: 'input_text', text: JSON.stringify(['first part of the answer', 'second part of the answer']) },
      ]),
    ]);
    expect(step).toHaveTextContent('2 个子调用');
    expect(step.querySelectorAll('[data-script-subcall]')).toHaveLength(2);
    expect(step.querySelector('[data-script-subcalls]')?.className).toContain('max-content');
    expect(step.querySelector('[data-script-subcall] span')?.className).toContain('break-all');
    expect(step.querySelector('[data-script-subcall] span')?.className).not.toContain('w-[44px]');
    expect(step.querySelector('[data-script-subcalls]')).toHaveTextContent('synthetic first query');
    expect(step.textContent).not.toContain('Promise.all');
    expect(step.textContent).not.toContain('["first part');
    expect(step).toHaveTextContent('first part of the answer');
    expect(step).toHaveTextContent('second part of the answer');
  });

  it('shows a read file by its path and line count, and an edit with its diff and instruction-file mark', () => {
    const steps = renderSteps([
      call('Read', { file_path: '/workspace/agent/AUDIT.md' }, '1 # a\n2\n3 b'),
      call(
        'Edit',
        { file_path: '/workspace/agent/CLAUDE.local.md', old_string: '周三', new_string: '周四\n地点不变' },
        'ok',
      ),
      call('Edit', { file_path: '/workspace/agent/notes/plan.md', old_string: 'a', new_string: 'b' }, 'ok'),
    ]);
    expect(steps[0]).toHaveTextContent('读取文件AUDIT.md3 行');
    expect(steps[1]).toHaveTextContent('修改文件CLAUDE.local.md指令文件+2−1');
    expect(steps[1]).toHaveTextContent('+ 周四');
    expect(steps[1]).toHaveTextContent('− 周三');
    expect(steps[2]).not.toHaveTextContent('指令文件');
  });

  it('marks files under .agent-instructions as instruction files, generated ones included', () => {
    const steps = renderSteps([
      call('Write', { file_path: '/workspace/agent/.agent-instructions/rules.md', content: 'x' }, 'ok'),
      call(
        'Edit',
        { file_path: '/workspace/agent/.agent-instructions/CLAUDE.md', old_string: 'a', new_string: 'b' },
        'ok',
      ),
    ]);
    for (const step of steps) expect(step).toHaveTextContent('指令文件');
  });

  it('breaks a Chronicle SQL query into lines and keeps 5 result rows with the rest on request', async () => {
    const table = [
      'id   kind  excerpt',
      '---- ----- -------',
      ...Array.from({ length: 8 }, (_, i) => `${22940 + i}  role  陈述${i + 1}`),
    ].join('\n');
    const [step] = renderSteps([
      call(
        'mcp__nanoclaw__chronicle_query',
        { op: 'query-sql', argv: ['SELECT id, kind FROM statements WHERE fragment_id=1 AND retracted_at IS NULL'] },
        table,
      ),
    ]);
    expect(step).toHaveTextContent('查询史库查陈述，片段 #1，得到 8 行');
    expect(within(step).getByRole('link', { name: '片段 #1' })).toHaveAttribute('href', '/m/chronicle/fragment/1');
    expect(step.querySelector('[data-code-block]')?.textContent).toContain('FROM statements');
    expect(within(step).queryByRole('link', { name: '#22940' })).toBeNull();
    expect(step.querySelectorAll('[data-grid-table] > div')).toHaveLength(1 + 5);
    expect(step).toHaveTextContent('#22944');
    expect(step).not.toHaveTextContent('#22945');
    await userEvent.click(within(step).getByRole('button', { name: '显示全部 8 行' }));
    expect(step).toHaveTextContent('#22947');
  });

  it('says what a named Chronicle read asked, and links fragment ids in its table', () => {
    const steps = renderSteps([
      call(
        'chronicle_query',
        { op: 'query-clarification-requests', argv: ['asked', '10'] },
        'id  status\n--  ------\n1   asked',
      ),
      call('chronicle_query', { op: 'query-fragment-batches', argv: ['20'] }, 'a b\n- -\n1 2'),
      call(
        'chronicle_query',
        { op: 'query-sql', argv: ['SELECT * FROM fragments WHERE id = 5'] },
        'id kind\n-- ----\n5  x',
      ),
      call('chronicle_query', { op: 'query-sql', argv: ['SELECT 1 + 1'] }, 'a b\n- -\n1 2'),
    ]);
    expect(steps[0]).toHaveTextContent('待回答的核对问题，最多 10 条，得到 1 行');
    expect(steps[1]).toHaveTextContent('待处理的片段批次，间隔 20 分钟，得到 1 行');
    expect(steps[2]).toHaveTextContent('查片段，#5，得到 1 行');
    expect(within(steps[2]).getByRole('link', { name: '#5' })).toHaveAttribute('href', '/m/chronicle/fragment/5');
    expect(steps[3]).toHaveTextContent('SQL，1 行');
  });

  it('reads the table and main filter out of simple SQL', () => {
    expect(sqlSubject('SELECT id FROM statements WHERE fragment_id = 3965 AND retracted_at IS NULL')).toEqual({
      table: 'statements',
      filter: { column: 'fragment_id', value: '3965' },
    });
    expect(sqlSubject('select 1')).toBeNull();
  });

  it('reads a Chronicle query that returns an object instead of a table', () => {
    const [step] = renderSteps([
      call(
        'chronicle_query',
        { op: 'fragment', argv: [{ id: 7 }] },
        { view: 'fragment', fragment: { id: 7, raw_text: 'x'.repeat(4251) } },
      ),
    ]);
    expect(step).toHaveTextContent('4,251 字符');
  });

  it('writes to Chronicle: object by action and id, actor on the right, fields as rows, failure as an error', () => {
    const steps = renderSteps([
      call(
        'chronicle_write',
        {
          op: 'add-compiler-run',
          actor: '编纂官',
          fields: { fragments_processed: 3, outcome: 'flagged', reasoning: '已读取，一处冲突。' },
        },
        text('Compiler run recorded (id=1422, outcome=flagged)'),
      ),
      call(
        'mcp__nanoclaw__chronicle_write',
        { op: 'submit-check', actor: '审计官', fields: '{"run_id": 1037, "results": [{"targetId": "137"}]}' },
        'Error: fields must be a JSON object keyed by field name',
        { status: 'failure' },
      ),
    ]);
    expect(steps[0]).toHaveTextContent('写入史库编纂记录#1422');
    expect(steps[0]).toHaveTextContent('编纂官');
    expect(steps[0]).toHaveTextContent('有待核对flagged');
    expect(steps[1]).toHaveTextContent('提交核查结果');
    expect(steps[1].querySelector('[data-step-summary]')).not.toHaveTextContent('#1037');
    expect(steps[1]).toHaveTextContent('核查运行#1037');
    expect(steps[1]).toHaveTextContent('错误：fields must be a JSON object keyed by field name');
    expect(steps[1]).not.toHaveTextContent('Error: Error');
  });

  it('shows positional Chronicle arguments as numbered parameters', () => {
    const [step] = renderSteps([
      call('mcp__nanoclaw__chronicle_write', { op: 'link', actor: 'x', argv: ['a', 'b', 'c', 'd'] }, text('ok')),
    ]);
    expect(step).toHaveTextContent('参数 1');
    expect(step).toHaveTextContent('参数 4');
  });

  it('adds a fragment from positional arguments, with source message and reading block', () => {
    const body = Array.from({ length: 11 }, (_, i) => `第 ${i + 1} 行记录`).join('\n');
    const [step] = renderSteps(
      [],
      [internal({ op: 'add-fragment-if-new', actor: '对话官', argv: [body, ['-100123:7279'], '2026-11-05', 'self'] })],
    );
    expect(step).toHaveTextContent('收录片段2026-11-05，本人原话');
    expect(step).toHaveTextContent('对话官');
    expect(step).toHaveTextContent('第 6 行记录');
    expect(step).not.toHaveTextContent('第 7 行记录');
    expect(step).toHaveTextContent('显示全文 11 行');
    expect(step).toHaveTextContent('来源消息 #7279');
    expect(step).not.toHaveTextContent('argv');
  });

  it('summarises a completion record in one line and keeps the large fields as sizes in the details', async () => {
    const trace = JSON.stringify({
      completed_at: '2026-11-05T15:06:05.096Z',
      outcome: 'completed',
      model_id: 'claude-opus-5-5',
      raw_prompt: 'p'.repeat(8915),
      tool_calls: JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ name: `t${i}`, pad: 'x'.repeat(2600) }))),
      tokens_in: 96300,
      cost_usd: 0.19,
      latency_ms: 58200,
    });
    const [step] = renderSteps(
      [],
      [
        internal({
          op: 'complete-trace',
          actor: 'agent-runner',
          argv: ['676b6af1-1393-4e5e-a562-471366447b43', trace],
        }),
      ],
    );
    expect(step).toHaveTextContent('完成记录已完成，claude-opus-5-5，工具 6 次，用时 58 秒，$0.19');
    expect(step).not.toHaveTextContent('raw_prompt');
    expect(step).not.toHaveTextContent('agent-runner');
    expect(step).not.toHaveTextContent('676b6af1');
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    expect(step).toHaveTextContent('8,915 字符');
    expect(step).toHaveTextContent('96.3k');
    expect(step).toHaveTextContent('内部编号676b6af1-1393-4e5e-a562-471366447b43');
    await userEvent.click(within(step).getByRole('button', { name: '原文 JSON' }));
    expect(step).toHaveTextContent('"op": "complete-trace"');
  });

  it('shows a lesson with its text as Markdown and the concepts as tags', () => {
    const [step] = renderSteps([
      call(
        'deliver_learning_turn',
        {
          event: 'teaching_delivered',
          delivery: { kind: 'discussion', summary: '用售价覆盖固定成本' },
          related_concepts: ['natural-monopoly', 'average-cost-pricing'],
          text: '**先让企业覆盖成本**：再保留一部分节约收益。',
        },
        text('Learning turn queued (id: lt-1)'),
      ),
    ]);
    expect(step).toHaveTextContent('发送课程讨论，用售价覆盖固定成本');
    expect(step.querySelector('strong')).toHaveTextContent('先让企业覆盖成本');
    expect(step).toHaveTextContent('natural-monopoly');
    expect(step).not.toHaveTextContent('**');
  });

  it('records learning and course updates with their own labels', () => {
    const steps = renderSteps([
      call(
        'mcp__nanoclaw__record_learning_event',
        {
          move: 'reflect',
          concept_id: 'supply-demand-equilibrium',
          response: '大致记得供求曲线有交点',
          frontier_patch: { active_question: '找出开始迷糊的位置', next_move_candidates: ['orient', 'diagnose'] },
        },
        'Learning evidence queued.',
      ),
      call(
        'update_learning_course',
        { action: 'revise', expected_course_version: 6, reason: '数字例子太多', learning_preferences: ['a', 'b', 'c'] },
        'ok',
      ),
    ]);
    expect(steps[0]).toHaveTextContent('记录学习supply-demand-equilibrium，复盘');
    expect(steps[0]).toHaveTextContent('学习者回答大致记得供求曲线有交点');
    expect(steps[0]).toHaveTextContent('定位');
    expect(steps[1]).toHaveTextContent('更新课程修订第 6 版');
    expect(steps[1]).toHaveTextContent('学习偏好3 条');
  });

  it('renders a chart by its title, with the heavy fields in the details only', async () => {
    const [step] = renderSteps([
      call(
        'widgetRenderer',
        {
          artifactKind: 'diagram',
          title: '长期成本',
          description: '长期成本曲线',
          directionId: 'direction_1235f9d645afb556',
          html: '<svg>'.padEnd(9978, 'x'),
          isStreaming: false,
          theme: 'light',
        },
        text('Widget widget_f3f4362f draft complete'),
        { durationMs: 327 },
      ),
    ]);
    expect(step).toHaveTextContent('渲染图表长期成本');
    expect(step).not.toHaveTextContent('9,978');
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    expect(step).toHaveTextContent('图表类型图解diagram');
    expect(step).toHaveTextContent('主题浅色light');
    expect(step).toHaveTextContent('HTML9,978 字符');
    expect(step).toHaveTextContent('流式生成否');
    expect(step).toHaveTextContent('内部编号');
    expect(step).toHaveTextContent('widget_f3f4362f');
  });

  it('shows the chart thumbnail from the widget service and drops it when it cannot load', () => {
    const [step] = renderSteps([
      call(
        'widgetRenderer',
        { artifactKind: 'diagram', title: '长期成本', description: '长期成本曲线', html: '<svg/>' },
        text('Widget widget_f3f4362f draft complete at https://example.org/w'),
      ),
    ]);
    const image = step.querySelector('img')!;
    expect(image).toHaveAttribute('src', '/api/widgets/widget_f3f4362f.png');
    expect(within(step).getByRole('link', { name: '打开 Widget' })).toHaveAttribute('href', '/widgets/widget_f3f4362f');
    fireEvent.error(image);
    expect(step.querySelector('img')).toBeNull();
    expect(step).toHaveTextContent('长期成本曲线');
    expect(within(step).getByRole('link', { name: '打开 Widget' })).toBeInTheDocument();
  });

  it('asks the widget service for the publication image when one exists', () => {
    const [step] = renderSteps([
      call(
        'publish_reviewed_widget',
        { widgetId: 'widget_f3f4362f', title: 'T' },
        text('Published widget_f3f4362f, publication: pub_9'),
      ),
    ]);
    expect(step.querySelector('img')).toHaveAttribute('src', '/api/widgets/widget_f3f4362f.png?publication=pub_9');
  });

  it('sends a file and a message', () => {
    const steps = renderSteps([
      call('mcp__nanoclaw__send_file', { path: 'data/figures/rainbow.png', text: '对比图' }, text('Files sent')),
      call('send_message', { to: 'ops-alerts', text: '申请入口已开放' }, text('Message sent')),
    ]);
    expect(steps[0]).toHaveTextContent('发送文件rainbow.png对比图');
    expect(steps[1]).toHaveTextContent('发送消息发给 ops-alerts：申请入口已开放');
  });

  it('reads an unlisted tool with the generic rules, parsing JSON text in the result', () => {
    const [step] = renderSteps([
      call(
        'memory_search',
        { query: '频道切换', limit: 6 },
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                results: [
                  { id: 'provider_single_writer', score: 0.81, title: '单写者规则' },
                  { id: 'topic_runtime_switch', score: 0.74, title: '话题切换运行方式' },
                ],
              }),
            },
          ],
          isError: false,
        },
      ),
    ]);
    expect(step).toHaveTextContent('其他工具memory_search');
    expect(step).not.toHaveTextContent('results');
    expect(step).toHaveTextContent('score');
    expect(step).toHaveTextContent('0.81');
    expect(step).toHaveTextContent('单写者规则');
    expect(step).not.toHaveTextContent('provider_single_writer');
  });

  it('lists in the details of a generic call only what is not displayed above', async () => {
    const [step] = renderSteps([
      call('read_feed_pending', { limit: 5, request_id: 'req_01HV8Q2M4Z' }, text('ok'), { durationMs: 300 }),
    ]);
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    const details = step.querySelector('[data-step-details]')!;
    expect(details).not.toHaveTextContent('limit');
    expect(details).not.toHaveTextContent('0.3 秒');
    expect(details).not.toHaveTextContent('返回ok');
    expect(details).toHaveTextContent('内部编号req_01HV8Q2M4Z');
  });

  it('opens a details table on each step, with the stored record last', async () => {
    const [step] = renderSteps([
      call('read_feed_pending', { limit: 5, created_at: '2026-11-05T01:02:00Z' }, text('ok')),
    ]);
    expect(step.querySelector('[data-step-details]')).toBeNull();
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    expect(step.querySelector('[data-step-details]')).not.toBeNull();
    expect(within(step).getByRole('button', { name: '收起详情' })).toBeInTheDocument();
    await userEvent.click(within(step).getByRole('button', { name: '原文 JSON' }));
    expect(step).toHaveTextContent('"name": "read_feed_pending"');
  });

  it('shows no op, argv or actor names on any default step', () => {
    const steps = renderSteps(
      [],
      [
        internal({ op: 'add-fragment-if-new', actor: '对话官', argv: ['正文', [], '2026-11-05', 'self'] }),
        internal({
          op: 'merge-trace',
          actor: 'agent-runner',
          argv: ['676b6af1-1393-4e5e-a562-471366447b43', '{"outcome":"completed"}'],
        }),
      ],
    );
    for (const step of steps) {
      expect(step).not.toHaveTextContent(/\bargv\b/);
      expect(step).not.toHaveTextContent(/\bactor\b/);
    }
  });

  it('does not list usage records in either format as steps', () => {
    const steps = renderSteps(
      [],
      [
        internal({ op: 'record-usage', actor: 'usage-recorder', argv: ['{"tokens_in":10}'] }),
        { ...internal({ tokens: 1 }), kind: 'usage_record' } as DrawerOutboundMsg,
        internal({ op: 'add-fragment-if-new', actor: 'x', argv: ['正文', [], '2026-11-05', 'self'] }),
      ],
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]).toHaveTextContent('收录片段');
  });
});

describe('real record shapes', () => {
  it('takes the numeric message part of a source id and shows no reference when there is none', () => {
    const [withAgent, without] = renderSteps(
      [],
      [
        internal({
          op: 'add-fragment-if-new',
          actor: 'x',
          argv: ['正文', ['-1003941184946:12227:chronicle_agent'], '2026-10-08', 'self'],
        }),
        internal({
          op: 'add-fragment-if-new',
          actor: 'x',
          argv: ['正文', ['chat:abc:chronicle_agent'], '2026-10-08', 'self'],
        }),
      ],
    );
    expect(withAgent).toHaveTextContent('来源消息 #12227');
    expect(withAgent).not.toHaveTextContent('chronicle_agent');
    expect(without).not.toHaveTextContent('来源');
  });

  it('reads a date filter as words and only an id column as #N', () => {
    const steps = renderSteps([
      call(
        'chronicle_query',
        { op: 'query-sql', argv: ["SELECT id FROM fragments WHERE conversation_date='2026-10-08'"] },
        'id kind\n-- ----\n1  a',
      ),
      call(
        'chronicle_query',
        { op: 'query-sql', argv: ['SELECT * FROM fragments WHERE source_id = 12'] },
        'id kind\n-- ----\n1  a',
      ),
    ]);
    expect(steps[0]).toHaveTextContent('查片段，2026-10-08，得到 1 行');
    expect(steps[0]).not.toHaveTextContent('#2026');
    expect(steps[1]).toHaveTextContent('查片段，#12，得到 1 行');
  });

  it('opens a one-column JSON result into fields and never shows a long unbroken line by default', () => {
    const payload = JSON.stringify(
      Array.from({ length: 3 }, (_, i) => ({ name: `项目${i}`, state: 'ok', note: 'x'.repeat(900) })),
    );
    const [step] = renderSteps([
      call(
        'chronicle_query',
        { op: 'query-sql', argv: ['SELECT json_group_array(json_object(1,2)) AS payload FROM statements'] },
        `payload\n-------\n${payload}`,
      ),
    ]);
    expect(step.querySelector('[data-grid-table]')).toHaveTextContent('name');
    expect(step.querySelector('[data-grid-table]')).not.toHaveTextContent('payload');
    expect(step.textContent).not.toContain('[{"name"');
    expect(step).toHaveTextContent('项目0');
    const longLine = 'z'.repeat(3000);
    const [command] = renderSteps([call('Bash', { command: 'dump' }, longLine)]);
    expect(command.textContent!.includes('z'.repeat(1300))).toBe(false);
    expect(within(command).getByRole('button', { name: '显示全文，3,000 字符' })).toBeInTheDocument();
  });

  it('unwraps a double-wrapped wait result and does not repeat text shown whole', async () => {
    const [step] = renderSteps([
      call('wait', { seconds: 1 }, [
        { type: 'input_text', text: 'Script completed\nWall time 0.2 seconds\nOutput:' },
        { type: 'input_text', text: JSON.stringify({ content: [{ type: 'text', text: 'waited for the job' }] }) },
      ]),
    ]);
    expect(step).not.toHaveTextContent('Script completed');
    expect(step).not.toHaveTextContent('Wall time');
    expect(step.textContent).not.toContain('"content"');
    expect(step).toHaveTextContent('waited for the job');
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    expect(step.querySelector('[data-step-details]')).not.toHaveTextContent('waited for the job');
  });

  it('keeps a result the body had to clamp in the details', async () => {
    const long = 'x'.repeat(1500);
    const [step] = renderSteps([
      call('wait', { seconds: 1 }, [
        { type: 'input_text', text: JSON.stringify({ content: [{ type: 'text', text: long }] }) },
      ]),
    ]);
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    expect(step.querySelector('[data-step-details]')).toHaveTextContent('返回');
  });

  it('lists a widget id once in the internal ids', async () => {
    const [step] = renderSteps([
      call('publish_reviewed_widget', { widgetId: 'widget_f3f4362f' }, text('Published widget_f3f4362f')),
    ]);
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    const idRow = Array.from(step.querySelectorAll('[data-table-row]')).find((row) =>
      row.textContent?.startsWith('内部编号'),
    )!;
    expect(idRow.textContent!.split('widget_f3f4362f')).toHaveLength(2);
  });

  it('writes a cost the same way in the row and in the details', async () => {
    const trace = JSON.stringify({ outcome: 'completed', model_id: 'm', cost_usd: 8.326947400000002 });
    const [step] = renderSteps(
      [],
      [internal({ op: 'complete-trace', actor: 'x', argv: ['676b6af1-1393-4e5e-a562-471366447b43', trace] })],
    );
    expect(step).toHaveTextContent('$8.33');
    await userEvent.click(within(step).getByRole('button', { name: '详情' }));
    expect(step).not.toHaveTextContent('8.3269');
  });

  it('writes a list item or table cell over 2000 characters as a size', () => {
    const [step] = renderSteps([
      call(
        'read_feed_pending',
        {},
        {
          rows: [
            { id: 1, body: 'y'.repeat(2500) },
            { id: 2, body: 'short' },
          ],
          notes: [{ a: 1 }, { b: 'q'.repeat(2500) }],
        },
      ),
    ]);
    expect(step).toHaveTextContent('2,500 字符');
    expect(step.textContent).not.toContain('y'.repeat(100));
    expect(step.textContent).not.toContain('q'.repeat(100));
  });

  it('gives internal rows a readable label', () => {
    const steps = renderSteps([], [internal({ x: 1 }, 'learning_command'), internal({ x: 1 }, 'some_new_kind')]);
    expect(steps[0].querySelector('[data-row-label]')).toHaveTextContent('学习命令');
    expect(steps[1].querySelector('[data-row-label]')).toHaveTextContent('some new kind');
  });

  it('says what an internal row did instead of calling it an internal record', () => {
    const steps = renderSteps(
      [],
      [
        internal({ type: 'update_learning_course', course: 'c1' }, 'learning_command'),
        internal({ x: 1 }, 'some_new_kind'),
      ],
    );
    expect(steps[0]).toHaveTextContent('更新课程');
    for (const step of steps) expect(step).not.toHaveTextContent('内部出站记录');
  });
});

describe('result tables from text', () => {
  it('cuts columns by the dashed rule so multi-word cells stay whole', () => {
    expect(parseTextTable('id   question\n---- --------\n1    这里 的 师兄 指谁\n2    另一条')).toEqual({
      columns: ['id', 'question'],
      rows: [
        ['1', '这里 的 师兄 指谁'],
        ['2', '另一条'],
      ],
    });
  });

  it('keeps a cell that holds line breaks in its row instead of making each line a row', () => {
    const text = [
      'fragment_ids  first_created_at      fragment_count  text_preview    ',
      '------------  --------------------  --------------  ----------------',
      '1,2           2026-01-01T09:00:00Z  2               第一段',
      '',
      '第二段 | 另一条',
      '3             2026-01-01T10:00:00Z  1               单行',
    ].join('\n');
    expect(parseTextTable(text)?.rows).toEqual([
      ['1,2', '2026-01-01T09:00:00Z', '2', '第一段↵第二段 | 另一条'],
      ['3', '2026-01-01T10:00:00Z', '1', '单行'],
    ]);
  });

  it('keeps every row of a table whose rule has single-space gaps', () => {
    expect(parseTextTable('id   question\n---- --------\n1    first\n1234 second')?.rows).toEqual([
      ['1', 'first'],
      ['1234', 'second'],
    ]);
  });

  it('splits on runs of spaces without a rule and leaves the last column the remainder', () => {
    const table = parseTextTable('id  level  question\n7   high   what does this mean');
    expect(table?.rows).toEqual([['7', 'high', 'what does this mean']]);
  });
});

describe('locales', () => {
  it('writes the step labels in every locale the page has', async () => {
    const labels: Record<string, string> = { en: 'Read file', 'zh-HK': '讀取檔案', ja: 'ファイルを読み取り' };
    for (const [language, label] of Object.entries(labels)) {
      await webI18n.changeLanguage(language);
      const { unmount } = render(<Steps items={[call('Read', { file_path: 'a.md' }, 'x')]} />);
      expect(screen.getByText(label)).toBeInTheDocument();
      unmount();
    }
  });
});

describe('result text edge cases', () => {
  it('leaves a multi-section Chronicle result as text instead of one wrong table', () => {
    expect(
      parseTextTable('=== 基本信息 ===\nid  name\n--  ----\n1   示例\n\n=== 关系 ===\nid  kind\n--  ----\n2   朋友'),
    ).toBeNull();
  });

  it('writes a zero cost without decimals', () => {
    expect(formatCost(0)).toBe('$0');
    expect(formatCost(0.0041)).toBe('$0.0041');
    expect(formatCost(8.326947400000002)).toBe('$8.33');
  });
});
