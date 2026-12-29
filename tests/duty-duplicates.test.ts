import { expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/d1';
import { offers } from '../src/db/schema';
import {
  checkAnswer,
  dutyAnswer,
  dutyDirectory,
  shortlist,
  type DutyItem,
  type DutyEntry,
  type DutyTerms,
} from '../src/shared/duty';
import { sha256 } from '../src/shared/identity/normalize';
import { parked } from '../scripts/duty/judge';
import { fixture, request, submit } from './duty-fixture';
import { displayOffer } from './fixtures/identity/offer';

const item: DutyItem = {
  ref: 'lead:one',
  kind: 'lead',
  revision: '1',
  title: 'Claim your complimentary access',
  text: 'English listing',
  sourceUrl: 'https://other.example/news',
  platformId: 'vendor',
  terms: null,
  deadline: null,
  quotes: [],
  snippets: null,
};
const listing = (title: string, type = 'gift', valueText = '免费体验', models: string[] = []): DutyTerms => ({
  title,
  type,
  valueText,
  models,
  claimStart: null,
  claimEnd: null,
  creditValidity: null,
  endKind: 'unknown',
  sourceTz: 'UTC',
  requirements: ['net'],
  tags: [],
  audience: 'all',
  steps: [],
  claimMethod: 'signup',
  modalities: ['text'],
});
const entry = (terms: DutyTerms, id = 'previous'): DutyEntry => ({
  id,
  code: 'prev',
  terms,
  status: 'live',
  url: 'https://vendor.example/previous',
  quotes: [],
});
const url = 'https://vendor.example/new';
function compare(fields: DutyTerms, entries: DutyEntry[], why = '') {
  const text = [fields.title, fields.valueText, ...fields.models, 'Claim this benefit.'].join(' ');
  const answer = dutyAnswer.parse({
    ...parked(item.ref),
    verdict: 'new',
    officialUrl: url,
    fields,
    snippets: [text],
    differs: entries.map((e) => ({ entryId: e.id, aspect: 'audience', why })),
  });
  return checkAnswer({ item, answer, entries, pages: [{ url, text, official: true }], today: '2026-12-28' });
}
const pairs = [
  [
    listing('千问办公首次激活桌面端送个人基础版会员或500积分', 'trial'),
    listing('千问办公首次激活桌面端：送 30 天个人基础版会员或 500 积分', 'trial'),
  ],
  [
    listing('WorkBuddy 国际版新用户注册赠送 250 积分', 'new'),
    listing('WorkBuddy 海外版：新用户注册送 250 积分', 'new'),
  ],
  [
    listing('Google AI Studio 免费开放 Gemini Helium', 'free', '免费调用', ['Gemini Helium']),
    listing('Google AI Studio 免费额度', 'standing', '每月可用', ['Gemini Helium', 'Gemini Pro']),
  ],
  [listing('OpenAI 美国军人及退伍、退休军人免费领一年 ChatGPT Plus'), listing('ChatGPT Plus 退伍军人免费一年')],
  [
    listing('Perplexity Mac App 和 CLI 付费用户获赠 10 万编程积分', 'perk'),
    listing('Perplexity 付费会员送 10 万编程积分（约 $1,000）', 'perk'),
  ],
];
it.each(pairs)('flags the existing ID on an unexplained first new answer for $title', async (next, old) => {
  const distractors = Array.from({ length: 6 }, (_, i) =>
    entry(listing('Claim your complimentary access ' + i, 'trial', 'English listing'), 'd' + i),
  );
  const entries = [...distractors, entry(old)];
  expect(shortlist(item, entries).map((e) => e.id)).not.toContain('previous');
  expect(compare(next, entries)[0]).toBe('similar_unexplained:previous');
  const f = fixture();
  try {
    await f.call('runs', { runId: 'run' });
    f.sqlite.exec(
      `update leads set title='Claim your complimentary access',resolution='{"status":"manual"}' where id=1`,
    );
    await drizzle(f.db)
      .insert(offers)
      .values({
        ...displayOffer(),
        ...old,
        id: 'previous',
        reviewState: 'approved',
        evidence: { ...displayOffer().evidence, url: 'https://vendor.example/old' },
      } as any);
    const text = [next.title, next.valueText, ...next.models].join(' ');
    const r = await request(f, 'lead', { verdict: 'new', fields: next, snippets: [text] }, url);
    r.pages[0].sourceText = text;
    r.pages[0].sourceFetch.contentHash = await sha256(text);
    const first = await f.call('decisions', r);
    expect(first.count).toBeLessThanOrEqual(50);
    expect(first.body).toEqual({ state: 'refused', problems: ['similar_unexplained:previous'] });
  } finally {
    f.sqlite.close();
  }
});

it('checks Grok Bot against a different issuer by a whitespace-independent official quotation', async () => {
  const f = fixture();
  try {
    await f.call('runs', { runId: 'run' });
    f.sqlite
      .exec(`insert into platforms(id,name,type,status,site) values('cursor','Cursor','tool','approved','https://cursor.example'),('xai','xAI','lab','approved','https://xai.example');
      update leads set title='Grok Bot free trial',resolution='{"status":"manual"}' where id=1`);
    const text = 'Some accounts can try Grok Bot before they pay for up to seven days.';
    await drizzle(f.db)
      .insert(offers)
      .values({
        ...displayOffer(),
        platformId: 'cursor',
        id: 'cursor-grok',
        title: 'Grok Bot 首次免费试用额度（最长 7 天）',
        reviewState: 'approved',
        evidence: {
          ...displayOffer().evidence,
          url: 'https://cursor.example/grok',
          excerpts: { benefit: 'Notice: ' + text.replace('Grok Bot', 'Grok\n　Bot') },
        },
      });
    const r = await request(
      f,
      'lead',
      {
        verdict: 'new',
        fields: { title: 'Grok Bot 部分账号可免费试用 7 天', valueText: '可试用', type: 'trial' },
        snippets: [text],
      },
      'https://xai.example/trial',
    );
    r.pages[0].sourceText = text;
    r.pages[0].sourceFetch.contentHash = await sha256(text);
    const { body: first, count } = await f.call('decisions', r);
    expect(count).toBeLessThanOrEqual(50);
    expect(first).toMatchObject({
      state: 'refused',
      problems: expect.arrayContaining(['similar_unexplained:cursor-grok']),
    });
    expect(first.otherVendors).toEqual([
      { id: 'cursor-grok', title: 'Grok Bot 首次免费试用额度（最长 7 天）', vendor: 'Cursor' },
    ]);
    r.answer.differs = [
      { entryId: 'cursor-grok', aspect: 'claim', why: '本次由独立机器人直接发放，旧活动须通过编辑器领取' },
    ];
    expect((await submit(f, r)).problems).not.toContain('similar_unexplained:cursor-grok');
  } finally {
    f.sqlite.close();
  }
});

it.each([
  [
    '美国买三星 Galaxy XR 送 12 个月',
    '英国买三星 Galaxy XR 送 12 个月',
    '本次只限美国购买的设备，原条目只限英国购买的设备',
  ],
  ['Hy4.1 Flash 国际版限时免费', 'Hy4.1 Flash 国内版限时免费', '本次是国际版账号，旧条目只让国内账号参加'],
  [
    '/impeccable 技能送 5000 credits',
    '/teardown 技能送 5000 credits',
    '必须使用 impeccable 技能，旧条目要求运行 teardown 技能',
  ],
])('allows a specific distinction for %s', (next, old, why) => {
  const compareWith = (reason: string) => compare(listing(next), [entry(listing(old))], reason);
  for (const bad of ['', '地区不同', next, old, old + '。' + old])
    expect(compareWith(bad)).toContain('similar_unexplained:previous');
  expect(compareWith(why)).toEqual([]);
});

it('normalizes amounts and models independently from titles and ignores dates and small numbers', () => {
  expect(
    compare(listing('编程额度', 'perk', '赠送 10 万'), [entry(listing('会员加赠', 'perk', '100,000 credits'))]),
  ).toEqual(['similar_unexplained:previous']);
  expect(
    compare(listing('限时开放', 'free', '不限量', ['GLM 5.3 Free']), [
      entry(listing('常驻目录', 'standing', '按日刷新', ['GLM-5.3', 'Other'])),
    ]),
  ).toEqual(['similar_unexplained:previous']);
  expect(
    compare(listing('春季福利', 'gift', '2026 年获赠 12 次'), [
      entry(listing('年度计划', 'gift', '2026 年学生免单 12 个月')),
    ]),
  ).toEqual([]);
  expect(compare(listing('注册礼', 'new', '250 积分'), [entry(listing('教师资格', 'gift', '每月 250 次'))])).toEqual(
    [],
  );
});
it('ranks before applying the five-match cap and never pages into new questions after explanation', () => {
  const next = listing('新活动', 'gift', '赠送 500 积分');
  const entries = [
    ...Array.from({ length: 8 }, (_, i) => entry(listing('其他活动' + i, 'gift', '500 credits'), 'id-' + i)),
    entry(next),
  ];
  const hits = compare(next, entries);
  expect(hits).toHaveLength(5);
  expect(hits[0]).toBe('similar_unexplained:previous');
  expect(compare(next, entries, '新活动面向受邀人，历史活动只给邀请人积分')).toEqual([]);
});

// Synthetic comparators exercise both sides of the similarity threshold without inventing production rows.
it.each([
  ['AWS Quick 首次使用赠额', 'AWS 数据库限时优惠', '新条目针对 Quick 使用者，原条目只覆盖数据库实例'],
  ['Kiro 初创企业免费额度', 'Kiro 学生计划', '本次面向初创企业，旧活动仅提供给在读学生'],
  ['Grok Builders 开发者奖励', 'Grok Bot 首次免费试用', '开发者奖励用于构建应用，旧条目只提供机器人试用'],
  ['Lovable 瑞典用户专享', 'Lovable 教育计划', '这次以瑞典居住地为条件，旧条目须核实学生身份'],
  ['Google Cloud Express Mode 免费调用', 'Google Cloud 教育资助', '这是快捷模式专用调用，原计划需要学校提交申请'],
  ['ChatGPT Business 双倍额度', 'ChatGPT Business 首月额度', '本次按付费团队现有用量翻倍，旧活动面向首月新团队'],
  ['Vercel Parallel 搜索免费开放', 'Vercel Parallel 抓取免费开放', '本次对应搜索接口，旧活动仅允许调用网页抓取接口'],
])('allows a genuine new offer after at most one clarification: %s', (title, old, why) => {
  const next = listing(title),
    entries = [entry(listing(old))];
  const problems = compare(next, entries);
  expect(problems.length).toBeLessThanOrEqual(1);
  if (problems.length) expect(problems).toEqual(['similar_unexplained:previous']);
  expect(compare(next, entries, why)).toEqual([]);
});
it('orders current, upcoming and recent history and caps the compact list at 150', () => {
  const current = entry(listing('当前活动'), 'live');
  const old = { ...current, status: 'ended' as const, terms: { ...current.terms, claimEnd: '2026-10-29' } };
  const rows = [
    { ...old, id: 'recent' },
    { ...old, id: 'ancient', terms: { ...old.terms, claimEnd: '2026-10-28' } },
    { ...current, id: 'soon', upcoming: true },
    current,
    { ...current, status: 'pending' as const },
  ];
  expect(dutyDirectory(rows, '2026-12-28').map((line) => line.split('｜')[0])).toEqual(['live', 'soon', 'recent']);
  expect(dutyDirectory([...rows, ...Array(180).fill(current)], '2026-12-28')).toHaveLength(150);
});
it('requires 40 non-whitespace characters in one verified quotation from another approved issuer', async () => {
  const f = fixture();
  try {
    await f.call('runs', { runId: 'run' });
    f.sqlite
      .exec(`insert into platforms(id,name,type,status,site) values('other','Other','tool','approved','https://other.example');
      update leads set title='Vendor free trial',resolution='{"status":"manual"}' where id=1`);
    const quote = 'a'.repeat(39) + 'b';
    await drizzle(f.db)
      .insert(offers)
      .values({
        ...displayOffer(),
        id: 'cross',
        platformId: 'other',
        reviewState: 'approved',
        evidence: { ...displayOffer().evidence, excerpts: { benefit: quote } },
      });
    const r = await request(
      f,
      'lead',
      { verdict: 'new', fields: { title: '新试用', valueText: '免费试用', type: 'trial' }, snippets: [quote] },
      url,
    );
    r.pages[0].sourceText = quote;
    r.pages[0].sourceFetch.contentHash = await sha256(quote);
    expect((await submit(f, r)).problems).toContain('similar_unexplained:cross');
    r.answer.snippets = ['a'.repeat(39) + '   '];
    r.answer.fields.valueText = '送 900 次';
    expect((await submit(f, r)).problems).toEqual(['value_not_quoted:900']);
    r.answer.snippets = [quote];
    f.sqlite.exec(
      `update offers set evidence=json_set(evidence,'$.excerpts.benefit','${quote.slice(0, 20)}','$.excerpts.claim','${quote.slice(20)}') where id='cross'`,
    );
    expect((await submit(f, r)).problems).toEqual(['value_not_quoted:900']);
    f.sqlite.exec(
      `update offers set evidence=json_set(evidence,'$.excerpts.benefit','${quote}'),review_state='pending' where id='cross'`,
    );
    expect((await submit(f, r)).problems).toEqual(['value_not_quoted:900']);
  } finally {
    f.sqlite.close();
  }
});
