import type {SendResult} from './telegram-send';

type Kind='reset'|'urgent'|'digest';
const limit=8;
const line=(o:any)=>`[${o.code}] ${o.platform}｜${o.title} · ${o.end}${o.link?' '+o.link:''}`.replace(/[\r\n]+/g,' ');
function group(title:string,items:string[],take=limit,total=items.length){
 const shown=items.slice(0,take);
 return [title,...shown,...(total>shown.length?[`另有 ${total-shown.length} 条`]:[])];
}
export function formatNotice(kind:Kind,r:any,discord=!!process.env.YM_HERMES_DISCORD_CHANNEL){
 const format=(lines:string[])=>{
  const text=lines.join('\n');
  return discord?text.replace(/(?<!<)https?:\/\/[^\s<>｜，。；！？]+/g,'<$&>'):text;
 };
 if(kind==='reset')return format(r.resetAlerts.map((a:any)=>a.line));
 const lines:string[]=[];
 const duty=r.duty;
 if(kind==='digest'&&duty){
  const clean=(s:string)=>String(s).replace(/[\r\n]+/g,' ');
  lines.push(duty.ran?`值班编辑：看了 ${duty.seen} 条，查了 ${duty.checked} 个老条目`:'值班编辑今天没有完成'+(duty.note?'：'+clean(duty.note):''));
  const broken=duty.unreadableDirectories??[];
  if(broken.length)lines.push(`官方目录读不到 ${broken.length} 个：${broken.slice(0,5).map(clean).join('、')}${broken.length>5?'…':''}`);
  for(const id of duty.unreadablePeers??[])lines.push('外部清单读不到：'+clean(id));
  for(const key of ['waiting','updating','asked']){
   const list=duty[key]??[];
   if(!list.length)continue;
   const title=key==='waiting'?`🆕 明早上架 ${list.length} 条，不同意就点开拒绝`:key==='updating'?`✏️ 明早自动更新 ${list.length} 条，不同意就点开拒绝`:`✏️ 等你确认 ${list.length} 条`;
   lines.push(...group(title,list.map((item:any)=>`• ${clean(item.title)}  ${item.url}`)));
  }
  if(duty.delist?.length)lines.push(...group(`🗑 建议下架 ${duty.delist.length} 条，点开决定`,
   duty.delist.map((item:any)=>`• ${clean(item.title)} · ${clean(item.reason)}  ${item.url}`)));
  if(duty.newVendors?.length)lines.push(...group(`🏭 新厂商 ${duty.newVendors.length} 条，想收就把链接粘到「快速上架」`,
   duty.newVendors.map((item:any)=>`• ${clean(item.title)}  ${item.reason?clean(item.reason)+'  ':''}${item.url}`)));
  if(duty.ran||duty.same||duty.rejected||duty.parked)lines.push(`已并入老条目 ${duty.same} · 不收 ${duty.rejected} · 搁置 ${duty.parked}`);
  if(duty.left)lines.push(`留到明天 ${duty.left} 条`);
  if(duty.unreadable)lines.push(`${duty.unreadable} 个官方页面连续三天读不到`);
  if(duty.stageChange)lines.push(duty.stageChange);
  if(duty.week)lines.push(`上周查到条款更新 ${duty.week.updates} 处，判错 ${duty.week.wrong} 条，你处理了 ${duty.week.ownerActions} 次`);
 }
 if(kind==='digest'&&r.voteChecks)lines.push(`👎 访客反映失效 ${r.voteChecks} 条，已排队核对`);
 for(const a of r.alarmAlerts??[])lines.push((a.active?'🚨 ':'✅ ')+a.textZh);
 if(r.unseenDuty)lines.push(`值班编辑还有 ${r.unseenDuty} 条没看`);
 if(r.reviewAlerts?.length){
  const count=r.reviewCount??r.reviewAlerts.length;
  lines.push(...group(`📝 审核提醒（${count} 条）`,r.reviewAlerts.map((a:any)=>`${a.state}｜${a.title} ${a.url}`),limit,count));
 }
 if(kind==='urgent'){
  if(r.items.urgent.length)lines.push(...group('⚡ 加急：72 小时内截止',r.items.urgent.map(line)));
  return format(lines);
 }
 const d=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric'}).format(new Date());
 if(r.d1Alert){
  const {rowsRead,limit,custom}=r.d1Alert;
  lines.push(`🚨 数据库读取已用 ${rowsRead.toLocaleString('zh-CN')} / ${limit.toLocaleString('zh-CN')} 行（${custom?'设定阈值':'免费额度'} ${Math.round(rowsRead/limit*100)}%），请检查 D1 用量。`);
 }
 const sections:{title:string;entries:string[];take:number}[]=[];
 const ending=new Set(r.items.ending.map((o:any)=>o.id).filter(Boolean));
 for(const [key,title] of [['new','🆕 新上架'],['ending','⏰ 3 天内结束'],['changed','🔄 条款变化'],['ended','❌ 已结束']]){
  const entries=r.items[key].filter((o:any)=>key!=='new'||!ending.has(o.id)).map(line);
  if(entries.length)sections.push({title:`${title}（${entries.length}）`,entries,take:Math.min(limit,entries.length)});
 }
 if(r.pendingCount)lines.push(`📝 待审 ${r.pendingCount} 条，回复“看待审”处理`);
 if(r.needsVerificationCount)lines.push(`⚠️ ${r.needsVerificationCount} 条权益证据待核验`);
 if(r.suggestAutoPublish?.length)lines.push('🔓 建议审核自动上架信源：'+r.suggestAutoPublish.join('、'));
 if(!lines.length&&!sections.length)lines.push('今天没有新变化');
 if(r.healthSummary||r.coverageDegraded)lines.push('采集状况｜'+(r.healthSummary||'最近采集覆盖不完整'));
 // Preserve owner actions and alarms. Reduce the largest regular groups first,
 // keeping links intact and reporting how many listings were folded.
 const render=()=>format([`🐑 AI 羊毛牧场日报 · ${d}`,...lines,...sections.flatMap(s=>group(s.title,s.entries,s.take)),'网页：https://ai-yangmao.com']);
 let text=render();
 while(text.length>3500){
  const largest=sections.filter(s=>s.take>0).sort((a,b)=>b.take-a.take)[0];
  if(!largest)break;
  largest.take--;text=render();
 }
 return text;
}

export async function dispatchNotices(kind:'digest'|'urgent',dispatch:boolean,call:(path:string,body?:unknown)=>Promise<any>,
 send:(message:string)=>Promise<SendResult>,print:(text:string)=>void,error:(text:string)=>void){
 const kinds:Kind[]=kind==='urgent'?['reset','urgent']:['digest'];
 let exit=0;
 for(const part of kinds){
  try{
   const r=dispatch?await call('/notify/claim',{kind:part,channel:'telegram'}):await call('/notify?kind='+part+'&channel=telegram');
   if(r.alreadySent)continue;
   if(dispatch&&!r.deliveryId&&(r.refused||!r.empty||(r.alreadyClaimed&&r.refused!==false)||r.staleContent||r.editionChanged))throw Error('有通知内容但未能占位，请检查发送台账');
   if(r.empty)continue;
   const message=formatNotice(part,r);
   if(!dispatch){print(message);continue;}
   const sent=await send(message);
   await call('/notify/'+r.deliveryId+'/ack',{status:sent.status,...(sent.status==='sent'?{}:{error:(sent.via+' '+(sent.error??'')).slice(0,500)})});
   if(sent.status!=='sent')throw Error(sent.status==='failed'?'投递失败，下轮重试':'投递结果不明，超过 2 小时后自动释放');
  }catch(e){
   error(`🚨 ${part} 通知异常：${String((e as Error).message).replace(/[\r\n]+/g,' ').slice(0,250)}`);
   exit=1;
  }
 }
 return exit;
}
