import type {offers,platforms} from '../db/schema';
import {claimEndAt,isClaimable,liveStatus} from '../shared/lifecycle';
import {normalizeModelNames} from '../shared/model-names';
import {TYPE_L,AUD,CLAIM,reqText} from '../shared/offer-labels';
import {shortCode} from '../shared/offer-ref';
import {offerUrl,SITE,vendorUrl} from '../shared/public-links';
import {publicSafeValuation,valuationSummary} from '../shared/valuation';

export type Vendor=Pick<typeof platforms.$inferSelect,'id'|'name'|'site'|'updatedAt'>;
type Offer=typeof offers.$inferSelect;
export type Summary=Pick<Offer,'id'|'platformId'|'title'|'valueText'|'type'|'claimStart'|'claimEnd'|'sourceTz'|'endKind'|'reviewState'|'lastVerifiedAt'|'updatedAt'>;
const brand='AI 羊毛牧场',unknown='官方未写明';
const status={upcoming:'即将开始',active:'可领取',standing:'常驻可领',ending:'即将结束',ended:'已结束',open:'可申请',stale:'待核实'};
const escape=(text:string)=>text.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[c]!);
const show=(text?:string|null)=>escape(text?.trim()||unknown);
function external(raw?:string|null){
 try{
  const u=new URL(raw??'');
  if(['https:','http:'].includes(u.protocol)&&!u.username&&!u.password)return escape(u.href);
 }catch{/* No usable public link. */}
 return '';
}
const link=(url:string,label:string)=>url?`<a href="${url}" rel="noreferrer">${escape(label)}</a>`:unknown;
const date=(s?:string|null)=>s&&Number.isFinite(Date.parse(s))?new Date(s).toISOString():'';
export function recent(o:Summary,now:Date){
 const end=claimEndAt(o);
 return !!end&&+end<+now&&+now-+end<=90*86400000;
}
const modified=(rows:Summary[],vendor?:Vendor)=>[date(vendor?.updatedAt),...rows.map(o=>date(o.updatedAt))].sort().at(-1)||'';
const mark=`<svg width="38" height="38" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="19" fill="var(--tag-soft)"/><path d="M10 24Q2 19 9 14Q8 7 16 9Q20 2 25 9Q33 7 32 15Q39 20 31 24Q28 32 20 28Q11 32 10 24Z" fill="var(--wool)" stroke="var(--wool-edge)"/><ellipse cx="20" cy="23" rx="7" ry="8" fill="var(--face)"/><path d="M9 19L31 19" stroke="var(--face)" stroke-width="4" stroke-linecap="round"/><rect x="28" y="20" width="4" height="6" rx="1" fill="var(--tag)"/><circle cx="17.5" cy="22" r="1.2" fill="white"/><circle cx="22.5" cy="22" r="1.2" fill="white"/></svg>`;

type Crumb={url:string;name:string};
function document(title:string,description:string,items:Crumb[],updated:string,body:string,index:boolean){
 const url=escape(items.at(-1)!.url),t=escape(title),desc=escape([...(description||unknown)].slice(0,150).join(''));
 const crumbs=[{url:SITE+'/',name:brand},...items].map((c,i)=>
  `<span itemprop="itemListElement" itemscope itemtype="https://schema.org/ListItem"><a itemprop="item" href="${escape(c.url)}">${i?'':mark}<span itemprop="name">${escape(c.name)}</span></a><meta itemprop="position" content="${i+1}"></span>`).join('');
 return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t}</title><meta name="description" content="${desc}">${index?'':'<meta name="robots" content="noindex">'}
<link rel="canonical" href="${url}"><link rel="stylesheet" href="/pages.css">
<meta property="og:site_name" content="${brand}"><meta property="og:type" content="${items.length===2?'article':'website'}"><meta property="og:url" content="${url}">
<meta property="og:title" content="${t}"><meta property="og:description" content="${desc}">
<meta name="twitter:card" content="summary"><meta name="twitter:title" content="${t}"><meta name="twitter:description" content="${desc}">
${updated?`<meta property="article:modified_time" content="${updated}">`:''}</head>
<body><main itemscope itemtype="https://schema.org/WebPage">${updated?`<meta itemprop="dateModified" content="${updated}">`:''}
<nav aria-label="面包屑" itemprop="breadcrumb" itemscope itemtype="https://schema.org/BreadcrumbList">${crumbs}</nav><article>${body}</article></main></body></html>`;
}
export function errorPage(code:404|503){
 const message=code===404?'没有找到这个页面':'页面暂时不可用，请稍后重试';
 return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${code} - ${brand}</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/pages.css"></head><body><main><article>${mark}<h1>${message}</h1><a href="/">返回首页</a></article></main></body></html>`;
}
function byDeadline(a:Summary,b:Summary){
 const end=(o:Summary)=>o.claimEnd??'9999-12-31';
 return end(a).localeCompare(end(b))||date(b.updatedAt).localeCompare(date(a.updatedAt))||a.id.localeCompare(b.id);
}
function list(label:string,rows:Summary[]){
 const links=rows.map(o=>`<li><a href="${escape(offerUrl(o.id))}">${show(o.title)}<small>${show(o.valueText)}${o.claimEnd?' · '+escape(o.claimEnd)+' 截止':''}</small></a></li>`).join('');
 return `<section><h2>${label}</h2>${links?`<ul>${links}</ul>`:'<p>暂无福利</p>'}</section>`;
}
const vendorCrumb=(v:Vendor)=>({name:v.name,url:vendorUrl(v.id)});
export function vendorPage(v:Vendor,rows:Summary[],now:Date,index:boolean){
 const available=rows.filter(o=>isClaimable(liveStatus(o,now))).sort(byDeadline);
 const ended=rows.filter(o=>recent(o,now)).sort((a,b)=>b.claimEnd!.localeCompare(a.claimEnd!)||byDeadline(a,b));
 const description=`${v.name} 当前有 ${available.length} 条可领福利，近 90 天有 ${ended.length} 条已结束。`;
 const body=`<h1>${show(v.name)}</h1><p>官网　${link(external(v.site),v.site??'')}　<a href="/#subscribe-vendor-${escape(encodeURIComponent(v.id))}">关注这家</a></p>${list('当前可领',available)}${list('最近 90 天已结束',ended)}`;
 return document(v.name+' 的福利 | '+brand,description,[vendorCrumb(v)],modified(rows,v),body,index);
}
export function offerPage(v:Vendor,o:Offer,rows:Summary[],now:Date,index:boolean){
 const state=liveStatus(o,now),official=external(o.evidence.url);
 const related=rows.filter(x=>x.id!==o.id&&isClaimable(liveStatus(x,now))).sort(byDeadline).slice(0,8);
 const valuation=publicSafeValuation(o.valuation);
 const price=valuation?valuationSummary({...o,valuation}):o.usdEstimate!=null
  ?`参考值 $${o.usdEstimate}${o.usdMax!=null&&o.usdMax>o.usdEstimate?'–$'+o.usdMax:''}`
  :o.type==='apply'&&o.usdMax!=null?`最高可申请 $${o.usdMax}（无保底）`:'';
 const models=normalizeModelNames(o.models??[]);
 const resetDay=state==='upcoming'&&o.tags?.includes('reset')&&o.evidence.landsBy&&o.claimStart&&o.claimStart===o.claimEnd;
 const fields=[
  ['谁能领',AUD[o.audience]],['领取门槛',o.requirements.map(reqText).join('、')],['领取方式',CLAIM[o.claimMethod]],
  ...(resetDay?[['预计重置日',o.claimStart],['到账状态','等待重置']]:
   [['开始日期',o.claimStart],['截止日期',o.claimEnd||(o.endKind==='standing'?'常驻，无固定截止日':null)]]),
  ['日期时区',o.sourceTz],['额度有效期',o.creditValidity],
  ...(models.length?[['免费模型',models.join('、')]]:[]),
 ];
 const quotes=(['benefit','eligibility','claim','validity'] as const).map(k=>o.evidence.excerpts?.[k]).filter(Boolean);
 const body=`<header><strong class="${state}">${status[state]}</strong>${show(TYPE_L[o.type])}<span>编号 <code>${escape(shortCode(o.id))}</code></span></header>
<h1>${show(o.title)}</h1><p class="lead">${show(o.valueText)}</p>
${price.includes('$')?`<p class="amount">折合美元　${escape(price)}</p>`:''}
<div class="actions">${official?`<a class="primary" href="${official}" rel="noreferrer">打开官方页面</a>`:''}<a href="/#subscribe-vendor-${escape(encodeURIComponent(v.id))}">关注这家</a><a href="/#offer-${escape(encodeURIComponent(o.id))}">在牧场里查看</a></div>
<dl>${fields.map(([label,text])=>`<dt>${label}</dt><dd>${show(text)}</dd>`).join('')}</dl>
<section><h2>领取步骤</h2>${o.steps?.length?`<ol>${o.steps.map(s=>`<li>${show(s)}</li>`).join('')}</ol>`:unknown}</section>
<section><h2>官方原文</h2>${quotes.map(q=>`<blockquote>${show(q)}</blockquote>`).join('')||unknown}
<footer>官方链接　${link(official,o.evidence.url)}<br>最近核对　${show(o.lastVerifiedAt?.slice(0,10))}</footer></section>
${related.length?list(show(v.name)+' 的其他可领福利',related):''}`;
 return document(`${o.title} - ${v.name} | ${brand}`,o.valueText,[vendorCrumb(v),{name:o.title,url:offerUrl(o.id)}],date(o.updatedAt),body,index);
}

export function sitemap(rows:Summary[],now:Date){
 const urls=new Map<string,string>([[SITE+'/',modified(rows)||now.toISOString()]]);
 for(const o of rows){
  if(!isClaimable(liveStatus(o,now))&&!recent(o,now))continue;
  const vendor=vendorUrl(o.platformId),last=date(o.updatedAt)||now.toISOString();
  if((urls.get(vendor)??'')<last)urls.set(vendor,last);
  urls.set(offerUrl(o.id),last);
 }
 return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+
  [...urls].map(([url,last])=>`<url><loc>${escape(url)}</loc><lastmod>${last}</lastmod></url>`).join('\n')+'</urlset>';
}
