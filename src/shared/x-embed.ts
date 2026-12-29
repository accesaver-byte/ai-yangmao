import {parseHTML} from 'linkedom/worker';
import {officialStatusKey} from './dedupe';
import {xPostTime} from './lead-scope';
/**
 * X's documented oEmbed response, used since the syndication endpoint began returning 403 (2026-12). The post URL, author
 * and dated permalink must all match the request. oEmbed gives only a date, so the time comes from the post ID.
 * The text keeps the syndication layout (t.co links, whole seconds) so the same post reads the same through either.
 */
export function oembedPost(url:string,payload:unknown):{text:string;shortLinks:string[];truncated:boolean}|null {
  const key=officialStatusKey(url),at=xPostTime(url);if(!key||at==null||!payload||typeof payload!=='object')return null;
  const post=payload as {url?:unknown;author_url?:unknown;html?:unknown};
  if(typeof post.url!=='string'||officialStatusKey(post.url)!==key||typeof post.author_url!=='string'||typeof post.html!=='string')return null;
  const handle=/^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]+)$/.exec(post.author_url)?.[1];
  if(!handle||handle.toLowerCase()!==key.split('/')[1])return null;
  const {document}=parseHTML(`<html><body>${post.html}</body></html>`);
  const quote=document.querySelector('blockquote.twitter-tweet'),body=quote?.querySelector('p');
  const permalink=[...(quote?.querySelectorAll('a[href]')??[])].at(-1);
  if(!body||!permalink||officialStatusKey(permalink.getAttribute('href')??'')!==key)return null;
  const dated=Date.parse(`${permalink.textContent} UTC`);
  if(!Number.isFinite(dated)||Math.abs(dated-at)>2*86400_000)return null;
  const shortLinks:string[]=[];
  for(const link of body.querySelectorAll('a[href]')){
    const href=link.getAttribute('href')!;if(!/^https:\/\/t\.co\/\w+$/.test(href))continue;
    if(!/^pic\./.test(link.textContent??''))shortLinks.push(href);
    link.replaceWith(document.createTextNode(href));
  }
  for(const br of body.querySelectorAll('br'))br.replaceWith(document.createTextNode('\n'));
  const content=(body.textContent??'').trim();if(!content)return null;
  return {text:`@${handle}\n${new Date(Math.floor(at/1000)*1000).toISOString()}\n${content}`,shortLinks,truncated:/(?:…|\.\.\.)(?:\s*https:\/\/t\.co\/\w+)*$/.test(content)};
}
