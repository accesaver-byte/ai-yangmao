import { targets } from '../src/shared/free-models';
import { describe, it, expect } from 'vitest';
import { ASPECTS, answerJsonSchema, checkAnswer, shortlist, dutyAnswer } from '../src/shared/duty';
const terms = {
  title: 'Kiro Free',
  type: 'free',
  modalities: ['text'],
  models: ['a', 'b', 'c', 'd', 'e'],
  claimMethod: 'auto',
  requirements: ['none'],
  audience: 'all',
  valueText: '10K credits',
  creditValidity: null,
  claimStart: null,
  claimEnd: null,
  endKind: 'forever',
  sourceTz: 'UTC',
  steps: ['登录'],
  tags: [],
};
const url = 'https://kiro.dev/free',
  text = '10,000 credits until Dec 28, 2026 或 12 月 28 日';
const entry = { id: 'kiro-free', terms, url, quotes: [], status: 'live', code: 'abcd' };
const item = {
  ref: 'card:a',
  kind: 'card',
  title: terms.title,
  terms,
  text: '1 万 credits',
  platformId: 'kiro',
  sourceUrl: url,
  quotes: [],
};
const aspects = Object.fromEntries(ASPECTS.map((k) => [k, { state: 'same', quote: null, now: null }]));
const same = {
  ref: item.ref,
  verdict: 'same',
  entryId: entry.id,
  aspects,
  fields: null,
  membership: null,
  officialUrl: url,
  snippets: [text],
  differs: [],
  explained: [],
  rejectCategory: null,
  reason: 'same',
};
const changed = { state: 'changed', quote: text, now: '10K' };
function check(patch = {}, edit = {}, entries = [entry]) {
  return checkAnswer({
    answer: { ...same, ...patch },
    item: { ...item, ...edit },
    entries,
    pages: [{ url, text, official: true }],
    today: '2026-12-27',
  } as any);
}
for (const [code, patch] of Object.entries({
  'quote_missing:amount': { verdict: 'update', aspects: { ...aspects, amount: { ...changed, now: null } } },
  'quote_not_on_page:amount': { verdict: 'update', aspects: { ...aspects, amount: { ...changed, quote: 'unrelated' } } },
  entry_unknown: { entryId: null },

  'new_facts:20000': {},
  aspect_changed: { aspects: { ...aspects, amount: changed } },
  nothing_changed: { verdict: 'update', fields: { models: ['a'] } },
  'value_not_quoted:300': { verdict: 'update', aspects: { ...aspects, amount: changed }, fields: { valueText: '300' } },
  'date_not_quoted:2026-12-29': {
    verdict: 'update',
    aspects: { ...aspects, deadline: changed },
    fields: { claimEnd: '2026-12-29' },
  },
  ended_without_proof: { verdict: 'ended' },
  'incomplete:title': { verdict: 'new' },
  'similar_unexplained:kiro-free': { verdict: 'new', fields: terms },
  official_page_missing: { verdict: 'new', officialUrl: null },
  snippets_missing: { verdict: 'new', snippets: [] },
  category_missing: { verdict: 'reject' },
  'public_text:加微信': { verdict: 'new', fields: { ...terms, title: '加微信' } },
}))
  it(code, () => expect(check(patch, code.startsWith('new_facts') ? { text: '20K' } : {})).toContain(code));
it('blocks both new models', () =>
  expect(check({}, { terms: { ...terms, models: [...terms.models, 'claude-haiku-4.5', 'minimax-m2.5'] } })).toEqual([
    'new_facts:claude-haiku-4.5',
    'new_facts:minimax-m2.5',
  ]));
it('checks requirements and all entries including beyond five', () => {
  expect(check({}, { terms: { ...terms, requirements: ['card'] } })).toContain('new_facts:card');
  expect(
    check(
      { verdict: 'new', fields: terms, differs: [{ entryId: '6', why: ' ' }] },
      { sourceUrl: null },
      Array.from({ length: 7 }, (_, i) => ({
        ...entry, id: String(i), terms: i===6 ? terms : {...terms,title:'其他权益',valueText:'另一种赠额',models:[]},
      })),
    ),
  ).toContain('similar_unexplained:6');
});
it('equivalent amounts', () => expect(check({})).toEqual([]));
it.each(['Dec 28, 2026', '12 月 28 日'])('accepts %s', (quote) =>
  expect(
    check({ verdict: 'update', fields: { claimEnd: '2026-12-28' }, aspects: { ...aspects, deadline: { ...changed, quote } } }),
  ).toEqual([]),
);
it('strict schema', () => {
  dutyAnswer.parse(same);
  function walk(s: any) {
    for (const k in s) expect(['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'anyOf']).toContain(k);
    if (s.properties) {
      expect(s.additionalProperties).toBe(false);
      expect(s.required).toEqual(Object.keys(s.properties));
      Object.values(s.properties).forEach(walk);
    }
    if (s.items) walk(s.items);
    s.anyOf?.forEach(walk);
  }
  walk(answerJsonSchema());
});
it('orders page, perk, unrelated', () =>
  expect(
    shortlist(
      item as any,
      [
        { ...entry, id: 'other', url: null, terms: { ...terms, title: 'else', valueText: '50' } },
        { ...entry, id: 'perk', url: null },
        entry,
      ] as any,
    ).map((e) => e.id),
  ).toEqual([entry.id, 'perk', 'other']));
it('filters unrelated article counts only for leads', () => {
  const lead = { kind: 'lead', text: '900 users. Free 10K credits.' };
  expect(check({}, lead)).toEqual([]);
  expect(check({}, { ...lead, text: '900 users. Free 20K credits.' })).toEqual(['new_facts:20000']);
});
function listing(quote: string, valueText: string, claimEnd: string | null = null, steps: string[] = []) {
  return checkAnswer({
    item,
    entries: [],
    today: '2026-12-27',
    pages: [{ url, text: quote, official: true }],
    answer: {
      ...same,
      verdict: 'new',
      entryId: null,
      snippets: [quote],
      fields: { ...terms, valueText, claimEnd, steps, models: [], endKind: claimEnd ? 'date' : 'standing' },
    },
  } as any);
}
it.each([
  ['1 亿', '100000000'],
  ['1 千万', '10000000'],
  ['2.5 billion', '2500000000'],
  ['百万', '1000000'],
])('large unit %s', (unit, n) => expect(listing(n + ' tokens', unit + ' tokens')).toEqual([]));
it('localized clock', () => expect(listing('January 3, 2027 at 4pm PT', '1 月 3 日 16:00')).toEqual([]));
it.each(['2026.12.28', '截止12.28', 'December 28th', '28th December', 'December 21–28', '12 月 21 日至 28 日'])('date %s', (q) =>
  expect(listing(q, '福利', '2026-12-28')).toEqual([]),
);
it('allows only official bare hosts', () => {
  expect(listing(text, '打开 app.kiro.dev')).toEqual([]);
  for (const link of ['https://kiro.dev', 'evil.dev', 'kiro.dev.evil.com'])
    expect(listing(text, link)).toContainEqual(expect.stringMatching(/^public_text:.+/));
});
it('keeps normal login steps and dates but blocks solicitation', () => {
  expect(listing(text, '2026-12-28 16:00', null, ['关注微信公众号', '用微信扫码登录', '输入兑换码'])).toEqual([]);
  for (const word of ['加 QQ', 'QQ 12345', '进群', '兑换码 TEST123'])
    expect(listing(text, word)).toContainEqual(expect.stringMatching(/^public_text:.+/));
});
it('normalizes official URL', () =>
  expect(
    check({
      verdict: 'update',
      officialUrl: url + '/#abc',
      fields: { valueText: '10K' },
      aspects: { ...aspects, amount: changed },
    }),
  ).toEqual([]));
it('realistic Chinese listing', () =>
  expect(
    listing('100 million tokens until Jan 31, 2027', '1 亿 Token，1 月 31 日截止', '2027-01-31', ['用微信扫码登录']),
  ).toEqual([]));
it('Pixel 11 Pro gift lsc6 ignores age and clock, comparing only pay code', () => {
  const old = { ...entry, terms: { ...terms, title: 'Pixel 11 Pro gift', requirements: ['pay:购买指定手机'] } };
  const gift = {
    title: 'Pixel 11 Pro gift',
    text: '11:59 PM, 23:59:59，0 点到 24 时，18 岁，年满 18，18 years old，18+',
    terms: { ...terms, requirements: ['pay:购买 Pixel 11 Pro、指定版本'] },
  };
  expect(check({}, gift, [old])).toEqual([]);
  expect(check({}, gift)).toContain('new_facts:pay:购买 Pixel 11 Pro、指定版本');
  expect(
    check({}, { terms: { ...terms, requirements: ['member:Pro'] } }, [
      { ...entry, terms: { ...terms, requirements: ['member:Plus'] } },
    ]),
  ).toContain('new_facts:member:Pro');
});
it('Higgsfield rbss keeps examples auditable, never lets one explanation clear another', () => {
  const examples = ['GPT Image 2.6', 'Gemini 3.8 Flash'];
  const gift = {
    text: 'Higgsfield sign-up credits, examples GPT Image 2.6, Gemini 3.8 Flash and M2.5',
    terms: { ...terms, models: examples },
  };
  const explained = examples.map((fact) => ({ fact, why: '文章举例使用，不属于免费清单' }));
  expect(check({}, gift)).toEqual(examples.map((x) => 'new_facts:' + x));
  expect(check({ explained }, gift)).toEqual([]);
  expect(check({ explained: [explained[0], { fact: examples[1], why: '举例' }] }, gift)).toEqual(['new_facts:' + examples[1]]);
  expect(check({ explained }, { ...gift, text: '20K credits' })).toEqual(['new_facts:20000']);
});
it('compares dates separately from counts, including when only the year changes', () => {
  const old = { ...entry, terms: { ...terms, claimEnd: '2026-12-15', valueText: '10K credits plus 12 and 16' } };
  for (const date of ['15 December', '2026-12-15', '12 月 15 日']) expect(check({}, { text: date }, [old] as any)).toEqual([]);
  for (const date of ['2027-12-15', 'December 16, 2026', '12 月 16 日'])
    expect(check({}, { text: date }, [old] as any)).toContainEqual(expect.stringMatching(/^new_facts:/));
  expect(
    check({}, { text: '12 月 16 日' }, [{ ...entry, terms: { ...terms, valueText: '10K credits until December 16' } }]),
  ).toEqual([]);
});
it('Baichuan yf7p drops an unsupported same quote', () => {
  const a = { ...same, aspects: { ...aspects, available: { state: 'same', quote: 'not found on page', now: null } } };
  expect(checkAnswer({ item, answer: a, entries: [entry], pages: [], today: '2026-12-27' } as any)).toEqual([]);
  expect(a.aspects.available.quote).toBeNull();
});
it('does not accept a changed now supported only on a media page', () => {
  const a = { ...same, verdict: 'update', fields: { valueText: '10K' }, aspects: { ...aspects, amount: changed } };
  expect(
    checkAnswer({ item, answer: a, entries: [entry], pages: [{ url, text, official: false }], today: '2026-12-27' } as any),
  ).toContain('quote_not_on_page:amount');
});
it('checks step and description amounts against the whole official page', () => {
  const a = { ...same, verdict: 'new', entryId: null, fields: { ...terms, models: [], steps: ['第 37 步登录'] } };
  const verify = () =>
    checkAnswer({
      item,
      answer: a,
      entries: [],
      pages: [{ url, text: text + ' Step 37', official: true }],
      today: '2026-12-27',
    } as any);
  expect(verify()).toEqual([]);
  a.fields.valueText = '37 credits';
  expect(verify()).toEqual([]);
  a.fields.steps = ['38 次'];
  expect(verify()).toContain('value_not_quoted:38');
});
it.each([
  ['UTC', [], null, 'UTC'],
  ['', ['Europe/London', 'UTC', 'Europe/London'], null, 'Europe/London'],
  ['', [], 'https://abc.cn', 'Asia/Shanghai'],
  ['', [], null, 'America/Los_Angeles'],
])('fills missing time zone %s %j %s', (sourceTz, zones, site, want) => {
  const a = { ...same, verdict: 'new', entryId: null, fields: { ...terms, sourceTz: null, models: [] } };
  const entries = zones.map((z, i) => ({
    ...entry,
    id: String(i),
    url: null,
    terms: { ...terms, title: 'unrelated', valueText: 'nothing', sourceTz: z },
  }));
  expect(
    checkAnswer({
      item: { ...item, terms: { ...terms, sourceTz } },
      answer: a,
      entries,
      site,
      pages: [{ url, text, official: true }],
      today: '2026-12-27',
    } as any),
  ).toEqual([]);
  expect(a.fields.sourceTz).toBe(want);
});
it('strips versions from benefit checks without clearing a real amount', () => {
  expect(listing('10 credits for all', 'GPT Image 2.6，Gemini 3.8 Flash，M2.5，10 credits')).toEqual([]);
  expect(listing('10 credits for all', 'GPT Image 2.6，20 credits')).toContain('value_not_quoted:20');
  expect(check({}, { terms: { ...terms, models: ['Other-X9.3'] }, text: 'Other-X9.3' })).toEqual(['new_facts:Other-X9.3']);
});
it('rejects unlabelled explanations at the wire boundary', () => {
  expect(dutyAnswer.safeParse({ ...same, explained: undefined }).success).toBe(false);
});
it.each(['ended', 'update'])('cannot %s a pending draft', (verdict) => {
  expect(check({ verdict }, {}, [{ ...entry, status: 'pending' }])).toContain('entry_unknown');
});
it('distinguishes a new deadline from one already in the draft', () => {
  expect(check({}, { deadline: '2026-12-31' })).toContain('new_facts:2026-12-31');
});
it('only a full matching host on an official page can authorize a bare name', () => {
  const a = { ...same, verdict: 'new', fields: { ...terms, models: [], steps: ['打开 one.google.com'] } };
  const verify = (extra: string, official: boolean) =>
    checkAnswer({
      item,
      answer: a,
      entries: [],
      pages: [
        { url, text, official: true },
        { url, text: extra, official },
      ],
      today: '2026-12-27',
    } as any);
  expect(verify('one.google.com', false)).toContainEqual(expect.stringMatching(/^public_text:.+/));
  expect(verify('one.google.com.bad.test', true)).toContainEqual(expect.stringMatching(/^public_text:.+/));
  expect(verify('visit one.google.com', true)).toEqual([]);
});
it('retains a change from points, not just credits, and compares explicit calendar years', () => {
  expect(check({}, { text: '注册送 20 点积分' })).toContain('new_facts:20');
  const old = { ...entry, terms: { ...terms, claimEnd: '2026-12-15' } };
  expect(check({}, { text: '12/15/2027' }, [old] as any)).toContain('new_facts:2027-12-15');
});
it('uses mainland service clues when the vendor site has no country suffix', () => {
  const a = { ...same, verdict: 'new', entryId: null, fields: { ...terms, sourceTz: null, models: [] } };
  expect(
    checkAnswer({
      item: { ...item, text: '仅限中国大陆用户', terms: null },
      answer: a,
      entries: [],
      site: 'https://example.com',
      pages: [{ url, text, official: true }],
      today: '2026-12-27',
    } as any),
  ).toEqual([]);
  expect(a.fields.sourceTz).toBe('Asia/Shanghai');
});
function sparse(patch = {}, site = 'https://vendor.example') {
  const page = '新用户可免费体验 Genkai 视频转动漫。还可使用 Aurora 模型，活动截止 2027 年 1 月 15 日。';
  const a = {
    ...same,
    entryId: null,
    verdict: 'new',
    snippets: ['新用户可免费体验 Genkai 视频转动漫'],
    fields: { title: 'Genkai 视频转动漫', valueText: '免费体验，次数官方未写明', type: 'trial', ...patch },
  };
  const errors = checkAnswer({
    item: { ...item, terms: null },
    answer: a,
    pages: [{ url, text: page, official: true }],
    site,
    entries: [],
    today: '2026-12-27',
  } as any);
  return { errors, fields: a.fields as any };
}
it('accepts a named free feature without quantity and fills every missing optional field', async () => {
  const { blocking, checkOffer } = await import('../src/shared/spec');
  const { errors, fields } = sparse();
  expect(errors).toEqual([]);
  expect(fields).toMatchObject({
    modalities: ['text'],
    models: [],
    tags: [],
    steps: [],
    audience: 'unclear',
    claimMethod: 'signup',
    requirements: ['net'],
    sourceTz: 'America/Los_Angeles',
    claimStart: null,
    claimEnd: null,
    endKind: 'unknown',
    creditValidity: null,
  });
  expect(
    blocking(checkOffer({ ...fields, evidence: { tier: 'site', excerpts: { benefit: '新用户可免费体验 Genkai 视频转动漫' } } })),
  ).toEqual([]);
  expect(sparse({ requirements: ['unknown'] }, 'https://vendor.cn').fields.requirements).toEqual(['none']);
  expect(sparse({ requirements: ['student', 'unknown'] }).fields.requirements).toEqual(['student', 'net']);
});
it('drops only unsupported structured facts, never invented prose', () => {
  const r = sparse({
    models: ['Aurora', 'Invented'],
    claimStart: '2026-12-02',
    claimEnd: '2027-01-19',
    creditValidity: '90 天',
    endKind: 'date',
  });
  expect(r.errors).toEqual([]);
  expect(r.fields).toMatchObject({
    models: ['Aurora'],
    claimStart: null,
    claimEnd: null,
    creditValidity: null,
    endKind: 'unknown',
  });
  expect(sparse({ claimEnd: '2027-01-15', endKind: 'date' }).fields.claimEnd).toBe('2027-01-15');
  expect(sparse({ valueText: '领取 900 积分' }).errors).toContain('value_not_quoted:900');
  expect(sparse({ title: '12 月 23 日免费体验' }).errors).toContain('date_not_quoted:12-23');
  expect(sparse({ steps: ['打开 bad.example.com'] }).errors).toContain('public_text:bad.example.com');
});
it('accepts new amounts and deadlines in verified snippets but not the rest of the page', () => {
  const pageText = 'Free 20 credits. Until January 15, 2027. Free 30 credits. Until January 16, 2027.';
  const a = {
    ...same,
    verdict: 'update',
    snippets: [pageText],
    fields: { valueText: '30 credits', claimEnd: '2027-01-16' },
    aspects: {
      ...aspects,
      amount: { ...changed, now: '30 credits', quote: 'Free 20 credits' },
      deadline: { ...changed, now: '2027-01-16', quote: 'Until January 15, 2027' },
    },
  };
  const validate = () =>
    checkAnswer({
      item,
      answer: a,
      entries: [entry],
      pages: [{ url, text: pageText, official: true }],
      today: '2026-12-27',
    } as any);
  expect(validate()).toEqual([]);
  a.snippets = ['Free 20 credits', 'invented offer of 30 credits until January 16, 2027'];
  const errors = validate();
  expect(errors).toContain('value_not_quoted:30');
  expect(errors).toContain('date_not_quoted:2027-01-16');
});
it('reports the missing host', () =>
  expect(check({ verdict: 'new', officialUrl: 'https://research.meta.ai/free' })).toContain(
    'official_page_missing:research.meta.ai',
  ));
it('accepts omitted optional listing keys at the wire boundary without allowing extra fields', () => {
  const a = { ...same, verdict: 'new', fields: { title: '体验', type: 'trial', valueText: '免费体验视频转动漫' } };
  expect(dutyAnswer.safeParse(a).success).toBe(true);
  expect(dutyAnswer.safeParse({ ...a, fields: { ...a.fields, usdEstimate: 123 } }).success).toBe(false);
});
it('does not let an invented model label launder an unsupported count', () => {
  expect(sparse({ models: ['900 credits'], valueText: '900 credits' }).errors).toContain('value_not_quoted:900');
});
it('does not accept a changed deadline from another part of the page even if the amount is correct', () => {
  const a = {
    ...same,
    entryId: entry.id,
    verdict: 'update',
    aspects: {
      ...aspects,
      available: { state: 'changed', quote: 'This benefit has ended', now: '已结束' },
      deadline: { state: 'changed', quote: 'Ended in December', now: '2026-12-15' },
    },
    fields: { endKind: 'date', claimEnd: '2026-12-15' },
    snippets: ['This benefit has ended'],
  };
  expect(
    checkAnswer({
      item,
      answer: a,
      entries: [entry],
      pages: [{ url, text: 'This benefit has ended. Ended in December. Other plan until December 15, 2026.', official: true }],
      today: '2026-12-27',
    } as any),
  ).toContain('date_not_quoted:2026-12-15');
});
it('uses verification day for ended when an invented date has no evidence, never without proof', () => {
  const a = {
    ...same,
    verdict: 'ended',
    aspects: { ...aspects, available: { state: 'changed', quote: text, now: '已结束' } },
    fields: { claimEnd: '2025-01-01', endKind: 'date' },
  };
  expect(
    checkAnswer({ item, answer: a, entries: [entry], pages: [{ url, text, official: true }], today: '2026-12-27' } as any),
  ).toEqual([]);
  expect(a.fields.claimEnd).toBe('2026-12-27');
  expect(check({ ...a, aspects: { ...aspects, available: { ...changed, quote: 'not on this page' } } })).toContain(
    'ended_without_proof',
  );
});
it('keeps the own draft out of the shortlist and new listing check', () => {
  const draft = { ...entry, status: 'pending' };
  expect(shortlist({ ...item, ownDraftId: entry.id } as any, [draft] as any)).toEqual([]);
  expect(check({ verdict: 'new', fields: terms }, { ownDraftId: entry.id }, [draft])).not.toContain(
    'similar_unexplained:' + entry.id,
  );
});
it('uses English number words only on the evidence side, without partial matches', () => {
  expect(listing('up to five Standard seats', '最多 5 个席位')).toEqual([]);
  expect(listing('up to five Standard seats', '最多 15 个席位')).toContain('value_not_quoted:15');
  expect(listing('up to fifteen seats', '最多 5 个席位')).toContain('value_not_quoted:5');
  for (const [word, n] of [
    ['one', 1],
    ['eight', 8],
    ['twelve', 12],
    ['twenty', 20],
    ['thirty', 30],
    ['fifty', 50],
    ['hundred', 100],
  ])
    expect(listing('up to ' + word + ' seats', n + ' 个席位')).toEqual([]);
});
it('breaks shared official address ties by current vendor, mentioned vendor, then longest prefix', async () => {
  const { leadVendor } = await import('../src/shared/duty');
  const platform = (id: string, site: string) => ({ id, name: id, site, xHandles: [], staffHandles: [], sources: [] });
  const choices = [
    platform('shortvendor', 'https://example.com'),
    platform('longvendor', 'https://docs.example.com/help'),
    platform('other', 'https://other.example'),
  ];
  const address = 'https://docs.example.com/help/books';
  expect(leadVendor({ ...item, title: 'longvendor' } as any, address, 'shortvendor', choices)).toBe('shortvendor');
  expect(leadVendor({ ...item, title: 'shortvendor' } as any, address, 'other', choices)).toBe('shortvendor');
  expect(leadVendor(item as any, address, null, choices)).toBe('longvendor');
  expect(leadVendor(item as any, 'https://forum.example.com/community', null, choices)).toBeNull();
});
it('accepts a spelled-out seat count in the changed amount quote', () => {
  const quote = 'Your plan now covers up to five Standard seats.';
  const a = {
    ...same,
    verdict: 'update',
    fields: { valueText: '最多 5 个席位' },
    aspects: { ...aspects, amount: { ...changed, quote, now: '5 个席位' } },
    snippets: [quote],
  };
  const validate = () =>
    checkAnswer({ item, answer: a, entries: [entry], pages: [{ url, text: quote, official: true }], today: '2026-12-27' } as any);
  expect(validate()).toEqual([]);
  a.fields.valueText = '最多 15 个席位';
  expect(validate()).toContain('value_not_quoted:15');
});
it('limits park alternatives to three and accepts legacy requests without the field', () => {
  expect(dutyAnswer.parse(same).pagesToRead).toEqual([]);
  const pagesToRead = ['a', 'b', 'c', 'd'];
  expect(dutyAnswer.safeParse({ ...same, verdict: 'park', pagesToRead }).success).toBe(false);
  expect(dutyAnswer.parse({ ...same, pagesToRead }).pagesToRead).toEqual([]);
});

const devinQuote = 'Limited-time promotional pricing for self serve users until Feb 16:';
const closedQuote = 'We are no longer accepting applications.';
const reviewNote = '官方没写结束日期，按核对日 2026-12-27 记录。';
function endedAnswer({
  available = '已结束',
  deadline = '',
  claimEnd = null,
  previous = null,
  quote = closedQuote,
  extra = '',
}: {
  available?: string;
  deadline?: string;
  claimEnd?: string | null;
  previous?: string | null;
  quote?: string;
  extra?: string;
} = {}) {
  const answer = dutyAnswer.parse({
    ...same,
    verdict: 'ended',
    snippets: [quote],
    fields: { ...Object.fromEntries(Object.keys(terms).map((k) => [k, null])), claimEnd, endKind: 'date' },
    aspects: {
      ...aspects,
      available: { state: 'changed', now: available, quote },
      deadline: { state: deadline ? 'changed' : 'not_mentioned', now: deadline || null, quote: deadline ? quote : null },
    },
  });
  const target = { ...entry, terms: { ...terms, claimEnd: previous, endKind: 'unknown' } };
  const validate = () =>
    checkAnswer({
      item,
      answer,
      entries: [target],
      pages: [{ url, text: quote + ' ' + extra, official: true }],
      today: '2026-12-27',
    } as any);
  expect(validate()).toEqual([]);
  const first = structuredClone(answer);
  expect(validate()).toEqual([]);
  expect(answer).toEqual(first);
  return answer;
}
it.each(['available', 'deadline'])('uses the single full date in %s when the official quote gives the month and day', (key) => {
  const a = endedAnswer({ [key]: '优惠已于2026年2月16日结束。', quote: devinQuote });
  expect(a.fields).toMatchObject({ claimEnd: '2026-02-16', endKind: 'date' });
  expect(a.reason).not.toContain('按核对日');
});
it('prefers a verified now date over older terms when the explicit end date is unsupported', () => {
  const a = endedAnswer({
    claimEnd: '2026-05-11',
    previous: '2026-01-10',
    available: '2026-02-16 已结束',
    deadline: '2026年2月16日',
    quote: devinQuote,
  });
  expect(a.fields?.claimEnd).toBe('2026-02-16');
  expect(a.reason).not.toContain('按核对日');
});
it('rejects unquoted dates even if elsewhere on the page, retaining a past end or using the review day', () => {
  const opts = { available: '优惠已于2026年2月16日结束。', extra: devinQuote };
  const retained = endedAnswer({ ...opts, previous: '2026-01-10' });
  expect(retained.fields?.claimEnd).toBe('2026-01-10');
  expect(retained.reason).not.toContain('按核对日');
  const fallback = endedAnswer(opts);
  expect(fallback.fields?.claimEnd).toBe('2026-12-27');
  expect(fallback.reason).toContain(reviewNote);
});
it('skips ambiguous dates and invalid calendar days', () => {
  const a = endedAnswer({ available: '从 2026-02-10 到 2026-02-16', previous: '2026-02-12', quote: devinQuote });
  expect(a.fields?.claimEnd).toBe('2026-02-12');
  expect(endedAnswer({ available: '结束于2026年2月30日', quote: 'Ended February 30' }).reason).toContain(reviewNote);
});
it('ignores future dates from all three inputs when an offer stopped early', () => {
  const a = endedAnswer({
    available: '原定2027年2月16日结束，现已提前停止',
    claimEnd: '2027-02-16',
    previous: '2027-02-16',
    quote: 'Closed early before Feb 16.',
  });
  expect(a.fields?.claimEnd).toBe('2026-12-27');
  expect(a.reason).toContain(reviewNote);
});
it('uses the review date with a note for a Claude startup cohort without dates', () => {
  const a = endedAnswer({ available: 'Claude 创业计划已停止申请', quote: closedQuote });
  expect(a.fields?.claimEnd).toBe('2026-12-27');
  expect(a.reason).toContain(reviewNote);
});
it('keeps conflicting dates across the two aspects ambiguous on both checks', () => {
  const a = endedAnswer({ deadline: '2026-02-10', available: '结束于2026年2月16日', quote: devinQuote });
  expect(a.fields?.claimEnd).toBe('2026-12-27');
  expect(a.reason).toContain(reviewNote);
});
it('uses the verified explicit end before a conflicting now date', () => {
  const a = endedAnswer({
    claimEnd: '2026-02-12',
    available: '2026年2月16日',
    quote: 'Previously February 16, now closed since February 12.',
  });
  expect(a.fields?.claimEnd).toBe('2026-02-12');
  expect(a.reason).not.toContain('按核对日');
});

it('allows an unchanged restriction moved to the final step of an amount update', () => {
  const restriction = '试用账号不能用 GPU 和 Marketplace';
  const old = { ...entry, terms: { ...terms, valueText: '旧额度。' + restriction } };
  const answer = {
    ...same,
    verdict: 'update',
    aspects: { ...aspects, amount: changed },
    fields: { valueText: '10K credits', steps: ['登录', restriction] },
  };
  expect(
    checkAnswer({ answer, item, entries: [old], pages: [{ url, text, official: true }], today: '2026-12-27' } as any),
  ).toEqual([]);
  expect(answer.fields.steps).toEqual(['登录', restriction]);
});

it.each(['2026-01-05', null])('uses the prior ended date %s or the review day when absent', previous => {
  const answer = endedAnswer({ previous });
  expect(answer.fields?.claimEnd).toBe(previous ?? '2026-12-27');
  expect(answer.reason.includes(reviewNote)).toBe(!previous);
});

it('allows only verbatim approved links, domains and codes in edits', () => {
  const steps = ['前往 https://forms.example/apply，查看 info.example，兑换码 BONUS'];
  const verify = (step: string) => check({
    verdict: 'update', aspects: { ...aspects, claim: changed }, fields: { steps: [step] },
  }, {}, [{ ...entry, terms: { ...terms, steps } }]);
  expect(verify(steps[0])).toEqual([]);
  for (const extra of ['https://forms.example/apply-more', 'other.example', '兑换码 NEWCODE', '加微信'])
    expect(verify(steps[0] + ' ' + extra)).toContainEqual(expect.stringMatching(/^public_text:/));
});

it.each([
  ["it's FREE in Kilo for a week", '', '2026-10-16'],
  ['free for the next 3 days', '', '2026-10-22'],
  ['Kimi 今天一次性重置所有额度', '', '2026-10-25'],
  ['本场活动已全部领完', '', '2026-12-27'],
  ['已抢光', '', '2026-12-27'],
  ['Kimi 2026年10月25日单场活动', '', '2026-10-25'],
  ['Beam is still free for paid subscribers', '', null],
  ['Beam is free. Nova is paid', '', null],
  ['有效期至领取日后第 7 天', '', null],
  ['14 天 Pro 试用', '', null],
  ['首次使用 5 天内每日发放', '', null],
  ['Free models: Nova', '', '2026-12-27'],
  ['Free models: Nova', 'Beam is free', null],
  ['Free models: Nova', 'truncated', null],
  ['Free models: Nova', 'no models', null],
  ['Beam is free, Nova is paid', '', null],
  ['Free models: Beam', '', null],
  ['Beam is now paid only', '', '2026-12-27'],
  ['Beam 已从免费模型名单中移除', '', '2026-12-27'],
  ['Beam is free today', '', null],
  ['Beam is now paid only', 'Ling-3.1-Flash is free', null],
  ['Other models are paid', '', null],
] as const)('checks offer ending evidence %s / %s twice', (quote, extra, expected) => {
  const answer = dutyAnswer.parse({
    ...same,
    verdict: 'ended',
    snippets: [quote],
    aspects: { ...aspects, available: { ...changed, now: '已结束', quote } },
  });
  const durationEnd = quote.includes('week') ? '2026-10-16' : quote.includes('3 days') ? '2026-10-22' : null;
  const target = {
    ...entry,
    terms: { ...terms, models: extra === 'no models' ? [] : ['Beam', 'Ling-3.1-Flash'], claimStart: '2026-10-25' },
  };
  const validate = () =>
    checkAnswer({
      item: {
        ...item,
        kind: 'offer',
        ref: 'offer:' + entry.id,
        durationEnd,
        durationQuote: durationEnd ? quote : null,
        quotes: [quote],
      },
      answer,
      entries: [target],
      pages: [{ url, text: quote + '\n' + extra, official: true, truncated: extra === 'truncated' }],
      today: '2026-12-27',
    } as any);
  if (!expected) return expect(validate()).toContain('ended_without_proof');
  expect(validate()).toEqual([]);
  const copy = structuredClone(answer);
  expect(validate()).toEqual([]);
  expect(answer).toEqual(copy);
  expect(answer.fields?.claimEnd).toBe(expected);
  if (durationEnd) expect(answer.reason).toContain('推算');
});

describe('approved offer expiry replay', () => {
  const beam = ['Beam'];
  const cases: [string, string | null, string?, string[]?, string?][] = [
    ['限时领取福利Tokens活动于10月20日22:00下线', '2026-10-20', '2026-08-19', ['DeepSeek-V4.1-Flash']],
    [
      'Claude Opus 4.6 (fast mode) is now live in Windsurf in research preview with limited-time promotional pricing for self serve users until Feb 16:',
      '2026-02-16',
      '2026-02-07',
      ['Claude Opus 4.6 (fast mode)'],
    ],
    [
      "Yes. You can watch all the lessons for free. To complete the required homework and unlock later lessons, you'll need an active Higgsfield subscription and credits.",
      '2026-12-27',
      '2026-07-14',
    ],
    [
      'It first appeared in the selector under the stealth name Ox Alpha, free during that period; it now runs under its real name and uses credits.',
      null,
      '2026-08-24',
      ['Ox Alpha', 'GLM-5.3-Flash'],
    ],
    ['每次发放的活动积分有效期为 1 天，从发放之时起算。', null, '2026-01-19'],
    ['The scheduled offer starts on October 21, 2026; the end date has not been confirmed.', null, '2026-10-21'],
    ['Startups are only able to redeem the free offer one time for 12 consecutive months.', null, '2026-11-08', [], 'apply'],
    ['Our current cohort is now full, and we’re not accepting new applications right now.', '2026-12-27'],
    ['Access ended for new and existing integrations.', '2026-12-27'],
    [
      'No. The 7-day window has ended. All four models are available pay-as-you-go on GMI Cloud.',
      '2026-12-27',
      undefined,
      beam,
    ],
    ['Hy Image 3.5 preview is FREE on GMI Cloud for 7 days', '2026-10-07', '2026-09-30', ['Hy Image 3.5']],
    ['Available through Jan 5', '2026-01-05', '2025-12-15'],
    ['Available until Jan 5', null, '2026-12-01'],
    ['Ends on December 27, 2026', null],
    ['Access has not ended on December 1, 2026.', null],
    ['Access ends on December 1, 2026.', '2026-12-01'],
    ['This offer expired on February 29, 2026.', null],
    ['2026 年 12 月 28 日下线', null],
    ['2026年1月1日起开放，结束日期另行公告', null],
    ['活动从10月1日至10月20日', '2026-10-20'],
    ['每个账号只能一次性领取', null],
    ['每家企业限一次性领取', null],
    ['Each user may redeem one time.', null],
    ['今日一次性发放额度', '2026-01-01', '2026-01-01', [], 'gift'],
    ['1-day free trial\n Ended\n Activation before July 23, 2026\n 24 hours of Unlimited generation for new users, including Seedance 2.0 at 720p and up to 8 seconds', '2026-12-27', '2026-07-22', ['Seedance 2.0'], 'trial'],
    ['Access ended. Activation before July 23, 2027.', null],
    ['Access is now paid.', '2026-12-27'],
    ['Access is no longer free.', '2026-12-27'],
    ['该服务已改为收费', '2026-12-27'],
    ['该服务不再免费', '2026-12-27'],
    ['Access requires a paid plan.', '2026-12-27'],
    ['须订阅才能使用', '2026-12-27'],
    ['仅限付费会员', '2026-12-27'],
    ['Access requires a paid plan but basic use remains free.', null],
    ['Access does not require a paid plan.', null],
    ['Free access remains; premium requires a paid plan.', null],
    ['用户退出登录后，服务自动停止。', null],
    ['用户注销时关闭服务。', null],
    ['Beam now uses credits.', '2026-12-27', undefined, beam],
    ['Beam costs credits.', '2026-12-27', undefined, beam],
    ['Beam requires a subscription.', '2026-12-27', undefined, beam],
    ['Beam 按量计费', '2026-12-27', undefined, beam],
    ['Beam 扣积分', '2026-12-27', undefined, beam],
    ['Nova requires a subscription.', null, undefined, beam],
    ['需要付费才能使用', '2026-12-27'],
    ['无需付费即可使用', null],
    ['该功能不再支持', '2026-12-27'],
    ['Get over 100 credits for free.', null],
    ['会员可随时取消订阅', null],
    ['活动有效期将另行公告，尚未结束', null],
    ['新用户注册一次性送的额度', null],
    ['活动积分在发放后 7 天过期', null],
    ['活动于2026年10月20日22点结束', '2026-10-20'],
    ['The offer is over.', '2026-12-27'],
  ];
  for (const type of ['new', 'trial', 'standing', 'apply', 'topup'])
    cases.push(['新用户注册一次性送的额度', null, '2026-01-01', [], type], ['今日一次性发放额度', null, '2026-01-01', [], type]);
  for (const quote of [
    '将结束',
    'will end',
    '尚未结束',
    'not ended',
    '永不过期',
    'never expires',
    'closed beta',
    '尚未下线',
    'The offer has not expired',
    '活动结束时间待定',
    '活动将于明天结束',
  ])
    cases.push([quote, null]);
  for (const phrase of [
    '结束',
    '下线',
    '停止',
    '终止',
    '取消',
    '关闭',
    '失效',
    '过期',
    '领完',
    '抢光',
    '售罄',
    '名额已满',
    '不再提供',
    '不再接受',
    '不再支持',
    '不再发放',
    'ended',
    'over',
    'expired',
    'closed',
    'discontinued',
    'retired',
    'sunset',
    'shut down',
    'no longer available',
    'no longer offered',
    'no longer accepting',
    'no longer supported',
    'not accepting',
    'sold out',
    'fully claimed',
    'is full',
  ])
    cases.push([phrase, '2026-12-27']);
  it.each(cases)(
    'validates expiry proof %s as %s (start %s, models %j, type %s)',
    (quote, expected, claimStart = '2026-01-01', models = [], type = 'free') => {
      const answer = dutyAnswer.parse({
        ...same,
        verdict: 'ended',
        snippets: [quote],
        aspects: { ...aspects, available: { ...changed, now: '已结束', quote } },
      });
      const target = { ...entry, terms: { ...terms, models, claimStart, type } };
      const duration = quote.startsWith('Hy Image') ? { durationEnd: '2026-10-07', durationQuote: quote } : {};
      const validate = () =>
        checkAnswer({
          item: { ...item, kind: 'offer', ref: 'offer:' + entry.id, ...duration },
          answer,
          entries: [target],
          pages: [{ url, text: quote, official: true }],
          today: '2026-12-27',
        } as any);
      if (!expected) return expect(validate()).toContain('ended_without_proof');
      expect(validate()).toEqual([]);
      expect(answer.fields?.claimEnd).toBe(expected);
      const copy = structuredClone(answer);
      expect(validate()).toEqual([]);
      expect(answer).toEqual(copy);
    },
  );
});

it.each([
  ['new', null, '仅华北 2（北京）地域模型享有免费额度，其他地域无免费额度。 开通阿里云百炼需先完成 实名认证 ，未完成实名认证不发放免费额度。 免费额度用完后自动转为按量付费。如需避免意外扣费，可提前开启 免费额度用完即停 ，额度耗尽时服务自动停止。'],
  ['standing', null, 'Every Vercel team account gets access to both a free tier and a paid tier for AI Gateway Credits.'],
  ['standing', null, 'Once you purchase credits, your account transitions to the paid tier and the monthly free credit no longer applies.'],
  ['standing', null, 'Usage limits reset at the start of each billing month. Unused credits do not roll over to the next month.'],
  ['standing', null, 'Workers AI is included in both the Free and Paid Workers plans'],
  ['standing', null, 'Workers AI is included in both the Free and Paid Workers plans and is priced at $0.011 per 1,000 Neurons .'],
  ['standing', null, 'Some models require a paid billing method.'],
  ['new', '2025-07-15', 'The account closes on its own 6 months after you open it or when your credits run out, whichever comes first. You won’t be charged unless you convert to a Paid plan.'],
  ['new', '2025-07-15', 'Access the full range of AWS services with pay-as-you-go pricing. New customers on the Paid plan are also eligible for up to $200 in credits.'],
  ['apply', null, 'After your grant period is over or once you have 10,000 credits left, your plan will automatically convert to a Free plan, unless you have selected otherwise.'],
  ['standing', null, 'Unused usage-specific grants do not roll over.'],
  ['new', null, 'On the Free plan, all AI actions use credits, and credits do not refresh . Once your initial credits are used, you must either earn more through referrals or upgrade to a'],
  ['new', null, 'AI actions use credits. That includes generating with Create with AI or Agent, editing with Agent, adding cards with AI, trying new layouts, and generating or editing AI'],
  ['standing', null, 'Your usage for the Free Tier is calculated each month across all AWS Regions and automatically applied to your bill; unused monthly usage will not roll over.'],
  ['trial', null, '产品免费体验仅对产品新用户开放，已购买、体验过对应产品（包括包年包月和按量付费）的用户不能参加该活动。'],
  ['apply', null, 'Yes. Apply with your existing account email. If approved, your credits will be added to your existing account. However, you cannot be on a current paid plan to qualify.'],
  ['apply', null, 'Companies less than 3 years old with less than $5M in total funding, a working product or prototype, and not currently on a paid Free.ai plan.'],
  ['standing', null, '从2026年11月1日18:00:起，新注册和付费个人用户无每日登录赠送积分。'],
  ['standing', '2026-07-01', '开通付费会员后，体验版 500 积分不再另行发放。'],
  ['standing', '2026-07-01', 'WorkBuddy 提供体验版及多个付费订阅版本，其中体验版可免费使用，标准版、高级版和旗舰版为付费订阅版本。'],
  ['standing', '2026-07-17', 'Image and video generation still use credits, so users can work through ideas and instructions before spending credits on generation.'],
  ['perk', '2026-09-10', 'If the plan ends, Unlimited is no longer available.'],
  ['perk', null, '未使用的额度会在每个计费周期结束时（年度计划则为每月）到期，且不可结转。'],
  ['perk', '2026-08-29', 'Paid Grok Bot users get free X API credits to start.'],
  ['free', '2026-09-18', 'The free period, originally set to end on September 30, has been extended.'],
  ['trial', null, 'It never turns into a paid plan.'],
  ['perk', '2026-09-18', '免费用户及个人付费订阅用户均可参与。'],
  ['trial', null, '注意：以下额度仅在这 5 天内每日发放，5 天后失效，并非长期每天都有。'],
  ['trial', null, '仅在这 5 天内每日发放，5 天后失效，并非长期每天都有。'],
  ['perk', '2026-10-28', 'Business 每个付费 Standard 席位 $20、Premium 席位 $100（每个工作区合计最高 $500）。'],
  ['apply', '2026-11-23', 'ChatGPT 学术研究人员计划扩大：11 月 23 日开放新一轮申请，先到先得发放 5 万份资助，每份含获资助者及最多 2 名合作者的免费 ChatGPT Plus。'],
  ['gift', null, 'Yes. A valid payment method is required at sign-up, but you are not charged until the 3-month period is over.'],
  ['standing', null, 'Your daily hours reset at midnight in your local timezone. The monthly bonus covers extra usage. Unused daily hours do not roll over'],
] as const)('rejects routine terms as expiry proof for %s starting %s: %s', (type, claimStart, quote) => {
  const target = { ...entry, terms: { ...terms, type, claimStart, models: [], claimEnd: null } };
  const answer = dutyAnswer.parse({
    ...same, verdict: 'ended', snippets: [quote],
    aspects: { ...aspects, available: { ...changed, now: '已结束', quote } },
  });
  expect(checkAnswer({
    item: { ...item, kind: 'offer', ref: 'offer:' + entry.id, terms: target.terms },
    answer, entries: [target], pages: [{ url, text: quote, official: true }], today: '2026-12-27',
  } as any)).toContain('ended_without_proof');
});

it('keeps the Hume cutoff verified by the separate deadline quotation', () => {
  const available = 'Access ended for new and existing integrations.';
  const deadline = 'Hume retired its hosted Octave text-to-speech and EVI speech-to-speech APIs on November 13, 2026.';
  const answer = dutyAnswer.parse({
    ...same, verdict: 'ended', snippets: [available],
    fields: { ...Object.fromEntries(Object.keys(terms).map(k => [k, null])), claimEnd: '2026-11-13', endKind: 'date' },
    aspects: {
      ...aspects,
      available: { ...changed, now: '已结束', quote: available },
      deadline: { ...changed, now: '服务停止', quote: deadline },
    },
  });
  for (let i = 0; i < 2; i++) {
    expect(checkAnswer({
      item: { ...item, kind: 'offer', ref: 'offer:' + entry.id }, answer, entries: [entry],
      pages: [{ url, text: available + '\n' + deadline, official: true }], today: '2026-12-27',
    } as any)).toEqual([]);
    expect(answer.fields?.claimEnd).toBe('2026-11-13');
    expect(answer.reason).not.toContain('按核对日');
  }
});

it('keeps catalog models on all three managed offers while allowing duty to update copy', () => {
  for (const id of [...Object.values(targets), entry.id]) {
    const answer = {
      ...same, entryId: id, verdict: 'update', aspects: { ...aspects, models: changed },
      fields: { models: ['a'], title: '免费模型新说明' },
    };
    expect(checkAnswer({
      answer, item, entries: [{ ...entry, id }], pages: [{ url, text, official: true }], today: '2026-12-27',
    } as any)).toEqual([]);
    expect(answer.fields.title).toBe('免费模型新说明');
    expect(answer.fields.models).toEqual(id === entry.id ? ['a'] : null);
  }
});
