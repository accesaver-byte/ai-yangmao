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
  for (const change of [
    'tags=\'["reset"]\'',
    "tags='[]',withdrawn_at='2020-01-01'",
    "withdrawn_at=null,end_kind='date',claim_end='2020-01-01'",
    "end_kind='unknown', evidence=json_set(evidence,'$.url','https://x.com/a/status/1')",
    "evidence=json_set(evidence,'$.url','https://mp.weixin.qq.com/s/x')",
  ]) {
    f.sqlite.exec('update offers set ' + change);
    expect(await work()).toEqual([]);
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
