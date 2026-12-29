import { SITE } from '../../shared/public-links';

export type Provider = 'discord' | 'feishu' | 'wecom' | 'dingtalk' | 'slack';
export function provider(address: string): Provider | null {
  if (address.length > 512 || !/^https:\/\/[a-z0-9.]+\/[A-Za-z0-9_./?=-]+$/.test(address) || !URL.canParse(address))
    return null;
  const u = new URL(address);
  if (u.href !== address || /(?:^|\/)\.{1,2}(?:\/|$)/.test(address)) return null;
  const path = u.pathname + u.search;
  if (/^(?:(?:canary|ptb)\.)?discord(?:app)?\.com$/.test(u.hostname) && /^\/api\/webhooks\/\d+\/[\w.-]+$/.test(path))
    return 'discord';
  if (['open.feishu.cn', 'open.larksuite.com'].includes(u.hostname) && /^\/open-apis\/bot\/v2\/hook\/[\w-]+$/.test(path))
    return 'feishu';
  if (u.hostname === 'qyapi.weixin.qq.com' && /^\/cgi-bin\/webhook\/send\?key=[\w-]+$/.test(path)) return 'wecom';
  if (u.hostname === 'oapi.dingtalk.com' && /^\/robot\/send\?access_token=[\w-]+$/.test(path)) return 'dingtalk';
  if (u.hostname === 'hooks.slack.com' && /^\/services\/[\w-]+\/[\w-]+\/[\w-]+$/.test(path)) return 'slack';
  return null;
}

const encode = (value: string) => new TextEncoder().encode(value);
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export const randomId = () => hex(crypto.getRandomValues(new Uint8Array(16)));
export async function keys(secret: string) {
  const master = await crypto.subtle.importKey('raw', encode(secret), 'HKDF', false, ['deriveKey']);
  const derive = (
    name: string,
    algorithm: { name: string; hash?: string; length?: number },
    usage: ('encrypt' | 'decrypt' | 'sign')[],
  ) =>
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: encode('ranch-subscriptions-v1'), info: encode(name) },
      master,
      algorithm,
      false,
      usage,
    );
  const aes = await derive('destination', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']);
  const mac = await derive('index', { name: 'HMAC', hash: 'SHA-256' }, ['sign']);
  const sign = async (value: string) => hex(new Uint8Array(await crypto.subtle.sign('HMAC', mac, encode(value))));
  return {
    fingerprint: (address: string) =>
      sign('hook:' + address.replace(/^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\//, 'https://discord.com/')),
    // A random 128-bit id serves as a nonce. Reconstruct the management capability only for the footer.
    token: async (id: string) => (await sign('manage:' + id)).slice(0, 32),
    async seal(id: string, address: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encode(id) }, aes, encode(address));
      return btoa(String.fromCharCode(...iv, ...new Uint8Array(bytes)));
    },
    async open(id: string, cipher: string) {
      const bytes = Uint8Array.from(atob(cipher), (c) => c.charCodeAt(0));
      return new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: encode(id) },
          aes,
          bytes.slice(12),
        ),
      );
    },
  };
}
export const management = (token: string) => SITE + '/#subscribe=' + token;
export function message(kind: Provider, token: string, items: string[] = []) {
  const footer = '管理订阅 ' + management(token);
  const header = items.length
    ? '羊毛提醒'
    : '羊毛提醒：测试消息。收到这条就说明地址可用，之后关注的厂商有额度重置、新福利或快截止时会发到这里。';
  const lines = items.slice(0, 10);
  for (;;) {
    const more = items.length - lines.length;
    const plain = [header, ...lines, ...(more ? ['另有 ' + more + ' 条 ' + SITE] : []), footer].join('\n\n');
    const text = kind === 'discord' ? plain.replace(/https?:\/\/[^\s<>]+/g, '<$&>') : plain;
    if (
      lines.length &&
      (text.length > (kind === 'discord' ? 1950 : 3500) || encode(text).length > (kind === 'wecom' ? 2000 : 3900))
    ) {
      lines.pop();
      continue;
    }
    if (kind === 'discord') return { content: text, flags: 4, allowed_mentions: { parse: [] } };
    if (kind === 'slack') return { text, unfurl_links: false, unfurl_media: false, mrkdwn: false, parse: 'none' };
    if (kind === 'feishu') return { msg_type: 'text', content: { text } };
    return { msgtype: 'text', text: { content: text } };
  }
}
export type Result = 'ok' | 'invalid' | 'retry' | 'keyword';
export async function send(address: string, token: string, items?: string[]): Promise<Result> {
  const kind = provider(address);
  if (!kind) return 'invalid';
  try {
    const r = await fetch(address, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message(kind, token, items)),
    });
    if (
      [401, 403, 404, 410].includes(r.status) ||
      r.status === 429 ||
      r.status >= 500 ||
      (r.status < 300 && (kind === 'discord' || kind === 'slack')) ||
      (r.status >= 300 && r.status < 400)
    ) {
      await r.body?.cancel();
      if (r.ok) return 'ok';
      return [401, 403, 404, 410].includes(r.status) ? 'invalid' : 'retry';
    }
    // Some providers describe a removed bot in an HTTP 400 response. Never return or log that payload.
    const raw = await r.text();
    let detail = raw;
    try {
      const body = JSON.parse(raw);
      if (r.ok && (kind === 'feishu' ? body.code : body.errcode) === 0) return 'ok';
      if (kind === 'dingtalk' && body.errcode === 300005) return 'invalid';
      if (kind === 'dingtalk' && body.errcode === 660026) return 'retry';
      if (kind === 'feishu' && body.code === 19001 && /access token invalid/i.test(body.msg)) return 'invalid';
      detail = String(body.msg ?? body.errmsg ?? body.message ?? body.error ?? '');
    } catch {
      /* Plain text errors, particularly Slack's no_service. */
    }
    if (/关键词|关键字|key\s*word/i.test(detail)) return 'keyword';
    if (
      /^(?:no_service|no_service_id|no_team|unknown_webhook)$|机器人.{0,10}(?:不存在|移除|删除|停用)|(?:webhook|bot|robot|key).{0,24}(?:not found|not exist|removed|deleted|invalid|不存在|无效)|invalid (?:webhook|key|robot|bot)/i.test(
        detail,
      )
    )
      return 'invalid';
    return 'retry';
  } catch {
    return 'retry';
  }
}
