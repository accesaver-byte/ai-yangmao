import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { scout, selectLeads, parsePeer } from '../scripts/duty/scout';
import { pageState } from '../scripts/duty/pages';
import { htmlToText } from '../pipeline/lib';
import worker from '../src/worker/index';
import { admin, reviewer, fixture, request, submit } from './duty-fixture';
import { sha256 } from '../src/shared/identity/normalize';
import { undoDuty } from '../src/worker/duty/owner';
import { refreshOutcomes } from '../src/worker/duty/stage';
import type { PeerConfig } from '../src/shared/scout';
const config: PeerConfig = {
  format: 'json',
  fields: { title: 'name', url: 'link', vendor: 'brand', start: 'from', end: 'to', status: 'state', category: 'kind' },
};
const item = {
  name: '免费试用',
  brand: '云芽',
  link: 'https://cloud.example.com/gift',
  from: '2026-12-01',
  to: '2026-12-29',
  state: 'active',
  kind: 'AI',
};
const platform = {
  id: 'cloud',
  name: '云芽',
  site: 'https://cloud.example.com',
  xHandles: ['@cloud芽'],
  staffHandles: [],
  sources: [],
};
const info = { platforms: [platform], sources: [], pending: [], active: [], seen: [] };
const today = new Date('2026-12-28T12:00Z');
it('reads JSON paths, split Flight chunks with nested brackets, and only the selected heading', () => {
  const expected = parsePeer(JSON.stringify([item]), config);
  expect(parsePeer(JSON.stringify({ data: { rows: [item] } }), { ...config, path: 'data.rows' })).toEqual(expected);
  const data = '3:' + JSON.stringify({ promos: [{ ...item, nested: [']', '"'] }] });
  const html = [data.slice(0, 16), data.slice(16)]
    .map((s) => '<script>self.__next_f.push(' + JSON.stringify([1, s]) + ')</script>')
    .join('');
  expect(parsePeer(html, { ...config, format: 'next', name: 'promos' })).toEqual(expected);
  const line = '- 免费试用 https://cloud.example.com/gift 2026-12-01 2026-12-29';
  expect(
    parsePeer(['## A', line, '## B', line, '## C', line].join('\n'), {
      format: 'lines',
      heading: 'B',
      fields: config.fields,
      pattern: '^- (?<name>.+) (?<link>https://\\S+) (?<from>\\S+) (?<to>\\S+)$',
    }),
  ).toMatchObject([{ title: item.name, url: item.link, start: item.from, end: item.to }]);
});
it('filters expired, disallowed, reset, discount-only, missing URL, social and known terms', () => {
  const rows = [
    { state: 'ended' },
    { kind: 'other' },
    { to: '2026-12-27' },
    { name: '买断价' },
    { name: '额度八折' },
    { name: '50% off credits' },
    { name: '额度重置' },
    { name: '发布公告' },
    { link: '' },
    { link: 'https://x.com/stranger/status/123' },
    { link: 'https://x.com/cloud' },
    { link: 'https://x.com/cloud/status/123' },
    { to: '' },
    { to: '2027-01-01' },
    { link: item.link + '?ref=1&utm_source=a&src=2' },
    { name: '额外加赠', link: item.link + '?offer=2' },
  ];
  const result = selectLeads(
    { ...info, platforms: [{ ...platform, xHandles: ['@cloud'] }], active: [{ url: item.link, end: '2027-01-01' }] },
    [
      {
        id: 'a',
        config: { ...config, statuses: ['active'], categories: ['AI'] },
        text: JSON.stringify(rows.map((r) => ({ ...item, ...r }))),
      },
    ],
    today,
  );
  expect(result.send.map((l) => [l.url, l.update])).toEqual([
    ['https://x.com/cloud/status/123', false],
    [item.link, true],
    [item.link + '?offer=2', false],
  ]);
  expect(result.rejected).toEqual({
    状态: 1,
    分类: 1,
    已结束: 1,
    仅折扣: 3,
    重置: 1,
    无免费权益: 1,
    无官方网址: 1,
    未登记原帖: 2,
    已有条目: 2,
  });
});
it('ranks urgent then registered and retains overflow', () => {
  const other = { ...item, brand: '星果', to: '', link: 'https://fruit.example.com' };
  const rows = [
    ...Array.from({ length: 41 }, (_, i) => ({ ...other, link: other.link + '/' + i })),
    { ...item, to: '' },
    { ...other, to: item.to },
  ];
  const result = selectLeads(info, [{ id: 'a', config, text: JSON.stringify(rows) }], today);
  expect(result.send).toHaveLength(40);
  expect(result.send.slice(0, 2).map((x) => x.vendor)).toEqual(['星果', '云芽']);
  expect(result.send[0].end).toBe(item.to);
  expect(result.pending).toHaveLength(3);
});
it('decodes entities once after stripping markup and matches stored encoded passages', () => {
  const old = 'It&#x27;s free &amp; open&nbsp;today &#8212; join now';
  const text = htmlToText('<p>' + old + '</p>');
  expect(text).toBe("It's free & open today — join now");
  expect(pageState({ url: item.link, text: text.repeat(10), sourceFetch: { finalUrl: item.link } } as any, [old], [])).toBe(
    'same',
  );
  expect(
    pageState({ url: item.link, text: text.repeat(10), sourceFetch: { finalUrl: item.link } } as any, [old + ' extra'], []),
  ).toBe('changed');
});
let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
});
afterEach(() => {
  f.sqlite.close();
  vi.useRealTimers();
});
const source = { kind: 'peer', tier: 'official', url: 'https://list.example.com/data', config };
const api = async (path: string, body?: unknown) => {
  const r = await f.call(path.slice(1), body);
  expect(r.status).toBe(200);
  return r.body;
};
const lead = { origin: 'peer', sourceId: 'a', vendor: '云芽', url: item.link, title: item.name, end: item.to };
it('previews without writes, tolerates failure, reads once a day, drains saved overflow without rereading', async () => {
  expect((await f.call('admin/sources', source, reviewer)).status).toBe(403);
  for (const url of [source.url, source.url + '2'])
    expect((await f.call('admin/sources', { ...source, url }, admin)).status).toBe(201);
  expect(f.sqlite.prepare("select distinct tier from sources where kind='peer'").all()).toEqual([{ tier: 'lead' }]);
  const log = vi.fn(),
    read = vi.fn(async (url: string) => {
      if (url !== source.url) throw Error('offline');
      return JSON.stringify(Array.from({ length: 43 }, (_, i) => ({ ...item, to: '', link: item.link + '/' + i })));
    });
  await scout(api, true, log, read);
  expect(log).toHaveBeenCalledTimes(41);
  expect(JSON.stringify(log.mock.calls)).not.toContain('list.example.com');
  expect(f.sqlite.prepare('select count(*) n from duty_scout_reads').get()).toEqual({ n: 0 });
  await scout(api, false, log, read);
  expect(log.mock.calls.at(-1)![0]).toContain('清单失败');
  expect((await api('/work?kind=lead')).items).toHaveLength(40);
  await scout(api, false, log, read);
  expect(read).toHaveBeenCalledTimes(4);
  expect((await api('/work?kind=lead')).items).toHaveLength(43);
  expect(f.sqlite.prepare('select count(*) n from duty_scout_queue').get()).toEqual({ n: 0 });
});
it('dedupes 60 days across origins and decisions while preserving the ordinary unique URL', async () => {
  expect((await f.call('leads', { leads: Array(101).fill(lead) })).status).toBe(400);
  expect(await api('/leads', { leads: [lead, lead] })).toEqual({ inserted: 1 });
  const l = f.sqlite.prepare("select * from leads where origin='peer'").get()!;
  expect(l).toMatchObject({ status: 'reviewing', title: '云芽：免费试用' });
  expect(JSON.parse(String(l.raw))).toEqual({ url: item.link, start: null, end: item.to, sourceId: 'a' });
  expect(JSON.parse(String(l.resolution)).status).toBe('manual');
  expect((await api('/work?kind=lead')).items[0]).toMatchObject({ deadline: item.to, sourceUrl: item.link });
  f.sqlite.exec("update leads set status='rejected' where origin='peer'");
  const promo = { ...lead, origin: 'promo', url: item.link + '?ref=foo' };
  expect(await api('/leads', { leads: [promo] })).toEqual({ inserted: 0 });
  expect(await api('/leads', { leads: [{ ...promo, end: '2027-01-02' }] })).toEqual({ inserted: 1 });
  f.sqlite.exec("update leads set created_at=datetime('now','-61 days') where origin='peer'");
  expect(await api('/leads', { leads: [lead] })).toEqual({ inserted: 1 });
  const legacy = f.sqlite.prepare("insert or ignore into leads(origin,url) values('manual',?)");
  expect(legacy.run(item.link).changes).toBe(1);
  expect(legacy.run(item.link).changes).toBe(0);
});
it('keeps private sources and manual leads out of cloud queues and public assets', async () => {
  await f.call('admin/sources', source, admin);
  await api('/leads', { leads: [lead, { ...lead, origin: 'promo', end: null }] });
  for (const item of (await api('/work?kind=lead')).items) {
    expect((await f.call('admin/leads/' + item.ref.slice(5) + '/retry', { expectedVersion: item.revision }, admin)).status).toBe(
      200,
    );
  }
  expect((await api('/work?kind=lead')).items).toHaveLength(2);
  const get = async (path: string) => {
    const r = await worker.fetch(
      new Request('https://example.com/api/' + path, { headers: { authorization: 'Bearer ' + admin } }),
      { DB: f.db, INGEST_TOKEN: admin } as any,
      {} as any,
    );
    expect(r.status, path).toBe(200);
    return r.text();
  };
  for (const path of ['coverage', 'ingest/sources', 'ingest/leads', 'ingest/lead-reviews/queue', 'ingest/screening/queue']) {
    expect(await get(path)).not.toMatch(/list\.example\.com|云芽|"peer"|"promo"/);
  }
  const dir = mkdtempSync(join(tmpdir(), 'scout-'));
  try {
    f.sqlite.prepare('vacuum into ?').run(join(dir, 'db'));
    execFileSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        resolve('scripts/build-public-snapshot.ts'),
        'db',
        today.toISOString(),
        'snapshot.json',
      ],
      { cwd: dir },
    );
    expect(readFileSync(join(dir, 'snapshot.json'), 'utf8')).not.toMatch(/list\.example\.com|云芽|"peer"/);
    expect(readFileSync('scripts/build-public-skill.mjs', 'utf8')).not.toContain('list.example.com');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it.each([true, false])('checks evidence, links, scores and undoes a new listing (imminent %s)', async (urgent) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(today);
  f.sqlite.prepare("update platforms set site=? where id='vendor'").run(platform.site);
  await api('/runs', { runId: 'run' });
  await api('/leads', { leads: [lead] });
  const quote = 'New accounts get 10 USD free. Sign up before 2026-12-29.';
  const input = await request(
    f,
    'lead',
    {
      verdict: 'new',
      fields: {
        title: '注册赠额',
        type: 'new',
        valueText: '注册赠送 10 美元',
        claimEnd: urgent ? item.to : null,
        sourceTz: 'UTC',
        endKind: urgent ? 'date' : 'unknown',
        requirements: ['net'],
        audience: 'new',
        claimMethod: 'signup',
        modalities: ['text'],
      },
      snippets: ['missing benefit'],
    },
    item.link,
  );
  input.pages[0].sourceText = quote;
  input.pages[0].sourceFetch.contentHash = await sha256(quote);
  expect((await submit(f, input)).state).toBe('refused');
  expect(f.sqlite.prepare('select count(*) n from intake_candidates').get()).toEqual({ n: 0 });
  input.answer.snippets = [quote];
  for (let i = 0; i < 2; i++) expect(await submit(f, input)).toEqual({ state: urgent ? 'done' : 'waiting', problems: [] });
  const row = f.sqlite.prepare('select * from duty_decisions').get()!;
  expect(
    f.sqlite.prepare("select review_state,offer_id from leads l join offers o on o.id=l.offer_id where l.status='linked'").get(),
  ).toEqual({ review_state: urgent ? 'approved' : 'pending', offer_id: row.offer_id });
  expect(f.sqlite.prepare('select count(*) n from offers').get()).toEqual({ n: 1 });
  if (!urgent) expect(Date.parse(String(row.due_at)) - Date.parse(String(row.created_at))).toBe(72000000);
  else {
    await refreshOutcomes(f.db, new Date(+today + 8 * 86400000));
    expect(f.sqlite.prepare('select outcome from duty_decisions').get()).toEqual({ outcome: 'right' });
  }
  for (let i = 0; i < 4; i++) if (!(await undoDuty(f.db, String(row.id), 'admin')).more) break;
  expect((await submit(f, input)).state).toBe('dropped');
  expect((await api('/work?kind=lead')).items).toHaveLength(0);
  expect((await api('/work?kind=card')).items).toHaveLength(0);
  if (urgent) expect(f.sqlite.prepare('select review_state from offers').get()!.review_state).toBe('rejected');
});
it.each([true, false])('shares the listing cap and earned autonomy with cards (at cap %s)', async (capped) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(today);
  f.sqlite.prepare("update platforms set site=? where id='vendor'").run(platform.site);
  await api('/runs', { runId: 'run' });
  await api('/leads', { leads: [lead] });
  f.sqlite.exec("insert into duty_runs(id,started_at,finished_at) values('history','2026-01-01','2026-01-02')");
  for (let n = 0; n < 50; n++)
    f.sqlite
      .prepare(
        `insert into duty_decisions(id,run_id,ref,revision,verdict,state,detail_json,line_zh,created_at,outcome,outcome_at)
    values(?,?,?,'0','new','done','{}','','2026-01-01','right','2026-01-01')`,
      )
      .run('old-' + n, capped && n < 15 ? 'run' : 'history', 'card:' + n);
  const input = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: '注册赠额', type: 'new', valueText: '注册赠送 10 美元' } },
    item.link,
  );
  expect(await submit(f, input)).toEqual(capped ? { state: 'refused', problems: ['cap:new'] } : { state: 'done', problems: [] });
  expect(f.sqlite.prepare('select count(*) n from intake_candidates').get()).toEqual({ n: capped ? 0 : 1 });
});
it('uses both evidence and watch URLs, accounting for date changes', async () => {
  const live = await f.seed('live', 'live');
  f.sqlite
    .prepare('insert into offer_passages(offer_id,url,snippets_json,checked_at) values(?,?,?,?)')
    .run(live.canonicalOfferId!, item.link, '[]', today.toISOString());
  const data = await api('/scout');
  expect(data.active).toHaveLength(2);
  const selected = selectLeads(
    data,
    [
      {
        id: 'a',
        config,
        text: JSON.stringify([...data.active.map((r: any) => ({ ...item, link: r.url, to: null })), item]),
      },
    ],
    today,
  );
  expect(selected.rejected).toEqual({ 已有条目: 2 });
  expect(selected.send[0].update).toBe(true);
});
it('rejects oversized responses without retry or credentials and keeps the next list', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(new Uint8Array(5 * 1024 * 1024 + 1)))
    .mockResolvedValueOnce(new Response(JSON.stringify([{ ...item, to: '' }])));
  const log = vi.fn();
  const sources = [source.url, source.url + '2'].map((url, i) => ({
    kind: 'peer',
    url,
    id: String(i),
    config: JSON.stringify(config),
  }));
  vi.stubGlobal('fetch', fetch);
  try {
    await scout(vi.fn().mockResolvedValue({ ...info, sources }), true, log);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][1].headers).toEqual({ 'User-Agent': expect.stringContaining('Mozilla') });
    expect(log.mock.calls.map(([s]) => JSON.parse(s))).toEqual([
      { vendor: item.brand, title: item.name, url: item.link, end: null },
      { scout: 1, deferred: 0, rejected: { 清单失败: 1 } },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
it('does not create an offer when the lead changes between intake and resolution', async () => {
  f.sqlite.prepare("update platforms set site=? where id='vendor'").run(platform.site);
  await api('/runs', { runId: 'run' });
  await api('/leads', { leads: [lead] });
  const input = await request(
    f,
    'lead',
    { verdict: 'new', fields: { title: '注册赠额', type: 'new', valueText: '注册赠送 10 美元' } },
    item.link,
  );
  expect((await api('/decisions', input)).more).toBe(true);
  f.sqlite.exec("update leads set title='已更正' where origin='peer'");
  expect((await submit(f, input)).state).toBe('dropped');
  expect(f.sqlite.prepare('select count(*) n from offers').get()).toEqual({ n: 0 });
});
