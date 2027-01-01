import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture, request, submit, url } from './duty-fixture';
import { sha256 } from '../src/shared/identity/normalize';
import { dutyStage, refreshOutcomes } from '../src/worker/duty/stage';
import { listDuty, dutyDigest, undoDuty } from '../src/worker/duty/owner';
import { settle } from '../src/worker/duty/settle';

let f: ReturnType<typeof fixture>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-01T12:00:00Z'));
  f = fixture();
  await f.call('runs', { runId: 'run' });
});
afterEach(() => {
  vi.useRealTimers();
  f.sqlite.close();
});
const row = (sql: string) => f.sqlite.prepare(sql).get() as any;
const decision = () => row("select * from duty_decisions where ref like 'offer:%'");
const detail = () => JSON.parse(decision().detail_json);
const oldDay = '2027-11-01',
  nextDay = '2027-11-02';
const models = Array.from({ length: 10 }, (_, i) => 'Atlas-' + (i + 1));
const base = { claimEnd: oldDay, endKind: 'date', models, valueText: '注册赠送 10 美元，可用 10 款模型' };
async function change(fields: object, text: string, aspects = ['deadline'], old = {}, address = url) {
  const target = await f.seed('old', 'live', { ...base, ...old });
  const r = await request(f, 'offer', { verdict: 'update', entryId: target.canonicalOfferId, snippets: [text] }, address);
  const terms = (await f.call('vendors/vendor')).body.entries[0].terms;
  r.answer.fields = { ...Object.fromEntries(Object.keys(terms).map((k) => [k, null])), ...fields };
  for (const key of aspects) r.answer.aspects[key] = { state: 'changed', quote: text, now: text };
  r.pages[0].sourceText = text;
  r.pages[0].sourceFetch.contentHash = await sha256(text);
  return r;
}
async function second(r: Awaited<ReturnType<typeof change>>, sourceText: string, method = 'jina') {
  const proof = r.pages[0].sourceFetch;
  r.pages.push({
    sourceText,
    sourceFetch: {
      ...proof,
      method,
      fetchedUrl: method === 'jina' ? 'https://r.jina.ai/' + proof.originalUrl : proof.originalUrl,
      contentHash: await sha256(sourceText),
    },
  });
}
const extension = () => change({ claimEnd: '2027-12-01' }, 'Redeem by December 1, 2027.');
it('waits for an extension when the quoted model ID did not actually change the list', async () => {
  const r = await change({ claimEnd: '2027-12-01', models }, 'Atlas-1 is free until December 1, 2027.', ['deadline', 'models']);
  r.answer.aspects.models.quote = 'Atlas-1';
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(Object.keys(detail().fields).sort()).toEqual(['claimEnd', 'evidence']);
  expect(detail().lowRisk).toBe(true);
});
it.each([
  ['unchanged deadline', { claimEnd: oldDay }, 'waiting'],
  ['changed validity', { creditValidity: '有效至 2027-12-01' }, 'asked'],
  ['changed date in copy', { valueText: base.valueText + '，有效至 2027-12-01' }, 'asked'],
] as const)('uses the final fields for a model addition with a quoted %s', async (_, fields, state) => {
  const r = await change(
    { ...fields, models: [...models, 'Nova'] },
    'Nova is free until November 1, 2027. Credits expire December 1, 2027.',
    ['deadline', 'models'],
  );
  expect(await submit(f, r)).toMatchObject({ state });
});
it('verifies eight additions on the retained official page even if the quote names only one', async () => {
  const added = [...Array.from({ length: 7 }, (_, i) => 'Nova-' + (i + 1)), 'Gemini 3.5 Flash'];
  const quote = 'Free models include Nova-1.';
  const r = await change({ models: [...models, ...added] }, quote, ['models']);
  const page = r.pages[0];
  page.sourceText += '\n' + added.slice(1, 7).join('\n') + '\nmodels/gemini-3.5-flash';
  page.sourceFetch.contentHash = await sha256(page.sourceText);
  page.sourceFetch.truncated = true;
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(detail().fields.models).toEqual([...models, ...added]);
});
it('asks if one name is supported by prior copy but missing from the retained page', async () => {
  const r = await change(
    { models: [...models, 'Nova-1', 'Nova-2'] },
    'Free models include Nova-1.',
    ['models'],
    { valueText: '支持 Nova-2，注册赠送 10 美元' },
  );
  r.pages[0].sourceFetch.truncated = true;
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().lowRisk).toBe(false);
});
it('asks if a model appears on another official page but not on the retained evidence page', async () => {
  const quote = 'Free models include Nova-1.';
  const r = await change({ models: [...models, 'Nova-1', 'Nova-2'] }, quote, ['models'], {}, url + '/catalog');
  r.pages[0].sourceText += '\nNova-2';
  r.pages[0].sourceFetch.contentHash = await sha256(r.pages[0].sourceText);
  await second(r, quote, 'direct');
  Object.assign(r.pages[1].sourceFetch, { originalUrl: url, finalUrl: url, fetchedUrl: url, truncated: true });
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().fields.evidence.url).toBe(url);
  expect(detail().lowRisk).toBe(false);
});
it('asks when the page mentions only a longer variant of an added model', async () => {
  const r = await change({ models: [...models, 'GLM-5.3'] }, 'Free models include GLM-5.3-Flash.', ['models']);
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().lowRisk).toBe(false);
});
it('waits 20 hours, publishes a verified extension as duty and restores it on undo', async () => {
  const r = await extension();
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(detail().lowRisk).toBe(true);
  const d = decision();
  expect(Date.parse(d.due_at) - Date.now()).toBe(20 * 3600000);
  f.sqlite.exec('update duty_runs set finished_at=started_at');
  vi.setSystemTime(Date.parse(d.due_at) - 1);
  await f.call('runs', { runId: 'next' });
  expect((await settle(f.db, 'next')).published).toBe(0);
  vi.setSystemTime(Date.parse(d.due_at));
  expect((await f.call('settle', { runId: 'next' })).body.published).toBe(1);
  expect(row('select claim_end from offers').claim_end).toBe('2027-12-01');
  expect(row('select actor from review_decisions where id=(select decision_id from duty_decisions)').actor).toBe(
    'policy:duty-v1',
  );
  for (let i = 0; i < 4 && decision().state !== 'undone'; i++) await undoDuty(f.db, d.id, 'owner');
  expect(row('select claim_end from offers').claim_end).toBe(oldDay);
  expect(decision()).toMatchObject({ state: 'undone', outcome: 'wrong' });
});
it('allows only the exact list count and added names to change in the copy', async () => {
  const r = await change(
    { models: [...models, 'Nova'], valueText: '注册赠送 10 美元，可用 11 款模型' },
    '11 models including Nova are available.',
    ['models'],
  );
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(detail().lowRisk).toBe(true);
});
it.each([
  ['shorter', { claimEnd: '2027-10-01' }, ['deadline'], {}],
  ['first deadline', { claimEnd: '2027-10-01' }, ['deadline'], { claimEnd: null, endKind: 'unknown' }],
  ['removed model', { models: models.slice(1) }, ['models'], {}],
  ['amount', { valueText: '注册赠送 11 美元，可用 10 款模型' }, ['amount'], {}],
  ['eligibility', { audience: 'all' }, ['audience'], {}],
  ...[
    '仅限会员注册赠送 10 美元，可用 11 款模型',
    '注册赠送 11 美元，可用 11 款模型',
    '注册赠送额度，可用 11 款模型',
    '注册赠送 10 美元，可用 11 款模型，每月另赠 10 美元',
  ].map((copy) => [copy, { models: [...models, 'Nova'], valueText: copy }, ['models'], {}] as const),
] as const)('asks the owner about %s', async (_, fields, aspects, old) => {
  const r = await change(fields, 'October 1, 2027. All users get 11 USD, 11 models including Nova.', [...aspects], old);
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().lowRisk).toBe(false);
});
function score(id: number, outcome: string, lowRisk = true) {
  f.sqlite
    .prepare(
      `insert into duty_decisions(id,run_id,ref,revision,verdict,state,detail_json,line_zh,created_at,outcome,outcome_at)
    values(?,'run',?,'1','update','done',?,'','',?,'2026-01-01')`,
    )
    .run(String(id), 'card:' + id, JSON.stringify({ lowRisk }), outcome);
}
it('brakes independently and counts owner-confirmed low-risk edits toward recovery', async () => {
  score(0, 'wrong');
  score(1, 'wrong');
  for (let i = 2; i < 50; i++) score(i, 'right');
  expect(await dutyStage(f.db)).toMatchObject({ updates: 'confirm', lowRiskBrake: true });
  for (let i = 50; i < 80; i++) score(i, 'right', false);
  expect((await dutyStage(f.db)).updates).toBe('wait');
  expect(await submit(f, await extension())).toMatchObject({ state: 'asked' });
  expect(detail().lowRisk).toBe(true);
  const d = decision();
  await f.service.decideTask(d.task_id, {
    action: 'approve',
    actor: 'owner',
    role: 'admin',
    expectedRevision: d.task_revision,
    requestId: 'confirm',
  });
  await refreshOutcomes(f.db);
  expect((await dutyStage(f.db)).lowRiskBrake).toBe(false);
  expect(decision().outcome).toBe('right');
});
it.each(['duty', 'auto'])('asks after an earlier %s undo on this entry', async (kind) => {
  const r = await extension();
  if (kind === 'duty') {
    score(0, 'wrong');
    f.sqlite.prepare("update duty_decisions set state='undone',offer_id=?").run(r.answer.entryId);
  } else
    f.sqlite
      .prepare(
        `insert into auto_term_updates(id,entity_id,offer_id,candidate_id,base_version_id,kinds_json,fields_json,previous_json,state)
    select 'auto',id,canonical_offer_id,(select id from intake_candidates limit 1),current_approved_version_id,'[]','{}','{}','undone' from benefit_entities where canonical_offer_id=?`,
      )
      .run(r.answer.entryId);
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().lowRisk).toBe(false);
});
it('ignores the OnePlus purchase date display shift even without a claimEnd edit', async () => {
  const address = 'https://one.google.com/offer/terms-and-conditions/oneplus_3month_trial_2025';
  f.sqlite.prepare("update platforms set site=? where id='vendor'").run('https://one.google.com');
  const text = 'Purchase by November 2, 2027. Offer must be redeemed by November 1, 2027 11:59:59 PM UTC-07:00.';
  const r = await change(
    { valueText: '须在 2027-11-02 前购买' },
    text,
    ['deadline'],
    { valueText: '须在 2027-11-01 前购买' },
    address,
  );
  r.pages[0].sourceFetch.method = 'jina';
  r.pages[0].sourceFetch.fetchedUrl = 'https://r.jina.ai/' + address;
  await second(r, 'Purchase by November 1, 2027.', 'direct');
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(decision().verdict).toBe('same');
  expect(row('select count(*) n from offer_proposals').n).toBe(0);
});
it('compares instants across offsets in copy', async () => {
  const r = await change(
    { creditValidity: '有效至 2027-11-02 06:59:59 UTC' },
    'Valid until November 2, 2027 06:59:59 UTC.',
    ['deadline'],
    { creditValidity: '有效至 2027-11-01 23:59:59 UTC-07:00' },
  );
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(decision().verdict).toBe('same');
});
it('accepts a one-day extension confirmed by direct and reader', async () => {
  const r = await change({ claimEnd: nextDay }, 'Offer ends November 2, 2027.');
  await second(r, 'Redeem by 2027年11月2日。');
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(detail().fields.claimEnd).toBe(nextDay);
});
it.each(['missing', 'readability', 'inconclusive'])('asks with a zone note if the other reading is %s', async (mode) => {
  const r = await change({ claimEnd: nextDay }, 'Offer ends November 2, 2027.');
  if (mode === 'missing') for (let i = 0; i < 30; i++) score(i, 'right', false);
  if (mode !== 'missing')
    await second(
      r,
      mode === 'inconclusive' ? 'Other conditions only.' : 'Redeem by 2027年11月2日。',
      mode === 'readability' ? 'readability' : 'jina',
    );
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().lowRisk).toBe(false);
  expect((await listDuty(f.db, 7))[0].reason).toContain('时区未确认');
  expect((await dutyDigest(f.db, new Date()))!.asked[0].title).toContain('时区未确认');
});
it('removes a display-only date from structured fields and copy but keeps the amount', async () => {
  const r = await change(
    { claimEnd: nextDay, valueText: '注册赠送 20 美元，截止 2027-11-02' },
    '20 USD until November 2, 2027.',
    ['deadline', 'amount'],
    { valueText: '注册赠送 10 美元，截止 2027-11-01' },
  );
  await second(r, '20 USD until November 1, 2027.');
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().fields.valueText).toBe('注册赠送 20 美元，截止 2027-11-01');
  expect(detail().fields.claimEnd).toBeUndefined();
  expect(detail().answer.aspects.deadline.state).toBe('same');
});
it('ignores identical instants when the proposed claimEnd switches from the quoted offset to UTC', async () => {
  const r = await change(
    { claimEnd: '2027-11-02T06:59:59Z', sourceTz: 'UTC' },
    'Redeem by November 2, 2027 06:59:59 UTC.',
    ['deadline'],
    { sourceTz: 'America/Los_Angeles' },
  );
  f.sqlite.exec(
    `update offers set evidence=json_set(evidence,'$.excerpts.validity','Redeem by November 1, 2027 11:59:59 PM UTC-07:00.')`,
  );
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(decision().verdict).toBe('same');
});
it('allows a genuine one-day extension at the same offset without a second reading', async () => {
  const r = await change(
    { claimEnd: '2027-11-02T23:59:59-07:00' },
    'Redeem by November 2, 2027 11:59:59 PM UTC-07:00.',
    ['deadline'],
    { sourceTz: 'America/Los_Angeles' },
  );
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(detail().fields.claimEnd).toBe(nextDay);
});
it('requires the second reading to be of the same page', async () => {
  const r = await change({ claimEnd: nextDay }, 'Offer ends November 2, 2027.');
  await second(r, 'Redeem by 2027年11月2日。');
  r.pages[1].sourceFetch.finalUrl = url + '/another';
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
  expect(detail().zoneUnconfirmed).toBe(true);
});
it('compares title dates over New Year, preserving the earlier date in the range', async () => {
  const r = await change(
    { title: '2027年12月1日至2028年1月1日可领' },
    'Sign up from December 1, 2027 through January 1, 2028.',
    ['deadline'],
    { title: '2027年12月1日至2027年12月31日可领' },
  );
  await second(r, 'Sign up from December 1, 2027 through December 31, 2027.');
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(decision().verdict).toBe('same');
});
it('keeps the right pairing when an unchanged date also occurs as a shifted date', async () => {
  const r = await change(
    { valueText: '2027-11-02 前购买，2027-11-02 前兑换' },
    'Buy by November 2, 2027 and redeem by November 2, 2027.',
    ['deadline'],
    { valueText: '2027-11-01 前购买，2027-11-02 前兑换' },
  );
  await second(r, 'Buy by November 1, 2027.');
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(decision().verdict).toBe('same');
});
it('leaves a two-day change alone even if a reading still contains the old date', async () => {
  const r = await change({ claimEnd: '2027-11-03' }, 'New deadline November 3, 2027, formerly November 1, 2027.');
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(detail().fields.claimEnd).toBe('2027-11-03');
});
it('allows a combined extension, count and exact model addition in title and description', async () => {
  const r = await change(
    {
      claimEnd: '2027-12-01',
      models: [...models, 'Nova'],
      title: '11 款模型截至 2027-12-01',
      valueText: '支持 Atlas-1、Nova，注册赠送 10 美元',
    },
    'Until December 1, 2027. 11 models including Atlas-1, Nova, 10 USD.',
    ['deadline', 'models'],
    { title: '10 款模型截至 2027-11-01', valueText: '支持 Atlas-1，注册赠送 10 美元' },
  );
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
});
it('compares explicit offset cutoffs in the verified validity quotes even for a date-only field', async () => {
  const r = await change({ claimEnd: nextDay }, 'Redeem by November 2, 2027 06:59:59 UTC.');
  f.sqlite.exec(
    `update offers set evidence=json_set(evidence,'$.excerpts.validity','Redeem by November 1, 2027 11:59:59 PM UTC-07:00.')`,
  );
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(decision().verdict).toBe('same');
});
it('compares short UTC offsets without interpreting them as UTC', async () => {
  const r = await change({ title: '有效至 2027-11-02 07:00 UTC+8' }, 'Valid through 2027-11-02 07:00 UTC+8.', ['deadline'], {
    title: '有效至 2027-11-01 23:00 UTC',
  });
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(decision().verdict).toBe('same');
});
it('does not treat an eligibility count as the number of models', async () => {
  const r = await change(
    { models: [...models, 'Nova'], valueText: '仅限 11 款手机' },
    '11 phones. Free models include Nova.',
    ['models'],
    { valueText: '仅限 10 款手机' },
  );
  expect(await submit(f, r)).toMatchObject({ state: 'asked' });
});
