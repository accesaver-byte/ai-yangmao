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
  expect(await submit(f, r)).toEqual({ state: 'waiting', problems: [] });
  expect(await submit(f, r)).toEqual({ state: 'waiting', problems: [] });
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
  expect((await submit(f, media)).problems).toContain('official_page_missing:media.example');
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
  expect(await submit(f, input)).toMatchObject({ state: verdict==='new'?'waiting':verdict==='park'?'parked':'done' });
  expect(row('select status from leads where id=1')).toEqual({
    status: verdict === 'same' || verdict==='new' ? 'linked' : verdict === 'reject' ? 'rejected' : 'reviewing',
  });
  if (verdict === 'new') {
    expect(await submit(f,input)).toMatchObject({state:'waiting'});
    expect(row('select count(*) n from offers')).toEqual({n:1});
    expect(row('select count(*) n from leads')).toEqual({n:1});
  }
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
  expect(await submit(f, await request(f, 'lead', { verdict: 'new', officialUrl: null }))).toMatchObject({ state: 'parked' });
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
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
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
  expect((await submit(f, r)).state).toBe('waiting');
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
it('asks about US Google AI Pro student eligibility f4hb and retains supported steps only', async () => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const old = await f.seed('live', 'live', { title: 'Google AI Pro 美国学生' });
  await f.seed('student');
  const r = await request(f, 'card', { entryId: old.canonicalOfferId, verdict: 'update' });
  const page = 'New and existing students qualify with a payment method. Go to one.google.com.';
  r.pages[0].sourceText = page;
  r.pages[0].sourceFetch.contentHash = await sha256(page);
  r.answer.aspects.audience = { state: 'changed', now: '老会员也能领，需要付款方式', quote: page };
  r.answer.snippets = [page];
  r.answer.fields = Object.fromEntries(Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [k, null]));
  Object.assign(r.answer.fields, {
    audience: 'all',
    requirements: ['student', 'card'],
    steps: ['打开 one.google.com，添加付款方式'],
    models: ['unverified'],
    claimMethod: 'code',
  });
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  const draft = JSON.parse(String(row('select candidate from offer_proposals')?.candidate));
  expect(draft).toMatchObject({
    audience: 'all',
    requirements: ['student', 'card'],
    steps: r.answer.fields.steps,
    models: ['model-v1'],
    claimMethod: 'signup',
  });
});
it('Samsung Galaxy XR gift can wait with no supplied time zone and an age in steps', async () => {
  const r = await listing(f);
  Object.assign(r.answer.fields, { title: 'Samsung Galaxy XR 礼物', steps: ['年满 18 岁后申请'], sourceTz: null });
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(row('select source_tz from offers')).toEqual({ source_tz: 'UTC' });
});
it('OnePlus 15 may repeat another pending draft but never itself or a rejected draft', async () => {
  const { auditTerms } = await import('./fixtures/identity/audit');
  const drafts = [];
  for (const id of ['oneplus-first', 'oneplus-second']) {
    const text = 'OnePlus gift ' + id + ' 10 USD';
    const c = await f.candidate(
      id,
      await f.observation(id, text),
      text,
      { ...auditTerms(id), benefitPools: [] },
      { id, title: 'OnePlus 15 gift' },
    );
    const receipt = await f.service.resolveCandidate(c.candidateId, id);
    expect(receipt.outcome).toBe('created_pending');
    drafts.push(receipt);
  }
  const cards = (await f.call('work?kind=card')).body.items;
  const [a, b] = drafts;
  const input = await request(f, 'card', { verdict: 'same', entryId: b.canonicalOfferId });
  function target(source: any, dest: any) {
    const card = cards.find((c: any) => c.ref === 'card:' + source.taskId);
    return {
      ...input,
      item: { ref: card.ref, revision: card.revision },
      answer: { ...input.answer, ref: card.ref, entryId: dest.canonicalOfferId },
    };
  }
  expect((await submit(f, target(a, a))).problems).toContain('entry_unknown');
  expect(await submit(f, target(a, b))).toMatchObject({ state: 'done' });
  expect((await submit(f, target(b, a))).problems).toContain('entry_unknown');
  expect(row("select count(*) n from offers where review_state='pending'")).toEqual({ n: 1 });
});
it('Muse Ember 1.1 free until 15 December x0au is rejected as expired before listing', async () => {
  await f.seed('ember', 'initial', { title: 'Muse Ember 1.1', claimEnd: '2026-12-15', endKind: 'date' });
  const r = await request(f, 'card', { verdict: 'reject', rejectCategory: 'expired', reason: '12 月 15 日已结束，从未上架' });
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(row("select reason_code from review_decisions where action='reject'")).toEqual({ reason_code: 'expired' });
});
it('persists named exceptions on Higgsfield and exposes them to the owner', async () => {
  const old = await f.seed('live', 'live', { title: 'Higgsfield' });
  await f.seed('examples', 'identity', { models: ['GPT Image 2.6', 'Gemini 3.8 Flash'] });
  const explained = ['GPT Image 2.6', 'Gemini 3.8 Flash'].map((fact) => ({ fact, why: '原文只举例说明用途' }));
  const r = await request(f, 'card', { verdict: 'same', entryId: old.canonicalOfferId, explained });
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(JSON.parse(String(row('select detail_json from duty_decisions')?.detail_json)).answer.explained).toEqual(explained);
  const { admin } = await import('./duty-fixture');
  const decision = (await f.call('admin/screening/spot-check/duty', undefined, admin)).body.decisions[0];
  expect(decision.reason).toContain('GPT Image 2.6');
  expect(decision.reason).toContain('原文只举例说明用途');
});
it('guards reciprocal pending closures in the same mutation as rejection', async () => {
  const { auditTerms } = await import('./fixtures/identity/audit');
  const { decide } = await import('../src/worker/duty/decide');
  const drafts = [];
  for (const id of ['oneplus-a', 'oneplus-b']) {
    const text = 'OnePlus gift ' + id + ' 10 USD';
    const c = await f.candidate(
      id,
      await f.observation(id, text),
      text,
      { ...auditTerms(id), benefitPools: [] },
      { id, title: 'OnePlus 15 gift' },
    );
    drafts.push(await f.service.resolveCandidate(c.candidateId, id));
  }
  const cards = (await f.call('work?kind=card')).body.items;
  const input = await request(f, 'card', { verdict: 'same' });
  await Promise.all(
    drafts.map((draft, n) => {
      const card = cards.find((c: any) => c.ref === 'card:' + draft.taskId);
      return decide(f.db, {
        ...input,
        item: { ref: card.ref, revision: card.revision },
        answer: { ...input.answer, ref: card.ref, entryId: drafts[1 - n].canonicalOfferId },
      } as any);
    }),
  );
  expect(row("select count(*) n from offers where review_state='pending'")).toEqual({ n: 1 });
});
it('does not let a fabricated capture become a parked baseline', async () => {
  await f.seed('live', 'live');
  const r = await request(f, 'offer');
  r.pages[0].sourceText += ' extra';
  expect(await submit(f, r)).toMatchObject({ state: 'parked' });
  expect(row('select count(*) n from offer_passages')).toEqual({ n: 0 });
});
it('keeps the no-baseline park cooldown', async () => {
  await f.seed('live', 'live');
  const r = await request(f, 'offer', { snippets: [] });
  expect(await submit(f, r)).toMatchObject({ state: 'parked' });
  expect((await f.call('work?kind=offer')).body.items).toEqual([]);
});
it('normalizes Doubao check-in standing without a deadline', async () => {
  const r = await listing(f);
  Object.assign(r.answer.fields, { title: '豆包签到', type: 'standing', endKind: 'unknown' });
  expect(await submit(f, r)).toEqual({ state: 'waiting', problems: [] });
  expect(row('select type,end_kind from offers')).toEqual({ type: 'standing', end_kind: 'standing' });
});
it.each(['apply', 'standing'])('normalizes a %s proposal through owner approval', async (type) => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const tz = 'Pacific/Kiritimati';
  const old = await f.seed('live', 'live', { type, endKind: 'standing', sourceTz: tz });
  const ending = type === 'apply',
    text = ending
      ? "Our current cohort is now full, and we're not accepting new applications right now"
      : 'New deadline is January 15, 2030.';
  const r = await request(f, 'offer', {
    verdict: ending ? 'ended' : 'update',
    entryId: old.canonicalOfferId,
    snippets: ending ? [] : [text],
  });
  r.pages[0].sourceText = text;
  r.pages[0].sourceFetch.contentHash = await sha256(text);
  r.answer.aspects[ending ? 'available' : 'deadline'] = { state: 'changed', now: ending ? null : '2030-01-15', quote: text };
  if (!ending)
    r.answer.fields = Object.fromEntries(
      Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [
        k,
        k === 'claimEnd' ? '2030-01-15' : k === 'endKind' ? 'date' : null,
      ]),
    );
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  const d = row('select * from duty_decisions') as any;
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: tz });
  if (ending) expect(JSON.parse(d.detail_json).answer.reason).toContain('官方没写结束日期，按核对日 ' + today + ' 记录。');
  await f.service.decideTask(d.task_id, {
    requestId: 'approve-terms',
    actor: 'owner',
    role: 'admin',
    expectedRevision: d.task_revision,
    action: 'approve',
  });
  expect(row('select type,claim_end,end_kind from offers')).toEqual({
    type: 'free',
    claim_end: ending ? today : '2030-01-15',
    end_kind: 'date',
  });
});
it.each(['card', 'lead'])('PPIO closes %s as duplicate of rejected offer with no new facts', async (kind) => {
  const old = await f.seed('old', 'rejected', { title: 'PPIO 免费额度' });
  if (kind === 'card') await f.seed('ppio', 'identity');
  else f.sqlite.exec(`update leads set title='Vendor PPIO 免费额度',resolution='{"status":"manual"}' where id=1`);
  const input = await request(f, kind, { verdict: 'reject', entryId: old.canonicalOfferId, rejectCategory: 'duplicate' });
  expect(await submit(f, input)).toMatchObject({ state: 'done' });
  expect(row("select reason_code,reason_text from review_decisions where actor='policy:duty-v1'")).toMatchObject({
    reason_code: 'duplicate',
    reason_text: expect.stringContaining('PPIO 免费额度'),
  });
  if (kind === 'lead')
    expect(row('select status,offer_id from leads where id=1')).toEqual({ status: 'rejected', offer_id: null });
});
it('does not allow a duplicate refusal with missing targets or new amounts', async () => {
  const old = await f.seed('old', 'rejected');
  await f.seed('extra', 'identity', { valueText: '注册领取 400 credits' });
  const r = await request(f, 'card', { verdict: 'reject', entryId: null, rejectCategory: 'duplicate' });
  expect((await submit(f, r)).problems).toContain('entry_unknown');
  r.answer.entryId = old.canonicalOfferId;
  expect((await submit(f, r)).problems).toContain('new_facts:400');
  expect(row('select count(*) n from duty_decisions')).toEqual({ n: 0 });
});
it('returns one actionable issue for each invalid field', async () => {
  const r = await listing(f);
  r.answer.fields.valueText = '额'.repeat(208);
  r.answer.fields.steps = Array(11).fill('注册');
  r.answer.fields.title = '长'.repeat(121);
  expect((await submit(f, r)).problems).toEqual(
    expect.arrayContaining([
      'invalid_fields:valueText 现有 208 字，上限 200 字，至少删 8 字',
      'invalid_fields:steps 现有 11 条，上限 10 条，至少删 1 条',
      'invalid_fields:title 现有 121 字，上限 120 字，至少删 1 字',
    ]),
  );
});
it('puts the unlisted plan first in steps when the description is already full', async () => {
  const membershipRequirement = {
    schemaVersion: 'membership-v1',
    status: 'needs_review',
    catalogRevision: 0,
    anyOf: [],
    legacyText: ['Premium'],
    evidenceUrls: [],
  };
  await f.seed('long', 'initial', { membershipRequirement, requirements: ['member:Premium'] });
  const r = await request(f, 'card', {
    verdict: 'new',
    fields: { title: '会员福利', type: 'perk', valueText: '额'.repeat(200) },
  });
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(JSON.parse(String(row('select steps from offers')?.steps))[0]).toContain('Premium');
});
it.each([null, 100])('handles an ended apply_max valuation with usdEstimate %s', async (usdEstimate) => {
  const old = await f.seed('cohort', 'live', { type: 'apply', endKind: 'standing' });
  const valuation = {
    version: 'v1',
    status: 'priced',
    method: 'face_value',
    period: 'apply_max',
    usdEstimate,
    usdMax: 1000,
    fullValue: null,
    formula: '最高可申请 $1,000',
    inputs: {},
    sources: [{ url, checkedAt: '2026-12-01', excerpt: 'Up to $1,000', priceBasis: '申请上限' }],
    assumptions: [],
    reviewedAt: '2026-12-01',
  };
  const { offerIn } = await import('../src/shared/ingest');
  const display = JSON.parse(
    String(row("select display_candidate_json from benefit_versions where state='approved'")?.display_candidate_json),
  );
  const priced = offerIn.parse({ ...display, usdEstimate, usdMax: 1000, valuation });
  f.sqlite.prepare("update benefit_versions set display_candidate_json=? where state='approved'").run(JSON.stringify(priced));
  f.sqlite.prepare('update offers set usd_max=1000,usd_estimate=?,valuation=?').run(usdEstimate, JSON.stringify(valuation));
  const r = await request(f, 'offer', { verdict: 'ended', entryId: old.canonicalOfferId });
  const { sha256 } = await import('../src/shared/identity/normalize');
  const ended = '开发者 7 天免费窗口已结束';
  r.pages[0].sourceText = ended;
  r.pages[0].sourceFetch.contentHash = await sha256(ended);
  r.answer.aspects.available = { state: 'changed', now: '不再接受申请', quote: ended };
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  const proposal = JSON.parse(String(row('select candidate from offer_proposals')?.candidate));
  const expected = usdEstimate === null ? null : { ...valuation, period: 'first30' };
  const cap = usdEstimate === null ? null : 1000;
  if (usdEstimate === null)
    for (const period of ['one_time', 'first30', 'monthly']) {
      expect(offerIn.safeParse({ ...proposal, usdMax: 1000, valuation: { ...valuation, period } }).success).toBe(false);
    }
  expect(proposal).toMatchObject({ type: 'free', endKind: 'date', valuation: expected, usdMax: cap, usdEstimate });
  const d = row('select * from duty_decisions') as any;
  expect(JSON.parse(d.detail_json).answer.reason).toContain('官方没写结束日期，按核对日');
  await f.service.decideTask(d.task_id, {
    requestId: 'approve-cohort',
    expectedRevision: d.task_revision,
    action: 'approve',
    actor: 'owner',
    role: 'admin',
  });
  expect(row('select type,usd_max,usd_estimate,valuation from offers')).toEqual({
    type: 'free',
    usd_max: cap,
    usd_estimate: usdEstimate,
    valuation: expected ? expect.any(String) : null,
  });
  if (expected) expect(JSON.parse(String(row('select valuation from offers')?.valuation))).toEqual(expected);
});
it('returns the own pending id alongside an initial card', async () => {
  const own = await f.seed('draft', 'initial');
  expect((await f.call('work?kind=card')).body.items[0].ownDraftId).toBe(own.canonicalOfferId);
});
it('reports a registered but unreadable Tripo URL to the program', async () => {
  const r = await listing(f);
  f.sqlite.exec("update platforms set site='https://tripo3d.ai' where id='vendor'");
  r.answer.officialUrl = 'https://studio.tripo3d.ai/benefit';
  r.pages = [];
  expect((await submit(f, r)).problems).toContain('official_page_unreadable:' + r.answer.officialUrl);
});
it.each([
  'bbs.vendor.example/a',
  'forum.vendor.example/a',
  'forums.vendor.example/a',
  'community.vendor.example/a',
  'discuss.vendor.example/a',
  'cloud.tencent.com/developer/article/1',
  'cloud.tencent.com/developer/column/1',
  'cloud.tencent.com/developer/ask/1',
  'developer.aliyun.com/article/1',
  'developer.aliyun.com/ask/1',
  'developer.volcengine.com/articles/1',
])('blocks user content on %s unless the exact source is registered', async (path) => {
  const address = 'https://' + path,
    host = new URL(address).hostname;
  f.sqlite.prepare('update platforms set site=? where id=?').run('https://' + host.split('.').slice(-2).join('.'), 'vendor');
  const initial = await listing(f);
  const r = await request(f, 'card', { verdict: 'new', fields: initial.answer.fields }, address);
  expect((await submit(f, r)).problems).toContain('official_page_missing:' + host);
  f.sqlite
    .prepare("insert into sources(id,platform_id,kind,url,tier,enabled) values('verified','vendor','manual',?,'official',0)")
    .run(address);
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
});
it('permits only the exact previously approved community evidence for the watched entry', async () => {
  const old = await f.seed('approved', 'live'),
    address = 'https://community.vendor.example/verified';
  f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?)").run(address);
  const input = { entryId: old.canonicalOfferId, verdict: 'same' };
  expect((await submit(f, await request(f, 'offer', input, address + '-other'))).state).toBe('refused');
  expect((await submit(f, await request(f, 'offer', input, address))).state).toBe('done');
});
it('never accepts a wrong-platform closure on a lead', async () => {
  f.sqlite.exec(`update leads set title='书生端砚免费 token',resolution='{"status":"manual"}' where id=1`);
  const r = await request(f, 'lead', { verdict: 'reject', rejectCategory: 'wrong_platform' });
  expect(await submit(f, r)).toEqual({ state: 'refused', problems: ['vendor_guess_wrong'] });
  expect(row('select status from leads where id=1')).toEqual({ status: 'reviewing' });
});
it('checks evidence and numbers before surfacing a new vendor', async () => {
  f.sqlite.exec(`update leads set title='Perch AI 免费',resolution='{"status":"manual"}' where id=1`);
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: 'Perch AI 体验', valueText: '900 次', type: 'trial' } },
    'https://www.perchai.app/pricing',
  );
  expect((await submit(f, r)).problems).toContain('value_not_quoted:900');
  r.answer.fields.valueText = '免费体验';
  r.answer.snippets = ['unverified text'];
  expect((await submit(f, r)).problems).toContain('snippets_missing');
  r.answer.snippets = [quote];
  expect(await submit(f, r)).toEqual({ state: 'parked', problems: ['new_vendor'] });
  expect(row("select count(*) n from leads where origin='telegram'")).toEqual({ n: 0 });
});
it('same uses the named entry vendor even if the lead did not name it', async () => {
  const old = await f.seed('live', 'live');
  f.sqlite.exec(`update leads set title='免费 API 额度',resolution='{"status":"manual"}' where id=1`);
  const r = await request(f, 'lead', { verdict: 'same', entryId: old.canonicalOfferId }, 'https://other.example/terms');
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(row('select offer_id from leads where id=1')).toEqual({ offer_id: old.canonicalOfferId });
});
it('does not promote community posts to unregistered vendor suggestions', async () => {
  f.sqlite.exec(`update leads set title='Vendor 发布',resolution='{"status":"manual"}' where id=1`);
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: '用户帖子', type: 'free', valueText: '免费试用' } },
    'https://forum.vendor.example/post',
  );
  expect((await submit(f, r)).problems).toContain('official_page_missing:forum.vendor.example');
  expect(row('select count(*) n from duty_decisions')).toEqual({ n: 0 });
});
it('the server selects the official issuer over a misleading lead title', async () => {
  f.sqlite
    .exec(`insert into platforms(id,name,type,status,site) values('opencode','OpenCode','lab','approved','https://opencode.ai');
 update leads set title='Vendor 免费',resolution='{"status":"manual"}' where id=1`);
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: 'OpenCode 免费', type: 'free', valueText: '免费使用 API' } },
    'https://opencode.ai/docs/console/models/',
  );
  expect(await submit(f, { ...r, vendorId: 'vendor' })).toEqual({ state: 'waiting', problems: [] });
  expect(row("select platform_id pid from offers")).toEqual({ pid: 'opencode' });
});

it.each([
  ['https://requesty.ai/pricing', 'https://www.requesty.ai/pricing'],
  ['https://www.volcengine.com/docs/42', 'https://docs.volcengine.com/42'],
  ['https://platform.xiaomimimo.com/terms', 'https://mimo.mi.com/free'],
  ['https://x.ai/news/models', 'https://grok.com/news/models'],
])('verifies redirects from %s only to the same vendor', async (original, final) => {
  const old = await f.seed('redirect', 'live');
  f.sqlite.prepare("update platforms set site=? where id='vendor'").run(new URL(original).origin);
  f.sqlite
    .prepare("insert into sources(id,platform_id,kind,url,tier) values('redirect','vendor','manual',?,'docs')")
    .run(new URL(final).origin);
  const r = await request(f, 'offer', { verdict: 'same', entryId: old.canonicalOfferId }, original);
  const proof = r.pages[0].sourceFetch;
  proof.finalUrl = proof.fetchedUrl = 'https://wrong.invalid/page';
  expect((await submit(f, r)).state).toBe('refused');
  proof.finalUrl = proof.fetchedUrl = final;
  proof.sourceVerified = false;
  expect((await submit(f, r)).state).toBe('refused');
  proof.sourceVerified = true;
  expect((await submit(f, r)).state).toBe('done');
  expect(row('select url from offer_passages')).toEqual({ url: original });
});
it('verifies the author and post ID even on a truncated X embed', async () => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const address = 'https://x.com/zcode_ai/status/2136417258276569553';
  f.sqlite.exec(`update platforms set x_handles='["@zcode_ai"]' where id='vendor'`);
  const initial = await listing(f);
  const r = await request(f, 'card', { verdict: 'new', fields: initial.answer.fields }, address);
  const p = r.pages[0];
  Object.assign(p.sourceFetch, {
    method: 'first_party_embed',
    truncated: true,
    fetchedUrl: 'https://cdn.syndication.twimg.com/tweet-result?id=2136417258276569553',
  });
  p.sourceText = '@wrong\n' + quote;
  p.sourceFetch.contentHash = await sha256(p.sourceText);
  expect((await submit(f, r)).state).toBe('refused');
  p.sourceText = '@zcode_ai\n' + quote;
  p.sourceFetch.contentHash = await sha256(p.sourceText);
  p.sourceFetch.fetchedUrl = 'https://cdn.syndication.twimg.com/tweet-result?id=1';
  expect((await submit(f, r)).state).toBe('refused');
  p.sourceFetch.fetchedUrl = 'https://publish.x.com/oembed?url=' + encodeURIComponent(address);
  expect((await submit(f, r)).state).toBe('waiting');
});
it('keeps new vendor forwarding on the same registrable domain only', async () => {
  f.sqlite.exec(`update leads set title='new issuer',resolution='{"status":"manual"}' where id=1`);
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: '新权益', type: 'trial', valueText: '免费试用' } },
    'https://app.example.co.uk/plan',
  );
  const p = r.pages[0].sourceFetch;
  p.finalUrl = p.fetchedUrl = 'https://other.co.uk/plan';
  expect((await submit(f, r)).state).toBe('refused');
  p.finalUrl = p.fetchedUrl = 'https://www.example.co.uk/plan';
  expect(await submit(f, r)).toEqual({ state: 'parked', problems: ['new_vendor'] });
});
it.each(['same', 'park'])('watches exact GitHub discussion for %s but refuses a proposal and sibling URL', async (verdict) => {
  const old = await f.seed('github', 'live');
  const address = 'https://github.com/orgs/community/discussions/189268';
  f.sqlite
    .prepare("insert into sources(id,platform_id,kind,url,tier,enabled) values('staff-post','vendor','manual',?,'staff',0)")
    .run(address);
  const answer = { entryId: old.canonicalOfferId, verdict };
  if (verdict === 'same') expect((await submit(f, await request(f, 'offer', answer, address + '1'))).state).toBe('refused');
  const r = await request(f, 'offer', { ...answer, verdict: 'update' }, address);
  r.answer.aspects.amount = { state: 'changed', now: '10 USD', quote };
  const fields = Object.fromEntries(Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [k, null]));
  r.answer.fields = { ...fields, valueText: '赠送 10 美元' };
  expect((await submit(f, r)).problems).toContain('official_page_missing:github.com');
  expect(row('select count(*) n from offer_proposals')).toEqual({ n: 0 });
  expect((await submit(f, await request(f, 'offer', answer, address))).state).toBe(verdict === 'same' ? 'done' : 'parked');
  expect(row('select url,snippets_json from offer_passages')).toEqual({ url: address, snippets_json: JSON.stringify([quote]) });
});
it('does not use the watch-only GitHub exception for a new listing', async () => {
  const initial = await listing(f);
  const address = 'https://github.com/orgs/community/discussions/189268';
  f.sqlite
    .prepare("insert into sources(id,platform_id,kind,url,tier,enabled) values('staff-post','vendor','manual',?,'official',0)")
    .run(address);
  expect(
    (await submit(f, await request(f, 'card', { verdict: 'new', fields: initial.answer.fields }, address))).problems,
  ).toContain('official_page_missing:github.com');
});
it.each(['site', 'docs', 'official', 'staff', 'tested', 'media'])(
  'scopes prior approved %s evidence to the exact page and entry',
  async (tier) => {
    const old = await f.seed('approved', 'live'),
      address = 'https://support.google.com/g/answer/16551831';
    f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?,'$.tier',?)").run(address, tier);
    const answer = { entryId: old.canonicalOfferId, verdict: 'same' };
    expect((await submit(f, await request(f, 'offer', answer, address + 'x'))).state).toBe('refused');
    expect((await submit(f, await request(f, 'offer', answer, address))).state).toBe(
      ['tested', 'media'].includes(tier) ? 'refused' : 'done',
    );
  },
);
it('accepts only verified passages for TokenHub amounts and the deadline through a truncated redirect', async () => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const old = await f.seed('approved', 'live'),
    address = 'https://klingai.kuaishou.com/rewards';
  f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?,'$.tier','docs')").run(address);
  const clips = [
    '视频生成 50 积分',
    '3D 生成 100 积分',
    '高级 3D 生成 500 积分',
    '活动截止 2030 年 1 月 15 日',
    '这是新的限时福利',
  ];
  const r = await request(
    f,
    'offer',
    { verdict: 'update', entryId: old.canonicalOfferId, snippets: [clips[2], clips[4]] },
    address,
  );
  r.pages[0].sourceText = clips.join('。');
  r.pages[0].sourceFetch.contentHash = await sha256(r.pages[0].sourceText);
  r.answer.aspects.amount = { state: 'changed', now: '50、100、500 积分', quote: clips[2] };
  r.answer.aspects.deadline = { state: 'changed', now: '2030-01-15', quote: clips[4] };
  const fields = Object.fromEntries(Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [k, null]));
  r.answer.fields = {
    ...fields,
    valueText: '视频生成 50 积分，3D 生成 100 或 500 积分',
    claimEnd: '2030-01-15',
    endKind: 'date',
  };
  expect((await submit(f, r)).problems).toEqual(
    expect.arrayContaining(['value_not_quoted:50', 'value_not_quoted:100', 'date_not_quoted:2030-01-15']),
  );
  r.answer.snippets = clips;
  expect((await submit(f, r)).problems).toContain('official_page_missing:klingai.kuaishou.com');
  f.sqlite.exec(
    "insert into sources(id,platform_id,kind,url,tier) values('official-docs','vendor','manual','https://klingai.kuaishou.com/','docs')",
  );
  Object.assign(r.pages[0].sourceFetch, { truncated: true, finalUrl: url, fetchedUrl: url });
  expect((await submit(f, r)).state).toBe('asked');
  const d = row('select * from duty_decisions') as any;
  await f.service.decideTask(d.task_id, {
    actor: 'owner',
    role: 'admin',
    requestId: 'publish-updated',
    action: 'approve',
    expectedRevision: d.task_revision,
  });
  expect(row("select value_text,claim_end,json_extract(evidence,'$.tier') tier from offers")).toEqual({
    value_text: r.answer.fields.valueText,
    claim_end: '2030-01-15',
    tier: 'docs',
  });
});
it('settles a new listing from the retained part after a cross-domain official redirect', async () => {
  const initial = await listing(f);
  const address = 'https://x.ai/news/offer',
    final = 'https://grok.com/news/offer';
  f.sqlite.exec(
    "update platforms set site='https://x.ai' where id='vendor'; insert into sources(id,platform_id,kind,url,tier) values('docs','vendor','manual','https://grok.com','docs')",
  );
  const r = await request(f, 'card', { verdict: 'new', fields: initial.answer.fields }, address);
  Object.assign(r.pages[0].sourceFetch, { truncated: true, finalUrl: final, fetchedUrl: final });
  expect((await submit(f, r)).state).toBe('waiting');
  f.sqlite.exec("update duty_decisions set due_at='2020-01-01'");
  expect((await f.call('settle', { runId: 'run' })).body.published).toBe(1);
  expect(row("select json_extract(evidence,'$.url') url,json_extract(evidence,'$.tier') tier from offers")).toEqual({
    url: address,
    tier: 'site',
  });
});
it('does not turn an exact watch-only discussion into an unregistered issuer', async () => {
  const address = 'https://github.com/orgs/community/discussions/189268';
  f.sqlite.exec(`update leads set title='Vendor 免费活动',resolution='{"status":"manual"}' where id=1`);
  f.sqlite
    .prepare("insert into sources(id,platform_id,kind,url,tier) values('staff-post','vendor','manual',?,'official')")
    .run(address);
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: '免费活动', valueText: '赠送 10 美元', type: 'trial' } },
    address,
  );
  expect((await submit(f, r)).problems).toContain('official_page_missing:github.com');
});

it.each([
  ['2026-02-01', '2026-02-01T01:00:00Z', '2026-02-01'],
  [null, '2026-02-03T01:00:00Z', '2026-02-02'],
  [null, '2026-03-03T01:00:00Z', '2026-02-16'],
])('ends Devin keeping its past deadline and deriving start from %s / %s', async (claimStart, discovered, expected) => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const old = await f.seed('devin', 'live', {
    title: 'Devin 限时优惠',
    type: 'free',
    claimStart, sourceTz: 'America/New_York',
    claimEnd: null,
    endKind: 'unknown',
  });
  // Simulate the pre-guard legacy inconsistency. New writes already normalize this to date.
  f.sqlite.prepare("update offers set discovered_at=?,claim_end='2026-02-16'").run(discovered);
  const text = 'Limited-time promotional pricing for self serve users until Feb 16:';
  const r = await request(f, 'offer', { verdict: 'ended', entryId: old.canonicalOfferId, snippets: [text] });
  r.pages[0].sourceText = text;
  r.pages[0].sourceFetch.contentHash = await sha256(text);
  r.answer.aspects.available = { state: 'changed', now: '已结束', quote: text };
  r.answer.fields = Object.fromEntries(
    Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [k, k === 'endKind' ? 'date' : null]),
  );
  expect(await submit(f, r)).toEqual({ state: 'asked', problems: [] });
  const d = row('select * from duty_decisions') as any;
  const detail = JSON.parse(d.detail_json);
  expect(detail.answer.fields).toMatchObject({ claimEnd: '2026-02-16', endKind: 'date' });
  expect(detail.answer.reason).not.toContain('按核对日');
  expect(detail.fields).not.toHaveProperty('claimEnd');
  expect(detail.fields.endKind).toBe('date');
  if (!claimStart) expect(detail.answer.reason).toContain('官方没写开始日期，按本站首次记录日 ' + expected + ' 记录。');
  else expect(detail.answer.reason).not.toContain('首次记录日');
  expect(JSON.parse(String(row('select candidate from offer_proposals')?.candidate))).toMatchObject({
    claimEnd: '2026-02-16',
    endKind: 'date',
  });
  await f.service.decideTask(d.task_id, {
    requestId: 'approve-devin',
    actor: 'owner',
    role: 'admin',
    expectedRevision: d.task_revision,
    action: 'approve',
  });
  expect(row('select claim_start,claim_end,end_kind from offers')).toEqual({ claim_start: expected, claim_end: '2026-02-16', end_kind: 'date' });
});

it('keeps live approved excerpts and original URL when only the model list changes', async () => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const r = await kiro(f, 'offer');
  const excerpts = { benefit: 'Free campaign grants credits.', eligibility: 'New accounts only.', claim: 'Sign up here.', validity: 'Within one month.' };
  f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.excerpts',json(?))").run(JSON.stringify(excerpts));
  const text = [quote, ...Object.values(excerpts)].join('\n');
  const proof = { ...r.pages[0].sourceFetch, contentHash: await sha256(text) };
  const md = url + '.md';
  r.answer.officialUrl = md;
  r.pages = [
    { sourceText: text, sourceFetch: { ...proof, originalUrl: md, finalUrl: md, fetchedUrl: md } },
    { sourceText: text, sourceFetch: proof },
  ];
  expect((await submit(f, r)).state).toBe('waiting');
  const detail = JSON.parse(String(row('select detail_json from duty_decisions')?.detail_json));
  expect(detail.fields.evidence).toMatchObject({ url, excerpts });
});
it.each(['offer', 'card'])('normalizes away a bare family before saving a change from %s', async (kind) => {
  const { sha256 } = await import('../src/shared/identity/normalize');
  const r = await kiro(f, kind);
  r.answer.fields.models = [...models.slice(0, 5), 'FLUX'];
  r.pages[0].sourceText += ' FLUX';
  r.pages[0].sourceFetch.contentHash = await sha256(r.pages[0].sourceText);
  const result = await submit(f, r);
  expect(row('select count(*) n from offer_proposals')).toEqual({ n: 0 });
  if (kind === 'card') expect(result.problems).toEqual(['nothing_changed']);
  else {
    expect(result.state).toBe('done');
    expect(row("select verdict,json_extract(detail_json,'$.answer.reason') reason from duty_decisions")).toEqual({
      verdict: 'same', reason: '整理后没有变化。',
    });
    expect(row('select snippets_json from offer_passages')).toEqual({ snippets_json: JSON.stringify([quote]) });
  }
});
it('keeps an explicit unknown end for previously standing offers', async () => {
  const old = await f.seed('standing', 'live', { type: 'standing', endKind: 'standing' });
  const r = await request(f, 'offer', { verdict: 'update', entryId: old.canonicalOfferId });
  r.answer.fields = Object.fromEntries(Object.keys((await f.call('vendors/vendor')).body.entries[0].terms)
    .map((key) => [key, key === 'endKind' ? 'unknown' : null]));
  r.answer.aspects.deadline = { state: 'changed', now: '结束时间另行公告', quote };
  expect(await submit(f, r)).toEqual({ state: 'asked', problems: [] });
  expect(row("select json_extract(candidate,'$.type') type,json_extract(candidate,'$.endKind') ending from offer_proposals"))
    .toEqual({ type: 'free', ending: 'unknown' });
});

it('uses perk for an unknown end when the update also adds a membership gate', async () => {
  const old = await f.seed('standing', 'live', { type: 'standing', endKind: 'standing' });
  const product = { id: 'vendor', name: 'Vendor', aliases: [], status: 'verified', sourceUrl: url, verifiedAt: '2026-12-01', revision: 1 };
  f.sqlite.prepare('update membership_catalog set data_json=?').run(JSON.stringify({
    products: [product], plans: [{ ...product, id: 'pro', name: 'Vendor Pro', productId: 'vendor', billing: 'paid' }],
  }));
  const r = await request(f, 'offer', {
    verdict: 'update', entryId: old.canonicalOfferId, membership: { productId: 'vendor', planIds: ['pro'], anyPaid: false },
  });
  r.answer.fields = Object.fromEntries(Object.keys((await f.call('vendors/vendor')).body.entries[0].terms)
    .map((key) => [key, key === 'endKind' ? 'unknown' : null]));
  r.answer.aspects.audience = { state: 'changed', now: '会员', quote };
  r.answer.aspects.deadline = { state: 'changed', now: '结束时间另行公告', quote };
  expect(await submit(f, r)).toEqual({ state: 'asked', problems: [] });
  expect(row("select json_extract(candidate,'$.type') type,json_extract(candidate,'$.endKind') ending from offer_proposals"))
    .toEqual({ type: 'perk', ending: 'unknown' });
});

it.each(['update', 'ended'])('retains evidence notes but drops stale hashes and deadline derivations on %s', async (verdict) => {
  const r = await kiro(f, 'offer');
  const notes = {
    cautions: ['仅供个人使用', '不可转让', '须遵守使用限制'],
    apiAccess: { baseUrl: 'https://vendor.example/api', format: 'openai', modelIds: ['model-v1'] },
    upcoming: { announcedAt: '2026-10-01' },
    landsBy: '2026-10-02T00:00:00Z',
  };
  const claimEndDerivation = {
    kind: 'relative_duration', durationDays: 30, anchorField: 'publishedAt', anchorValue: '2030-01-01',
    precision: 'date', estimatedEndAt: null, claimEnd: '2030-01-31', sourceUrl: url, quote: 'Available for 30 days',
  };
  const original = JSON.parse(String(row('select evidence from offers')?.evidence));
  f.sqlite.prepare("update offers set claim_end='2030-01-31',end_kind='date',evidence=?")
    .run(JSON.stringify({ ...original, ...notes, claimEndDerivation, pageHash: 'a'.repeat(64) }));
  if (verdict === 'ended') {
    r.answer.verdict = verdict;
    const ended = 'This campaign has ended.';
    r.pages[0].sourceText += ' ' + ended;
    r.pages[0].sourceFetch.contentHash = await (await import('../src/shared/identity/normalize')).sha256(r.pages[0].sourceText);
    r.answer.aspects.available = { state: 'changed', now: '已结束', quote: ended };
  }
  expect(await submit(f, r)).toEqual({ state: verdict === 'update' ? 'waiting' : 'asked', problems: [] });
  const { evidence } = JSON.parse(String(row('select candidate from offer_proposals')?.candidate));
  expect(evidence).toMatchObject(notes);
  expect(evidence.pageHash).toBeUndefined();
  expect(evidence.claimEndDerivation).toEqual(verdict === 'update' ? claimEndDerivation : undefined);
});

it('recomputes an elapsed week at submission and keeps the proposal pending', async () => {
  const old = await f.seed('kilo', 'live', { type: 'free', claimStart: '2026-10-09', claimEnd: null, endKind: 'unknown' });
  const text = "it's FREE in Kilo for a week";
  f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.excerpts',json_object('benefit',?))").run(text);
  const r = await request(f, 'offer', { verdict: 'ended', entryId: old.canonicalOfferId, snippets: [text] });
  r.pages[0].sourceText = text;
  r.pages[0].sourceFetch.contentHash = await (await import('../src/shared/identity/normalize')).sha256(text);
  r.answer.aspects.available = { state: 'changed', now: '活动已结束', quote: text };
  expect(await submit(f, r)).toEqual({ state: 'asked', problems: [] });
  const detail = JSON.parse(String(row('select detail_json from duty_decisions')?.detail_json));
  expect(detail.answer.fields.claimEnd).toBe('2026-10-16');
  expect(detail.answer.reason).toContain('推算');
  expect(row('select claim_end from offers')?.claim_end).toBeNull();
});

function fillLane(n:number,kind:string,verdict:string,state:string,prefix=kind) {
  for(let i=0;i<n;i++) {
    const id=prefix+i;
    f.sqlite.prepare("insert into duty_decisions(id,ref,revision,run_id,state,verdict,detail_json,line_zh,created_at) values(?,?,'0','run',?,?,'{}','','')")
      .run(id,kind+':'+id,state,verdict);
  }
}
it('keeps watching offers at the close cap and does not charge offer checks to cards',async()=>{
  const old=await f.seed('old','live');
  fillLane(62,'offer','same','done');
  fillLane(59,'lead','reject','done');
  await f.seed('candidate');
  expect((await submit(f,await request(f,'card',{verdict:'reject',rejectCategory:'other'}))).state).toBe('done');
  expect((await submit(f,await request(f,'offer',{verdict:'same',entryId:old.canonicalOfferId}))).state).toBe('done');
  f.sqlite.exec(`update leads set resolution='{"status":"manual"}' where id=1`);
  expect((await submit(f,await request(f,'lead',{verdict:'reject',rejectCategory:'other'}))).problems).toEqual(['cap:close']);
});
it.each(['update','ended'])('does not cap owner-confirmed %s',async verdict=>{
  const r=await kiro(f,'offer');
  fillLane(16,'offer','update','asked');
  fillLane(15,'card','ended','waiting');
  if(verdict==='update') r.answer.fields.models = models.slice(1);
  if(verdict==='ended'){
    const text='This campaign has ended.';
    r.answer.verdict='ended';r.answer.fields=null;
    r.answer.aspects.models={state:'same',now:null,quote:null};
    r.answer.aspects.available={state:'changed',now:'已结束',quote:text};
    r.pages[0].sourceText+=' '+text;
    r.pages[0].sourceFetch.contentHash=await (await import('../src/shared/identity/normalize')).sha256(r.pages[0].sourceText);
  }
  expect(await submit(f,r)).toEqual({state:'asked',problems:[]});
});
it('shares the 15-update cap with low-risk additions before promotion',async()=>{
  const r=await kiro(f,'offer');
  fillLane(15,'card','update','waiting');
  expect(await submit(f,r)).toEqual({state:'refused',problems:['cap:update']});
});
it.each([14,15])('counts only scheduled changes against 15 after promotion (%i)',async n=>{
  const r=await kiro(f,'offer');
  r.answer.fields.models = models.slice(1);
  fillLane(30,'offer','update','asked');
  f.sqlite.exec("update duty_decisions set outcome='right',outcome_at=created_at");
  fillLane(n,'card','ended','waiting');
  expect(await submit(f,r)).toEqual(n===14?{state:'waiting',problems:[]}:{state:'refused',problems:['cap:update']});
});
it.each([
  ['FREE on Cloudbud for 7 days',null,null,'2026-10-19','2026-10-26'],
  ['Free for the first month after launch','2026-01-10',null,null,'2026-02-10'],
  ['上线首月免费',null,'2026-02-15',null,'2026-03-15'],
  ['Free for the first month after launch',null,null,null,null],
  ['Free for the first month after signup','2026-02-15',null,null,null],
] as const)('checks newly found duration quotes with only an official anchor (%s, %s)',async(text,start,published,post,expected)=>{
  const old=await f.seed('offer','live',{type:'free',claimStart:start,publishedAt:published,claimEnd:null,endKind:'unknown'});
  if(post){
    const url='https://x.com/cloudbud/status/'+((BigInt(Date.parse(post+'T12:00Z'))-1288834974657n)<<22n);
    f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?)").run(url);
  }
  const r=await request(f,'offer',{verdict:'ended',entryId:old.canonicalOfferId,snippets:[text]});
  r.pages[0].sourceText=text;
  r.pages[0].sourceFetch.contentHash=await (await import('../src/shared/identity/normalize')).sha256(text);
  r.answer.aspects.available={state:'changed',now:'已结束',quote:text};
  const result=await submit(f,r);
  if(!expected)return expect(result.problems).toContain('ended_without_proof');
  expect(result).toEqual({state:'asked',problems:[]});
  expect(JSON.parse(String(row('select detail_json from duty_decisions')?.detail_json)).answer.fields.claimEnd).toBe(expected);
});

it('keeps a WorkBuddy alias with its issuer even when the submitted evidence is a news article', async () => {
  f.sqlite.exec(`update platforms set aliases='["WorkBuddy"]' where id='vendor';
    update leads set title='WorkBuddy overseas free credits',resolution='{"status":"manual"}' where id=1`);
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: 'WorkBuddy 赠送积分', type: 'new', valueText: '注册赠额' } },
    'https://news.qq.com/rain/a/sample',
  );
  expect((await submit(f, r)).problems).toContain('official_page_missing:news.qq.com');
  expect(row("select count(*) n from duty_decisions where detail_json like '%new_vendor%'")).toEqual({ n: 0 });
});

it('allows a device-holder gift extension to reopen the ended offer through normal update review', async () => {
  const old = await f.seed('phone', 'live', {
    title: '一加手机赠 Google AI Pro',
    type: 'gift',
    valueText: '赠送三个月会员',
    requirements: ['pay:购买一加手机'],
    claimStart: '2026-01-01',
    claimEnd: '2026-08-01',
    endKind: 'date',
  });
  f.sqlite.exec(`update leads set title='Vendor OnePlus Google AI Pro',resolution='{"status":"manual"}' where id=1`);
  const text = 'Buy a OnePlus phone and get three months of Google AI Pro. Offer extended until November 1, 2027.';
  const r = await request(f, 'lead', { verdict: 'update', entryId: old.canonicalOfferId, snippets: [text] });
  r.pages[0].sourceText = text;
  r.pages[0].sourceFetch.contentHash = await (await import('../src/shared/identity/normalize')).sha256(text);
  r.answer.aspects.deadline = { state: 'changed', now: '2027-11-01', quote: text };
  r.answer.fields = Object.fromEntries(
    Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [
      k,
      k === 'claimEnd' ? '2027-11-01' : null,
    ]),
  );
  expect((await submit(f, r)).state).toBe('asked');
  expect(JSON.parse(String(row('select candidate from offer_proposals')?.candidate))).toMatchObject({
    type: 'gift',
    claimEnd: '2027-11-01',
    requirements: ['pay:购买一加手机'],
  });
});

const issuerCatalog = [
  ['standard-compute', 'Standard Compute', 'standardcompute.example'],
  ['google', 'Google', 'google.example'],
  ['deepseek', 'DeepSeek', 'deepseek.example'],
  ['qwen', '千问（Qwen）/通义千问·阿里千问', 'qwen.example'],
  ['gemini', 'Gemini', 'gemini.example'],
  ['claude', 'Claude', 'claude.example'],
  ['luma', 'Luma AI（Luma）', 'lumalabs.ai'],
  ['workbuddy', '腾讯办公助手', 'workbuddy.example'],
] as const;
async function issuerFixture(title: string, raw: string) {
  for (const [id, name, host] of issuerCatalog)
    f.sqlite
      .prepare("insert into platforms(id,name,site,type,status,aliases) values(?,?,?,'tool','approved',?)")
      .run(id, name, 'https://www.' + host, JSON.stringify(id === 'workbuddy' ? ['WorkBuddy'] : []));
  f.sqlite.prepare('update leads set title=?,raw=?,resolution=? where id=1').run(title, raw, '{"status":"manual"}');
  return (await f.call('vendors')).body.platforms;
}

it.each([
  ['Antinuous：Try Antinuous Pro Free for 1 Week with All Models and Sandbox Compute', '', 'antinuous.example'],
  ['可免费使用 7 天所有高级 AI 模型（官网 getmaia.ai）', 'Available models include Google', 'getmaia.ai'],
  ['Perch AI 每个月20刀免费额度。', '支持 DeepSeek、Qwen', 'perchai.app'],
  ['freecode：freecode Free AI Coding Agent With DeepSeek 4.1 Flash and Gemini Helium', '', 'freecode.example'],
  ['luma.com：听课免费领 1 个月 Claude Max', '', 'luma.com'],
])('does not assign an unregistered issuer based on models, prizes or a single word: %s', async (title, text, host) => {
  const { leadVendor, mentionedVendors } = await import('../src/shared/duty');
  const catalog = await issuerFixture(title, text);
  const item = (await f.call('work?kind=lead')).body.items[0];
  const address = 'https://' + host + '/free';
  expect(mentionedVendors(item, catalog, true)).toEqual([]);
  if (title.includes('：')) expect(mentionedVendors(item, catalog)).toEqual([]);
  expect(leadVendor(item, address, 'google', catalog)).toBeNull();
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: '新厂商免费体验', valueText: '免费试用', type: 'trial' } },
    address,
  );
  expect(await submit(f, { ...r, vendorId: 'google' })).toEqual({ state: 'parked', problems: ['new_vendor'] });
});

it('matches only complete leading names, aliases and exact registered domain prefixes', async () => {
  const { leadVendor } = await import('../src/shared/duty');
  const title = 'WorkBuddy：WorkBuddy Offers Free Daily Quota for Hunyuan Hy4.1 Flash';
  const catalog = await issuerFixture(title, '可调用 Google 和 Qwen');
  const item = (await f.call('work?kind=lead')).body.items[0];
  const address = 'https://news.qq.com/rain/a/sample';
  const resolve = (title: string) => leadVendor({ ...item, title }, address, null, catalog);
  expect(resolve(title)).toBe('workbuddy');
  expect(resolve('【通义千问】新用户免费领积分')).toBe('qwen');
  expect(resolve(' [阿里千问] 本周试用')).toBe('qwen');
  expect(resolve('Qwen 免费额度')).toBe('qwen');
  expect(resolve('Standard Compute 试用')).toBe('standard-compute');
  expect(resolve('Compute 免费试用')).toBeNull();
  expect(resolve('WorkBuddyExtra 免费试用')).toBeNull();
  expect(resolve('lumalabs.ai: Claude Max')).toBe('luma');
  expect(resolve('luma.com: WorkBuddy 免费试用')).toBeNull();
  expect(resolve('未登记厂商: WorkBuddy 免费试用')).toBeNull();
  const r = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: 'WorkBuddy 赠额', valueText: '免费试用', type: 'trial' } },
    address,
  );
  expect((await submit(f, r)).problems).toContain('official_page_missing:news.qq.com');
  expect(row("select count(*) n from duty_decisions where detail_json like '%new_vendor%'")).toEqual({ n: 0 });
});
