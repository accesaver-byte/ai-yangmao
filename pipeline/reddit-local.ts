// Only the Mac relay uses Chrome. The ingest credentials stay in the parent process.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { LeadIn } from '../src/shared/ingest';
import { isStrictLead, sleep } from './lib';

export function subreddit(url: string): string {
  const match = /^https:\/\/www\.reddit\.com\/r\/([a-z0-9_]{2,21})\/new\/\.rss$/i.exec(url);
  if (!match) throw new Error('Reddit 中继只接受子版块的 new/.rss 地址');
  return match[1];
}

export function parseRedditListing(name: string, stdout: string, seen = new Set<string>(), since = 0) {
  let result;
  try { result = JSON.parse(stdout); } catch { throw new Error('OpenCLI 返回了无效 JSON'); }
  if (result?.ok !== true || !Array.isArray(result.data) || (!since && !result.data.length))
    throw new Error('OpenCLI 未返回 Reddit 帖子，请检查 Chrome 登录与扩展连接');
  const leads: LeadIn[] = [];
  for (const row of result.data) {
    const url = typeof row?.url === 'string' && URL.canParse(row.url) ? new URL(row.url) : null;
    const post = url?.pathname.match(/^\/r\/([^/]+)\/comments\/([a-z0-9]+)(?:\/[^/]*)?\/?$/i);
    if (!url || url.origin !== 'https://www.reddit.com' || url.username || url.password || !post ||
        post[1].toLowerCase() !== name.toLowerCase() || post[2] !== row.id ||
        typeof row.title !== 'string' || !row.title.trim())
      throw new Error('OpenCLI 返回的帖子与 Reddit 信源不符');
    if (seen.has(row.id) || (since && (!Number.isFinite(row.created_utc) || row.created_utc < since))) continue;
    seen.add(row.id);
    if (!isStrictLead(row.title)) continue;
    const raw = [row.url_overridden_by_dest, row.selftext].filter(v => typeof v === 'string' && v.trim()).join('\n');
    leads.push({ origin: 'reddit', url: url.origin + url.pathname, title: row.title.slice(0, 300), raw: raw.slice(0, 4000) });
  }
  return { posts: seen.size, leads };
}

async function runOpenCli(args: string[]) {
  // Installed LaunchAgents often have only the Node directory and /usr/bin:/bin on PATH.
  const cli = ['/opt/homebrew/bin/opencli', '/usr/local/bin/opencli'].find(path => existsSync(path)) ?? 'opencli';
  const { PATH, HOME, USER, TMPDIR, LANG } = process.env;
  const { stdout } = await promisify(execFile)(cli, [
    'reddit', ...args, '--sort', 'new', '--limit', '50', '--window', 'background',
    '--site-session', 'ephemeral', '--keep-tab', 'false', '--trace', 'off', '-f', 'json',
  ], { timeout: 90_000, maxBuffer: 8 * 1024 * 1024, env: { PATH, HOME, USER, TMPDIR, LANG } }).catch((e: NodeJS.ErrnoException) => {
    // execFile errors can contain untrusted post text or browser diagnostics.
    if (e.code === 'ENOENT') throw new Error('未安装 OpenCLI');
    throw new Error('OpenCLI 读取 Reddit 失败，请检查 opencli doctor 和 Chrome 登录状态');
  });
  return stdout;
}

export async function chromeReddit(url: string, run = runOpenCli) {
  const name = subreddit(url);
  const seen = new Set<string>();
  const listing = parseRedditListing(name, await run(['subreddit', name]), seen);
  // Some Chrome listings only render three cards. Supplement within this community,
  // never expanding the title filter or accepting older search hits.
  if (listing.posts >= 25) return listing;
  await sleep(10_000);
  const query = 'title:free OR title:credits OR title:reset OR title:giveaway OR title:unlimited';
  try {
    const extra = await run(['search', query, '--subreddit', name, '--time', 'day']);
    const recent = parseRedditListing(name, extra, seen, Date.now() / 1000 - 86400);
    return { posts: recent.posts, leads: [...listing.leads, ...recent.leads] };
  } catch {
    console.warn('Reddit', name, '补搜失败，仅保留已读取的新帖');
    return listing;
  }
}
