import { z } from 'zod';
import { contentLimit, directorySites, promoHistory, promoMatch, type PromoSite, type PromoState } from '../../shared/promo';
import { zonedTime } from '../../shared/lifecycle';
import { eventKey, type ScoutLead } from '../../shared/scout';
import { vendors } from './work';
import { receiveLeads } from './receive-leads';

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/New_York' });
export async function promoSites(db: D1Database, platforms: Awaited<ReturnType<typeof vendors>>) {
  const sources = (
    await db
      .prepare(
        `select platform_id platformId,kind,tier,url,fail_streak fails from sources where enabled=1
   and platform_id is not null and kind not in ('peer','reset_peer')`,
      )
      .all<{ platformId: string; kind: string; tier: string; url: string; fails: number }>()
  ).results;
  const sites = directorySites(
    platforms.map((p) => ({ ...p, sources: sources.filter((s) => s.platformId === p.id && s.kind !== 'help_index') })),
    sources.filter((s) => s.kind === 'help_index'),
  );
  const covered = [
    ...new Set(
      sources
        .filter((s) => s.kind !== 'help_index' && s.tier !== 'lead' && s.fails < 3 && URL.canParse(s.url))
        .map((s) => s.platformId),
    ),
  ];
  return { sites, covered };
}
export async function promoInfo(db: D1Database, platforms: Awaited<ReturnType<typeof vendors>>) {
  const { sites, covered } = await promoSites(db, platforms);
  const state = (
    await db
      .prepare('select host,day,attempts,fails,matched,matched is not null initialized from duty_promo_sites')
      .all<Omit<PromoState, 'matched'> & { matched: string | null }>()
  ).results;
  return {
    sites,
    covered,
    day: today(),
    state: state.map((s) => ({ ...s, matched: s.matched ? JSON.parse(s.matched) : null })),
  };
}
const payload = z.union([
  z.object({ day: z.iso.date(), hosts: z.array(z.string()).max(2000) }),
  z.object({
    day: z.iso.date(),
    results: z
      .array(z.object({ host: z.string(), attempt: z.int().min(1).max(3), urls: z.array(z.string().max(2048)) }))
      .max(50),
  }),
  z.object({ dispatch: z.literal(true) }),
]);
export async function updatePromos(db: D1Database, raw: unknown) {
  const input = payload.parse(raw);
  const { sites } = await promoSites(db, await vendors(db));
  const allowed = new Map(sites.map((s) => [s.host, s]));
  if ('dispatch' in input) return dispatch(db, allowed);
  if (input.day !== today()) return { claimed: {}, saved: 0 };
  if ('hosts' in input) {
    const hosts = [...new Set(input.hosts.filter((h) => allowed.has(h)))];
    const rows = await db
      .prepare(
        `insert into duty_promo_sites(host,day,attempts,fails)
     select value,?,1,1 from json_each(?) where true
     on conflict(host) do update set day=excluded.day,
     attempts=case when day=excluded.day then attempts+1 else 1 end,
     fails=case when day=excluded.day then fails when day=date(excluded.day,'-1 day') then fails+1 else 1 end
     where day<excluded.day or (day=excluded.day and attempts<3 and fails>0)
     returning host,attempts`,
      )
      .bind(input.day, JSON.stringify(hosts))
      .all<{ host: string; attempts: number }>();
    return { claimed: Object.fromEntries(rows.results.map((s) => [s.host, s.attempts])) };
  }
  const previous = await db
    .prepare('select * from duty_promo_sites where day=? and host in (select value from json_each(?))')
    .bind(input.day, JSON.stringify(input.results.map((r) => r.host)))
    .all<{ host: string; matched: string | null; pending: string; attempts: number; fails: number }>();
  const updates = [];
  for (const r of input.results) {
    const old = previous.results.find((s) => s.host === r.host);
    if (!allowed.has(r.host) || !old?.fails || old.attempts !== r.attempt) continue;
    const matches = new Map<string, string>();
    for (const url of r.urls) {
      const hit = promoMatch(url, r.host);
      if (hit) matches.set(hit.key, hit.url);
    }
    const urls = [...matches.values()];
    updates.push({
      host: r.host,
      attempt: r.attempt,
      ...promoHistory(urls, old.matched === null ? null : JSON.parse(old.matched), JSON.parse(old.pending)),
    });
  }
  // Publish a complete baseline and its unsent delta together. A stale retry cannot replace a newer read.
  const result = await db
    .prepare(
      `update duty_promo_sites set matched=json_extract(j.value,'$.urls'),
    pending=json_extract(j.value,'$.pending'),fails=0 from json_each(?) j
    where host=json_extract(j.value,'$.host') and attempts=json_extract(j.value,'$.attempt') and day=? and fails>0`,
    )
    .bind(JSON.stringify(updates), input.day)
    .run();
  return { saved: result.meta.changes };
}

async function dispatch(db: D1Database, sites: Map<string, PromoSite>) {
  const since = zonedTime(today(), '00:00', 'America/New_York').toISOString();
  const sent = (
    await db
      .prepare(
        `select json_extract(raw,'$.sourceId') host,count(*) n from leads
   where origin='promo' and created_at>=? group by 1`,
      )
      .bind(since)
      .all<{ host: string; n: number }>()
  ).results;
  const count = sent.reduce((n, s) => n + s.n, 0);
  const seen = new Set(
    (
      await db
        .prepare(
          `select json_extract(raw,'$.url') url from leads where origin in ('peer','promo')
   and created_at>=? and json_extract(raw,'$.end') is null`,
        )
        .bind(new Date(Date.now() - 60 * 86400000).toISOString())
        .all<{ url: string }>()
    ).results.map((r) => eventKey({ url: r.url, end: null })),
  );
  const rows = (
    await db
      .prepare(
        "select host,pending from duty_promo_sites where pending<>'[]' and json_array_length(matched)<=? order by rowid",
      )
      .bind(contentLimit)
      .all<{ host: string; pending: string }>()
  ).results;
  const leads: ScoutLead[] = [];
  let deferred = 0;
  const cleanup = [];
  for (const row of rows) {
    const site = sites.get(row.host);
    if (!site) continue;
    let used = sent.find((s) => s.host === row.host)?.n ?? 0;
    const remaining = [];
    for (const url of JSON.parse(row.pending) as string[]) {
      const hit = promoMatch(url, site.host);
      if (!hit || seen.has(eventKey({ url, end: null }))) continue;
      if (used >= 3 || count + leads.length >= 20) {
        remaining.push(url);
        deferred++;
        continue;
      }
      leads.push({
        origin: 'promo',
        vendor: site.vendor,
        platformId: site.platformId,
        sourceId: site.host,
        title: hit.title,
        url,
        start: null,
        end: null,
        update: false,
      });
      used++;
    }
    cleanup.push({ ...row, remaining });
  }
  // A retry after an interrupted cleanup recognizes the delivered leads via the normal 60-day check.
  const result = await receiveLeads(db, { leads }, { since, count });
  if (result.inserted === leads.length && cleanup.length)
    await db
      .prepare(
        `update duty_promo_sites set pending=json_extract(j.value,'$.remaining')
   from json_each(?) j where host=json_extract(j.value,'$.host') and pending=json_extract(j.value,'$.pending')`,
      )
      .bind(JSON.stringify(cleanup))
      .run();
  return { ...result, deferred };
}
