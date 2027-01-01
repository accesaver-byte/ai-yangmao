import { it, beforeEach, afterEach, expect } from 'vitest';
import { fixture, listing, submit, kiro } from './duty-fixture';
import { refreshOutcomes, dutyStage } from '../src/worker/duty/stage';
let f: ReturnType<typeof fixture>;
beforeEach(async () => {
  f = fixture();
  await f.call('runs', { runId: 'run' });
});
afterEach(() => f.sqlite.close());
const settle = async () => (await f.call('settle', { runId: 'run' })).body;
const due = () => f.sqlite.exec("update duty_decisions set due_at='2020-01-01'");
const decision = () => f.sqlite.prepare('select * from duty_decisions').get() as any;
it('waits, publishes once and credits a week later', async () => {
  await submit(f, await listing(f));
  expect(Date.parse(decision().due_at) - Date.parse(decision().created_at)).toBeGreaterThanOrEqual(72000000);
  expect((await settle()).published).toBe(0);
  due();
  expect(await settle()).toEqual({ published: 1, dropped: 0, more: false });
  expect(decision().decision_id).toBeTruthy();
  expect(f.sqlite.prepare('select review_state from offers').get()).toEqual({ review_state: 'approved' });
  await refreshOutcomes(f.db);
  expect(decision().outcome).toBeNull();
  await refreshOutcomes(f.db, new Date(Date.now() + 8 * 86400000));
  expect(decision().outcome).toBe('right');
  f.sqlite.exec("update offers set withdrawn_at='2026-01-01'");
  await refreshOutcomes(f.db);
  expect(decision().outcome).toBe('wrong');
});
it.each(['edit', 'reject', 'guard'])('drops %s and never retries', async (action) => {
  await submit(f, await listing(f));
  due();
  const d = decision();
  if (action === 'edit')
    await f.service.editManagedOffer(d.offer_id, {
      taskId: d.task_id,
      expectedTaskRevision: d.task_revision,
      requestId: 'owner-edit',
      fields: { title: '新的名称' },
      actor: 'owner',
    });
  if (action === 'reject')
    await f.service.decideTask(d.task_id, {
      expectedRevision: d.task_revision,
      requestId: 'owner-reject',
      action: 'reject',
      reason: '不适合',
      role: 'admin',
      actor: 'owner',
    });
  if (action === 'guard') f.sqlite.exec('update review_tasks set base_version_id=version_id');
  expect((await settle()).dropped).toBe(1);
  expect((await settle()).dropped).toBe(0);
  expect(decision().state).toBe(action === 'guard' ? 'parked' : 'dropped');
  if (action === 'guard') {
    f.sqlite.exec("update duty_runs set finished_at='2020-01-01';update duty_decisions set created_at=datetime('now','-1 day')");
    await f.call('runs', { runId: 'tomorrow' });
    expect((await f.call('work?kind=card')).body.items).toEqual([]);
  }
  if (action === 'guard') expect(JSON.parse(decision().detail_json).problems).toContain('approval_guard');
  if (action === 'reject') expect(decision().outcome).toBe('wrong');
});
it.each([true, false])('releases the page after owner approval (edited %s)', async (edited) => {
  await submit(f, await kiro(f, 'offer'));
  const d = decision();
  let revision = d.task_revision;
  if (edited)
    revision = (
      await f.service.editManagedOffer(d.offer_id, {
        taskId: d.task_id,
        expectedTaskRevision: revision,
        requestId: 'owner-edit',
        fields: { title: '改写标题' },
        actor: 'owner',
      })
    ).revision;
  await f.service.decideTask(d.task_id, {
    expectedRevision: revision,
    requestId: 'owner-approve',
    action: 'approve',
    role: 'admin',
    actor: 'owner',
  });
  await refreshOutcomes(f.db, new Date(Date.now() + 7 * 86400000));
  expect(decision()).toMatchObject({ state: 'done', outcome: 'right' });
  expect((await f.call('work?kind=offer')).body.items).toHaveLength(1);
});
it.each(['new', 'update'])('earns and loses %s autonomy', async (verdict) => {
  let n = 0;
  const add = (outcome = 'right') => {
    const id = 'r' + ++n;
    f.sqlite
      .prepare(
        "insert into duty_decisions(id,run_id,ref,revision,verdict,state,detail_json,line_zh,created_at,outcome,outcome_at) values(?,'run',?,'1',?,'done','{}','','',?,?)",
      )
      .run(id, id, verdict, outcome, new Date(n * 1000).toISOString());
  };
  const earned = async () => {
    const s = await dutyStage(f.db);
    return verdict === 'new' ? s.newWaitHours === 0 : s.updates === 'wait';
  };
  const goal = verdict === 'new' ? 50 : 30;
  add('wrong');
  for (let i = 1; i < goal; i++) add();
  expect(await earned()).toBe(false);
  add();
  expect(await earned()).toBe(true);
  for (let i = 0; i < 20; i++) add();
  add('wrong');
  expect(await earned()).toBe(true);
  add('wrong');
  expect(await earned()).toBe(false);
});
it('settles a promoted listing via a bounded continuation', async () => {
  for (let n = 0; n < 50; n++)
    f.sqlite
      .prepare(
        "insert into duty_decisions(id,run_id,ref,revision,verdict,state,detail_json,line_zh,created_at,outcome,outcome_at) values(?,'run',?,'1','new','done','{}','','','right','')",
      )
      .run('h' + n, 'h' + n);
  f.sqlite.exec("update duty_runs set finished_at='2020-01-01'");
  await f.call('runs', { runId: 'today' });
  const r = await listing(f);
  r.runId = 'today';
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(f.sqlite.prepare('select review_state from offers').get()).toEqual({ review_state: 'approved' });
});
it.each(['v1', 'v2'] as const)('publishes all-unknown %s identity candidates via the real service', async (shape) => {
  const { request } = await import('./duty-fixture');
  await f.seed('candidate', 'identity', {}, shape);
  const fields = (await f.call('work?kind=card')).body.items[0].terms;
  const membership = shape === 'v2' ? { productId: 'vendor', planIds: ['vendor-pro'], anyPaid: false } : null;
  if (membership) {
    const product = {
      id: 'vendor',
      name: 'Vendor',
      aliases: [],
      status: 'verified',
      sourceUrl: 'https://vendor.example',
      verifiedAt: '2026-12-01',
      revision: 1,
    };
    f.sqlite.prepare('update membership_catalog set data_json=? where id=1').run(
      JSON.stringify({
        products: [product],
        plans: [{ ...product, id: 'vendor-pro', productId: 'vendor', name: 'Vendor Pro', billing: 'paid' }],
      }),
    );
  }
  const input = await request(f, 'card', { verdict: 'new', fields, membership });
  expect(await submit(f, input)).toMatchObject({ state: 'waiting' });
  if (membership) f.sqlite.exec('update membership_catalog set revision=revision+1');
  due();
  expect(await settle()).toMatchObject({ published: 1, dropped: 0 });
  const stored = f.sqlite.prepare('select review_state, membership_requirement from offers').get() as any;
  expect(stored.review_state).toBe('approved');
  if (membership) expect(JSON.parse(stored.membership_requirement).status).toBe('confirmed');
});
it('updates a legacy listing with all facts unknown', async () => {
  const { request, models, quote } = await import('./duty-fixture');
  const old = await f.seed('legacy', 'live', {}, 'legacy');
  const r = await request(f, 'offer', { verdict: 'update', entryId: old.canonicalOfferId });
  r.answer.aspects.models = { state: 'changed', now: '7', quote };
  r.answer.fields = Object.fromEntries(
    Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [k, k === 'models' ? models : null]),
  );
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  const d = decision();
  await f.service.decideTask(d.task_id, {
    actor: 'owner',
    requestId: 'owner',
    role: 'admin',
    action: 'approve',
    expectedRevision: d.task_revision,
  });
  expect(f.sqlite.prepare('select models from offers').get()).toEqual({ models: JSON.stringify(models) });
});
it('lists without broken dollar values and clears a pending unmapped plan while retaining the name', async () => {
  const r = await listing(f);
  const membership = {
    schemaVersion: 'membership-v1',
    status: 'needs_review',
    catalogRevision: 0,
    anyOf: [],
    legacyText: ['Vendor Plus'],
    evidenceUrls: [],
  };
  f.sqlite
    .prepare(
      "update benefit_versions set display_candidate_json=json_set(display_candidate_json,'$.usdEstimate',20,'$.usdMax',40,'$.valuation',null,'$.membershipRequirement',json(?),'$.requirements',json(?))",
    )
    .run(JSON.stringify(membership), JSON.stringify(['member:Vendor Plus']));
  f.sqlite
    .prepare('update offers set usd_estimate=20,usd_max=40,membership_requirement=?,requirements=?')
    .run(JSON.stringify(membership), JSON.stringify(['member:Vendor Plus']));
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  due();
  expect(await settle()).toMatchObject({ published: 1 });
  expect(
    f.sqlite.prepare('select review_state,usd_estimate,usd_max,valuation,membership_requirement,value_text from offers').get(),
  ).toEqual({
    review_state: 'approved',
    usd_estimate: null,
    usd_max: null,
    valuation: null,
    membership_requirement: null,
    value_text: expect.stringContaining('Vendor Plus'),
  });
});
it('accepts an official post naming a free feature without numbers on a registered non-crawled source', async () => {
  const { request } = await import('./duty-fixture');
  const { sha256 } = await import('../src/shared/identity/normalize');
  const address = 'https://mp.weixin.qq.com/s/registered';
  f.sqlite
    .prepare("insert into sources(id,platform_id,kind,url,tier,enabled) values('manual-wechat','vendor','manual',?,'official',0)")
    .run(address);
  await f.seed('trial', 'initial', { requirements: ['unknown'] });
  const r = await request(f, 'card', { verdict: 'new' }, address);
  const quote = '新用户可免费体验 Genkai 视频转动漫';
  r.pages[0].sourceText = quote;
  r.pages[0].sourceFetch.contentHash = await sha256(quote);
  r.answer.snippets = [quote];
  const fields = Object.fromEntries(Object.keys((await f.call('work?kind=card')).body.items[0].terms).map((k) => [k, null]));
  r.answer.fields = {
    ...fields,
    title: 'Genkai 视频转动漫',
    type: 'trial',
    valueText: '新用户可免费体验 Genkai 视频转动漫，次数官方未写明',
  };
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  due();
  expect(await settle()).toMatchObject({ published: 1 });
});
it('retains unmapped membership names when an identity card creates a new draft', async () => {
  const { request } = await import('./duty-fixture');
  const membershipRequirement = {
    schemaVersion: 'membership-v1',
    status: 'needs_review',
    catalogRevision: 0,
    anyOf: [],
    legacyText: ['Cloud Premium'],
    evidenceUrls: [],
  };
  await f.seed('member', 'identity', { membershipRequirement, requirements: ['member:Cloud Premium'] });
  const r = await request(f, 'card', {
    verdict: 'new',
    fields: { title: '会员福利', type: 'perk', valueText: '可领取免费 API 额度' },
  });
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  due();
  expect(await settle()).toMatchObject({ published: 1 });
  expect(f.sqlite.prepare('select membership_requirement,value_text from offers').get()).toMatchObject({
    membership_requirement: null,
    value_text: expect.stringContaining('Cloud Premium'),
  });
});

it.each(['fresh', 'same', 'empty', 'older', 'automatic'])('checks missing evidence on update: %s', async (mode) => {
  await submit(f, await kiro(f, 'offer'));
  const d = decision();
  f.sqlite.exec("update offers set verify_result='evidence_missing', last_verified_at='2020-01-01'");
  if (mode === 'same') f.sqlite.exec("update offers set evidence=json_extract((select candidate from offer_proposals),'$.evidence')");
  if (mode === 'empty') f.sqlite.exec("update benefit_versions set display_candidate_json=json_set(display_candidate_json,'$.evidence.excerpts',json('{}')) where id=(select version_id from review_tasks where kind='terms_change'); update offer_proposals set candidate=json_set(candidate,'$.evidence.excerpts',json('{}'))");
  if (mode === 'older') f.sqlite.exec("update offers set last_verified_at='2099-01-01'");
  if (mode === 'automatic') {
    f.sqlite.exec("update duty_decisions set state='waiting'");
    due();
    expect(await settle()).toMatchObject({ published: 1 });
  } else {
    const approval = f.service.decideTask(d.task_id, {
      expectedRevision: d.task_revision, requestId: 'review', action: 'approve', role: 'admin', actor: 'owner',
    });
    if (mode === 'empty' || mode === 'older') {
      await expect(approval).rejects.toMatchObject({ status: 400 });
      return;
    }
    await approval;
  }
  expect(f.sqlite.prepare('select verify_result from offers').get()).toEqual({ verify_result: '审核员确认官方证据' });
});

it('replays a corrected old score before later judgments and dates a subsequent withdrawal anew', async () => {
  const { readFileSync } = await import('node:fs');
  const r = await kiro(f, 'offer');
  r.answer.fields.models = r.answer.fields.models.slice(1); // ordinary edit, scored outside the low-risk window
  await submit(f, r);
  const d = decision();
  const edit = await f.service.editManagedOffer(d.offer_id, {
    taskId: d.task_id, expectedTaskRevision: d.task_revision, requestId: 'copy',
    fields: { title: '改写标题' }, actor: 'owner',
  });
  await f.service.decideTask(d.task_id, {
    expectedRevision: edit.revision, requestId: 'approve', action: 'approve', role: 'admin', actor: 'owner',
  });
  f.sqlite.exec("update duty_decisions set state='done',outcome='wrong',outcome_at='2026-01-01'");
  for (let n = 1; n <= 30; n++) {
    f.sqlite.prepare(`insert into duty_decisions(id,run_id,ref,revision,verdict,state,detail_json,line_zh,created_at,outcome,outcome_at)
      values(?,'run',?,'1','update','done','{}','','',?,'2026-02-01')`).run('s'+n,'s'+n,n === 30 ? 'wrong' : 'right');
  }
  f.sqlite.exec(readFileSync('migrations/0057_duty_rescore.sql', 'utf8'));
  expect(decision()).toMatchObject({ outcome: null, outcome_at: '2026-01-01' });
  await refreshOutcomes(f.db);
  expect(decision()).toMatchObject({ outcome: 'right', outcome_at: '2026-01-01' });
  expect((await dutyStage(f.db)).updates).toBe('wait');
  f.sqlite.exec("update offers set withdrawn_at='2026-03-01'");
  const now = new Date('2026-03-02');
  await refreshOutcomes(f.db, now);
  expect(decision()).toMatchObject({ outcome: 'wrong', outcome_at: now.toISOString() });
  expect((await dutyStage(f.db)).updates).toBe('confirm');
});

it('scores removed models against the task version, even if the live offer later adds them back', async () => {
  await submit(f, await kiro(f, 'offer'));
  const d = decision();
  const edit = await f.service.editManagedOffer(d.offer_id, {
    taskId: d.task_id, expectedTaskRevision: d.task_revision, requestId: 'remove',
    fields: { models: ['model-v1', 'Alpha'] }, actor: 'owner',
  });
  await f.service.decideTask(d.task_id, {
    expectedRevision: edit.revision, requestId: 'approve', action: 'approve', role: 'admin', actor: 'owner',
  });
  f.sqlite.prepare('update offers set models=?').run(JSON.stringify(JSON.parse(d.detail_json).fields.models));
  await refreshOutcomes(f.db);
  expect(decision().outcome).toBe('wrong');
});
