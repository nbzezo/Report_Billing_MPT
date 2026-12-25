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
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`);
 await page.waitForFunction(()=>dashState.cube?.overview?.totalCalls>0,null,{timeout:45000});
 const periods=await page.evaluate(()=>{
  const base={startDate:'2026-03-01',endDate:'2026-03-31',startTime:'00:00',endTime:'23:59',account:['101']};
  return ['month','lastMonth','week','lastWeek','today','weekday','7','30','year','previous'].map(k=>[k,opsComparisonPlan(base,k,'2026-03-31','14:00')]);
 });
 const p=Object.fromEntries(periods);
 assert(p.month.previous.endDate==='2026-02-28','month clamps end date');
 assert(p.lastMonth.current.startDate==='2026-02-01'&&p.lastMonth.previous.endDate==='2026-01-31','calendar months');
 assert(p.week.current.startDate==='2026-03-30'&&p.week.previous.endDate==='2026-03-24','week starts Monday');
 assert(p.lastWeek.current.endDate==='2026-03-29','completed week');
 assert(p.today.previous.endDate==='2026-03-30'&&p.today.current.endTime==='14:00','same cutoff');
 assert(p.weekday.previous.startDate==='2026-03-24','weekday');
 assert(p['7'].current.startDate==='2026-03-24','rolling 7');
 assert(p.year.previous.endDate==='2025-03-31','year');
 const leap=await page.evaluate(()=>opsComparisonPlan({startDate:'2024-02-29',endDate:'2024-02-29'},'year','2026-03-31','14:00'));
 assert(leap.previous.startDate==='2023-02-28','leap-year clamp');
 const comparison=await page.evaluate(()=>{
  const now=structuredClone(dashState.cube),old=structuredClone(dashState.cube);
  now.report={byAccount:[{key:'A',label:'Nhóm A',total:100,connectRate:60,counts:{Connected:60}}]};
  old.report={byAccount:[{key:'A',label:'Nhóm A',total:100,connectRate:40,counts:{Connected:40}},{key:'B',label:'Nhóm B',total:80,connectRate:50,counts:{Connected:40}}]};
  const p={startDate:'2026-10-01',endDate:'2026-10-12'};
  return opsComparisonHtml(now,old,p,p,'Kiểm tra','full');
 });
 assert(comparison.includes('20,0 điểm %')&&comparison.includes('Không phát sinh kỳ này')&&comparison.includes('đóng góp lớn nhất'),'nonzero group comparison');
 await page.evaluate(()=>showTab('operations'));
 assert(await page.locator('#operations_panel').isVisible(),'tab visible');
 assert(await page.locator('#opsPreview').isHidden(),'no auto generation');
 assert(await page.locator('#opsDownload').isDisabled(),'no premature download');
 assert(await page.locator('#opsCustomPeriods').isHidden(),'custom dates hidden for preset');
 assert((await page.locator('#opsPeriodSummary').textContent()).includes('Kỳ trước:'),'period summary before generation');
 await page.locator('#opsComparison').selectOption('custom');
 for(const [id,value] of [['opsCurrentStart','2026-10-07'],['opsCurrentEnd','2026-10-12'],['opsPreviousStart','2026-10-01'],['opsPreviousEnd','2026-10-06']])await page.locator('#'+id).fill(value);
 await page.locator('#opsPreviousEnd').dispatchEvent('change');
 assert(await page.locator('#opsCustomPeriods').isVisible(),'four custom dates visible');
 const sizes=await page.locator('#operations_panel .ops-controls input,#operations_panel .ops-controls select,#operations_panel .ops-controls button').evaluateAll(els=>els.map(el=>({id:el.id,height:el.getBoundingClientRect().height})));
 assert(sizes.every(x=>x.height===40),'controls must all be 40px: '+JSON.stringify(sizes));
 const custom=await page.evaluate(()=>opsComparisonPlan(dashState.cubeParams));
 assert(custom.current.startDate==='2026-10-07'&&custom.previous.endDate==='2026-10-06','both custom periods applied');
 await page.setViewportSize({width:540,height:900});
 assert(await page.locator('#operations_panel').evaluate(el=>el.scrollWidth<=el.clientWidth),'mobile form must not overflow');
 await page.setViewportSize({width:1440,height:1000});
 await page.evaluate(()=>window.mptApplyAppearance('dark'));

 let downloads=0;page.on('download',()=>downloads++);
 await page.locator('#opsGenerate').click();
 await page.waitForFunction(()=>!opsReportBusy&&!!opsReportSnapshot,null,{timeout:60000});
 assert(downloads===0,'generation must not download');
 assert(await page.locator('#opsPreview').isVisible(),'preview shown');
 await page.screenshot({path:'.cache/operations-preview.png',fullPage:false});
 const snapshot=await page.evaluate(()=>opsReportSnapshot.html);
 assert(snapshot.includes('Chưa có đủ lịch sử khóa / mở lại CID.'),'unavailable CID history is explicit, never silently hidden');
 assert(snapshot.includes('Đánh giá biến động giữa hai kỳ')&&snapshot.includes('comparison-chart'),'comparison rendered');
 const charts=await page.frameLocator('#opsPreview').locator('.comparison-chart').count();
 assert(charts>=8,'paired columns, paired rates, delta rates, trends and contribution SVG charts');
 assert(snapshot.includes('thanh ngang đôi')&&snapshot.includes('Mức thay đổi tỷ lệ (điểm phần trăm)'),'new rate charts present');
 assert(!snapshot.includes('NaN')&&!snapshot.includes('Infinity'),'finite SVG and table numbers');
 // Chân dung từng ngày: mỗi ngày có dữ liệu một mục riêng, liên kết ngày trỏ đúng mục, tổng theo giờ khớp tổng ngày.
 const daily=await page.evaluate(()=>{
  const doc=new DOMParser().parseFromString(opsReportSnapshot.html,'text/html');
  const sections=[...doc.querySelectorAll('section[id^="sec-day-"]')];
  const int=t=>Number(String(t).replace(/[^0-9]/g,''));
  return {part:[...doc.querySelectorAll('.part')].some(h=>h.textContent.includes('Chân dung vận hành từng ngày')),
   days:sections.length,
   links:[...doc.querySelectorAll('.day-nav a')].map(a=>!!doc.querySelector(a.getAttribute('href'))),
   sums:sections.map(s=>{const total=int(s.querySelector('.kpis strong').textContent);
    const h3=[...s.querySelectorAll('h3')].find(h=>h.textContent==='Theo giờ');
    const rows=[...h3.nextElementSibling.querySelectorAll('tbody tr')].map(tr=>int(tr.children[1].textContent));
    return [total,rows.reduce((a,b)=>a+b,0),s.querySelectorAll('.kpis div').length,s.querySelectorAll('.chart svg').length];})};
 });
 assert(daily.part&&daily.days>=2,'daily portrait part with one section per day');
 assert(daily.links.length===daily.days&&daily.links.every(Boolean),'day links resolve');
 assert(daily.sums.every(([total,hours,kpis,charts])=>total>0&&total===hours&&kpis===8&&charts>=1),'hourly rows add up to the day total: '+JSON.stringify(daily.sums));
 await page.frameLocator('#opsPreview').locator('section[id^="sec-day-"]').first().screenshot({path:'.cache/operations-daily.png'});
 assert((await page.frameLocator('#opsPreview').locator('.comparison-chart svg').count())===charts,'all charts use standalone SVG');
 assert(snapshot.includes('2026-10-01')&&snapshot.includes('2026-10-07'),'actual aligned dates in data tables');
 await page.frameLocator('#opsPreview').locator('h2').filter({hasText:'Đánh giá biến động'}).scrollIntoViewIfNeeded();
 await page.screenshot({path:'.cache/operations-charts-dark.png'});
 await page.frameLocator('#opsPreview').locator('.comparison-chart').first().screenshot({path:'.cache/operations-chart-detail.png'});
 await page.frameLocator('#opsPreview').locator('.comparison-chart').filter({has:page.frameLocator('#opsPreview').locator('figcaption').filter({hasText:'thanh ngang đôi'})}).screenshot({path:'.cache/operations-rates-dark.png'});
 const edge=await page.evaluate(()=>{
   const now=structuredClone(dashState.cube),old=structuredClone(dashState.cube);
   now.overview.connectRate=old.overview.connectRate=100;
   now.report={byDay:[{key:'2026-10-01',total:100,connectRate:100}]};old.report=structuredClone(now.report);
   const p={startDate:'2026-10-01',endDate:'2026-10-02'};
   const dom=new DOMParser().parseFromString(opsComparisonCharts(now,old,p,p),'text/html');
   return [...dom.querySelectorAll('.comparison-chart')].filter(f=>f.querySelector('figcaption').textContent.includes('Xu hướng')).map(f=>[...f.querySelectorAll('.trend-end-label')].map(el=>Number(el.getAttribute('y'))));
 });
 assert(edge.every(ys=>ys.length===2&&Math.abs(ys[0]-ys[1])>=20),'equal trend endpoints have distinct labels');
 const colors=await page.evaluate(()=>{
   const out={};for(const mode of ['light','dark']){window.mptApplyAppearance(mode);const css=getComputedStyle(document.documentElement);out[mode]=['--comparison-previous','--comparison-current','--surface'].map(k=>css.getPropertyValue(k).trim());}return out;
 });
 assert(colors.light[0]!==colors.dark[0]&&colors.light[1]!==colors.dark[1],'comparison palette adapts to appearance');


 await page.locator('#opsComparison').selectOption('month');
 assert(await page.evaluate(()=>opsReportSnapshot.html)===snapshot,'selection does not mutate reviewed report');
 const downloadPromise=page.waitForEvent('download');await page.locator('#opsDownload').click();
 const download=await downloadPromise;
 const fs=await import('node:fs/promises');assert(await fs.readFile(await download.path(),'utf8')===snapshot,'export equals preview');
 await page.evaluate(()=>setCustomerView(true));
 assert(await page.locator('#opsPreview').isHidden()&&await page.locator('#opsDownload').isDisabled(),'audience invalidates snapshot');
 assert(errors.length===0,errors.join('\n'));
 console.log('PASS operations: custom periods, 40px controls, mobile layout, comparison SVG charts, preview/export equality, audience reset');
}finally{await browser.close();server.close();}
