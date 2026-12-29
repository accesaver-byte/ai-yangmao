import { it, expect, vi } from 'vitest';
import { fixture, publicOffer } from './fixtures/frontend';
it('links both detail pages and both menus, ranks vendors, and updates subscription URLs by keyboard-accessible buttons', async () => {
  const f = fixture(() => ({ enabled: true }), '#subscribe');
  publicOffer(f.run);
  f.run("PLATFORMS.unshift({id:'alpha',name:'Alpha',type:'lab'});prepare();drawShell();openMore()");
  expect(f.document.querySelectorAll('a[href="#subscribe"]').length).toBeGreaterThanOrEqual(2);
  f.run("pPlatform('vendor')");
  expect(f.document.querySelector('a[href="#subscribe-vendor-vendor"]')?.textContent).toBe('关注这家');
  f.run("pOffer('public-offer')");
  expect(f.document.querySelector('a[href="#subscribe-vendor-vendor"]')?.textContent).toBe('关注这家');
  const storage = vi.fn();
  f.context.localStorage.setItem = storage;
  await f.run("location.hash='#subscribe-vendor-vendor';pSubscribe()");
  const find = (s: string) => f.document.querySelector(s) as HTMLInputElement;
  expect(find('#vendorChoices button').dataset.vendor).toBe('vendor');
  expect(find('#calendarUrl').value).toBe('https://ai-yangmao.com/calendar.ics?vendors=vendor');
  expect(find('#webcal').getAttribute('href')).toBe('webcal://ai-yangmao.com/calendar.ics?vendors=vendor');
  find('#vendorSearch').value = 'alph';
  find('#vendorSearch').dispatchEvent(new f.window.Event('input'));
  expect(f.document.querySelectorAll('#vendorChoices button')).toHaveLength(1);
  find('[data-vendor="alpha"]').click();
  find('#resetOnly').checked = true;
  find('#resetOnly').dispatchEvent(new f.window.Event('change'));
  expect(find('#rssUrl').value).toContain('vendors=alpha,vendor&tag=reset');
  find('[data-remove-vendor="alpha"]').click();
  expect(find('#rssUrl').value).toContain('vendors=vendor&tag=reset');
  find('[data-all-vendors]').click();
  expect(find('#rssUrl').value).toBe('https://ai-yangmao.com/rss.xml?tag=reset');
  expect(storage).toHaveBeenLastCalledWith('ym-followed-vendors', '[]');
  expect(find('#hookAddress').type).toBe('password');
});
it('keeps feeds usable when the webhook service is disabled', async () => {
  const f = fixture(() => ({}), '#subscribe');
  publicOffer(f.run);
  f.context.fetch = async () => Response.json({ error: 'disabled' }, { status: 503 });
  await f.run("location.hash='#subscribe';pSubscribe()");
  expect(f.document.querySelector('#botSubscription')?.hasAttribute('hidden')).toBe(true);
  expect(f.document.getElementById('calendarUrl')).toBeTruthy();
});
it('uses only the authorization header to reopen settings and never persists a token or a destination', async () => {
  const handler = vi.fn(() => ({
    provider: 'discord',
    suffix: 'abcd',
    vendors: ['vendor'],
    topics: ['ending'],
    paused: true,
  }));
  const f = fixture(handler, '#subscribe');
  publicOffer(f.run);
  const storage = vi.fn();
  f.context.localStorage.setItem = storage;
  await f.run("location.hash='#subscribe='+'1'.repeat(32);pSubscribe()");
  expect(handler).toHaveBeenCalledWith(
    '/api/subscriptions/manage',
    expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer ' + '1'.repeat(32) }) }),
  );
  expect(storage).not.toHaveBeenCalled();
  (f.document.querySelector('[data-all-vendors]') as HTMLButtonElement).click();
  expect(storage).not.toHaveBeenCalled();
  expect(f.document.querySelectorAll('#subscribePanel > div.card')).toHaveLength(4);
  expect(f.document.querySelector('#hookAddress')).toBeNull();
  expect(f.document.querySelector('#botSubscription')?.textContent).toContain('abcd');
});
