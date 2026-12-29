import { z } from 'zod';
import { claimEndAt, type OfferTiming } from '../../shared/lifecycle';
import { eventKey, scoutLead } from '../../shared/scout';
import { vendors } from './work';

const day = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/New_York' });
const recent = "origin in ('peer','promo') and created_at>=?";
const since = () => new Date(Date.now() - 60 * 86400000).toISOString();
export async function scoutInfo(db: D1Database) {
  const sources = (
    await db
      .prepare(
        `select kind,id,url,config from sources s where kind='peer' and enabled=1
    and not exists(select 1 from duty_scout_reads where source_id=s.id and day=?) order by coalesce((select day from duty_scout_reads where source_id=s.id),''),id`,
      )
      .bind(day())
      .all<{ kind: 'peer'; id: string; url: string; config: string }>()
  ).results;
  const current = (
    await db
      .prepare(
        `select json_extract(o.evidence,'$.url') url,p.url watch,o.claim_end claimEnd,
    o.source_tz sourceTz,o.type,o.end_kind endKind from offers o left join offer_passages p on p.offer_id=o.id
    where review_state='approved' and withdrawn_at is null`,
      )
      .all<OfferTiming & { url: string; watch: string | null }>()
  ).results;
  const seen = (
    await db
      .prepare(`select json_extract(raw,'$.url') url,json_extract(raw,'$.end') as "end" from leads where ${recent}`)
      .bind(since())
      .all<{ url: string; end: string | null }>()
  ).results;
  const pending = (
    await db
      .prepare(
        "select item from duty_scout_queue q where exists(select 1 from sources where id=json_extract(q.item,'$.sourceId') and enabled=1) order by q.rowid",
      )
      .all<{ item: string }>()
  ).results;
  return {
    sources,
    platforms: await vendors(db),
    seen: seen.map(eventKey),
    pending: pending.map((r) => JSON.parse(r.item)),
    active: current
      .filter((o) => +(claimEndAt(o) ?? Infinity) >= Date.now())
      .flatMap((o) => [o.url, o.watch].flatMap((url) => (url ? [{ url, end: o.claimEnd }] : []))),
  };
}
export async function updateScout(db: D1Database, raw: unknown) {
  const input = z
    .union([
      z.object({ prune: z.literal(true) }),
      z.object({ success: z.array(z.object({ id: z.string(), day: z.iso.date() })) }),
      z.object({ sourceId: z.string() }),
    ])
    .parse(raw);
  const today = day();
  if ('prune' in input) {
    await db
      .prepare(
        `delete from duty_scout_queue where json_extract(item,'$.end') < ?
      or exists(select 1 from leads where ${recent}
        and rtrim(json_extract(raw,'$.url'),'/')=rtrim(json_extract(item,'$.url'),'/')
        and json_extract(raw,'$.end') is json_extract(item,'$.end'))`,
      )
      .bind(today, since())
      .run();
    return { ok: true };
  }
  if ('success' in input) {
    await db
      .prepare(
        `update duty_scout_reads set fails=0 where (source_id,day) in
      (select json_extract(value,'$.id'),json_extract(value,'$.day') from json_each(?))`,
      )
      .bind(JSON.stringify(input.success))
      .run();
    return { ok: true };
  }
  // A claimed read counts as failed until parsing succeeds, including a killed scout.
  const r = await db
    .prepare(
      `insert into duty_scout_reads(source_id,day,fails) select id,?,1 from sources where kind='peer' and enabled=1 and id=?
    on conflict(source_id) do update set day=excluded.day,
      fails=case when day=date(excluded.day,'-1 day') then fails+1 else 1 end where day<excluded.day`,
    )
    .bind(today, input.sourceId)
    .run();
  return { claimed: !!r.meta.changes, day: today };
}
export async function receiveLeads(db: D1Database, raw: unknown) {
  const { leads, defer } = z.object({ leads: z.array(scoutLead).max(100), defer: z.boolean().default(false) }).parse(raw);
  const rows = Array.from(new Map(leads.map((l) => [eventKey(l), l])).entries(), ([event, l]) => {
    const { url, start, end, sourceId } = l;
    // Keep legacy URL uniqueness and url_key untouched. The fragment is private to storage.
    const id = crypto.randomUUID();
    return {
      event,
      item: l,
      origin: l.origin,
      url: url + '#duty-' + id,
      title: l.vendor + '：' + l.title,
      raw: JSON.stringify({ url, start, end, sourceId }),
      resolution: JSON.stringify({
        status: 'manual',
        jobId: id,
        attempts: 0,
        inconclusive: 0,
        checkedAt: new Date().toISOString(),
        nextAttemptAt: null,
        reason: l.update ? '可能有更新' : '值班编辑核对',
        queries: [],
        candidates: [],
        offerIds: [],
      }),
    };
  });
  if (defer) {
    await db
      .prepare(
        "insert or ignore into duty_scout_queue(event,item) select json_extract(value,'$.event'),json_extract(value,'$.item') from json_each(?)",
      )
      .bind(JSON.stringify(rows.map(({ event, item }) => ({ event, item }))))
      .run();
    return { inserted: 0 };
  }
  const [result] = await db.batch([
    db
      .prepare(
        `insert into leads(origin,url,title,raw,status,resolution,created_at)
      select json_extract(j.value,'$.origin'),json_extract(j.value,'$.url'),json_extract(j.value,'$.title'),
      json_extract(j.value,'$.raw'),'reviewing',json_extract(j.value,'$.resolution'),?
      from json_each(?) j where not exists(select 1 from leads where ${recent}
      and rtrim(json_extract(raw,'$.url'),'/')=rtrim(json_extract(j.value,'$.item.url'),'/')
      and json_extract(raw,'$.end') is json_extract(j.value,'$.item.end'))`,
      )
      .bind(new Date().toISOString(), JSON.stringify(rows), since()),
    db
      .prepare('delete from duty_scout_queue where event in (select value from json_each(?))')
      .bind(JSON.stringify(rows.map((r) => r.event))),
  ]);
  return { inserted: result.meta.changes };
}
