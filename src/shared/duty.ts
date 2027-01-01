import { targets } from './free-models';
import { fillCampaignDeadline, launchWindow, parseCampaignDuration, personalPeriod } from './campaign-deadline';
import { normalizeMembership, type MembershipRequirement } from './membership';
import { normalizeModelNames } from './model-names';
import { isCloudReset } from './aihot-reset';
import { registrableDomain, sameOrganization } from './domain';
import { platformMentioned } from './lead-scope';
import { officialTier, type OfficialPlatform, type OfficialSource } from './official-review';
import { z } from 'zod';
import { REASON_CATEGORIES, type ReasonCategory } from './screening/types';
import { claimEndAt, OFFER_TYPES } from './lifecycle';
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
  ownDraftId?: string;
  previouslyUnreadable?: boolean;
  backfillAt?: string;
  recheck?: boolean;
  modelReview?: string;
  voteReviewAt?: string;
  eventDay?: string | null;
  durationEnd?: string;
  durationAnchor?: string;
  durationQuote?: string;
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
  withdrawnAt?: string | null;
  upcoming?: boolean;
  cloudReset?: boolean;
  evidenceTier?: string | null;
  id: string;
  code: string;
  status: 'live' | 'ended' | 'pending' | 'rejected';
  url: string | null;
  terms: DutyTerms;
  quotes: string[];
};
export type DutyPage = { url: string; text: string; truncated?: boolean; official: boolean };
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
  pagesToRead: string[];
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
const wireAnswer = z.strictObject({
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
  pagesToRead: list.max(3).default([]),
  snippets: list,
  explained: z.array(z.strictObject({ fact: s, why: s })),
  differs: z.array(z.strictObject({ entryId: s, aspect: z.enum(ASPECTS), why: s })),
  rejectCategory: z.enum(REASON_CATEGORIES).nullable(),
  reason: s,
});
// Keep every property required in the judge schema. A sparse new listing arriving via HTTP
// uses the same nulls as the judge, and still goes through the strict object validator.
const optionalListingFields = Object.fromEntries(
  fields
    .keyof()
    .options.filter((k) => !['title', 'valueText', 'type'].includes(k))
    .map((k) => [k, null]),
);
export const dutyAnswer: z.ZodType<DutyAnswer> = z.preprocess((input) => {
  if (input && typeof input === 'object' && 'verdict' in input && input.verdict !== 'park' && 'pagesToRead' in input)
    input = { ...input, pagesToRead: [] };
  if (
    input &&
    typeof input === 'object' &&
    'verdict' in input &&
    input.verdict === 'new' &&
    'fields' in input &&
    input.fields &&
    typeof input.fields === 'object' &&
    !Array.isArray(input.fields)
  ) {
    return { ...input, fields: { ...optionalListingFields, ...input.fields } };
  }
  return input;
}, wireAnswer);
// The transport parser also accepts legacy field values so the service can explain invalid_fields.
const judgeAnswer = wireAnswer.extend({
  // The strict judge schema requires this list; enforce the bound when parsing.
  pagesToRead: list,
  fields: fields
    .extend({
      type: z.enum(OFFER_TYPES).nullable(),
      modalities: z.array(z.enum(['text', 'image', 'video', 'audio'])).nullable(),
      claimMethod: z.enum(['auto', 'signup', 'app', 'form', 'topup', 'member', 'code']).nullable(),
      audience: z.enum(['new', 'old', 'all', 'unclear']).nullable(),
      endKind: z.enum(['date', 'unknown', 'standing']).nullable(),
      tags: z.array(z.enum(['reset', 'referral', 'discount', 'daily'])).nullable(),
    })
    .nullable(),
});
export function answerJsonSchema(): object {
  const { $schema, ...schema } = z.toJSONSchema(z.strictObject({ answers: z.array(judgeAnswer) }));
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
export type VendorEvidence = { platform: OfficialPlatform; sources: OfficialSource[] };
type EvidenceEntry = Pick<DutyEntry, 'status' | 'url' | 'evidenceTier'>;
function trustedTier(tier?: string | null) {
  return tier === 'site' || tier === 'docs' || tier === 'official' || tier === 'staff' ? tier : null;
}
/** Exact exceptions never grant authority to sibling URLs or to another entry. */
function exactDutyTier(value: string, sources: OfficialSource[], entry?: EvidenceEntry) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.port && !['80', '443'].includes(url.port))
  )
    return null;
  const exact = (address: string | null) => !!address && URL.canParse(address) && new URL(address).href === url.href;
  for (const source of sources) {
    const tier = trustedTier(source.tier);
    if (tier && exact(source.url)) return tier;
  }
  return entry && ['live', 'ended'].includes(entry.status) && exact(entry.url) ? trustedTier(entry.evidenceTier) : null;
}
// Only the watched entry may supply an exception to publication's ordinary URL check.
// Community pages that already pass that check still need an exact registration.
export function dutyOfficialTier(value: string, vendor: VendorEvidence, watched?: EvidenceEntry) {
  const tier = officialTier(value, vendor.platform, vendor.sources);
  if (watched && ['live', 'ended'].includes(watched.status)) {
    const exact = exactDutyTier(value, vendor.sources, watched);
    if (exact) return exact;
  }
  if (!tier) return null;
  return communityPage(new URL(value)) && !exactDutyTier(value, vendor.sources) ? null : tier;
}
function communityPage(url: URL) {
  const host = url.hostname
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).replace(/\/+/g, '/').toLowerCase();
  } catch {
    return true;
  }
  return (
    host === 'news.qq.com' ||
    /^(bbs|forums?|community|discuss)\./.test(host) ||
    (host === 'cloud.tencent.com' && /^\/developer\/(article|column|ask)(\/|$)/.test(path)) ||
    (host === 'developer.aliyun.com' && /^\/(article|ask)(\/|$)/.test(path)) ||
    (host === 'developer.volcengine.com' && /^\/articles(\/|$)/.test(path))
  );
}
export type DutyPlatform = OfficialPlatform & { sources: OfficialSource[] };
// Body mentions may suggest search candidates, never the issuer of an unregistered URL.
export function mentionedVendors(item: DutyItem, platforms: DutyPlatform[], issuerOnly = false) {
  const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
  const title = normalize(item.title);
  const prefix = /^([^:]{1,29}):(?!\/\/)/u.exec(title)?.[1]?.trim();
  if (!issuerOnly && !prefix) {
    const hints = platforms.filter((p) => platformMentioned(title, p));
    return hints.length ? hints : platforms.filter((p) => platformMentioned(item.text, p));
  }

  const subject = normalize((prefix ?? title).replace(/[【】\[\]]/gu, ' '));
  if (prefix && /^(?:[a-z0-9-]+\.)+[a-z]{2,}\.?$/i.test(subject)) {
    const host = (value: string) => value.replace(/^www\./, '').replace(/\.$/, '');
    return platforms.filter((p) => p.site && URL.canParse(p.site) && host(new URL(p.site).hostname) === host(subject));
  }
  // Preserve spaces in full names (Standard Compute), and prefer a longer matching product name.
  let longest = 0;
  const matches: DutyPlatform[] = [];
  for (const p of platforms) {
    const names = [p.name, ...normalize(p.name).split(/[()\/·]/u), ...(p.aliases ?? [])];
    for (const name of new Set(names.map(normalize))) {
      if (!name || name.length < longest || !subject.startsWith(name)) continue;
      if (prefix && name !== subject) continue;
      if (/[a-z0-9]$/i.test(name) && /^[a-z0-9]/i.test(subject.slice(name.length))) continue;
      if (name.length > longest) matches.length = 0;
      longest = name.length;
      if (!matches.includes(p)) matches.push(p);
    }
  }
  return matches;
}

/** Registered evidence takes priority. A named issuer still needs independent page verification. */
export function leadVendor(item: DutyItem, address: string, current: string | null, platforms: DutyPlatform[]): string | null {
  if (!URL.canParse(address)) return null;
  const url = new URL(address),
    text = item.title + ' ' + item.text;
  // A watch-only source is still a known issuer, never a new-vendor suggestion.
  // This only selects the vendor. Publication must independently pass dutyOfficialTier.
  const matches = platforms.filter(
    (p) => dutyOfficialTier(address, { platform: p, sources: p.sources ?? [] }) || exactDutyTier(address, p.sources ?? []),
  );
  if (item.kind === 'lead' && !matches.length) {
    const known = mentionedVendors(item, platforms, true);
    return known.length === 1 ? known[0].id : null;
  }
  if (matches.some((p) => p.id === current)) return current;
  const named = matches.filter((p) => platformMentioned(text, p));
  const choices = named.length ? named : matches;
  function specificity(p: DutyPlatform) {
    let score = 0;
    for (const link of [p.site, ...(p.sources ?? []).filter((s) => s.tier !== 'lead').map((s) => s.url)]) {
      if (!link || !URL.canParse(link)) continue;
      const base = new URL(link),
        host = base.hostname.replace(/^www\./, '');
      if (url.hostname !== host && !url.hostname.endsWith('.' + host)) continue;
      const prefix = base.pathname.replace(/\/$/, '');
      score = Math.max(
        score,
        host.length + (url.pathname === prefix || url.pathname.startsWith(prefix + '/') ? prefix.length : 0),
      );
    }
    return score;
  }
  return (
    choices.map((p) => ({ id: p.id, score: specificity(p) })).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0]
      ?.id ?? null
  );
}
// Evidence for an admission suggestion only. It never grants a publication tier.
export function admissionPage(original: string, final: string) {
  if (
    ![original, final].every(
      (value) => URL.canParse(value) && /^https?:$/.test(new URL(value).protocol) && !communityPage(new URL(value)),
    )
  )
    return false;
  const from = new URL(original).hostname,
    to = new URL(final).hostname;
  return registrableDomain(from) === registrableDomain(to) && sameOrganization(from, to) && sameOrganization(to, from);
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
    .filter((e) => e.id !== item.ownDraftId)
    .map((e) => ({ e, r: rank(item, e) }))
    .sort((a, b) => b.r - a.r)
    .slice(0, n)
    .map((x) => x.e);
}
/** Keep the full IDs used by entryId. Share one compact directory across a vendor batch. */
export function dutyDirectory(entries: DutyEntry[], today: string) {
  const since = new Date(Date.parse(today) - 60 * 86400000).toISOString().slice(0, 10);
  const rows = entries.flatMap((e) => {
    if (e.status !== 'live' && e.status !== 'ended') return [];
    const end = e.withdrawnAt?.slice(0, 10) ?? e.terms.claimEnd;
    if (e.status === 'ended' && (!end || end < since || end > today)) return [];
    const order = e.status === 'ended' ? 2 : e.upcoming || (e.terms.claimStart && e.terms.claimStart > today) ? 1 : 0;
    const line = [
      e.id,
      e.terms.title.replace(/[\r\n｜|]+/g, ' '),
      end || (e.terms.endKind === 'standing' ? '常驻' : '未知'),
      ['在领', '即将开始', '已结束'][order],
    ].join('｜');
    return [{ order, end: end ?? '', line }];
  });
  return rows
    .sort((a, b) => a.order - b.order || (a.order === 2 ? b.end.localeCompare(a.end) : 0))
    .slice(0, 150)
    .map((r) => r.line);
}

export type OtherVendorMatch = { id: string; title: string; vendor: string };
const freeTypes = new Set(['free', 'standing', 'trial', 'new']);
function explainedDifference(a: DutyAnswer, id: string, title: string) {
  const titles = [title, a.fields?.title ?? ''].map(foldText).filter(Boolean);
  return a.differs.some((d) => {
    if (d.entryId !== id) return false;
    const why = foldText(d.why);
    if (Array.from(why).length < 12) return false;
    // Quoting either title (even repeatedly or with punctuation) is not a distinction.
    const distinction = titles.reduce((rest, t) => rest.replaceAll(t, ''), why);
    return (
      !titles.some((t) => t.includes(why)) &&
      !/^(?:与|和|或|而|不同|区别|新条目|老条目|旧条目|标题|是|为|vs)*$/u.test(distinction)
    );
  });
}

function unexplained(item: DutyItem, a: DutyAnswer, entries: DutyEntry[], other: OtherVendorMatch[]) {
  const f = a.fields;
  const proposed = f?.title
    ? { platformId: item.platformId ?? '', title: f.title, valueText: f.valueText ?? item.text, models: f.models ?? [] }
    : null;
  const numbers = benefitFacts([f?.title, f?.valueText].join(' '), f?.models ?? []).numbers;
  const models = modelSet(f?.models ?? []);
  const official = page(a.officialUrl);
  const suspects = entries.flatMap((e) => {
    const old = e.terms;
    const title = textSimilarity(f?.title || item.title, old.title);
    const previous = modelSet(old.models);
    const subset =
      models.size > 0 &&
      freeTypes.has(f?.type ?? '') &&
      freeTypes.has(old.type) &&
      [...models].every((m) => previous.has(m));
    const shared =
      f?.type === old.type &&
      numbers.size > 0 &&
      [...benefitFacts(old.title + ' ' + old.valueText, old.models ?? []).numbers].some(
        (n) => Number(n) >= 20 && numbers.has(n),
      );
    const samePage = !!official && page(e.url) === official;
    const same = !!proposed && samePerk(proposed, { platformId: proposed.platformId, ...old });
    // An English lead title can rank unrelated entries first. Prefer the proposed Chinese terms.
    if (!(samePage || same || title >= 0.4 || shared || subset || rank(item, e) >= 2)) return [];
    return [
      { id: e.id, title: old.title, score: title + Number(samePage) + Number(same) + Number(shared) + Number(subset) },
    ];
  });
  // Bound the shortlist before filtering explanations: a correct reply must not unlock another five.
  return [...suspects, ...other.map((e) => ({ ...e, score: 10 }))]
    .sort((x, y) => y.score - x.score || x.id.localeCompare(y.id))
    .slice(0, 5)
    .filter((e) => !explainedDifference(a, e.id, e.title))
    .map((e) => 'similar_unexplained:' + e.id);
}

const coverage: Record<Aspect, string[]> = {
  amount: ['title', 'valueText', 'creditValidity', 'tags'],
  models: ['models', 'title', 'valueText'],
  audience: ['steps', 'audience', 'requirements', 'title', 'valueText'],
  claim: ['claimMethod', 'steps', 'requirements'],
  deadline: ['claimStart', 'claimEnd', 'endKind', 'sourceTz', 'creditValidity', 'title', 'valueText'],
  available: ['claimEnd', 'endKind', 'title'],
};
/** Instructions can number their steps or describe a code without stating a benefit quantity. */
export function stepFactText(step: string) {
  return step.normalize('NFKC')
    .replace(/^\s*(?:(?:第\s*\d{1,2}\s*步|步骤\s*\d{1,2}(?!\d)|step\s+\d{1,2}\b)\s*[:.、]?|\d{1,2}[.)、](?!\d))\s*/i, '')
    .replace(/(?<![\d.])\d{1,2}\s*(?=位(?:数)?(?:的)?(?:短信|邮箱)?验证码|[- ]digit (?:verification|security) code\b)/gi, '');
}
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
function unsafe(body: string, q: string, pages: DutyPage[], entry?: DutyEntry, prior = '') {
  const url = /https?:\/\/[^\s，。；、！？「」【】（）<>“”]+/gi;
  const domain = /\b(?:[\w-]+\.)+[a-z]{2,}\b/gi;
  const promo = /(?:兑换码|优惠码|\bcode\b)\s*[:：]?\s*([a-z0-9]{5,})/gi;
  const urls = new Set(prior.match(url));
  const domains = new Set(prior.match(domain));
  const codes = new Set([...prior.matchAll(promo)].map((m) => m[1]));
  body = body.replace(url, (value) => (urls.has(value) ? ' ' : value)).normalize('NFKC');
  const hosts = [...pages.filter((p) => p.official).map((p) => p.url), entry?.url].flatMap((u) =>
    u && URL.canParse(u) ? [new URL(u).hostname] : [],
  );
  const mentioned = new Set(
    pages.filter((p) => p.official).flatMap((p) => p.text.toLowerCase().match(/\b(?:[\w-]+\.)+[a-z]{2,}\b/g) ?? []),
  );
  for (const [raw] of body.matchAll(domain)) {
    const host = raw.toLowerCase();
    if (!domains.has(raw) && !mentioned.has(host) && !hosts.some((h) => h === host || host.endsWith('.' + h))) return host;
  }
  for (const [, code] of body.matchAll(promo)) if (!codes.has(code) && !q.includes(code)) return code;
  return /https?:\/\/[^\s]+|https?:|[\w.-]+@[\w.-]+|\+?\d(?:[ ()-]*\d){9,}|加\s*(?:微信|QQ)|加群|进群|微信号|QQ\s*(?:群|\d{5,})/i.exec(
    body.replace(/\d{4}-\d\d-\d\d/g, ' '),
  )?.[0];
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
type DateFact = { raw: string; key: string; year: string; md: string };
/** Keep calendar facts separate: a known amount of 15 does not prove a December 15 deadline. */
export function benefitFacts(text: string, models: string[]) {
  let body = text.normalize('NFKC');
  const dates: DateFact[] = [];
  function date(raw: string, y: string | undefined, m: number, d: number) {
    if (m < 1 || m > 12 || d < 1 || d > 31) return raw;
    const md = String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    dates.push({ raw, key: y ? y + '-' + md : md, year: y ?? '', md });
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
const wordValues = new Map(
  'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'
    .split(' ')
    .map((word, i) => [word, i + 1] as const),
);
wordValues.set('thirty', 30).set('fifty', 50).set('hundred', 100);
function evidenceFacts(text: string, models: string[]) {
  const facts = benefitFacts(text, models);
  for (const match of text.toLowerCase().matchAll(/\b[a-z]+\b/g)) {
    const n = wordValues.get(match[0]);
    if (n) facts.numbers.add(String(n));
  }
  return facts;
}
const mentionsPerk = (text: string) => /免费|赠|送|额度|积分|领取|试用|会员|限免|重置|free|credit|token|quota|trial/i.test(text);
export function benefitExcerpt(snippets: string[]) {
  return snippets.find((s) => mentionsPerk(s) || /体验|bonus|no cost/i.test(s)) ?? snippets[0];
}
function newFacts(item: DutyItem, entry: DutyEntry) {
  const old = entry.terms,
    models = [...old.models, ...(item.terms?.models ?? [])];
  const article =
    item.kind === 'lead'
      ? item.text
          .split(/[。！？!?\n]|[.](?!\d)/)
          .filter(mentionsPerk)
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
  return isMainland(item, site) ? 'Asia/Shanghai' : 'America/Los_Angeles';
}
function isMainland(item: DutyItem, site?: string | null) {
  return (
    [site, item.sourceUrl].some((u) => u && URL.canParse(u) && new URL(u).hostname.endsWith('.cn')) ||
    /中国大陆|中国内地|大陆地区|国内版|国区|中国区|人民币|微信支付|支付宝|中国大陆手机号|备案|国内服务|mainland china/i.test(
      [item.title, item.text, ...item.quotes].join(' '),
    )
  );
}
function listingFields(f: NonNullable<DutyAnswer['fields']>, item: DutyItem, entries: DutyEntry[], site?: string | null) {
  const own = item.terms;
  const fallback = isMainland(item, site) ? 'none' : 'net';
  const req = f.requirements?.length ? f.requirements : own?.requirements?.length ? own.requirements : [fallback];
  const requirements = [...new Set(req.map((x) => (x === 'unknown' ? fallback : x)))];
  return {
    ...f,
    modalities: f.modalities?.length ? f.modalities : own?.modalities?.length ? own.modalities : ['text'],
    models: f.models ?? own?.models ?? [],
    tags: f.tags ?? own?.tags ?? [],
    steps: f.steps ?? own?.steps ?? [],
    audience: f.audience?.trim() || own?.audience || 'unclear',
    claimMethod: f.claimMethod?.trim() || own?.claimMethod || 'signup',
    requirements: requirements.length > 1 ? requirements.filter((x) => x !== 'none') : requirements,
    claimStart: f.claimStart ?? own?.claimStart ?? null,
    claimEnd: f.claimEnd ?? own?.claimEnd ?? null,
    creditValidity: f.creditValidity ?? own?.creditValidity ?? null,
    endKind: f.endKind?.trim() || own?.endKind || 'unknown',
    sourceTz: f.sourceTz?.trim() || fallbackZone(item, entries, site),
  };
}
const instant = z.union([z.iso.datetime({ offset: true }), z.iso.datetime({ offset: true, precision: -1 })]);
export function dutyDeadline(end: string | null | undefined, sourceTz: string) {
  if (!end) return null;
  if (instant.safeParse(end).success) return new Date(end);
  if (!z.iso.date().safeParse(end).success) return null;
  try {
    return claimEndAt({ type: 'free', claimStart: null, claimEnd: end, endKind: 'date', sourceTz, lastVerifiedAt: null });
  } catch {
    return null;
  } // The offer validator reports invalid issuer zones.
}
function dateSupported(key: string, proof: string, known: DateFact[]) {
  const md = key.slice(-5),
    year = key.length === 10 ? key.slice(0, 4) : '';
  const matching = known.filter((x) => x.md === md);
  if (matching.length) return matching.some((x) => !year || !x.year || x.year === year);
  return quotedDate(year ? key : '0-' + md, proof);
}
const reviewDateNote = /官方没写结束日期，按核对日 (\d{4}-\d\d-\d\d) 记录。/;
const durationNote = /按官方活动时长推算，截止日为 \d{4}-\d\d-\d\d。/;
const stopped =
  /结束|下线|停止|终止|(?<!随时)取消|关闭|失效|过期|领完|抢光|售罄|名额已满|不再(?:提供|接受|支持|发放)|\b(?:ended|over(?!\s+(?:[$\d]|the\b|a\b|one\b))|expired|closed(?![-\s]+beta)|discontinued|retired|sunset|shut down|no longer (?:available|offered|accepting|supported)|not accepting|sold out|fully claimed|is (?:now )?full)\b/i;
const uncertainEnd =
  /(?:将|未|永不|不会|没有|并非|尚不).{0,8}(?:结束|下线|停止|终止|取消|关闭|失效|过期|领完|抢光|售罄)|结束(?:时间|日期).{0,12}(?:待定|未定|另行|公告|未确认|将)|\b(?:will|never|not|hasn['’]t|isn['’]t)\s+(?:yet\s+|be\s+)?(?:end(?:ed)?|over|expir(?:e[ds]?|ing)|closed?|discontinued|retired|sunset|shut down|sold out|fully claimed|full)\b/i;
const modelCharge =
  /收费|付费|按量计费|扣积分|(?:需要?|必须|要).{0,8}(?:订阅|积分)|\b(?:paid|(?:uses?|costs?)\s+(?:\d+\s+)?credits?|(?:requires?|needs?)\s+(?:an?\s+)?(?:active\s+)?(?:[\w.-]+\s+){0,3}(?:subscription|credits?|payment))\b/i;

// Conditions on a user's balance or account do not end the public offer.
const conditional =
  /如果|一旦|直到|未使用|剩余|计费周期|耗尽|用完|(?:结束|失效|过期|关闭|停止|取消|下线)[后时]|[后时]\s*(?:[,，]|自动|将|即|会|失效|过期|关闭|结束|停止)|(?:天|日|小时|周|个月|年|发放|领取|开通|订阅|购买|取消|到期|用尽)后|\b(?:if|once|when|after|until|unless|your|unused|remaining|billing (?:cycle|period|month)|rolls? over)\b/i;
const paywall =
  /已(?:改为|转为|转)?收费|不再免费|仅限付费会员|(?:必须|须|需要?)(?:付费|订阅)才能|\b(?:now paid|no longer free|requires? (?:a paid plan|(?:an? )?subscription|payment)|you(?:['’]ll)? need an active (?:[\w.-]+ ){0,3}subscription)\b/i;
function requiresPayment(sentence: string) {
  return paywall.test(sentence) &&
    !/免费|不必|不需|无需|\b(?:free|not|never|doesn['’]t)\b/i.test(sentence.replace(/不再免费|no longer free/gi, ''));
}
const sentences = (quote: string) => quote.split(/[。；;!?\n]|\.\s/);

function calendarDay(d: DateFact, start: string | null | undefined, approved: string | null) {
  if (d.year) return z.iso.date().safeParse(d.key).success ? d.key : null;
  if (!start) return approved?.endsWith('-' + d.md) ? approved : null;
  // First occurrence after the start, including a leap day after a non-leap year.
  if (!z.iso.date().safeParse(start).success) return null;
  const year = Number(start.slice(0, 4));
  for (let y = year; y <= year + 8; y++) {
    const date = String(y) + '-' + d.md;
    if (date > start && z.iso.date().safeParse(date).success) return date;
  }
  return null;
}
function linkedDeadline(quote: string, d: DateFact) {
  const at = quote.indexOf(d.raw);
  if (at < 0) return false;
  const before = quote.slice(0, at),
    after = quote.slice(at + d.raw.length);
  return (
    /(?:\b(?:until|through|ends?|ended|expires?|expired|closed)(?:\s+on)?|截止(?:到|至)?|截至|至|(?:结束|下线|停止|终止|关闭|失效|过期)(?:于|日期为)?)\s*[:：]?\s*$/i.test(
      before,
    ) ||
    /^\s*(?:\d{1,2}(?::\d{2}(?::\d{2})?|[点时])\s*)?(?:正式|已)?(?:截止|结束|下线|停止|终止|取消|关闭|失效|过期|\b(?:ends?|ended|expired|closed)\b)/i.test(
      after,
    )
  );
}
function offerEnd(item: DutyItem, old: DutyTerms, quote: string, pages: DutyPage[], today: string) {
  quote = quote.normalize('NFKC');
  const day = old.claimStart || item.eventDay;
  const dates = benefitFacts(quote, old.models).dates;
  const deadlines = dates.filter((d) => linkedDeadline(quote, d));
  if (
    personalPeriod.test(quote) ||
    /延长|延期|\bextended\b/i.test(quote) ||
    /(?:尚未|并未|永不)(?:结束|停止|关闭|过期|下线)|\b(?:not|never)\s+(?:yet\s+)?(?:ended|expired|closed)\b/i.test(quote)
  )
    return null;
  if (deadlines.length) {
    const date = deadlines.length === 1 && calendarDay(deadlines[0], day, old.claimEnd);
    return date && date < today ? { source: 'explicit', date } : null;
  }
  if (uncertainEnd.test(quote)) return null;
  if (stopped.test(quote)) {
    if (!sentences(quote).some((s) => stopped.test(s) && !conditional.test(s))) return null;
    // An earlier activation date can coexist with "Ended" without being the cutoff.
    const allPast = dates.every((d) => {
      const date = calendarDay(d, day, old.claimEnd);
      return date && date < today;
    });
    return allPast ? { source: 'explicit' } : null;
  }
  if (
    item.durationEnd &&
    item.durationQuote &&
    (pageContains(quote, item.durationQuote) || (pageContains(item.durationQuote, quote) && parseCampaignDuration(quote)))
  )
    return item.durationEnd < today ? { source: 'duration', date: item.durationEnd } : null;
  // The original excerpt may omit the duration. Only use the checked quote and the
  // stored start, publication time or evidence post timestamp supplied by work().
  if (item.durationAnchor && !old.claimEnd && item.sourceUrl && !item.durationEnd) {
    const { claimEnd: date } = fillCampaignDeadline({
      type: old.type, sourceTz: old.sourceTz, endKind: old.endKind, claimEnd: old.claimEnd,
      publishedAt: item.durationAnchor, evidence: { url: item.sourceUrl, tier: 'official', excerpts: { validity: quote } },
    }, 'duty');
    if (date) return date < today ? { source: 'duration', date } : null;
  }
  if (launchWindow.test(quote) || /试用|\btrial\b/i.test(quote)) return null;
  const once = /一次性|单次|\bone[- ]time\b/i.test(quote);
  const event = /发放|重置|赠送|场次|单场|场直播|\b(?:reset|granted|issued|event|webinar)\b/i.test(quote);
  const datedEvent =
    /仅限今[日天]|\btoday only\b/i.test(quote) ||
    ((event || once) && (/今天|今日|当天|\btoday\b/i.test(quote) || dates.length === 1));
  const perRecipient =
    /每(?:人|个?账[户号]|家企业|个?用户)|新用户注册|\b(?:each|every|per)\s+(?:user|account|company|business|organization|startup)\b/i.test(
      quote,
    );
  if (!['new', 'trial', 'standing', 'apply', 'topup'].includes(old.type) && (datedEvent || (once && !perRecipient))) {
    const date = dates.length === 1 && dates[0].year ? dates[0].key : day;
    return date &&
      z.iso.date().safeParse(date).success &&
      date < today &&
      (!dates.length || dateSupported(date, quote, dates))
      ? { source: 'event', date }
      : null;
  }
  if (
    once ||
    dates.length ||
    /无需付费|不收费|无需订阅|不扣积分|不需要?订阅|无需积分|\b(?:no|without)\s+(?:subscription|payment|credits?)\b/i.test(
      quote,
    )
  )
    return null;

  // An absent name only proves removal on a complete list. A partial change belongs in update.
  const names = old.models.map(foldText).filter(Boolean);
  if (!names.length) {
    const ended = quote.split(/[。!?\n]|\.\s/).some((s) => !conditional.test(s) && (/已停用/.test(s) || requiresPayment(s)));
    return ended ? { source: 'explicit' } : null;
  }
  const body = pages.map((p) => foldText(p.text));
  const present = names.filter((name) => body.some((text) => text.includes(name)));
  if (pages.some((p) => p.truncated) && present.length !== names.length) return null;
  if (!present.length) {
    if (
      parseCampaignDuration(quote) ||
      !/免费|\bfree\b/i.test(quote) ||
      /不再免费|no longer free|not free/i.test(quote) ||
      !pages.some((p) => p.text.split(/\r?\n/).some((row) => row.includes(quote) || pageContains(row, quote)))
    )
      return null;
  } else {
    const removed = /停用|下架|移除|不再免费|\b(?:removed|disabled|no longer free)\b/i;
    if (
      !sentences(quote).some(
          (sentence) =>
            (removed.test(sentence) || modelCharge.test(sentence)) &&
            !/不收费|无需付费|仍免费|\b(?:still free|not paid|not removed)\b/i.test(sentence) &&
            !/免费|\bfree\b/i.test(sentence.replace(/不再免费|从免费(?:模型)?(?:名单|列表)|no longer free|removed from (?:the )?free/gi, '')) &&
            present.every((name) => foldText(sentence).includes(name)),
        )
    )
      return null;
  }
  return { source: 'list' };
}
function endedDate(
  answer: DutyAnswer,
  old: DutyTerms | undefined,
  quotes: string[],
  today: string,
  proofType?: { source: string; date?: string },
) {
  if (proofType?.date) return { date: proofType.date, source: proofType.source };
  const proof = quotes.join('\n'),
    known = benefitFacts(proof, []).dates;
  const date = answer.fields?.claimEnd;
  // The program and Worker both check the same answer. A review-day fallback is never fresh evidence.
  if (date && reviewDateNote.exec(answer.reason)?.[1] !== date) {
    const isInstant = instant.safeParse(date).success;
    const day = isInstant ? new Date(date).toLocaleDateString('sv-SE', { timeZone: old?.sourceTz || 'UTC' }) : date;
    if (z.iso.date().safeParse(day).success && day <= today && dateSupported(date.slice(0, 10), proof, known))
      return { date, source: 'field' };
  }
  const stated = new Set(
    [answer.aspects.deadline.now, answer.aspects.available.now]
      .flatMap((text) => benefitFacts(text ?? '', []).dates)
      .filter((d) => d.year && z.iso.date().safeParse(d.key).success)
      .map((d) => d.key),
  );
  const [only] = stated;
  if (stated.size === 1 && only <= today && dateSupported(only, proof, known)) return { date: only, source: 'aspect' };
  if (old?.claimEnd && old.claimEnd <= today && z.iso.date().safeParse(old.claimEnd).success)
    return { date: old.claimEnd, source: 'approved' };
  return { date: today, source: 'review' };
}
// Moving a verbatim restriction to the last step must preserve every existing instruction.
export function appendedRestriction(before: string[], after: string[] | null, description: string | null) {
  const last = after?.at(-1)?.trim();
  return (
    !!last && !!description?.includes(last) && after?.length === before.length + 1 && before.every((step, i) => after[i] === step)
  );
}

/** Sanitize answer in place so the program and Worker persist only the evidence and edits that survived. */
export function checkAnswer({
  otherVendors = [],
  item,
  answer: a,
  entries,
  pages,
  site,
  vendor,
  today,
}: {
  item: DutyItem;
  answer: DutyAnswer;
  otherVendors?: OtherVendorMatch[];
  entries: DutyEntry[];
  pages: DutyPage[];
  today: string;
  site?: string | null;
  vendor?: VendorEvidence | null;
}): string[] {
  if (a.verdict === 'park') return [];
  if (item.kind !== 'offer' && a.verdict === 'reject' && a.rejectCategory === 'wrong_platform') return ['vendor_guess_wrong'];
  entries = entries.filter((e) => e.id !== item.ownDraftId);
  const ending = a.verdict === 'ended';
  const duplicate = a.verdict === 'reject' && a.rejectCategory === 'duplicate';
  const errors: string[] = [],
    entry = entries.find((e) => e.id === a.entryId && (duplicate || e.status !== 'rejected')),
    fresh = a.verdict === 'new',
    edit = ['update', 'ended'].includes(a.verdict);
  const platformId = vendor?.platform.id ?? item.platformId;
  if (entry && (entry.cloudReset || isCloudReset(platformId, entry.terms.tags)) && a.verdict !== 'same' && !duplicate)
    return ['reset'];
  const official = pages.filter((p) => p.official && page(p.url) && page(p.url) === page(a.officialUrl)),
    quotes: string[] = [],
    changed = ASPECTS.filter((k) => a.aspects[k].state === 'changed');
  if ((edit || fresh) && !official.length) {
    const url = a.officialUrl;
    if (url && vendor && dutyOfficialTier(url, vendor) && !pages.some((p) => page(p.url) === page(url) && p.text.trim()))
      errors.push('official_page_unreadable:' + url);
    else errors.push('official_page_missing' + (url && URL.canParse(url) ? ':' + new URL(url).hostname : ''));
  }
  if (edit || fresh || item.kind === 'offer') {
    for (const snippet of a.snippets) if (official.some((p) => pageContains(p.text, snippet))) quotes.push(snippet);
    if (!quotes.length && !ending) errors.push('snippets_missing');
  }
  for (const k of ASPECTS) {
    const { quote, now, state } = a.aspects[k];
    const required = edit && state === 'changed' && !(ending && (k === 'deadline' || k === 'available'));
    if (required && (!quote?.trim() || !now?.trim())) errors.push('quote_missing:' + k);
    if (quote) {
      const proofPages = edit || fresh || item.kind === 'offer' ? official : pages;
      // Short, verbatim ending notices can be shorter than the normal six-character anchor.
      const shortNotice = ending && k === 'available' && item.kind === 'offer' &&
        (stopped.test(quote) || paywall.test(quote) || /已停用/.test(quote));
      if (!proofPages.some((p) => pageContains(p.text, quote) || (shortNotice && p.text.includes(quote)))) {
        a.aspects = { ...a.aspects, [k]: { ...a.aspects[k], quote: null } };
        if (required) errors.push('quote_not_on_page:' + k);
      } else quotes.push(quote);
    }
  }
  if ((edit || duplicate || a.verdict === 'same') && (!entry || (edit && entry.status === 'pending')))
    errors.push('entry_unknown');
  if (a.verdict === 'same' || duplicate) {
    if (changed.length) errors.push('aspect_changed');
    if (entry) {
      const facts = newFacts(item, entry);
      a.explained = a.explained.filter((x) => facts.includes(x.fact) && Array.from(x.why.trim()).length >= 6);
      for (const fact of facts) if (!a.explained.some((x) => x.fact === fact)) errors.push('new_facts:' + fact);
    }
  }
  if (a.verdict === 'reject' && (!a.rejectCategory || a.rejectCategory === 'unverifiable')) errors.push('category_missing');
  const prior =
    edit && entry
      ? [
          entry.terms.title,
          entry.terms.valueText,
          entry.terms.creditValidity,
          entry.terms.claimStart,
          entry.terms.claimEnd,
          ...entry.terms.steps,
        ].join('\n')
      : '';
  const quoted = [...quotes, prior].join('\n');
  if (ending) {
    const endQuote = a.aspects.available.quote;
    const proofType = item.kind === 'offer' && entry && endQuote
      ? offerEnd(item, entry.terms, endQuote, official, today) : undefined;
    if (!changed.includes('available') || !endQuote?.trim() || proofType === null) errors.push('ended_without_proof');
    else {
      if (!quotes.some((q) => a.snippets.includes(q))) a.snippets = [endQuote];
      const { date, source } = endedDate(a, entry?.terms, quotes, today, proofType);
      a.fields = {
        ...(a.fields ?? fields.parse({ ...optionalListingFields, title: null, type: null, valueText: null })),
        claimEnd: date,
        endKind: 'date',
      };
      a.reason = a.reason.replace(reviewDateNote, '').replace(durationNote, '').trim();
      if (source === 'duration') a.reason += ' 按官方活动时长推算，截止日为 ' + date + '。';
      if (source === 'review') a.reason += ' 官方没写结束日期，按核对日 ' + today + ' 记录。';
    }
  }
  if (edit) {
    if (a.fields) {
      a.fields = { ...a.fields };
      // A documentation page can lag the price API. Keep other verified edits, including copy.
      if (entry && Object.values(targets).includes(entry.id)) a.fields.models = null;
      for (const k of fields.keyof().options) {
        if (ending && k === 'claimStart') {
          if (entry?.terms.claimStart) a.fields.claimStart = null;
          continue;
        }
        if (changed.some((c) => coverage[c].includes(k))) continue;
        if (a.verdict === 'update' && changed.includes('claim') && (k === 'title' || k === 'valueText')) continue;
        if (
          k === 'type' &&
          a.verdict === 'update' &&
          entry?.terms.type === 'standing' &&
          a.fields.endKind === 'unknown' &&
          (changed.includes('deadline') || changed.includes('available'))
        )
          continue;
        if (
          k === 'steps' &&
          a.verdict === 'update' &&
          a.fields.valueText &&
          entry &&
          changed.some((c) => coverage[c].includes('valueText')) &&
          appendedRestriction(entry.terms.steps, a.fields.steps, entry.terms.valueText)
        )
          continue;
        a.fields[k] = null;
      }
    }
    if (!changed.includes('audience')) a.membership = null;
  }
  if (fresh && a.fields) a.fields = listingFields(a.fields, item, entries, site);
  const f = a.fields;
  if ((fresh || edit) && f?.tags?.includes('reset')) {
    if ((fresh ? f.type : entry?.terms.type) !== 'perk') f.tags = f.tags.filter((tag) => tag !== 'reset');
    else if (isCloudReset(platformId, f.tags)) errors.push('reset');
  }
  if (a.verdict === 'update' && (!changed.length || (!Object.values(f ?? {}).some((v) => v != null) && !a.membership)))
    errors.push('nothing_changed');

  if (fresh) {
    for (const k of ['title', 'valueText', 'type'] as const)
      if (!f?.[k]?.trim() || (k === 'type' && !OFFER_TYPES.some((t) => t === f.type))) errors.push('incomplete:' + k);
    errors.push(...unexplained(item,a,entries,otherVendors));
  }
  if (f && (edit || fresh)) {
    const old = edit ? entry?.terms : null;
    const proof = [...official.map((p) => p.text), ...quotes, prior].join('\n');
    const folded = foldText(proof),
      previous = modelSet(old?.models);
    const supported = (m: string) =>
      !!foldText(m) && (folded.includes(foldText(m)) || [...modelSet([m])].some((k) => previous.has(k)));
    const models = [...(item.terms?.models ?? []), ...(old?.models ?? []), ...(f.models ?? [])].filter(supported);
    const known = evidenceFacts(proof, models);
    function missing(body: string, source = proof, evidence = known) {
      const result: string[] = [],
        facts = benefitFacts(body, models);
      for (const date of facts.dates)
        if (!dateSupported(date.key, source, evidence.dates)) result.push('date_not_quoted:' + date.key);
      for (const n of facts.numbers) if (!evidence.numbers.has(n)) result.push('value_not_quoted:' + n);
      return result;
    }
    if (fresh && f.creditValidity) {
      const facts = benefitFacts(f.creditValidity, models);
      if (
        missing(f.creditValidity).length ||
        (!facts.numbers.size && !facts.dates.length && !foldText(proof).includes(foldText(f.creditValidity)))
      )
        f.creditValidity = null;
    }
    const body = [f.title, f.valueText, f.creditValidity, ...(f.steps ?? [])].join('\n');
    const offending = unsafe(body, quotes.join('\n'), pages, entry, prior);
    if (offending) errors.push('public_text:' + offending);
    const steps = f.steps ?? [];
    errors.push(...missing(a.verdict === 'update'
      ? [f.title, f.valueText, f.creditValidity, ...steps.map(stepFactText)].join('\n')
      : body));
    // A change may span several verified excerpts. Numbers on unrelated parts of the page do not count.
    if (edit && (changed.includes('amount') || changed.includes('deadline'))) {
      const confirmed = evidenceFacts(quoted, models);
      for (const key of ['amount', 'deadline'] as const) {
        // endedDate already resolved the cutoff. Keep both original guesses so an
        // ambiguous pair stays ambiguous when the Worker repeats the program's check.
        const aspect = a.aspects[key];
        if (aspect.state !== 'changed') continue;
        for (const issue of missing(aspect.now ?? '', quoted, confirmed)) {
          if (ending && key === 'deadline' && issue.startsWith('date_not_quoted:')) continue;
          errors.push(issue);
        }
      }
      const introduced = benefitFacts([f.title, f.valueText, f.creditValidity].join('\n'), models);
      if (changed.includes('amount'))
        for (const n of introduced.numbers) if (!confirmed.numbers.has(n)) errors.push('value_not_quoted:' + n);
      if (changed.includes('deadline'))
        for (const date of introduced.dates)
          if (!dateSupported(date.key, quoted, confirmed.dates)) errors.push('date_not_quoted:' + date.key);
    }
    if (fresh) f.models = (f.models ?? []).filter(supported);
    else for (const m of f.models ?? []) if (!supported(m)) errors.push('value_not_quoted:' + m);
    const deadlineProof = edit ? quoted : proof;
    const dates = deadlineProof === proof ? known.dates : benefitFacts(deadlineProof, models).dates;
    for (const k of ['claimStart', 'claimEnd'] as const) {
      const value = f[k];
      if (ending && k === 'claimEnd') continue;
      if (k === 'claimEnd' && value?.includes('T') && !instant.safeParse(value).success) {
        errors.push('invalid_fields:claimEnd 请使用带时区的 ISO 时间');
        continue;
      }
      const date = k === 'claimEnd' && value && instant.safeParse(value).success ? value.slice(0, 10) : value;
      if (date && value !== old?.[k] && (!z.iso.date().safeParse(date).success || !dateSupported(date, deadlineProof, dates))) {
        if (fresh) {
          f[k] = null;
          if (k === 'claimEnd') f.endKind = 'unknown';
        } else errors.push('date_not_quoted:' + value);
      }
    }
    if (fresh && !f.claimEnd && f.endKind === 'date') f.endKind = 'unknown';
  }
  return [...new Set(errors)];
}

type ScoredFields = Partial<{ [K in keyof DutyTerms]: DutyTerms[K] | null }> & {
  evidence?: unknown;
  membershipRequirement?: MembershipRequirement | null;
};

function requirementCodes(values: string[]) {
  const codes = values.map((v) => v.split(':')[0]).filter((v) => v !== 'none' && v !== 'unknown');
  return [...new Set(codes)].sort().join(',');
}

function copyNumbers(fields: ScoredFields, models: string[]) {
  return benefitFacts(
    [fields.title, fields.valueText, fields.creditValidity, ...(fields.steps ?? [])].join('\n'),
    models,
  ).numbers;
}

/** Moving a number to a step or validity note still preserves the original fact. */
export function lostHeadlineNumbers(before: ScoredFields, after: ScoredFields, models: string[]) {
  const original = benefitFacts([before.title, before.valueText].join('\n'), models).numbers;
  const retained = copyNumbers(after, models);
  return [...original].filter((n) => !retained.has(n));
}

/** Only corrections to facts actually proposed by the editor affect the score. */
export function dutyFactsChanged(verdict: string, proposed: ScoredFields, approved: ScoredFields): boolean {
  for (const key of ['type', 'claimMethod'] as const)
    if (proposed[key] != null && proposed[key] !== approved[key]) return true;
  if (
    proposed.audience != null &&
    proposed.audience !== 'unclear' &&
    approved.audience !== 'unclear' &&
    proposed.audience !== approved.audience
  )
    return true;
  if (proposed.requirements && requirementCodes(proposed.requirements) !== requirementCodes(approved.requirements ?? []))
    return true;
  if (
    proposed.membershipRequirement &&
    (!approved.membershipRequirement ||
      JSON.stringify(normalizeMembership(proposed.membershipRequirement).anyOf) !==
        JSON.stringify(normalizeMembership(approved.membershipRequirement).anyOf))
  )
    return true;
  if (proposed.claimEnd != null && (verdict === 'ended' ? !approved.claimEnd : proposed.claimEnd !== approved.claimEnd))
    return true;
  const models = normalizeModelNames(approved.models ?? []);
  if (normalizeModelNames(proposed.models ?? []).some((m) => !models.includes(m))) return true;
  if (!lostHeadlineNumbers(proposed, approved, models).length) return false;
  const supplied = copyNumbers(proposed, models);
  const reviewed = [proposed.title != null ? approved.title : null, proposed.valueText != null ? approved.valueText : null];
  return [...benefitFacts(reviewed.join('\n'), models).numbers].some((n) => !supplied.has(n));
}
