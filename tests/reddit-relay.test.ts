import { afterEach, expect, it, vi } from 'vitest';
import { chromeReddit, parseRedditListing, subreddit } from '../pipeline/reddit-local';
import { auditFixture } from './fixtures/identity/audit';

const source = 'https://www.reddit.com/r/LocalLLaMA/new/.rss';
const post = {
  id: 'a123', subreddit: 'r/LocalLLaMA', title: 'Free credits for AI users',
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
  expect(result).toEqual({ posts: 2, leads: [{
    origin: 'reddit', title: post.title, url: post.url, raw: 'https://vendor.example/offer\nTest offer',
  }] });
  expect(parse(listing({ ...post, title: 'Release notes' }))).toEqual({ posts: 1, leads: [] });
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
  expect(read.mock.calls[0][0]).toEqual(['subreddit', 'LocalLLaMA']);
  expect(read.mock.calls[1][0]).toEqual(['search', expect.any(String), '--subreddit', 'LocalLLaMA', '--time', 'day']);
  expect((await result).leads.map(l => l.url)).toEqual([post.url, hit('b123', 300).url]);
  expect((await result).posts).toBe(3);
});

it('never converts the failure of the primary reader into a successful empty listing', async () => {
  const read = vi.fn().mockResolvedValue(listing());
  await expect(chromeReddit(source, read)).rejects.toThrow(/OpenCLI/);
  expect(read).toHaveBeenCalledTimes(1);
});

it('does not search when a full page was read', async () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ ...post, id: String(i), url: post.url.replace('a123', String(i)) }));
  const read = vi.fn().mockResolvedValue(listing(...rows));
  expect((await chromeReddit(source, read)).posts).toBe(50);
  expect(read).toHaveBeenCalledTimes(1);
});

it('keeps the primary listing if the optional search fails and never logs its raw error', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const read = vi.fn().mockResolvedValueOnce(listing(post)).mockRejectedValueOnce(new Error('private diagnostic'));
  const result = chromeReddit(source, read);
  await vi.advanceTimersByTimeAsync(10000);
  expect(await result).toEqual(parse(listing(post)));
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private diagnostic');
});
