import { afterEach, beforeEach, expect, it } from 'vitest';
import { fixture, admin, request, submit, url, quote } from './duty-fixture';
import { decide, submission } from '../src/worker/duty/decide';
import { checkAnswer, dutyAnswer } from '../src/shared/duty';
import { sha256 } from '../src/shared/identity/normalize';
import { runDuty } from '../scripts/duty/run';
import { parked, type Judge } from '../scripts/duty/judge';
import { pageReader } from '../scripts/duty/pages';
import { dutyDigest } from '../src/worker/duty/owner';
let f: ReturnType<typeof fixture>;
const moon = 'https://moonshot.example/science',
  verizon = 'https://verizon.example/pro',
  gift = 'Get 6 months of the Google AI Pro perk on us. $10/mo after.',
  science = 'Kimi for Science，送 API 额度';
const fields = { title: 'Kimi for Science', valueText: science, type: 'gift' };
const row = (sql: string) => f.sqlite.prepare(sql).get() as any;
beforeEach(async () => {
  f = fixture();
  f.sqlite.exec(
    "insert into platforms(id,name,type,status,site) values('moonshot','月之暗面','lab','approved','https://moonshot.example'),('google','Google','lab','approved','https://google.example')",
  );
  await f.call('runs', { runId: 'run' });
});
afterEach(() => f.sqlite.close());
async function card(kind = 'identity', platform: string | null = 'google') {
  const c = await f.seed('source', kind);
  if (kind === 'identity')
    f.sqlite
      .prepare("update intake_candidates set raw_candidate_json=json_set(raw_candidate_json,'$.candidate',json(?)) where id=?")
      .run(
        JSON.stringify(
          platform ? { platformId: platform, title: 'Verizon 用户可领 6 个月 Google AI Pro 免费', valueText: '免费体验' } : {},
        ),
        c.candidateId,
      );
  return c;
}
async function body(address = moon, patch: any = {}) {
  const r = await request(f, 'card', { verdict: 'new', fields, ...patch }, address);
  return { ...r, vendorId: 'google' };
}
async function run(judge: Judge) {
  f.sqlite.exec('delete from duty_runs');
  const sent: any[] = [];
  const api = async (path: string, payload?: any) => {
    if (path === '/decisions') sent.push(payload);
    const r = await f.call(path.slice(1), payload);
    expect(r.status).toBe(200);
    return r.body;
  };
  const read = pageReader(async (address) => ({
    text: address.endsWith('/unreachable') ? '' : (address === verizon ? gift : science) + ' General terms.'.repeat(20),
    via: 'direct',
    originalUrl: address,
    finalUrl: address,
    fetchedUrl: address,
    sourceVerified: true,
  }));
  const result = await runDuty(
    { api: api as any, read, judge, log: () => {}, now: Date.now },
    { minutes: 75, maxCalls: 3, backfill: 0 },
  );
  expect(result.ok).toBe(true);
  return sent;
}
it('wrong_platform cannot close a card', async () => {
  await card();
  const r = await body(verizon, { verdict: 'reject', rejectCategory: 'wrong_platform', fields: null });
  const item = (await f.call('work?kind=card')).body.items[0];
  expect(checkAnswer({ item, answer: r.answer, entries: [], pages: [], today: '2026-12-27' })).toEqual(['vendor_guess_wrong']);
  expect(await submit(f, r)).toEqual({ state: 'refused', problems: ['vendor_guess_wrong'] });
  expect(row('select count(*) n from review_decisions')).toEqual({ n: 0 });
});
it('Verizon clears Google, rereads the page and surfaces a new issuer', async () => {
  await card();
  const guesses: any[] = [];
  const sent = await run(async (b) => {
    const { item, pages, entries } = b.items[0];
    guesses.push(b.vendor?.platform.id ?? null);
    const a = parked(item.ref);
    a.officialUrl = verizon;
    if (guesses.length === 1) return [{ ...a, verdict: 'reject', rejectCategory: 'wrong_platform' }];
    expect(b.problems?.[item.ref]).toEqual(['vendor_guess_wrong']);
    expect(entries).toEqual([]);
    expect(pages.some((p) => p.text.includes(gift))).toBe(true);
    return [
      dutyAnswer.parse({
        ...a,
        verdict: 'new',
        snippets: [gift],
        fields: { title: 'Verizon 用户可领 6 个月 Google AI Pro 免费', valueText: '免费 6 个月，之后每月 10 美元', type: 'gift' },
      }),
    ];
  });
  expect(guesses).toEqual(['google', null]);
  expect(sent).toHaveLength(1);
  expect(sent[0].vendorId).toBeNull();
  const d = JSON.parse(row("select detail_json from duty_decisions where state='parked'").detail_json);
  expect(d.newVendorKey).toBe(verizon);
  expect(d.problems).toEqual(['new_vendor']);
  expect(d.answer.fields.valueText).toContain('6 个月');
  expect((await dutyDigest(f.db, new Date()))?.newVendors).toEqual([{ title: sent[0].answer.fields.title, url: verizon }]);
  expect(row('select count(*) n from review_decisions').n).toBe(0);
});
it('Kimi for Science resolves a blank card and transfers once', async () => {
  await card('identity', null);
  const guesses: any[] = [];
  const sent = await run(async (b) => {
    const { item } = b.items[0];
    guesses.push(b.vendor?.platform.id ?? null);
    if (b.vendor) expect(b.problems?.[item.ref]).toEqual(['vendor_is:moonshot']);
    return [dutyAnswer.parse({ ...parked(item.ref), verdict: 'new', officialUrl: moon, fields, snippets: [science] })];
  });
  expect(guesses).toEqual([null, 'moonshot']);
  expect(sent[0].vendorId).toBe('moonshot');
  expect(await submit(f, sent[0])).toEqual({ state: 'done', problems: [] });
  expect(row("select count(*) n,json_extract(raw,'$.platformId') pid,title from leads where origin='telegram'")).toEqual({
    n: 1,
    pid: 'moonshot',
    title: fields.title,
  });
  expect(row('select reason_code,reason_text from review_decisions')).toMatchObject({
    reason_code: 'wrong_platform',
    reason_text: expect.stringMatching(/^实际发放方是 月之暗面，已转过去重新收录。/),
  });
  expect(row('select count(*) n from offers').n).toBe(0);
});
it.each(['identity', 'initial'])('atomic transfer rollback, replay and undo for %s', async (kind) => {
  await card(kind);
  const r = await body();
  let inserted = false,
    queries = 0;
  f.inject((sql) => {
    queries++;
    if (sql.includes('INSERT INTO "leads"')) inserted = true;
    if (inserted && sql.includes('UPDATE "review_tasks"')) throw Error('injected transfer failure');
  });
  await expect(decide(f.db, submission.parse(r))).rejects.toThrow('injected transfer failure');
  f.inject();
  expect(queries).toBeLessThanOrEqual(50);
  expect(row("select count(*) n from leads where origin='telegram'").n).toBe(0);
  expect(row("select count(*) n from review_tasks where state='resolved'").n).toBe(0);
  expect(row('select count(*) n from duty_decisions').n).toBe(0);
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  expect(await submit(f, r)).toMatchObject({ state: 'done' });
  const d = row('select * from duty_decisions');
  expect(row("select count(*) n from leads where origin='telegram'").n).toBe(1);
  expect(JSON.parse(row("select raw from leads where origin='telegram'").raw).platformId).toBe('moonshot');
  for (let n = 0; n < 3; n++) {
    const u = await f.call('admin/screening/spot-check/duty/' + d.id + '/undo', {}, admin);
    expect(u.status).toBe(200);
    if (!u.body.more) break;
  }
  expect(row("select count(*) n from review_tasks where state='open'").n).toBe(1);
  expect(row("select status from leads where origin='telegram'").status).toBe('new');
});
it('conflicting existing URL never closes without a matching transfer', async () => {
  await card();
  f.sqlite.prepare("insert into leads(origin,url,title) values('manual',?,'other')").run(moon);
  await submit(f, await body());
  expect(row("select count(*) n from review_tasks where state='resolved'").n).toBe(0);
  expect(row('select count(*) n from review_decisions').n).toBe(0);
});
it('returning to the original issuer follows normal listing', async () => {
  await card('initial');
  const r = await body(url);
  expect(await submit(f, r)).toMatchObject({ state: 'waiting' });
  expect(row("select count(*) n from leads where origin='telegram'").n).toBe(0);
});
it.each(['same', 'duplicate', 'update', 'ended'])(
  'routes an existing cross-vendor %s without editing the target',
  async (verdict) => {
    const target = await f.seed('target', 'live', { title: 'Kimi for Science' });
    await card('identity', 'google');
    f.sqlite.exec(
      "update intake_candidates set raw_candidate_json=json_set(raw_candidate_json,'$.candidate.title','Kimi for Science') where task_id is not null",
    );
    const r = await body(url, {
      entryId: target.canonicalOfferId,
      verdict: verdict === 'duplicate' ? 'reject' : verdict,
      rejectCategory: verdict === 'duplicate' ? 'duplicate' : null,
      fields: null,
    });
    const result = await submit(f, r);
    const duplicate = ['same', 'duplicate'].includes(verdict);
    expect(result.state).toBe(duplicate ? 'done' : 'parked');
    const d = row('select * from duty_decisions');
    expect(d.offer_id).toBe(target.canonicalOfferId);
    if (duplicate) expect(row("select reason_code from review_decisions where action='reject'").reason_code).toBe('duplicate');
    else expect(JSON.parse(d.detail_json).answer.reason).toContain('Kimi for Science');
    expect(row('select count(*) n from offer_proposals').n).toBe(0);
  },
);
it('normal rejection stays available after reassignment', async () => {
  await card();
  expect(await submit(f, await body(moon, { verdict: 'reject', rejectCategory: 'non_ai', fields: null }))).toMatchObject({
    state: 'done',
  });
  expect(row('select reason_code from review_decisions').reason_code).toBe('not_ai');
});
it('no official page leaves the original card open', async () => {
  await card();
  const r = await body();
  r.answer.officialUrl = null;
  r.pages = [];
  expect(await submit(f, r)).toMatchObject({ state: 'parked' });
  expect(row('select count(*) n from review_decisions').n).toBe(0);
});
it('ordinary card request and response remain unchanged', async () => {
  await f.seed('normal');
  let answer: any;
  const sent = await run(async (b) => {
    answer = { ...parked(b.items[0].item.ref), verdict: 'reject', rejectCategory: 'non_ai' };
    return [answer];
  });
  const task = row('select id, revision from review_tasks');
  const sourceText = science + ' General terms.'.repeat(20),
    contentHash = await sha256(sourceText);
  const { pagesToRead, ...wire } = answer;
  expect(sent).toEqual([
    {
      runId: expect.any(String),
      item: { ref: 'card:' + task.id, revision: String(task.revision - 1) },
      answer: wire,
      pages: [
        {
          sourceText,
          sourceFetch: {
            originalUrl: url,
            finalUrl: url,
            fetchedUrl: url,
            method: 'direct',
            sourceVerified: true,
            truncated: false,
            contentHash,
            originalContentHash: contentHash,
          },
        },
      ],
    },
  ]);
  expect(await submit(f, sent[0])).toEqual({ state: 'done', problems: [] });
});
it.each([
  ['腾讯云元宝搜索', '登陆腾讯云元宝搜索控制台，开通服务。', '在控制台查看免费额度发放规则。'],
  ['豆包签到', '活动范围：使用豆包客户端的用户。', '每日签到可领取积分，参加活动免费体验。'],
])('selects the actual benefit excerpt for %s', async (title, first, second) => {
  await f.seed('draft', 'initial');
  const input = await request(f, 'card', {
    verdict: 'new',
    snippets: [first, second],
    fields: { title, type: 'trial', valueText: '可免费体验' },
  });
  input.pages[0].sourceText = first + '\n' + second;
  input.pages[0].sourceFetch.contentHash = await sha256(input.pages[0].sourceText);
  expect(await submit(f, input)).toMatchObject({ state: 'waiting' });
  expect(row("select json_extract(evidence,'$.excerpts.benefit') benefit from offers").benefit).toBe(second);
});
it.each([
  ['standing', ['reset', 'daily'], ['daily']],
  ['free', ['reset'], []],
  ['perk', ['reset'], null],
] as const)('FreeMilk tags on %s follow the reset lane', async (type, tags, expected) => {
  await f.seed('freemilk', 'initial');
  const card = (await f.call('work?kind=card')).body.items[0];
  const input = await request(f, 'card', {
    verdict: 'new',
    fields: { title: 'FreeMilk 每日免费编程额度', valueText: '免费编程额度', type, tags },
  });
  const answer = dutyAnswer.parse(input.answer);
  expect(
    checkAnswer({ item: card, answer, entries: [], pages: [{ url, text: quote, official: true }], today: '2026-12-27' }),
  ).toEqual(expected ? [] : ['reset']);
  if (expected) expect(answer.fields?.tags).toEqual(expected);
  const result = await submit(f, input);
  if (expected) {
    expect(result.state).toBe('waiting');
    expect(JSON.parse(row('select tags from offers').tags)).toEqual(expected);
  } else expect(result).toEqual({ state: 'refused', problems: ['reset'] });
});
it('rejudges an assigned card with the actual issuer shortlist before closing as same', async () => {
  const target = await f.seed('target', 'live', { title: 'Kimi for Science' });
  await card();
  f.sqlite.exec(
    "update intake_candidates set raw_candidate_json=json_set(raw_candidate_json,'$.candidate.title','Kimi for Science') where task_id is not null",
  );
  const guesses: any[] = [];
  const sent = await run(async (b) => {
    const { item, entries } = b.items[0];
    guesses.push(b.vendor?.platform.id ?? null);
    const a = { ...parked(item.ref), officialUrl: url };
    if (guesses.length === 1) return [{ ...a, verdict: 'reject', rejectCategory: 'wrong_platform' }];
    if (guesses.length === 2) {
      expect(entries).toEqual([]);
      return [{ ...a, verdict: 'new', fields: fields as any }];
    }
    expect(entries.map((x) => x.id)).toContain(target.canonicalOfferId);
    return [{ ...a, verdict: 'same', entryId: target.canonicalOfferId }];
  });
  expect(guesses).toEqual(['google', null, 'vendor']);
  expect(sent).toHaveLength(1);
  expect(row('select offer_id,state from duty_decisions')).toEqual({ offer_id: target.canonicalOfferId, state: 'done' });
});
it('does not suppress an unexplained new benefit at another issuer', async () => {
  const target = await f.seed('target', 'live');
  await card();
  f.sqlite.exec(
    "update intake_candidates set raw_candidate_json=json_set(raw_candidate_json,'$.candidate.valueText','免费 900 积分') where task_id is not null",
  );
  const r = await body(url, { entryId: target.canonicalOfferId, verdict: 'same', fields: null });
  expect((await submit(f, r)).problems).toContain('new_facts:900');
  expect(row("select count(*) n from review_tasks where kind='identity' and state='resolved'").n).toBe(0);
});
it('uses only the primary address for issuer selection and batches verified alternatives on reassessment', async () => {
  await card();
  const issuer = 'https://moonshot.example/unreachable',
    backup = 'https://moonshot.example/official',
    foreign = 'https://google.example/unrelated';
  const calls: any[] = [];
  const sent = await run(async (b) => {
    const { item, pages } = b.items[0],
      a = parked(item.ref);
    calls.push(b.vendor?.platform.id ?? null);
    if (calls.length === 1) return [{ ...a, verdict: 'reject', rejectCategory: 'wrong_platform' }];
    if (calls.length === 2) return [{ ...a, officialUrl: issuer, pagesToRead: [backup, foreign] }];
    expect(b.problems?.[item.ref]).toContain('vendor_is:moonshot');
    expect(b.problems?.[item.ref]).toContain('page_added:' + backup);
    expect(pages.some((p) => p.url === backup && p.official)).toBe(true);
    expect(pages.some((p) => p.url === foreign)).toBe(false);
    return [dutyAnswer.parse({ ...a, officialUrl: backup, verdict: 'new', snippets: [science], fields })];
  });
  expect(calls).toEqual(['google', null, 'moonshot']);
  expect(sent).toHaveLength(1);
  expect(row("select url from leads where origin='telegram'").url).toBe(backup);
});

it('Verizon uses missing address, wrong platform and admission in exactly three attempts', async () => {
  await card();
  const issuers: (string | null)[] = [];
  const sent = await run(async (b) => {
    const { item } = b.items[0];
    issuers.push(b.vendor?.platform.id ?? null);
    const a = { ...parked(item.ref), officialUrl: verizon };
    if (issuers.length === 2) {
      expect(b.problems?.[item.ref]).toContain('official_page_missing:verizon.example');
      return [{ ...a, verdict: 'reject', rejectCategory: 'wrong_platform' }];
    }
    if (issuers.length === 3) expect(b.problems?.[item.ref]).toEqual(['vendor_guess_wrong']);
    return [
      dutyAnswer.parse({
        ...a,
        verdict: 'new',
        snippets: [gift],
        fields: { title: 'Verizon 用户可领 6 个月 Google AI Pro 免费', type: 'gift', valueText: '免费 6 个月，之后每月 10 美元' },
      }),
    ];
  });
  expect(issuers).toEqual(['google', 'google', null]);
  expect(sent).toHaveLength(1);
  expect(sent[0].vendorId).toBeNull();
  const detail = JSON.parse(row("select detail_json from duty_decisions where state='parked'").detail_json);
  expect(detail).toMatchObject({
    problems: ['new_vendor'],
    newVendorKey: verizon,
    answer: {
      fields: { title: 'Verizon 用户可领 6 个月 Google AI Pro 免费', type: 'gift', valueText: '免费 6 个月，之后每月 10 美元' },
    },
  });
  expect(row('select count(*) n from review_decisions').n).toBe(0);
});
it.each(['new', 'same', 'update', 'ended'] as const)(
  'direct %s on another registered address switches before submission',
  async (verdict) => {
    await card();
    const issuers: (string | null)[] = [];
    const sent = await run(async (b) => {
      const { item } = b.items[0];
      issuers.push(b.vendor?.platform.id ?? null);
      const a = { ...parked(item.ref), officialUrl: moon };
      if (issuers.length === 1) return [{ ...a, verdict }];
      expect(b.problems?.[item.ref]).toEqual(['vendor_is:moonshot']);
      return [dutyAnswer.parse({ ...a, verdict: 'new', snippets: [science], fields })];
    });
    expect(issuers).toEqual(['google', 'moonshot']);
    expect(sent).toHaveLength(1);
    expect(sent[0].vendorId).toBe('moonshot');
    expect(row("select json_extract(raw,'$.platformId') pid from leads where origin='telegram'")).toEqual({ pid: 'moonshot' });
    expect(row('select reason_code from review_decisions').reason_code).toBe('wrong_platform');
  },
);
it('missing issuer domain stays with the original card without an explicit correction', async () => {
  await card('identity', 'moonshot');
  const issuers: (string | null)[] = [];
  const sent = await run(async (b) => {
    const { item } = b.items[0];
    issuers.push(b.vendor?.platform.id ?? null);
    const a = { ...parked(item.ref), officialUrl: 'https://kimi.example/science' };
    if (issuers.length === 1) return [dutyAnswer.parse({ ...a, verdict: 'new', snippets: [science], fields })];
    expect(b.problems?.[item.ref]).toContain('official_page_missing:kimi.example');
    return [a];
  });
  expect(issuers).toEqual(['moonshot', 'moonshot']);
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toHaveProperty('vendorId');
  expect(JSON.parse(row('select detail_json from duty_decisions').detail_json)).not.toHaveProperty('newVendorKey');
  expect(row('select count(*) n from review_decisions').n).toBe(0);
});
