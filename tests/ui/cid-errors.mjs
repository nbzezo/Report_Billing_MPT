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

try {
 const page=await browser.newPage();
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`);
 await page.waitForFunction(()=>dashState.cube?.overview?.totalCalls>0,null,{timeout:45000});
 await page.evaluate(()=>showTab('time'));
 await page.evaluate(()=>ensureTabRendered('time'));
 await page.waitForFunction(()=>document.querySelector('#cidErrorChart')?._fullData?.length>0,null,{timeout:15000});
 assert(await page.locator('#report_cid_errors').isVisible(),'CID report visible');
 assert(await page.inputValue('#cidErrorMode')==='group','default is CID prefix group');
 assert(await page.locator('#cidErrorMode option').count()===2,'only group and prefix modes');
 const dates=await page.evaluate(()=>[...new Set(dashState.cube.cidErrorCells.map(c=>c.day))].sort());
 await page.selectOption('#cidErrorPeriod','custom');
 await page.fill('#cidErrorFrom',dates[0]);await page.fill('#cidErrorTo',dates[0]);
 await page.click('#cidErrorApply');
 await page.waitForFunction(()=>!!cidErrorPeriodSnapshot&&!document.getElementById('cidErrorApply').disabled);
 assert(await page.evaluate(()=>cidErrorPeriodSnapshot.cells.every(c=>c.day===cidErrorPeriodSnapshot.from)),'custom dates filter full dataset');
 assert((await page.locator('#cidErrorPeriodStatus').textContent()).includes(dates[0]),'applied scope visible');
 await page.fill('#cidErrorFrom','2026-12-31');await page.fill('#cidErrorTo','2026-01-01');await page.click('#cidErrorApply');
 assert((await page.locator('#cidErrorPeriodStatus').textContent()).includes('không được sau'),'reject inverted dates');
 await page.selectOption('#cidErrorPeriod','7');
 assert(await page.inputValue('#cidErrorFrom')!==''&&await page.locator('#cidErrorFrom').isDisabled(),'preset sets dates');
 await page.selectOption('#cidErrorMode','prefix');
 assert((await page.locator('#cidErrorBody').textContent()).includes('090')||await page.locator('#cidErrorSeries option').count()>0,'prefix view');
 const prefixValues=await page.locator('#cidErrorSeries input').evaluateAll(items=>items.map(i=>i.value));
 assert(prefixValues.length>0&&prefixValues.every(v=>/^0[0-9]{2}$/.test(v)),'prefix checkboxes use actual prefixes');
 await page.click('#cidErrorSelectNone');
 assert(await page.evaluate(()=>document.getElementById('cidErrorChart').data.length)===0,'clear all chart lines');
 await page.locator('#cidErrorSeries input').first().check();
 assert(await page.evaluate(()=>document.getElementById('cidErrorChart').data[0].name)===prefixValues[0],'selected prefix controls chart line');
 if(prefixValues.length>1){await page.locator('#cidErrorSeries input').nth(1).check();assert(await page.evaluate(()=>document.getElementById('cidErrorChart').data.length)===2,'compare two prefixes');}
 await page.click('#cidErrorSelectAll');
 assert(await page.evaluate(()=>document.getElementById('cidErrorChart').data.length)===prefixValues.length,'all prefix lines');
 await page.selectOption('#cidErrorMode','group');
 assert((await page.locator('#cidErrorSeriesTitle').textContent()).includes('nhóm đầu số'),'group heading');
 await page.selectOption('#cidErrorMode','prefix');
 for(const theme of ['light','dark']){
  await page.evaluate(t=>{window.mptApplyAppearance(t);renderCidErrors();},theme);
  await page.setViewportSize({width:1440,height:1000});
  await page.locator('#report_cid_errors').scrollIntoViewIfNeeded();
  await page.locator('#report_cid_errors').screenshot({path:'.cache/cid-errors-'+theme+'.png'});
  const controls=await page.locator('.cid-error-controls input,.cid-error-controls select,.cid-error-controls button').evaluateAll(items=>items.map(i=>i.getBoundingClientRect().height));
  assert(controls.every(h=>h===40),'aligned 40px controls');
  await page.setViewportSize({width:390,height:1000});
  assert(await page.locator('.cid-error-controls').evaluate(el=>el.scrollWidth<=el.clientWidth),'mobile controls do not overflow');
 }
 await page.setViewportSize({width:1440,height:1000});
 await page.selectOption('#cidErrorMode','group');
 await page.selectOption('#cidErrorGrain','hour');
 assert((await page.locator('#cidErrorBody').textContent()).includes('điểm %'),'changes shown');
 await page.fill('#cidErrorSearch','does-not-exist');
 assert((await page.locator('#cidErrorBody').textContent()).includes('0/0'),'search empty state');
 const result=await page.evaluate(()=>{
   const a={cid:'0901234567',day:'2026-12-01',hour:'08',total:100,fail:20,blocked:5};
   const b={...a,fail:5};
   return opsCidErrorsHtml({cidErrorCells:[a]},{cidErrorCells:[b,{...b,cid:'0911234567'}]});
 });
 assert(result.includes('+15,00 điểm %'),'period delta');
 assert(result.includes('091')&&result.includes('Không phát sinh kỳ này'),'disappeared prefix');
 assert(result.includes('<svg'),'export chart');
 assert(!result.includes('0901234567')&&!result.includes('Theo từng CID')&&result.includes('Theo đầu số CID'),'exports show groups and prefixes only');
 assert(!errors.length,errors.join('\n'));
 console.log('CID errors UI and operations export passed');
} finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
