import { isCloudReset } from '../../shared/aihot-reset';
import { terms } from '../fast-track';
import { withMembershipFacts } from '../../shared/identity/membership';
import { membershipSchema } from '../../shared/membership';
import { recordLead, checkListingLead, linkListing } from './lead';
import { dutyStage } from './stage';
import { lowRiskKind, lowRiskUpdate } from './low-risk';
import { reconcileDates } from '../../shared/duty-dates';
import { settle } from './settle';
import { z } from 'zod';
import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import { leads, offers } from '../../db/schema';
import {
  dutyDeadline,
  benefitExcerpt,
  benefitFacts,
  lostHeadlineNumbers,
  leadVendor,
  mentionedVendors,
  checkAnswer,
  dutyAnswer,
  page,
  type DutyAnswer,
  type OtherVendorMatch,
  type DutyEntry,
} from '../../shared/duty';
import { sourceFetchSchema } from '../../shared/identity/fetch-evidence';
import { pageContains } from '../../shared/identity/perk-anchors';
import { stableJson } from '../../shared/identity/normalize';
import { leadReviewVersion } from '../../shared/lead-review';
import { reasonCodeForCategory } from '../../shared/screening/types';
import { offerIn, type OfferIn } from '../../shared/ingest';
import { blocking, checkOffer } from '../../shared/spec';
import { verifyDutyPage } from './provenance';
import { IdentityService } from '../identity/service';

import { IdentityError } from '../identity/store';
import { entityOfferVersion } from '../identity/canonical';
import { closeIdentityLead } from '../identity/lead-closure';
import { prepareMembershipFields, readMembershipCatalog, MembershipError } from '../membership';
import { vendor, vendors, work, rememberPassages, type Work } from './work';

const refusedAnswer = z.object({
  verdict: z.enum(['same', 'update', 'ended', 'new', 'reject', 'park']),
  reason: z.string(),
  quotes: z.array(z.string()),
  deadline: z.string().nullable(),
});
export const submission = z.object({
  runId: z.string().min(1).max(100),
  vendorId: z.string().nullable().optional(),
  item: z.object({ ref: z.string().regex(/^(card|offer|lead):.+/), revision: z.string() }),
  answer: dutyAnswer,
  original: refusedAnswer.optional(),
  pages: z.array(z.object({ sourceText: z.string().max(250000), sourceFetch: sourceFetchSchema })).max(10),
});
type Input = z.infer<typeof submission>;
export const actor = 'policy:duty-v1';
type State = 'done' | 'waiting' | 'asked' | 'parked' | 'dropped' | 'refused';
type Result = { state: State; problems: string[]; more?: true; otherVendors?: OtherVendorMatch[] };
const refuse = (...problems: string[]): Result => ({ state: 'refused', problems });
const dropped: Result = { state: 'dropped', problems: [] };
export type Detail = {
  baseline?: string;
  newVendorKey?: string;
  transfer?: { platformId: string; url: string; title: string; note: string };
  answer: DutyAnswer;
  original?: z.infer<typeof refusedAnswer>;
  uncapped?: true;
  source: Work;
  target?: DutyEntry;

  fields?: Record<string, unknown>;
  previous?: Record<string, unknown>;
  identityTask?: string;
  step?: 'intake' | 'close' | 'resolve' | 'fill';
  sourceDecision?: string;
  problems: string[];
  linked?: string;
  originalLead?: unknown;
  reuse?: boolean;
  lowRisk?: boolean;
  lowRiskKind?: string;
  zoneUnconfirmed?: boolean;
};
type Row = {
  id: string;
  state: State;
  detail_json: string;
  offer_id: string | null;
  task_id: string | null;
  task_revision: number | null;
  decision_id: string | null;
  due_at: string | null;
};
export async function entity(db: D1Database, id: string) {
  return db
    .prepare(
      "select e.id,e.business_revision,o.updated_at from benefit_entities e join offers o on o.id=e.canonical_offer_id where e.state='active' and o.id=?",
    )
    .bind(id)
    .first<{ id: string; business_revision: number; updated_at: string }>();
}
async function close(db: D1Database, r: Row, d: Detail) {
  const { source: w, answer: a, target } = d,
    item = w.item,
    id = item.ref.slice(5),
    duplicate = a.verdict === 'reject' && a.rejectCategory === 'duplicate',
    reject = a.verdict === 'reject' && (!duplicate || target?.status === 'rejected');
  const reason = duplicate
    ? '与 [' + target!.code + '] ' + target!.terms.title + ' 重复，未发现新条款。'
    : reject
      ? a.reason
      : '与 [' + target!.code + '] ' + target!.terms.title + ' 重复，已并入原条目';
  if (duplicate) a.reason = reason + ' ' + a.reason;
  const reasonCode = reject ? reasonCodeForCategory(a.rejectCategory!) : 'duplicate';
  if (item.kind === 'lead') {
    const l = await drizzle(db)
      .select()
      .from(leads)
      .where(eq(leads.id, Number(id)))
      .get();
    if (!l || l.status !== 'reviewing' || leadReviewVersion(l) !== item.revision) throw new IdentityError(409, 'changed');
    d.originalLead = l.resolution;
    const resolution = {
      status: reject ? ('closed' as const) : ('linked' as const),
      jobId: r.id,
      attempts: 0,
      inconclusive: 0,
      checkedAt: new Date().toISOString(),
      nextAttemptAt: null,
      reason,
      queries: l.resolution?.queries ?? [],
      candidates: l.resolution?.candidates ?? [],
      offerIds: reject ? [] : [target!.id],
      originOfferIds: reject ? [] : [target!.id],
    };
    if (reject)
      return (await closeIdentityLead(db, l, resolution, l.raw || l.title || reason, { actor, reasonCode }))?.decisionId;
    const linked = await db
      .prepare(
        "update leads set status='linked',offer_id=?,resolution=? where id=? and status='reviewing' and json(resolution)=json(?) and title is ? and raw is ? and url=? and exists(select 1 from offers where id=? and review_state!='rejected')",
      )
      .bind(target!.id, JSON.stringify(resolution), l.id, JSON.stringify(l.resolution), l.title, l.raw, l.url, target!.id)
      .run();
    if (!linked.meta.changes) throw new IdentityError(409, 'changed');
    d.linked = r.id;
    return;
  }
  const decision = await new IdentityService(db).decideTask(
    id,
    {
      requestId: r.id + ':close',
      expectedRevision: Number(item.revision),
      actor,
      action: 'reject',
      role: 'reviewer',
      reason,
      reasonCode,
    },
    !reject && target?.status === 'pending'
      ? {
          // Two concurrent same decisions must not both reject the other's target.
          sql: "exists(select 1 from offers where id=? and platform_id=? and review_state='pending')",
          args: [target.id, item.platformId],
        }
      : undefined,
  );
  return decision.decisionId;
}
async function save(db: D1Database, r: Row, d: Detail): Promise<Result> {
  await db
    .prepare(
      "update duty_decisions set state=?,detail_json=?,offer_id=?,task_id=?,task_revision=?,decision_id=?,due_at=? where id=? and state<>'undone'",
    )
    .bind(r.state, JSON.stringify(d), r.offer_id, r.task_id, r.task_revision, r.decision_id, r.due_at, r.id)
    .run();
  return {
    state: r.state,
    problems: d.problems,
    ...(d.step || (r.state === 'waiting' && r.due_at && r.due_at <= new Date().toISOString()) ? { more: true as const } : {}),
  };
}
async function apply(db: D1Database, r: Row, d: Detail): Promise<Result> {
  const { answer: a, source: w, target } = d,
    item = w.item,
    service = new IdentityService(db),
    id = item.ref.slice(5);
  try {
    if (d.transfer) {
      await service.decideTask(
        id,
        {
          requestId: r.id + ':close',
          expectedRevision: Number(item.revision),
          actor,
          role: 'reviewer',
          action: 'reject',
          reasonCode: 'wrong_platform',
          reason: a.reason,
        },
        undefined,
        { ...d.transfer, id: r.id },
      );
      // The identity batch has already finalized the duty record together with the lead and the refusal.
      return { state: 'done', problems: [] };
    }
    if (d.step === 'intake') {
      const lead = await checkListingLead(db, Number(id), item.revision, r.id);
      const result = d.identityTask
        ? await service.resolveIdentityTask(d.identityTask, {
            requestId: r.id,
            expectedRevision: 0,
            action: 'new',
            actor,
            candidateId: w.candidateId!,
            reason: a.reason,
          })
        : await service.resolveCandidate(w.candidateId!, r.id);
      if (result.retryable) return save(db, r, d);
      if (
        !d.identityTask &&
        result.outcome === 'needs_identity_review' &&
        result.taskId &&
        !result.reasonCodes.includes('grouped_with_open_card') &&
        (await db.prepare("select 1 from review_tasks where id=? and kind='identity' and revision=0").bind(result.taskId).first())
      ) {
        d.identityTask = result.taskId;
        return save(db, r, d);
      }
      if (result.outcome !== 'created_pending' || !result.canonicalOfferId || !result.taskId)
        throw new IdentityError(409, 'not new');
      await linkListing(db, lead, r.id, result.canonicalOfferId);
      r.offer_id = result.canonicalOfferId;
      r.task_id = result.taskId;
      r.task_revision = 0;
      r.state = 'waiting';
      delete d.step;
    } else if (d.step === 'close') {
      if (
        r.task_id &&
        !(await db
          .prepare("select 1 from review_tasks where id=? and revision=? and state in ('manual','open')")
          .bind(r.task_id, r.task_revision)
          .first())
      )
        throw new IdentityError(409, 'changed');
      d.sourceDecision = await close(db, r, d);
      if (!r.task_id) r.decision_id = d.sourceDecision ?? null;
      delete d.step;
    } else if (d.step === 'resolve') {
      const base = terms(item.platformId!, String(d.fields!.type));
      const membership = membershipSchema
        .nullish()
        .parse(Object.hasOwn(d.fields!, 'membershipRequirement') ? d.fields!.membershipRequirement : w.membership);
      const facts = membership ? withMembershipFacts(base, membership, ['benefit']) : base;
      const result = await service.resolveIdentityTask(id, {
        facts,
        requestId: r.id,
        actor,
        expectedRevision: Number(item.revision),
        action: 'new',
        candidateId: w.candidateId!,
        reason: a.reason,
      });
      if (result.retryable) return save(db, r, d);
      if (!result.taskId || !result.canonicalOfferId || result.outcome !== 'created_pending')
        throw new IdentityError(400, 'not new');
      r.offer_id = result.canonicalOfferId;
      r.task_id = result.taskId;
      r.task_revision = 0;
      d.step = 'fill';
    } else if (d.step === 'fill') {
      const edit = await service.editManagedOffer(
        r.offer_id!,
        {
          requestId: r.id + ':fill',
          actor,
          fields: d.fields!,
          taskId: r.task_id!,
          expectedTaskRevision: r.task_revision!,
        },
        {},
      );
      r.task_revision = edit.revision;
      r.state = 'waiting';
      delete d.step;
    } else if (r.state === 'parked') {
      if (item.kind === 'offer' && (a.verdict === 'park' || d.problems.includes('delist')) && a.snippets.length) {
        if (!(await rememberPassages(db, w, a.officialUrl!, a.snippets))) throw new IdentityError(409, 'evidence changed');
      }
    } else if (a.verdict === 'update' || a.verdict === 'ended') {
      if (!d.reuse) {
        const current = await entity(db, target!.id);
        if (!current || (item.kind === 'offer' && current.updated_at !== item.revision)) throw new IdentityError(409, 'changed');
        if (current.updated_at !== d.baseline) throw new IdentityError(409, 'changed');
        const source =
          item.kind === 'card'
            ? {
                sql: "exists(select 1 from review_tasks where id=? and revision=? and state in ('open','manual'))",
                args: [id, Number(item.revision)],
              }
            : undefined;
        const edit = await service.editManagedOffer(
          target!.id,
          {
            requestId: r.id,
            actor,
            fields: d.fields!,
            expectedOfferVersion: entityOfferVersion(current, current.updated_at),
          },
          { source },
        );
        r.task_id = edit.taskId;
        r.task_revision = edit.revision;
      }
      if (item.kind !== 'offer') d.step = 'close';
    } else if (item.kind === 'offer') {
      if (!(await rememberPassages(db, w, a.officialUrl!, a.snippets))) throw new IdentityError(409, 'evidence changed');
    } else r.decision_id = (await close(db, r, d)) ?? null;
    return save(db, r, d);
  } catch (e) {
    if (d.transfer) await db.prepare("delete from duty_decisions where id=? and state='dropped'").bind(r.id).run();
    if (!(e instanceof IdentityError || e instanceof MembershipError || e instanceof z.ZodError)) throw e;
    if (d.step === 'close' && r.task_id) {
      d.problems = ['source_changed'];
      delete d.step;
      return save(db, r, d);
    }
    if (!d.transfer) await db.prepare('delete from duty_decisions where id=?').bind(r.id).run();
    return e instanceof IdentityError && e.status === 409 ? dropped : refuse('identity_guard');
  }
}
export async function decide(db: D1Database, input: Input): Promise<Result> {
  const {
    item: { ref, revision },
    answer: a,
    runId,
  } = input;
  if (a.ref !== ref) return refuse('ref');
  const prior = await db.prepare('select * from duty_decisions where run_id=? and ref=?').bind(runId, ref).first<Row>();
  if (prior) {
    const d: Detail = JSON.parse(prior.detail_json);
    if (String(prior.state) === 'undone') return dropped;
    if (!d.step && prior.state === 'waiting' && prior.due_at && prior.due_at <= new Date().toISOString()) {
      const settled = await settle(db, runId, prior.id);
      if (settled.published) return { state: 'done', problems: [] };
      if (settled.dropped) {
        const parked = await db.prepare("select 1 from duty_decisions where id=? and state='parked'").bind(prior.id).first();
        return parked ? { state: 'parked', problems: ['approval_guard'] } : dropped;
      }
    }
    if (!d.step) return { state: prior.state, problems: d.problems ?? [] };
    if (!(await db.prepare('select 1 from duty_runs where id=? and finished_at is null').bind(runId).first())) return dropped;
    return apply(db, prior, d);
  }
  const [w] = await work(db, ref.split(':')[0] as 'lead' | 'offer' | 'card', ref);
  if (!w || w.item.revision !== revision) return dropped;
  const i = w.item,
    edit = ['update', 'ended'].includes(a.verdict),
    fresh = a.verdict === 'new',
    same = a.verdict === 'same';
  const delist = i.kind === 'offer' && a.verdict === 'reject' && a.rejectCategory === 'paid_bundle';
  if (i.kind === 'offer' && a.verdict !== 'park' && (!(edit || same || delist) || a.entryId !== w.offerId))
    return refuse('entry_unknown');
  if (i.kind !== 'offer' && a.verdict === 'reject' && a.rejectCategory === 'wrong_platform') return refuse('vendor_guess_wrong');
  const original = i.platformId;
  // Presence signals a reassessment. The hint itself cannot choose a card's destination.
  const reassigned = i.kind === 'card' && (input.vendorId !== undefined || !original);
  if (reassigned) i.platformId = a.officialUrl ? leadVendor(i, a.officialUrl, original, await vendors(db)) : null;
  const moved = reassigned && !!i.platformId && i.platformId !== original;
  if (i.kind === 'lead' && a.verdict !== 'park') {
    if (same && a.entryId) {
      i.platformId = await db.prepare('select platform_id from offers where id=?').bind(a.entryId).first<string>('platform_id');
    } else {
      const catalog = await vendors(db);
      const mentioned = mentionedVendors(i,catalog,true);
      const guess = mentioned.length === 1 ? mentioned[0].id : null;
      if (a.officialUrl)
        i.platformId = leadVendor(i, a.officialUrl, input.vendorId === undefined ? guess : input.vendorId, catalog);
      else if (a.entryId) {
        const pid = await db.prepare('select platform_id from offers where id=?').bind(a.entryId).first<string>('platform_id');
        i.platformId = mentioned.some((p) => p.id === pid) ? pid : guess;
      } else i.platformId = guess;
    }
  }
  const watchPark = i.kind === 'offer' && a.verdict === 'park';
  const v = i.platformId && (a.verdict !== 'park' || watchPark) ? await vendor(db, i.platformId, fresh) : null;
  const entries = v?.entries.filter((e) => !(w.offerId === e.id && e.status === 'pending')) ?? [],
    target = entries.find((e) => e.id === a.entryId);
  if (target?.cloudReset && !same && a.verdict !== 'park' && !(a.verdict === 'reject' && a.rejectCategory === 'duplicate'))
    return refuse('reset');
  const approved = i.kind === 'offer' && (same || watchPark || delist) ? entries.find((e) => e.id === w.offerId) : undefined;
  const d: Detail = { answer: a, source: w, target, problems: [] };
  // The refused answer is for the owner's review only. Never reuse its evidence for publication.
  if (a.verdict === 'park' && input.original) d.original = input.original;
  let state: State = 'done',
    due: string | null = null,
    task: string | null = null,
    rev: number | null = null;
  const now = new Date().toISOString();
  const admission = fresh && (i.kind === 'lead' || reassigned) && !v && !!a.officialUrl;
  let listing: OfferIn | undefined;
  const checked = [];
  if (a.verdict !== 'park' && (!fresh || v || admission)) {
    for (const { sourceText: text, sourceFetch: p } of input.pages) {
      const candidate = admission && page(p.originalUrl) === page(a.officialUrl);
      const proof = await verifyDutyPage(p, p.originalUrl, text, v, approved, candidate);
      if (!proof.valid) return refuse('invalid_hash');
      checked.push({
        proof: p,
        url: p.originalUrl,
        text,
        truncated: p.truncated,
        official: proof.official,
        tier: proof.tier,
      });
    }
  }
  const official = checked.find((p) => p.official && page(p.url) === page(a.officialUrl));
  const ordinaryRejection = a.verdict === 'reject' && a.rejectCategory !== 'duplicate';
  if (reassigned && a.verdict !== 'park' && !ordinaryRejection && !official) {
    state = 'parked';
    a.reason = '没有找到实际发放方的官方页面。' + a.reason;
    a.snippets = [];
  } else if (moved && edit) {
    if (!target || target.status === 'pending' || target.status === 'rejected') return refuse('entry_unknown');
    state = 'parked';
    a.reason = v!.platform.name + ' 的 [' + target.code + '] ' + target.terms.title + ' 可能有变化，留待每日核对。' + a.reason;
    a.snippets = a.snippets.filter((s) => pageContains(official!.text, s));
  } else if (fresh && !v && !admission) {
    state = 'parked';
    a.reason = '需要先登记厂商';
    i.platformId = null;
  } else if (a.verdict === 'park') {
    state = 'parked';
    const verified: string[] = [];
    if (watchPark && v) {
      for (const { sourceText: text, sourceFetch: p } of input.pages) {
        if (page(p.originalUrl) !== page(a.officialUrl ?? i.sourceUrl)) continue;
        const proof = await verifyDutyPage(p, p.originalUrl, text, v, approved);
        if (proof.official) verified.push(...a.snippets.filter((q) => pageContains(text, q)));
      }
      a.officialUrl ??= i.sourceUrl;
    }
    a.snippets = [...new Set(verified)];
  } else {
    // Keep the plain-language restriction when the draft has no mappable catalog selection.
    const own = membershipSchema.safeParse(w.membership);
    const unlisted = fresh && !moved && !a.membership && own.success && own.data.status === 'needs_review';
    const scopeProven =
      official && [a.aspects.audience.quote, a.aspects.claim.quote].some((q) => q && pageContains(official.text, q));
    const memberStated = a.fields?.requirements?.some((r) => r.startsWith('member:'));
    if (unlisted && (!scopeProven || memberStated) && a.fields?.valueText) {
      const names = [
        ...new Set([
          ...(own.data.legacyText ?? []),
          ...(i.terms?.requirements ?? []).filter((x) => x.startsWith('member:')).map((x) => x.slice(7)),
        ]),
      ];
      const missing = names.filter((x) => x && !a.fields!.valueText!.includes(x));
      if (missing.length) {
        const suffix = '（需' + missing.join('、') + '）';
        if (a.fields.valueText.length + suffix.length <= 200) a.fields.valueText += suffix;
        else a.fields.steps = [suffix, ...(a.fields.steps ?? i.terms?.steps ?? [])].slice(0, 10);
      }
    }
    const otherVendors = fresh && official ? await matchingExcerpts(db,i.platformId,a,official.text) : [];
    const problems = checkAnswer({
      otherVendors,
      item: reassigned && fresh && original !== i.platformId ? { ...i, terms: null } : i,
      answer: a,
      entries,
      pages: checked,
      site: v?.platform.site,
      vendor: v,
      today: new Date(now).toLocaleDateString('sv-SE', { timeZone: target?.terms.sourceTz || 'UTC' }),
    });
    if (problems.length) {
      const matches = otherVendors.filter(e=>problems.includes('similar_unexplained:'+e.id));
      return {...refuse(...problems), ...(matches.length ? {otherVendors:matches} : {})};
    }
    const old = edit && target && official && v ? await drizzle(db).select().from(offers).where(eq(offers.id, target.id)).get() : null;
    const dates = target && official && a.verdict === 'update'
      ? reconcileDates(target, a, checked.filter(p => p.official && page(p.url) === page(official.url) &&
          page(p.proof.finalUrl) === page(official.proof.finalUrl)), old?.evidence.excerpts.validity)
      : undefined;
    if (dates?.unconfirmed) {
      d.zoneUnconfirmed = true;
      a.reason += ' 日期相差一天，时区未确认。';
    }
    const sourceTz = a.fields?.sourceTz || target?.terms.sourceTz || 'UTC';
    const end = dutyDeadline(a.fields?.claimEnd, sourceTz);
    if (fresh && end && +end < Date.now()) return refuse('ended_already');
    const evidence = official;
    a.snippets = a.snippets.filter((s) => evidence && pageContains(evidence.text, s));
    if (evidence) a.officialUrl = evidence.url;
    if (delist) {
      state = 'parked';
      d.problems = ['delist'];
    }
    if (admission && evidence) {
      state = 'parked';
      d.problems = ['new_vendor'];
      d.newVendorKey = page(evidence.url)!;
      a.reason = '新厂商，等你决定收不收。' + a.reason;
    }
    if ((edit || fresh) && evidence && v) {
      if (isCloudReset(i.platformId, a.fields?.tags)) return refuse('reset');
      const changes: Record<string, unknown> = Object.fromEntries(
        Object.entries(a.fields ?? {}).filter(([, val]) => fresh || val != null),
      );
      // Preserve the precise instant in detail_json.answer. Public offers keep issuer-local dates.
      if (end && a.fields?.claimEnd?.includes('T')) {
        try {
          changes.claimEnd = end.toLocaleDateString('sv-SE', { timeZone: sourceTz });
        } catch {
          return refuse('invalid_fields:sourceTz 无效的时区');
        }
      }
      if (edit && !Object.keys(changes).length && !a.membership) return refuse('nothing_changed');
      if (a.membership) {
        const { productId, planIds, anyPaid } = a.membership;
        changes.membershipRequirement = {
          schemaVersion: 'membership-v1',
          status: 'confirmed',
          catalogRevision: (await readMembershipCatalog(db)).revision,
          anyOf: [{ allOf: [{ productId, planIds, scope: anyPaid ? 'any_paid' : 'plans', excludePlanIds: [] }] }],
          evidenceUrls: [evidence.url],
        };
      }
      const base = edit ? target?.terms : moved ? null : i.terms;
      if (fresh || ['type', 'endKind', 'claimEnd'].some((k) => Object.hasOwn(changes, k))) {
        if (
          a.verdict === 'update' &&
          changes.endKind === 'unknown' &&
          base?.type === 'standing' &&
          (!changes.type || changes.type === 'standing') &&
          !changes.claimEnd
        ) {
          const member =
            a.membership ||
            (old?.membershipRequirement
              ? old.membershipRequirement.status !== 'not_required'
              : (a.fields?.requirements ?? base.requirements).some((r) => r.startsWith('member:')));
          changes.type = member ? 'perk' : 'free';
        }
        const type = changes.type ?? base?.type;
        const permanent = type === 'standing' || type === 'apply';
        const end = Object.hasOwn(changes, 'claimEnd') ? changes.claimEnd : base?.claimEnd;
        const endKind = changes.endKind ?? base?.endKind;
        if (end && (endKind === 'date' || changes.claimEnd)) {
          if (permanent) changes.type = 'free';
          if (endKind !== 'date') changes.endKind = 'date';
        } else if (!end) {
          const expected = permanent ? 'standing' : 'unknown';
          if (endKind !== expected) changes.endKind = expected;
        }
        if (edit) for (const k of ['type', 'endKind', 'claimEnd'] as const) if (changes[k] === base?.[k]) delete changes[k];
      }
      if (unlisted) {
        const requirements = (a.fields?.requirements ?? []).filter((x) => !x.startsWith('member:'));
        changes.requirements = requirements.length ? requirements : ['none'];
      }
      try {
        d.fields = unlisted
          ? { ...changes, membershipRequirement: null }
          : await prepareMembershipFields(db, { requirements: base?.requirements ?? [] }, changes);
      } catch {
        return refuse('membership');
      }
      const keep = (key: 'benefit' | 'eligibility' | 'claim' | 'validity') => {
        const quote = old?.evidence.excerpts[key];
        return quote && !quote.startsWith('管理员提供的主要权益：') && pageContains(evidence.text, quote) ? quote : undefined;
      };
      const changedQuote = (key: keyof DutyAnswer['aspects']) =>
        a.aspects[key].state === 'changed' ? a.aspects[key].quote : null;
      const excerpts = edit
        ? {
            benefit:
              changedQuote('amount') || keep('benefit') || benefitExcerpt(a.snippets) || changedQuote('models') || undefined,
            eligibility: changedQuote('audience') || keep('eligibility'),
            claim: changedQuote('claim') || keep('claim'),
            validity: changedQuote('deadline') || changedQuote('available') || keep('validity'),
          }
        : {
            benefit: a.aspects.amount.quote || a.aspects.models.quote || benefitExcerpt(a.snippets),
            eligibility: a.aspects.audience.quote ?? undefined,
            claim: a.aspects.claim.quote ?? undefined,
            validity: a.aspects.deadline.quote ?? a.aspects.available.quote ?? undefined,
          };
      const originalPage =
        old &&
        checked.find(
          (p) => p.official && p.url === old.evidence.url && Object.values(excerpts).every((q) => !q || pageContains(p.text, q)),
        );
      const source = originalPage || evidence;
      const capture = { url: source.url, tier: source.tier, capturedAt: now, excerpts };
      if (old) {
        const { cautions, apiAccess, upcoming, landsBy, claimEndDerivation }: OfferIn['evidence'] = old.evidence;
        const sameEnd = !Object.hasOwn(d.fields, 'claimEnd') || d.fields.claimEnd === old.claimEnd;
        d.fields.evidence = {
          ...capture,
          cautions,
          apiAccess,
          upcoming,
          landsBy,
          ...(sameEnd ? { claimEndDerivation } : {}),
        };
      } else d.fields.evidence = capture;
      if (a.verdict === 'ended' && old && !old.claimStart && !a.fields?.claimStart) {
        const discovered = new Date(old.discoveredAt).toLocaleDateString('sv-SE', { timeZone: old.sourceTz });
        const last = String(changes.claimEnd ?? old.claimEnd);
        const start = discovered > last ? last : discovered;
        d.fields.claimStart = start;
        a.reason += ' 官方没写开始日期，按本站首次记录日 ' + start + ' 记录。';
      }
      const money = old
        ? { usdEstimate: old.usdEstimate, usdMax: old.usdMax, valuation: old.valuation }
        : moved
          ? undefined
          : w.money;
      const input = () => ({ ...base, ...money, ...d.fields, id: 'duty-preview', platformId: v.platform.id });
      const preview = () => offerIn.safeParse(input());
      let parsed = preview();
      const moneyFields = ['valuation', 'usdEstimate', 'usdMax'];
      const badMoney = parsed.success
        ? blocking(checkOffer(parsed.data)).some((b) => moneyFields.includes(b.field))
        : parsed.error.issues.some((issue) => moneyFields.includes(String(issue.path[0])));
      if (
        badMoney &&
        a.verdict === 'ended' &&
        old?.type === 'apply' &&
        d.fields.type === 'free' &&
        old.valuation?.period === 'apply_max'
      ) {
        // Preserve the existing 30-day estimate and real cap only when the ordinary validators accept them.
        d.fields.valuation = { ...old.valuation, period: 'first30' };
        parsed = preview();
      }
      if (badMoney && (!parsed.success || blocking(checkOffer(parsed.data)).length)) {
        Object.assign(d.fields, { usdEstimate: null, usdMax: null, valuation: null });
        parsed = preview();
      }
      if (!parsed.success) {
        const issues = new Map<string, string>();
        for (const issue of parsed.error.issues) {
          const key = String(issue.path[0] ?? 'fields');
          let message = issue.message;
          if (issue.code === 'too_big') {
            const value = issue.path.reduce<unknown>((v, k) => (v as Record<PropertyKey, unknown>)?.[k], input());
            if (typeof value === 'string' || Array.isArray(value)) {
              const unit = typeof value === 'string' ? '字' : '条';
              const max = Number(issue.maximum);
              message = `现有 ${value.length} ${unit}，上限 ${max} ${unit}，至少删 ${value.length - max} ${unit}`;
            }
          }
          if (!issues.has(key)) issues.set(key, 'invalid_fields:' + key + ' ' + message);
        }
        return refuse(...issues.values());
      }
      for (const key of Object.keys(d.fields)) {
        const value = Reflect.get(parsed.data, key);
        if (old && key !== 'evidence' && stableJson(Reflect.get(old, key) ?? null) === stableJson(value ?? null))
          delete d.fields[key];
        else d.fields[key] = value;
      }
      if (a.verdict === 'update' && old?.valuation?.formula && (old.usdEstimate != null || old.usdMax != null)) {
        const inputs = benefitFacts(old.valuation.formula, []).numbers;
        if (lostHeadlineNumbers(old, parsed.data, old.models).some((n) => inputs.has(n)))
          Object.assign(d.fields, { usdEstimate: null, usdMax: null, valuation: null });
      }
      if (fresh) {
        const blocks = blocking(checkOffer(parsed.data));
        if (blocks.length) return refuse(...blocks.map((b) => 'block:' + b.field));
        if (moved) {
          d.transfer = { url: evidence.url, platformId: v.platform.id, title: parsed.data.title, note: a.reason };
          a.reason = '实际发放方是 ' + v.platform.name + '，已转过去重新收录。' + a.reason;
        } else {
          state = 'waiting';
          due =
            (await dutyStage(db)).newWaitHours === 0 || (end && +end <= Date.now() + 48 * 3600000)
              ? now
              : new Date(Date.now() + 72000000).toISOString();
          if (i.kind === 'lead') {
            listing = { ...parsed.data, id: 'duty-' + ref.slice(5) };
            d.step = 'intake';
          } else if (w.taskKind === 'initial') {
            task = ref.slice(5);
            rev = Number(revision);
            d.step = 'fill';
          } else d.step = 'resolve';
        }
      } else {
        if (!target || target.status === 'pending') return refuse('entry_unknown');
        if (!old || old.updatedAt !== (i.kind === 'offer' ? i.revision : old.updatedAt)) return dropped;
        if (!Object.keys(d.fields).some((key) => key !== 'evidence')) {
          if (i.kind !== 'offer' && !dates?.ignored.size) return refuse('nothing_changed');
          a.verdict = 'same';
          a.reason = '整理后没有变化。';
          if (i.kind !== 'offer') {
            a.explained.push(...Array.from(dates!.ignored, fact => ({ fact, why: '核对同页时区，日期仅显示不同' })));
            const errors = checkAnswer({ item: i, answer: a, entries, pages: checked, today: now.slice(0, 10) });
            if (errors.length) return refuse(...errors);
          }
          delete d.fields;
        } else {
          d.baseline = old.updatedAt;
          d.previous = Object.fromEntries(Object.keys(d.fields).map((k) => [k, Reflect.get(old, k) ?? null]));
          const open = await db
            .prepare(
              `select t.id,t.revision,d.detail_json from review_tasks t join benefit_entities e on e.id=t.entity_id left join duty_decisions d on d.task_id=t.id and d.task_revision=t.revision and d.state in ('asked','waiting') where e.canonical_offer_id=? and t.state in ('manual','open','checking') and t.kind in ('terms_change','evidence_reopen') limit 1`,
            )
            .bind(target.id)
            .first<{ id: string; revision: number; detail_json: string | null }>();
          const restricted = await db
            .prepare(
              `select 1 from benefit_entities e join benefit_versions v on v.id=e.current_approved_version_id where e.canonical_offer_id=? and
          (json_array_length(facts_json,'$.benefitPools')>0 or json_extract(facts_json,'$.eligibility.state')!='unknown' or json_extract(facts_json,'$.claimWindow.state')!='unknown' or json_extract(facts_json,'$.claimChannels.state')!='unknown')`,
            )
            .bind(target.id)
            .first();
          const refused = await db
            .prepare(
              `select json_extract(d.detail_json,'$.fields') fields,d.state from duty_decisions d left join review_tasks t on t.id=d.task_id left join review_decisions r on r.id=t.decision_id where d.offer_id=?1 and d.verdict in ('update','ended') and (d.state='undone' or r.action='reject')
               union all select null,state from auto_term_updates where offer_id=?1 and candidate_id is not null and state='undone'`,
            )
            .bind(target.id)
            .all<{ fields: string | null; state: string }>();
          const comparable = ({ evidence, ...rest }: Record<string, unknown>) => stableJson(rest);
          state = 'asked';
          if (restricted) {
            state = 'parked';
            d.problems = ['facts'];
          } else if (refused.results.some((row) => row.fields && comparable(JSON.parse(row.fields)) === comparable(d.fields!)))
            state = 'parked';
          else if (open) {
            const priorFields = JSON.parse(open.detail_json ?? '{}').fields;

            if (!priorFields || comparable(priorFields) !== comparable(d.fields)) state = 'parked';
            else {
              d.reuse = true;
              task = open.id;
              rev = open.revision;
            }
          } else {
            const undone = refused.results.some(row => row.state === 'undone');
            d.lowRisk = !undone && !d.zoneUnconfirmed && lowRiskUpdate(target, a, d.fields, source.text);
            if (d.lowRisk) d.lowRiskKind = lowRiskKind(d.fields);
            const stage = await dutyStage(db);
            if (!d.zoneUnconfirmed && !undone && (d.lowRisk ? !stage.lowRiskBrake : stage.updates === 'wait')) {
              state = 'waiting';
              due = new Date(Date.now() + 72000000).toISOString();
            }
          }
        }
      }
    }
  }
  const exempt = state === 'parked' || state === 'asked' || (i.kind === 'offer' && a.verdict === 'same');
  // Preserve the exemption while the reservation is 'dropped' and after owner approval.
  if (exempt) d.uncapped = true;
  const lane = exempt ? null : d.transfer ? 'close' : fresh ? 'new' : edit && a.verdict !== 'same' ? 'update' : 'close';
  const id = crypto.randomUUID(),
    offerId = fresh ? (w.offerId ?? null) : (target?.id ?? w.offerId ?? null);
  const line = d.transfer?.title ?? (target ? '[' + target.code + '] ' + target.terms.title : i.title);
  const cap = lane === 'close' ? 60 : 15;
  const inserted = await db
    .prepare(
      `insert or ignore into duty_decisions(id,run_id,ref,revision,verdict,offer_id,line_zh,detail_json,state,created_at)
 select ?,?,?,?,?,?,?,?,'dropped',? where exists(select 1 from duty_runs where id=? and finished_at is null and started_at>?) and
 (? is null or (select count(*) from duty_decisions where run_id=? and state not in ('parked','asked')
 and not (ref like 'offer:%' and verdict='same') and json_extract(detail_json,'$.uncapped') is not 1
 and case verdict when 'new' then 'new' when 'update' then 'update' when 'ended' then 'update' else 'close' end=?)<?)`,
    )
    .bind(
      id,
      runId,
      ref,
      revision,
      d.transfer ? 'reject' : a.verdict,
      offerId,
      line,
      JSON.stringify({ ...d, step: undefined }),
      now,
      runId,
      new Date(Date.now() - 5400000).toISOString(),
      lane,
      runId,
      lane,
      cap,
    )
    .run();
  if (!inserted.meta.changes) return refuse('cap:' + (lane ?? 'run'));
  const r: Row = {
    id,
    state,
    detail_json: '',
    offer_id: offerId,
    task_id: task,
    task_revision: rev,
    decision_id: null,
    due_at: due,
  };
  if (listing && official) {
    try {
      w.candidateId = await recordLead(db, id, Number(ref.slice(5)), listing, official.text, official.proof);
    } catch (error) {
      await db.prepare("delete from duty_decisions where id=? and state='dropped'").bind(id).run();
      if (error instanceof IdentityError) return refuse('identity_guard');
      throw error;
    }
  }
  if (d.step === 'resolve' || d.step === 'intake') {
    r.state = 'dropped';
    return save(db, r, d);
  }
  return apply(db, r, d);
}

// Match Unicode whitespace like JS /\s/u, without returning the entire catalog to the Worker.
const whitespace = [
  9,
  10,
  11,
  12,
  13,
  32,
  160,
  5760,
  ...Array.from({ length: 11 }, (_, i) => 8192 + i),
  8232,
  8233,
  8239,
  8287,
  12288,
  65279,
];
const compactExcerpt = whitespace.reduce((sql, code) => `replace(${sql},char(${code}),'')`, 'excerpt.value');

// Match each verified quotation inside one excerpt. Never concatenate unrelated evidence.
async function matchingExcerpts(db: D1Database, platformId: string | null, answer: DutyAnswer, official: string) {
  const quotes = [...answer.snippets, ...Object.values(answer.aspects).map((a) => a.quote)];
  const compact = [
    ...new Set(
      quotes.flatMap((q) => {
        if (!q) return [];
        const text = q.replace(/\s/gu, '');
        return Array.from(text).length >= 40 && pageContains(official, q) ? [text] : [];
      }),
    ),
  ];
  if (!compact.length) return [];
  const rows = await db
    .prepare(
      `SELECT o.id,o.title,p.name vendor FROM offers o JOIN platforms p ON p.id=o.platform_id
    WHERE o.review_state='approved' AND p.status='approved' AND o.platform_id<>?
    AND EXISTS (SELECT 1 FROM json_each(o.evidence,'$.excerpts') excerpt, json_each(?) quote
      WHERE excerpt.type='text' AND instr(${compactExcerpt},quote.value)>0)
    ORDER BY o.id LIMIT 5`,
    )
    .bind(platformId ?? '', JSON.stringify(compact))
    .all<OtherVendorMatch>();
  return rows.results;
}
