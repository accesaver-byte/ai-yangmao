import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import worker,{type Env} from '../src/worker';
import {quotaCircuitOpen} from '../src/worker/quota-circuit';
import {withIdentityQueryBudget} from '../src/worker/identity/budget';
import {identityDb} from './fixtures/identity/db';
import {displayOffer} from './fixtures/identity/offer';
import {fixture,publicOffer} from './fixtures/frontend';
import {management} from '../src/worker/subscriptions/hooks';
import {formatNotice} from '../scripts/notice-client';
import {shortCode} from '../src/shared/offer-ref';

let f:ReturnType<typeof identityDb>;
const base='https://ai-yangmao.com';
const get=(path:string,options:Partial<Env>={})=>worker.fetch(new Request(base+path),
 {DB:withIdentityQueryBudget(f.db),...options} as Env,{waitUntil:()=>{}} as unknown as ExecutionContext);
function insert(id:string,title=id){
 f.sqlite.prepare(`INSERT INTO offers(id,platform_id,title,type,modalities,claim_method,requirements,audience,value_text,
 usd_estimate,claim_start,end_kind,credit_validity,review_state,evidence,steps,models,last_verified_at,review_memo)
 VALUES(?,'vendor',?,'new','["text"]','signup','["net","phone"]','new',?,12,'2026-01-01','unknown','30 天','approved',?,
 '["注册","登录 <i>"]','["Example Model"]','2026-11-10T02:00:00Z','private-memo')`)
 .run(id,title,'赠送额度 <b> & " '+ '文'.repeat(150),JSON.stringify({url:'https://vendor.example/p?a=1&b=2',tier:'site',
  excerpts:{benefit:'One <gift>',eligibility:'New members',extra:'secret-extra'}}));
}
beforeEach(()=>{
 vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-12-28T18:00:00Z'));
 f=identityDb();insert('welcome','注册 <script>alert(1)</script> & 新人礼');
});
afterEach(()=>{quotaCircuitOpen(Infinity);f.sqlite.close();vi.useRealTimers();vi.unstubAllGlobals();});
it('serves a self-contained escaped document with only public facts and at most eight related links',async()=>{
 for(let i=0;i<30;i++)insert('gift-'+i);
 let queries=0;f.inject(()=>queries++);
 const result=await get('/offer/welcome?source=share');
 expect(queries).toBeLessThanOrEqual(5);
 expect(result.status).toBe(200);
 expect(result.headers.get('Content-Security-Policy')).toContain("script-src 'none'");
 const html=await result.text(),{document:d}=parseHTML(html);
 expect(html).not.toMatch(/<script|<gift>|<i>|private-memo|secret-extra|source=share/);
 expect(d.title).toBe('注册 <script>alert(1)</script> & 新人礼 - Vendor | AI 羊毛牧场');
 for(const text of ['新用户','注册新人礼','可领取','赠送额度','折合美元','$12','需海外网络','需海外手机号','2026-01-01','官方未写明','30 天','登录 <i>','Example Model','One <gift>','New members','2026-11-10'])expect(d.body.textContent).toContain(text);
 expect(d.querySelector('link[rel=canonical]')?.getAttribute('href')).toBe(base+'/offer/welcome');
 expect(d.querySelector('meta[name=description]')?.getAttribute('content')).toHaveLength(150);
 expect(d.querySelector('[itemtype="https://schema.org/BreadcrumbList"]')).toBeTruthy();
 expect(d.querySelector('[itemprop=dateModified]')).toBeTruthy();
 expect(d.querySelector('meta[property="og:title"]')).toBeTruthy();
 expect(d.querySelector('meta[name="twitter:card"]')).toBeTruthy();
 expect(d.querySelector('header code')?.textContent).toBe(shortCode('welcome'));
 expect(d.querySelector('.actions a')?.getAttribute('href')).toBe('https://vendor.example/p?a=1&b=2');
 expect(d.querySelector('.actions a:last-child')?.getAttribute('href')).toBe('/#offer-welcome');
 expect(d.querySelectorAll('ul a')).toHaveLength(8);
});
it('omits absent dollar estimates and blocks unsafe protocols',async()=>{
 f.sqlite.exec("UPDATE offers SET usd_estimate=NULL,evidence=json_set(evidence,'$.url','javascript:alert(1)')");
 const html=await (await get('/offer/welcome')).text();
 expect(html).not.toMatch(/折合美元|javascript:/);expect(html).toContain('截止日期</dt><dd>官方未写明');
});
it('redirects merged and alias IDs only after validating the target',async()=>{
 insert('old');
 f.sqlite.exec(`INSERT INTO benefit_entities(id,platform_id,canonical_offer_id) VALUES('root','vendor','welcome'),('child','vendor','old');
 UPDATE benefit_entities SET state='merged',merged_into='root' WHERE id='child';
 INSERT INTO identity_aliases(id,namespace,alias_key,scope_key,entity_id,basis_json) VALUES('alias','legacy_offer_id','legacy','vendor','root','{}');`);
 expect((await get('/offer/legacy')).headers.get('Location')).toBe(base+'/offer/welcome');
 const r=await get('/offer/old');expect(r.status).toBe(301);expect(r.headers.get('Location')).toBe(base+'/offer/welcome');
 expect(await (await get('/sitemap.xml')).text()).not.toContain('/offer/old');
 f.sqlite.exec("UPDATE offers SET withdrawn_at='2026-09-10' WHERE id='welcome'");
 for(const path of ['/offer/old','/offer/welcome','/offer/absent','/vendor/absent']){
  const response=await get(path,{SEARCH_INDEXING:'on'});
  expect(response.status).toBe(404);expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
  const html=await response.text();expect(html).toContain('返回首页');
  expect(html).toContain('<meta name="robots" content="noindex">');
 }
});
it('includes current and recently ended listings only, excluding unpublished and hidden vendors',async()=>{
 for(const id of ['recent','long-ago','withdrawn','next','pending'])insert(id);
 f.sqlite.exec(`UPDATE offers SET end_kind='date',claim_end='2026-12-20' WHERE id='recent';
 UPDATE offers SET end_kind='date',claim_end='2026-08-02' WHERE id='long-ago';
 UPDATE offers SET claim_start='2027-01-01' WHERE id='next';
 UPDATE offers SET withdrawn_at='2026-12-15' WHERE id='withdrawn';
 UPDATE offers SET review_state='pending' WHERE id='pending';`);
 expect(await (await get('/offer/long-ago')).text()).toContain('已结束');
 const vendor=await (await get('/vendor/vendor')).text();
 expect(vendor).toContain('最近 90 天已结束');expect(vendor).toContain('https://vendor.example');
 const map=await (await get('/sitemap.xml')).text();
 expect(map).toContain('<loc>'+base+'/</loc><lastmod>');expect(map).toContain('/vendor/vendor</loc>');
 for(const page of [map,vendor]){
  expect(page).toContain('/offer/welcome');expect(page).toContain('/offer/recent');
  expect(page).not.toMatch(/\/offer\/(next|long-ago|withdrawn|pending)/);
 }
 expect((await get('/offer/pending')).status).toBe(404);
 f.sqlite.exec("UPDATE platforms SET status='pending'");
 expect((await get('/offer/welcome')).status).toBe(404);
 expect((await get('/vendor/vendor')).status).toBe(404);
 expect(await (await get('/sitemap.xml')).text()).not.toContain('/vendor/');
 const robots=await get('/robots.txt');expect(robots.headers.get('Content-Type')).toContain('text/plain');
 expect(await robots.text()).toBe('User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: '+base+'/sitemap.xml\n');
});
it.each(['off','on'])('builds static home and serves public routes with indexing %s',async mode=>{
 const dir=mkdtempSync(join(tmpdir(),'ym-index-'));
 try{
  mkdirSync(join(dir,'public'));symlinkSync(resolve('web'),join(dir,'web'),'dir');
  writeFileSync(join(dir,'public/index.html'),readFileSync('web/src/head.html'));
  writeFileSync(join(dir,'wrangler.jsonc'),readFileSync('wrangler.jsonc','utf8').replace(/"SEARCH_INDEXING": "(on|off)"/,'"SEARCH_INDEXING": "'+mode+'"'));
  execFileSync(process.execPath,[resolve('web/build-pages.mjs')],{cwd:dir});
  const home=readFileSync(join(dir,'public/index.html'),'utf8');
  expect(parseHTML(home).document.querySelector('link[rel=canonical]')?.getAttribute('href')).toBe(base+'/');
  expect(home.includes('name="robots" content="noindex"')).toBe(mode==='off');
  const headers=readFileSync(join(dir,'public/_headers'),'utf8');
  const rules=headers.trim().split(/\n\n+/);
  expect(rules[0]).toMatch(/^\/\*\n/);
  for(const header of ['Content-Security-Policy','X-Content-Type-Options','Referrer-Policy'])
   expect(rules[0]).toContain(header+':');
  const blocked=rules.filter(rule=>rule.includes('X-Robots-Tag: noindex')).map(rule=>rule.split('\n')[0]);
  expect(blocked.sort()).toEqual(mode==='off'?['/*']:[
   '/admin*','/subscribe*','/api','/api/*','/public-snapshot.json','/initial-data.js','/app.js','/theme.js',
   '/membership-core.js','/model-names.js','/pages.css','/llms.txt','/lib/*','/ai-yangmao-public/*',
  ].sort());
 }finally{rmSync(dir,{recursive:true,force:true});}
 for(const path of ['/offer/welcome','/vendor/vendor','/api/health']){
  const r=await get(path,{SEARCH_INDEXING:mode});
  expect(r.headers.get('X-Robots-Tag')).toBe(path.startsWith('/api')||mode==='off'?'noindex':null);
  if(!path.startsWith('/api')){
   const {document}=parseHTML(await r.text());
   expect(document.querySelector('meta[name=robots]')?.content).toBe(mode==='off'?'noindex':undefined);
   expect(document.querySelector('link[rel=canonical]')?.getAttribute('href')).toBe(base+path);
  }
 }
});
it('serves approved snapshot pages without D1 and does not expose private or withdrawn entries',async()=>{
 const config={D1_PUBLIC_SNAPSHOT_UNTIL:'2099-01-01',ASSETS:{fetch:async()=>Response.json({capturedAt:new Date().toISOString(),
  platforms:[{id:'vendor',name:'Vendor',status:'approved'}],offers:['public','hidden'].map(id=>({...displayOffer(),reviewState:'approved',reviewMemo:'private',id,withdrawnAt:id==='hidden'?'2026-10-01':null}))})} as unknown as Fetcher};
 f.inject(()=>{throw Error('unexpected query');});
 for(const path of ['/offer/public','/vendor/vendor','/sitemap.xml']){
  const r=await get(path,config);expect(r.status).toBe(200);
  expect(r.headers.get('X-Data-Mode')).toBe('approved-snapshot');expect(await r.text()).not.toMatch(/private|\/offer\/hidden/);
 }
 expect((await get('/offer/hidden',config)).status).toBe(404);
 expect((await get('/api/offers',config)).headers.get('X-Robots-Tag')).toBe('noindex');
});
it('shows and copies just the entry code from the hash view',async()=>{
 const page=fixture(()=>({comments:[],nextCursor:null}),'#offer-public-offer');
 publicOffer(page.run);
 page.run("navigator.clipboard={writeText:async value=>window.copied=value};pOffer('public-offer')");
 const code=shortCode('public-offer');
 expect(page.document.querySelector('[data-offer-code]')?.textContent).toBe(code);
 const button=page.document.querySelector<HTMLButtonElement>('button[data-copy-code]')!;
 expect(button.getAttribute('aria-label')).toContain('复制编号');
 button.click();
 await new Promise<void>(resolve=>setImmediate(resolve));
 expect(page.run('window.copied')).toBe(code);
 expect(page.document.querySelector('#toast')?.textContent).toContain('已复制');
});
it.each(['undefined','{writeText:async()=>{throw Error("denied")}}'])('keeps the code available when clipboard is %s',async clipboard=>{
 const page=fixture(()=>({comments:[],nextCursor:null}),'#offer-public-offer');
 publicOffer(page.run);
 page.run(`navigator.clipboard=${clipboard};pOffer('public-offer')`);
 page.document.querySelector<HTMLButtonElement>('button[data-copy-code]')!.click();
 await new Promise<void>(resolve=>setImmediate(resolve));
 expect(page.document.querySelector('#toast')?.textContent).toContain('手动复制');
 expect(page.document.querySelector('[data-offer-code]')?.textContent).toBe(shortCode('public-offer'));
});
it('copies the public page URL from the original hash view and includes it in both notice types',async()=>{
 const f=fixture(()=>({comments:[],nextCursor:null}),'#offer-public-offer');
 publicOffer(f.run);f.run("navigator.clipboard={writeText:async value=>window.copied=value};pOffer('public-offer')");
 f.document.querySelector<HTMLButtonElement>('[data-copy-offer]')!.click();
 expect(f.run('window.copied')).toBe(base+'/offer/public-offer');
 const listing={id:'welcome',link:base+'/offer/welcome'};
 const items={urgent:[listing],new:[listing],changed:[],ending:[],ended:[]};
 for(const kind of ['urgent','digest'] as const)expect(formatNotice(kind,{items})).toContain(base+'/offer/welcome');
});
it('caches the public document for five minutes per indexing mode, independent of tracking query',async()=>{
 const store=new Map<string,Response>();
 vi.stubGlobal('caches',{default:{
  match:async(k:Request)=>store.get(k.url)?.clone(),
  put:async(k:Request,r:Response)=>{store.set(k.url,r);},
 }});
 await get('/offer/welcome?a=1');
 expect([...store.values()][0].headers.get('Cache-Control')).toBe('public, max-age=300');
 f.inject(()=>{throw Error('unexpected cache miss');});
 const hit=await get('/offer/welcome?b=2');
 expect(hit.status).toBe(200);expect(hit.headers.get('Cache-Control')).toBe('no-cache');
 f.inject();
 const on=await get('/offer/welcome',{SEARCH_INDEXING:'on'});
 expect(on.headers.has('X-Robots-Tag')).toBe(false);expect(store.size).toBe(2);
});
it('falls back during the request that first hits the D1 read quota',async()=>{
 f.inject(()=>{throw Error('D1 daily read quota exhausted');});
 const ASSETS={fetch:async()=>Response.json({capturedAt:new Date().toISOString(),
  platforms:[{id:'vendor',name:'Vendor',status:'approved'}],offers:[{...displayOffer(),reviewState:'approved'}]})} as unknown as Fetcher;
 const r=await get('/offer/vendor-signup',{ASSETS});
 expect(r.status).toBe(200);expect(r.headers.get('X-Data-Mode')).toBe('approved-snapshot');
 expect(await r.text()).toContain('注册 API 赠额');
});
it('omits absent models and orders related and vendor rows by deadline then latest change',async()=>{
 for(const id of ['last','early','recent','previous'])insert(id);
 f.sqlite.exec(`UPDATE offers SET models='[]',updated_at='2026-01-10';
 UPDATE offers SET end_kind='date',claim_end='2027-01-08' WHERE id IN ('recent','previous');
 UPDATE offers SET updated_at='2026-12-12' WHERE id='recent';
 UPDATE offers SET end_kind='date',claim_end='2027-01-05' WHERE id='early';`);
 for(const path of ['/offer/welcome','/vendor/vendor']){
  const html=await (await get(path)).text();
  expect(html).not.toContain('免费模型');
  const {document}=parseHTML(html);
  const ids=[...document.querySelectorAll('ul a')].map(a=>a.getAttribute('href')!.split('/').at(-1)).filter(id=>id!=='welcome');
  expect(ids).toEqual(['early','recent','previous','last']);
 }
});

it('serves the legacy chart URL from static assets before vendor lookup',async()=>{
 f.inject(()=>{throw Error('unexpected D1 read');});
 const fetch=vi.fn(async(req:Request)=>new Response(new URL(req.url).pathname,{headers:{'Content-Type':'text/javascript'}}));
 const r=await get('/vendor/echarts.min.js',{ASSETS:{fetch} as unknown as Fetcher});
 expect(r.status).toBe(200);
 expect(r.headers.get('Content-Type')).toBe('text/javascript');
 expect(await r.text()).toBe('/lib/echarts.min.js');
});

it('keeps private routes and feeds out of search when public indexing is enabled',async()=>{
 const config={SEARCH_INDEXING:'on'};
 for(const path of ['/api/offers','/api/admin/health','/api/missing','/rss.xml','/calendar.ics']){
  const r=await get(path,config);
  expect(r.headers.get('X-Robots-Tag'),path).toBe('noindex');
 }
 const token='a'.repeat(32),url=new URL(management(token));
 expect(url.hash).toBe('#subscribe='+token);
 url.hash='';
 expect(url.href).toBe(base+'/');
 const map=await (await get('/sitemap.xml',config)).text();
 expect(map).not.toMatch(/#|subscribe|admin|\/api\/|rss\.xml|calendar\.ics/);
 expect(map).not.toContain(token);
 expect(await (await get('/robots.txt',config)).text()).toBe('User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: '+base+'/sitemap.xml\n');
});
it('marks admin and subscription hash views noindex only while active',()=>{
 const {run,document}=fixture(()=>({}));
 run('DATA_LOADING=true');
 for(const hash of ['#admin','#admin-offer-welcome','#subscribe','#today']){
  run('location.hash='+JSON.stringify(hash)+';render(false)');
  expect(document.querySelector('meta[name=robots]')?.getAttribute('content')).toBe(hash==='#today'?undefined:'noindex');
 }
 const global=document.createElement('meta');
 global.name='robots';global.content='noindex';document.head.append(global);
 run("location.hash='#admin';render(false);location.hash='#today';render(false)");
 expect(document.querySelector('meta[name=robots]')).toBe(global);
});
