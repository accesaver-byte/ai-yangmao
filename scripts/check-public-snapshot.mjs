import {readFileSync} from 'node:fs';

const snapshot=JSON.parse(readFileSync('public/public-snapshot.json','utf8'));
const age=Date.now()-Date.parse(snapshot.capturedAt);
if(!Number.isFinite(age)||age<0||age>24*3600000)throw Error('公开快照时间异常或已超过 24 小时，停止部署');
if(!Array.isArray(snapshot.platforms)||!snapshot.platforms.length||!Array.isArray(snapshot.offers)||!snapshot.offers.length)
 throw Error('公开快照缺少厂商或福利，停止部署');
const approved=new Set(snapshot.platforms.filter(p=>p.status==='approved'&&p.id).map(p=>p.id));
if(approved.size!==snapshot.platforms.length||snapshot.offers.some(o=>!o.id||o.reviewState!=='approved'||!approved.has(o.platformId)))
 throw Error('公开快照含未批准数据，停止部署');
