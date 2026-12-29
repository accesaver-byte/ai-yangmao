import {readFileSync,writeFileSync} from 'node:fs';
import {unstable_readConfig} from 'wrangler';

// The deployed Worker and the static shell must use the same indexing decision.
const indexing=unstable_readConfig({config:'wrangler.jsonc'}).vars.SEARCH_INDEXING==='on';
const read=path=>readFileSync(path,'utf8');
const home=read('public/index.html');
const noindex='<meta name="robots" content="noindex">';
if(!home.includes(noindex))throw Error('首页缺少默认收录保护');
if(indexing)writeFileSync('public/index.html',home.replace(noindex,''));
// Cloudflare can retain a wildcard noindex even when a narrower rule removes it.
// Include assets written later by the skill and snapshot build steps.
const blockedPaths=[
 '/admin*','/subscribe*','/api','/api/*',
 '/public-snapshot.json','/initial-data.js','/app.js','/theme.js','/membership-core.js','/model-names.js',
 '/pages.css','/llms.txt','/lib/*','/ai-yangmao-public/*',
];
const headers=read('web/_headers');
const robots='  X-Robots-Tag: noindex\n';
if(!headers.startsWith('/*\n'+robots))throw Error('静态文件缺少默认收录保护');
writeFileSync('public/_headers',indexing
 ? headers.replace(robots,'')+blockedPaths.map(path=>'\n'+path+'\n'+robots).join('')
 : headers);

// Reuse the live site's theme, including its system dark mode, without loading the SPA.
const tokens=home.match(/:root\s*\{[\s\S]+?(?=\*\{box-sizing:border-box\})/)?.[0];
if(!tokens)throw Error('找不到网站配色变量');
writeFileSync('public/pages.css',tokens+read('web/src/pages.css'));
