import { afterEach, expect, it, vi } from 'vitest';
import { chromeReddit, parseRedditListing, subreddit } from '../pipeline/reddit-local';
import { recordRelay } from '../pipeline/relay-result';
import { auditFixture } from './fixtures/identity/audit';

const source = 'https://www.reddit.com/r/LocalLLaMA/new/.rss';
const post = {
  id: 'a123', created_utc: Math.floor(Date.now() / 1000) - 60, subreddit: 'r/LocalLLaMA', title: 'Free credits for AI users',
  url: 'https://www.reddit.com/r/LocalLLaMA/comments/a123/demo/', author: 'ignored',
  selftext: 'Test offer', url_overridden_by_dest: 'https://vendor.example/offer',
};
const listing = (...data: unknown[]) => JSON.stringify({ ok: true, data });
const parse = (data: string) => parseRedditListing(subreddit(source), data);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('counts distinct Reddit posts before filtering, keeps the permalink and excludes author data', () => {
  const result = parse(listing(post, { ...post, url: post.url + '?utm_source=test' },
    { ...post, id: 'b123', url: post.url.replace('a123', 'b123'), title: '免费更新' }));
  expect(result).toMatchObject({ posts: 2, leads: [{
    origin: 'reddit', title: post.title, url: post.url, raw: 'https://vendor.example/offer\nTest offer',
  }] });
  expect(parse(listing({ ...post, title: 'Release notes' }))).toMatchObject({ posts: 1, leads: [] });
});
it.each(['', '<html>Login</html>', '{"ok":false}', listing(), listing(null),
  listing({ ...post, url: post.url.replace('LocalLLaMA', 'news') }),
  listing({ ...post, url: post.url.replace('www.reddit.com', 'example.org') }),
  listing({ ...post, id: 'wrong' }), listing({ ...post, title: '' }),
])('rejects invalid Reddit listing #%# instead of reporting healthy', data => {
  expect(() => parse(data)).toThrow(/OpenCLI/);
});
it.each(['https://www.reddit.com.evil.test/r/news/new/.rss', 'https://www.reddit.com/r/--help/new/.rss',
  'https://www.reddit.com/r/news/new/.rss?token=private', 'https://www.reddit.com/r/news/comments/new/.rss',
])('will not send an arbitrary source URL to Chrome #%#', url => {
  expect(() => subreddit(url)).toThrow();
});

it('ingests browser leads once in the local Worker and resets the source failure streak', async () => {
  const f = auditFixture();
  try {
    f.sqlite.prepare("insert into sources(id,kind,tier,url,fail_streak,last_error) values('reddit-test','reddit','lead',?,8,'HTTP 404')").run(source);
    const { leads } = parse(listing(post));
    for (const created of [1, 0]) {
      const result = await f.call('ingest/leads', leads);
      expect(result.status).toBe(200);
      expect(result.body.created).toBe(created);
    }
    expect(f.sqlite.prepare("select origin,url,title,raw from leads where origin='reddit'").all()).toEqual(leads);
    const snapshot = await f.call('ingest/snapshots', { sourceId: 'reddit-test', url: source, ok: true });
    expect(snapshot.status).toBe(200);
    expect(f.sqlite.prepare("select fail_streak,last_error,last_ok_at from sources where id='reddit-test'").get())
      .toEqual({ fail_streak: 0, last_error: null, last_ok_at: expect.any(String) });
  } finally { f.sqlite.close(); }
});

it('supplements a short listing once in the same subreddit, dropping duplicate, stale and irrelevant hits', async () => {
  vi.useFakeTimers();
  const hit = (id: string, age: number) => ({
    ...post, id, url: post.url.replace('a123', id), created_utc: Date.now() / 1000 - age,
  });
  const read = vi.fn().mockResolvedValueOnce(listing(post))
    .mockResolvedValueOnce(listing(hit('a123', 60), hit('b123', 300), hit('c123', 86401), { ...hit('d123', 30), title: 'News' }));
  const result = chromeReddit(source, read);
  await vi.advanceTimersByTimeAsync(10000);
  expect(read.mock.calls[0][0]).toEqual(['subreddit', 'LocalLLaMA', '--limit', '25']);
  expect(read.mock.calls[1][0]).toEqual(['search', expect.any(String), '--subreddit', 'LocalLLaMA', '--time', 'day', '--limit', '50']);
  expect((await result).leads.map(l => l.url)).toEqual([post.url, hit('b123', 300).url]);
  expect((await result).posts).toBe(3);
});

it('never converts the failure of the primary reader into a successful empty listing', async () => {
  const read = vi.fn().mockResolvedValue(listing());
  await expect(chromeReddit(source, read)).rejects.toThrow(/OpenCLI/);
  expect(read).toHaveBeenCalledTimes(1);
});

const page = Array.from({ length: 25 }, (_, i) => ({ ...post, id: String(i), url: post.url.replace('a123', String(i)) }));

it('skips malformed rows and keeps the valid posts', () => {
  expect(parse(listing(null, { ...post, id: 'wrong' }, post, { ...post, title: '' })).leads).toHaveLength(1);
});

async function collect(rows: unknown[], extra: string | Error) {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValueOnce(listing(...rows));
  if (extra instanceof Error) read.mockRejectedValueOnce(extra);
  else read.mockResolvedValueOnce(extra);
  const result = chromeReddit(source, read);
  await vi.advanceTimersByTimeAsync(10000);
  return await result;
}

it('searches even with 25 posts, deduplicating IDs across both reads', async () => {
  const result = await collect(page, listing(page[0], post, post));
  expect(result.posts).toBe(26);
  expect(result.leads).toHaveLength(26);
});

it('fails a full stale page even when search finds a fresh post', async () => {
  const result = await collect(page.map(row => ({ ...row, created_utc: post.created_utc - 5 * 3600 })), listing(post));
  expect(result.error).toContain('过旧');
  const write = vi.fn().mockResolvedValue({ created: 0 });
  await recordRelay({ id: 'reddit-test', url: source }, result, write);
  expect(write).toHaveBeenLastCalledWith('/snapshots', expect.objectContaining({ ok: false }));
});

it('requires a usable main timestamp and ignores missing dates in search', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const result = await collect([{ ...post, created_utc: undefined }], listing({ ...page[0], created_utc: null }));
  expect(result.error).toContain('created_utc');
  expect(result.posts).toBe(1);
});

it('accepts a valid timestamp among undated rows and uses the newest main post', async () => {
  const result = await collect([{ ...page[0], created_utc: null }, { ...page[1], created_utc: 1 }, post], listing());
  expect(result.ageHours).toBeLessThan(1);
  expect(result.error).toBeUndefined();
});

it('submits leads but records failure for three cards and failed search without logging raw errors', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const result = await collect(page.slice(0, 3), new Error('private diagnostic'));
  expect(result.error).toContain('3 帖');
  expect(JSON.stringify([warn.mock.calls, result.error])).not.toContain('private diagnostic');
  const write = vi.fn().mockResolvedValue({ created: 3 });
  await recordRelay({ id: 'reddit-test', url: source }, result, write);
  expect(write.mock.calls).toEqual([
    ['/leads', result.leads],
    ['/snapshots', { sourceId: 'reddit-test', url: source, ok: false, error: result.error }],
  ]);
});

it('keeps a full healthy page when search fails', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect((await collect(page, new Error())).error).toBeUndefined();
});
