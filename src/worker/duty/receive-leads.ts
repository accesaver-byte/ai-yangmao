import { z } from 'zod';
import { eventKey, scoutLead } from '../../shared/scout';
export const recent = "origin in ('peer','promo') and created_at>=?";
export const since = () => new Date(Date.now() - 60 * 86400000).toISOString();
export async function receiveLeads(db: D1Database, raw: unknown, budget?: { since: string; count: number }) {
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
      raw: JSON.stringify({ url, start, end, sourceId, platformId: l.origin === 'promo' ? l.platformId : undefined }),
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
      from json_each(?) j where (? is null or (select count(*) from leads where origin='promo' and created_at>=?)=?)
      and not exists(select 1 from leads where ${recent}
      and rtrim(json_extract(raw,'$.url'),'/')=rtrim(json_extract(j.value,'$.item.url'),'/')
      and json_extract(raw,'$.end') is json_extract(j.value,'$.item.end'))`,
      )
      .bind(
        new Date().toISOString(),
        JSON.stringify(rows),
        budget?.since ?? null,
        budget?.since ?? null,
        budget?.count ?? null,
        since(),
      ),
    db
      .prepare('delete from duty_scout_queue where event in (select value from json_each(?))')
      .bind(JSON.stringify(rows.map((r) => r.event))),
  ]);
  return { inserted: result.meta.changes };
}
