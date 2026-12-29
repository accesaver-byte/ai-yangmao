import {readdirSync,readFileSync} from 'node:fs';
import {relative,sep} from 'node:path';
import {parseHTML} from 'linkedom';
import {unstable_readConfig} from 'wrangler';

const {assets}=unstable_readConfig({config:'wrangler.jsonc'});
const routes=assets.run_worker_first;
const files=new Set(readdirSync('public',{recursive:true,withFileTypes:true})
 .filter(entry=>entry.isFile())
 .map(entry=>'/'+[relative('public',entry.parentPath),entry.name].filter(Boolean).join('/').split(sep).join('/')));
const errors=[];
for(const file of files){
 const match=routes===true||Array.isArray(routes)&&routes.some(path=>path.endsWith('*')?file.startsWith(path.slice(0,-1)):file===path);
 if(match)errors.push('静态文件被 Worker 路由拦截 '+file);
}
const origin='https://ai-yangmao.com';
const {document}=parseHTML(readFileSync('public/index.html','utf8'));
for(const node of document.querySelectorAll('script[src],link[rel~="stylesheet"][href]')){
 const url=new URL(node.getAttribute('src')??node.getAttribute('href'),origin);
 if(url.origin===origin&&!files.has(decodeURIComponent(url.pathname)))errors.push('首页引用的静态文件不存在 '+url.pathname);
}
if(errors.length)throw Error(errors.join('\n'));
console.log('已核对静态文件和首页引用',files.size);
