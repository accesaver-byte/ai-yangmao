import { it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import {
  codexJudge,
  parked,
  JudgeFailed,
  JudgeBreach,
  JudgeUnavailable,
  LOCKED,
  type Batch,
} from '../scripts/duty/judge';
import { answerJsonSchema } from '../src/shared/duty';

const batch: Batch = {
  vendor: null,
  items: [{ item: { ref: 'lead:one', title: 'untrusted' } as any, pages: [], entries: [] }],
  search: false,
};
function fake(answer = '{"answers":[]}', event = '', failure = '') {
  const inputs: string[] = [];
  const run = vi.fn((command, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    child.stdin.on('data', (data) => inputs.push(String(data)));
    child.stdin.on('finish', () => {
      writeFileSync(args[args.indexOf('-o') + 1], answer);
      child.stdout.end(event + '\n');
      child.stderr.end(failure);
      setImmediate(() => child.emit('close', failure ? 1 : 0));
    });
    return child;
  });
  return { run, inputs, judge: codexJudge({ run: run as any }) };
}
it('isolates the child, sends a JSON user message and cleans up', async () => {
  vi.stubEnv('DUTY_TOKEN', 'should-never-leak');
  try {
    const { judge, run, inputs } = fake();
    await judge({ ...batch, search: true });
    const [cmd, args, opts] = run.mock.calls[0];
    expect(cmd).toBe('codex');
    expect(Object.keys(opts.env).sort()).toEqual(['CODEX_HOME', 'HOME', 'LANG', 'PATH']);
    expect(JSON.stringify([args, opts.env, inputs])).not.toContain('should-never-leak');
    expect(args).toEqual([
      'exec',
      ...LOCKED,
      '-m',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort="medium"',
      '-c',
      'developer_instructions=' + JSON.stringify(readFileSync('scripts/duty/prompt.md', 'utf8')),
      '--web-search',
      'live',
      '--json',
      '--output-schema',
      opts.cwd + '/schema.json',
      '-o',
      opts.cwd + '/answer.json',
      '-',
    ]);
    expect(LOCKED).toContain('shell_tool');
    expect(LOCKED).toContain('read-only');
    expect(JSON.parse(inputs[0]).items[0].title).toBe('untrusted');
    expect(existsSync(opts.cwd)).toBe(false);
    expect(answerJsonSchema()).toHaveProperty('properties.answers');
  } finally {
    vi.unstubAllEnvs();
  }
});
it.each([
  { type: 'command_execution' },
  { type: 'file_change' },
  { type: 'tool_call', tool: 'view_image' },
  { type: 'mcp_tool_call', tool: 'apply_patch' },
])('stops on %j', async (item) => {
  await expect(fake(undefined, JSON.stringify({ type: 'item.started', item })).judge(batch)).rejects.toThrow(
    JudgeBreach,
  );
});
it.each(['usage limit', 'not logged in', 'unknown feature'])('stops on %s', async (error) => {
  await expect(fake(undefined, '', error).judge(batch)).rejects.toThrow(JudgeUnavailable);
});
it.each(['{"answers":[]}', '{"answers":[{"ref":"lead:two"}]}'])('parks missing references', async (output) => {
  expect(await fake(output).judge(batch)).toMatchObject([{ ref: 'lead:one', verdict: 'park' }]);
});
it('retries malformed JSON once then parks', async () => {
  const { run, judge } = fake('oops');
  expect(await judge(batch)).toMatchObject([{ ref: 'lead:one', verdict: 'park' }]);
  expect(run).toHaveBeenCalledTimes(2);
});
it('accepts the CLI web wrapper but still checks nested events', async () => {
  const wrapper = JSON.stringify({ type: 'item.started', item: { type: 'tool_call', tool: 'exec' } }) + '\n';
  await expect(
    fake(undefined, wrapper + '{"item":{"type":"web_search"}}').judge({ ...batch, search: true }),
  ).resolves.toHaveLength(1);
  await expect(fake(undefined, wrapper + '{"item":{"type":"command_execution"}}').judge(batch)).rejects.toThrow(
    JudgeBreach,
  );
});
it('allows reconnect events followed by a valid answer', async () => {
  await expect(fake(undefined, '{"type":"error","message":"reconnecting"}').judge(batch)).resolves.toHaveLength(1);
});
it.each([
  ['usage_limit_reached', 'quota'],
  ['not logged in', 'login'],
  ['unknown flag', 'version'],
])('classifies JSON failure %s', async (message, reason) => {
  await expect(
    fake(undefined, JSON.stringify({ type: 'turn.failed', error: { message } })).judge(batch),
  ).rejects.toMatchObject({ reason });
});
it('treats exit failures, empty files, timeout and failed turns as local failures', async () => {
  for (const f of [fake(undefined, '', 'connection reset'), fake(''), fake(undefined, '{"type":"turn.failed"}')])
    await expect(f.judge(batch)).rejects.toBeInstanceOf(JudgeFailed);
  const f = fake();
  const spawn = f.run.getMockImplementation()!;
  f.run.mockImplementation((...args) => {
    const child = spawn(...args);
    child.stdin.removeAllListeners('finish');
    child.kill.mockImplementation(() => child.emit('close', null));
    return child;
  });
  await expect(codexJudge({ run: f.run as any, timeoutMs: 10 })(batch)).rejects.toBeInstanceOf(JudgeFailed);
});
it('uses diagnostic error events only when execution actually fails', async () => {
  const event = '{"type":"error","message":"401 unauthorized, refreshing"}';
  await expect(fake(undefined, event).judge(batch)).resolves.toHaveLength(1);
  await expect(fake('', event).judge(batch)).rejects.toMatchObject({ reason: 'login' });
  await expect(
    fake(undefined, '{"type":"item.completed","item":{"type":"agent_message","text":"usage limit"}}').judge(batch),
  ).resolves.toHaveLength(1);
});
it('does not include the card draft identifier or repeated draft in the model input', async () => {
  const { judge, inputs } = fake();
  await judge({
    ...batch,
    items: [
      {
        item: { ref: 'card:a', ownDraftId: 'draft-qn69' } as any,
        entries: [{ id: 'draft-qn69' } as any],
        pages: [],
      },
    ],
  });
  expect(inputs[0]).not.toContain('draft-qn69');
  expect(inputs[0]).not.toContain('ownDraftId');
});
it('gives the CLI nullable controlled enums for all fixed display fields', async () => {
  const { judge, run } = fake();
  const spawn = run.getMockImplementation()!;
  let schema: any;
  run.mockImplementation((cmd, args, options) => {
    schema = JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    return spawn(cmd, args, options);
  });
  await judge(batch);
  const fields = schema.properties.answers.items.properties.fields.anyOf.find(
    (x: any) => x.type === 'object',
  ).properties;
  for (const [name, value] of Object.entries({
    type: 'apply',
    modalities: 'text',
    claimMethod: 'signup',
    audience: 'unclear',
    endKind: 'standing',
    tags: 'daily',
  })) {
    const options = fields[name].anyOf;
    expect(options.some((s: any) => s.type === 'null')).toBe(true);
    const defined = options.find((s: any) => s.type !== 'null');
    expect((defined.items ?? defined).enum).toContain(value);
  }
});
it('does not pass the optional reader credential to the judge', async () => {
  vi.stubEnv('EXA_API_KEY', 'synthetic-reader-only');
  try {
    const { judge, run, inputs } = fake();
    await judge({ ...batch, search: true });
    const [, args, options] = run.mock.calls[0];
    expect(options.env).not.toHaveProperty('EXA_API_KEY');
    expect(JSON.stringify([args, options.env, inputs])).not.toContain('synthetic-reader-only');
  } finally {
    vi.unstubAllEnvs();
  }
});
it.each(['list_mcp_resources', 'list_mcp_resource_templates'])(
  'permits only the codex resource listing %s',
  async (tool) => {
    const event = (server: string) =>
      JSON.stringify({
        type: 'item.started',
        item: { id: 'item_3', type: 'mcp_tool_call', server, tool, arguments: {} },
      });
    const accepted = { ...parked('lead:one'), verdict: 'reject', rejectCategory: 'non_ai' };
    const output = JSON.stringify({ answers: [accepted] });
    const good = fake(output, event('codex'));
    expect(await good.judge(batch)).toEqual([accepted]);
    expect(good.run.mock.results[0].value.kill).not.toHaveBeenCalled();
    const bad = fake(output, event('other'));
    await expect(bad.judge(batch)).rejects.toMatchObject({ tool });
    expect(bad.run.mock.results[0].value.kill).toHaveBeenCalledWith('SIGKILL');
  },
);
it('reports only the sanitized tool name from a blocked item', async () => {
  const tool = 'view_image!!\n:' + 'x'.repeat(90);
  const bad = fake(
    undefined,
    JSON.stringify({ type: 'item.started', item: { type: 'mcp_tool_call', tool, server: 'codex' } }),
  );
  await expect(bad.judge(batch)).rejects.toMatchObject({ tool: 'view_image:' + 'x'.repeat(49) });
});
it('sends the UTC minute and the New York date and requires pagesToRead in the model schema', async () => {
  const { judge, inputs } = fake();
  await judge({ ...batch, today: '2026-12-27', now: '2026-12-28T01:08Z' });
  expect(JSON.parse(inputs[0])).toMatchObject({ today: '2026-12-27', now: '2026-12-28T01:08Z' });
  const schema = answerJsonSchema() as any;
  expect(schema.properties.answers.items.required).toContain('pagesToRead');
});

it.each(['pipeline/learned-rules.md','scripts/duty/prompt.md'])('keeps the four December 28 intake decisions in %s',path=>{
 const rules=readFileSync(path,'utf8');
 expect(rules).toMatch(/看广告.*数额官方未写明/);
 expect(rules).toMatch(/国家.*城市.*年龄/);
 expect(rules).toContain('旅行者本来就要付的住宿，入住后不用另外付费就能领 AI 会员或额度的可收，写清条件。');
 if(path.endsWith('prompt.md')) {
   expect(rules).toMatch(/ordinary_discount.*买 AI 会员或礼品卡.*充值后送.*硬件附送.*不属于消费促销/);
   expect(rules).toMatch(/设备持有人专享.*gift.*pay:购买一加手机/);
   expect(rules).toMatch(/已结束.*更晚.*update.*2027-11-01/);
 }
 else expect(rules).toContain('除上面的旅行住宿外，消费返利');
 expect(rules).toMatch(/积分.*AI 调用.*AI 会员/);
});

it('bounds the actual serialized input for an English lead and 150 catalog rows', async () => {
  const { judge, inputs } = fake();
  const entries = Array.from({ length: 150 }, (_, i) => ({
    id: 'identity-11111111-1111-1111-1111-' + String(i).padStart(12, '0'),
    code: 'code',
    status: 'live',
    terms: {
      title: '示例办公应用首次激活桌面端送个人基础版会员或 500 积分 ' + i,
      type: 'trial',
      valueText: '新用户激活后可免费使用 30 天',
      claimStart: '2026-01-01',
      claimEnd: '2027-11-01',
      models: ['Example Pro'],
      steps: ['下载安装桌面应用', '登录并激活'],
      requirements: ['net'],
    },
    quotes: ['Annual membership promotion. '.repeat(4)],
    url: 'https://vendor.example/' + i,
  }));
  const vendor = { platform: { id: 'vendor', name: 'Vendor' }, entries, products: [], profile: '', sources: [] };
  const item = { ...batch.items[0].item, title: 'Free membership for first-time desktop activation' };
  await judge({
    ...batch,
    now: '2026-12-28T12:00Z',
    today: '2026-12-28',
    vendor: vendor as any,
    items: [
      {
        item,
        entries: entries.slice(0, 5) as any,
        pages: [
          { url: 'https://vendor.example/terms', official: true, text: 'Free access for desktop users. '.repeat(50) },
        ],
      },
    ],
  });
  const wire = JSON.parse(inputs[0]);
  expect(wire.vendor.entries).toBeUndefined();
  expect(wire.directory).toHaveLength(150);
  expect(wire.entries).toHaveLength(5);
  expect(wire.directory[149]).toContain(entries[149].id + '｜' + entries[149].terms.title + '｜2027-11-01｜在领');
  const instructions = readFileSync('scripts/duty/prompt.md', 'utf8');
  console.log(
    '150 entries: directory, serialized input, instructions + input',
    JSON.stringify(wire.directory).length,
    inputs[0].length,
    instructions.length + inputs[0].length,
  );
  expect(inputs[0].length).toBeLessThan(22000);
});
