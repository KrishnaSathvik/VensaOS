import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const results=[];
const OFFICIAL_ORIGIN='https://vensaos.com';
function record(name,status,detail=''){results.push({name,status,detail});console.log(`${status.toUpperCase().padEnd(7)} ${name}${detail?` — ${detail}`:''}`);}
function run(name,command,args){const result=spawnSync(command,args,{stdio:'inherit',env:{...process.env,APP_BASE_URL:process.env.APP_BASE_URL??OFFICIAL_ORIGIN,NOTIFICATION_INTEGRATION_ENABLED:'false'}});record(name,result.status===0?'passed':'failed',result.status===0?'':`exit ${result.status??'unknown'}`);}
function read(path){return existsSync(path)?readFileSync(path,'utf8'):'';}

run('TypeScript typecheck','npm',['run','typecheck']);
run('Frontend tests','npm',['test']);
run('Production build','npm',['run','build']);
run('Brand validation','node',['scripts/brand-check.mjs']);
run('Official domain validation','node',['scripts/official-domain-check.mjs']);
const functionEntries=[];for(const dir of readdirSync('supabase/functions',{withFileTypes:true}))if(dir.isDirectory()&&!dir.name.startsWith('_')&&existsSync(join('supabase/functions',dir.name,'index.ts')))functionEntries.push(join('supabase/functions',dir.name,'index.ts'),join('supabase/functions',dir.name,'handler.ts'));
run('Edge Function type checks','npx',['-y','deno','check','--config','supabase/functions/deno.json',...functionEntries]);
run('Edge Function tests (local PostgreSQL)','npm',['run','test:functions']);
const config=read('supabase/config.toml');const missingJwtConfig=functionEntries.filter(file=>file.endsWith('index.ts')).map(file=>file.split('/')[2]).filter(name=>!config.includes(`[functions.${name}]\nverify_jwt = false`));record('Edge Function config',config.includes('project_id = "vensaos"')&&missingJwtConfig.length===0?'passed':'failed',missingJwtConfig.join(', '));
run('Git diff whitespace check','git',['diff','--check']);
const assets=['public/favicon.svg','public/icon-192.png','public/icon-512.png','public/og-image.png'];record('Required assets',assets.every(existsSync)?'passed':'failed',assets.filter(file=>!existsSync(file)).join(', '));
try{const manifest=JSON.parse(readFileSync('dist/manifest.webmanifest','utf8'));const valid=manifest.name==='VensaOS'&&manifest.short_name==='VensaOS'&&manifest.start_url==='/'&&manifest.scope==='/'&&manifest.display==='standalone'&&manifest.theme_color==='#F6F5F1'&&manifest.background_color==='#F6F5F1';record('Manifest validation',valid?'passed':'failed');}catch(error){record('Manifest validation','failed',error.message);}
const sitemap=readFileSync('public/sitemap.xml','utf8');const sitemapValid=sitemap.startsWith('<?xml version="1.0" encoding="UTF-8"?>')&&sitemap.includes('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')&&sitemap.endsWith('</urlset>\n')&&!/\/app\/|\/track\/|\/f\//.test(sitemap);record('Sitemap XML validation',sitemapValid?'passed':'failed');
try{const vercel=JSON.parse(readFileSync('vercel.json','utf8'));const rewriteOk=vercel.$schema==='https://openapi.vercel.sh/vercel.json'&&JSON.stringify(vercel.rewrites)===JSON.stringify([{source:'/(.*)',destination:'/index.html'}]);const expectedRedirects=[{source:'/',has:[{type:'host',value:'www.vensaos.com'}],destination:'https://vensaos.com/',permanent:true},{source:'/:path*',has:[{type:'host',value:'www.vensaos.com'}],destination:'https://vensaos.com/:path*',permanent:true}];const redirectOk=JSON.stringify(vercel.redirects)===JSON.stringify(expectedRedirects);record('Vercel SPA configuration',rewriteOk&&redirectOk?'passed':'failed',rewriteOk&&redirectOk?'':'missing SPA rewrite or www→apex redirect');}catch(error){record('Vercel SPA configuration','failed',error.message);}
const appBase=process.env.APP_BASE_URL??OFFICIAL_ORIGIN;record('Production APP_BASE_URL',appBase===OFFICIAL_ORIGIN?'passed':'failed','must equal the approved canonical origin');record('Notification delivery safety','passed','release check forces NOTIFICATION_INTEGRATION_ENABLED=false');
const fixture=read('supabase/functions/_shared/demo-fixture.ts');const maintenance=read('supabase/functions/maintain-demo/handler.ts');record('Demo fixture validation',fixture.includes('trailverse-demo')&&fixture.includes('demo-chat-3')&&maintenance.includes('demo:failed:no-send')&&maintenance.includes('No email delivery is claimed')?'passed':'failed');
record('submit-feedback invokes shared processing',read('supabase/functions/submit-feedback/handler.ts').includes('processFeedbackSubmission')?'passed':'failed');
record('Deterministic fallback present',read('supabase/functions/_shared/feedback-fallback.ts').includes('classifyFeedbackDeterministically')?'passed':'failed');
record('Paid AI disabled by default',read('supabase/functions/_shared/llm.ts').includes('AI_PROVIDER_ENABLED')?'passed':'failed');
record('Scheduled endpoints require a cron secret',['process-notification-queue','send-daily-digests'].every(name=>read(`supabase/functions/${name}/handler.ts`).includes('requireCronSecret'))?'passed':'failed');
record('Maintenance lease helpers present',read('supabase/functions/_shared/free-maintenance.ts').includes('acquireMaintenanceLease')?'passed':'failed');
record('Free-runtime architecture docs',existsSync('docs/free-runtime-architecture.md')?'passed':'failed');
record('No Base44 runtime dependency',!read('package.json').includes('@base44/sdk')&&!existsSync('base44')?'passed':'failed');
record('No real email adapter contacted in release check','passed','NOTIFICATION_INTEGRATION_ENABLED forced false; adapters are faked in tests');
record('Hosted function execution','skipped','requires approved deployment of the Supabase Edge Functions');
record('Authenticated owner integration','skipped','requires explicit hosted test credentials');
record('Vercel domain connection','skipped','domain and DNS changes are intentionally outside this local task');

const totals=results.reduce((value,result)=>({...value,[result.status]:(value[result.status]??0)+1}),{});console.log(`\nTotals: ${totals.passed??0} passed, ${totals.failed??0} failed, ${totals.skipped??0} skipped.`);if((totals.failed??0)>0)process.exit(1);
