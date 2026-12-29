import excluded from './promo-exclusions.json' with { type: 'json' };
import type { DutyPlatform } from './duty';

export type PromoSite = { host: string; origin: string; platformId: string; vendor: string; collections: string[] };
export type PromoState = {
  host: string;
  day: string;
  attempts: number;
  fails: number;
  initialized: number;
  matched: string[] | null;
};
export type PromoDirectory = { sites: PromoSite[]; state: PromoState[]; day: string; covered: string[] };
export const siteHost = (url: URL) => url.hostname.replace(/^www\./, '').replace(/\.$/, '');
const blocked = (host: string) =>
  !host.includes('.') ||
  /^(?:[0-9.]+|.*\.(?:local|localhost|internal))$/.test(host) ||
  excluded.some((domain) => host === domain || host.endsWith('.' + domain));
export function siteUrl(value: string) {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port || blocked(siteHost(url))) return null;
  url.protocol = 'https:';
  return url;
}
export function directorySites(platforms: DutyPlatform[], help: { platformId: string; url: string }[]) {
  const sites = new Map<string, PromoSite>();
  for (const p of platforms) {
    const add = (address: string | null, collection = false) => {
      const url = address && siteUrl(address);
      if (!url) return;
      const host = siteHost(url);
      if (!sites.has(host)) sites.set(host, { host, origin: url.origin, platformId: p.id, vendor: p.name, collections: [] });
      if (collection) sites.get(host)!.collections.push(url.href);
    };
    add(p.site);
    for (const s of p.sources) if (['site', 'docs', 'official'].includes(s.tier)) add(s.url);
    for (const h of help) if (h.platformId === p.id) add(h.url, true);
  }
  return [...sites.values()];
}

const keyword =
  /(?:^|[^a-z0-9])(?:promos?|promotions?|offers?|holidays?|startups?|students?|educators?|referrals?|bonuses|bonus|gifts?|perks?|black-fridays?|christmas(?:es)?|new-years?|free-trials?|free-credits?|ambassadors?|grants?|sponsorships?|(?<!gpt-)oss|campaigns?|activit(?:y|ies)|benefits?)(?=$|[^a-z0-9])/i;
const noise =
  /^(?:prompts?|3d-prompts|photo-effects|effects|ai-image|ai-video|tools|features|industries|studies|marketplace|careers|jobs|glossary|integrations|alternatives|blogs?|posts?|articles?|news(?:room)?|press|tutorials?|guides?|templates?|galler(?:y|ies)|showcases?|explore|discover|creations?|works?|videos?|images?|communit(?:y|ies)|forums?|discussions?|users?|profiles?|members?|authors?|u|@.*|models?|model-hub|model-library|datasets?|api|apis|api-docs|api-reference|reference|customers?|customer-stories|case-studies|case-study|success-stories|compare|comparisons?|vs|博客|新闻|文章|教程|模板|图库|社区|论坛|模型库|数据集|客户案例|对比)$/i;
const locale = /^(?:[a-z]{2}|zh-han[st]|[a-z]{2}-(?:[a-z]{2}|han[st])(?:-[a-z]{2})?)$/i;
const helpHost = /^(?:help|support)\./;
export function promoMatch(value: string, expectedHost?: string) {
  // Cheap rejection before constructing URL objects for large maps.
  if (!keyword.test(value) && !value.includes('%')) return null;
  const url = siteUrl(value);
  if (!url) return null;
  const host = siteHost(url);
  if ((expectedHost && host !== expectedHost) || /^(?:news|forum|community|gallery|templates)\./i.test(host)) return null;
  let parts: string[];
  try {
    parts = decodeURIComponent(url.pathname).split('/').filter(Boolean);
  } catch {
    return null;
  }
  if (!parts.length || parts.some((p) => p === '..' || /[\x00-\x1f\\]/.test(p))) return null;
  const directories = parts.slice(0, -1);
  if (directories.some((p) => noise.test(p) && !(helpHost.test(host) && /^articles$/i.test(p)))) return null;
  const path: string[] = [];
  for (const part of parts) {
    if (locale.test(part) && !/^ai$/i.test(part)) {
      if (!/^(?:zh|en|cn)(?:-|$)/i.test(part)) return null;
      continue;
    }
    path.push(part);
  }
  if (!path.slice(-2).some((p) => keyword.test(p))) return null;
  url.hash = '';
  url.search = '';
  const slug = path.at(-1)!;
  const title = slug
    .replace(/\.html?$/i, '')
    .replace(/^\d{5,}[-_]/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  if (!title || title.length > 500 || url.href.length > 2048) return null;
  return { key: host + '/' + path.join('/').toLowerCase(), url: url.href, title };
}
export const contentLimit = 60;
// Keep the first spelling of each language-independent path even if a later map omits it.
export function promoHistory(batch: string[], previous: string[] | null, pending: string[]) {
  const history = new Map<string, string>();
  for (const url of previous ?? []) history.set(promoMatch(url)?.key ?? url, url);
  const queue = [...pending];
  for (const url of batch) {
    const key = promoMatch(url)?.key;
    if (!key || history.has(key)) continue;
    history.set(key, url);
    if (previous !== null) queue.push(url);
  }
  return { urls: [...history.values()], pending: history.size > contentLimit ? [] : queue };
}
