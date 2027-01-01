/** 4 位短码只方便查找，可能有多个条目共用同一短码。 */
export function shortCode(id: string): string {
  let h = 2166136261;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36).padStart(4, '0').slice(-4);
}

/**
 * 粘贴的条目引用：网站条目链接（/offer/<ID>、#offer-<ID>、#admin-offer-<ID>）、Agent 接口链接（/api/agent/offers/<ID>）、
 * “[2r48]” 形式的短码，或直接的短码 / 完整 ID。返回其中的短码或 ID，交给服务端查找；认不出就原样返回。
 */
export function offerRefFromInput(input: string): string {
  const value = input.trim().replace(/^\[([a-z0-9]{4})\]$/i, '$1');
  if (!/^(?:https?:\/\/|\/|#)/i.test(value)) return value;
  try {
    const url = new URL(value, 'https://example.invalid');
    const hash = /^#(?:admin-)?offer-(.+)$/.exec(url.hash)?.[1];
    if (hash) return decodeURIComponent(hash);
    const path = /\/offers?\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    if (path) return decodeURIComponent(path);
  } catch { /* 不是合法网址时按原样查找 */ }
  return value;
}
