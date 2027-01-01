import { it, beforeEach, afterEach, expect } from 'vitest';
import { fixture, listing, submit, kiro, admin, reviewer, request, token, models } from './duty-fixture';
import { noticeAlarms } from '../src/worker/notice-alarms';
let f: ReturnType<typeof fixture>;
beforeEach(async () => {
  f = fixture();
  await f.call('runs', { runId: 'run' });
});
afterEach(() => f.sqlite.close());
const path = 'admin/screening/spot-check/duty';
const row = (sql: string) => f.sqlite.prepare(sql).get() as any;
async function undo() {
  const r = await f.call(path, undefined, admin);
  expect(r.body.decisions).toHaveLength(1);
  for (let n = 0; n < 6; n++) {
    const result = await f.call(path + '/' + r.body.decisions[0].id + '/undo', {}, admin);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    if (!result.body.more) break;
  }
  expect(row('select state,outcome from duty_decisions')).toEqual({ state: 'undone', outcome: 'wrong' });
}
it('isolates owner operations', async () => {
  for (const key of [reviewer, token]) {
    expect((await f.call(path, undefined, key)).status).toBe(key === token ? 401 : 403);
    expect((await f.call(path + '/id/undo', {}, key)).status).toBe(key === token ? 401 : 403);
  }
});
it('reports missed runs only after the first finish and clears on recovery', async () => {
  const alarm = async () => (await noticeAlarms({ DB: f.db } as any, new Date())).alarms.some((x) => x.key === 'duty_missing');
  expect(await alarm()).toBe(false);
  f.sqlite.exec("update duty_runs set ok=1,finished_at='2020-01-01'");
  expect(await alarm()).toBe(true);
  f.sqlite
    .prepare("insert into duty_runs(id,started_at,finished_at,ok) values('failed','2026-01-01',?,0)")
    .run(new Date().toISOString());
  expect(await alarm()).toBe(true);
  f.sqlite.prepare('update duty_runs set finished_at=?').run(new Date().toISOString());
  expect(await alarm()).toBe(false);
});
it('digest excludes proposals from the generic alerts', async () => {
  await submit(f, await kiro(f));
  f.sqlite.exec(`update leads set resolution='{"status":"manual"}' where id=1`);
  await submit(f, await request(f, 'lead'));
  f.sqlite
    .prepare('update duty_runs set finished_at=?,ok=1,stats_json=?')
    .run(new Date().toISOString(), JSON.stringify({ seen: 3, checked: 5 }));
  const { body } = await f.call('admin/notify?kind=digest', undefined, admin);
  expect(body.duty).toMatchObject({ ran: true, seen: 3, checked: 5 });
  expect(body.duty.updating[0].title).toContain('模型 5 个 → 7 个');
  expect(body.reviewAlerts).toEqual([]);
});
it.each(['same', 'reject', 'park'])('undo %s and leave it to the owner', async (verdict) => {
  const r = await kiro(f);
  await submit(
    f,
    await request(f, 'card', { verdict, entryId: r.answer.entryId, rejectCategory: 'other' }).then((x) => {
      if (verdict === 'same')
        f.sqlite.exec(
          "update intake_candidates set raw_candidate_json=json_set(raw_candidate_json,'$.candidate.models',json('[]')) where task_id is not null",
        );
      return x;
    }),
  );
  await undo();
  expect(row("select count(*) n from review_tasks where kind='identity' and state in ('open','manual')").n).toBe(1);
  expect((await f.call('work?kind=card')).body.items).toEqual([]);
});
it.each(['same', 'reject'])('undo lead %s', async (verdict) => {
  const old = await f.seed('live', 'live');
  f.sqlite.exec(`update leads set title='Vendor 免费',resolution='{"status":"manual"}' where id=1`);
  await submit(f, await request(f, 'lead', { verdict, entryId: old.canonicalOfferId, rejectCategory: 'other' }));
  await undo();
  expect(row('select status from leads where id=1').status).toBe('reviewing');
  expect((await f.call('work?kind=lead')).body.items).toEqual([]);
});
it.each([true, false])('undo listing, published %s', async (published) => {
  await submit(f, await listing(f));
  if (published) {
    f.sqlite.exec("update duty_decisions set due_at='2020-01-01'");
    await f.call('settle', { runId: 'run' });
  }
  await undo();
  expect(row('select review_state from offers').review_state).not.toBe('approved');
});
it.each([true, false])('undo update, applied %s', async (applied) => {
  await submit(f, await kiro(f));
  const d = row('select * from duty_decisions');
  if (applied)
    await f.service.decideTask(d.task_id, {
      action: 'approve',
      requestId: 'owner',
      expectedRevision: d.task_revision,
      actor: 'owner',
      role: 'admin',
    });
  await undo();
  expect(row('select models from offers').models).toBe(JSON.stringify(models.slice(0, 5)));
  expect(row('select count(*) n from offer_proposals').n).toBe(0);
  expect(row("select count(*) n from review_tasks where kind='identity' and state='open'").n).toBe(1);
});
it('an undo of a waiting draft cannot race the next settle call', async () => {
  await submit(f, await listing(f));
  const d = row('select id from duty_decisions');
  const result = await f.call(path + '/' + d.id + '/undo', {}, admin);
  expect(result.status).toBe(200);
  f.sqlite.exec("update duty_decisions set due_at='2020-01-01'");
  expect((await f.call('settle', { runId: 'run' })).body.published).toBe(0);
});
it('groups weekly results by New York calendar days and reports promotion', async () => {
  const { dutyDigest } = await import('../src/worker/duty/owner');
  f.sqlite
    .exec(`update duty_runs set started_at='2026-12-28T12:30:00Z',finished_at='2026-12-28T13:30:00Z',ok=1,stats_json='{"stage":{"updates":"wait","newWaitHours":20}}';
 insert into duty_runs(id,started_at,finished_at,ok,stats_json) values('previous','2026-12-27T12:30:00Z','2026-12-27T13:30:00Z',1,'{"stage":{"updates":"confirm","newWaitHours":20}}');
 insert into duty_decisions(id,run_id,ref,revision,verdict,task_id,line_zh,detail_json,state,outcome,outcome_at,created_at) values('w','previous','offer:a','0','update','t','a','{}','undone','wrong','2026-12-28T01:00:00Z','2026-12-27T12:35:00Z');`);
  const monday = await dutyDigest(f.db, new Date('2026-12-28T14:00:00Z'));
  expect(monday?.week).toEqual({ updates: 1, wrong: 1, ownerActions: 1 });
  expect(monday?.stageChange).toContain('20 小时');
  expect((await dutyDigest(f.db, new Date('2026-12-29T14:00:00Z')))?.week).toBeNull();
});
it('separates waiting updates and describes changed amounts in both lists', async () => {
  const { dutyDigest } = await import('../src/worker/duty/owner');
  const r = await kiro(f, 'offer');
  r.answer.aspects.amount = { state: 'changed', now: '10 美元', quote: r.answer.snippets[0] };
  r.answer.fields.valueText = '每月免费 10 美元';
  await submit(f, r);
  const digest = () => dutyDigest(f.db, new Date());
  expect((await digest())?.asked[0].title).toContain('额度 10 美元；模型 5 个 → 7 个');
  f.sqlite.exec("update duty_decisions set state='waiting'");
  const result = await digest();
  expect(result?.updating[0].title).toContain('额度 10 美元；模型 5 个 → 7 个');
  expect(result?.waiting).toEqual([]);
});
it('omits unchanged page checks from spot checks', async () => {
  const old = await f.seed('live', 'live');
  await submit(f, await request(f, 'offer', { entryId: old.canonicalOfferId, verdict: 'same' }));
  expect((await f.call(path, undefined, admin)).body.decisions).toEqual([]);
});
it('announces a new vendor URL only on its first run', async () => {
  const { dutyDigest } = await import('../src/worker/duty/owner');
  f.sqlite.exec(`update leads set title='Perch AI 免费',resolution='{"status":"manual"}' where id=1`);
  const r = await request(
    f,
    'lead',
    { verdict: 'new', reason:'自研图像模型。提供免费体验。',fields: { title: 'Perch AI Starter', valueText: '免费体验', type: 'trial' } },
    'https://www.perchai.app/pricing',
  );
  expect((await submit(f, r)).problems).toEqual(['new_vendor']);
  expect((await dutyDigest(f.db, new Date()))?.newVendors).toEqual([
    { reason:'自研图像模型。', title: 'Perch AI Starter', url: 'https://www.perchai.app/pricing' },
  ]);
  f.sqlite.exec(
    "update duty_runs set finished_at=started_at,started_at='2026-01-01';update duty_decisions set created_at='2026-01-01'",
  );
  await f.call('runs', { runId: 'later' });
  r.runId = 'later';
  expect((await submit(f, r)).problems).toEqual(['new_vendor']);
  expect((await dutyDigest(f.db, new Date()))?.newVendors).toEqual([]);
});
it.each(['waiting', 'asked'])('digest and spot checks show only the latest %s decision for an offer', async (state) => {
  const { dutyDigest } = await import('../src/worker/duty/owner');
  const r = state === 'waiting' ? await listing(f) : await kiro(f, 'offer');
  if (state === 'asked') r.answer.fields.models = models.slice(1);
  await submit(f, r);
  const d = row('select * from duty_decisions');
  f.sqlite.exec("insert into duty_runs(id,started_at,finished_at,ok) values('older','2020-01-01','2020-01-01',1)");
  f.sqlite
    .prepare(
      `insert into duty_decisions(id,run_id,ref,revision,verdict,offer_id,line_zh,detail_json,state,task_id,task_revision,due_at,created_at)
 select 'old','older','card:older',revision,verdict,offer_id,'过时草稿',json_set(detail_json,'$.fields.title','过时草稿'),state,task_id,task_revision-1,'2020-01-01',? from duty_decisions`,
    )
    .run(new Date(Date.now() - 60000).toISOString());
  const digest = await dutyDigest(f.db, new Date());
  expect(digest?.[state]).toHaveLength(1);
  expect(digest?.[state][0].title).not.toContain('过时草稿');
  expect((await f.call(path, undefined, admin)).body.decisions.map((x: any) => x.id)).toEqual([d.id]);
  if (state === 'waiting') {
    expect((await f.call('settle', { runId: 'run' })).body.dropped).toBe(1);
    expect(row("select state from duty_decisions where id='old'").state).toBe('dropped');
    expect(row("select state from duty_decisions where id!='old'").state).toBe('waiting');
  }
});

it('parks only proven paid bundles, shows the reason once and never changes the offer', async () => {
  const { dutyDigest } = await import('../src/worker/duty/owner');
  const old = await f.seed('bundle', 'live');
  const reason = '只有付费套餐包含此权益。'.repeat(6);
  const r = await request(f, 'offer', { verdict: 'reject', rejectCategory: 'paid_bundle', entryId: old.canonicalOfferId, reason });
  const before = row('select * from offers');
  for (const [patch, problem] of [[{ rejectCategory: 'other' }, 'entry_unknown'], [{ entryId: 'other' }, 'entry_unknown'],
    [{ snippets: ['invented text'] }, 'snippets_missing']] as const)
    expect((await submit(f, { ...r, answer: { ...r.answer, ...patch } })).problems).toContain(problem);
  expect(await submit(f, r)).toEqual({ state: 'parked', problems: ['delist'] });
  expect(row('select * from offers')).toEqual(before);
  expect(row('select count(*) n from offer_proposals')).toEqual({ n: 0 });
  expect(row('select snippets_json from offer_passages')).toEqual({ snippets_json: JSON.stringify([r.answer.snippets[0]]) });
  expect((await f.call(path, undefined, admin)).body.decisions[0]).toMatchObject({
    line: expect.stringContaining('建议下架'), reason,
  });
  expect((await dutyDigest(f.db, new Date()))?.delist).toEqual([{
    title: expect.stringContaining(before.title), reason: reason.slice(0,60), url: 'https://ai-yangmao.com/#admin-offer-' + old.canonicalOfferId,
  }]);
  f.sqlite.exec("update duty_runs set finished_at=started_at,started_at='2001-01-01'");
  await f.call('runs', { runId: 'next' });
  expect((await dutyDigest(f.db, new Date()))?.delist).toEqual([]);
});

it.each([
  ['OfficeAce', '注册送 4000 积分，首次体验 500 积分', '注册送 300 积分', '(4,000 注册奖励 +500 首次体验)积分 × (¥98 /2,000 积分)', 32.95, true],
  ['Higgsfield MCP', '赠送 100 积分', '3 天不限量', '100 credits × (99 USD/month equivalent annual / 3000 credits/month)', 3.3, true],
  ['千分位', '赠送 4000 积分', '赠送 300 积分', '4,000 × 0.01', 40, true],
  ['扣子', '赠送 1,500 积分', '60 积分相当于原来的 1,500 积分', '1500 × 0.01', 15, false],
  ['移除非计价数字', '赠送 100 积分，最多 3 天', '赠送 100 积分', '100 × 0.01', 1, false],
  ['Free.ai', '赠送 100 积分', null, '100 × 0.01', 1, false],
] as const)('checks valuation inputs through approval and undo for %s', async (title, before, after, formula, usdEstimate, stale) => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const r = await kiro(f, 'offer');
  const usdMax = title === 'OfficeAce' ? null : usdEstimate;
  const valuation = {
    version: 'v1', status: 'priced', method: 'official_price', period: 'one_time',
    usdEstimate, usdMax, fullValue: null, formula, inputs: {}, assumptions: [], reviewedAt: '2026-12-01',
    sources: [{ url: r.answer.officialUrl, checkedAt: '2026-12-01', excerpt: before, priceBasis: '积分单价' }],
  };
  f.sqlite.prepare('update offers set title=?,value_text=?,usd_estimate=?,usd_max=?,valuation=?')
    .run(title, before, usdEstimate, usdMax, JSON.stringify(valuation));
  if (after) {
    r.answer.fields.models = null;
    r.answer.fields.valueText = after;
    r.answer.aspects.models = { state: 'same', now: null, quote: null };
    const quote = title + ' 的免费权益已调整为：' + after;
    r.answer.aspects.amount = { state: 'changed', now: after, quote };
    r.answer.snippets = [quote];
    r.pages[0].sourceText = quote;
    r.pages[0].sourceFetch.contentHash = await sha256(quote);
  }
  expect(await submit(f, r)).toMatchObject({ state: after ? 'asked' : 'waiting' });
  const d = row('select * from duty_decisions');
  const { fields, previous } = JSON.parse(d.detail_json);
  const original = { usdEstimate, usdMax, valuation };
  const cleared = { usdEstimate: null, usdMax: null, valuation: null };
  if (stale) {
    expect(fields).toMatchObject(cleared);
    expect(previous).toMatchObject(original);
  } else expect(fields).not.toHaveProperty('valuation');
  await f.service.decideTask(d.task_id, {
    action: 'approve', requestId: 'approve', expectedRevision: d.task_revision, actor: 'owner', role: 'admin',
  });
  const money = () => {
    const record = row('select usd_estimate as usdEstimate,usd_max as usdMax,valuation from offers');
    return { ...record, valuation: JSON.parse(record.valuation) };
  };
  expect(money()).toEqual(stale ? cleared : original);
  await undo();
  expect(money()).toEqual(original);
});
it('stores refused material solely for owner inspection',async()=>{
  f.sqlite.exec(`update leads set title='待核实',resolution='{"status":"manual"}' where id=1`);
  const input=await request(f,'lead',{verdict:'park',reason:'核对未通过',snippets:[]});
  const original={verdict:'ended',reason:'活动已截止',quotes:['原引文'],deadline:'2026-10-10'};
  expect((await submit(f,{...input,original})).state).toBe('parked');
  expect(JSON.parse(row('select detail_json from duty_decisions').detail_json).original.reason).toBe('活动已截止');
  const decision=(await f.call(path,undefined,admin)).body.decisions[0];
  expect(decision.original).toEqual({verdict:'ended',reason:'活动已截止',quotes:['原引文'],deadline:'2026-10-10'});
  expect(decision.quotes).toEqual([]);
});
