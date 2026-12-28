import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const url = 'https://vendor.example/news';
const rpc = (text: string) => JSON.stringify({ result: { content: [{ type: 'text', text }] } });
const page = rpc('# News\nURL: ' + url + '\nArticle');
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('EXA_API_KEY', undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it.each([false, true])('reads anonymous Exa after keyed failure or without key (%s)', async (keyed) => {
  const { exaContents } = await import('../pipeline/lib');
  const fetch = vi.fn(async () => new Response('data: ' + page + '\n\n'));
  if (keyed) {
    vi.stubEnv('EXA_API_KEY', 'test');
    fetch.mockResolvedValueOnce(new Response('', { status: 503 }));
  }
  vi.stubGlobal('fetch', fetch);
  expect(await exaContents(url)).toMatchObject({
    text: 'News\nArticle',
    sourceVerified: true,
    via: 'jina',
    fetchMethod: 'exa',
  });
  expect(fetch).toHaveBeenCalledTimes(keyed ? 2 : 1);
  expect(fetch).toHaveBeenLastCalledWith(
    'https://mcp.exa.ai/mcp',
    expect.objectContaining({ body: expect.stringContaining('web_fetch_exa') }),
  );
});
it.each(['Error fetching URL(s): CRAWL_EMPTY_CONTENT', '# News\nURL: ' + url + '\n环境异常', '# News\nURL: ' + url + '\n'])(
  'rejects invalid MCP content %s',
  async (text) => {
    const { exaContents } = await import('../pipeline/lib');
    const fetch = vi.fn(async () => new Response(rpc(text)));
    vi.stubGlobal('fetch', fetch);
    expect(await exaContents(url)).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  },
);
it.each([rpc("You've hit Exa's free MCP rate limit"), JSON.stringify({ error: { code: -32000 } })])(
  'serializes and stops after rate limit %s',
  async (limit) => {
    const { exaContents } = await import('../pipeline/lib');
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response(limit)).mockResolvedValueOnce(new Response(page));
    vi.stubGlobal('fetch', fetch);
    const pending = Promise.all([exaContents(url + '/other'), exaContents(url), exaContents(url)]);
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual([expect.objectContaining({ sourceVerified: false }), null, null]);
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);
it('only duty retries short Jina pages with Exa', async () => {
  const { fetchPage } = await import('../pipeline/lib');
  const { pageReader } = await import('../scripts/duty/pages');
  const fetch = vi.fn(async (input: string) => new Response(String(input).includes('mcp.exa.ai') ? page : 'tiny'));
  vi.stubGlobal('fetch', fetch);
  expect((await fetchPage(url)).fetchMethod).toBe('jina');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await pageReader(fetchPage)(url)).toMatchObject({ text: 'News\nArticle' });
});
it('tries Exa after Jina HTTP failure but skips X posts', async () => {
  const { fetchPage } = await import('../pipeline/lib');
  const fetch = vi.fn(async (input: string) =>
    String(input).includes('mcp.exa.ai') ? new Response(page) : new Response('', { status: 422 }),
  );
  vi.stubGlobal('fetch', fetch);
  await expect(fetchPage('https://x.com/vendor/status/123', { exaFallback: true })).rejects.toThrow();
  expect(fetch.mock.calls.some(([u]) => String(u).includes('mcp.exa.ai'))).toBe(false);
  expect(await fetchPage(url, { exaFallback: true })).toMatchObject({ fetchMethod: 'exa' });
});
