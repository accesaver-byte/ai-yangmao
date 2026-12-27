import { it, expect, vi } from 'vitest';
import { runDuty } from '../scripts/duty/run';
import { JudgeUnavailable, parked, type Batch } from '../scripts/duty/judge';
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
    if (path === '/runs') return {};
    if (path === '/settle') return { more: requests.length === 2, published: 0, dropped: 0 };
    if (path.startsWith('/work?'))
      return { items: items.filter((i) => path.includes('kind=' + i.kind)), nextCursor: null };
    if (path === '/pages') {
      reports.push(...body.checks);
      return {};
    }
    if (path === '/vendors') return { platforms: [] };
    if (path === '/vendors/vendor')
      return { platform: { id: 'vendor', name: 'Vendor', site: 'https://example.org' }, entries: [], sources: [] };
    if (path === '/decisions') {
      decisions.push(body);
      return decide(body);
    }
    if (path.endsWith('/finish')) return {};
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
      officialUrl: 'https://example.org/named',
      snippets: ['new passage'],
    })),
  );
  const run = (options = opts) => runDuty({ api: api as any, read, judge, now: () => time, log }, options);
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
  const result = await f.run();
  expect(result).toMatchObject({ ok: true, stats: { checked: 4, changed: 1, unreadable: 1, parked: 5, left: 0 } });
  expect(f.requests.slice(0, 3)).toEqual(['/runs', '/settle', '/settle']);
  expect(f.requests.at(-1)).toMatch(/finish$/);
  expect(f.reports.map((p) => p.state)).toEqual(['same', 'unreadable']);
  expect(f.requests.indexOf('read https://example.org/named')).toBeLessThan(f.requests.indexOf('/decisions'));
  expect(f.judge.mock.calls.flatMap(([b]) => b.items.map((i) => i.item.ref))).toEqual([
    'lead:urgent',
    'card:card',
    'offer:changed',
    'lead:lead',
    'offer:base',
  ]);
  expect(JSON.stringify(f.log.mock.calls)).not.toContain('PRIVATE TITLE');
});
it('keeps submitted work and reports a model outage', async () => {
  const f = fixture(Array.from({ length: 16 }, (_, i) => item('card', String(i))));
  f.judge.mockImplementation(async (b) => {
    if (f.decisions.length) throw new JudgeUnavailable();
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
it('returns refusal codes once then parks', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementation(async () => [{ ...parked('card:one'), verdict: 'reject', rejectCategory: 'non_ai' }]);
  f.decide
    .mockReturnValueOnce({ state: 'refused', problems: ['guard'] })
    .mockReturnValueOnce({ state: 'refused', problems: ['guard'] });
  expect((await f.run()).stats.parked).toBe(1);
  expect(f.judge).toHaveBeenCalledTimes(2);
  expect(f.judge.mock.calls[1][0].problems).toEqual({ 'card:one': ['guard'] });
  expect(f.decisions.at(-1).answer.verdict).toBe('park');
});
it('never retries a changed revision', async () => {
  const f = fixture([item('card', 'one')]);
  f.decide.mockReturnValue({ state: 'dropped', problems: [] });
  expect((await f.run()).stats.dropped).toBe(1);
  expect(f.judge).toHaveBeenCalledTimes(1);
});
it('returns local validation problems and leaves a capped lane for tomorrow', async () => {
  const f = fixture([item('card', 'one')]);
  f.judge.mockImplementationOnce(async () => [{ ...parked('card:one'), verdict: 'same' }]);
  f.decide.mockReturnValue({ state: 'refused', problems: ['cap:close'] });
  expect((await f.run()).stats).toMatchObject({ calls: 2, left: 1, refused: 2 });
  expect(f.judge.mock.calls[1][0].problems).toEqual({ 'card:one': ['entry_unknown'] });
  expect(f.decisions).toHaveLength(1);
});
it('keeps reset work out and batches only three per vendor with shared pages together', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => item('card', String(i)));
  rows[4].sourceUrl = rows[0].sourceUrl;
  rows[3].terms = { tags: ['reset'] } as any;
  const f = fixture(rows);
  expect((await f.run()).stats).toMatchObject({ seen: 4, calls: 2 });
  const calls = f.judge.mock.calls.map(([b]) => b);
  expect(calls.every((b) => !b.search && b.items.length <= 3)).toBe(true);
  expect(calls.find((b) => b.items.some((i) => i.item.ref === 'card:0'))?.items.map((i) => i.item.ref)).toContain(
    'card:4',
  );
});
it('reports at most fifty per page request and respects backfill', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => ({ ...item('offer', 'same'), ref: 'offer:' + i }));
  const f = fixture([...rows, { ...item('offer', 'blank'), snippets: null }]);
  expect((await f.run({ ...opts, backfill: 0 })).stats).toMatchObject({ checked: 52, left: 1, calls: 0 });
  expect(f.api.mock.calls.filter(([path]) => path === '/pages').map(([, body]) => body.checks.length)).toEqual([50, 1]);
});
it('finishes only after acquiring the run lock', async () => {
  const f = fixture([]);
  f.api.mockRejectedValueOnce(new Error('409'));
  await expect(f.run()).rejects.toThrow('409');
  expect(f.api).toHaveBeenCalledTimes(1);
});
it('resolves a single vendor, sends ambiguous candidates, and searches for unknown vendors', async () => {
  const rows = ['Vendor', 'Vendor and Other', 'Nothing'].map((title, i) => ({
    ...item('lead', String(i)),
    title,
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
});
it('does not close a card on a media page alone', async () => {
  const f = fixture([{ ...item('card', 'one'), sourceUrl: 'https://media.example/article' }]);
  f.judge.mockImplementation(async () => [{ ...parked('card:one'), verdict: 'reject', rejectCategory: 'non_ai' }]);
  expect((await f.run()).stats.parked).toBe(1);
  expect(f.judge.mock.calls[0][0].search).toBe(true);
  expect(f.decisions.map((d) => d.answer.verdict)).toEqual(['park']);
});
