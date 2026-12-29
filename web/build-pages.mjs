import {readFileSync,writeFileSync} from 'node:fs';
import {unstable_readConfig} from 'wrangler';

// The deployed Worker and the static shell must use the same indexing decision.
const indexing=unstable_readConfig({config:'wrangler.jsonc'}).vars.SEARCH_INDEXING==='on';
const read=path=>readFileSync(path,'utf8');
const home=read('public/index.html');
const noindex='<meta name="robots" content="noindex">';
if(!home.includes(noindex))throw Error('首页缺少默认收录保护');
if(indexing)writeFileSync('public/index.html',home.replace(noindex,''));
writeFileSync('public/_headers',read('web/_headers')+(indexing?'\n/\n  ! X-Robots-Tag\n':''));

// Reuse the live site's theme, including its system dark mode, without loading the SPA.
const tokens=home.match(/:root\s*\{[\s\S]+?(?=\*\{box-sizing:border-box\})/)?.[0];
if(!tokens)throw Error('找不到网站配色变量');
writeFileSync('public/pages.css',tokens+read('web/src/pages.css'));
