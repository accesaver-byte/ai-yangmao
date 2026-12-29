import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/d1';
import worker, { type Env } from '../src/worker/index';
import { offers } from '../src/db/schema';
import { identityDb } from './fixtures/identity/db';
import { displayOffer } from './fixtures/identity/offer';
import { formatNotice } from '../scripts/notice-client';
import { fixture, publicOffer } from './fixtures/frontend';

let f: ReturnType<typeof identityDb>;
const id = 'vendor-signup',
  path = '/api/offers/' + id + '/vote',
  admin = 'admin-test-token-123',
  dutyToken = 'd'.repeat(40);
beforeEach(async () => {
  f = identityDb();
  await drizzle(f.db)
    .insert(offers)
    .values({ ...displayOffer(), reviewState: 'approved' });
});
afterEach(() => {
  vi.useRealTimers();
  f.sqlite.close();
});
async function request(url: string, body?: unknown, headers: Record<string, string> = {}, readonly = false) {
  let n = 0;
  f.inject((sql) => {
    n++;
    if (sql.startsWith('WITH ids(id) AS (SELECT offer_id FROM offer_votes')) {
      const plan = f.sqlite
        .prepare('EXPLAIN QUERY PLAN ' + sql)
        .all('2026-01-01')
        .map((x) => x.detail)
        .join('\n');
      expect(plan).toContain('SEARCH offer_votes USING COVERING INDEX votes_recent');
      expect(plan).toContain('SEARCH v USING COVERING INDEX votes_by_offer');
      expect(plan).not.toMatch(/SCAN (offer_votes|v |offers |duty_decisions)/);
    }
  });
  const result = await worker.fetch(
    new Request('https://local.test' + url, {
      headers: { 'Content-Type': 'application/json', Origin: 'https://local.test', ...headers },
      method: body === undefined ? 'GET' : 'POST',
      body: JSON.stringify(body),
    }),
    {
      DB: f.db,
      DUTY_TOKEN: dutyToken,
      ADMIN_TOKEN: admin,
      IDENTITY_MODE: 'enforce',
      D1_PUBLIC_SNAPSHOT_UNTIL: readonly ? '2099-01-01' : undefined,
    } as Env,
    {} as ExecutionContext,
  );
  f.inject();
  expect(n).toBeLessThanOrEqual(50);
  if (readonly) expect(n).toBe(0);
  return { status: result.status, headers: result.headers, body: (await result.json()) as any };
}
async function visitor(ip = '192.0.2.1') {
  const h = { 'CF-Connecting-IP': ip };
  const r = await request('/api/community/session', {}, h);
  return { ...h, Cookie: r.headers.get('Set-Cookie')!.split(';')[0] };
}
const post = (headers: Record<string, string>, vote: string | null) => request(path, { vote }, headers);
const digest = async () =>
  formatNotice(
    'digest',
    (await request('/api/admin/notify?kind=digest', undefined, { Authorization: 'Bearer ' + admin })).body,
  );

it('sets, changes and cancels one private choice and publishes only the last 30 days of totals', async () => {
  const a = await visitor(),
    b = await visitor();
  expect((await post(a, 'ok')).body).toMatchObject({ ok: 1, bad: 0, vote: 'ok' });
  expect((await post(a, 'bad')).body).toMatchObject({ ok: 0, bad: 1, vote: 'bad' });
  expect((await request(path, undefined, b)).body.vote).toBeNull();
  const own = await request(path, undefined, a);
  expect(own.headers.get('Cache-Control')).toBe('no-store');
  expect(own.body.vote).toBe('bad');
  const list = await request('/api/votes', undefined, a);
  expect(list.headers.get('Cache-Control')).toContain('max-age=60');
  expect(list.body).toEqual({ votes: { [id]: { ok: 0, bad: 1, pending: false, checkedAt: null } } });
  expect((await post(a, null)).body).toMatchObject({ ok: 0, bad: 0, vote: null });
  await post(a, 'ok');
  f.sqlite.exec("UPDATE offer_votes SET cast_at='2020-01-01'");
  expect((await request('/api/votes')).body).toEqual({ votes: {} });
  expect((await request(path, undefined, a)).body.vote).toBeNull();
  expect(f.sqlite.prepare('select network_hash from offer_votes').get()?.network_hash).toMatch(/^[0-9a-f]{64}$/);
});
it('queues one check across networks, includes the digest and resets counts at a completed review', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const a = await visitor(),
    b = await visitor(),
    c = await visitor('192.0.2.2');
  const before = f.sqlite.prepare('select * from offers').get();
  await post(a, 'bad');
  expect((await post(b, 'bad')).body.pending).toBe(false);
  expect(await digest()).not.toContain('访客反映失效');
  expect((await post(c, 'bad')).body.pending).toBe(true);
  const queued = () => f.sqlite.prepare("select * from duty_checks where kind='votes'").get();
  const first = queued();
  vi.setSystemTime(Date.now() + 5000);
  await post(c, 'bad');
  expect(queued()).toEqual(first);
  expect(await digest()).toContain('👎 访客反映失效 1 条，已排队核对');
  const duty = await request('/api/duty/work?kind=offer', undefined, { Authorization: 'Bearer ' + dutyToken });
  expect(duty.body.items[0]).toMatchObject({
    modelReview: '2 位访客反映已失效，请重点核对现在还能不能领',
    recheck: true,
  });
  expect(f.sqlite.prepare('select * from offers').get()).toEqual(before);
  const checked = new Date().toISOString();
  f.sqlite.exec("insert into duty_runs(id,started_at) values('r','2026-01-01')");
  f.sqlite
    .prepare(
      "insert into duty_decisions(id,run_id,ref,revision,verdict,offer_id,line_zh,detail_json,state,created_at) values('d','r','offer:vendor-signup','1','same','vendor-signup','核验','{}','done',?)",
    )
    .run(checked);
  expect((await request(path, undefined, a)).body).toMatchObject({
    pending: false,
    checkedAt: checked,
    ok: 0,
    bad: 0,
    vote: null,
  });
  expect((await request('/api/votes')).body.votes[id].checkedAt).toBe(checked);
  expect(await digest()).not.toContain('访客反映失效');
  vi.setSystemTime(Date.now() + 5000);
  expect((await post(a, 'bad')).body.pending).toBe(false);
  expect((await post(c, 'bad')).body.pending).toBe(true);
  expect(queued()?.requested_at).not.toEqual(first?.requested_at);
});
it('keeps visitor and catalog checks together and exposes no comment text to duty', async () => {
  f.sqlite.exec(
    "insert into duty_checks(offer_id,reason,requested_at,fingerprint) values('vendor-signup','目录复核','2026-01-01','empty')",
  );
  const a = await visitor();
  await request(
    '/api/offers/vendor-signup/comments',
    { content: '访客私有测试文字', requestId: crypto.randomUUID() },
    a,
  );
  await post(a, 'bad');
  await post(await visitor('192.0.2.2'), 'bad');
  const { work } = await import('../src/worker/duty/work');
  const { withIdentityQueryBudget } = await import('../src/worker/identity/budget');
  const jobs = await work(withIdentityQueryBudget(f.db), 'offer');
  expect(jobs).toHaveLength(1);
  expect(jobs[0].item.modelReview).toContain('2 位访客反映已失效，请重点核对现在还能不能领');
  expect(jobs[0].item.modelReview).toContain('目录复核');
  expect(JSON.stringify(jobs)).not.toContain('访客私有测试文字');
});
it('requires an authenticated anonymous session, same-origin JSON and a live offer', async () => {
  const a = await visitor();
  expect((await post({}, 'ok')).status).toBe(401);
  expect((await post({ ...a, Origin: 'https://evil.example' }, 'ok')).status).toBe(403);
  expect((await post({ ...a, 'Sec-Fetch-Site': 'cross-site' }, 'ok')).status).toBe(403);
  expect((await post({ ...a, 'Content-Type': 'text/plain' }, 'ok')).status).toBe(415);
  expect((await post(a, 'x'.repeat(5000))).status).toBe(413);
  expect((await post(a, 'yes')).status).toBe(400);
  f.sqlite.exec("update offers set evidence=json_set(evidence,'$.upcoming.announcedAt','2099-01-01')");
  expect((await post(a, 'ok')).status).toBe(404);
  f.sqlite.exec("update offers set evidence=json_remove(evidence,'$.upcoming'),claim_end='2020-01-01',end_kind='date'");
  expect((await post(a, 'ok')).status).toBe(404);
  f.sqlite.exec("update offers set claim_end=null,claim_start='2099-01-01'");
  expect((await post(a, 'ok')).status).toBe(404);
});
it('limits each user to 30 and each network to 60 mutations per day', async () => {
  const a = await visitor(),
    b = await visitor(),
    c = await visitor();
  for (const who of [a, b])
    for (let i = 0; i < 30; i++) expect((await post(who, i % 2 ? 'ok' : null)).status).toBe(200);
  expect((await post({ ...a, 'CF-Connecting-IP': '192.0.2.3' }, 'ok')).status).toBe(429);
  const limited = await post(c, 'ok');
  expect(limited.status).toBe(429);
  expect(+limited.headers.get('Retry-After')!).toBeGreaterThan(0);
});
it('resolves a merged ID before enforcing one vote per offer', async () => {
  await drizzle(f.db)
    .insert(offers)
    .values({ ...displayOffer(), id: 'canonical', reviewState: 'approved' });
  f.sqlite.exec(
    "INSERT INTO benefit_entities(id,platform_id,canonical_offer_id) VALUES('root','vendor','canonical'),('child','vendor','vendor-signup'); UPDATE benefit_entities SET state='merged',merged_into='root' WHERE id='child'",
  );
  const a = await visitor();
  expect((await post(a, 'ok')).body.id).toBe('canonical');
  expect((await request('/api/offers/canonical/vote', { vote: 'bad' }, a)).body).toMatchObject({
    ok: 0,
    bad: 1,
    pending: false,
  });
  expect(Object.keys((await request('/api/votes')).body.votes)).toEqual(['canonical']);
});
it('degrades without D1 reads or private snapshot fallback', async () => {
  expect((await request('/api/votes', undefined, {}, true)).body.votes).toEqual({});
  expect((await request(path, undefined, {}, true)).status).toBe(503);
  expect((await request(path, { vote: 'ok' }, {}, true)).status).toBe(503);
});
it('shows public feedback only when useful and toggles the private choice via native buttons', async () => {
  const writes: unknown[] = [];
  const page = fixture((url, init) => {
    if (url.endsWith('/community/session')) return { name: '羊毛党123456' };
    if (url.endsWith('/vote')) {
      const vote = init?.body ? JSON.parse(String(init.body)).vote : null;
      if (init?.body) writes.push(vote);
      return { vote, ok: vote === 'ok' ? 3 : 2, bad: 0, pending: false, checkedAt: '2026-12-15T12:00:00Z' };
    }
    return { comments: [], nextCursor: null };
  });
  const { run, document } = page;
  publicOffer(run);
  run("ADM.token='';pOffer('public-offer')");
  const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
  await pause();
  const button = document.querySelector<HTMLButtonElement>('[data-vote="ok"]')!;
  expect(button.tagName).toBe('BUTTON');
  expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(document.querySelector('[data-vote-box]')?.textContent).toContain('12 月 15 日核对过，仍可领');
  expect(run('ocard(OFFERS[0])')).not.toContain('人确认能领');
  button.click();
  await pause();
  expect(button.getAttribute('aria-pressed')).toBe('true');
  expect(run('ocard(OFFERS[0])')).toContain('3 人确认能领');
  button.click();
  await pause();
  expect(button.getAttribute('aria-pressed')).toBe('false');
  expect(writes).toEqual(['ok', null]);
  run("META.degraded=true;pOffer('public-offer')");
  expect(document.querySelector('[data-vote-box]')).toBeNull();
});

const queuedOffers = async () => {
  const result = await request('/api/duty/work?kind=offer', undefined, { Authorization: 'Bearer ' + dutyToken });
  expect(result.status).toBe(200);
  return result.body.items as { ref: string; modelReview?: string; voteReviewAt?: string }[];
};
function park(run: string, offer: string, when: string) {
  f.sqlite.prepare('insert into duty_runs(id,started_at,finished_at,ok) values(?,?,?,1)').run(run, when, when);
  f.sqlite
    .prepare(
      `insert into duty_decisions(id,run_id,ref,revision,verdict,offer_id,line_zh,detail_json,state,created_at)
    values(?,?,?,'old','park',?,'搁置','{}','parked',?)`,
    )
    .run(run, run, 'offer:' + offer, offer, when);
}
it('retries at three days per queue even with snippets and leaves the third park in the digest', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const day = 86400_000,
    start = Date.now(),
    at = (n: number) => new Date(start + n * day).toISOString();
  f.sqlite.prepare("insert into duty_checks values(?,'votes','访客复查',?,'votes')").run(id, at(0));
  f.sqlite
    .prepare(`insert into offer_passages values(?, 'https://vendor.example/rewards','["old"]',?,0)`)
    .run(id, at(-1));
  park('old', id, at(-1));
  expect(await queuedOffers()).toHaveLength(1);
  for (let i = 0; i < 3; i++) {
    park('park' + i, id, at(3 * i));
    vi.setSystemTime(start + day * 3 * (i + 1) - 1);
    expect(await queuedOffers()).toHaveLength(0);
    vi.setSystemTime(start + day * 3 * (i + 1));
    expect(await queuedOffers()).toHaveLength(i === 2 ? 0 : 1);
  }
  expect(await digest()).toContain('搁置 1');
  expect(await digest()).not.toContain('访客反映失效');
  f.sqlite.prepare("insert into duty_checks values(?,'models','免费名单',?,'empty')").run(id, at(9));
  expect(await queuedOffers()).toMatchObject([{ modelReview: '免费名单' }]);
  f.sqlite.prepare("update duty_checks set requested_at=? where kind='votes'").run(at(9));
  expect((await queuedOffers())[0].modelReview).toContain('访客复查');
});
it('freezes the oldest ten eligible reports per run, while unrelated model checks still run', async () => {
  const now = Date.now(),
    at = (n: number) => new Date(now - n * 1000).toISOString();
  for (let i = 1; i <= 12; i++) {
    const offer = 'offer-' + String(i).padStart(2, '0');
    await drizzle(f.db)
      .insert(offers)
      .values({ ...displayOffer(), id: offer, reviewState: 'approved' });
    f.sqlite.prepare("insert into duty_checks values(?,'votes','访客复查',?,'votes')").run(offer, at(i));
  }
  f.sqlite.prepare("insert into duty_checks values(?,'models','名单复查',?,'empty')").run(id, at(0));
  const start = (run: string) => f.sqlite.prepare('insert into duty_runs(id,started_at) values(?,?)').run(run, at(0));
  start('first');
  const reports = async () => (await queuedOffers()).filter((o) => o.voteReviewAt).map((o) => o.ref);
  const batch = await reports();
  expect(batch).toHaveLength(10);
  expect(batch).toContain('offer:offer-12');
  expect(batch).not.toContain('offer:offer-02');
  expect((await queuedOffers()).some((o) => o.modelReview === '名单复查')).toBe(true);
  park('park', 'offer-12', at(0));
  expect(await reports()).toHaveLength(9);
  expect(await reports()).not.toContain('offer:offer-02');
  f.sqlite.exec("update duty_runs set finished_at=started_at where id='first'");
  start('second');
  expect(await reports()).toContain('offer:offer-02');
});
