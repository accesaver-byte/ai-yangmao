import {it,expect} from 'vitest';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

it('builds, refreshes and validates before forwarding deployment flags, stopping on failure',()=>{
 const dir=mkdtempSync(join(tmpdir(),'ym-snapshot-'));
 try{
  const {deploy}=JSON.parse(readFileSync('package.json','utf8')).scripts;
  mkdirSync(join(dir,'scripts'));mkdirSync(join(dir,'public'));
  copyFileSync('wrangler.jsonc',join(dir,'wrangler.jsonc'));
  mkdirSync(join(dir,'public/vendor'));
  copyFileSync('scripts/check-public-snapshot.mjs',join(dir,'scripts/check-public-snapshot.mjs'));
  writeFileSync(join(dir,'fake.mjs'),`
   import {appendFileSync,writeFileSync} from 'node:fs';
   const [stage,...args]=process.argv.slice(2);
   appendFileSync('calls',stage+'\\n');
   if(stage===process.env.FAIL)process.exit(1);
   if(stage==='refresh'&&process.env.FAIL!=='missing')writeFileSync('public/public-snapshot.json',JSON.stringify({
    capturedAt:new Date(Date.now()-(process.env.FAIL==='stale'?25:0)*3600000).toISOString(),
    offers:[{id:'sample',platformId:'vendor',reviewState:'approved'}],platforms:[{id:'vendor',status:'approved'}]
   }));
   if(stage==='wrangler')writeFileSync('flags',JSON.stringify(args));
  `);
  // Only the local validation script runs for real. No CLI or network access.
  const script=deploy.replace('npm run build:web','node fake.mjs build')
   .replace('tsx scripts/refresh-public-snapshot.ts','node fake.mjs refresh')
   .replace('scripts/check-public-assets.mjs','"'+resolve('scripts/check-public-assets.mjs')+'"')
   .replace('wrangler deploy','node fake.mjs wrangler deploy');
  expect(script).not.toMatch(/(?:^|&&\s*)(?:wrangler|npx|tsx|npm)\b/);
  writeFileSync(join(dir,'package.json'),JSON.stringify({scripts:{deploy:script}}));
  const args=['--tag','abc123','--message','测试 含空格'];
  for(const FAIL of ['build','refresh','missing','stale','clash','missing-js','missing-css','']){
   const clash=join(dir,'public/vendor/nested.js');
   if(FAIL==='clash')writeFileSync(clash,'');else rmSync(clash,{force:true});
   writeFileSync(join(dir,'public/index.html'),FAIL==='missing-js'?'<script src="/missing.js"></script>':
    FAIL==='missing-css'?'<link rel="stylesheet" href="/missing.css">':'<html></html>');
   writeFileSync(join(dir,'calls'),'');
   const r=spawnSync('npm',['run','deploy','--',...args],{cwd:dir,env:{...process.env,FAIL},encoding:'utf8'});
   expect(r.status===0,r.stderr).toBe(!FAIL);
   expect(readFileSync(join(dir,'calls'),'utf8').trim().split('\n')).toEqual(FAIL==='build'?['build']:FAIL?['build','refresh']:['build','refresh','wrangler']);
   expect(existsSync(join(dir,'flags'))).toBe(!FAIL);
  }
  expect(JSON.parse(readFileSync(join(dir,'flags'),'utf8'))).toEqual(['deploy','--keep-vars',...args]);
 }finally{rmSync(dir,{force:true,recursive:true});}
},30000);
