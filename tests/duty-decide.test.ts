import { it, beforeEach, afterEach, expect } from 'vitest';
import { fixture, request, submit, kiro, listing, models, quote, url } from './duty-fixture';
let f: ReturnType<typeof fixture>;
beforeEach(async () => {
  f = fixture();
  await f.call('runs', { runId: 'run' });
});
afterEach(() => f.sqlite.close());
const row = (s: string) => f.sqlite.prepare(s).get();
it('Kiro protects additions and changes the existing listing once', async () => {
  const r = await kiro(f);
  const same = await request(f, 'card', { verdict: 'same', entryId: r.answer.entryId });
  expect((await submit(f, same)).problems).toContain('new_facts:MiniMax-M2.5');
  expect((await submit(f, { ...r, answer: { ...r.answer, verdict: 'new' } })).problems).toContain(
    'similar_unexplained:' + r.answer.entryId,
  );
  expect(await submit(f, r)).toEqual({ state: 'asked', problems: [] });
  expect(await submit(f, r)).toEqual({ state: 'asked', problems: [] });
  expect(row('select count(*) n from offers')).toEqual({ n: 1 });
  expect(row("select count(*) n from review_tasks where kind='terms_change' and state='manual'")).toEqual({ n: 1 });
  expect(row("select state from review_tasks where kind='identity'")).toEqual({ state: 'resolved' });
  expect(row("select json_extract(candidate,'$.models') m from offer_proposals")).toEqual({ m: JSON.stringify(models) });
});
it('drops stale and rejects invalid proof before writing', async () => {
  const r = await kiro(f);
  r.pages[0].sourceText += 'x';
  expect((await submit(f, r)).state).toBe('refused');
  r.item.revision = '99';
  expect((await submit(f, r)).state).toBe('dropped');
  expect(row('select count(*) n from duty_decisions')).toEqual({ n: 0 });
});
it('checks media provenance', async () => {
  const r = await listing(f);
  const media = await request(
    f,
    'card',
    { ...r.answer, officialUrl: 'https://media.example/article' },
    'https://media.example/article',
  );
  expect((await submit(f, media)).problems).toContain('official_page_missing');
});
it('fills an initial draft without creating another', async () => {
  const r = await listing(f);
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(row("select count(*) n from offers where review_state='pending'")).toEqual({ n: 1 });
});
it('respects the listing cap', async () => {
  const r = await listing(f);
  for (let i = 0; i < 15; i++)
    f.sqlite
      .prepare(
        "insert into duty_decisions(id,ref,revision,run_id,state,verdict,detail_json,line_zh,created_at) values(?,?,'0','run','waiting','new','{}','','')",
      )
      .run('d' + i, 'r' + i);
  expect((await submit(f, r)).problems).toContain('cap:new');
});
it('persists only verified snippets on an offer', async () => {
  const old = await f.seed('old', 'live');
  expect(await submit(f, await request(f, 'offer', { entryId: old.canonicalOfferId, verdict: 'same' }))).toMatchObject({
    state: 'done',
  });
  expect(row('select snippets_json from offer_passages')).toEqual({ snippets_json: JSON.stringify([quote]) });
});
it.each(['park', 'reject', 'same', 'new'])('lead %s', async (verdict) => {
  const old = verdict === 'same' ? await f.seed('live', 'live') : null;
  f.sqlite.exec(`update leads set resolution='{"status":"manual"}',title='Vendor 免费额度' where id=1`);
  const input = await request(f, 'lead', {
    verdict,
    entryId: old?.canonicalOfferId ?? null,
    rejectCategory: verdict === 'reject' ? 'other' : null,
    fields: verdict === 'new' ? { ...(await import('./fixtures/identity/offer')).displayOffer(), creditValidity: null } : null,
  });
  if (input.answer.fields)
    for (const k of ['id', 'platformId', 'evidence', 'usdEstimate', 'usdMax']) delete input.answer.fields[k];
  expect(await submit(f, input)).toMatchObject({ state: ['new', 'park'].includes(verdict) ? 'parked' : 'done' });
  expect(row('select status from leads where id=1')).toEqual({
    status: verdict === 'same' ? 'linked' : verdict === 'reject' ? 'rejected' : 'reviewing',
  });
  if (verdict === 'new') expect(row("select url from leads where origin='telegram'")).toEqual({ url });
});
it.each(['reject', 'same'])('card %s', async (verdict) => {
  const old = await f.seed('old', 'live');
  await f.seed('candidate');
  const input = await request(f, 'card', { verdict, entryId: old.canonicalOfferId, rejectCategory: 'other' });
  expect(await submit(f, input)).toMatchObject({ state: 'done' });
  expect(row("select state from review_tasks where kind='identity'")).toEqual({ state: 'resolved' });
});
it('parks unknown vendors before asking for evidence', async () => {
  f.sqlite.exec(`update leads set resolution='{"status":"manual"}',title='unlisted' where id=1`);
  expect(await submit(f, await request(f, 'lead', { verdict: 'new' }))).toMatchObject({ state: 'parked' });
  expect(row("select json_extract(detail_json,'$.answer.reason') reason from duty_decisions")).toEqual({
    reason: '需要先登记厂商',
  });
});
it('parks an unreadable offer without requiring snippets', async () => {
  await f.seed('live', 'live');
  const r = await request(f, 'offer', { snippets: [] });
  r.pages = [];
  expect(await submit(f, r)).toMatchObject({ state: 'parked' });
});
it.each([true, false])('resumes interrupted updates only for equal values (%s)', async (equal) => {
  const r = await kiro(f);
  expect((await f.call('decisions', r)).body.more).toBe(true);
  f.sqlite.exec("update duty_runs set finished_at='2026-01-01'");
  await f.call('runs', { runId: 'second' });
  r.runId = 'second';
  if (!equal) r.answer.fields.models = models.slice(0, 6);
  expect(await submit(f, r)).toMatchObject({ state: equal ? 'asked' : 'parked' });
  expect(row("select count(*) n from review_tasks where kind='terms_change'")).toEqual({ n: 1 });
  expect(row("select state='resolved' closed from review_tasks where kind='identity'")).toEqual({ closed: Number(equal) });
});
it('refuses a product outside the catalog without creating a draft', async () => {
  const r = await listing(f);
  r.answer.membership = { productId: 'no-such-product', planIds: ['abc'], anyPaid: false };
  expect(await submit(f, r)).toMatchObject({ state: 'refused' });
  expect(row('select count(*) n from duty_decisions')).toEqual({ n: 0 });
});
it('keeps the owner approval guard usable after a model-only update', async () => {
  const r = await kiro(f, 'offer');
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  const task = row("select id,revision from review_tasks where kind='terms_change'") as any;
  await f.service.decideTask(task.id, {
    requestId: 'approve-models',
    expectedRevision: task.revision,
    action: 'approve',
    actor: 'owner',
    role: 'admin',
  });
  expect(row('select models from offers')).toEqual({ models: JSON.stringify(models) });
});
it('parks structured facts instead of offering a blocked approval', async () => {
  const r = await kiro(f);
  const { auditTerms } = await import('./fixtures/identity/audit');
  f.sqlite.prepare("update benefit_versions set facts_json=? where state='approved'").run(JSON.stringify(auditTerms()));
  expect(await submit(f, r)).toEqual({ state: 'parked', problems: ['facts'] });
});
it('keeps duty out of owner learning', async () => {
  const r = await kiro(f);
  await submit(f, r);
  expect(row("select count(*) n from offer_revisions where author='admin'")).toEqual({ n: 0 });
  const { findSameSourceRefusal } = await import('../src/worker/identity/reviewed-legacy');
  const c = row(
    "select c.raw_candidate_json raw,c.facts_json facts,d.actor from intake_candidates c join review_decisions d on d.candidate_id=c.id where d.action='reject'",
  ) as any;
  expect(c.actor).toBe('policy:duty-v1');
  expect(await findSameSourceRefusal(f.db, c.raw, JSON.parse(c.facts), { text: quote, truncated: false })).toBeNull();
});
it('does not ask twice for values the owner rejected', async () => {
  const r = await kiro(f, 'offer');
  await submit(f, r);
  const task = row("select id,revision from review_tasks where kind='terms_change'") as any;
  await f.service.decideTask(task.id, {
    requestId: 'reject-models',
    expectedRevision: task.revision,
    action: 'reject',
    reason: '不要这次更新',
    actor: 'owner',
    role: 'admin',
  });
  f.sqlite.exec("update duty_runs set finished_at='2026-12-01'");
  await f.call('runs', { runId: 'again' });
  r.runId = 'again';
  expect((await submit(f, r)).state).toBe('parked');
  f.sqlite.exec("update duty_runs set finished_at='2026-12-01';update duty_decisions set created_at='2026-01-01'");
  await f.call('runs', { runId: 'different' });
  r.runId = 'different';
  r.answer.fields.models = models.slice(0, 6);
  expect((await submit(f, r)).state).toBe('asked');
  const next = row("select id,revision from review_tasks where kind='terms_change' and state='manual'") as any;
  await f.service.decideTask(next.id, {
    requestId: 'accept-revised',
    expectedRevision: next.revision,
    actor: 'owner',
    role: 'admin',
    action: 'approve',
  });
  expect(row('select models from offers')).toEqual({ models: JSON.stringify(models.slice(0, 6)) });
});
it('keeps approved display and same-page matching intact through refused owner edits', async () => {
  const { findSameSourceReread } = await import('../src/worker/identity/reviewed-legacy');
  const { unknownIdentityTerms } = await import('../src/worker/identity/adapters');
  const { entityOfferVersion } = await import('../src/worker/identity/canonical');
  const old = await f.seed('original', 'live');
  const approved = () =>
    row(
      'select v.state,v.display_candidate_json from benefit_versions v join benefit_entities e on e.current_approved_version_id=v.id',
    ) as any;
  const before = approved(),
    display = JSON.parse(before.display_candidate_json);
  const observation = await f.observation('reread', display.evidence.excerpts.benefit);
  async function unchanged() {
    expect(approved()).toEqual(before);
    expect(
      await findSameSourceReread(f.db, JSON.stringify({ candidate: display }), unknownIdentityTerms(), observation, null),
    ).toMatchObject({ offerId: old.canonicalOfferId });
  }
  for (const action of ['reject', 'approve'] as const) {
    const e = row(
      'select e.id,e.business_revision,o.updated_at from benefit_entities e join offers o on o.id=e.canonical_offer_id',
    ) as any;
    const task = await f.service.editManagedOffer(old.canonicalOfferId!, {
      requestId: 'owner-' + action,
      expectedOfferVersion: entityOfferVersion(e, e.updated_at),
      actor: 'owner',
      fields: { models: models.slice(0, action === 'reject' ? 7 : 6) },
    });
    await unchanged();
    await f.service.decideTask(task.taskId!, {
      requestId: 'decide-' + action,
      expectedRevision: task.revision,
      actor: 'owner',
      role: 'admin',
      action,
      reason: '核对本次变更',
    });
    if (action === 'reject') await unchanged();
  }
  expect(JSON.parse(approved().display_candidate_json).models).toEqual(models.slice(0, 6));
});
