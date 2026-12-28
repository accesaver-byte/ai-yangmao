import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture, listing, request, submit } from './duty-fixture';
import { sha256 } from '../src/shared/identity/normalize';
const offer = 'Use in ZCode (Start Plan): Dec 25, 15:00 – Dec 28, 01:00 UTC';
const end = '2026-12-28T01:00Z',
  before = '2026-12-28T00:50Z',
  after = '2026-12-28T01:08Z';
let f: ReturnType<typeof fixture>;
const row = (sql: string) => f.sqlite.prepare(sql).get() as any;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(before));
  f = fixture();
  await f.call('runs', { runId: 'run' });
});
afterEach(() => {
  f.sqlite.close();
  vi.useRealTimers();
});
async function zcode(deadline = end, zone = 'America/Los_Angeles') {
  const r = await listing(f);
  Object.assign(r.answer.fields, {
    title: 'ZCode 圣诞活动',
    valueText: 'Start Plan 免费体验',
    claimEnd: deadline,
    endKind: 'date',
    sourceTz: zone,
  });
  r.answer.snippets = [offer];
  r.pages[0].sourceText = offer;
  r.pages[0].sourceFetch.contentHash = await sha256(offer);
  return r;
}
it('publishes ZCode ten minutes before cutoff with the issuer-local calendar date', async () => {
  const r = await zcode();
  expect(await submit(f, r)).toEqual({ state: 'done', problems: [] });
  expect(row('select review_state,claim_end from offers')).toEqual({ review_state: 'approved', claim_end: '2026-12-27' });
  expect(JSON.parse(row('select detail_json from duty_decisions').detail_json).answer.fields.claimEnd).toBe(end);
});
it('refuses ZCode eight minutes past the official UTC cutoff', async () => {
  vi.setSystemTime(new Date(after));
  expect((await submit(f, await zcode())).problems).toContain('ended_already');
  expect(row('select count(*) n from duty_decisions').n).toBe(0);
});
it('keeps a date-only deadline until the end of the issuer day', async () => {
  vi.setSystemTime(new Date(after));
  expect((await submit(f, await zcode('2026-12-28', 'UTC'))).state).toBe('done');
});
it('drops and closes a waiting draft that expired before settlement', async () => {
  vi.setSystemTime(new Date('2026-12-25T00:00Z'));
  f.sqlite.exec('delete from duty_runs');
  await f.call('runs', { runId: 'run' });
  expect((await submit(f, await zcode(end, 'UTC'))).state).toBe('waiting');
  f.sqlite.exec('update duty_runs set finished_at=started_at');
  vi.setSystemTime(new Date(after));
  await f.call('runs', { runId: 'next' });
  expect((await f.call('settle', { runId: 'next' })).body).toEqual({ published: 0, dropped: 1, more: false });
  expect(row('select review_state from offers').review_state).toBe('rejected');
  expect(row("select action,reason_code,reason_text from review_decisions where actor='policy:duty-v1'")).toMatchObject({
    action: 'reject',
    reason_code: 'expired',
    reason_text: '等待期内已结束',
  });
  expect(row('select state,outcome,detail_json from duty_decisions')).toMatchObject({
    state: 'dropped',
    outcome: null,
    detail_json: expect.stringContaining('等待期内已结束'),
  });
});
it.each(['audience', 'claim'])('does not restore a stale paid plan when %s is substantiated', async (key) => {
  const membershipRequirement = {
    schemaVersion: 'membership-v1',
    status: 'needs_review',
    catalogRevision: 0,
    anyOf: [],
    legacyText: ['ZCode 付费订阅'],
    evidenceUrls: [],
  };
  await f.seed('subscription', 'initial', { requirements: ['member:ZCode 付费订阅'], membershipRequirement });
  const r = await request(f, 'card', {
    verdict: 'new',
    fields: { title: 'ZCode 圣诞活动', type: 'gift', valueText: 'Start Plan 免费体验', requirements: ['net'] },
    snippets: [offer],
  });
  r.answer.aspects[key] = { state: 'not_mentioned', now: null, quote: offer };
  r.pages[0].sourceText = offer;
  r.pages[0].sourceFetch.contentHash = await sha256(offer);
  expect((await submit(f, r)).state).toBe('waiting');
  expect(JSON.stringify(row('select value_text,steps,requirements from offers'))).not.toContain('付费订阅');
});
it('rejects a date-only listing after the end of the issuer day', async () => {
  vi.setSystemTime(new Date(after));
  const r = await zcode('2026-12-25', 'Asia/Shanghai');
  expect((await submit(f, r)).problems).toContain('ended_already');
});
it('never accepts an ISO timestamp without a time zone', async () => {
  expect((await submit(f, await zcode('2026-12-28T01:00'))).problems).toContainEqual(
    expect.stringMatching(/^invalid_fields:claimEnd/),
  );
});
