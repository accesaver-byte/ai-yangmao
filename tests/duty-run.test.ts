import { it, expect, vi } from 'vitest';
import { runDuty } from '../scripts/duty/run';
import { DutyHttpError } from '../scripts/duty/api';
import { JudgeBreach, JudgeFailed, JudgeUnavailable, parked, type Batch } from '../scripts/duty/judge';
import { pageReader } from '../scripts/duty/pages';
import type { DutyItem } from '../src/shared/duty';

const opts = { minutes: 75, maxCalls: 60, backfill: 40 };
function item(kind: DutyItem['kind'], id: string): DutyItem {
  return {
    ref: kind + ':' + id,
    kind,
    revision: 'v',
    platformId: 'vendor',
    title: 'PRIVATE TITLE',
    text: 'secret post',
    sourceUrl: 'https://example.org/' + id,
    terms: null,
    deadline: null,
    quotes: [],
    snippets: ['old passage'],
  };
}
function fixture(items: DutyItem[]) {
  let time = Date.parse('2026-12-27T12:00Z');
  const requests: string[] = [],
    log = vi.fn(),
    decisions: any[] = [],
    reports: any[] = [];
  const decide = vi.fn((body: any) => ({
    state: body.answer.verdict === 'park' ? 'parked' : 'done',
    problems: [] as string[],
  }));
  const api = vi.fn(async (path: string, body: any) => {
    requests.push(path);
    if (path === '/runs')
      return { stage: { newWaitHours: 20, updates: 'confirm' }, caps: { new: 15, update: 15, close: 60 } };
    if (path === '/settle') return { more: requests.length === 2, published: 0, dropped: 0 };
    if (path.startsWith('/work?')) {
      const params = new URL(path, 'https://local.test').searchParams;
      const kind = params.get('kind') as DutyItem['kind'],
        cursor = params.get('cursor') ?? '';
      const limit = { card: 20, lead: 50, offer: 100 }[kind];
      const rows = items
        .filter((i) => i.kind === kind && i.ref > cursor)
        .sort((a, b) => (a.ref < b.ref ? -1 : 1));
      return { items: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1].ref : null };
    }
    if (path === '/pages') {
      reports.push(...body.checks);
      return { ok: true };
    }
    if (path === '/vendors') return { platforms: [] };
    if (path === '/vendors/vendor')
      return {
        platform: {
          id: 'vendor',
          name: 'Vendor',
          site: 'https://example.org',
          aliases: [],
          xHandles: [],
          staffHandles: [],
          wechat: null,
        },
        entries: [],
        sources: [],
        products: [],
        profile: '',
      };
    if (path === '/decisions') {
      decisions.push(body);
      return decide(body);
    }
    if (path.endsWith('/finish')) return { ok: true };
    throw Error('bad path');
  });
  const read = pageReader(async (url) => {
    requests.push('read ' + url);
    if (url.endsWith('bad')) throw Error();
    return {
      text: (url.endsWith('same') ? 'old passage' : 'new passage').repeat(30),
      via: 'direct',
      originalUrl: url,
      finalUrl: url,
      fetchedUrl: url,
      sourceVerified: true,
    };
  });
  const judge = vi.fn(async (b: Batch) =>
    b.items.map(({ item: i }) => ({
      ...parked(i.ref),
      officialUrl: i.sourceUrl,
      snippets: ['new passage'],
    })),
  );
  const run = (options: Parameters<typeof runDuty>[1] = opts) => runDuty({ api: api as any, read, judge, now: () => time, log }, options);
  return {
    run,
    judge,
    api,
    log,
    requests,
    reports,
    decisions,
    decide,
    expire: () => {
      time += 80 * 60000;
    },
  };
}
it('settles, checks pages, prioritizes work, fetches named sources and finishes without logging titles', async () => {
  const f = fixture([
    item('offer', 'same'),
    item('offer', 'bad'),
    item('offer', 'changed'),
    { ...item('offer', 'base'), snippets: null },
    item('card', 'card'),
    item('lead', 'lead'),
    { ...item('lead', 'urgent'), deadline: '2026-12-28' },
  ]);
  f.judge.mockImplementationOnce(async () => [
    { ...parked('lead:urgent'), officialUrl: 'https://example.org/named' },
  ]);
  const result = await f.run();
  expect(result).toMatchObject({
    ok: true,
    stats: { checked: 4, changed: 1, unreadable: 1, parked: 5, left: 0 },
  });
  expect(f.requests.slice(0, 3)).toEqual(['/runs', '/settle', '/settle']);
  expect(f.requests.at(-1)).toMatch(/finish$/);
  expect(f.reports.map((p) => p.state)).toEqual(['unreadable', 'same']);
  expect(f.requests).toContain('read https://example.org/named');
  expect(f.judge.mock.calls[1][0].problems).toEqual({
    'lead:urgent': ['page_added:https://example.org/named', 'search_enabled'],
  });
  expect(f.requests.indexOf('read https://example.org/named')).toBeLessThan(f.requests.indexOf('/decisions'));
  expect(f.judge.mock.calls.flatMap(([b]) => b.items.map((i) => i.item.ref))).toEqual([
    'lead:urgent',
    'lead:urgent',
    'card:card',
    'card:card',
    'offer:changed',
    'lead:lead',
    'lead:lead',
    'offer:base',
  ]);
  expect(JSON.stringify(f.log.mock.calls)).not.toContain('PRIVATE TITLE');
});
it('keeps submitted work and reports a model outage', async () => {
  const f = fixture(Array.from({ length: 16 }, (_, i) => item('card', String(i))));
  f.judge.mockImplementation(async (b) => {
    if (f.decisions.length) throw new JudgeUnavailable('quota');
    return b.items.map(({ item }) => parked(item.ref));
  });
  const result = await f.run();
  expect(result.ok).toBe(false);
  expect(result.note).toMatch(/[一-龥]/);
  expect(f.decisions.length).toBeGreaterThan(0);
  expect(f.requests.at(-1)).toMatch(/finish$/);
});
it('counts items left by the clock and budget', async () => {
  const f = fixture(Array.from({ length: 9 }, (_, i) => item('card', String(i))));
  f.judge.mockImplementation(async () => {
    f.expire();
    return [];
  });
  expect((await f.run()).stats.left).toBe(9);
  expect((await fixture([item('card', 'one')]).run({ ...opts, maxCalls: 0 })).stats.left).toBe(1);
});
it('returns refusal codes twice then parks', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementation(async () => [
    { ...parked('card:one'), verdict: 'reject', rejectCategory: 'non_ai' },
  ]);
  f.decide
    .mockReturnValueOnce({ state: 'refused', problems: ['guard'] })
    .mockReturnValueOnce({ state: 'refused', problems: ['guard'] })
    .mockReturnValueOnce({ state: 'refused', problems: ['guard'] });
  expect((await f.run()).stats.parked).toBe(1);
  expect(f.judge).toHaveBeenCalledTimes(3);
  expect(f.judge.mock.calls[1][0].problems).toEqual({ 'card:one': ['guard'] });
  expect(f.judge.mock.calls[2][0].problems).toEqual({ 'card:one': ['guard'] });
  expect(f.decisions.at(-1).answer.verdict).toBe('park');
});
it('never retries a changed revision', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementation(async () => [
    { ...parked('card:one'), verdict: 'reject', rejectCategory: 'non_ai' },
  ]);
  f.decide.mockReturnValue({ state: 'dropped', problems: [] });
  expect((await f.run()).stats.dropped).toBe(1);
  expect(f.judge).toHaveBeenCalledTimes(1);
});
it('returns local validation problems and leaves a capped lane for tomorrow', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementationOnce(async () => [{ ...parked('card:one'), verdict: 'same' }]);
  f.judge.mockImplementationOnce(async () => [
    { ...parked('card:one'), verdict: 'reject', rejectCategory: 'non_ai' },
  ]);
  f.decide.mockReturnValue({ state: 'refused', problems: ['cap:close'] });
  expect((await f.run()).stats).toMatchObject({ calls: 2, left: 1, refused: 2 });
  expect(f.judge.mock.calls[1][0].problems).toEqual({ 'card:one': ['entry_unknown'] });
  expect(f.decisions).toHaveLength(1);
});
it('keeps reset work out and batches only three per vendor with shared pages together', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => item('card', String(i)));
  rows[4].sourceUrl = rows[0].sourceUrl;
  rows[3].platformId = 'openai';
  rows[3].terms = { tags: ['reset'] } as any;
  const f = fixture(rows);
  f.judge.mockImplementation(async (b) =>
    b.items.map(({ item }) => ({ ...parked(item.ref), verdict: 'reject', rejectCategory: 'non_ai' })),
  );
  expect((await f.run()).stats).toMatchObject({ seen: 4, calls: 2 });
  const calls = f.judge.mock.calls.map(([b]) => b);
  expect(calls.every((b) => !b.search && b.items.length <= 3)).toBe(true);
  expect(
    calls.find((b) => b.items.some((i) => i.item.ref === 'card:0'))?.items.map((i) => i.item.ref),
  ).toContain('card:4');
});
it('reports at most fifty per page request and respects backfill', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => ({ ...item('offer', 'same'), ref: 'offer:' + i }));
  const f = fixture([...rows, { ...item('offer', 'blank'), snippets: null }]);
  expect((await f.run({ ...opts, backfill: 0 })).stats).toMatchObject({ checked: 52, left: 1, calls: 0 });
  expect(
    f.api.mock.calls.filter(([path]) => path === '/pages').map(([, body]) => body.checks.length),
  ).toEqual([50, 1]);
});
it('finishes only after acquiring the run lock', async () => {
  const f = fixture([]);
  f.api.mockRejectedValueOnce(new Error('409'));
  await expect(f.run()).rejects.toThrow('409');
  expect(f.api).toHaveBeenCalledTimes(1);
});
it('resolves a single vendor, sends ambiguous candidates, and searches for unknown vendors', async () => {
  const rows = ['Vendor', 'Compare Vendor and Other', 'Nothing', 'Another tool'].map((title, i) => ({
    ...item('lead', String(i)),
    title,
    text: i === 3 ? 'powered by Vendor' : 'secret post',
    platformId: null,
  }));
  const f = fixture(rows);
  const base = f.api.getMockImplementation()!;
  f.api.mockImplementation(async (path, body) =>
    path === '/vendors'
      ? {
          platforms: [
            { id: 'vendor', name: 'Vendor' },
            { id: 'other', name: 'Other' },
          ],
        }
      : base(path, body),
  );
  await f.run();
  const calls = f.judge.mock.calls.map(([b]) => b);
  expect(calls.find((b) => b.items[0].item.ref === 'lead:0')?.vendor?.platform.id).toBe('vendor');
  expect(calls.find((b) => b.items[0].item.ref === 'lead:1')?.items[0].candidates).toHaveLength(2);
  expect(calls.find((b) => b.items[0].item.ref === 'lead:2')).toMatchObject({ vendor: null, search: true });
  const hinted = calls.find((b) => b.items[0].item.ref === 'lead:3');
  expect(hinted?.vendor).toBeNull();
  expect(hinted?.items[0].candidates).toMatchObject([{ id: 'vendor' }]);
});
it('submits a community rejection to the Worker without official evidence', async () => {
  const f = fixture([{ ...item('card', 'one'), sourceUrl: 'https://media.example/article' }]);
  f.judge.mockImplementation(async () => [
    { ...parked('card:one'), verdict: 'reject', rejectCategory: 'non_ai' },
  ]);
  expect((await f.run()).stats.done).toBe(1);
  expect(f.judge.mock.calls[0][0].search).toBe(true);
  expect(f.decisions.map((d) => d.answer.verdict)).toEqual(['reject']);
});
it('continues after a bad group and logs only safe identifiers', async () => {
  const f = fixture([item('card', 'one'), item('lead', 'two')]);
  f.decide.mockImplementationOnce(() => {
    throw new DutyHttpError(500);
  });
  expect(await f.run()).toMatchObject({
    ok: true,
    note: expect.stringContaining('接口返回 500'),
    stats: { left: 1, parked: 1 },
  });
  expect(f.log.mock.calls[0][0]).toMatch(/card:one/);
  expect(f.log.mock.calls[0][0]).toContain('DutyHttpError');
  expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/PRIVATE TITLE|secret post/);
});
it('stops after three consecutive failed groups, resetting on success', async () => {
  const f = fixture(Array.from({ length: 27 }, (_, i) => ({ ...item('card', String(i)), sourceUrl: null })));
  let n = 0;
  f.judge.mockImplementation(async (b) => {
    if (++n !== 3) throw new JudgeFailed('PRIVATE TITLE');
    return b.items.map(({ item }) => parked(item.ref));
  });
  expect(await f.run()).toMatchObject({
    ok: false,
    note: expect.stringContaining('连续三组失败'),
    stats: { left: 24, parked: 3 },
  });
  expect(n).toBeGreaterThanOrEqual(6);
  expect(n).toBeLessThan(9);
  expect(JSON.stringify(f.log.mock.calls)).not.toContain('PRIVATE TITLE');
});
it.each([
  ['quota', '额度用完'],
  ['login', '没有登录'],
  ['version', '命令行版本不支持'],
] as const)('names a fatal %s error', async (reason, note) => {
  const f = fixture([item('card', 'one'), item('lead', 'two')]);
  f.judge.mockRejectedValue(new JudgeUnavailable(reason));
  expect(await f.run()).toMatchObject({
    ok: false,
    note: expect.stringContaining(note),
    stats: { calls: 1, left: 2 },
  });
});
it('enables search for mixed batches including retries', async () => {
  const f = fixture([item('card', 'one'), item('card', 'bad')]);
  f.decide.mockReturnValue({ state: 'refused', problems: ['retry'] });
  f.judge.mockImplementation(async (b) => b.items.map(({ item }) => parked(item.ref)));
  await f.run();
  expect(f.judge.mock.calls.map(([b]) => b.search)).toEqual([true, true, true]);
});
it('parks watched pages without inventing passages', async () => {
  const f = fixture([item('offer', 'changed')]);
  f.judge.mockImplementation(async () => [parked('offer:changed')]);
  expect((await f.run()).stats.parked).toBe(1);
  expect(f.decisions[0].answer.snippets).toEqual([]);
});
it('keeps only passages on the named official page', async () => {
  const f = fixture([item('card', 'same')]);
  f.judge.mockImplementation(async () => [
    {
      ...parked('card:same'),
      verdict: 'reject',
      rejectCategory: 'non_ai',
      officialUrl: 'https://example.org/named',
      snippets: ['old passage', 'new passage', 'invented'],
    },
  ]);
  await f.run();
  expect(f.decisions[0].answer.snippets).toEqual(['new passage']);
});
it('keeps the three-request bound for ordinary cards, counting only completion', async () => {
  for (const more of [false, true]) {
    const f = fixture([{ ...item('card', 'one'), sourceUrl: null }]);
    let n = 0;
    f.decide.mockImplementation(() => ({ state: 'parked', problems: [], more: ++n < 3 || more }));
    expect((await f.run()).stats).toMatchObject({ calls: 1, parked: more ? 0 : 1, left: more ? 1 : 0 });
    expect(f.decisions).toEqual(Array(3).fill(f.decisions[0]));
  }
});
it('allows just one more identical request for an immediately due new card and stops if still incomplete', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementation(async ({items}) => items.map(({item}) => ({
    ...parked(item.ref), verdict: 'new' as const, officialUrl: item.sourceUrl, snippets: ['new passage'],
    fields: { title: '应用试用', type: 'trial', valueText: '免费体验' } as any,
  })));
  f.decide.mockImplementation(() => ({ state: 'waiting', problems: [], more: true }));
  expect(await f.run()).toMatchObject({ note: '提交 4 次仍未完成', stats: { calls: 1, left: 1, done: 0, waiting: 0 } });
  expect(f.decisions).toHaveLength(4);
  expect(f.decisions.every(body => body === f.decisions[0])).toBe(true);
});
it('does not drop earlier submissions in a partially failed batch', async () => {
  const f = fixture([item('card', 'a'), item('card', 'b'), item('card', 'c'), item('lead', 'after')]);
  f.decide.mockImplementation((body) => {
    if (body.item.ref === 'card:b') throw new TypeError('secret post');
    return { state: 'done', problems: [] };
  });
  expect(await f.run()).toMatchObject({ ok: true, stats: { left: 2, done: 2 } });
  expect(f.decisions.map((d) => d.item.ref)).toEqual(['card:a', 'card:b', 'lead:after']);
  expect(JSON.stringify(f.log.mock.calls)).not.toContain('secret post');
});
it('does not cache failed vendor lookups for the rest of the day', async () => {
  const f = fixture([item('card', 'a'), item('lead', 'after')]);
  const base = f.api.getMockImplementation()!;
  let attempts = 0;
  f.api.mockImplementation(async (path, body) => {
    if (path === '/vendors/vendor' && ++attempts === 1) throw new DutyHttpError(500);
    return base(path, body);
  });
  expect(await f.run()).toMatchObject({ ok: true, stats: { left: 1, parked: 1 } });
  expect(attempts).toBe(2);
});
it('paginates by the last ref and consumes each card once', async () => {
  const rows = Array.from({ length: 41 }, (_, i) => item('card', String(i)));
  const f = fixture(rows);
  expect((await f.run()).stats).toMatchObject({ seen: 41, parked: 41, left: 0 });
  expect(f.requests.filter((p) => p.startsWith('/work?kind=card'))).toHaveLength(3);
  expect(new Set(f.decisions.map((d) => d.item.ref))).toEqual(new Set(rows.map((i) => i.ref)));
});
it('matches the shared official URL normalization when filtering passages', async () => {
  const f = fixture([item('card', 'same')]);
  f.judge.mockImplementation(async () => [
    {
      ...parked('card:same'),
      verdict: 'reject',
      rejectCategory: 'non_ai',
      officialUrl: 'https://example.org/same?utm_source=report',
      snippets: ['old passage', 'invented'],
    },
  ]);
  await f.run();
  expect(f.decisions[0].answer.snippets).toEqual(['old passage']);
});
it.each([1, 2])(
  'logs the original error before finish and preserves it through %i failed finishes',
  async (failures) => {
    const f = fixture([]);
    const base = f.api.getMockImplementation()!;
    const events: string[] = [];
    f.log.mockImplementation((line) => events.push(line));
    f.api.mockImplementation(async (path, body) => {
      if (path === '/settle') throw new DutyHttpError(503);
      if (path.endsWith('/finish')) {
        events.push('finish');
        if (failures-- > 0) throw new DutyHttpError(502);
      }
      return base(path, body);
    });
    expect(await f.run()).toMatchObject({ ok: false, note: '接口返回 503' });
    expect(events[0]).toContain('DutyHttpError_503');
    expect(events.filter((e) => e === 'finish')).toHaveLength(2);
    expect(events.join(' ')).toContain('DutyHttpError_502');
  },
);
it('reports an unrecorded successful run if both finish attempts fail', async () => {
  const f = fixture([]);
  const base = f.api.getMockImplementation()!;
  f.api.mockImplementation(async (path, body) => {
    if (path.endsWith('/finish')) throw new Error('private failure');
    return base(path, body);
  });
  expect(await f.run()).toMatchObject({ ok: false, note: expect.stringContaining('收尾') });
  expect(JSON.stringify(f.log.mock.calls)).not.toContain('private failure');
});
it('parks with a readable reason and logs the final refusal codes', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementation(async () => [
    { ...parked('card:one'), verdict: 'reject', rejectCategory: 'non_ai' },
  ]);
  const refused = ['new_facts:50', 'quote_missing:amount', 'unknown_code'];
  f.decide
    .mockReturnValueOnce({ state: 'refused', problems: ['first'] })
    .mockReturnValueOnce({ state: 'refused', problems: ['second'] })
    .mockReturnValueOnce({ state: 'refused', problems: refused });
  await f.run();
  expect(f.decisions.at(-1).answer.reason).toMatch(/^核对未通过：.*50.*额度.*unknown_code/);
  expect(f.log).toHaveBeenCalledWith(JSON.stringify({ ref: 'card:one', refused }));
});
it('accepts the third answer once a fabricated number is removed', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementation(async () => [
    {
      ...parked('card:one'),
      verdict: 'new',
      officialUrl: 'https://example.org/one',
      snippets: ['new passage'],
      fields: {
        title: '试用',
        type: 'trial',
        valueText: f.judge.mock.calls.length === 3 ? '免费体验' : '免费体验 200 次',
      } as any,
    },
  ]);
  expect((await f.run()).stats).toMatchObject({ calls: 3, done: 1, refused: 2, parked: 0 });
  expect(f.judge.mock.calls[2][0].problems).toEqual({ 'card:one': ['value_not_quoted:200'] });
  expect(f.decisions[0].answer.fields.valueText).toBe('免费体验');
});
it('searches when no anchors remain or the previous day was unreadable within the shared cap', async () => {
  const f = fixture([
    item('offer', 'changed'),
    { ...item('offer', 'bad'), previouslyUnreadable: true },
    { ...item('offer', 'no-baseline'), snippets: null },
  ]);
  expect((await f.run({ ...opts, backfill: 1 })).stats).toMatchObject({ checked: 3, unreadable: 1, left: 1 });
  expect(f.judge.mock.calls.map(([b]) => [b.items[0].item.ref, b.search])).toEqual([
    ['offer:changed', true],
    ['offer:bad', true],
  ]);
});
it('avoids search when an approved quote still occurs on the changed page', async () => {
  const f = fixture([{ ...item('offer', 'changed'), quotes: ['new passage'] }]);
  await f.run();
  expect(f.judge.mock.calls[0][0].search).toBe(false);
});
it('offers a lead one extra page at most, inside the ordinary budget', async () => {
  const f = fixture([item('lead', 'one')]);
  f.judge.mockImplementation(async () => [
    { ...parked('lead:one'), officialUrl: 'https://example.org/page-' + f.judge.mock.calls.length },
  ]);
  expect((await f.run()).stats).toMatchObject({ calls: 2, parked: 1 });
  expect(f.decisions).toHaveLength(1);
  expect(f.judge.mock.calls[1][0].problems).toEqual({
    'lead:one': ['page_added:https://example.org/page-1', 'search_enabled'],
  });
});
it('distinguishes registered unreadable addresses from community and unfamiliar hosts', async () => {
  for (const [address, code] of [
    ['https://example.org/bad', 'official_page_unreadable:https://example.org/bad'],
    ['https://forum.example.org/post', 'official_page_missing:forum.example.org'],
    ['https://external.example/post', 'official_page_missing:external.example'],
  ]) {
    const f = fixture([item('card', 'one')]);
    f.judge.mockImplementationOnce(async () => [
      {
        ...parked('card:one'),
        verdict: 'new',
        officialUrl: address,
        snippets: ['new passage'],
        fields: { title: '新福利', valueText: '免费体验', type: 'new' } as any,
      },
    ]);
    await f.run();
    expect(f.judge.mock.calls[1][0].problems?.['card:one']).toContain(code);
  }
});
it('isolates one tool breach without losing decisions from the surrounding groups', async () => {
  const f = fixture(['one', 'two', 'three'].map((id) => ({ ...item('card', id), platformId: null })));
  f.judge.mockImplementation(async (b) => {
    const { ref } = b.items[0].item;
    if (ref === 'card:two') throw new JudgeBreach('view_image!\n');
    return [{ ...parked(ref), verdict: 'reject', rejectCategory: 'non_ai' }];
  });
  expect(await f.run()).toMatchObject({
    ok: true,
    note: expect.stringContaining('模型调用了未授权工具 view_image'),
    stats: { done: 2, left: 1 },
  });
  expect(f.decisions.map((d) => d.item.ref).sort()).toEqual(['card:one', 'card:three']);
  expect(JSON.stringify(f.log.mock.calls)).toContain('view_image');
  expect(JSON.stringify(f.log.mock.calls)).not.toContain('view_image!');
});
it('stops the run on the third tool breach', async () => {
  const f = fixture(Array.from({ length: 9 }, (_, i) => ({ ...item('card', String(i)), platformId: null })));
  f.judge.mockRejectedValue(new JudgeBreach('view_image'));
  expect(await f.run()).toMatchObject({
    ok: false,
    note: expect.stringContaining('view_image'),
    stats: { left: 9 },
  });
  expect(f.decisions).toEqual([]);
  expect(f.judge.mock.calls.length).toBeLessThanOrEqual(4);
});
it('counts tool breaches separately from ordinary failed groups', async () => {
  const f = fixture(Array.from({ length: 3 }, (_, i) => ({ ...item('card', String(i)), platformId: null })));
  f.judge
    .mockRejectedValueOnce(new JudgeFailed())
    .mockRejectedValueOnce(new JudgeBreach('file_read'))
    .mockRejectedValueOnce(new JudgeFailed());
  expect(await f.run()).toMatchObject({ ok: true, note: expect.stringContaining('file_read') });
});
it('retries just the parked item with search and uses its same verdict', async () => {
  const f = fixture([item('card', 'first'), item('card', 'second')]);
  const api = f.api.getMockImplementation()!;
  f.api.mockImplementation(async (path, body) => {
    const r = await api(path, body);
    if (path === '/vendors/vendor')
      r.entries = [
        {
          id: 'groq',
          status: 'live',
          url: 'https://example.org/first',
          terms: { title: 'Groq', valueText: 'Free API', models: [], requirements: [], steps: [] },
          quotes: [],
        },
      ];
    return r;
  });
  f.judge.mockImplementation(async (b) =>
    b.items.map(({ item: i }) =>
      i.ref === 'card:second'
        ? { ...parked(i.ref), verdict: 'reject', rejectCategory: 'non_ai' }
        : b.search
          ? { ...parked(i.ref), verdict: 'same', entryId: 'groq' }
          : parked(i.ref),
    ),
  );
  expect((await f.run()).stats).toMatchObject({ calls: 2, done: 2, parked: 0 });
  expect(f.judge.mock.calls[1][0]).toMatchObject({
    search: true,
    problems: { 'card:first': ['search_enabled'] },
  });
  expect(f.judge.mock.calls[1][0].items).toHaveLength(1);
  expect(f.decisions.map((d) => d.answer.verdict)).toEqual(['reject', 'same']);
});
it('does not spend beyond the judge budget to retry a park', async () => {
  const f = fixture([item('card', 'one')]);
  expect((await f.run({ ...opts, maxCalls: 1 })).stats).toMatchObject({ calls: 1, left: 1, parked: 0 });
  expect(f.decisions).toHaveLength(0);
});
it('combines readable alternative official pages into one retry without showing unofficial pages', async () => {
  const f = fixture([{ ...item('card', 'vibe'), sourceUrl: null }]);
  const base = f.api.getMockImplementation()!;
  f.api.mockImplementation(async (path, body) => {
    const result = await base(path, body);
    if (path === '/vendors/vendor') result.platform.xHandles = ['@MistralAI'];
    return result;
  });
  const post = 'https://x.com/MistralAI/status/2124905610386780451',
    terms = 'https://example.org/terms';
  f.judge.mockImplementation(async (b) => {
    const a = parked('card:vibe');
    if (!b.problems)
      return [
        {
          ...a,
          officialUrl: 'https://example.org/bad',
          pagesToRead: [post, terms, 'https://not-official.example/story'],
        },
      ];
    return [
      {
        ...a,
        verdict: 'new',
        officialUrl: post,
        snippets: ['new passage'],
        fields: { title: 'Mistral Vibe Pro 欧洲试用', valueText: '免费试用', type: 'trial' } as any,
      },
    ];
  });
  expect((await f.run()).stats).toMatchObject({ calls: 2, done: 1 });
  const retry = f.judge.mock.calls[1][0];
  expect(retry.items[0].pages.map((p) => p.url)).toEqual([post, terms]);
  const problem = retry.problems?.['card:vibe'][0];
  expect(problem).toMatch(/^page_added:/);
  expect(problem).toContain(post);
  expect(problem).toContain(terms);
  expect(f.decisions[0].answer.verdict).toBe('new');
});
it('parks when all alternate URLs fail and never uses them for vendor selection', async () => {
  const f = fixture([{ ...item('lead', 'vibe'), sourceUrl: null }]);
  f.judge.mockImplementation(async () => [
    {
      ...parked('lead:vibe'),
      officialUrl: 'https://example.org/bad',
      pagesToRead: ['https://example.org/a/bad', 'https://example.org/b/bad', 'https://example.org/c/bad'],
    },
  ]);
  expect((await f.run()).stats).toMatchObject({ calls: 1, parked: 1 });
  for (const link of ['a', 'b', 'c'])
    expect(f.requests).toContain('read https://example.org/' + link + '/bad');
});
it('never probes community, media or file sharing links during an unregistered issuer retry', async () => {
  const f = fixture([{ ...item('lead', 'unknown'), platformId: null, sourceUrl: null }]);
  const denied = [
    'https://community.sample.example/post',
    'https://www.ithome.com/a/1',
    'https://pan.baidu.com/s/file',
  ];
  const primary = 'https://morph.example/students';
  f.judge.mockImplementation(async () => [
    { ...parked('lead:unknown'), officialUrl: primary, pagesToRead: denied },
  ]);
  expect((await f.run()).stats).toMatchObject({ calls: 2, parked: 1 });
  expect(f.requests.filter((x) => x.startsWith('read '))).toEqual(['read ' + primary]);
  expect(f.judge.mock.calls[1][0].problems?.['lead:unknown']).toEqual(['page_added:' + primary]);
});
it.each([
  'https://forum.example.org/a',
  'https://www.reddit.com/r/news',
  'https://36kr.com/p/1',
  'https://drive.google.com/file/d/a',
  'https://pan.quark.cn/s/a',
])('skips ineligible unregistered primary URL %s', async (address) => {
  const f = fixture([{ ...item('lead', 'unknown'), platformId: null, sourceUrl: null }]);
  f.judge.mockImplementation(async () => [{ ...parked('lead:unknown'), officialUrl: address }]);
  expect((await f.run()).stats).toMatchObject({ calls: 1, parked: 1 });
  expect(f.requests).not.toContain('read ' + address);
});

it('refreshes missing named entries beyond the shortlist and strips unseen differences', async () => {
  const f = fixture([item('card', 'one')]);
  const base = f.api.getMockImplementation()!;
  let reads = 0;
  f.api.mockImplementation(async (path, body) => {
    const r: any = await base(path, body);
    if (path === '/vendors/vendor')
      r.entries = Array.from({ length: ++reads === 1 ? 5 : 6 }, (_, i) => ({
        id: 'draft:' + i,
        status: 'pending',
        url: 'https://example.org/other',
        terms: { title: '另一产品', valueText: '赠额', models: [] },
      }));
    return r;
  });
  f.judge.mockImplementation(async () => [
    {
      ...parked('card:one'),
      verdict: 'new',
      officialUrl: 'https://example.org/one',
      snippets: ['new passage'],
      fields: { title: '试用', type: 'trial', valueText: '免费体验' } as any,
      differs: [{ entryId: 'draft:5', aspect: 'claim', why: '另一产品入口' }],
    },
  ]);
  f.decide.mockReturnValueOnce({ state: 'refused', problems: ['similar_unexplained:draft:5'] });
  await f.run();
  expect(f.decisions[0].answer.differs).toEqual([]);
  expect(f.judge.mock.calls[1][0].items[0].entries.map((e) => e.id)).toContain('draft:5');
  expect(f.decisions[1].answer.differs).toHaveLength(1);
});
it.each([
  [4, false, 4],
  [3, false, 3],
  [4, true, 3],
] as const)(
  'limits shortening to public text with budget %i and mixed problems %s',
  async (maxCalls, mixed, calls) => {
    const f = fixture([item('card', 'one')]);
    f.judge.mockImplementation(async (b) => [
      {
        ...parked('card:one'),
        verdict: 'new',
        officialUrl: 'https://example.org/one',
        snippets: ['new passage'],
        fields: {
          title: b.previousAnswer ? '擅自换标题' : '试用',
          type: 'trial',
          valueText: b.previousAnswer ? '免费体验' : '字'.repeat(208),
        } as any,
      },
    ]);
    f.decide.mockImplementation(({ answer }) =>
      answer.verdict === 'park'
        ? { state: 'parked', problems: [] }
        : answer.fields.valueText.length > 200
          ? {
              state: 'refused',
              problems: [
                'invalid_fields:valueText 现有 208 字，上限 200 字，至少删 8 字',
                ...(mixed ? ['block:other'] : []),
              ],
            }
          : { state: 'waiting', problems: [] },
    );
    expect((await f.run({ ...opts, maxCalls })).stats).toMatchObject({
      calls,
      waiting: calls === 4 ? 1 : 0,
      parked: calls === 4 ? 0 : 1,
    });
    if (calls === 4)
      expect(f.decisions.at(-1).answer.fields).toMatchObject({ title: '试用', valueText: '免费体验' });
  },
);

it('serializes draft creation for two concurrent single-card batches and refreshes the next wave', async () => {
  const cards = Array.from({ length: 5 }, (_, i) => ({
    ...item('card', String(i)),
    sourceUrl: 'https://example.org/bonus',
    ownDraftId: 'own-' + i,
  }));
  const f = fixture(cards);
  const base = f.api.getMockImplementation()!;
  let drafts = 0;
  const firstViews: boolean[] = [];
  f.api.mockImplementation(async (path, body) => {
    if (path === '/decisions' && body.answer.verdict === 'new') {
      if (drafts) return { state: 'refused', problems: ['similar_unexplained:pending'] };
      await new Promise((resolve) => setTimeout(resolve, 5));
      drafts++;
      return { state: 'waiting', problems: [] };
    }
    const r: any = await base(path, body);
    if (path === '/vendors/vendor' && drafts)
      r.entries = [
        {
          id: 'pending',
          quotes: [],
          status: 'pending',
          url: cards[0].sourceUrl,
          terms: { title: '试用', valueText: '免费体验', models: [], steps: [], requirements: [] },
        },
      ];
    return r;
  });
  f.judge.mockImplementation(async ({ items, problems }) => {
    const [{ item: i, entries }] = items;
    if (!problems) firstViews.push(!!entries.length);
    if (['card:2', 'card:3'].includes(i.ref))
      return [
        {
          ...parked(i.ref),
          verdict: 'reject',
          rejectCategory: 'non_ai',
          officialUrl: i.sourceUrl,
          snippets: [],
        },
      ];
    const a = parked(i.ref);
    a.officialUrl = i.sourceUrl;
    a.snippets = ['new passage'];
    if (entries.length) {
      a.verdict = 'same';
      a.entryId = entries[0].id;
    } else {
      a.verdict = 'new';
      a.fields = { title: '试用', type: 'trial', valueText: '免费体验' } as any;
    }
    return [a];
  });
  expect((await f.run()).stats).toMatchObject({ waiting: 1, done: 4, parked: 0 });
  expect(drafts).toBe(1);
  expect(firstViews).toEqual([false, false, false, false, true]);
});

it('silently skips a 409 only when opening a catch-up run', async () => {
  const f = fixture([]);
  f.api.mockRejectedValueOnce(new DutyHttpError(409));
  expect((await f.run({ ...opts, ifMissed: true })).ok).toBe(true);
  expect(f.api).toHaveBeenCalledExactlyOnceWith('/runs', { runId: expect.any(String), ifMissed: true });
  expect(f.log).not.toHaveBeenCalled();
  f.api.mockRejectedValueOnce(new DutyHttpError(409));
  await expect(f.run()).rejects.toMatchObject({ status: 409 });
});

it('sorts first checks before page batches and gives unchanged 30-day reviews the remaining slots with search', async () => {
  const first = (id: string, backfillAt?: string) => ({ ...item('offer', id), snippets: null, backfillAt });
  const rows = [
    { ...item('offer', 'a-same'), recheck: true },
    ...Array.from({ length: 51 }, (_, i) => first('b' + i)),
    first('y', '2026-10-19'),
    first('z', '2026-10-09'),
  ];
  const f = fixture(rows);
  await f.run({ ...opts, backfill: 2 });
  expect(f.judge.mock.calls.flatMap(([b]) => b.items.map((i) => i.item.ref))).toEqual(['offer:z', 'offer:y']);
  const limited = fixture([rows[0], ...rows.slice(1, 41)]);
  expect((await limited.run()).stats.left).toBe(1);
  expect(limited.judge.mock.calls.flatMap(([b]) => b.items.map((i) => i.item.ref))).not.toContain('offer:a-same');
  const g = fixture([rows[0], rows.at(-1)!]);
  await g.run({ ...opts, backfill: 2 });
  expect(g.judge.mock.calls.map(([b]) => [b.items[0].item.ref, b.search])).toEqual([
    ['offer:z', true],
    ['offer:a-same', true],
  ]);
});
it('keeps reviewing after scout fails before the first work read',async()=>{
  const f=fixture([item('card','review')]);
  const scout=vi.fn(async()=>{expect(f.requests).toEqual(['/runs']); throw Error('offline')});
  const result=await runDuty({api:f.api as any,scout,read:pageReader(async()=>{throw Error('offline')}),judge:f.judge,now:Date.now,log:f.log},opts);
  expect(scout).toHaveBeenCalledOnce();
  expect(result.stats.seen).toBe(1);
  expect(f.judge).toHaveBeenCalled();
  expect(f.log).toHaveBeenCalledWith('scout_failed');
});
it('stops new card and lead batches after cap:close, while continuing offers',async()=>{
  const f=fixture([...Array.from({length:20},(_,n)=>item('card',String(n))),item('lead','lead'),item('offer','old')]);
  f.judge.mockImplementation(async b=>b.items.map(({item})=>item.kind==='offer'?parked(item.ref):{...parked(item.ref),verdict:'reject',rejectCategory:'non_ai'}));
  f.decide.mockImplementation(body=>body.item.ref.startsWith('card:')?{state:'refused',problems:['cap:close']}:{state:'parked',problems:[]});
  const r=await f.run();
  const refs=f.judge.mock.calls.flatMap(([batch])=>batch.items.map(i=>i.item.ref));
  expect(refs.filter(x=>x.startsWith('card:'))).toHaveLength(12);
  expect(refs).not.toContain('lead:lead');
  expect(refs).toContain('offer:old');
  expect(r.stats.left).toBe(21);
});
it('sends the original answer with a validation park before the checker strips unverified quotes',async()=>{
  const f=fixture([item('card','one')]);
  f.judge.mockImplementation(async()=>[{...parked('card:one'),verdict:'ended',reason:'原判断',snippets:['未核实的引文'],fields:{claimEnd:'2026-12-01'}} as any]);
  await f.run();
  expect(f.decisions.at(-1)).toMatchObject({answer:{verdict:'park'},original:{verdict:'ended',reason:'原判断',quotes:['未核实的引文'],deadline:'2026-12-01'}});
});
it.each([new TypeError('fetch failed',{cause:{code:'ECONNRESET'}}), new TypeError('Cannot read properties of undefined')])('logs a diagnostic locally only',async error=>{
 const f=fixture([item('card','a')]);
 f.decide.mockImplementation(()=>{throw error});
 const result=await f.run();
 const detail=error.cause?'ECONNRESET':error.message;
 expect(JSON.stringify(f.log.mock.calls)).toContain(detail);
 expect(JSON.stringify(result)).not.toContain(detail);
 expect(JSON.stringify(f.api.mock.calls.filter(([url])=>url.endsWith('/finish')))).not.toContain(detail);
});
it('bounds type error text and withholds secrets and page text',async()=>{
 const {localDiagnostic}=await import('../scripts/duty/diagnostics');
 expect(localDiagnostic(new TypeError('缺少字段'.repeat(50))).message).toHaveLength(120);
 for(const message of ['Authorization: Bearer fake','<html>private</html>','broken: page contents','api_key=abc'])
   expect(localDiagnostic(new TypeError(message),['page contents'])).toEqual({});
});

it('asks again with full terms before accepting an entry chosen from the vendor directory', async () => {
  const lead = { ...item('lead', 'english'), title: 'Free trial offer', platformId: 'vendor' };
  const f = fixture([lead]);
  const api = f.api.getMockImplementation()!;
  f.api.mockImplementation(async (path, body) => {
    const result: any = await api(path, body);
    if (path === '/vendors/vendor')
      result.entries = Array.from({ length: 150 }, (_, i) => ({
        id: 'old-' + i,
        status: 'live',
        url: 'https://example.org/old-' + i,
        terms: {
          title: i === 149 ? '应用首次激活赠送会员' : 'Free trial offer ' + i,
          valueText: '独立活动',
          models: [],
          steps: [],
          requirements: [],
        },
        quotes: ['complete conditions ' + i],
      }));
    return result;
  });
  f.judge.mockImplementation(async () => [{ ...parked(lead.ref), verdict: 'same', entryId: 'old-149' }]);
  await f.run();
  const calls = f.judge.mock.calls.map(([b]) => b);
  expect(calls).toHaveLength(2);
  expect(calls[0].items[0].entries).toHaveLength(5);
  expect(calls[1].items[0].entries.find((e) => e.id === 'old-149')?.quotes).toEqual(['complete conditions 149']);
  expect(calls[1].problems?.[lead.ref]).toEqual(['entry_details:old-149']);
  expect(f.decisions.map((d) => d.answer.verdict)).toEqual(['same']);
});

it('shows a server-named external issuer on retry and accepts its specific explanation', async () => {
  const f = fixture([item('card', 'one')]);
  const match = { id: 'cursor-grok', title: 'Grok Bot 首次免费试用', vendor: 'Cursor' };
  f.decide.mockReturnValueOnce({
    state: 'refused',
    problems: ['similar_unexplained:cursor-grok'],
    otherVendors: [match],
  } as any);
  f.judge.mockImplementation(async () => [
    {
      ...parked('card:one'),
      verdict: 'new',
      officialUrl: 'https://example.org/one',
      snippets: ['new passage'],
      fields: { title: '机器人试用', valueText: '可免费试用', type: 'trial' } as any,
      differs: [{ entryId: match.id, aspect: 'claim', why: '本项通过独立机器人领取，旧条目限编辑器内调用' }],
    },
  ]);
  await f.run();
  expect(f.decisions[0].answer.differs).toEqual([]);
  expect(f.judge.mock.calls[1][0].items[0].otherVendors).toEqual([match]);
  expect(f.decisions[1].answer.differs[0].entryId).toBe(match.id);
});
