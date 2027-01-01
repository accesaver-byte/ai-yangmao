import {relevantText,wechatBlocked,type fetchPage} from '../../pipeline/lib';
import {fetchedSource} from '../../pipeline/fetch-evidence';
import type {SourceFetch} from '../../src/shared/identity/fetch-evidence';
import {officialStatusKey} from '../../src/shared/dedupe';
import {pageContains} from '../../src/shared/identity/perk-anchors';
import type {Reading} from '../../src/shared/duty-dates';

type FetchPage=typeof fetchPage;
export type ReadPage={url:string;text:string;sourceText:string;sourceFetch:SourceFetch}|{url:string;error:string};

function limit(max:number){
 if(!Number.isInteger(max)||max<1)throw new RangeError('invalid_limit');
 const queue:(()=>void)[]=[];
 let free=max;
 return async <T>(work:()=>Promise<T>)=>{
  if(free)free--;
  else await new Promise<void>(resolve=>queue.push(resolve));
  try{return await work();}
  finally{
   const next=queue.shift();
   if(next)next();else free++;
  }
 };
}
export function pageReader(fetchPage:FetchPage,{perHost=1,total=8}={}){
 const cache=new Map<string,Promise<ReadPage>>(),hosts=new Map<string,ReturnType<typeof limit>>();
 const globalLimit=limit(total);
 async function load(url:string,reading?:Reading):Promise<ReadPage>{
  try{
   const host=new URL(url).hostname;
   const local=hosts.get(host)??limit(perHost);
   hosts.set(host,local);
   return await local(()=>globalLimit(async()=>{
    const {sourceText,sourceFetch}=fetchedSource(await fetchPage(url,{minimumTextLength:officialStatusKey(url)?1:200,exaFallback:true,reading}));
    if(!sourceText||!sourceFetch)return {url,error:'missing_source'};
    return {url,text:sourceText,sourceText,sourceFetch};
   }));
  }catch{return {url,error:'fetch_failed'};}
 }
 return (url:string,reading?:Reading)=>{
  const key=(reading ?? 'auto')+':'+url;
  const pending=cache.get(key)??load(url,reading);
  cache.set(key,pending);
  return pending;
 };
}

const wall=/^(?:[ \t]*(?:#{1,6}|[-*+>]|\d+[.)])[ \t]+)*[ \t]*(?:title:\s*)?(?:40[134]|429|50[0-4]|forbidden|access denied|page not found|just a moment|bad gateway|service unavailable|internal server error|network error|unable to load|页面不存在|找不到页面|sign in$|log in$)|(?:sign|log) in (?:to (?:continue|view|access)|required)|login required|captcha|verify (?:that )?you are human|checking your browser|请先登录|登录后(?:才能|查看)|安全验证|环境异常|访问被拒绝/im;
export function pageState(page:ReadPage,snippets:string[]|null,_quotes:string[]){
 if('error' in page||page.text.trim().length<(officialStatusKey(page.url)?1:200)||(page.text.length<3000&&wall.test(page.text)))return 'unreadable';
 if([page.url,page.sourceFetch.finalUrl].some(url=>URL.canParse(url)&&new URL(url).hostname==='mp.weixin.qq.com')&&wechatBlocked(page.text))return 'unreadable';
 if(!snippets?.length)return 'no_baseline';
 return snippets.every(s=>pageContains(page.text,s))?'same':'changed';
}

export function pageForModel(text:string,snippets:string[],max=14000){
 if(text.length<=max)return text;
 const windows:string[]=[];
 for(const passage of snippets){
  const index=text.indexOf(passage);
  if(index>=0)windows.push(text.slice(Math.max(0,index-600),index+passage.length+600));
 }
 const relevant=relevantText(text,max);
 return [...windows,relevant,text].filter(Boolean).join('\n…\n').slice(0,max);
}
