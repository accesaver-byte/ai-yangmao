import { z } from 'zod';
import { REASON_CATEGORIES, type ReasonCategory } from './screening/types';
import { OFFER_TYPES } from './lifecycle';
import {
  amounts,
  modelSet,
  samePerk,
  textSimilarity,
  pageContains,
  introducesNothingNew,
  foldText,
} from './identity/perk-anchors';
export const ASPECTS = ['amount', 'models', 'audience', 'claim', 'deadline', 'available'] as const;
export type Aspect = (typeof ASPECTS)[number];
export type DutyTerms = {
  title: string;
  type: string;
  modalities: string[];
  models: string[];
  claimMethod: string;
  requirements: string[];
  audience: string;
  valueText: string;
  creditValidity: string | null;
  claimStart: string | null;
  claimEnd: string | null;
  endKind: string;
  sourceTz: string;
  steps: string[];
  tags: string[];
};
export type DutyItem = {
  ref: string;
  kind: 'card' | 'lead' | 'offer';
  revision: string;
  platformId: string | null;
  title: string;
  text: string;
  sourceUrl: string | null;
  terms: DutyTerms | null;
  deadline: string | null;
  quotes: string[];
  snippets: string[] | null;
};
export type DutyEntry = {
  id: string;
  code: string;
  status: 'live' | 'ended' | 'pending' | 'rejected';
  url: string | null;
  terms: DutyTerms;
  quotes: string[];
};
export type DutyPage = { url: string; text: string; official: boolean };
/** What a run reports when it finishes; `left` is work postponed by a cap, the call budget or the clock. */
export type DutyStats = {
  seen: number;
  checked: number;
  changed: number;
  unreadable: number;
  calls: number;
  done: number;
  waiting: number;
  asked: number;
  parked: number;
  refused: number;
  dropped: number;
  left: number;
};
export type DutyAnswer = {
  ref: string;
  verdict: 'same' | 'update' | 'ended' | 'new' | 'reject' | 'park';
  entryId: string | null;
  aspects: Record<Aspect, { state: 'same' | 'changed' | 'not_mentioned'; now: string | null; quote: string | null }>;
  fields: { [K in keyof DutyTerms]: DutyTerms[K] | null } | null;
  membership: { productId: string; planIds: string[]; anyPaid: boolean } | null;
  officialUrl: string | null;
  snippets: string[];
  differs: { entryId: string; aspect: Aspect; why: string }[];
  rejectCategory: ReasonCategory | null;
  reason: string;
};
const s = z.string(),
  t = s.nullable(),
  list = z.array(s),
  l = list.nullable();
const fields = z.strictObject({
  title: t,
  type: t,
  modalities: l,
  models: l,
  claimMethod: t,
  requirements: l,
  audience: t,
  valueText: t,
  creditValidity: t,
  claimStart: t,
  claimEnd: t,
  endKind: t,
  sourceTz: t,
  steps: l,
  tags: l,
});
const aspect = z.strictObject({ state: z.enum(['same', 'changed', 'not_mentioned']), now: t, quote: t });
export const dutyAnswer: z.ZodType<DutyAnswer> = z.strictObject({
  ref: s,
  verdict: z.enum(['same', 'update', 'ended', 'new', 'reject', 'park']),
  entryId: t,
  aspects: z.strictObject({
    amount: aspect,
    models: aspect,
    audience: aspect,
    claim: aspect,
    deadline: aspect,
    available: aspect,
  }),
  fields: fields.nullable(),
  membership: z.strictObject({ productId: s, planIds: list, anyPaid: z.boolean() }).nullable(),
  officialUrl: t,
  snippets: list,
  differs: z.array(z.strictObject({ entryId: s, aspect: z.enum(ASPECTS), why: s })),
  rejectCategory: z.enum(REASON_CATEGORIES).nullable(),
  reason: s,
});
export function answerJsonSchema(): object {
  const { $schema, ...schema } = z.toJSONSchema(z.strictObject({ answers: z.array(dutyAnswer) }));
  return schema;
}
function page(url: string | null) {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (/^utm_|^fbclid$/i.test(k)) u.searchParams.delete(k);
    return u.href.replace(/\/$/, '');
  } catch {
    return null;
  }
}
function rank(item: DutyItem, e: DutyEntry) {
  const platformId = item.platformId ?? '';
  const a = { platformId, title: item.title, valueText: item.terms?.valueText || item.text, models: item.terms?.models };
  return (
    (page(e.url) && page(e.url) === page(item.sourceUrl) ? 4 : samePerk(a, { platformId, ...e.terms }) ? 2 : 0) +
    textSimilarity(a.title + ' ' + a.valueText, e.terms.title + ' ' + e.terms.valueText)
  );
}
export function shortlist(item: DutyItem, entries: DutyEntry[], n = 5): DutyEntry[] {
  return entries
    .map((e) => ({ e, r: rank(item, e) }))
    .sort((a, b) => b.r - a.r)
    .slice(0, n)
    .map((x) => x.e);
}
const coverage: Record<Aspect, string[]> = {
  amount: ['title', 'valueText', 'creditValidity', 'tags'],
  models: ['models', 'title', 'valueText'],
  audience: ['audience', 'requirements', 'title', 'valueText'],
  claim: ['claimMethod', 'steps', 'requirements'],
  deadline: ['claimStart', 'claimEnd', 'endKind', 'sourceTz', 'creditValidity', 'title', 'valueText'],
  available: ['claimEnd', 'endKind', 'title'],
};
function quotedDate(date: string, q: string) {
  const [y, m, d] = date.split('-').map(Number),
    month = 'January February March April May June July August September October November December'.split(' ')[m - 1];
  if (!month || !d) return false;
  const name = month.slice(0, 3) + '(?:' + month.slice(3) + ')?';
  return new RegExp(
    String.raw`(?:^|\D)(?:${y}[-/]0?${m}[-/]0?${d}|0?${m}\s*(?:月|/)\s*0?${d}|${name}\.?\s+0?${d}|0?${d}\s+${name})(?!\d)`,
    'i',
  ).test(q);
}
function newFacts(item: DutyItem, old: DutyTerms) {
  const known = {
    texts: [old.title, old.valueText, ...old.steps, old.creditValidity ?? ''],
    requirements: old.requirements,
    models: old.models,
  };
  const view = {
    platformId: item.platformId ?? '',
    title: item.title,
    valueText: [item.text, item.terms?.valueText, ...item.quotes].join(' '),
    models: item.terms?.models,
    requirements: item.terms?.requirements,
  };
  if (introducesNothingNew(view, known)) return [];
  const values = [...amounts(view.title + ' ' + view.valueText)].filter((x) => !amounts(known.texts.join(' ')).has(x));
  for (const m of view.models ?? [])
    if (!introducesNothingNew({ ...view, title: '', valueText: '', models: [m], requirements: [] }, known)) values.push(m);
  for (const r of view.requirements ?? [])
    if (!introducesNothingNew({ ...view, title: '', valueText: '', models: [], requirements: [r] }, known)) values.push(r);
  return values.map((v) => 'new_facts:' + v);
}
export function checkAnswer({
  item,
  answer: a,
  entries,
  pages,
  today,
}: {
  item: DutyItem;
  answer: DutyAnswer;
  entries: DutyEntry[];
  pages: DutyPage[];
  today: string;
}): string[] {
  const errors: string[] = [],
    entry = entries.find((e) => e.id === a.entryId && e.status !== 'rejected'),
    fresh = a.verdict === 'new',
    edit = ['update', 'ended'].includes(a.verdict);
  const official = pages.filter((p) => p.official && p.url === a.officialUrl),
    quotes: string[] = [],
    changed = ASPECTS.filter((k) => a.aspects[k].state === 'changed');
  if ((edit || fresh) && !official.length) errors.push('official_page_missing');
  if (edit || fresh || item.kind === 'offer') {
    for (const snippet of a.snippets) if (official.some((p) => pageContains(p.text, snippet))) quotes.push(snippet);
    if (!quotes.length) errors.push('snippets_missing');
  }
  for (const k of ASPECTS) {
    const { quote, now, state } = a.aspects[k];
    if (state === 'changed' && (!quote?.trim() || !now?.trim())) errors.push('quote_missing:' + k);
    if (quote) {
      if (!(edit || fresh ? official : pages).some((p) => pageContains(p.text, quote))) errors.push('quote_not_on_page:' + k);
      else quotes.push(quote);
    }
  }
  if ((edit || a.verdict === 'same') && !entry) errors.push('entry_unknown');
  if (a.verdict === 'same') {
    if (changed.length) errors.push('aspect_changed');
    if (entry) errors.push(...newFacts(item, entry.terms));
  }
  if (a.verdict === 'reject' && (!a.rejectCategory || ['duplicate', 'unverifiable'].includes(a.rejectCategory)))
    errors.push('category_missing');
  const f = a.fields;
  if (a.verdict === 'update' && !changed.length) errors.push('nothing_changed');
  if (a.verdict === 'ended' && (!changed.includes('available') || !f?.claimEnd || f.endKind !== 'date'))
    errors.push('ended_without_proof');
  if (edit)
    for (const [k, v] of Object.entries(f ?? {}))
      if (v != null && !changed.some((c) => coverage[c].includes(k))) errors.push('field_not_covered:' + k);
  if (fresh) {
    for (const k of fields.keyof().options) {
      if (['creditValidity', 'claimStart'].includes(k) || (k === 'claimEnd' && f?.endKind !== 'date')) continue;
      const v = f?.[k];
      if (
        v == null ||
        (typeof v === 'string' && !v.trim()) ||
        (k === 'requirements' && f?.requirements?.includes('unknown')) ||
        (k === 'type' && !OFFER_TYPES.some((x) => x === v))
      )
        errors.push('incomplete:' + k);
    }
    for (const e of entries)
      if (
        (rank(item, e) >= 2 ||
          (page(e.url) && page(e.url) === page(a.officialUrl)) ||
          (f?.title && rank({ ...item, title: f.title, terms: f as DutyTerms }, e) >= 2)) &&
        !a.differs.some((d) => d.entryId === e.id && d.why.trim())
      )
        errors.push('similar_unexplained:' + e.id);
  }
  if (f) {
    const body = [f.title, f.valueText, ...(f.steps ?? []), f.creditValidity].join('\n').normalize('NFKC');
    if (
      /https?:|www\.|[\w.-]+@[\w.-]+|\b[\w-]+\.(?:com|org|cn|net|io|ai|dev)\b|\+?\d(?:[ ()-]*\d){9,}|微信|QQ|加群|扫码|兑换码|优惠码|(?:redeem|promo|coupon)\s*code/i.test(
        body,
      )
    )
      errors.push('public_text');
    const old = edit ? entry?.terms : null,
      q = quotes.join('\n'),
      known = amounts([q, old?.title, old?.valueText, old?.creditValidity, ...(old?.steps ?? [])].join(' '));
    for (const n of amounts(body)) if (!known.has(n)) errors.push('value_not_quoted:' + n);
    for (const m of f.models ?? [])
      if (!foldText(q).includes(foldText(m)) && [...modelSet([m])].some((key) => !modelSet(old?.models).has(key)))
        errors.push('value_not_quoted:' + m);
    for (const k of ['claimStart', 'claimEnd'] as const)
      if (f[k] && f[k] !== old?.[k] && !quotedDate(f[k], q)) errors.push('date_not_quoted:' + f[k]);
  }
  return [...new Set(errors)];
}
