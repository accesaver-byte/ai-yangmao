import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import ICAL from 'ical.js';
import worker, { type Env } from '../src/worker/index';
import { identityDb } from './fixtures/identity/db';
import { deliverSubscriptions, subscriptionCron } from '../src/worker/subscriptions/deliver';
import { provider, message } from '../src/worker/subscriptions/hooks';
import { offerUrl } from '../src/shared/public-links';

const root = 'https://ai-yangmao.com',
  day = 86400000,
  start = Date.parse('2026-12-28T00:00Z');
const destinations = {
  discord: 'https://discord.com/api/webhooks/123/synthetic-only',
  feishu: 'https://open.feishu.cn/open-apis/bot/v2/hook/synthetic-only',
  wecom: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=synthetic-only',
  dingtalk: 'https://oapi.dingtalk.com/robot/send?access_token=synthetic-only',
  slack: 'https://hooks.slack.com/services/TEST/TEST/synthetic-only',
};
const topics = ['new', 'reset', 'ending'];
let f: ReturnType<typeof identityDb>,
  env: Env,
  outbound: ReturnType<typeof vi.fn>,
  queries = 0;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(start);
  f = identityDb();
  env = { DB: f.db, ADMIN_TOKEN: 'synthetic-test-admin', SUBSCRIPTION_KEY: 's'.repeat(40) } as Env;
  outbound = vi.fn(async () => Response.json({ code: 0, errcode: 0 }));
  vi.stubGlobal('fetch', outbound);
  queries = 0;
  f.inject(() => queries++);
});
afterEach(() => {
  f.sqlite.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
async function call(method = 'POST', data?: unknown, token = '', ip = 'local', headers = {}, manage = !!token) {
  const r = await worker.fetch(
    new Request(root + '/api/subscriptions' + (manage ? '/manage' : ''), {
      method,
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': ip,
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...headers,
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    }),
    env,
    {} as any,
  );
  return { status: r.status, body: (await r.json()) as any };
}
const create = (address = destinations.discord, vendors: string[] = [], choices = topics, ip = 'local') =>
  call('POST', { address, vendors, topics: choices }, '', ip);
const row = () => f.sqlite.prepare('select * from subscriptions').get() as any;
const tick = async (time = start + 600000) => {
  vi.setSystemTime(time);
  queries = 0;
  await deliverSubscriptions(env);
  expect(queries).toBeLessThanOrEqual(50);
};
function add(id: string, patch: { vendor?: string; tags?: string[]; listed?: number; end?: string; title?: string } = {}) {
  const listed = new Date(patch.listed ?? start + 1).toISOString();
  f.sqlite
    .prepare(
      `insert into offers(id,platform_id,title,type,modalities,claim_method,requirements,value_text,claim_end,end_kind,source_tz,discovered_at,updated_at,review_state,evidence,tags)
 values(?,?,?,'free','[]','auto','[]','赠额',?,?,'UTC',?,?,'approved',?,?)`,
    )
    .run(
      id,
      patch.vendor ?? 'vendor',
      patch.title ?? id,
      patch.end ?? null,
      patch.end ? 'date' : 'unknown',
      listed,
      listed,
      JSON.stringify({ url: 'https://example.com/' + id, excerpts: { benefit: 'free' } }),
      JSON.stringify(patch.tags ?? []),
    );
}
it.each(Object.entries(destinations))('validates %s and requires a confirmed test before storing', async (kind, address) => {
  expect(provider(address)).toBe(kind);
  const r = await create(address);
  expect(r.status).toBe(201);
  expect(r.body.link).toMatch(/^https:\/\/ai-yangmao\.com\/#subscribe=[0-9a-f]{32}$/);
  const token = r.body.link.split('=')[1];
  const db = JSON.stringify(row());
  expect(db).not.toContain(token);
  expect(db).not.toContain(address);
  expect(db).not.toContain('synthetic-only');
  const sent = outbound.mock.calls[0][1];
  expect(sent.redirect).toBe('manual');
  expect(sent.body).toContain('羊毛');
  expect(sent.body).toContain(r.body.link);
  expect((await call('GET', undefined, token)).body).toEqual({
    provider: kind,
    suffix: 'only',
    vendors: [],
    topics: ['ending', 'new', 'reset'],
    paused: false,
  });
  for (const method of ['GET', 'PUT', 'DELETE'])
    expect(
      (
        await call(
          method,
          { GET: undefined, PUT: { paused: true, vendors: [], topics }, DELETE: undefined }[method],
          '0'.repeat(32),
        )
      ).status,
    ).toBe(401);
  expect((await create(address)).status).toBe(409);
  expect((await call('POST', { address, vendors: ['vendor'], topics: ['reset'] }, token, 'local', {}, false)).status).toBe(
    200,
  );
  expect(row().vendors).toBe('["vendor"]');
  expect(outbound).toHaveBeenCalledOnce();
  expect((await call('DELETE', undefined, token)).status).toBe(200);
  expect(row()).toBeUndefined();
});
it('rejects misleading hosts, protocols, credentials, path tricks, extra parameters and redirects', async () => {
  for (const url of Object.values(destinations)) {
    const host = new URL(url).hostname;
    for (const fake of [
      url.replace(host, host + '.example.com'),
      url.replace('https:', 'http:'),
      url.replace(host, 'user@' + host),
      url + '#oops',
      url + '&test=x',
      url.replace(host, host + '/foo/..'),
    ]) {
      expect((await create(fake)).status).toBe(400);
    }
  }
  expect(outbound).not.toHaveBeenCalled();
  for (const domain of ['discordapp.com', 'canary.discord.com', 'ptb.discordapp.com'])
    expect(provider(destinations.discord.replace('discord.com', domain))).toBe('discord');
  expect(provider(destinations.feishu.replace('open.feishu.cn', 'open.larksuite.com'))).toBe('feishu');
  outbound.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://example.com' } }));
  expect((await create()).status).toBe(422);
  expect(row()).toBeUndefined();
});
it.each(['feishu', 'wecom', 'dingtalk'] as const)('treats %s 200 with an error as failure', async (kind) => {
  outbound.mockResolvedValue(
    Response.json({ code: 1, errcode: 1, errmsg: 'keyword synthetic-only', msg: '关键词 synthetic-only' }),
  );
  const result = await create(destinations[kind]);
  expect(result.status).toBe(422);
  expect(result.body.error).toContain('羊毛');
  expect(result.body.error).not.toContain('synthetic-only');
  expect(row()).toBeUndefined();
});
it('hides disabled service, blocks cross-origin requests and limits a network to five tests', async () => {
  env.SUBSCRIPTION_KEY = undefined;
  expect((await call('GET')).status).toBe(503);
  env.SUBSCRIPTION_KEY = 'x'.repeat(32);
  expect((await call('POST', {}, '', 'local', { origin: 'https://other.example.com' })).status).toBe(403);
  for (let i = 0; i < 6; i++) expect((await create(destinations.discord + i)).status).toBe(i === 5 ? 429 : 201);
  expect(outbound).toHaveBeenCalledTimes(5);
});
it('matches vendor and each topic once, prioritizes resets and ignores withdrawn and pending entries', async () => {
  const r = await create(destinations.discord, ['vendor']);
  const token = r.body.link.split('=')[1];
  outbound.mockClear();
  add('fresh');
  add('quota', { tags: ['reset'] });
  add('near', { end: '2026-12-31', listed: start - day });
  add('wrong', { vendor: 'feishu' });
  add('hidden');
  add('draft');
  f.sqlite.exec(
    "update offers set withdrawn_at='2026-12-01' where id='hidden';update offers set review_state='pending' where id='draft'",
  );
  await tick();
  expect(outbound).toHaveBeenCalledOnce();
  const body = JSON.parse(outbound.mock.calls[0][1].body);
  expect(body).toMatchObject({ flags: 4, allowed_mentions: { parse: [] } });
  expect(body.content.indexOf('quota')).toBeLessThan(body.content.indexOf('fresh'));
  expect(body.content).toContain('<' + offerUrl('fresh') + '>');
  expect(body.content).not.toMatch(/wrong|hidden|draft|赠额|near/);
  expect(body.content).toContain(r.body.link);
  await tick(start + 1200000);
  expect(outbound).toHaveBeenCalledOnce();
  expect(queries).toBeLessThanOrEqual(2);
  await tick(start + day);
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(outbound.mock.calls[1][1].body).toContain('/near');
  await tick(start + day + 600000);
  expect(outbound).toHaveBeenCalledTimes(2);
  await call('PUT', { vendors: [], topics, paused: true }, token);
  add('paused');
  await tick(start + day * 5);
  expect(outbound).toHaveBeenCalledTimes(2);
  await call('PUT', { vendors: [], topics, paused: false }, token);
  expect(row().cursor).toBe(start + day * 3);
  await tick(start + day * 5 + 600000);
  expect(outbound).toHaveBeenCalledTimes(2);
});
it.each(['new', 'ending', 'reset'])('sends %s alone only once', async (topic) => {
  await create(destinations.slack, [], [topic]);
  outbound.mockClear();
  add('ordinary');
  add('monthly', { tags: ['reset'] });
  add('finishing', { listed: start - day, end: '2026-12-31' });
  await tick(start + day);
  const body = JSON.parse(outbound.mock.calls[0][1].body);
  expect(body).toMatchObject({ unfurl_links: false, unfurl_media: false });
  for (const [k, id] of Object.entries({ new: 'ordinary', reset: 'monthly', ending: 'finishing' }))
    expect(body.text.includes('/offer/' + id)).toBe(k === topic);
  await tick(start + day + 600000);
  expect(outbound).toHaveBeenCalledOnce();
});
it('processes 40 then the remainder with one event read and bounded queries', async () => {
  for (let i = 0; i < 43; i++) expect((await create(destinations.discord + i, [], topics, 'net' + i)).status).toBe(201);
  add('fresh');
  outbound.mockClear();
  await tick();
  expect(outbound).toHaveBeenCalledTimes(40);
  expect(queries).toBeLessThanOrEqual(3);
  outbound.mockClear();
  await tick(start + 1200000);
  expect(outbound).toHaveBeenCalledTimes(3);
});
it('only advances on success and pauses after three consecutive definitive failures', async () => {
  await create();
  outbound.mockClear();
  add('fresh');
  let t = start;
  for (const code of [429, 500, 401, 403, 410]) {
    outbound.mockResolvedValueOnce(new Response('', { status: code }));
    await tick((t += 600000));
    expect(row().cursor).toBe(start);
  }
  expect(row().paused).toBe(1);
  await tick((t += 600000));
  expect(outbound).toHaveBeenCalledTimes(5);
});
it('does not send or read D1 in read-only mode', async () => {
  await create();
  add('fresh');
  outbound.mockClear();
  queries = 0;
  env.D1_PUBLIC_SNAPSHOT_UNTIL = new Date(start + day).toISOString();
  await worker.scheduled({ cron: subscriptionCron } as any, env, {
    waitUntil: () => {
      throw Error('unexpected task');
    },
  } as any);
  await deliverSubscriptions(env);
  expect(outbound).not.toHaveBeenCalled();
  expect(queries).toBe(0);
});
it('shows no more than ten offers and counts the rest', () => {
  const data = message(
    'discord',
    'x',
    Array.from({ length: 12 }, (_, i) => '活动' + i),
  ) as any;
  expect(data.content).toContain('另有 2 条');
  expect(data.content).not.toContain('活动10');
});
const get = async (path: string) => (await worker.fetch(new Request(root + path), env, {} as any)).text();
it('keeps default RSS bytes, filters on shared cached rows, and parses stable all-day calendar entries', async () => {
  add('quota', { tags: ['reset'], end: '2026-12-31', title: '重置,测试；' + '标题'.repeat(25) });
  add('plain', { listed: start - 500 });
  const rss = await get('/rss.xml');
  const items = f.sqlite
    .prepare('select id,title,discovered_at from offers order by discovered_at desc')
    .all()
    .map(
      (o) =>
        `<item><title>${o.title}</title><link>${offerUrl(String(o.id))}</link><guid isPermaLink="false">${o.id}</guid><pubDate>${new Date(String(o.discovered_at)).toUTCString()}</pubDate><description>赠额；领取证据：https://example.com/${o.id}</description></item>`,
    )
    .join('');
  expect(rss).toBe(
    `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>AI 羊毛牧场 · 当前可领</title><link>https://ai-yangmao.com/</link><description>经过审核且仍可领取的 AI 额度与权益</description>${items}</channel></rss>`,
  );
  queries = 0;
  expect(await get('/rss.xml?vendors=vendor,vendor,unknown')).toBe(rss);
  expect(await get('/rss.xml?tag=reset')).not.toContain('plain');
  expect(await get('/rss.xml?vendors=absent')).not.toContain('<item>');
  const ics = await get('/calendar.ics?vendors=vendor');
  expect(queries).toBe(0);
  expect(ics.split('\r\n').every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
  const events = (s: string) => new ICAL.Component(ICAL.parse(s)).getAllSubcomponents('vevent');
  const before = events(ics);
  expect(before).toHaveLength(2);
  expect(before[0].getFirstSubcomponent('valarm')).toBeTruthy();
  expect(before[0].getFirstPropertyValue('dtstart')?.toString()).toBe('2026-12-31');
  f.sqlite.exec("update offers set claim_end='2027-01-02' where id='quota'");
  vi.setSystemTime(start + 61000);
  const after = events(await get('/calendar.ics'));
  expect(after[0].getFirstPropertyValue('dtstart')?.toString()).toBe('2027-01-02');
  expect(after[0].getFirstPropertyValue('uid')).toBe(before[0].getFirstPropertyValue('uid'));
});
it('refuses subscription 2001 without calling the provider', async () => {
  f.sqlite.exec(`with recursive ids(i) as (values(1) union all select i+1 from ids where i<2000)
 insert into subscriptions(id,token_hash,webhook_hash,encrypted,provider,suffix,vendors,topics,cursor,next_at)
 select i,i,i,'test','discord','test','[]','[]',0,0 from ids`);
  expect((await create()).status).toBe(409);
  expect(outbound).not.toHaveBeenCalled();
});
it('guards a concurrent tick and only sends the same cursor once', async () => {
  await create();
  outbound.mockClear();
  add('new');
  await Promise.all([
    deliverSubscriptions(env, new Date(start + 600000)),
    deliverSubscriptions(env, new Date(start + 600000)),
  ]);
  expect(outbound).toHaveBeenCalledOnce();
});
it('does not lose a recently approved draft, and retries a network failure on the next tick', async () => {
  await create();
  outbound.mockClear();
  add('draft', { listed: start - day });
  f.sqlite
    .prepare("insert into reviews(offer_id,action,at) values('draft','approve',?)")
    .run(new Date(start + 1000).toISOString());
  outbound.mockRejectedValueOnce(new TypeError('Network failure'));
  await tick();
  expect(row().cursor).toBe(start);
  await tick(start + 1200000);
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(row().cursor).toBe(start + 1200000);
});
it('shares the public offers cache with all parameter combinations', async () => {
  add('one');
  await get('/api/offers?view=all');
  queries = 0;
  await Promise.all(
    Array.from({ length: 30 }, (_, i) => get((i % 2 ? '/rss.xml' : '/calendar.ics') + '?vendors=vendor,unknown' + i)),
  );
  expect(queries).toBe(0);
});
it('pauses when a platform explicitly reports a missing bot and recovers after manual resume', async () => {
  const { body } = await create(destinations.feishu);
  for (let n = 1; n <= 3; n++) {
    if (n === 1) add('fresh');
    outbound.mockResolvedValueOnce(Response.json({ code: 1, msg: '机器人不存在' }, { status: 400 }));
    await tick(start + n * 600000);
  }
  expect(row().paused).toBe(1);
  expect((await call('PUT', { vendors: [], topics, paused: false }, body.link.split('=')[1])).status).toBe(200);
  await tick(start + 4 * 600000);
  expect(row().failures).toBe(0);
  expect(row().cursor).toBe(start + 4 * 600000);
});
it('routes the new cron directly without extra maintenance queries on a quiet tick', async () => {
  await create();
  queries = 0;
  const tasks: Promise<unknown>[] = [];
  worker.scheduled(
    { cron: subscriptionCron, scheduledTime: start + 600000 } as any,
    { ...env, D1_REPAIR_RELATED_INDEXES: '1' },
    { waitUntil: (p: Promise<unknown>) => tasks.push(p) } as any,
  );
  await Promise.all(tasks);
  expect(queries).toBe(2);
  expect(row().cursor).toBe(start + 600000);
});
