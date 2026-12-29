import { and, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { offers, platforms } from '../../db/schema';
import { claimDeadline, isClaimable, liveStatus } from '../../shared/lifecycle';
import { offerUrl, SITE } from '../../shared/public-links';
import { canonicalOffers } from '../identity/canonical';
import { snapshotActive, snapshotResponse } from '../public-snapshot';
import { quotaCircuitOpen } from '../quota-circuit';
import type { Env } from '../index';

type Offer = typeof offers.$inferSelect;
type Platform = { id: string; name: string };
type Catalog = ReturnType<typeof project>;
// Preserve RSS's order and 100-row window before filtering on platform or current availability.
function project(raw: Offer[], vendors: Platform[]) {
  const names = new Map(vendors.map((p) => [p.id, p.name]));
  return raw
    .slice()
    .sort((a, b) => (a.discoveredAt === b.discoveredAt ? 0 : a.discoveredAt > b.discoveredAt ? -1 : 1))
    .flatMap((o, i) =>
      !names.has(o.platformId) || o.withdrawnAt
        ? []
        : [
            {
              id: o.id,
              title: o.title,
              platformId: o.platformId,
              vendor: names.get(o.platformId)!,
              type: o.type,
              tags: o.tags,
              valueText: o.valueText,
              url: o.evidence.url,
              discoveredAt: o.discoveredAt,
              updatedAt: o.updatedAt,
              claimStart: o.claimStart,
              claimEnd: o.claimEnd,
              endKind: o.endKind,
              sourceTz: o.sourceTz,
              lastVerifiedAt: o.lastVerifiedAt,
              reviewState: o.reviewState,
              rss: i < 100,
            },
          ],
    );
}
const cacheKey = () => new Request(SITE + '/api/offers?__feed_projection=1');
const hot = new WeakMap<D1Database, { expires: number; data: Promise<Catalog> }>();
const edge = () => (typeof caches === 'undefined' ? undefined : (caches as CacheStorage & { default: Cache }).default);
const key = (env: Env) => env.AGENT_READ_KEY ?? env.DB;
export function warmFeeds(env: Env, rows: Offer[], vendors: Platform[]) {
  const data = project(rows, vendors);
  hot.set(key(env), { expires: Date.now() + 60000, data: Promise.resolve(data) });
  return edge()
    ?.put(cacheKey(), Response.json(data, { headers: { 'Cache-Control': 'public, max-age=300' } }))
    .catch(() => {});
}
async function catalog(env: Env) {
  if (snapshotActive(env.D1_PUBLIC_SNAPSHOT_UNTIL) || quotaCircuitOpen()) {
    const read = async (path: string) => {
      const r = await snapshotResponse(new Request(SITE + path), env.ASSETS);
      if (!r?.ok) throw Error('snapshot');
      return r.json() as Promise<{ offers: Offer[]; platforms: Platform[] }>;
    };
    return project((await read('/api/offers?view=all')).offers, (await read('/api/platforms')).platforms);
  }
  const dbKey = key(env),
    cached = hot.get(dbKey);
  if (cached && cached.expires > Date.now()) return cached.data;
  const data = (async () => {
    const hit = await edge()
      ?.match(cacheKey())
      .catch(() => null);
    if (hit) return hit.json() as Promise<Catalog>;
    const db = drizzle(env.DB);
    const vendors = await db
      .select({ id: platforms.id, name: platforms.name })
      .from(platforms)
      .where(eq(platforms.status, 'approved'));
    const rows = await db
      .select()
      .from(offers)
      .where(and(eq(offers.reviewState, 'approved'), canonicalOffers))
      .orderBy(desc(offers.discoveredAt));
    const list = project(rows, vendors);
    await edge()
      ?.put(cacheKey(), Response.json(list, { headers: { 'Cache-Control': 'public, max-age=300' } }))
      .catch(() => {});
    return list;
  })();
  hot.set(dbKey, { data, expires: Date.now() + 60000 });
  try {
    return await data;
  } catch (e) {
    hot.delete(dbKey);
    throw e;
  }
}
export async function feedOffers(env: Env, params: URLSearchParams, now: Date, rss: boolean) {
  const rows = await catalog(env);
  const requested = new Set(
    params
      .getAll('vendors')
      .flatMap((v) => v.split(','))
      .map((s) => s.trim())
      .filter(Boolean)
      .sort(),
  );
  const reset = rss && params.get('tag') === 'reset';
  const filtered = rows.filter((o) => {
    if (rss && !o.rss && !requested.size && !reset) return false;
    if (requested.size && !requested.has(o.platformId)) return false;
    if (reset && !o.tags?.includes('reset')) return false;
    const status = liveStatus(o, now);
    return isClaimable(status) || (!rss && (status === 'open' || o.tags?.includes('reset')));
  });
  return rss ? filtered.slice(0, 100) : filtered;
}
const text = (s: string) =>
  s
    .replace(/\\/g, '\\\\')
    .replace(/\r\n?|\n/g, '\\n')
    .replace(/[,;]/g, (c) => '\\' + c);
const compact = (date: Date) =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
const utf8 = new TextEncoder();
function fold(line: string) {
  let bytes = 0,
    result = '';
  for (const char of line) {
    const size = utf8.encode(char).length;
    if (bytes + size > 75) {
      result += '\r\n ';
      bytes = 1;
    }
    result += char;
    bytes += size;
  }
  return result;
}
export function calendar(rows: Catalog, now: Date) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//AI Yangmao//Alerts//ZH',
    'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:AI 羊毛牧场',
  ];
  for (const o of rows) {
    function add(day: string, kind: 'reset' | 'ending') {
      const stamp = new Date(o.updatedAt || o.discoveredAt);
      const start = new Date(day + 'T00:00:00Z');
      if (!Number.isFinite(+start)) return;
      lines.push(
        'BEGIN:VEVENT',
        'UID:' + kind + '-' + encodeURIComponent(o.id) + '@ai-yangmao.com',
        'DTSTAMP:' + compact(stamp),
        'LAST-MODIFIED:' + compact(stamp),
        'SEQUENCE:' + Math.floor(+stamp / 1000),
        'DTSTART;VALUE=DATE:' + compact(start).slice(0, 8),
        'DTEND;VALUE=DATE:' + compact(new Date(+start + 86400000)).slice(0, 8),
        'SUMMARY:' + text((kind === 'ending' ? '截止' : '额度重置') + '｜' + o.vendor + '｜' + o.title),
        'URL:' + offerUrl(o.id),
        'TRANSP:TRANSPARENT',
      );
      if (kind === 'ending')
        lines.push('BEGIN:VALARM', 'TRIGGER:-P1D', 'ACTION:DISPLAY', 'DESCRIPTION:羊毛明天截止', 'END:VALARM');
      lines.push('END:VEVENT');
    }
    const end = claimDeadline(o);
    const status = liveStatus(o, now);
    if (end && (isClaimable(status) || status === 'open')) add(end, 'ending');
    if (o.tags?.includes('reset'))
      add(o.claimStart || new Date(o.discoveredAt).toLocaleDateString('sv-SE', { timeZone: o.sourceTz }), 'reset');
  }
  return [...lines, 'END:VCALENDAR'].map(fold).join('\r\n') + '\r\n';
}
