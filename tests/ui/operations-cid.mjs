// Kiểm hành vi các sửa lỗi logic báo cáo nằm trong HTML (docs/jev-score-plan.md giai đoạn 1).
import path from 'node:path';
import { createRequire } from 'node:module';
import { server } from './mock-server.mjs';

const require = createRequire(import.meta.url);
const base = process.env.CODEX_NODE_MODULES || path.join(process.env.USERPROFILE || '', '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules');
const { chromium } = (() => { try { return require('playwright'); } catch { return createRequire(path.join(base, 'entry.js'))('playwright'); } })();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless:true, executablePath:process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' });
const assert=(ok,message)=>{if(!ok)throw new Error(message);};
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000},timezoneId:'UTC'});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`);
 await page.waitForFunction(()=>dashState.cube?.overview?.totalCalls>0,null,{timeout:45000});
 const unit=await page.evaluate(()=>{
  const event=(cid,kind,ts,routing='A')=>({cid,kind,ts,routing,telco:'VT'});
  const events=[event('0901111111','block','2026-09-30 23:00:00'),event('0901111111','reactive','2026-10-01 01:00:00'),
    event('0902222222','block','2026-10-02 08:00:00'),event('0902222222','block','2026-10-02 09:00:00'),event('0902222222','reactive','2026-10-02 10:00:00'),
    event('0903333333','block','2026-10-06 23:00:00'),event('0903333333','reactive','2026-10-07 01:00:00'),
    event('0902222222','block','2026-10-08 08:00:00'),event('0902222222','reactive','2026-10-08 10:00:00'),event('0902222222','block','2026-10-09 08:00:00'),
    event('0904444444','block','2026-10-10 08:00:00'),event('0909999999','block','2026-10-10 08:00:00','B')];
  events.push({...events[2]});
  const data={events,routings:[{id:'1',name:'A'},{id:'2',name:'B'}],meta:{days:opsCidDates('2026-09-30','2026-10-12'),missingDays:[],truncatedDays:[]}};
  const current={startDate:'2026-10-07',endDate:'2026-10-12',startTime:'00:00',endTime:'23:59',account:['101']},previous={...current,startDate:'2026-10-01',endDate:'2026-10-06'};
  const source={profileId:mptActiveProfileId,accounts:[{id:'101',name:'A'},{id:'102',name:'B'}],mappingRows:[],index:{'0902222222':{gateway:'G1'},'0903333333':{gateway:'G1'},'0904444444':{gateway:'G2'}}};
  const compute=(d=data,p=current,q=previous,src=source)=>opsComputeCidComparison(d,p,q,src,opsCidStamp('2026-10-13 00:00:00'));
  const full=compute(),missing=compute({...data,meta:{...data.meta,missingDays:['2026-10-03']}}),truncated=compute({...data,meta:{...data.meta,truncatedDays:['2026-10-08']}});
  const noHistory=compute({...data,meta:{...data.meta,missingDays:['2026-09-30']}});
  const unknown=compute(data,{...current,account:['999']});
  const zero=compute({...data,events:[]});
  const narrow=compute(data,{...current,startDate:'2026-10-08',endDate:'2026-10-08',startTime:'10:00',endTime:'11:00'});
  const render=opsCidComparisonHtml(full,'full'),customer=opsCidComparisonHtml(full,'customer');
  const summary=r=>({a:{...r.current,groups:undefined},b:{...r.previous,groups:undefined}});
  window.cidTestFixture={data,current,previous,source};
  return {full:summary(full),missing:summary(missing),truncated:summary(truncated),noHistory:summary(noHistory),unknown:summary(unknown),zero:summary(zero),narrow:summary(narrow),render,customer};
 });
 assert(unit.full.a.blocks===3&&unit.full.b.blocks===3,'raw blocks counted, identical logs deduplicated, account B excluded');
 assert(unit.full.a.reactive===2&&unit.full.b.reactive===2,'reactive events use release date, including prior-period block');
 assert(unit.full.a.blockedCids===2&&unit.full.a.reblocked===1,'distinct CID and observed reblock');
 assert(unit.full.a.median===120&&unit.full.b.median===120,'paired duration includes time outside selected period');
 assert(unit.full.a.pending===2&&unit.full.b.pending===1,'period-end state excludes later releases');
 assert(!unit.missing.b.complete&&unit.missing.b.byDay.find(d=>d.day==='2026-10-03').complete===false,'missing is not zero');
 assert(!unit.truncated.a.complete,'truncated days invalidate comparison');
 assert(unit.noHistory.a.pending===null&&unit.noHistory.b.pending===null,'missing historical reopen cannot produce a false lower bound');
 assert(!unit.unknown.a.complete,'unmapped account cannot claim zero blocks');
 assert(unit.zero.a.complete&&unit.zero.a.blocks===0&&unit.zero.a.pending===0,'observed complete zero is valid');
 assert(unit.narrow.a.blocks===0&&unit.narrow.a.reactive===1&&unit.narrow.a.median===120,'daily hour filter applies to events, not pairing history');
 assert(unit.render.includes('Gateway')&&!unit.customer.includes('theo gateway'),'customer hides gateway breakdown');
 assert(!unit.render.includes('NaN'),'finite chart values');
 let requests=0;
 await page.route('**/api/cid-events?*',async route=>{requests++;const url=new URL(route.request().url());assert(url.searchParams.get('days')==='60'&&!url.searchParams.has('sync'),'read full cache window, never sync implicitly');const data=await page.evaluate(()=>cidTestFixture.data);await route.fulfill({json:data});});
 await page.evaluate(()=>{mptAccounts=cidTestFixture.source.accounts;gatewayCidIndex=cidTestFixture.source.index;showTab('operations');});
 await page.locator('#opsComparison').selectOption('custom');
 for(const [id,v] of [['opsCurrentStart','2026-10-07'],['opsCurrentEnd','2026-10-12'],['opsPreviousStart','2026-10-01'],['opsPreviousEnd','2026-10-06']])await page.locator('#'+id).fill(v);
 const stateBefore=await page.evaluate(()=>JSON.stringify(cidState));
 await page.locator('#opsGenerate').click();
 await page.waitForFunction(()=>!opsReportBusy&&opsReportSnapshot?.html.includes('Lượt khóa (dòng sự kiện)'),null,{timeout:60000});
 const snapshot=await page.evaluate(()=>opsReportSnapshot.html);
 await page.frameLocator('#opsPreview').locator('.comparison-chart').filter({hasText:'Lượt khóa CID giữa hai kỳ'}).screenshot({path:'.cache/operations-cid-chart.png'});
 assert(requests===1,'one independent CID request per generation');
 assert(await page.evaluate(()=>JSON.stringify(cidState))===stateBefore,'report does not mutate live CID tab state');
 assert(snapshot.includes('Khóa và mở lại CID giữa hai kỳ')&&snapshot.includes('Xu hướng lượt mở lại CID'),'CID section rendered for custom periods without opening CID tab');
 const dl=page.waitForEvent('download');await page.locator('#opsDownload').click();const downloaded=await dl;
 const fs=await import('node:fs/promises');assert(await fs.readFile(await downloaded.path(),'utf8')===snapshot,'export includes same CID section');
 assert(errors.length===0,errors.join('\n'));
 console.log('PASS CID report: independent two-period history, release attribution, repeats, recovery, coverage gaps, custom preview and exact HTML export');
}finally{await browser.close();server.close();}
