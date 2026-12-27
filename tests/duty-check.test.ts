import { it, expect } from 'vitest';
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
  'quote_missing:amount': { aspects: { ...aspects, amount: { ...changed, now: null } } },
  'quote_not_on_page:amount': { aspects: { ...aspects, amount: { ...changed, quote: 'unrelated' } } },
  entry_unknown: { entryId: null },
  aspect_changed: { aspects: { ...aspects, amount: changed } },
  'new_facts:20000': {},
  nothing_changed: { verdict: 'update' },
  'field_not_covered:models': { verdict: 'update', fields: { models: ['a'] } },
  'value_not_quoted:300': { verdict: 'update', fields: { valueText: '300' } },
  'date_not_quoted:2026-12-29': { verdict: 'update', fields: { claimEnd: '2026-12-29' } },
  ended_without_proof: { verdict: 'ended' },
  'incomplete:title': { verdict: 'new' },
  'similar_unexplained:kiro-free': { verdict: 'new', fields: terms },
  official_page_missing: { verdict: 'new', officialUrl: null },
  snippets_missing: { verdict: 'new', snippets: [] },
  category_missing: { verdict: 'reject' },
  public_text: { verdict: 'new', fields: { ...terms, title: '微信' } },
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
      { verdict: 'new', differs: [{ entryId: '6', why: ' ' }] },
      { sourceUrl: null },
      Array.from({ length: 7 }, (_, i) => ({ ...entry, id: String(i) })),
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
