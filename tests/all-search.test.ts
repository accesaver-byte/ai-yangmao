import { afterEach, expect, it, vi } from 'vitest';
import { fixture } from './fixtures/frontend';

const offer = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, title, platformId: 'cloud', type: 'standing', modalities: ['text'], requirements: ['none'],
  valueText: '每月免费调用', claimMethod: 'auto', endKind: 'standing', sourceTz: 'UTC', audience: 'all',
  discoveredAt: '2026-01-01T00:00:00Z', evidence: { tier: 'site', url: 'https://example.org/', excerpts: {} },
  ...extra,
});
const ended = offer('demo-1625759', '往期体验', { type: 'free', endKind: 'date', claimEnd: '2026-01-02', requirements: ['student'] });

afterEach(() => vi.useRealTimers());

async function openAll(offers: ReturnType<typeof offer>[], only = false) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const requests: string[] = [];
  const catalog = { revision: 1, products: [{ id: 'sky', name: '星空助手', status: 'verified' }],
    plans: [{ id: 'sky-plus', productId: 'sky', name: '进阶版', status: 'verified' }] };
  const page = fixture(url => {
    requests.push(url);
    if (url.startsWith('/api/platforms')) return { platforms: [
      { id: 'cloud', name: '白云工坊', type: 'cloud', company: '星海科技', aliases: ['白云别名'] },
      { id: 'lab', name: '晨光实验室', type: 'lab' },
    ] };
    if (url.startsWith('/api/offers')) return { offers };
    if (url.startsWith('/api/memberships')) return catalog;
    return {};
  }, '#all', catalog);
  const { run, document, window } = page;
  await run('loadData()');
  run(`C.only=${only}; prepare(); render(false)`);
  await new Promise<void>(resolve => setImmediate(resolve)); // pAll refresh
  const input = () => document.querySelector<HTMLInputElement>('#allQ')!;
  const fire = (event: string) => input().dispatchEvent(new window.Event(event));
  const search = (q: string) => {
    input().value = q;
    fire('input');
    vi.advanceTimersByTime(250);
  };
  const ids = () => [...document.querySelectorAll('#allList .stretch')].map(a => a.getAttribute('href')!.slice(7));
  const select = (key: string, value: string) => {
    const el = document.querySelector<HTMLSelectElement>('#f-' + key)!;
    el.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!.selected = true;
    el.dispatchEvent(new window.Event('change'));
  };
  return { ...page, requests, input, fire, search, ids, select };
}

it('finds every short code collision and exact ID or link, including ended and personally excluded offers', async () => {
  const f = await openAll([ended, offer('demo-2134540', '同编号'), offer('live', '其他')], true);
  expect(f.ids()).toEqual(['demo-2134540', 'live']);
  expect(f.input()?.getAttribute('aria-label')).toContain('搜索');
  expect(f.document.querySelector('#allCount')?.getAttribute('aria-live')).toBe('polite');
  f.select('m', 'video');
  const before = f.requests.length;
  for (const code of ['m722', 'M722', '[m722]', '［Ｍ７２２］']) {
    f.search(code);
    expect(f.ids().sort()).toEqual(['demo-1625759', 'demo-2134540']);
    expect(f.document.querySelector('[href="#offer-demo-1625759"]')?.closest('.ocard')?.textContent).toContain('已结束');
  }
  for (const ref of ['demo-1625759', '/offer/demo-1625759', '#offer-demo-1625759',
    'https://example.org/offer/demo-1625759?src=copy', 'https://example.org/#offer-demo-1625759']) {
    f.search(ref);
    expect(f.ids()).toEqual(['demo-1625759']);
  }
  expect(f.requests).toHaveLength(before);
});

it('finds displayed product and plan names without searching membership evidence URLs', async () => {
  const f = await openAll([offer('member', '会员福利', {
    type: 'perk', requirements: ['member:指定套餐'],
    membershipRequirement: { schemaVersion: 'membership-v1', status: 'confirmed', catalogRevision: 1,
      evidenceUrls: ['https://example.org/privateSource'], anyOf: [{ allOf: [
        { productId: 'sky', scope: 'plans', planIds: ['sky-plus'], excludePlanIds: [] },
      ] }] },
  })]);
  f.search('星空助手 进阶版');
  expect(f.ids()).toEqual(['member']);
  f.search('privateSource');
  expect(f.ids()).toEqual([]);
});

it('matches words across normalized public fields and never searches internal data', async () => {
  const f = await openAll([
    offer('target', '算力礼包', {
      valueText: '赠 80,000 积分', steps: ['打开兑换中心'], models: ['GLM-5.3-Flash', 'DeepSeek-V3.2'],
      requirements: ['invite:体验群:春季'], tags: ['长上下文'], creditValidity: '领取后七日',
      adminNote: '可叠加使用', reviewMemo: '内部备注', verifyResult: '内部结论',
      evidence: { tier: 'site', url: 'https://example.org/', cautions: ['限主账号'], pageHash: '内部摘要',
        excerpts: { benefit: 'A reward', eligibility: 'eligible', claim: 'activate', validity: 'midnight', extra: '内部字段' } },
    }),
    offer('partial', '兑换中心', { platformId: 'lab', type: 'new', modalities: ['image'] }),
  ]);
  for (const q of ['算力', '白云别名', '星海科技', '常驻免费额度', '文本编程', '80000', 'ＧＬＭ５．３',
    'glm5.3', 'DeepSeek3.2', '邀请码', '春季', '邀请码体验群', '长上下文', '领取后七日', '可叠加', '限主账号',
    'reward eligible activate midnight', '白云 兑换中心', ' 兑换中心  积分 GLM–5.3 ']) {
    f.search(q);
    expect(f.ids(), q).toEqual(['target']);
  }
  for (const q of ['内部', '晨光 积分', 'target-not-an-id']) {
    f.search(q);
    expect(f.ids(), q).toEqual([]);
  }
});

it('ranks a code before a title, then a platform or model, then body text, sorting within each group', async () => {
  const f = await openAll([
    offer('body', '体验', { valueText: 'M722' }),
    offer('model', '模型', { models: ['M722-Alpha'] }),
    offer('title-old', '旧版 M722'),
    offer('title-new', '新版 m722', { discoveredAt: '2026-02-10T00:00:00Z' }),
    ended,
  ]);
  f.select('sort', 'new');
  f.search('M722');
  expect(f.ids()).toEqual(['demo-1625759', 'title-new', 'title-old', 'model', 'body']);
});

it('explains hidden keyword hits, including zero visible, and reveals them without saving new conditions', async () => {
  const f = await openAll([
    ended, offer('text', '文本体验'), offer('video', '视频体验', { modalities: ['video'] }),
    offer('student', '校园体验', { requirements: ['student'] }),
  ], true);
  const notice = () => f.document.querySelector('#allCount')!.textContent;
  const toggle = () => f.document.querySelector<HTMLButtonElement>('#toggleHidden')!.click();
  const saved = f.run('JSON.stringify(C)');
  f.select('m', 'video');
  f.search('体验');
  expect(f.ids()).toEqual(['video']);
  expect(notice()).toContain('另有 3 条被筛选隐藏');
  f.search('校园体验');
  expect(f.ids()).toEqual([]);
  expect(notice()).toContain('另有 1 条被筛选隐藏');
  expect(f.document.querySelector('#allList')!.textContent).not.toContain('暂时没有');
  toggle();
  expect(f.ids()).toEqual(['student']);
  expect(f.run('JSON.stringify(C)')).toBe(saved);
  f.search('体验');
  expect(f.ids()).toEqual(['video']);
  toggle();
  expect(f.ids().sort()).toEqual(['demo-1625759', 'student', 'text', 'video']);
  toggle();
  expect(f.ids()).toEqual(['video']);
  expect(f.run('JSON.stringify(C)')).toBe(saved);
});

it('debounces without replacing the input or searching while composing', async () => {
  const f = await openAll([offer('a', '云朵'), offer('b', '日光')]);
  const input = f.input();
  input.value = '日';
  f.fire('input');
  vi.advanceTimersByTime(50);
  expect(f.ids()).toEqual(['a', 'b']);
  f.fire('compositionstart');
  f.search('日光');
  expect(f.ids()).toEqual(['a', 'b']);
  f.fire('compositionend');
  vi.advanceTimersByTime(250);
  expect(f.ids()).toEqual(['b']);
  expect(f.input()).toBe(input);
});

it('clears just the query or resets the query and all filters together', async () => {
  const f = await openAll([offer('a', '云朵'), offer('b', '日光', { modalities: ['video'] })]);
  f.select('m', 'video');
  f.search('云朵');
  expect(f.ids()).toEqual([]);
  f.document.querySelector<HTMLButtonElement>('#clearQ')!.click();
  expect(f.input().value).toBe('');
  expect(f.ids()).toEqual(['b']);
  f.search('日光');
  f.document.querySelector<HTMLButtonElement>('#resetF')!.click();
  expect(f.input().value).toBe('');
  expect(f.ids()).toEqual(['a', 'b']);
});

it('returns from the entry to the same query and rebuilds the search index on background refresh', async () => {
  const offers = [offer('a', '云朵'), offer('b', '日光')];
  const f = await openAll(offers);
  f.search('日光');
  f.run("location.hash='#offer-b'; render(false)");
  expect(f.document.querySelector('[data-offer-back]')?.getAttribute('href')).toBe('#all');
  f.run("location.hash='#all'; render(false)");
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.input().value).toBe('日光');
  expect(f.ids()).toEqual(['b']);
  offers.push(offer('c', '日光加强版'));
  await f.run('refreshPage()');
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.input().value).toBe('日光');
  expect(f.ids()).toEqual(['b', 'c']);
});

it('keeps pasted HTML inert when restoring the search input', async () => {
  const f = await openAll([offer('a', '云朵')]);
  const q = '"><img src=x onerror=alert(1)>&';
  f.search(q);
  f.run('render(true)');
  expect(f.input().value).toBe(q);
  expect(f.document.querySelector('#main img, #main [onerror]')).toBeNull();
});

it('keeps expanded search results on refresh and renders a new search one page at a time', async () => {
  const f = await openAll(Array.from({ length: 30 }, (_, n) => offer('entry-' + n, '体验套餐 ' + n)));
  f.search('体验');
  expect(f.ids()).toHaveLength(24);
  expect(f.document.querySelector('#allCount')?.textContent).toContain('共 30 条');
  f.document.querySelector<HTMLButtonElement>('#allList .more-cards')!.click();
  expect(f.ids()).toHaveLength(30);
  await f.run('refreshPage()');
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.ids()).toHaveLength(30);
  f.search('套餐');
  expect(f.ids()).toHaveLength(24);
});
