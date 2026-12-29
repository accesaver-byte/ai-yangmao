import { gunzipSync } from 'node:zlib';
import { decodeXML } from 'entities';
import { parseHTML } from 'linkedom';
import robotsParser from 'robots-parser';
import {
  contentLimit,
  promoHistory,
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
// Filter the map itself before spending one of the ten child requests.
function mapRank(url: URL) {
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).toLowerCase().replace(/_/g, '-');
  } catch {
    return -1;
  }
  if (
    /(?:^|[\/.-])(?:blogs?|careers?|jobs?|recruitment|prompts?|templates?|community|communities|forums?|招聘|博客|提示词|模板|社区)(?=$|[\/.-])/.test(
      path,
    )
  )
    return -1;
  let rank = 0;
  for (const slug of path.replace(/(?:sitemap|index)(?:s)?/g, '/').split(/[/.]/)) {
    const part = slug.replace(/^-+|-?\d+$|-+$/g, '');
    if (!part || part === 'ai' || part === 'xml' || part === 'gz') continue;
    if (/^(?:zh|cn)(?:-|$)/.test(part) || part === 'en') continue;
    if (part === 'en-us') rank = Math.max(rank, 1);
    else if (/^en-/.test(part)) rank = 2;
    else if (/^[a-z]{2}(?:-[a-z]{2,5})?$/.test(part) || /^(?:africa|asia|europe|mena|latam|global)-[a-z]{2}$/.test(part))
      return -1;
  }
  return rank;
}
export async function readDirectory(
  site: PromoSite,
  outer: AbortSignal,
  request: Fetch = fetch,
  moved?: (target: string) => void,
) {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(10000)]);
  let origin = site.origin;
  let robots: ReturnType<typeof robotsParser> | undefined;
  const allowed = (url: URL) => siteHost(url) === site.host && (!robots || robots.isAllowed(url.href, agent) === true);
  async function get(address: string, limit = maxBody, head = false) {
    for (let redirect = 0; redirect <= 3; redirect++) {
      signal.throwIfAborted();
      const url = siteUrl(address);
      if (!url || !allowed(url)) return '';
      const r = await request(url.href, {
        signal,
        redirect: 'manual',
        method: head ? 'HEAD' : 'GET',
        headers: { 'User-Agent': agent + '/1.0 (+https://ai-yangmao.com)' },
      });
      if (!r.ok) {
        await r.body?.cancel();
        if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.has('location')) {
          const target = new URL(r.headers.get('location')!, url);
          if (siteHost(target) !== site.host) {
            if ((head || !robots) && /^https?:$/.test(target.protocol)) moved?.(target.origin);
            if (!robots) throw Error('moved');
            return '';
          }
          address = target.href;
          continue;
        }
        if (r.status === 404 || r.status === 410) return '';
        throw Error('http');
      }
      if (head) {
        await r.body?.cancel();
        return '';
      }
      if (!robots) origin = url.origin;
      return body(r, limit);
    }
    throw Error('redirect');
  }
  const rules = await get(origin + '/robots.txt', 1024 * 1024);
  robots = robotsParser(origin + '/robots.txt', /^\s*</.test(rules) ? '' : rules);
  if (moved && allowed(new URL(origin))) {
    // Only the dry run probes the registered origin. Never fetch a new host on a redirect.
    try {
      await get(origin, 0, true);
    } catch {
      signal.throwIfAborted();
    }
  }
  const matches = new Map<string, string>();
  let count = 0;
  function add(address: string) {
    count++;
    const hit = promoMatch(address, site.host);
    if (hit && allowed(new URL(hit.url)) && !matches.has(hit.key)) matches.set(hit.key, hit.url);
  }
  const roots = new Set<string>();
  for (const address of robots.getSitemaps()) {
    if (!URL.canParse(address, origin)) continue;
    const url = siteUrl(new URL(address, origin).href);
    if (url && siteHost(url) === site.host) roots.add(url.href);
  }
  if (!roots.size) roots.add(origin + '/sitemap.xml');
  const queued = new Set(roots);
  const children: string[][] = [[], [], []];
  let maps = 0;
  async function readMap(url: string) {
    const xml = await get(url);
    const index = /<(?:[\w-]+:)?sitemapindex\b/i.test(xml);
    if (!index && !/<(?:[\w-]+:)?urlset\b/i.test(xml)) return;
    if (!new RegExp('</(?:[\\w-]+:)?' + (index ? 'sitemapindex' : 'urlset') + '>', 'i').test(xml)) return;
    let found = 0;
    for (const m of xml.matchAll(loc)) {
      if (!(found++ % 1000)) signal.throwIfAborted();
      const address = decodeXML(m[1].trim());
      if (!index) {
        add(address);
        continue;
      }
      const sub = siteUrl(address);
      if (!sub || !allowed(sub) || queued.has(sub.href)) continue;
      queued.add(sub.href);
      const rank = mapRank(sub);
      if (rank >= 0) children[rank].push(sub.href);
    }
    if (!index && found) maps++;
  }
  // Nested indexes enqueue children into the same bounded, cycle-safe worklist.
  for (const root of roots) await readMap(root);
  for (let n = 0; n < 10; n++) {
    const url = children.find((list) => list.length)?.shift();
    if (!url) break;
    await readMap(url);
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
type Info = { platforms: DutyPlatform[]; promo: PromoDirectory };
export async function watchPromos(
  api: ReturnType<typeof dutyApi>,
  info: Info,
  dry: boolean,
  log: (line: string) => void,
  signal: AbortSignal,
  reads: AbortSignal,
  request: Fetch = fetch,
) {
  const directory = info.promo;
  const redirects = new Map<string, string>();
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
        results.set(
          site.host,
          await readDirectory(site, reads, request, dry ? (target) => redirects.set(site.origin, target) : undefined),
        );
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
    const neverRead = directory.sites
      .filter((s) => !results.has(s.host) && !state.get(s.host)?.initialized)
      .map((s) => s.host);
    const contentSites = directory.sites.flatMap((s) => {
      const count = promoHistory(results.get(s.host)?.urls ?? [], state.get(s.host)?.matched ?? null, []).urls.length;
      return count > contentLimit ? [{ host: s.host, count }] : [];
    });
    log(
      JSON.stringify({
        promo: stats,
        examples: rows.flatMap((r) => r.urls).slice(0, 20),
        missing,
        neverRead,
        contentSites,
        redirects: [...redirects].map(([from, to]) => from + ' → ' + to),
      }),
    );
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
