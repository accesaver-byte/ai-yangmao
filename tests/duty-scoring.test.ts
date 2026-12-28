import { expect, it } from 'vitest';
import { dutyFactsChanged } from '../src/shared/duty';
import { readFileSync } from 'node:fs';

it.each([
  [{ evidence: { url: 'old' } }, { evidence: { url: 'new' } }, false],
  [{ audience: 'unclear' }, { audience: 'all' }, false],
  [{ audience: 'old' }, { audience: 'all' }, true],
  [{ claimMethod: 'auto' }, { claimMethod: 'form' }, true],
  [{ type: 'standing' }, { type: 'free' }, true],
  [{ requirements: ['net', 'targeted'] }, { requirements: ['net'] }, true],
  [{ requirements: ['none', 'pay:Pro', 'net'] }, { requirements: ['net', 'pay:Max', 'unknown'] }, false],
  [{ valueText: '奖励 1 亿' }, { valueText: '奖励 100 万' }, true],
  [{ title: '12 月 31 日送 10 美元' }, { title: '送 10 美元' }, false],
  [{ title: '送 10 美元' }, { title: '免费领取' }, false],
  [{ title: '送 10 美元' }, { title: '送 20 美元', steps: ['先领 10 美元'] }, false],
  [{ models: ['FLUX', 'Alpha'] }, { models: ['Alpha', 'Beta'] }, false],
  [{ models: ['Alpha', 'Beta'] }, { models: ['Alpha'] }, true],
  [{ claimEnd: null, claimStart: '2026-01-01' }, { claimEnd: '2026-01-02' }, false],
])('scores %j against %j', (before, after, wrong) => {
  expect(dutyFactsChanged('update', before, after)).toBe(wrong);
});
it('accepts any confirmed end date only for ended', () => {
  const before = { claimEnd: '2026-12-01' },
    after = { claimEnd: '2026-12-02' };
  expect(dutyFactsChanged('ended', before, after)).toBe(false);
  expect(dutyFactsChanged('ended', before, {})).toBe(true);
  expect(dutyFactsChanged('update', before, after)).toBe(true);
});
it('compares normalized membership alternatives without catalog metadata', () => {
  const member = (revision: number, plans: string[]) => ({
    membershipRequirement: {
      schemaVersion: 'membership-v1' as const,
      status: 'confirmed' as const,
      catalogRevision: revision,
      evidenceUrls: ['https://vendor.example/'],
      anyOf: [{ allOf: [{ productId: 'vendor', scope: 'plans' as const, planIds: plans, excludePlanIds: [] }] }],
    },
  });
  expect(dutyFactsChanged('update', member(1, ['a', 'b']), member(2, ['b', 'a']))).toBe(false);
  expect(dutyFactsChanged('update', member(1, ['a']), member(2, ['b']))).toBe(true);
});
it('tells the editor to qualify narrower titles and distinguish paid bundles from bonuses', () => {
  const prompt = readFileSync('scripts/duty/prompt.md', 'utf8');
  expect(prompt).toMatch(/能领的人变少.*标题.*限制/);
  expect(prompt).toMatch(/付费档.*paid_bundle.*额外加赠.*翻倍.*update/);
});

it.each([
  [{ valueText: '最多 3 天' }, { title: '送 500 积分', valueText: '限时体验' }],
  [{ title: '免费 3 天', valueText: null }, { title: '免费体验', valueText: '送 500 积分' }],
  [{ valueText: '最多 3 天', steps: ['领取 500 积分'] }, { valueText: '送 500 积分' }],
  [{ title: '送 500 积分', creditValidity: '有效期 3 天' }, { title: '免费 3 天' }],
])('does not infer a replacement from untouched or previously supplied numbers in %j', (before, after) => {
  expect(dutyFactsChanged('update', before, after)).toBe(false);
});

it('keeps the limited unlimited-model exception consistent in both prompts', () => {
  const duty = readFileSync('scripts/duty/prompt.md', 'utf8');
  for (const rules of [duty, readFileSync('.claude/skills/yangmao-review/SKILL.md', 'utf8')]) {
    expect(rules).toMatch(/OpenCode Go.*Limited time.*∞.*模型/);
    expect(rules).not.toMatch(/Beam Contributor|Iceman Contributor Free/);
  }
  expect(duty).toMatch(/paid_bundle.*扣套餐额度.*次数或积分上限/);
  for (const prompt of [duty, readFileSync('pipeline/llm.ts', 'utf8')]) {
    expect(prompt).toMatch(/限时.*不限量.*不扣套餐额度.*合一条.*perk.*会员门槛.*期限/);
    expect(prompt).toMatch(/常设不限量模式.*Relax.*Explore/);
  }
});
