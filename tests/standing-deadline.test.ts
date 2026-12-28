import { expect, it } from 'vitest';
import { fixture } from './fixtures/frontend';

it.each(['apply', 'standing'])('%s 截止日在卡片、日历、时间线和详情一致', async type => {
  const { run, document, charts } = fixture(url => url.includes('/offers') ? { offers: [{
    id: 'test', platformId: 'vendor', title: '测试额度', type, endKind: 'standing', claimEnd: run('ymd(dayAt(3))'),
    discoveredAt: new Date().toISOString(), sourceTz: 'UTC', requirements: ['none'], modalities: ['text'],
    claimMethod: 'auto', valueText: '免费使用', evidence: { tier: 'site', url: 'https://example.com' },
  }] } : { platforms: [{ id: 'vendor', name: 'Vendor', type: 'tool' }] });
  await run('loadData()');
  run('prepare(); const item = OFFERS[0]');
  expect(run('statusOf(item)')).toBe(type === 'apply' ? 'open' : 'standing');
  expect(run('statusOf(item, 5)')).toBe('ended');
  run(type === 'apply' ? 'pApply()' : 'pLibrary()');
  expect(document.querySelector('.oc-meta')?.textContent).toContain(run('md(dayAt(3))'));
  expect(run('stChip(item)')).not.toMatch(/长期开放|常驻/);
  run('pCalendar()');
  expect(run('dayStats(3).ends.length')).toBe(1);
  expect(run('dayStats(1).n')).toBe(1);
  run('pTimeline()');
  expect(charts.get('cGantt').series[0].data[0].value[2]).toBe(run('dayAt(4).getTime()'));
  run("pOffer('test')");
  expect(document.querySelector('#main')?.textContent).toContain('距离领取截止');
  expect(document.querySelector('#main')?.textContent).toContain(run('md(dayAt(3))') + ' 23:59');
  run("item.e = -3; ALLF.st = 'ended'");
  expect(run('filtered().map(o => o.id)')).toEqual(['test']);
  run(type === 'apply' ? 'pApply()' : 'pLibrary()');
  expect(document.querySelector('.oc-meta')).toBeNull();
});
