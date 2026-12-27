import {expect,it,vi} from 'vitest';
import {dispatchNotices,formatNotice} from '../scripts/notice-client';
it.each(['urgent','reset'])('a refused %s claim never skips the other channel',async refused=>{
 const calls:string[]=[],sent:string[]=[],errors:string[]=[];
 const result=await dispatchNotices('urgent',true,async(path,body:any)=>{
  if(path.endsWith('/ack'))return {ok:true};
  calls.push(body.kind);
  return body.kind===refused?{empty:true,refused:true}:{deliveryId:'ok',resetAlerts:body.kind==='reset'?[{line:'Claude'}]:[],alarmAlerts:[{active:1,textZh:'alarm'}],items:{urgent:[]}};
 },async text=>{sent.push(text);return {status:'sent',via:'bot'};},console.log,s=>errors.push(s));
 expect(result).toBe(1);expect(calls).toEqual(['reset','urgent']);expect(sent).toHaveLength(1);
 expect(sent[0]).toContain(refused==='urgent'?'Claude':'alarm');expect(errors).toHaveLength(1);
});
it('formats a quiet digest, bounded sections and a configured D1 budget',()=>{
 const items={new:[],ending:[],changed:[],ended:[]};
 expect(formatNotice('digest',{items})).toContain('今天没有新变化');
 const text=formatNotice('digest',{items:{...items,new:Array.from({length:12},(_,i)=>({title:'Title'+i}))},d1Alert:{rowsRead:100,limit:120,custom:true}});
 expect(text).toContain('另有 2 条');expect(text).not.toContain('Title10');expect(text).not.toMatch(/免费|全站无法/);
});
it('previews both parts and skips identical confirmed deliveries without sending',async()=>{
 const send=vi.fn(),print=vi.fn(),error=vi.fn();
 expect(await dispatchNotices('urgent',false,async path=>path.includes('kind=reset')?{resetAlerts:[{line:'Claude'}]}:{items:{urgent:[]},alarmAlerts:[{active:1,textZh:'alarm'}]},send,print,error)).toBe(0);
 expect(print.mock.calls.map(c=>c[0])).toEqual(['Claude','🚨 alarm']);
 expect(await dispatchNotices('digest',true,async()=>({empty:true,alreadySent:true,alreadyClaimed:true}),send,print,error)).toBe(0);
 expect(send).not.toHaveBeenCalled();expect(error).not.toHaveBeenCalled();
});
