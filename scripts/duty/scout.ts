import { peerConfig, scoutLead, eventKey, cleanUrl, type PeerConfig, type ScoutLead } from '../../src/shared/scout';
import { dutyOfficialTier, type DutyPlatform } from '../../src/shared/duty';
import { platformMentioned } from '../../src/shared/lead-scope';
import { zonedTime } from '../../src/shared/lifecycle';
import type { dutyApi } from './api';

function at(row: unknown, path: string) {
  return path
    .split('.')
    .reduce<unknown>((v, k) => (v && typeof v === 'object' && Object.hasOwn(v, k) ? Reflect.get(v, k) : undefined), row);
}
// Flight strings can span scripts. Parse JSON only, never evaluate page JavaScript.
function flight(html: string, name: string) {
  const data = Array.from(html.matchAll(/self\.__next_f\.push\(\s*\[1,\s*("(?:[^"\\]|\\.)*")\s*\]\s*\)/g), (m) =>
    JSON.parse(m[1]),
  ).join('');
  const key = JSON.stringify(name);
  for (let i = data.indexOf(key); i >= 0; i = data.indexOf(key, i + key.length)) {
    const match = /^\s*:\s*\[/.exec(data.slice(i + key.length));
    if (!match) continue;
    const start = i + key.length + match[0].length - 1;
    let depth = 0,
      quoted = false;
    for (let j = start; j < data.length; j++) {
      const c = data[j];
      if (quoted && c === '\\') j++;
      else if (c === '"') quoted = !quoted;
      else if (!quoted && c === '[') depth++;
      else if (!quoted && c === ']' && --depth === 0) return JSON.parse(data.slice(start, j + 1));
    }
    break;
  }
  throw Error('array');
}
export function parsePeer(text: string, c: PeerConfig) {
  let rows: unknown;
  if (c.format === 'lines') {
    const pattern = new RegExp(c.pattern, 'u'),
      list: unknown[] = [];
    const heading = (value: string) => value.trim().replace(/\s*(?:\(\s*\d+\s*\)|（\s*\d+\s*）)$/, '');
    let inside = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^##?\s/.test(line)) {
        if (inside) break;
        inside = line.startsWith('## ') && heading(line.slice(3)) === heading(c.heading);
      } else if (inside && /^\s*(?:[-*+]|\d+\.)\s/.test(line)) {
        const match = pattern.exec(line);
        list.push(match ? { ...match, ...match.groups } : {});
      }
    }
    if (!inside) throw Error('heading');
    rows = list;
  } else if (c.format === 'next') rows = flight(text, c.name);
  else rows = c.path ? at(JSON.parse(text), c.path) : JSON.parse(text);
  if (!Array.isArray(rows)) throw Error('array');
  return rows.map((row) => {
    const read = (key: keyof PeerConfig['fields']) => String(c.fields[key] ? (at(row, c.fields[key]) ?? '') : '').trim();
    return {
      title: read('title'),
      vendor: read('vendor'),
      url: read('url'),
      start: read('start'),
      end: read('end'),
      status: read('status'),
      category: read('category'),
    };
  });
}
type Info = {
  promo?: import('../../src/shared/promo').PromoDirectory;
  sources: { kind: 'peer'; id: string; url: string; config: string }[];
  platforms: DutyPlatform[];
  active: { url: string; end: string | null }[];
  seen: string[];
  pending: ScoutLead[];
};
const social =
  /(^|\.)(x\.com|twitter\.com|t\.co|weixin\.qq\.com|reddit\.com|facebook\.com|linkedin\.com|threads\.(net|com)|instagram\.com|youtube\.com|youtu\.be|discord\.(com|gg)|t\.me|weibo\.(com|cn)|xiaohongshu\.com|bsky\.app|tiktok\.com|zhihu\.com|bilibili\.com)$/i;
type SourceInput = { kind?: 'peer'; id: string; config: PeerConfig; text: string };
type Provider = (input: SourceInput, add: (lead: ScoutLead) => void, drop: (reason: string) => void) => void;
const providers: Record<NonNullable<SourceInput['kind']>, Provider> = {
  peer({ id, config, text }, add, drop) {
    const rows = parsePeer(text, config);
    if (!rows.some((r) => r.title && r.url)) throw Error('unreadable');
    for (const r of rows) {
      if (
        (config.statuses && !config.statuses.includes(r.status)) ||
        /^(ended|expired|closed|已结束|已过期|已截止)$/i.test(r.status)
      ) {
        drop('状态');
        continue;
      }
      if (config.categories && !config.categories.includes(r.category)) {
        drop('分类');
        continue;
      }
      const url = cleanUrl(r.url);
      if (!url) {
        drop('无官方网址');
        continue;
      }
      const offer = r.title + ' ' + r.category;
      if (/重置|\bresets?\b/i.test(offer)) {
        drop('重置');
        continue;
      }
      const gift =
        /免费|限免|赠|送|试用|白嫖|加量|翻倍|提额|不限量|\b(free|bonus|trial|giveaway|gift|extra|double|unlimited)\b/i;
      if (!gift.test(r.title) && /折|买断|[%％]\s*off|discount|半价|特价/i.test(offer)) {
        drop('仅折扣');
        continue;
      }
      if (!gift.test(offer) && !/额度|积分|[2-9]倍|\b(credits?|grants?|[2-9]x)\b/i.test(offer)) {
        drop('无免费权益');
        continue;
      }
      const date = (s: string) => s.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
      const result = scoutLead.safeParse({
        origin: 'peer',
        sourceId: id,
        vendor: r.vendor || new URL(url).hostname,
        title: r.title,
        url,
        start: date(r.start),
        end: date(r.end),
      });
      if (result.success) add(result.data);
      else drop('字段无效');
    }
  },
};
export function selectLeads(info: Info, inputs: SourceInput[], now = new Date(), parsed?: (id: string) => void) {
  const rejected: Record<string, number> = {};
  const drop = (reason: string) => {
    rejected[reason] = (rejected[reason] ?? 0) + 1;
  };
  const seen = new Set(info.seen),
    items: { lead: ScoutLead; priority: number; due: number }[] = [];
  const current = new Map<string, Set<string | null>>();
  for (const r of info.active) {
    const key = cleanUrl(r.url).replace(/\/$/, '');
    if (!current.has(key)) current.set(key, new Set());
    current.get(key)!.add(r.end);
  }
  const hosts = new Set(info.sources.flatMap((s) => (URL.canParse(s.url) ? [new URL(s.url).hostname] : [])));
  function add(l: ScoutLead) {
    const due = l.end ? +zonedTime(l.end, '23:59:59', 'America/New_York') : Infinity;
    if (due < +now) return drop('已结束');
    const key = eventKey(l);
    if (seen.has(key)) return drop('重复');
    const prior = current.get(l.url.replace(/\/$/, ''));
    if (prior && (!l.end || prior.has(l.end))) return drop('已有条目');
    const host = new URL(l.url).hostname.replace(/\.$/, '');
    if (hosts.has(host) || !host.includes('.') || /^(?:[0-9.]+|.*\.(?:local|localhost|internal))$/i.test(host))
      return drop('无官方网址');
    const vendor = info.platforms.find((p) => dutyOfficialTier(l.url, { platform: p, sources: p.sources }));
    if (social.test(host) && (!vendor || !/^((www\.)?(x|twitter)\.com|mp\.weixin\.qq\.com)$/.test(host)))
      return drop('未登记原帖');
    const known = vendor || info.platforms.some((p) => platformMentioned(l.vendor, p));
    seen.add(key);
    items.push({ lead: { ...l, update: !!prior }, priority: due <= +now + 72 * 3600000 ? 0 : known ? 1 : 2, due });
  }
  info.pending.forEach(add);
  for (const input of inputs) {
    try {
      providers[input.kind ?? 'peer'](input, add, drop);
      parsed?.(input.id);
    } catch {
      drop('清单失败');
    }
  }
  items.sort((a, b) => a.priority - b.priority || (a.priority === 0 ? a.due - b.due : 0));
  return { send: items.slice(0, 40).map((i) => i.lead), pending: items.slice(40).map((i) => i.lead), rejected };
}
async function readSource(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    },
  });
  const limit = 5 * 1024 * 1024;
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('response');
  }
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let text = '',
    bytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) return text + decoder.decode();
    if ((bytes += part.value.length) > limit) {
      await reader.cancel();
      throw Error('size');
    }
    text += decoder.decode(part.value, { stream: true });
  }
}
export async function scout(
  api: ReturnType<typeof dutyApi>,
  dry: boolean,
  log: (line: string) => void,
  read = readSource,
  watch?: typeof import('./promo').watchPromos,
) {
  const signal = AbortSignal.timeout(dry ? 87000 : 300000);
  // Reserve time to submit successfully parsed lists even if other hosts time out.
  const reads = AbortSignal.timeout(dry ? 84000 : 270000);
  if (!dry) await api('/scout', { prune: true }, signal);
  const info = await api<Info>('/scout', undefined, signal);
  const promo = watch?.(api, info, dry, log, signal, reads).catch(() => log('promo_failed'));
  try {
    const inputs: Parameters<typeof selectLeads>[1] = [];
    let failures = 0;
    const claimed = new Map<string, string>();
    for (const s of info.sources) {
      if (reads.aborted) {
        failures++;
        continue;
      }
      try {
        if (!dry) {
          const claim = await api<{ claimed: boolean; day: string }>('/scout', { sourceId: s.id }, reads);
          if (!claim.claimed) continue;
          claimed.set(s.id, claim.day);
        }
        const config = peerConfig.parse(JSON.parse(s.config));
        inputs.push({ kind: s.kind, id: s.id, config, text: await read(s.url, reads) });
      } catch {
        failures++;
      }
    }
    const success: { id: string; day: string }[] = [];
    const { send, pending, rejected } = selectLeads(info, inputs, new Date(), (id) => {
      if (claimed.has(id)) success.push({ id, day: claimed.get(id)! });
    });
    if (failures) rejected['清单失败'] = (rejected['清单失败'] ?? 0) + failures;
    if (dry) for (const { vendor, title, url, end } of send) log(JSON.stringify({ vendor, title, url, end }));
    let inserted = 0;
    if (!dry) {
      if (success.length) await api('/scout', { success }, signal);
      for (let i = 0; i < pending.length; i += 100)
        await api('/leads', { leads: pending.slice(i, i + 100), defer: true }, signal);
      if (send.length) inserted = (await api<{ inserted: number }>('/leads', { leads: send }, signal)).inserted;
    }
    log(JSON.stringify({ scout: dry ? send.length : inserted, deferred: pending.length, rejected }));
  } finally {
    await promo;
  }
}
