import { it, beforeEach, afterEach, expect } from 'vitest';
import { fixture, admin } from './duty-fixture';
let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
});
afterEach(() => f.sqlite.close());
it('isolates credentials and locks unfinished runs', async () => {
  for (const key of ['', admin, 'wrong']) expect((await f.call('vendors', undefined, key)).status).toBe(401);
  expect((await f.call('admin/whoami')).status).toBe(401);
  expect((await f.call('runs', { runId: 'a' })).status).toBe(200);
  expect((await f.call('runs', { runId: 'b' })).status).toBe(409);
  f.sqlite.exec("update duty_runs set started_at='2020-01-01'");
  expect((await f.call('runs', { runId: 'b' })).status).toBe(200);
});
it('filters manual leads and open cards and pages stably', async () => {
  f.sqlite.exec(`update leads set resolution='{"status":"manual"}' where id=1;
 insert into leads(origin,url,status,resolution) values('manual','https://other.test','reviewing','{"status":"retry"}');`);
  expect((await f.call('work?kind=lead')).body.items.map((x: any) => x.ref)).toEqual(['lead:1']);
  for (let i = 0; i < 23; i++)
    f.sqlite
      .prepare('insert into review_tasks(id,task_key,kind) values(?,?,?)')
      .run('t' + i, 'k' + i, i === 0 ? 'terms_change' : i === 1 ? 'evidence_reopen' : 'identity');
  const first = (await f.call('work?kind=card')).body;
  expect(first.items).toHaveLength(20);
  const all = first.items.concat((await f.call('work?kind=card&cursor=' + first.nextCursor)).body.items);
  expect(new Set(all.map((x: any) => x.ref)).size).toBe(22);
});
it('returns vendor history but only watches active web evidence', async () => {
  const live = await f.seed('live', 'live');
  await f.seed('candidate');
  expect((await f.call('work?kind=card')).body.items[0].platformId).toBe('vendor');
  expect((await f.call('vendors/vendor')).body.entries[0].status).toBe('live');
  const work = async () => (await f.call('work?kind=offer')).body.items;
  const [o] = await work();
  expect(o.ref).toBe('offer:' + live.canonicalOfferId);
  const check = { offerId: live.canonicalOfferId, url: o.sourceUrl, state: 'unreadable' };
  expect((await f.call('pages', { checks: Array(50).fill(check) })).status).toBe(200);
  f.sqlite.exec(`update offers set tags='["reset"]'`);
  expect(await work()).toHaveLength(1);
  for (const change of [
    "tags='[]',withdrawn_at='2020-01-01'",
    "withdrawn_at=null,end_kind='date',claim_end='2020-01-01'",
    "end_kind='unknown', evidence=json_set(evidence,'$.url','https://x.com/a/status/1')",
    "evidence=json_set(evidence,'$.url','https://mp.weixin.qq.com/s/x')",
  ]) {
    f.sqlite.exec('update offers set ' + change);
    if (change.includes('evidence=')) expect(await work()).toHaveLength(1);
    else expect(await work()).toEqual([]);
  }
});
it('honors parks by revision and hides waiting and asked tasks', async () => {
  await f.call('runs', { runId: 'one' });
  for (const state of ['waiting', 'asked', 'parked']) {
    f.sqlite.prepare("insert into review_tasks(id,task_key,kind) values(?,?,'initial')").run(state, state);
    f.sqlite
      .prepare(
        "insert into duty_decisions(id,run_id,ref,revision,verdict,line_zh,detail_json,state,created_at) values(?,'one',?,'0','new','x','{}',?,?)",
      )
      .run(state, 'card:' + state, state, new Date().toISOString());
  }
  expect((await f.call('work?kind=card')).body.items).toEqual([]);
  f.sqlite.exec('update review_tasks set revision=1');
  expect((await f.call('work?kind=card')).body.items.map((x: any) => x.ref)).toEqual(['card:parked']);
});
it.each(['ended', 'rejected'])('includes %s in comparisons', async (status) => {
  await f.seed('first', status === 'ended' ? 'live' : 'rejected');
  if (status === 'ended') f.sqlite.exec("update offers set end_kind='date',claim_end='2020-01-01'");
  expect((await f.call('vendors/vendor')).body.entries[0].status).toBe(status);
});

it.each(['identity', 'initial'])('a rerun leaves an undone %s listing pending for the owner', async (kind) => {
  const { request, submit, admin } = await import('./duty-fixture');
  await f.call('runs', { runId: 'first' });
  await f.seed('from-card', kind);
  const original = (await f.call('work?kind=card')).body.items[0];
  const r = await request(f, 'card', { verdict: 'new', fields: original.terms });
  expect(await submit(f, { ...r, runId: 'first' })).toMatchObject({ state: 'waiting' });
  const d = f.sqlite.prepare('select * from duty_decisions').get() as any;
  expect('card:' + d.task_id === original.ref).toBe(kind === 'initial');
  f.sqlite.exec('update duty_runs set finished_at=started_at,ok=1');
  expect((await f.call('runs', { runId: 'second' })).status).toBe(200);
  expect((await f.call('settle', { runId: 'second' })).body).toEqual({ published: 0, dropped: 0, more: false });
  expect((await f.call('work?kind=card')).body.items).toEqual([]);
  expect(f.sqlite.prepare("select count(*) n,max(due_at) due from duty_decisions where state='waiting'").get()).toEqual({
    n: 1,
    due: d.due_at,
  });
  expect((await f.call('admin/screening/spot-check/duty/' + d.id + '/undo', {}, admin)).body).toEqual({ more: false });
  expect((await f.call('work?kind=card')).body.items).toEqual([]);
  expect(f.sqlite.prepare('select review_state from offers where id=?').get(d.offer_id)).toEqual({ review_state: 'pending' });
  expect(f.sqlite.prepare('select state from review_tasks where id=?').get(d.task_id)).toEqual({ state: 'manual' });
});
it.each(['waiting', 'asked'])(
  'suppresses %s by task id even after revision changes and releases inactive holds',
  async (state) => {
    await f.call('runs', { runId: 'first' });
    f.sqlite.exec(
      "insert into review_tasks(id,task_key,kind,revision,state) values('derived','derived','evidence_reopen',9,'manual')",
    );
    f.sqlite
      .prepare(
        "insert into duty_decisions(id,run_id,ref,revision,verdict,task_id,task_revision,line_zh,detail_json,state,created_at) values('hold','first','offer:old','1','update','derived',1,'x','{}',?,?)",
      )
      .run(state, new Date().toISOString());
    f.sqlite.exec('update duty_runs set finished_at=started_at,ok=1');
    await f.call('runs', { runId: 'second' });
    expect((await f.call('work?kind=card')).body.items).toEqual([]);
    for (const next of ['dropped', 'undone', 'parked']) {
      f.sqlite.prepare("update duty_decisions set state=? where id='hold'").run(next);
      expect((await f.call('work?kind=card')).body.items.map((x: any) => x.ref)).toEqual(['card:derived']);
    }
  },
);

it.each(['2026-12-28T13:00:00Z', '2026-07-01T12:00:00Z'])('limits catch-up runs by New York day at %s', async (at) => {
  const { vi } = await import('vitest');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const attempt = (runId: string) => f.call('runs', { runId, ifMissed: true });
    const skip = { status: 409, body: { error: 'not_needed' } };
    vi.setSystemTime(Date.parse(at) - 1);
    expect(await attempt('early')).toMatchObject(skip);
    vi.setSystemTime(Date.parse(at));
    const yesterday = new Date(Date.now() - 8 * 3600000 - 1).toISOString();
    f.sqlite.prepare("insert into duty_runs(id,started_at,finished_at,ok) values('previous',?,?,1)").run(yesterday,yesterday);
    expect((await attempt('first')).status).toBe(200);
    expect(await attempt('busy')).toMatchObject({ status: 409, body: { error: 'busy' } });
    f.sqlite.exec("update duty_runs set finished_at=started_at,ok=1 where id='first'");
    expect(await attempt('success')).toMatchObject(skip);
    f.sqlite.exec("update duty_runs set ok=0 where id='first'");
    for (const id of ['second','third']) {
      expect((await attempt(id)).status).toBe(200);
      f.sqlite.exec('update duty_runs set finished_at=started_at,ok=0 where finished_at is null');
    }
    expect(await attempt('fourth')).toMatchObject(skip);
    expect((await f.call('runs', { runId: 'manual' })).status).toBe(200);
  } finally {
    vi.useRealTimers();
  }
});

it('uses the latest model decision, never the daily passage check, for 30-day reviews', async () => {
  await f.seed('kimi', 'live');
  f.sqlite.exec(`update offers set type='gift',claim_end=null,end_kind='unknown';
    insert into offer_passages select id,json_extract(evidence,'$.url'),'["original"]',datetime('now'),0 from offers;
    insert into duty_runs(id,started_at) values('a','2026-01-01'),('b','2026-02-01');
    insert into duty_decisions(id,run_id,ref,revision,verdict,line_zh,detail_json,state,created_at)
      select duty_runs.id,duty_runs.id,'offer:'||offers.id,'0','same','x','{}','done','2020-01-01' from duty_runs,offers`);
  const due = async () => (await f.call('work?kind=offer')).body.items[0].recheck;
  for (const days of [29, 30]) {
    f.sqlite
      .prepare("update duty_decisions set created_at=? where id='b'")
      .run(new Date(Date.now() - days * 86400000).toISOString());
    expect(!!(await due())).toBe(days === 30);
  }
  for (const type of ['standing', 'apply', 'free']) {
    f.sqlite.prepare('update offers set type=?,claim_end=?').run(type, type === 'free' ? '2099-01-01' : null);
    expect(!!(await due())).toBe(false);
  }
});

it('derives the deadline from claimStart, publication or X snowflake, never from personal validity', async () => {
  await f.seed('kilo', 'live');
  const post = 'https://x.com/vendor/status/' + ((BigInt(Date.parse('2026-10-19T12:00Z')) - 1288834974657n) << 22n);
  for (const [quote, start, published, end] of [
    ["it's FREE in Kilo for a week", '2026-10-09', '2026-10-11', '2026-10-16'],
    ["it's FREE in Kilo for a week", null, '2026-10-09', '2026-10-16'],
    ['free for the next 3 days', null, null, '2026-10-22'],
    ['FREE on Cloudbud for 7 days', null, null, '2026-10-26'],
    ['Free for the first month after launch', '2026-10-19', null, '2026-11-19'],
    ['上线首月免费', null, '2026-10-19', '2026-11-19'],
    ['Hy Image 3.5 preview is FREE on GMI Cloud for 7 days', '2026-09-30', null, '2026-10-07'],
    ['每次发放的活动积分有效期为 1 天，从发放之时起算。', '2026-01-19', null, null],
    ...['有效期至领取日后第 7 天', '14 天 Pro 试用', '首次使用 5 天内每日发放'].map((q) => [q, null, null, null]),
  ]) {
    f.sqlite
      .prepare(
        `update offers set type='free',claim_start=?,published_at=?,claim_end=null,end_kind='unknown',
      evidence=json_set(evidence,'$.url',?,'$.excerpts',json_object('benefit',?))`,
      )
      .run(start, published, post, quote);
    const [item] = (await f.call('work?kind=offer')).body.items;
    expect(item.durationEnd ?? null).toBe(end);
    expect(item.backfillAt).toBe(start ?? published ?? f.sqlite.prepare('select discovered_at d from offers').get()!.d);
  }
});

it('rechecks existing baselines without an offer decision using verification then creation time', async () => {
  await f.seed('legacy', 'live');
  f.sqlite.exec(`update offers set type='free',claim_end=null,end_kind='unknown';
    insert into offer_passages select id,json_extract(evidence,'$.url'),'["original"]',datetime('now'),0 from offers`);
  const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
  for (const [verified, created, expected] of [
    [ago(29), ago(60), false],
    [ago(30), ago(60), true],
    [null, ago(29), false],
    [null, ago(30), true],
  ] as const) {
    f.sqlite.prepare('update offers set last_verified_at=?,created_at=?').run(verified, created);
    expect((await f.call('work?kind=offer')).body.items[0].recheck).toBe(expected);
  }
});
