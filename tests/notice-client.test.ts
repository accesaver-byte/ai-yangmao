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
 expect(text).toContain('另有 4 条');expect(text).not.toContain('Title8');expect(text).not.toMatch(/免费|全站无法/);
});
it('previews both parts and skips identical confirmed deliveries without sending',async()=>{
 const send=vi.fn(),print=vi.fn(),error=vi.fn();
 expect(await dispatchNotices('urgent',false,async path=>path.includes('kind=reset')?{resetAlerts:[{line:'Claude'}]}:{items:{urgent:[]},alarmAlerts:[{active:1,textZh:'alarm'}]},send,print,error)).toBe(0);
 expect(print.mock.calls.map(c=>c[0])).toEqual(['Claude','🚨 alarm']);
 expect(await dispatchNotices('digest',true,async()=>({empty:true,alreadySent:true,alreadyClaimed:true}),send,print,error)).toBe(0);
 expect(send).not.toHaveBeenCalled();expect(error).not.toHaveBeenCalled();
});
it('shows duty results first with bounded lists and optional lines',()=>{
 const items={new:[],ending:[],changed:[],ended:[]},duty={ran:true,seen:31,checked:276,waiting:[{title:'Kilo｜MiniMax M3.1 免费到 1/15',url:'https://example.test/1'}],asked:[{title:'[fjze] Kiro Free｜模型 5 个 → 7 个',url:'https://example.test/2'}],same:18,rejected:8,parked:2};
 const text=formatNotice('digest',{items,duty});
 expect(text.split('\n').slice(1,7)).toEqual(['值班编辑：看了 31 条，查了 276 个老条目','🆕 明早上架 1 条，不同意就点开拒绝','• Kilo｜MiniMax M3.1 免费到 1/15  https://example.test/1','✏️ 等你确认 1 条','• [fjze] Kiro Free｜模型 5 个 → 7 个  https://example.test/2','已并入老条目 18 · 不收 8 · 搁置 2']);
 const extra=formatNotice('digest',{items,duty:{...duty,waiting:Array(12).fill(duty.waiting[0]),stageChange:'新福利当天上架',left:3,unreadable:4,week:{updates:5,wrong:6,ownerActions:7}}});
 expect(extra.match(/Kilo/g)).toHaveLength(8);
 for(const s of ['留到明天 3 条','4 个官方页面连续三天读不到','新福利当天上架','上周查到条款更新 5 处，判错 6 条，你处理了 7 次']){expect(text).not.toContain(s);expect(extra).toContain(s)}
 expect(formatNotice('digest',{items,duty:{ran:false,note:'额度用完'}})).toContain('值班编辑今天没有完成：额度用完');
});
it('separates scheduled updates from new listings',()=>{
 const duty={ran:true,seen:1,checked:1,same:0,rejected:0,parked:0,updating:[{title:'Kiro｜额度 20 美元',url:'https://example.test/3'}]};
 const text=formatNotice('digest',{duty,items:{new:[],ending:[],changed:[],ended:[]}});
 expect(text).toContain('✏️ 明早自动更新 1 条，不同意就点开拒绝\n• Kiro｜额度 20 美元  https://example.test/3');
 expect(text).not.toContain('明早上架');
});
it('shows up to eight new vendor links after owner confirmations',()=>{
 const duty={ran:true,seen:10,checked:1,same:0,rejected:0,parked:9,asked:[{title:'老活动',url:'https://old.example'}],newVendors:Array.from({length:9},(_,i)=>({title:'厂商'+i,url:'https://example.org/'+i}))};
 const text=formatNotice('digest',{duty,items:{new:[],ending:[],changed:[],ended:[]}});
 expect(text).toContain('🏭 新厂商 9 条，想收就把链接粘到「快速上架」\n• 厂商0  https://example.org/0');
 expect(text.indexOf('等你确认')).toBeLessThan(text.indexOf('🏭'));expect(text).toContain('厂商7');expect(text).not.toContain('厂商8');
});
it('limits paid-bundle suggestions to eight while counting all of them',()=>{
 const delist=Array.from({length:9},(_,i)=>({title:'套餐'+i,reason:'只限付费',url:'https://example.org/'+i}));
 const text=formatNotice('digest',{duty:{delist},items:{new:[],ending:[],changed:[],ended:[]}});
 expect(text).toContain('🗑 建议下架 9 条，点开决定\n• 套餐0 · 只限付费  https://example.org/0');
 expect(text).toContain('套餐7');expect(text).not.toContain('套餐8');
});
it('shows the total even when only the first eight suggestions fit',()=>{
 const asked=Array.from({length:29},(_,i)=>({title:'提案'+i,url:'https://example.com'}));
 const text=formatNotice('digest',{duty:{asked},items:{new:[],ending:[],changed:[],ended:[]}});
 expect(text).toContain('另有 21 条');
 expect(text).toContain('提案7');
 expect(text).not.toContain('提案8');
});

it('keeps 60 offers within the digest budget and suppresses Discord previews without cutting links',()=>{
 const offers=Array.from({length:60},(_,i)=>({id:'o'+i,code:'a'+String(i).padStart(3,'0'),platform:'示例平台',title:'AI 工具免费试用 '+i,value:'不应输出的额度正文'.repeat(40),end:'3月1日截止',link:'https://ai-yangmao.com/offer/identity-'+String(i).padStart(36,'0')}));
 const items={new:offers.slice(0,16),ending:offers.slice(15,30),changed:offers.slice(30,45),ended:offers.slice(45),urgent:offers};
 const data={items,unseenDuty:20,duty:{asked:Array(5).fill({title:'待确认',url:'https://ai-yangmao.com/#admin'})}};
 const discord=formatNotice('digest',data,true);
 expect(discord.length).toBeLessThanOrEqual(3500);
 expect(discord).toContain('值班编辑还有 20 条没看');
 expect(discord).toContain('新上架（15）');
 expect(discord).not.toContain('额度正文');
 expect(discord).toContain('另有');
 expect(discord.match(/\[a015\]/g)).toHaveLength(1);
 expect(discord).not.toMatch(/(?<!<)https:/);
 const telegram=formatNotice('urgent',data,false);
 expect(telegram).toContain('[a000] 示例平台｜AI 工具免费试用 0 · 3月1日截止 https://ai-yangmao.com/offer/');
 expect(telegram).not.toContain('额度正文');
 expect(telegram).toContain('另有 52 条');
 expect(formatNotice('urgent',data,true)).toContain('<'+offers[0].link+'>');
 expect(formatNotice('reset',{resetAlerts:[{line:'消息｜https://example.org/a｜已上架 '+offers[0].link}]},true)).toContain('｜<https://example.org/a>｜已上架 <'+offers[0].link+'>');
});
it('summarizes unreadable official directories on one line with up to five names',()=>{
 const duty={unreadableDirectories:['a','b','c','d','e','f','g']};
 const text=formatNotice('digest',{duty,items:{new:[],ending:[],changed:[],ended:[]}});
 expect(text.split('\n').filter(line=>line.includes('官方目录'))).toEqual(['官方目录读不到 7 个：a、b、c、d、e…']);
});
