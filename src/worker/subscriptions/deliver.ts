import { claimEndAt, claimStartAt, isClaimable, liveStatus, type OfferTiming } from '../../shared/lifecycle';
import { offerUrl } from '../../shared/public-links';
import { sha256 } from '../../shared/identity/normalize';
import type { Env } from '../index';
import { canonicalOfferPredicate } from '../identity/canonical';
import { snapshotActive, quotaFailure } from '../public-snapshot';
import { quotaCircuitOpen, tripQuotaCircuit } from '../quota-circuit';
import { keys, send, type Result } from './hooks';
import type { Preferences, Subscription } from './routes';

export const subscriptionCron = '*/10 * * * *';
type Listing = OfferTiming & {
  id: string;
  title: string;
  platformId: string;
  vendor: string;
  url: string;
  listed: string;
  publishedAt: string | null;
  deadlineEdit: string | null;
  reset: number;
};
const hour = 3600000;

// One snapshot of the queue and relevant public offers, even when 40 subscriptions are due.
// The first approval matters for drafts discovered before subscription. Subsequent edits never re-list them.
const query = `with due as materialized (
 select * from subscriptions where paused=0 and next_at<=?1 order by next_at,id limit 40
), window_start as (select date(min(cursor)/1000,'unixepoch','-1 day') day from due)
select 'subscription' kind,json_object('id',id,'token_hash',token_hash,'encrypted',encrypted,'cursor',cursor,
 'revision',revision,'vendors',vendors,'topics',topics,'failures',failures) payload from due
union all
select 'offer',json_object('id',offers.id,'title',offers.title,'platformId',platform_id,'vendor',p.name,
 'url',json_extract(evidence,'$.url'),'type',offers.type,'claimEnd',claim_end,'claimStart',claim_start,
 'endKind',end_kind,'sourceTz',source_tz,'reviewState',review_state,
 'listed',coalesce((select min(at) from reviews where offer_id=offers.id and action='approve'),discovered_at),
 'publishedAt',published_at,
 'deadlineEdit',(select max(r.at) from reviews r where r.offer_id=offers.id and r.action='edit'
   and exists(select 1 from json_each(r.edited_fields) where value='claimEnd')),
 'reset',exists(select 1 from json_each(tags) where value='reset'))
from offers join platforms p on p.id=offers.platform_id cross join window_start w
where w.day is not null and p.status='approved' and review_state='approved' and withdrawn_at is null
 and ${canonicalOfferPredicate}
 and (discovered_at>=w.day or claim_start>=w.day or claim_end between w.day and date(?1/1000,'unixepoch','+5 days')
 or exists(select 1 from reviews where offer_id=offers.id and action in ('approve','edit') and at>=w.day))`;

export async function deliverSubscriptions(env: Env, now = new Date()) {
  if (
    !env.SUBSCRIPTION_KEY ||
    env.SUBSCRIPTION_KEY.length < 32 ||
    snapshotActive(env.D1_PUBLIC_SNAPSHOT_UNTIL) ||
    quotaCircuitOpen()
  )
    return;
  try {
    const db = env.DB,
      stamp = +now,
      // Leave a minute for transactions timestamped just before the query to commit.
      cutoff = stamp - 60000;
    const { results } = await db.prepare(query).bind(stamp).all<{ kind: string; payload: string }>();
    const subs: Subscription[] = [];
    const events: { vendor: string; listed: number; ending: number; reset: boolean; line: string }[] = [];
    for (const row of results) {
      if (row.kind === 'subscription') {
        subs.push(JSON.parse(row.payload));
        continue;
      }
      const o: Listing = JSON.parse(row.payload);
      const status = liveStatus(o, now);
      const active = isClaimable(status) || status === 'open';
      if (o.reset) {
        const published = o.publishedAt;
        const eventDay =
          o.claimEnd ||
          o.claimStart ||
          (published?.includes('T') ? new Date(published).toLocaleDateString('sv-SE', { timeZone: o.sourceTz }) : published);
        const eventEnd = eventDay && claimEndAt({ ...o, claimEnd: eventDay, endKind: 'date' });
        if (eventEnd && stamp - +eventEnd > 72 * hour) continue;
        if (!active && !(eventEnd && status === 'ended')) continue;
      } else if (!active) continue;
      const listed = Math.max(Date.parse(o.listed), Number(claimStartAt(o) ?? 0));
      const end = claimEndAt(o);
      // Both manual and policy edits record their changed keys in reviews.edited_fields.
      const ending =
        active && end && +end > stamp
          ? Math.max(listed, +end - 72 * hour, o.deadlineEdit ? Date.parse(o.deadlineEdit) : 0)
          : Infinity;
      const clean = (s: string) => s.replace(/[\r\n<>@]/g, ' ');
      const official = URL.canParse(o.url) && /^https?:\/\//.test(o.url) ? new URL(o.url).href : '';
      events.push({
        vendor: o.platformId,
        listed,
        ending,
        reset: !!o.reset,
        line: [clean(o.vendor) + '｜' + clean(o.title) + ' · ' + (o.claimEnd ?? '未注明截止日'), official, offerUrl(o.id)]
          .filter(Boolean)
          .join('\n'),
      });
    }
    if (!subs.length) return;
    events.sort((a, b) => b.listed - a.listed);
    const jobs = subs.map((s) => {
      const vendors: string[] = JSON.parse(s.vendors),
        topics: Preferences['topics'] = JSON.parse(s.topics);
      const within = (time: number) => time > s.cursor && time <= cutoff;
      const resets: string[] = [],
        ending: string[] = [],
        fresh: string[] = [];
      for (const e of events) {
        if (vendors.length && !vendors.includes(e.vendor)) continue;
        if (e.reset && topics.includes('reset') && within(e.listed)) resets.push('重置｜' + e.line);
        else if (topics.includes('ending') && within(e.ending)) ending.push('快截止｜' + e.line);
        else if (!e.reset && topics.includes('new') && within(e.listed)) fresh.push('新上架｜' + e.line);
      }
      return { s, lines: [...resets, ...ending, ...fresh] };
    });
    // Reserve before network I/O. A concurrent run cannot send the same cursor twice.
    const claimed = await db
      .prepare(
        `update subscriptions set next_at=?1+600000,revision=revision+1,
    cursor=case when json_extract(j.value,'$.empty') then max(cursor,?3) else cursor end
    from json_each(?2) j where subscriptions.id=json_extract(j.value,'$.id') and paused=0 and next_at<=?1
      and revision=json_extract(j.value,'$.revision') returning id`,
      )
      .bind(
        stamp,
        JSON.stringify(jobs.map(({ s, lines }) => ({ id: s.id, revision: s.revision, empty: !lines.length }))),
        cutoff,
      )
      .all<{ id: string }>();
    const ids = new Set(claimed.results.map((r) => r.id));
    const queue = jobs.filter((j) => j.lines.length && ids.has(j.s.id));
    if (!queue.length) return;
    const box = await keys(env.SUBSCRIPTION_KEY);
    const updates: { id: string; revision: number; failures: number; ok: boolean }[] = [];
    async function run() {
      for (let job; (job = queue.shift()); ) {
        const { s, lines } = job;
        let result: Result = 'retry';
        try {
          const token = await box.token(s.id);
          if ((await sha256(token)) === s.token_hash) result = await send(await box.open(s.id, s.encrypted), token, lines);
        } catch {
          /* A missing or changed secret must not expose a destination. */
        }
        updates.push({
          id: s.id,
          revision: s.revision + 1,
          failures: result === 'invalid' ? s.failures + 1 : 0,
          ok: result === 'ok',
        });
      }
    }
    await Promise.all(Array.from({ length: 6 }, run));
    await db
      .prepare(
        `update subscriptions set failures=json_extract(j.value,'$.failures'),
   paused=json_extract(j.value,'$.failures')>=3,cursor=case when json_extract(j.value,'$.ok') then max(cursor,?1) else cursor end
   from json_each(?2) j where subscriptions.id=json_extract(j.value,'$.id') and revision=json_extract(j.value,'$.revision')`,
      )
      .bind(cutoff, JSON.stringify(updates))
      .run();
  } catch (error) {
    if (quotaFailure(error)) {
      tripQuotaCircuit();
      return;
    }
    throw new Error('订阅提醒处理失败');
  }
}
