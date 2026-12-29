// 本地中继：Reddit、LINUX DO 等会拦截云服务器 IP 的信源，由常开的 Mac 每 6 小时读取一次，把线索推到网站。
// 只处理 config.relay = "mac" 的信源；云端管线会跳过这些信源。
// 运行：npx tsx pipeline/reddit-relay.ts（密钥从 .prod.secrets 读取）
import { readFileSync } from 'node:fs';
import { feed, reddit, type Source } from './collectors';
import { chromeReddit } from './reddit-local';
import { recordRelay, type RelayResult } from './relay-result';
import { api, sleep } from './lib';

if (process.argv.length > 2 && (process.argv.length !== 3 || process.argv[2] !== '--check-reddit'))
  throw new Error('用法：tsx pipeline/reddit-relay.ts [--check-reddit]');
const check = process.argv[2] === '--check-reddit';
async function relaySources(): Promise<Source[]> {
  if (check) {
    const seed = JSON.parse(readFileSync(new URL('../seed/platforms.json', import.meta.url), 'utf8'));
    return seed.sources.filter((s: Source) => s.kind === 'reddit' && s.config?.relay === 'mac');
  }

  for (const line of readFileSync(new URL('../.prod.secrets', import.meta.url), 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/#.*$/, '').trim();
  }
  const { sources } = await api<{ sources: Source[] }>('/sources');
  return sources.filter(s => s.config?.relay === 'mac');
}

const mine = await relaySources();
if (check && !mine.length) throw new Error('种子配置中找不到 Reddit 中继信源');
let lastChrome = 0;
async function collect(src: Source): Promise<RelayResult> {
  if (src.kind === 'feed') return { leads: await feed(src) };
  if (src.kind !== 'reddit') throw new Error('未知中继信源类型');
  if (!check && process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET) return { leads: await reddit(src) };
  if (lastChrome) await sleep(Math.max(0, lastChrome + 10000 - Date.now()));
  try {
    const result = await chromeReddit(src.url);
    const { ageHours, mainPosts, posts, leads } = result;
    const age = ageHours === null ? '时间未知' : `${ageHours.toFixed(2)} 小时前`;
    console.log(new Date().toISOString(), src.id, `Chrome 主列表 ${mainPosts} 帖，最新帖 ${age}，去重后 ${posts} 帖，命中 ${leads.length} 条`);
    return result;
  } finally {
    lastChrome = Date.now();
  }
}
let created = 0, failed = 0;
for (const src of mine) {
  try {
    // LINUX DO 前面的 Cloudflare 会按频率间歇性返回 403：等 1 分钟重试，最多 2 次（2026-10-01 连续两轮 403）
    let result: RelayResult;
    for (let attempt = 0; ; attempt++) {
      try { result = await collect(src); break; } catch (e) {
        if (attempt >= 2 || !/HTTP (403|429)/.test(String(e))) throw e;
        console.log(new Date().toISOString(), src.id, `被拦截，60 秒后第 ${attempt + 1} 次重试`);
        await new Promise(r => setTimeout(r, 60_000));
      }
    }
    if (!check) created += await recordRelay(src, result).catch(() => { throw new Error('中继线索或快照写入失败'); });
    if (result.error) {
      failed++;
      console.log(new Date().toISOString(), src.id, '失败', result.error);
    } else if (!check) console.log(new Date().toISOString(), src.id, `线索 ${result.leads.length} 条`);
  } catch (e) {
    failed++;
    console.log(new Date().toISOString(), src.id, '失败', String(e).slice(0, 200));
    if (!check) await api('/snapshots', { sourceId: src.id, url: src.url, ok: false, error: String(e).slice(0, 500) }).catch(() => undefined);
  }
}
if (failed) process.exitCode = 1;
if (check) console.log(new Date().toISOString(), 'Reddit 只读检查，未提交线索和快照');
console.log(new Date().toISOString(), `完成：${mine.length} 个信源，新增线索 ${created} 条，失败 ${failed} 个`);
