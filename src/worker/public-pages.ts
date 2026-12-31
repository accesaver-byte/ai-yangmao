import {Hono} from 'hono';
import {and,eq,isNull,sql} from 'drizzle-orm';
import {drizzle} from 'drizzle-orm/d1';
import {offers,platforms} from '../db/schema';
import {offerUrl,SITE} from '../shared/public-links';
import {canonicalOffers,resolveCanonicalOffer} from './identity/canonical';
import {IdentityError} from './identity/store';
import type {Env} from './index';
import {errorPage,offerPage,sitemap,vendorPage} from './page-html';
import {quotaFailure,readSnapshot,snapshotActive} from './public-snapshot';
import {quotaCircuitOpen,tripQuotaCircuit} from './quota-circuit';

const routes=new Hono<{Bindings:Env}>();
const csp="default-src 'none'; script-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
function response(body:string,index=false,status=200,type='text/html'){
 const headers=new Headers({'Content-Type':type+'; charset=utf-8','Content-Security-Policy':csp,
  'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Cache-Control':'no-cache'});
 if(!index||status!==200)headers.set('X-Robots-Tag','noindex');
 return new Response(body,{status,headers});
}
const unavailable=(status:404|503)=>response(errorPage(status),false,status);
const xml=(rows:Parameters<typeof sitemap>[0],now:Date)=>response(sitemap(rows,now),false,200,'application/xml');
type Page={kind:'vendor'|'offer'|'map';id:string;now:Date;index:boolean};
const summary={id:offers.id,platformId:offers.platformId,title:offers.title,valueText:offers.valueText,type:offers.type,
 claimStart:offers.claimStart,claimEnd:offers.claimEnd,endKind:offers.endKind,sourceTz:offers.sourceTz,reviewState:offers.reviewState,
 lastVerifiedAt:offers.lastVerifiedAt,updatedAt:offers.updatedAt,
 evidence:sql<{landsBy?:string}>`json_object('landsBy',json_extract(${offers.evidence},'$.landsBy'))`.mapWith(JSON.parse)};
const visible=and(eq(offers.reviewState,'approved'),isNull(offers.withdrawnAt),canonicalOffers);

async function live(env:Env,{kind,id,now,index}:Page){
 const db=drizzle(env.DB);
 if(kind==='map'){
  const rows=await db.select({...summary,title:sql<string>`''`,valueText:sql<string>`''`}).from(offers)
   .innerJoin(platforms,eq(platforms.id,offers.platformId)).where(and(visible,eq(platforms.status,'approved')));
  return xml(rows,now);
 }
 const vendorFields={id:platforms.id,name:platforms.name,site:platforms.site,updatedAt:platforms.updatedAt};
 if(kind==='vendor'){
  const [vendor]=await db.select(vendorFields).from(platforms).where(and(eq(platforms.id,id),eq(platforms.status,'approved')));
  if(!vendor)return unavailable(404);
  const rows=await db.select(summary).from(offers).where(and(visible,eq(offers.platformId,id)));
  return response(vendorPage(vendor,rows,now,index),index);
 }
 let route;
 try{route=await resolveCanonicalOffer(env.DB,id);}
 catch(e){if(e instanceof IdentityError&&e.status===404)return unavailable(404);throw e;}
 const [row]=await db.select({offer:offers,vendor:vendorFields}).from(offers)
  .innerJoin(platforms,eq(platforms.id,offers.platformId))
  .where(and(eq(offers.id,route.offerId),visible,eq(platforms.status,'approved')));
 if(!row)return unavailable(404);
 if(route.offerId!==id)return new Response(null,{status:301,headers:{Location:offerUrl(route.offerId),'Cache-Control':'no-cache'}});
 // Bound the index walk *before* visibility checks. A vendor can have thousands of expired rounds.
 const related=await db.select(summary).from(offers).where(and(visible,sql`offers.rowid IN (
  SELECT rowid FROM offers INDEXED BY offers_platform_idx WHERE platform_id=${row.vendor.id} ORDER BY rowid DESC LIMIT 10)`));
 return response(offerPage(row.vendor,row.offer,related,now,index),index);
}

async function fallback(env:Env,url:URL,{kind,id,now,index}:Page){
 const data=await readSnapshot(url,env.ASSETS);
 if(data instanceof Response)return unavailable(503);
 const vendors=new Map(data.platforms.filter(v=>v.status==='approved').map(v=>[v.id,v]));
 const rows=data.offers.filter(o=>o.reviewState==='approved'&&!o.withdrawnAt&&vendors.has(o.platformId));
 if(kind==='map')return xml(rows,now);
 const offer=kind==='offer'?rows.find(o=>o.id===id):undefined;
 const vendor=vendors.get(offer?.platformId??id);
 if(!vendor||kind==='offer'&&!offer)return unavailable(404);
 const same=rows.filter(o=>o.platformId===vendor.id);
 return response(offer?offerPage(vendor,offer,same,now,index):vendorPage(vendor,same,now,index),index);
}

// Older HTML still requests the chart bundle under the vendor page prefix.
routes.get('/vendor/echarts.min.js',c=>
 c.env.ASSETS.fetch(new Request(new URL('/lib/echarts.min.js',c.req.url),c.req.raw)));
routes.get('/robots.txt',()=>response(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${SITE}/sitemap.xml\n`,false,200,'text/plain'));
for(const [kind,path] of [['offer','/offer/:id'],['vendor','/vendor/:id'],['map','/sitemap.xml']] as const){
 routes.get(path,async c=>{
  const url=new URL(c.req.url),index=c.env.SEARCH_INDEXING==='on';
  const page={kind,id:c.req.param('id')??'',index,now:new Date()};
  const snapshot=snapshotActive(c.env.D1_PUBLIC_SNAPSHOT_UNTIL)||quotaCircuitOpen();
  // Avoid a separate cache entry for each tracker query and never share a noindex decision across modes.
  url.search='?pages=v1&index='+Number(index);
  const key=new Request(url);
  const cache=typeof caches==='undefined'?undefined:(caches as CacheStorage&{default:Cache}).default;
  if(!snapshot){
   const hit=await cache?.match(key);
   if(hit){
    const result=new Response(hit.body,hit);
    result.headers.set('Cache-Control','no-cache');
    return result;
   }
   try{
    const result=await live(c.env,page);
    if(result.status===200&&cache){
     const copy=result.clone();
     copy.headers.set('Cache-Control','public, max-age=300');
     c.executionCtx.waitUntil(cache.put(key,copy));
    }
    return result;
   }catch(e){
    if(!quotaFailure(e))throw e;
    tripQuotaCircuit();
   }
  }
  try{
   const result=await fallback(c.env,url,page);
   result.headers.set('X-Data-Mode','approved-snapshot');
   return result;
  }catch{return unavailable(503);}
 });
}
routes.on('GET',['/offer/*','/vendor/*'],()=>unavailable(404));
export const publicPages=routes;
