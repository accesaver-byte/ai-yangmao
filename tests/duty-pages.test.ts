import {expect,it,vi} from 'vitest';
import {pageReader,pageState,pageForModel} from '../scripts/duty/pages';
import {dutyApi} from '../scripts/duty/api';

const text='free credits '.repeat(30);
const page=(url:string)=>({text,via:'direct' as const,originalUrl:url,finalUrl:url,fetchedUrl:url,sourceVerified:true});
it('uses stored passages only after a readable baseline',async()=>{
 const p=await pageReader(async url=>page(url))('https://example.org');
 expect(pageState(p,null,['free'])).toBe('no_baseline');
 expect(pageState(p,['free credits','credits'],[])).toBe('same');
 expect(pageState(p,['free credits','forever'],[])).toBe('changed');
 expect(pageState({url:'',error:'failed'},[],[])).toBe('unreadable');
 for(const body of ['short','Sign in to continue '+text,'403 Forbidden '+text,'Verify you are human '+text,'请先登录'+text]){
  expect(pageState({...p,text:body} as typeof p,['free'],[])).toBe('unreadable');
 }
});
it('shares downloads and bounds concurrency by hostname and globally',async()=>{
 const active=new Set<string>();let peak=0,collision=false;
 const fetcher=vi.fn(async(url:string)=>{
  const host=new URL(url).hostname;
  if(active.has(host))collision=true;
  active.add(host);peak=Math.max(peak,active.size);
  await new Promise(resolve=>setTimeout(resolve,5));active.delete(host);return page(url);
 });
 const read=pageReader(fetcher,{total:2});
 await Promise.all(['a.org','a.org','a.org/b','b.org','c.org'].map(x=>read('https://'+x)));
 expect(fetcher).toHaveBeenCalledTimes(4);expect(peak).toBe(2);expect(collision).toBe(false);
});
it('keeps context around distant passages',()=>{
 const pad='x'.repeat(16000);
 const result=pageForModel(pad+'first'+pad+'last'+pad,['first','last']);
 expect(result.length).toBeLessThanOrEqual(14000);
 for(const word of ['first','last'])expect(result).toContain('x'.repeat(600)+word+'x'.repeat(600));
});
it('retries only network failures on GET and never follows redirects',async()=>{
 const request=vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(Response.json({ok:true}))
 .mockRejectedValueOnce(new Error()).mockResolvedValueOnce(new Response(null,{status:409}));
 vi.stubGlobal('fetch',request);
 try{
  const api=dutyApi('https://example.org','a'.repeat(32));
  await expect(api('/vendors')).resolves.toEqual({ok:true});
  expect(request.mock.calls[0][1].redirect).toBe('error');
  await expect(api('/runs',{})).rejects.toThrow();
  await expect(api('/vendors')).rejects.toThrow('409');
  expect(request).toHaveBeenCalledTimes(4);
 }finally{vi.unstubAllGlobals();}
});
it('does not mistake navigation on long pages for a wall',async()=>{
 for(const [label,length] of [['Log In',13411],['Page Not Found',33149],['403 Forbidden',3000]] as const){
  const p=await pageReader(async url=>({...page(url),text:(label+'\n').padEnd(length,'x')}))('https://example.org');
  expect(pageState(p,['old passage'],[])).toBe('changed');
 }
});
it('rejects short Markdown error pages including the 669-character Google response',async()=>{
 const url='https://ai.google.dev/gemini-api/docs/pricing';
 for(const message of ['Network error, try again.\n## Page Not Found','## Page Not Found','- Unable to load','* network error','页面不存在','找不到页面']){
 const p=await pageReader(async()=>({...page(url),text:(message+'\n').padEnd(669,'x')}))(url);
 expect(pageState(p,['old passage'],[])).toBe('unreadable');
 }
});
it.each(['feishu.cn','larksuite.com'])('separates hosted help from tenant documents on %s',async host=>{
 const {officialTier}=await import('../src/shared/official-review');
 const platform={id:'vendor',name:'Vendor',site:null,xHandles:[],staffHandles:[]};
 const sources=[{url:'https://www.'+host+'/hc/',tier:'docs'}];
 expect(officialTier('https://abc.'+host+'/docx/x',platform,sources)).toBeNull();
 expect(officialTier('https://abc.'+host+'/hc/help',platform,sources)).toBeNull();
 expect(officialTier('https://www.'+host+'/hc/help',platform,sources)).toBe('docs');
});
it('treats WeChat verification shells as unreadable, including 416-character frames',async()=>{
 const url='https://mp.weixin.qq.com/s/test';
 for(const text of ['环境异常，请完成验证后即可继续访问','微信扫一扫可打开此内容，使用完整服务','去验证']){
  const p=await pageReader(async()=>({...page(url),text:text.padEnd(416,'。')}))(url);
  expect(pageState(p,null,[])).toBe('unreadable');
 }
 const real=await pageReader(async()=>({...page(url),text:'Hy4 flash 限免延期公告'.repeat(25)}))(url);
 expect(pageState(real,null,[])).toBe('no_baseline');
});
it('accepts short X posts only, keeping login and ordinary page checks',async()=>{
 const read=pageReader(async url=>({...page(url),text:'Free for the next 3 days'}));
 for(const suffix of ['vendor/status/123','vendor','vendor/status/123/photo/1']){
  expect(pageState(await read('https://x.com/'+suffix),null,[])).toBe(suffix==='vendor/status/123'?'no_baseline':'unreadable');
 }
});
