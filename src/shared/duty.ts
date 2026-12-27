import { z } from 'zod';
import { REASON_CATEGORIES, type ReasonCategory } from './screening/types';
import { OFFER_TYPES } from './lifecycle';
import { amounts, modelSet, samePerk, textSimilarity, pageContains, foldText } from './identity/perk-anchors';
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
  explained: { fact: string; why: string }[];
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
  explained: z.array(z.strictObject({ fact: s, why: s })),
  differs: z.array(z.strictObject({ entryId: s, aspect: z.enum(ASPECTS), why: s })),
  rejectCategory: z.enum(REASON_CATEGORIES).nullable(),
  reason: s,
});
export function answerJsonSchema(): object {
  const { $schema, ...schema } = z.toJSONSchema(z.strictObject({ answers: z.array(dutyAnswer) }));
  return schema;
}
export function page(url: string | null) {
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
  audience: ['steps', 'audience', 'requirements', 'title', 'valueText'],
  claim: ['claimMethod', 'steps', 'requirements'],
  deadline: ['claimStart', 'claimEnd', 'endKind', 'sourceTz', 'creditValidity', 'title', 'valueText'],
  available: ['claimEnd', 'endKind', 'title'],
};
function units(text: string) {
  return text
    .normalize('NFKC')
    .replace(
      /(\d+(?:\.\d+)?)?\s*(千万|百万|亿|million\b|billion\b)/gi,
      (_, n, u) =>
        ' ' +
        Number(n ?? 1) *
          ({ 千万: 1e7, 百万: 1e6, 亿: 1e8, million: 1e6, billion: 1e9 } as Record<string, number>)[u.toLowerCase()] +
        ' ',
    );
}
const months = 'January February March April May June July August September October November December'.split(' ');
function quotedDate(date: string, q: string) {
  const [y, m, d] = date.split('-').map(Number),
    month = months[m - 1];
  if (!month || !d) return false;
  const name = month.slice(0, 3) + '(?:' + month.slice(3) + ')?',
    day = '0?' + d + '(?:st|nd|rd|th)?(?!\\d)',
    range = '(?:\\d{1,2}(?:st|nd|rd|th|\\s*日)?\\s*[-–—至到~]\\s*)?';
  return new RegExp(
    '(?:^|\\D)(?:' +
      (y || '\\d{4}') +
      '[-/.]0?' +
      m +
      '[-/.]' +
      day +
      '|0?' +
      m +
      '\\s*(?:月|/)\\s*' +
      range +
      day +
      '|' +
      name +
      '\\.?\\s+' +
      range +
      day +
      '|' +
      day +
      '\\s+' +
      name +
      '|(?:截至|截止|至|到|从|[-–—~])\\s*0?' +
      m +
      '\\.' +
      day +
      '|0?' +
      m +
      '\\.' +
      day +
      '(?=日|截止|至|到|[-–—~]))',
    'i',
  ).test(q);
}
function unsafe(body: string, q: string, pages: DutyPage[], entry?: DutyEntry) {
  const hosts = [...pages.filter((p) => p.official).map((p) => p.url), entry?.url].flatMap((u) =>
    u && URL.canParse(u) ? [new URL(u).hostname] : [],
  );
  const mentioned = new Set(
    pages.filter((p) => p.official).flatMap((p) => p.text.toLowerCase().match(/\b(?:[\w-]+\.)+[a-z]{2,}\b/g) ?? []),
  );
  for (const [host] of body.toLowerCase().matchAll(/\b(?:[\w-]+\.)+[a-z]{2,}\b/g))
    if (!mentioned.has(host) && !hosts.some((h) => h === host || host.endsWith('.' + h))) return true;
  for (const [, code] of body.matchAll(/(?:兑换码|优惠码|\bcode\b)\s*[:：]?\s*([a-z0-9]{5,})/gi))
    if (!q.includes(code)) return true;
  return /https?:|[\w.-]+@[\w.-]+|\+?\d(?:[ ()-]*\d){9,}|加\s*(?:微信|QQ)|加群|进群|微信号|QQ\s*(?:群|\d{5,})/i.test(
    body.replace(/\d{4}-\d\d-\d\d/g, ' '),
  );
}
const monthPattern = months.map((m) => m.slice(0, 3) + '(?:' + m.slice(3) + ')?').join('|');
const englishDate = new RegExp(
  '\\b(?:(' +
    monthPattern +
    ')\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th)?\\s+(' +
    monthPattern +
    '))\\b(?:,?\\s+(\\d{4}))?',
  'gi',
);
type DateFact = { key: string; year: string; md: string };
/** Keep calendar facts separate: a known amount of 15 does not prove a December 15 deadline. */
function benefitFacts(text: string, models: string[]) {
  let body = text.normalize('NFKC');
  const dates: DateFact[] = [];
  function date(raw: string, y: string | undefined, m: number, d: number) {
    if (m < 1 || m > 12 || d < 1 || d > 31) return raw;
    const md = String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    dates.push({ key: y ? y + '-' + md : md, year: y ?? '', md });
    return ' ';
  }
  for (const name of new Set(models)) {
    if (!/[a-z\p{Script=Han}]/iu.test(name) || !/\d/.test(name)) continue;
    const escaped = name
      .trim()
      .normalize('NFKC')
      .replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
      .replace(/\s+/g, '\\s+');
    body = body.replace(new RegExp('(?<![a-z0-9])' + escaped + '(?![a-z0-9]|\\.\\d)', 'gi'), ' ');
  }
  body = body
    .replace(/(?<![a-z0-9])(?:(?:gpt(?:[ -]image)?|gemini|pixel|oneplus)[ -]*\d+(?:\.\d+)*|m\d+\.\d+)(?!\d)/gi, ' ')
    .replace(
      /(?<!\d)(?:(?:[01]?\d|2[0-4]):[0-5]\d(?::[0-5]\d)?\s*(?:am|pm)?|(?:[01]?\d|2[0-4])\s*(?:点(?!数|积分|额度|券|奖励|赠金)|时(?!长))(?:\s*\d{1,2}\s*分)?)/gi,
      ' ',
    )
    .replace(/年满\s*\d{1,3}|(?<!\d)\d{1,3}\s*(?:岁|years?\s+old\b)|(?<!\d)18\+(?!\d)/gi, ' ')
    .replace(/(?<![\d/])(\d{1,2})\/(\d{1,2})\/(\d{4})(?!\d)/g, (raw, m, d, y) => date(raw, y, Number(m), Number(d)))
    .replace(
      /(?<!\d)(?:(\d{4})\s*[-年/.]\s*)?(\d{1,2})\s*(?:月|\/)\s*(\d{1,2})(?!\d)\s*日?|(?<!\d)(\d{4})[-.](\d{1,2})[-.](\d{1,2})(?!\d)/g,
      (raw, y, m, d, y2, m2, d2) => date(raw, y ?? y2, Number(m ?? m2), Number(d ?? d2)),
    )
    .replace(englishDate, (raw, month, day, reverseDay, reverseMonth, y) =>
      date(
        raw,
        y,
        months.findIndex((x) => x.slice(0, 3).toLowerCase() === (month ?? reverseMonth).slice(0, 3).toLowerCase()) + 1,
        Number(day ?? reverseDay),
      ),
    );
  return { dates, numbers: amounts(units(body)) };
}
function newFacts(item: DutyItem, entry: DutyEntry) {
  const old = entry.terms,
    models = [...old.models, ...(item.terms?.models ?? [])];
  const article =
    item.kind === 'lead'
      ? item.text
          .split(/[。！？!?\n]|[.](?!\d)/)
          .filter((x) => /免费|赠|送|额度|积分|领取|试用|会员|限免|重置|free|credit|token|quota|trial/i.test(x))
          .join(' ')
      : item.text;
  const seen = benefitFacts(
    [
      item.title,
      article,
      item.terms?.valueText,
      item.terms?.creditValidity,
      item.terms?.claimStart,
      item.terms?.claimEnd,
      item.deadline,
      ...item.quotes,
    ].join('\n'),
    models,
  );
  const known = benefitFacts(
    [old.title, old.valueText, ...old.steps, old.creditValidity, old.claimStart, old.claimEnd].join('\n'),
    models,
  );
  const values = [...seen.numbers].filter((n) => !known.numbers.has(n));
  const priorDates = [...known.dates, ...benefitFacts(entry.quotes.join('\n'), models).dates];
  for (const date of seen.dates)
    if (!priorDates.some((x) => x.md === date.md && (!date.year || x.year === date.year))) values.push(date.key);
  const oldModels = modelSet(old.models);
  for (const m of item.terms?.models ?? []) if ([...modelSet([m])].some((k) => !oldModels.has(k))) values.push(m);
  const requirement = (r: string) => (r.startsWith('member:') ? r : r.split(':')[0]);
  const knownRequirements = new Set(old.requirements.map(requirement));
  for (const r of item.terms?.requirements ?? [])
    if (!['unknown', 'none', 'net'].includes(r) && !knownRequirements.has(requirement(r))) values.push(r);
  return [...new Set(values)];
}
function fallbackZone(item: DutyItem, entries: DutyEntry[], site?: string | null) {
  if (item.terms?.sourceTz?.trim()) return item.terms.sourceTz;
  const zones = new Map<string, number>();
  for (const {
    terms: { sourceTz: z },
  } of entries)
    if (z?.trim()) zones.set(z, (zones.get(z) ?? 0) + 1);
  const preferred = [...zones].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (preferred) return preferred;
  const mainland =
    [site, item.sourceUrl].some((u) => u && URL.canParse(u) && new URL(u).hostname.endsWith('.cn')) ||
    /中国大陆|中国内地|大陆地区|国内版|国区|中国区|人民币|微信支付|支付宝|中国大陆手机号|备案|国内服务|mainland china/i.test(
      [item.title, item.text, ...item.quotes].join(' '),
    );
  return mainland ? 'Asia/Shanghai' : 'America/Los_Angeles';
}
/** Sanitize answer in place so the program and Worker persist only the evidence and edits that survived. */
export function checkAnswer({
  item,
  answer: a,
  entries,
  pages,
  site,
}: {
  item: DutyItem;
  answer: DutyAnswer;
  entries: DutyEntry[];
  pages: DutyPage[];
  today: string;
  site?: string | null;
}): string[] {
  if (a.verdict === 'park') return [];
  const errors: string[] = [],
    entry = entries.find((e) => e.id === a.entryId && e.status !== 'rejected'),
    fresh = a.verdict === 'new',
    edit = ['update', 'ended'].includes(a.verdict);
  const official = pages.filter((p) => p.official && page(p.url) && page(p.url) === page(a.officialUrl)),
    quotes: string[] = [],
    changed = ASPECTS.filter((k) => a.aspects[k].state === 'changed');
  if ((edit || fresh) && !official.length) errors.push('official_page_missing');
  if (edit || fresh || item.kind === 'offer') {
    for (const snippet of a.snippets) if (official.some((p) => pageContains(p.text, snippet))) quotes.push(snippet);
    if (!quotes.length) errors.push('snippets_missing');
  }
  for (const k of ASPECTS) {
    const { quote, now, state } = a.aspects[k];
    if (edit && state === 'changed' && (!quote?.trim() || !now?.trim())) errors.push('quote_missing:' + k);
    if (quote) {
      if (!(edit || fresh || item.kind === 'offer' ? official : pages).some((p) => pageContains(p.text, quote))) {
        a.aspects = { ...a.aspects, [k]: { ...a.aspects[k], quote: null } };
        if (edit && state === 'changed') errors.push('quote_not_on_page:' + k);
      } else quotes.push(quote);
    }
  }
  if ((edit || a.verdict === 'same') && (!entry || (edit && entry.status === 'pending'))) errors.push('entry_unknown');
  if (a.verdict === 'same') {
    if (changed.length) errors.push('aspect_changed');
    if (entry) {
      const facts = newFacts(item, entry);
      a.explained = a.explained.filter((x) => facts.includes(x.fact) && Array.from(x.why.trim()).length >= 6);
      for (const fact of facts) if (!a.explained.some((x) => x.fact === fact)) errors.push('new_facts:' + fact);
    }
  }
  if (a.verdict === 'reject' && (!a.rejectCategory || ['duplicate', 'unverifiable'].includes(a.rejectCategory)))
    errors.push('category_missing');
  if (edit) {
    if (a.fields) {
      a.fields = { ...a.fields };
      for (const k of fields.keyof().options) if (!changed.some((c) => coverage[c].includes(k))) a.fields[k] = null;
    }
    if (!changed.includes('audience')) a.membership = null;
  }
  if (fresh && a.fields && !a.fields.sourceTz?.trim()) a.fields = { ...a.fields, sourceTz: fallbackZone(item, entries, site) };
  const f = a.fields;
  if (a.verdict === 'update' && (!changed.length || (!Object.values(f ?? {}).some((v) => v != null) && !a.membership)))
    errors.push('nothing_changed');
  if (a.verdict === 'ended' && (!changed.includes('available') || !f?.claimEnd || f.endKind !== 'date'))
    errors.push('ended_without_proof');
  if (fresh) {
    for (const k of fields.keyof().options) {
      if (['creditValidity', 'claimStart', 'sourceTz'].includes(k) || (k === 'claimEnd' && f?.endKind !== 'date')) continue;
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
  if (f && (edit || fresh)) {
    const description = [f.title, f.valueText, f.creditValidity].join('\n'),
      steps = (f.steps ?? []).join('\n');
    const old = edit ? entry?.terms : null,
      q = quotes.join('\n'),
      prior = [old?.title, old?.valueText, old?.creditValidity, ...(old?.steps ?? [])].join('\n');
    if (unsafe([description, steps].join('\n').normalize('NFKC'), q, pages, entry)) errors.push('public_text');
    const models = [...(item.terms?.models ?? []), ...(entry?.terms.models ?? []), ...(f.models ?? [])];
    function validateAmounts(body: string, proof: string) {
      if (!body.trim()) return;
      const known = benefitFacts(proof, models),
        candidate = benefitFacts(body, models);
      for (const date of candidate.dates)
        if (
          !known.dates.some((x) => x.md === date.md && (!date.year || !x.year || date.year === x.year)) &&
          !quotedDate(date.year ? date.key : '0-' + date.md, proof)
        )
          errors.push('date_not_quoted:' + date.key);
      for (const n of candidate.numbers) if (!known.numbers.has(n)) errors.push('value_not_quoted:' + n);
    }
    validateAmounts(description, q + '\n' + prior);
    validateAmounts(steps, official.map((p) => p.text).join('\n'));
    for (const m of f.models ?? [])
      if (!foldText(q).includes(foldText(m)) && [...modelSet([m])].some((key) => !modelSet(old?.models).has(key)))
        errors.push('value_not_quoted:' + m);
    for (const k of ['claimStart', 'claimEnd'] as const)
      if (f[k] && f[k] !== old?.[k] && !quotedDate(f[k], q)) errors.push('date_not_quoted:' + f[k]);
  }
  return [...new Set(errors)];
}
