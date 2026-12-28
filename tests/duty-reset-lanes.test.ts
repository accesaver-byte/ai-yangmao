import { it, beforeEach, afterEach, expect } from 'vitest';
import { fixture, admin, request, submit } from './duty-fixture';
import { sha256 } from '../src/shared/identity/normalize';
import { workQueue } from '../scripts/duty/run';
import { checkAnswer, dutyAnswer } from '../src/shared/duty';
let f: ReturnType<typeof fixture>;
beforeEach(async () => {
  f = fixture();
  for (const id of ['kiro', 'moonshot', 'openai', 'google', 'anthropic', 'xai'])
    f.sqlite
      .prepare("insert or ignore into platforms(id,name,type,status,site) values(?,?,'lab','approved',?)")
      .run(id, id, 'https://' + id + '.example');
  await f.call('runs', { runId: 'run' });
});
afterEach(() => f.sqlite.close());
const cards = async () => (await f.call('work?kind=card')).body.items;
async function candidate(platformId: string | null, tags = ['reset']) {
  const c = await f.seed('claim', 'identity');
  f.sqlite
    .prepare(
      "update intake_candidates set raw_candidate_json=json_set(raw_candidate_json,'$.candidate.platformId',?,'$.candidate.tags',json(?),'$.candidate.type','perk') where id=?",
    )
    .run(platformId, JSON.stringify(tags), c.candidateId);
  return c;
}
function offer(id: string, pid: string, start: number, end: number) {
  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  f.sqlite
    .prepare(
      `insert into offers(id,platform_id,title,type,tags,modalities,claim_method,requirements,value_text,claim_start,claim_end,end_kind,review_state,evidence)
 values(?,?,?,'perk','["reset"]','["text"]','auto','["net"]','订阅用量重置',?,?,'date','approved',?)`,
    )
    .run(
      id,
      pid,
      id,
      day(start),
      day(end),
      JSON.stringify({
        tier: 'site',
        url: 'https://' + pid + '.example/' + id,
        excerpts: { benefit: 'The usage quota has reset.' },
      }),
    );
}
it('lets Kiro through the client queue and creates a pending draft for a one-off grant', async () => {
  await candidate('kiro');
  const items = await workQueue((async (path: string) => (await f.call(path.slice(1))).body) as any, 'card');
  expect(items).toHaveLength(1);
  const r = await request(
    f,
    'card',
    {
      verdict: 'new',
      fields: { title: 'Kiro 付费用户加赠', type: 'perk', tags: [], valueText: '付费用户加赠 10,000 积分' },
    },
    'https://kiro.example/perk',
  );
  const text = 'Paid members receive 10,000 bonus credits.';
  r.pages[0].sourceText = text;
  r.pages[0].sourceFetch.contentHash = await sha256(text);
  r.answer.snippets = [text];
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(f.sqlite.prepare('select review_state,tags from offers').get()).toEqual({
    review_state: 'pending',
    tags: '[]',
  });
});
it.each(['openai', 'google', 'xai', 'anthropic', null])('skips reset cards for %s', async (pid) => {
  await candidate(pid);
  expect(await cards()).toEqual([]);
});
it('skips a reset source even without a tag or a matching issuer', async () => {
  await candidate('kiro', []);
  f.sqlite.exec("update source_observations set trust_json=json_set(trust_json,'$.sourceId','aihot-claude-resets')");
  expect(await cards()).toEqual([]);
});
it('watches non-channel resets and keeps only recent or active channel resets for matching', async () => {
  await candidate('moonshot');
  expect(await cards()).toHaveLength(1);
  offer('old', 'openai', -90, -89);
  offer('active', 'openai', -90, 1);
  offer('recent', 'openai', -30, -29);
  offer('kimi', 'moonshot', -10, 1);
  expect((await f.call('vendors/openai')).body.entries.map((x: any) => x.id).sort()).toEqual(['active', 'recent']);
  expect((await f.call('vendors/moonshot')).body.entries.map((x: any) => x.id)).toEqual(['kimi']);
  expect((await f.call('work?kind=offer')).body.items.map((x: any) => x.ref)).toEqual(['offer:kimi']);
});
it.each(['same', 'duplicate', 'update', 'ended'])('channel reset comparison with %s', async (verdict) => {
  offer('recent', 'openai', -4, -3);
  f.sqlite.exec(`update leads set title='OpenAI 订阅用量重置',resolution='{"status":"manual"}' where id=1`);
  const r = await request(
    f,
    'lead',
    {
      verdict: verdict === 'duplicate' ? 'reject' : verdict,
      entryId: 'recent',
      rejectCategory: verdict === 'duplicate' ? 'duplicate' : null,
    },
    'https://openai.example/recent',
  );
  const item = (await f.call('work?kind=lead')).body.items[0];
  const vendor = (await f.call('vendors/openai')).body;
  const problems = checkAnswer({
    item,
    entries: vendor.entries,
    vendor,
    answer: r.answer,
    pages: [],
    today: '2026-12-28',
  });
  const result = await submit(f, r);
  if (verdict === 'same' || verdict === 'duplicate') {
    expect(problems).toEqual([]);
    expect(result.state).toBe('done');
    expect(f.sqlite.prepare('select offer_id from leads where id=1').get()?.offer_id).toBe('recent');
  } else {
    expect(problems).toContain('reset');
    expect(result.problems).toContain('reset');
    expect(f.sqlite.prepare('select count(*) n from offer_proposals').get()?.n).toBe(0);
  }
});
it.each([
  ['google', 'standing', ['daily', 'reset']],
  ['openai', 'perk', ['reset']],
] as const)('checks %s %s draft tags before routing to the cloud', async (platformId, type, tags) => {
  await candidate(platformId, []);
  const url = 'https://' + platformId + '.example/plan';
  const r = await request(
    f,
    'card',
    {
      verdict: 'new',
      fields: { title: '订阅额度', valueText: '免费编程额度', type, tags },
    },
    url,
  );
  const answer = dutyAnswer.parse(r.answer);
  const problems = checkAnswer({
    item: (await cards())[0],
    answer,
    entries: [],
    today: '2026-12-28',
    pages: [{ url, text: r.pages[0].sourceText, official: true }],
  });
  // Send the unmodified response so the Worker must independently apply the same rule.
  const result = await submit(f, r);
  if (type === 'standing') {
    expect(problems).toEqual([]);
    expect(answer.fields?.tags).toEqual(['daily']);
    expect(result).toEqual({ state: 'waiting', problems: [] });
    expect(f.sqlite.prepare('select tags from offers').get()?.tags).toBe('["daily"]');
  } else {
    expect(problems).toEqual(['reset']);
    expect(result).toEqual({ state: 'refused', problems: ['reset'] });
    expect(f.sqlite.prepare('select count(*) n from offers').get()?.n).toBe(0);
  }
});
it('blocks a new OpenAI reset even when the original card had no tags', async () => {
  await candidate('openai', []);
  const r = await request(
    f,
    'card',
    { verdict: 'new', fields: { title: 'OpenAI 订阅重置', valueText: '订阅用量重置', type: 'perk', tags: ['reset'] } },
    'https://openai.example/perk',
  );
  expect((await submit(f, r)).problems).toContain('reset');
});
it.each([
  ['官方三期规则仅确认任务赠送额度和邀请重置奖励，缺少官方依据', [], false],
  ['每日 UTC 00:00 重置，缺少官方依据', [], false],
  ['需要人工核对', ['other', 'reset'], true],
  ['reset：本次 OpenAI 用量重置尚未收录', [], true],
  ['核对未通过：重置由云端处理；请核对', [], true],
] as const)('checks parked leads, cards and backlog for %s', async (reason, problems, visible) => {
  const card = await candidate('openai', []);
  f.sqlite.exec(`update leads set title='OpenAI reset',resolution='{"status":"manual"}' where id=1`);
  for (const kind of ['lead', 'card']) {
    const input = await request(f, kind, { verdict: 'park', reason });
    expect((await submit(f, input)).state).toBe('parked');
  }
  f.sqlite
    .prepare("update duty_decisions set detail_json=json_set(detail_json,'$.problems',json(?))")
    .run(JSON.stringify(problems));
  f.sqlite
    .prepare('update review_tasks set created_at=? where id=?')
    .run(new Date(Date.now() - 72 * 3600000).toISOString(), card.taskId);
  const { reviewAlerts: alerts, leadBacklog } = (await f.call('admin/notify?kind=digest', undefined, admin)).body;
  expect(leadBacklog).toBe(visible ? 1 : 0);
  expect(alerts.some((x: any) => x.key.startsWith('lead:1:'))).toBe(visible);
  expect(alerts.some((x: any) => x.taskId === card.taskId)).toBe(visible);
  expect(alerts.some((x: any) => x.key.startsWith('backlog:identity:'))).toBe(visible);
});
