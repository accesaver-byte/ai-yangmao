import { drizzle } from 'drizzle-orm/d1';
import { eq, and, sql } from 'drizzle-orm';
import { offers, platforms, leads, sources, type Evidence } from '../../db/schema';
import type { DutyItem, DutyEntry, DutyTerms } from '../../shared/duty';
import { fillCampaignDeadline, personalPeriod, type ClaimEndDerivation } from '../../shared/campaign-deadline';
import { xPostTime } from '../../shared/lead-scope';
import { isClaimable, isLimited, liveStatus } from '../../shared/lifecycle';
import { AIHOT_RESET_PROFILES, isCloudReset } from '../../shared/aihot-reset';
import { leadReviewVersion } from '../../shared/lead-review';
import { shortCode } from '../admin';
import { readMembershipCatalog } from '../membership';
type Money = { usdEstimate?: number | null; usdMax?: number | null; valuation?: unknown };
type Display = Partial<DutyTerms> &
  Money & {
    membershipRequirement?: unknown;
    platformId?: string;
    evidence?: Evidence;
    sourceId?: string | null;
  };
function terms(o: Display): DutyTerms {
  return {
    title: o.title ?? '',
    type: o.type ?? '',
    modalities: o.modalities ?? [],
    models: o.models ?? [],
    claimMethod: o.claimMethod ?? '',
    requirements: o.requirements ?? [],
    audience: o.audience ?? '',
    valueText: o.valueText ?? '',
    creditValidity: o.creditValidity ?? null,
    claimStart: o.claimStart ?? null,
    claimEnd: o.claimEnd ?? null,
    endKind: o.endKind ?? 'unknown',
    sourceTz: o.sourceTz ?? '',
    steps: o.steps ?? [],
    tags: o.tags ?? [],
  };
}
const quotes = (o: Display) => Object.values(o.evidence?.excerpts ?? {}).filter(Boolean);
export async function vendors(db: D1Database) {
  const d = drizzle(db);
  const directory = await d
    .select({
      id: platforms.id,
      name: platforms.name,
      aliases: platforms.aliases,
      site: platforms.site,
      xHandles: platforms.xHandles,
      staffHandles: platforms.staffHandles,
      wechat: platforms.wechat,
    })
    .from(platforms)
    .where(eq(platforms.status, 'approved'));
  const addresses = await d
    .select({ id: sources.platformId, url: sources.url, tier: sources.tier })
    .from(sources)
    .where(sql`tier in ('site','docs','official','staff')`);
  const byVendor = new Map<string, { url: string; tier: string }[]>();
  for (const { id, url, tier } of addresses)
    if (id) {
      if (!byVendor.has(id)) byVendor.set(id, []);
      byVendor.get(id)!.push({ url, tier });
    }
  return directory.map((p) => ({ ...p, sources: byVendor.get(p.id) ?? [] }));
}
export async function vendor(db: D1Database, id: string, history = false) {
  const d = drizzle(db);
  const platform = await d
    .select({
      id: platforms.id,
      name: platforms.name,
      aliases: platforms.aliases,
      site: platforms.site,
      xHandles: platforms.xHandles,
      staffHandles: platforms.staffHandles,
      wechat: platforms.wechat,
    })
    .from(platforms)
    .where(and(eq(platforms.id, id), eq(platforms.status, 'approved')))
    .get();
  if (!platform) return null;
  const rows = await d.select().from(offers).where(eq(offers.platformId, id));
  const now = new Date();
  // Include the full history for duplicate checks. Only the compact model directory is time limited.
  const entries: DutyEntry[] = rows
    .filter((o) => {
      if (history || !isCloudReset(o.platformId, o.tags, o.sourceId)) return true;
      if (o.reviewState === 'approved' && isClaimable(liveStatus(o, now))) return true;
      if (!o.claimStart) return false;
      const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: o.sourceTz });
      return o.claimStart >= localDay.format(+now - 60 * 86400000) && o.claimStart <= localDay.format(now);
    })
    .map((o) => ({
      ...(isCloudReset(o.platformId, o.tags, o.sourceId) ? { cloudReset: true } : {}),
      id: o.id,
      code: shortCode(o.id),
      ...(o.withdrawnAt ? {withdrawnAt:o.withdrawnAt} : {}),
      ...(liveStatus(o,now)==='upcoming' ? {upcoming:true} : {}),
      status: o.reviewState !== 'approved' ? o.reviewState : o.withdrawnAt || liveStatus(o) === 'ended' ? 'ended' : 'live',
      url: o.evidence.url,
      evidenceTier: o.reviewState === 'approved' ? o.evidence.tier : null,
      terms: terms(o),
      quotes: quotes(o),
    }));
  const catalog = await readMembershipCatalog(db);
  return {
    platform,
    entries,
    products: catalog.products
      .filter((p) => p.id === id || p.platformIds?.includes(id))
      .map((p) => ({ ...p, plans: catalog.plans.filter((x) => x.productId === p.id) })),
    profile:
      (await db
        .prepare('select profile_json from platform_profiles where platform_id=?')
        .bind(id)
        .first<string>('profile_json')) ?? '',
    sources: await d.select({ url: sources.url, tier: sources.tier }).from(sources).where(and(eq(sources.platformId, id), sql`kind not in ('peer','reset_peer','help_index')`)),
  };
}
export type Work = {
  evidenceUrl?: string;
  money?: Money;
  membership?: unknown;
  item: DutyItem;
  candidateId?: string;
  taskKind?: string;
  offerId?: string;
  entityId?: string;
};
type Card = {
  id: string;
  revision: number;
  kind: string;
  candidate: string;
  raw: string;
  display: string;
  source: string;
  offer: string;
  entity: string;
  url: string;
};
async function cards(db: D1Database, id?: string): Promise<Work[]> {
  const rows = await db
    .prepare(
      `select t.id,t.revision,t.kind,t.entity_id entity,e.canonical_offer_id offer,c.id candidate,c.raw_candidate_json raw,v.display_candidate_json display,json_extract(o.trust_json,'$.sourceId') source,o.final_url url
 from review_tasks t left join benefit_entities e on e.id=t.entity_id left join benefit_versions v on v.id=t.version_id
 left join task_candidates tc on tc.task_id=t.id left join intake_candidates c on c.id=tc.candidate_id left join source_observations o on o.id=c.observation_id
 where not exists(select 1 from task_candidates old join review_decisions r on r.candidate_id=old.candidate_id where old.task_id=t.id and r.actor='policy:duty-v1' and exists(select 1 from review_decisions n where n.supersedes_id=r.id))
 and not exists(select 1 from task_candidates orig join task_candidates reopened on reopened.candidate_id=orig.candidate_id join duty_decisions d on d.ref='card:'||orig.task_id where reopened.task_id=t.id and d.state='undone')
 and t.kind in ('identity','initial','evidence_reopen') and t.state in ('open','manual') and (? is null or t.id=?) order by t.id,c.id`,
    )
    .bind(id ?? null, id ?? null)
    .all<Card>();
  const result = new Map<string, Work>(),
    skip = new Set<string>();
  for (const r of rows.results) {
    const raw = JSON.parse(r.raw ?? '{}'),
      o: Display = JSON.parse(r.display ?? 'null') ?? raw.candidate ?? {};
    if (isCloudReset(o.platformId, o.tags, o.sourceId) || isCloudReset(null, null, r.source)) skip.add(r.id);
    const q: string[] = raw.quotes?.map((x: { quote: string }) => x.quote) ?? [];
    const previous = result.get(r.id);
    if (previous) {
      previous.item.quotes.push(...q);
      continue;
    }
    result.set(r.id, {
      membership: o.membershipRequirement,
      money: { usdEstimate: o.usdEstimate, usdMax: o.usdMax, valuation: o.valuation },
      candidateId: r.candidate,
      taskKind: r.kind,
      offerId: r.offer,
      entityId: r.entity,
      item: {
        ...(r.kind === 'initial' && r.offer ? { ownDraftId: r.offer } : {}),
        ref: 'card:' + r.id,
        kind: 'card',
        revision: String(r.revision),
        platformId: o.platformId ?? null,
        title: o.title ?? '',
        text: o.valueText ?? '',
        sourceUrl: o.evidence?.url ?? r.url ?? null,
        terms: terms(o),
        deadline: o.claimEnd ?? null,
        quotes: [...quotes(o), ...q],
        snippets: null,
      },
    });
  }
  return [...result].filter(([key]) => !skip.has(key)).map(([, v]) => v);
}
function timing(o: typeof offers.$inferSelect): Pick<DutyItem, 'backfillAt' | 'eventDay' | 'durationAnchor' | 'durationEnd' | 'durationQuote'> {
  if (o.claimEnd || !isLimited(o.type)) return {};
  const post = xPostTime(o.evidence.url);
  const publishedAt = o.publishedAt || (post == null ? null : new Date(post).toISOString());
  const anchor = o.claimStart || publishedAt;
  const eventDay =
    anchor?.includes('T') && Number.isFinite(Date.parse(anchor))
      ? new Date(anchor).toLocaleDateString('sv-SE', { timeZone: o.sourceTz })
      : anchor;
  const evidence: Evidence & { claimEndDerivation?: ClaimEndDerivation } = o.evidence;
  const draft = fillCampaignDeadline({ ...o, evidence, publishedAt: o.claimStart ? null : publishedAt }, 'duty');
  const durationQuote = draft.evidence.claimEndDerivation?.quote;
  return {
    ...(anchor && !personalPeriod.test(evidence.excerpts.claim ?? '') ? { durationAnchor: anchor } : {}),
    backfillAt: o.claimStart || o.publishedAt || o.discoveredAt,
    eventDay,
    ...(draft.claimEnd && durationQuote ? { durationEnd: draft.claimEnd, durationQuote } : {}),
  };
}
async function load(db: D1Database, kind: DutyItem['kind'], id?: string): Promise<Work[]> {
  const d = drizzle(db);
  if (kind === 'card') return cards(db, id);
  if (kind === 'lead') {
    const rows = await d
      .select()
      .from(leads)
      .where(
        and(
          id ? eq(leads.id, Number(id)) : undefined,
          eq(leads.status, 'reviewing'),
          sql`json_extract(resolution,'$.status')='manual' and not exists(select 1 from lead_candidate_links l join task_candidates tc on tc.candidate_id=l.candidate_id join review_tasks t on t.id=tc.task_id where l.lead_id=leads.id and t.state in ('open','manual','checking'))`,
        ),
      );
    return rows
      .filter(
        (l) =>
          !l.resolution?.identityTaskIds?.length &&
          !l.resolution?.jobId?.startsWith('aihot-codex-hold:') &&
          !isCloudReset(null, null, l.origin) &&
          !Object.values(AIHOT_RESET_PROFILES).some((p) => p.url === l.url),
      )
      .map((l) => ({
        item: {
          ref: 'lead:' + l.id,
          kind,
          revision: leadReviewVersion(l),
          platformId: l.origin==='promo' ? JSON.parse(l.raw!).platformId??null : null,
          title: l.title ?? '',
          text: [l.raw, l.resolution?.reason === '可能有更新' ? '可能有更新' : ''].filter(Boolean).join(' '),
          sourceUrl: l.origin === 'peer' || l.origin === 'promo' ? JSON.parse(l.raw!).url : l.url,
          terms: null,
          deadline: l.origin === 'peer' || l.origin === 'promo' ? JSON.parse(l.raw!).end : null,
          quotes: [],
          snippets: null,
        },
      }));
  }
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' }),
    today = day.format(new Date());
  const checks = new Map((await db.prepare(`SELECT offer_id,reason FROM pending_duty_checks WHERE kind='models'`)
    .all<{offer_id:string;reason:string}>()).results.map(c => [c.offer_id,c.reason]));
  const passages = new Map(
    (
      await db
        .prepare(`select p.*, (select max(created_at) from duty_decisions where ref='offer:'||p.offer_id) judged
          from offer_passages p where ? is null or offer_id=?`)
        .bind(id ?? null, id ?? null)
        .all<{ offer_id: string; url: string; snippets_json: string; fails: number; checked_at: string; judged: string | null }>()
    ).results.map((p) => [p.offer_id, p]),
  );
  const rows = await d
    .select()
    .from(offers)
    .where(and(id ? eq(offers.id, id) : undefined, eq(offers.reviewState, 'approved')));
  return rows
    .filter(
      (o) =>
        !o.withdrawnAt &&
        liveStatus(o) !== 'ended' &&
        !isCloudReset(o.platformId, o.tags, o.sourceId) &&
        /^https?:\/\//i.test(o.evidence.url) && URL.canParse(o.evidence.url),
    )
    .map((o) => {
      const p = passages.get(o.id);
      const dates = timing(o);
      const lastReview = p?.judged ?? o.lastVerifiedAt ?? o.createdAt;
      const snippets: string[] | null = p ? JSON.parse(p.snippets_json) : null;

      return {
        offerId: o.id,
        evidenceUrl: o.evidence.url,
        item: {
          ...dates,
          modelReview: checks.get(o.id),
          recheck: checks.has(o.id) || !!dates.backfillAt && !!snippets?.length && Date.parse(lastReview) <= Date.now() - 30 * 86400000,
          ref: 'offer:' + o.id,
          kind,
          revision: o.updatedAt,
          platformId: o.platformId,
          title: o.title,
          text: o.valueText,
          terms: terms(o),
          sourceUrl: p?.url ?? o.evidence.url,
          previouslyUnreadable: !!p && p.fails > 0 && day.format(new Date(p.checked_at)) < today,
          quotes: quotes(o),
          deadline: o.claimEnd,
          snippets,
        },
      };
    });
}
type VoteCheck = {
  offer_id: string;
  reason: string;
  requested_at: string;
  parks: number;
  last_park: string | null;
  run_id: string | null;
  selection: string | null;
};
const queueKey = (c: VoteCheck) => c.offer_id + ':' + c.requested_at;

async function voteChecks(db: D1Database) {
  const rows = await db
    .prepare(
      `SELECT q.*, r.id run_id,r.vote_checks_json selection
    FROM vote_check_queue q LEFT JOIN duty_runs r ON r.id=(
      SELECT id FROM duty_runs WHERE finished_at IS NULL AND started_at>? ORDER BY started_at DESC LIMIT 1)
    ORDER BY q.requested_at,q.offer_id`,
    )
    .bind(new Date(Date.now() - 90 * 60_000).toISOString())
    .all<VoteCheck>();
  return new Map(rows.results.map((c) => [c.offer_id, c]));
}

async function limitVoteChecks(db: D1Database, rows: Work[], checks: Map<string, VoteCheck>) {
  const eligible = new Set(rows.map((w) => w.offerId));
  const cutoff = Date.now() - 3 * 86400_000;
  const ready = (c: VoteCheck) => c.parks < 3 && (!c.last_park || Date.parse(c.last_park) <= cutoff);
  const first = [...checks.values()]
    .filter((c) => eligible.has(c.offer_id) && ready(c))
    .slice(0, 10)
    .map(queueKey);
  // Pin one FIFO batch on the first list read. A status preview outside a run never writes.
  const run = checks.values().next().value!;
  const active =
    run.selection ??
    (run.run_id &&
      (await db
        .prepare(
          `UPDATE duty_runs
    SET vote_checks_json=coalesce(vote_checks_json,?) WHERE id=? AND finished_at IS NULL RETURNING vote_checks_json`,
        )
        .bind(JSON.stringify(first), run.run_id)
        .first<string>('vote_checks_json')));
  const selected = new Set<string>(active ? JSON.parse(active) : first);
  return rows.filter(({ offerId, item }) => {
    const c = checks.get(offerId!);
    if (!c) return true;
    // Never turn a deferred report into a normal page-change/backfill call. Independent catalog checks still run.
    if (!selected.has(queueKey(c)) || !ready(c)) return !!item.modelReview;
    item.voteReviewAt = c.requested_at;
    item.modelReview = [item.modelReview, c.reason].filter(Boolean).join('。');
    item.recheck = true;
    return true;
  });
}

export async function work(db: D1Database, kind: DutyItem['kind'], ref?: string) {
  const checks = kind === 'offer' ? await voteChecks(db) : new Map<string, VoteCheck>();
  // A direct decision can arrive before the first list read. It cannot select itself ahead of older reports.
  const scope = checks.size && !checks.values().next().value?.selection ? undefined : ref;
  const excluded = await db
    .prepare(
      `with exclusions as (
        select ref,revision,state,created_at,1 attempts from duty_decisions d
        where not (state='parked' and ref like 'offer:%' and json_extract(detail_json,'$.source.evidenceUrl') is not null and not exists(select 1 from offers o where o.id=substr(d.ref,7) and json_extract(o.evidence,'$.url')=json_extract(d.detail_json,'$.source.evidenceUrl')))
        and ((state='undone' and ref not like 'offer:%') or state='parked' or
         (state in ('waiting','asked') and (task_id is null or exists(select 1 from review_tasks t where t.id=d.task_id and t.state in ('open','manual','checking')))))
         and not (coalesce(json_extract(detail_json,'$.step'),'')='close' or json_extract(detail_json,'$.problems[0]') is 'source_changed')
        union all
        -- The source card and the draft it created have distinct refs. A later revision
        -- is for settlement to check, never permission for a same-day run to edit again.
        select 'card:'||d.task_id,d.revision,d.state,d.created_at,1
          from duty_decisions d join review_tasks t on t.id=d.task_id
         where (d.state in ('waiting','asked') or (d.state='undone' and d.verdict='new')) and t.state in ('open','manual','checking')
        union all
        -- Resolving an identity card can create a different initial task. The guard failed on that draft, at its post-edit revision.
        select 'card:'||task_id,cast(max(task_revision) as text),state,max(created_at),count(*) from duty_decisions
         where state='parked' and json_extract(detail_json,'$.problems[0]')='approval_guard' and verdict='new' group by task_id,state
      ) select ref,revision,state,sum(attempts) n,max(created_at) last from exclusions where (? is null or ref=?) group by ref,revision,state`,
    )
    .bind(scope ?? null, scope ?? null)
    .all<{ ref: string; revision: string; state: string; n: number; last: string }>();
  const rows = (await load(db, kind, scope?.slice(kind.length + 1))).filter(
    ({ item: i, offerId }) =>
      !excluded.results.some(
        (x) =>
          x.ref === i.ref &&
          (x.state !== 'parked' ||
            (!(i.kind === 'offer' && (i.snippets?.length || i.modelReview || checks.has(offerId!))) &&
              x.revision === i.revision &&
              (x.n >= 3 || Date.parse(x.last) > Date.now() - 259200000))),
      ),
  );
  const selected = checks.size ? await limitVoteChecks(db,rows,checks) : rows;
  return ref ? selected.filter(w => w.item.ref === ref) : selected;
}
export async function pages(
  db: D1Database,
  checks: { offerId: string; url: string; state: 'same' | 'unreadable'; snippets?: string[] }[],
) {
  const watched = await load(db, 'offer');
  const valid = checks.flatMap((c) => {
    const w = watched.find((w) => w.offerId === c.offerId && w.item.sourceUrl === c.url);
    return w ? [{ ...c, evidenceUrl: w.evidenceUrl }] : [];
  });
  if (!valid.length) return;
  await db
    .prepare(
      `insert into offer_passages(offer_id,url,snippets_json,checked_at,fails)
 select json_extract(value,'$.offerId'),json_extract(value,'$.url'),coalesce(json_extract(value,'$.snippets'),'[]'),?,json_extract(value,'$.state')='unreadable' from json_each(?) where exists(select 1 from offers o where o.id=json_extract(value,'$.offerId') and json_extract(o.evidence,'$.url')=json_extract(value,'$.evidenceUrl'))
 on conflict(offer_id) do update set url=excluded.url,checked_at=excluded.checked_at,
 snippets_json=case when excluded.snippets_json='[]' and url=excluded.url then snippets_json else excluded.snippets_json end,
 fails=case when excluded.fails=0 then 0 when url<>excluded.url then 1 else fails+(date(checked_at)<>date(excluded.checked_at)) end`,
    )
    .bind(new Date().toISOString(), JSON.stringify(valid))
    .run();
}

// Only the decision path may move a watch, after proof and both official addresses have been verified.
export async function rememberPassages(db: D1Database, w: Work, url: string, snippets: string[]) {
  const result = await db
    .prepare(
      `insert into offer_passages(offer_id,url,snippets_json,checked_at,fails)
 select id,?,?,?,0 from offers where id=? and updated_at=? and json_extract(evidence,'$.url')=? and review_state='approved' and withdrawn_at is null
 on conflict(offer_id) do update set url=excluded.url,snippets_json=excluded.snippets_json,checked_at=excluded.checked_at,fails=0`,
    )
    .bind(url, JSON.stringify(snippets), new Date().toISOString(), w.offerId!, w.item.revision, w.evidenceUrl!)
    .run();
  return result.meta.changes > 0;
}
