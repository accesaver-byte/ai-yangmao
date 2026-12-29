import { gunzipSync } from 'node:zlib';
import { decodeXML } from 'entities';
import { parseHTML } from 'linkedom';
import robotsParser from 'robots-parser';
import {
  directorySites,
  promoMatch,
  siteHost,
  siteUrl,
  type PromoDirectory,
  type PromoSite,
  type PromoState,
} from '../../src/shared/promo';
import type { DutyPlatform } from '../../src/shared/duty';
import type { dutyApi } from './api';

const agent = 'YangmaoScout';
const maxBody = 52_428_800;
const seedCollections = [
  '3943089-account-login-and-billing',
  '3742473-chatgpt',
  '7835004-chatgpt-business',
  '14937394-codex',
  '3675931-api',
].map((slug) => ({ platformId: 'openai', url: 'https://help.openai.com/en/collections/' + slug }));

async function body(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('size');
  }
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const r = await reader.read();
    if (r.done) break;
    size += r.value.length;
    if (size > limit) {
      await reader.cancel();
      throw Error('size');
    }
    chunks.push(r.value);
  }
  const bytes = Buffer.concat(chunks);
  return (bytes[0] === 31 && bytes[1] === 139 ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes).toString('utf8');
}
const loc = /<(?:[\w-]+:)?loc\b[^>]*>\s*(?:<!\[CDATA\[)?([^<]+?)\s*(?:\]\]>)?<\/(?:[\w-]+:)?loc>/gi;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export async function readDirectory(site: PromoSite, outer: AbortSignal, request: Fetch = fetch) {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(10000)]);
  let origin = site.origin;
  let robots: ReturnType<typeof robotsParser> | undefined;
  const allowed = (url: URL) => siteHost(url) === site.host && (!robots || robots.isAllowed(url.href, agent) === true);
  async function get(address: string, limit = maxBody) {
    for (let redirect = 0; redirect <= 3; redirect++) {
      signal.throwIfAborted();
      const url = siteUrl(address);
      if (!url || !allowed(url)) throw Error('blocked');
      const r = await request(url.href, {
        signal,
        redirect: 'manual',
        headers: { 'User-Agent': agent + '/1.0 (+https://ai-yangmao.com)' },
      });
      if (!r.ok) {
        await r.body?.cancel();
        if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.has('location')) {
          address = new URL(r.headers.get('location')!, url).href;
          continue;
        }
        if (r.status === 404 || r.status === 410) return '';
        throw Error('http');
      }
      if (!robots) origin = url.origin;
      return body(r, limit);
    }
    throw Error('redirect');
  }
  const rules = await get(origin + '/robots.txt', 1024 * 1024);
  if (/^\s*<(?:!doctype|html)/i.test(rules)) throw Error('robots');
  robots = robotsParser(origin + '/robots.txt', rules);
  const matches = new Map<string, string>();
  let count = 0;
  function add(address: string) {
    count++;
    const hit = promoMatch(address, site.host);
    if (hit && allowed(new URL(hit.url)) && !matches.has(hit.key)) matches.set(hit.key, hit.url);
  }
  const roots = robots
    .getSitemaps()
    .map((s) => new URL(s, origin).href)
    .filter((s) => siteUrl(s) && siteHost(new URL(s)) === site.host);
  if (!roots.length) roots.push(origin + '/sitemap.xml');
  let maps = 0,
    children = 0;
  async function readMap(url: string, child = false) {
    const xml = await get(url);
    const index = /<(?:[\w-]+:)?sitemapindex\b/i.test(xml);
    if (!index && !/<(?:[\w-]+:)?urlset\b/i.test(xml)) return false;
    if (!new RegExp('</(?:[\\w-]+:)?' + (index ? 'sitemapindex' : 'urlset') + '>', 'i').test(xml)) throw Error('invalid');
    if (index && child) throw Error('nested');
    let found = 0;
    for (const m of xml.matchAll(loc)) {
      if (!(found++ % 1000)) signal.throwIfAborted();
      const address = decodeXML(m[1].trim());
      if (index) {
        if (children === 6) break;
        const sub = siteUrl(address);
        if (!sub || !allowed(sub)) continue;
        children++;
        if (!(await readMap(sub.href, true))) throw Error('child');
      } else add(address);
    }
    if (!found || (index && !children)) throw Error('empty');
    if (!index) maps++;
    return true;
  }
  for (const root of [...new Set(roots)].slice(0, 6)) {
    try {
      if (!(await readMap(root))) throw Error('missing map');
    } catch (e) {
      if (children || maps || !site.collections.length) throw e;
      break;
    }
  }
  let links = 0;
  if (!maps) {
    if (!site.collections.length) throw Error('missing');
    for (const page of site.collections) {
      const html = await get(page, 5 * 1024 * 1024);
      const { document } = parseHTML(html);
      let articles = 0;
      for (const a of document.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href')!;
        if (!URL.canParse(href, page)) continue;
        const u = new URL(href, page);
        if (siteHost(u) !== site.host || !/(?:^|\/)articles?\//i.test(u.pathname)) continue;
        add(u.href);
        articles++;
      }
      if (!articles) throw Error('collection');
      links += articles;
    }
  }
  signal.throwIfAborted();
  return { host: site.host, urls: [...matches.values()], count, maps, links };
}
type Info = { platforms: DutyPlatform[]; promo?: PromoDirectory };
export async function watchPromos(
  api: ReturnType<typeof dutyApi>,
  info: Info,
  dry: boolean,
  log: (line: string) => void,
  signal: AbortSignal,
  reads: AbortSignal,
  request: Fetch = fetch,
) {
  // The pre-migration Worker only has the approved vendor directory. Never write to that version.
  if (!info.promo && !dry) throw Error('migration');
  const directory = info.promo ?? {
    sites: directorySites(info.platforms, seedCollections),
    state: [],
    day: '',
    covered: info.platforms
      .filter((p) => p.sources.some((s) => ['site', 'docs', 'official'].includes(s.tier) && siteUrl(s.url)))
      .map((p) => p.id),
  };
  const state = new Map<string, PromoState>(directory.state.map((s) => [s.host, s]));
  let sites = directory.sites.filter((site) => {
    const r = state.get(site.host);
    return !r || r.day !== directory.day || (r.fails > 0 && r.attempts < 3);
  });
  const total = sites.length;
  let claimed: Record<string, number> = {};
  if (!dry && sites.length) {
    claimed = (
      await api<{ claimed: Record<string, number> }>(
        '/scout/promo',
        { hosts: sites.map((s) => s.host), day: directory.day },
        signal,
      )
    ).claimed;
    sites = sites.filter((s) => claimed[s.host]);
  }
  type Result = Awaited<ReturnType<typeof readDirectory>>;
  const results = new Map<string, Result>();
  let next = 0,
    failed = 0;
  async function worker() {
    while (next < sites.length && !reads.aborted) {
      const site = sites[next++];
      try {
        results.set(site.host, await readDirectory(site, reads, request));
      } catch {
        failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: 19 }, worker));
  const rows = sites.flatMap((s) => results.get(s.host) ?? []);
  const successes = new Set(
    directory.sites.filter((s) => results.has(s.host) || state.get(s.host)?.initialized).map((s) => s.platformId),
  );
  const covered = new Set(directory.covered);
  const missing = info.platforms.filter((p) => !covered.has(p.id) && !successes.has(p.id)).map((p) => p.name);
  const stats = {
    sites: directory.sites.length,
    due: total,
    read: rows.length,
    failed,
    skipped: sites.length - next,
    sitemap: rows.filter((r) => r.maps).length,
    help: rows.filter((r) => r.links).length,
    urls: rows.reduce((n, r) => n + r.count, 0),
    matches: rows.reduce((n, r) => n + r.urls.length, 0),
    missing: missing.length,
  };
  if (dry) {
    log(JSON.stringify({ promo: stats, examples: rows.flatMap((r) => r.urls).slice(0, 20), missing }));
    return;
  }
  let batch: { host: string; attempt: number; urls: string[] }[] = [],
    size = 0;
  async function save() {
    if (batch.length) await api('/scout/promo', { day: directory.day, results: batch }, signal);
    batch = [];
    size = 0;
  }
  for (const row of rows) {
    const bytes = Buffer.byteLength(JSON.stringify(row.urls));
    if (batch.length >= 50 || size + bytes > 900000) await save();
    batch.push({ host: row.host, attempt: claimed[row.host], urls: row.urls });
    size += bytes;
  }
  await save();
  const dispatch = await api('/scout/promo', { dispatch: true }, signal);
  log(JSON.stringify({ promo: stats, dispatch }));
}
