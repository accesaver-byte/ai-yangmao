import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { directorySites, promoMatch, promoHistory, type PromoSite } from '../src/shared/promo';
import { readDirectory, watchPromos } from '../scripts/duty/promo';
import { fixture, admin, reviewer } from './duty-fixture';
import { dutyDigest } from '../src/worker/duty/owner';
import worker from '../src/worker/index';

const hits = [
  'https://replit.com/holiday-promo-2026',
  'https://kiro.dev/2026/holiday-terms/',
  'https://support.claude.com/en/articles/19096155-holiday-2026-usage-promotion',
  'https://support.claude.com/en/articles/17506494-claude-fable-5-2-launch-offers',
  'https://docs.lovable.dev/promotions/mobile-app-promo-december',
  'https://help.openai.com/en/articles/10492689-chatgpt-plus-promotions-and-referrals',
  'https://help.openai.com/en/articles/20001514-chatgpt-business-plugin-credit-promotions',
];
it.each(hits)('retains %s', (url) => expect(promoMatch(url)?.url).toBe(url));
const base = 'https://cloud.example.com';
it.each([
  'blog',
  'articles',
  'news',
  'tutorial',
  'templates',
  'gallery',
  'community',
  'forum',
  'users',
  '@author',
  'models',
  'datasets',
  'api-reference',
  'customer-stories',
  'compare',
  'fr',
  'ja-jp',
  'es',
  'de',
])('excludes %s', (part) => expect(promoMatch(base + '/' + part + '/free-trial')).toBeNull());
it.each(['huggingface.co', 'discord.com', 'github.com', 'www.verizon.com', 'n8n.io'])('skips the whole %s site', (host) => {
  const site = 'https://' + host;
  expect(promoMatch(site + '/promotion')).toBeNull();
  expect(directorySites([{ id: 'a', name: 'A', site, sources: [], xHandles: [], staffHandles: [] }], [])).toHaveLength(0);
});
it('requires a complete word or compound in the final two path segments', () => {
  for (const slug of [
    'promotional',
    'studentlife',
    'gifted',
    'activity-logical/a/b',
    'special-offering',
    'free',
    'trial',
    'holidayparty',
    'foo?promo=true',
  ])
    expect(promoMatch(base + '/' + slug)).toBeNull();
  for (const slug of [
    'black-fridays',
    'new-year',
    'free-trials',
    'free-credits',
    'activities',
    'benefits',
    'educators',
    'grants',
    'bonuses',
    'ambassadors',
    'sponsorships',
    'oss',
    'campaigns',
  ])
    expect(promoMatch(base + '/' + slug + '/start')).not.toBeNull();
});
it('folds English, Chinese and unprefixed versions across reads', () => {
  const plain = base + '/holiday',
    en = base + '/en-US/holiday/',
    zh = base + '/zh-Hant/holiday';
  expect(promoHistory([plain, en, zh], [], []).pending).toEqual([plain]);
  expect(promoHistory([zh], [en], []).pending).toEqual([]);
  expect(promoHistory([plain], null, []).pending).toEqual([]);
});
const site: PromoSite = { host: 'cloud.example.com', origin: base, platformId: 'vendor', vendor: '云芽', collections: [] };
const xml = (urls: string[], index = false) => {
  const [root, tag] = index ? ['sitemapindex', 'sitemap'] : ['urlset', 'url'];
  return '<' + root + '>' + urls.map((u) => '<' + tag + '><loc>' + u + '</loc></' + tag + '>').join('') + '</' + root + '>';
};
const signal = new AbortController().signal;
it('checks robots before reading the map, follows at most ten children serially and skips blocked URLs', async () => {
  const calls: string[] = [];
  let active = 0;
  const r = await readDirectory(site, signal, async (u) => {
    expect(++active).toBe(1);
    calls.push(u);
    await Promise.resolve();
    active--;
    if (u.endsWith('robots.txt')) return new Response('User-agent: *\nDisallow: /private\nSitemap: ' + base + '/custom.xml');
    if (u.endsWith('custom.xml'))
      return new Response(xml([base + '/private', ...Array.from({ length: 12 }, (_, i) => base + '/' + i + '.xml')], true));
    return new Response(
      xml([base + '/private/promo', base + '/en/bonus', base + '/zh-CN/bonus', 'https://other.example.com/promo']),
    );
  });
  expect(calls).toHaveLength(12);
  expect(calls).not.toContain(base + '/private');
  expect(r.urls).toEqual([base + '/en/bonus']);
});
it('does not fetch a disallowed sitemap or follow a redirect to a forbidden path', async () => {
  for (const disallow of ['/sitemap.xml', '/forbidden']) {
    const calls: string[] = [];
    await expect(
      readDirectory(site, signal, async (u) => {
        calls.push(u);
        if (u.endsWith('robots.txt')) return new Response('User-agent: *\nDisallow: ' + disallow);
        return new Response('', { status: 302, headers: { location: '/forbidden' } });
      }),
    ).rejects.toThrow();
    expect(calls).not.toContain(base + disallow);
  }
});
it('reads collection article anchors when no sitemap exists', async () => {
  const help = 'https://help.example.com';
  const result = await readDirectory(
    { ...site, origin: help, host: 'help.example.com', collections: [help + '/en/collections/1'] },
    signal,
    async (u) =>
      u.endsWith('/1')
        ? new Response('<a href="/en/articles/99999-winter-gift">活动</a><a href="/en/articles/account">账号</a>')
        : new Response(null, { status: 404 }),
  );
  expect(result.urls).toEqual([help + '/en/articles/99999-winter-gift']);
  expect(promoMatch(result.urls[0])?.title).toBe('winter gift');
});
let f: ReturnType<typeof fixture>;
const now = Date.parse('2026-12-28T18:00:00Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  f = fixture();
  f.sqlite.exec("update platforms set status='pending' where id<>'vendor'");
  f.sqlite.prepare("update platforms set site=? where id='vendor'").run(base);
  f.sqlite.prepare('update sources set url=?').run(base + '/docs');
});
afterEach(() => {
  f.sqlite.close();
  vi.useRealTimers();
});
const api = async (path: string, body?: unknown) => {
  const r = await f.call(path.slice(1), body);
  expect(r.status, JSON.stringify(r.body).slice(0, 120)).toBe(200);
  return r.body;
};
const scan = async (request: Parameters<typeof readDirectory>[2], dry = false) => {
  const info = await api('/scout');
  const log = vi.fn();
  await watchPromos(api, info, dry, log, signal, signal, request);
  return JSON.parse(log.mock.calls[0][0]);
};
const listing = (slugs: string[]) => async (url: string) =>
  new Response(url.endsWith('robots.txt') ? 'User-agent: *\nAllow: /' : xml(slugs.map((s) => base + '/' + s)));
const count = () => f.sqlite.prepare("select count(*) n from leads where origin='promo'").get()!.n;
it('baselines only matches, dispatches new pages with the issuer, and drains overflow next day', async () => {
  const initial = ['unrelated', 'en/holiday'];
  expect((await scan(listing(initial))).dispatch.inserted).toBe(0);
  expect(f.sqlite.prepare('select matched from duty_promo_sites').get()!.matched).toBe(
    JSON.stringify([base + '/en/holiday']),
  );
  vi.setSystemTime(now + 86400000);
  const result = await scan(listing(['zh/holiday', 'en/promo-1', 'promo-2', 'promo-3', 'promo-4', 'promo-5']));
  expect(result.dispatch).toEqual({ inserted: 3, deferred: 2 });
  expect(count()).toBe(3);
  expect((await api('/work?kind=lead')).items[0]).toMatchObject({
    sourceUrl: base + '/en/promo-1',
    platformId: 'vendor',
    title: 'Vendor：promo 1',
  });
  const again = vi.fn();
  expect((await scan(again)).dispatch.inserted).toBe(0);
  expect(again).not.toHaveBeenCalled();
  vi.setSystemTime(now + 2 * 86400000);
  expect((await scan(listing(['holiday']))).dispatch).toEqual({ inserted: 2, deferred: 0 });
  expect(count()).toBe(5);
});
it('uses bounded batches for 262 sites and only dispatches 20 a day', async () => {
  for (let i = 1; i < 262; i++)
    f.sqlite
      .prepare("insert into sources(id,platform_id,kind,url,tier) values(?,'vendor','web_list',?,'docs')")
      .run('s' + i, 'https://s' + i + '.example.com');
  let changed = false,
    active = 0,
    peak = 0;
  const read = async (url: string) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return new Response(url.endsWith('robots.txt') ? '' : xml([new URL(url).origin + (changed ? '/new-offer' : '/old')]));
  };
  expect((await scan(read)).promo.read).toBe(262);
  expect(peak).toBeLessThanOrEqual(20);
  changed = true;
  vi.setSystemTime(now + 86400000);
  expect((await scan(read)).dispatch).toEqual({ inserted: 20, deferred: 242 });
  expect((await scan(read)).dispatch.inserted).toBe(0);
  vi.setSystemTime(now + 2 * 86400000);
  expect((await scan(read)).dispatch).toEqual({ inserted: 20, deferred: 222 });
  expect(count()).toBe(40);
});
it('retries failed reads three times daily, isolates failures, counts days, and clears on success', async () => {
  await api('/runs', { runId: 'first' });
  f.sqlite.exec(
    "insert into sources(id,platform_id,kind,url,tier) values('two','vendor','web_list','https://two.example.com','docs')",
  );
  vi.setSystemTime(now - 86400000);
  await scan(listing(['holiday']));
  let broken = true,
    hits = 0;
  const request = async (url: string) => {
    if (url.startsWith(base) && broken) {
      hits++;
      throw Error('timeout');
    }
    return new Response(url.endsWith('robots.txt') ? '' : xml([new URL(url).origin + '/holiday']));
  };
  for (let d = 0; d < 3; d++) {
    vi.setSystemTime(now + d * 86400000);
    const first = await scan(request);
    expect(first.promo).toMatchObject({ read: 1, failed: 1 });
    if (d < 2) for (let i = 0; i < 3; i++) await scan(request);
    expect((await dutyDigest(f.db, new Date()))?.unreadableDirectories).toEqual(d === 2 ? [site.host] : []);
  }
  expect(hits).toBe(7);
  broken = false;
  expect((await scan(request)).promo.read).toBe(1);
  expect((await scan(request)).promo.read).toBe(0);
  expect((await dutyDigest(f.db, new Date()))?.unreadableDirectories).toEqual([]);
});
it('retries peer failures up to three times and stops immediately after success', async () => {
  f.sqlite.exec("insert into sources(id,kind,url,tier) values('one','peer','https://list.example.com','lead')");
  for (let i = 0; i < 4; i++) expect((await api('/scout', { sourceId: 'one' })).claimed).toBe(i < 3);
  expect((await api('/scout')).sources).toHaveLength(0);
  vi.setSystemTime(now + 86400000);
  const { day } = await api('/scout', { sourceId: 'one' });
  await api('/scout', { success: [{ id: 'one', day }] });
  expect((await api('/scout', { sourceId: 'one' })).claimed).toBe(false);
  expect(f.sqlite.prepare('select fails,attempts from duty_scout_reads').get()).toEqual({ fails: 0, attempts: 1 });
});
it('previews vendors missing a source and sitemap without writes', async () => {
  f.sqlite.exec('update sources set enabled=0');
  const dry = await scan(async () => new Response(null, { status: 404 }), true);
  expect(dry.missing).toEqual(['Vendor']);
  expect(f.sqlite.prepare('select count(*) n from duty_promo_sites').get()!.n).toBe(0);
});
it('seeds five OpenAI collections, restricts admin mutations and never grants publication authority', async () => {
  f.sqlite.exec(
    "insert into platforms(id,name,type,status,site) values('openai','OpenAI','lab','approved','https://openai.com')",
  );
  const migration = readFileSync('migrations/0060_promo_watch.sql', 'utf8');
  f.sqlite.exec(migration.slice(migration.indexOf('WITH collections')));
  expect((await api('/scout')).promo.sites.find((s: PromoSite) => s.host === 'help.openai.com').collections).toHaveLength(5);
  const body = { kind: 'help_index', url: 'https://help.example.com/en/collections/a', platformId: 'vendor' };
  expect((await f.call('admin/sources', body, reviewer)).status).toBe(403);
  const created = await f.call('admin/sources', body, admin);
  expect(created.status).toBe(201);
  expect(f.sqlite.prepare('select tier from sources where id=?').get(created.body.id)!.tier).toBe('lead');
  const del = async (id: string) =>
    worker.fetch(
      new Request('https://example.com/api/admin/sources/' + id, {
        method: 'DELETE',
        headers: { authorization: 'Bearer ' + admin },
      }),
      { DB: f.db, ADMIN_TOKEN: admin } as any,
      {} as any,
    );
  expect((await del('vendor-source')).status).toBe(404);
  expect((await del(created.body.id)).status).toBe(200);
});
it('keeps a good baseline when a child map fails and never reports old URLs as new after recovery', async () => {
  await scan(listing(['holiday', 'offer']));
  vi.setSystemTime(now + 86400000);
  const failure = await scan(async (u) => {
    if (u.endsWith('robots.txt')) return new Response('');
    if (u.endsWith('sitemap.xml')) return new Response(xml([base + '/first.xml', base + '/second.xml'], true));
    return u.endsWith('first.xml') ? new Response(xml([base + '/bonus'])) : new Response('', { status: 503 });
  });
  expect(failure.promo.failed).toBe(1);
  expect(count()).toBe(0);
  expect((await scan(listing(['holiday', 'offer', 'bonus']))).dispatch.inserted).toBe(1);
});
it('ignores stale results and unauthorized hosts and does not allow an off-site page into a baseline', async () => {
  const path = '/scout/promo';
  const { day } = (await api('/scout')).promo;
  const claim = { day, hosts: [site.host, 'invalid.example.com'] };
  expect((await api(path, claim)).claimed).toEqual({ [site.host]: 1 });
  await api(path, claim);
  const result = (attempt: number) =>
    api(path, { day, results: [{ host: site.host, attempt, urls: [base + '/offer', 'https://other.example.com/bonus'] }] });
  expect((await result(1)).saved).toBe(0);
  expect((await result(2)).saved).toBe(1);
  expect(f.sqlite.prepare('select matched from duty_promo_sites').get()!.matched).toBe(JSON.stringify([base + '/offer']));
  expect((await api(path, claim)).claimed).toEqual({});
});
it.each([
  'prompt',
  'prompts',
  '3d-prompts',
  'photo-effects',
  'effects',
  'ai-image',
  'ai-video',
  'tools',
  'features',
  'industries',
  'studies',
  'marketplace',
  'careers',
  'jobs',
  'glossary',
  'integrations',
  'alternatives',
])('excludes %s content', (part) => {
  expect(promoMatch(base + '/' + part + '/holiday')).toBeNull();
});
it('keeps events and independent OSS keywords but ignores GPT-OSS models', () => {
  expect(promoMatch(base + '/events/holiday')).not.toBeNull();
  expect(promoMatch(base + '/gpt-oss-120b')).toBeNull();
  expect(promoMatch(base + '/gpt-oss/oss')).not.toBeNull();
});
it('skips missing roots, invalid children and offsite redirects while retaining readable maps', async () => {
  const visited: string[] = [];
  const result = await readDirectory(site, signal, async (u) => {
    visited.push(u);
    if (u.endsWith('robots.txt')) return new Response('Sitemap: ' + base + '/missing.xml\nSitemap: ' + base + '/root.xml');
    if (u.endsWith('missing.xml')) return new Response(null, { status: 404 });
    if (u.endsWith('root.xml'))
      return new Response(
        xml(
          ['missing.xml?2', 'gone.xml', 'docs.xml', 'web.xml', 'live.xml'].map((s) => base + '/' + s),
          true,
        ),
      );
    if (u.endsWith('?2')) return new Response(null, { status: 404 });
    if (u.endsWith('gone.xml')) return new Response(null, { status: 410 });
    if (u.endsWith('docs.xml'))
      return new Response(null, { status: 308, headers: { location: 'https://other.example.com/map' } });
    if (u.endsWith('web.xml')) return new Response('<html>not a sitemap</html>');
    return new Response(xml([base + '/holiday-promo-2026']));
  });
  expect(result.urls).toEqual([base + '/holiday-promo-2026']);
  expect(visited.every((u) => u.startsWith(base))).toBe(true);
});
it.each([403, 503, 'timeout'])('keeps %s fatal after a successful map', async (status) => {
  await expect(
    readDirectory(site, signal, async (u) => {
      if (u.endsWith('robots.txt')) return new Response('Sitemap: ' + base + '/ok.xml\nSitemap: ' + base + '/other.xml');
      if (u.endsWith('ok.xml')) return new Response(xml([base + '/holiday']));
      if (typeof status === 'string') throw Error(status);
      return new Response(null, { status });
    }),
  ).rejects.toThrow();
});
it('shares a ten-request limit across nested indexes and cycles', async () => {
  const calls: string[] = [];
  const result = await readDirectory(site, signal, async (u) => {
    calls.push(u);
    if (u.endsWith('robots.txt')) return new Response('');
    if (u.endsWith('sitemap.xml')) return new Response(xml([base + '/nested.xml'], true));
    if (u.endsWith('nested.xml'))
      return new Response(
        xml([base + '/sitemap.xml', ...Array.from({ length: 14 }, (_, i) => base + '/' + i + '.xml')], true),
      );
    return new Response(xml([base + '/offer']));
  });
  expect(calls).toHaveLength(12);
  expect(result.maps).toBe(9);
});
it('reserves child slots for English, Chinese and neutral maps before regional variants', async () => {
  const calls: string[] = [];
  const slugs = [
    'ar-mena',
    'cs-cz',
    'africa-fr',
    'sitemap-da-dk',
    'blogs',
    'jobs',
    'careers',
    'prompts',
    '3d-prompts',
    'templates',
    'community',
    'en-au',
    'en-gb',
    'en-us',
    'en',
    'zh-cn',
    'common',
  ];
  await readDirectory(site, signal, async (u) => {
    if (u.endsWith('robots.txt')) return new Response('');
    if (u.endsWith('sitemap.xml'))
      return new Response(
        xml(
          slugs.map((s) => base + '/' + s + '.xml'),
          true,
        ),
      );
    calls.push(u.slice(base.length + 1, -4));
    return new Response(xml([base + '/promo']));
  });
  expect(calls).toEqual(['en', 'zh-cn', 'common', 'en-us', 'en-au', 'en-gb']);
});
it('continues after an HTML robots response and reports a homepage move without following it', async () => {
  const dry = await scan(async (u, init) => {
    if (!u.startsWith(base)) throw Error('unexpected');
    if (u.endsWith('robots.txt')) return new Response('<!DOCTYPE html><body>not robots</body>');
    if (init.method === 'HEAD')
      return new Response(null, { status: 301, headers: { location: 'https://new.example.com/?key=private' } });
    return new Response(xml([base + '/oss']));
  }, true);
  expect(dry.redirects).toEqual([base + ' → https://new.example.com']);
  expect(dry.promo.sitemap).toBe(1);
});
it('never re-reports pages after absence, language changes and the 60 day lead window', async () => {
  await scan(listing(['holiday']));
  vi.setSystemTime(now + 86400000);
  await scan(listing(['offer']));
  vi.setSystemTime(now + 2 * 86400000);
  await scan(listing(['unrelated']));
  vi.setSystemTime(now + 90 * 86400000);
  await scan(listing(['en/holiday', 'zh/offer']));
  expect(count()).toBe(1);
  expect(JSON.parse(String(f.sqlite.prepare('select matched from duty_promo_sites').get()!.matched))).toHaveLength(2);
});
it('stops dispatch including pending overflow once historical matches exceed 60, still records new matches', async () => {
  const slugs = Array.from({ length: 60 }, (_, i) => 'promo-' + i);
  await scan(listing(slugs.slice(0, 55)));
  vi.setSystemTime(now + 86400000);
  expect((await scan(listing(slugs))).dispatch).toEqual({ inserted: 3, deferred: 2 });
  vi.setSystemTime(now + 2 * 86400000);
  expect((await scan(listing(['bonus']))).dispatch).toEqual({ inserted: 0, deferred: 0 });
  expect((await scan(listing([]), true)).contentSites).toEqual([{ host: site.host, count: 61 }]);
  expect(count()).toBe(3);
});
it('reports never-readable sites only in previews', async () => {
  await api('/runs', { runId: 'run' });
  const fail = async () => new Response(null, { status: 404 });
  for (let i = 0; i < 3; i++) {
    vi.setSystemTime(now + i * 86400000);
    await scan(fail);
  }
  expect((await dutyDigest(f.db, new Date()))?.unreadableDirectories).toEqual([]);
  expect((await scan(fail, true)).neverRead).toContain(site.host);
});
