import { expect, it } from 'vitest';
import { runDuty } from '../scripts/duty/run';
import { pageReader } from '../scripts/duty/pages';
import { parked, type Batch } from '../scripts/duty/judge';
import type { DutyAnswer, DutyEntry, DutyItem, DutyTerms } from '../src/shared/duty';

const url = 'https://vendor.example/pricing';
const quote = 'New users can request the free trial online.';
const oldTerms: DutyTerms = {
  title: '免费试用',
  type: 'trial',
  valueText: '原福利',
  claimMethod: 'signup',
  audience: 'new',
  steps: [],
  requirements: ['net'],
  modalities: ['text'],
  tags: [],
  models: [],
  creditValidity: null,
  claimStart: null,
  claimEnd: null,
  sourceTz: 'UTC',
  endKind: 'unknown',
};
type Scenario = {
  old: string;
  next: string;
  page: string;
  validity?: string;
  nextValidity?: string;
  steps?: string[];
  maxCalls?: number;
  fix?: string;
  verdict?: DutyAnswer['verdict'];
  failures?: number;
  fallback?: boolean;
};
async function simulate(s: Scenario) {
  const terms = { ...oldTerms, valueText: s.old, creditValidity: s.validity ?? null, steps: s.steps ?? [] };
  const item: DutyItem = {
    kind: 'card',
    ref: 'card:test',
    revision: '0',
    platformId: 'vendor',
    terms,
    title: terms.title,
    text: '',
    quotes: [],
    snippets: null,
    sourceUrl: url,
    deadline: null,
  };
  const entry: DutyEntry = { id: 'original', code: 'test', terms, status: 'live', url, quotes: [] };
  const calls: Batch[] = [],
    submitted: DutyAnswer[] = [];
  const api = async (path: string, body: any) => {
    if (path.startsWith('/work?')) return { items: path.includes('kind=card') ? [item] : [], nextCursor: null };
    if (path === '/vendors/vendor')
      return {
        platform: { id: 'vendor', name: 'Vendor', site: 'https://vendor.example', xHandles: [], staffHandles: [] },
        sources: [],
        products: [],
        entries: [entry],
      };
    if (path === '/decisions') {
      submitted.push(body.answer);
      return { state: 'asked', problems: [] };
    }
    return { more: false };
  };
  const read = pageReader(async (address) => ({
    text: [quote, s.page, 'More information. '.repeat(20)].join('\n'),
    via: 'direct',
    originalUrl: address,
    finalUrl: address,
    fetchedUrl: address,
    sourceVerified: true,
  }));
  const result = await runDuty(
    {
      api: api as any,
      read,
      log: () => {},
      now: Date.now,
      judge: async (batch) => {
        calls.push(batch);
        const a = parked(item.ref);
        if (s.fallback && calls.length > 1) return [a];
        a.verdict = s.verdict ?? 'update';
        a.officialUrl = url;
        a.entryId = entry.id;
        a.snippets = [quote];
        if (a.verdict === 'update') {
          a.aspects[s.nextValidity ? 'deadline' : 'audience'] = {
            state: 'changed',
            now: '新用户',
            quote: calls.length <= (s.failures ?? 0) ? null : quote,
          };
          a.fields = Object.fromEntries(
            Object.keys(terms).map((k) => [
              k,
              k === 'creditValidity' && s.nextValidity
                ? s.nextValidity
                : k === 'valueText' && !s.nextValidity
                  ? calls.length > 1 && s.fix
                    ? s.fix
                    : s.next
                  : null,
            ]),
          ) as DutyAnswer['fields'];
        } else if (a.verdict === 'new') {
          a.fields = { ...terms, valueText: s.next, creditValidity: null };
          a.differs = [{ entryId: entry.id, aspect: 'claim', why: '旧条目是控制台额度，新条目在移动应用独立领取' }];
        } else if (a.verdict === 'ended') a.aspects.available = { state: 'changed', now: '已结束', quote };
        return [a];
      },
    },
    { maxCalls: s.maxCalls ?? 10, minutes: 75, backfill: 0 },
  );
  expect(result.ok).toBe(true);
  expect(submitted).toHaveLength(1);
  expect(submitted[0].verdict).toBe(s.verdict ?? 'update');
  return { calls, answer: submitted[0], stats: result.stats };
}
const cloud = {
  old: 'Google Cloud 新用户可领 $300。须从未是 Google Cloud、Maps Platform、Firebase 付费用户。试用账号不能用 GPU 和 Marketplace。',
  next: 'Google Cloud 新用户可在线申请 $300 试用金。',
  page: 'Google Cloud $300 trial. No previous paid use of Maps Platform or Firebase. GPUs and Marketplace excluded.',
};
const copilot = {
  old: 'Copilot 免费层，已有 Business/Enterprise 席位者不适用。',
  next: 'Copilot 免费层可在线申请。',
  page: 'Copilot Business and Enterprise',
};
it('08j1 returns the dropped restrictions together once and accepts the correction', async () => {
  const { calls, answer, stats } = await simulate({ ...cloud, fix: cloud.old });
  expect(calls).toHaveLength(2);
  expect(calls[1].problems?.['card:test']).toEqual(['fact_lost:Maps、Platform、Firebase、GPU、Marketplace']);
  expect(answer.fields?.valueText).toBe(cloud.old);
  expect(stats.refused).toBe(0);
});
it('adr4 accepts an unchanged second answer after one advisory', async () => {
  const { calls, answer } = await simulate(copilot);
  expect(calls).toHaveLength(2);
  expect(calls[1].problems?.['card:test']).toEqual(['fact_lost:Business、Enterprise']);
  expect(answer.fields?.valueText).toBe(copilot.next);
});
it('compares merged public fields, including unchanged validity and steps', async () => {
  const { calls } = await simulate({
    old: '提供 Gemini、Gemma，第二年仅抵扣 20%，截至 2027年1月3日。',
    validity: '两年，第二年仅抵扣 20%',
    steps: ['登录 Gemini'],
    next: '申请试用',
    page: 'Gemini Gemma, 20% until Jan 3, 2027',
  });
  expect(calls[1].problems?.['card:test']).toEqual(['fact_lost:Gemma、2027-01-03']);
});
it('does not flag removed page terms, generic words, equivalent quantities, case or plurals', async () => {
  const { calls } = await simulate({
    old: 'GPU API AI FAQ URL 1 万 Tokens Credits Marketplace Enterprise',
    next: '10,000 gpus marketplaces',
    page: 'GPU API AI FAQ URL 10K tokens credits marketplaces',
  });
  expect(calls).toHaveLength(1);
});
it('warns about a removed number and never parks a valid answer on an unusable follow-up', async () => {
  const { calls, answer } = await simulate({
    old: '原价抵扣 20%',
    next: '新用户免费体验',
    page: '20% discount',
    fallback: true,
  });
  expect(calls[1].problems?.['card:test']).toEqual(['fact_lost:20']);
  expect(answer.fields?.valueText).toBe('新用户免费体验');
});
it.each(['new', 'ended', 'same'] as const)('skips fact_lost for %s', async (verdict) => {
  const { calls } = await simulate({ ...copilot, verdict });
  expect(calls).toHaveLength(1);
});
it('reserves the advisory outside both correction attempts and skips it at the call limit', async () => {
  const full = await simulate({ ...copilot, failures: 2 });
  expect(full.stats.calls).toBe(4);
  expect(full.stats.refused).toBe(2);
  const capped = await simulate({ ...copilot, failures: 2, maxCalls: 3 });
  expect(capped.stats.calls).toBe(3);
  expect(capped.answer.fields?.valueText).toBe(copilot.next);
});
it('checks a change to validity alone and retains facts elsewhere in the old terms', async () => {
  const r = await simulate({
    old: '每月 20 积分',
    next: '',
    validity: '20 积分仅限 Enterprise，在 2027-02-15 前使用',
    nextValidity: '当月有效',
    page: '20 credits for Enterprise until February 15, 2027',
  });
  expect(r.calls[1].problems?.['card:test']).toEqual(['fact_lost:Enterprise、2027-02-15']);
  expect(r.answer.fields?.creditValidity).toBe('当月有效');
});
