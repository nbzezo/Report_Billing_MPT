// Báo cáo vận hành 2: bốn phần, chọn ngày, so sánh hai kỳ, tìm mục, tệp xuất, in, độ tương phản.
import path from 'node:path';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { server } from './mock-server.mjs';

const require = createRequire(import.meta.url);
const base = process.env.CODEX_NODE_MODULES || path.join(process.env.USERPROFILE || '', '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules');
const { chromium } = (() => { try { return require('playwright'); } catch { return createRequire(path.join(base, 'entry.js'))('playwright'); } })();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless:true, executablePath:process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' });
const assert=(ok,message)=>{if(!ok)throw new Error(message);};
const TABS=['Toàn kỳ','Từng ngày','So sánh cùng kỳ','Phân tích chi tiết'];
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`);
 await page.waitForFunction(()=>dashState.cube?.overview?.totalCalls>0,null,{timeout:45000});
 await page.waitForFunction(()=>!document.querySelector('#reportLoading.show'));
 const order=await page.locator('#tabsBar .tab-btn').evaluateAll(els=>els.map(el=>el.dataset.tab));
 assert(order[order.indexOf('operations')+1]==='operations2','menu item sits right below the current report');
 await page.locator('.tab-btn[data-tab="operations2"]').click();
 assert(await page.locator('#operations_panel').isVisible()&&await page.locator('#opsHeading').textContent()==='Báo cáo vận hành 2','own page heading');

 const generate=async()=>{await page.locator('#opsGenerate').click();await page.waitForFunction(()=>!opsReportBusy&&!!opsReportSnapshot,null,{timeout:60000});
  assert(await page.locator('#ops2Preview').isVisible()&&await page.locator('#opsPreview').isHidden(),'stays on report 2 after generation');
  const frame=await (await page.locator('#ops2Preview').elementHandle()).contentFrame();await frame.locator('.r2-tabs').waitFor();await page.waitForTimeout(200);return frame;};
 const open=(frame,name)=>frame.locator('.r2-tabs label').filter({hasText:name}).click();

 // Kỳ mặc định 12 ngày, kỳ trước không có dữ liệu: nói rõ, không bịa mức tăng.
 let frame=await generate();
 await open(frame,TABS[2]);
 assert((await frame.locator('.r2-view-compare .r2-lead').textContent()).includes('Chưa so sánh được'),'missing previous period is explicit');
 assert(!(await frame.locator('.r2-view-period').textContent()).includes('so với kỳ trước'),'no fake growth without previous data');

 // Số liệu khớp dữ liệu nguồn.
 const check=await page.evaluate(()=>{
  const doc=new DOMParser().parseFromString(opsReportSnapshot.html2,'text/html'), int=t=>Number(String(t).replace(/[^0-9]/g,'')), rep=dashState.cube.overview;
  const heat=doc.querySelector('.r2-view-period .r2-pane-calls table'), rows=[...heat.querySelectorAll('tbody tr')];
  return {total:rep.totalCalls,foot:int(heat.querySelector('tfoot td').textContent),sums:rows.map(tr=>[int(tr.children[1].textContent),[...tr.children].slice(5).reduce((a,c)=>a+int(c.textContent),0)]),
   days:doc.querySelectorAll('.r2-day').length,picks:doc.querySelectorAll('.r2-days label').length,links:rows.length,
   ids:[...doc.querySelectorAll('[id]')].map(e=>e.id),items:doc.querySelectorAll('.r2-item').length,bad:/NaN|Infinity|undefined|\[object/.test(doc.body.textContent),old:opsReportSnapshot.html.includes('class="part"')};});
 assert(check.foot===check.total&&check.sums.every(([a,b])=>a>0&&a===b),'heat rows add up: '+JSON.stringify(check.sums));
 assert(check.days===check.picks&&check.days===check.links&&check.days>=2,'one portrait per day');
 assert(new Set(check.ids).size===check.ids.length,'unique ids');
 assert(check.items>=20&&!check.bad&&check.old,'detail sections kept, finite numbers, old report still built');

 // Bấm ngày ở bảng mở đúng ngày; chọn ngày bằng bàn phím.
 await open(frame,TABS[0]);
 await frame.locator('.r2-pane-rate .r2-day-link').nth(1).click();
 const shown=()=>frame.evaluate(()=>[...document.querySelectorAll('.r2-day')].map((el,i)=>getComputedStyle(el).display==='none'?-1:i).filter(i=>i>=0));
 assert(await frame.locator('.r2-view-day').isVisible()&&String(await shown())==='1','day link opens that day only');
 await frame.locator('#r2-d-1').focus();await page.keyboard.press('ArrowRight');
 assert(String(await shown())==='2','arrow key moves to next day');
 // Chỉ số tô màu và tìm mục.
 await open(frame,TABS[0]);
 await frame.locator('.r2-view-period .r2-seg label').filter({hasText:'CID bị khóa'}).click();
 assert(await frame.locator('.r2-view-period .r2-pane-cid').isVisible()&&await frame.locator('.r2-view-period .r2-pane-rate').isHidden(),'heat mode switches');
 await open(frame,TABS[3]);
 await frame.locator('#r2-search').fill('nhà mạng');
 const hits=await frame.locator('.r2-item:visible').count();assert(hits>0&&hits<check.items,'search filters details');
 await frame.locator('#r2-search').fill('zzzz');assert(await frame.locator('#r2-nohit').isVisible(),'no-hit message');
 await frame.locator('#r2-search').fill('');

 // Hai kỳ có dữ liệu.
 await page.locator('#opsComparison').selectOption('custom');
 for(const [id,value] of [['opsCurrentStart','2026-10-07'],['opsCurrentEnd','2026-10-12'],['opsPreviousStart','2026-10-01'],['opsPreviousEnd','2026-10-06']])await page.locator('#'+id).fill(value);
 await page.locator('#opsPreviousEnd').dispatchEvent('change');
 const audit=[];
 for(const theme of ['light','dark']){
  await page.setViewportSize({width:1440,height:1000});
  await page.evaluate(t=>window.mptApplyAppearance(t),theme);
  frame=await generate();
  // axe cần chạy mã trong trang nên kiểm trên bản mở độc lập; khung xem lại chặn mã.
  const solo=await browser.newPage();await solo.setContent(await page.evaluate(()=>opsReportSnapshot.html2));await solo.addScriptTag({path:'tests/ui/vendor/axe.min.js'});
  for(const width of [1440,390]){
   await page.setViewportSize({width,height:1000});
   for(const [i,name] of TABS.entries()){
    await open(frame,name);
    const inner=await frame.evaluate(()=>({w:innerWidth,scroll:document.documentElement.scrollWidth}));
    assert(inner.scroll<=inner.w+1,'overflow '+JSON.stringify({theme,width,name,inner}));
    await solo.setViewportSize({width,height:1000});await open(solo,name);
    const found=await solo.evaluate(async()=>(await axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa']}})).violations.map(v=>({id:v.id,nodes:v.nodes.slice(0,4).map(n=>n.target+' '+(n.any[0]?.message||''))})));
    if(found.length)audit.push({theme,width,name,found});
    await page.screenshot({path:`.cache/ops2-${theme}-${width}-${i}.png`});
    await solo.screenshot({path:`.cache/ops2-full-${theme}-${width}-${i}.png`,fullPage:true});
   }
  }
  await solo.close();
 }
 await page.setViewportSize({width:1440,height:1000});
 await open(frame,TABS[2]);
 for(const [label,key] of [['Nhà mạng','tel'],['Khung giờ','hour'],['Chiều gọi','dir']]){await frame.locator('.r2-view-compare .r2-seg label').filter({hasText:label}).click();assert(await frame.locator('.r2-pane-'+key).isVisible(),'group '+label);}
 const cmp=await page.evaluate(()=>{const doc=new DOMParser().parseFromString(opsReportSnapshot.html2,'text/html'),int=t=>Number(String(t).replace(/[^0-9]/g,''));
  const row=doc.querySelector('.r2-view-compare tbody tr').children,days=[...doc.querySelectorAll('.r2-days label')].length;
  const acc=[...doc.querySelectorAll('.r2-pane-acc tbody tr')].map(tr=>[int(tr.children[1].textContent),int(tr.children[2].textContent)]);
  return {old:int(row[1].textContent),now:int(row[2].textContent),acc:acc.reduce((a,b)=>[a[0]+b[0],a[1]+b[1]],[0,0]),days,pairs:doc.querySelectorAll('.r2-pane-rate .r2-pairs')[0].children.length};});
 assert(cmp.old===cmp.acc[0]&&cmp.now===cmp.acc[1]&&cmp.days===6&&cmp.pairs===6,'comparison totals match groups: '+JSON.stringify(cmp));

 // Xuất tệp: mở độc lập vẫn dùng được; bản in trải đủ mọi phần và mọi ngày.
 const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#opsDownload').click()]);
 assert(download.suggestedFilename().startsWith('Bao_cao_van_hanh_2_'),'own file name');
 await fs.copyFile(await download.path(),'.cache/ops2-export.html');
 const alone=await browser.newPage({viewport:{width:1280,height:900}});alone.on('pageerror',e=>errors.push('export: '+e.message));
 await alone.goto('file:///'+path.resolve('.cache/ops2-export.html').replace(/\\/g,'/'));
 await alone.locator('.r2-pane-rate .r2-day-link').first().click();
 assert(await alone.locator('.r2-day-0').isVisible(),'exported file is interactive');
 await alone.pdf({path:'.cache/ops2.pdf',format:'A4',printBackground:true});
 await alone.emulateMedia({media:'print'});
 const printed=await alone.evaluate(()=>({days:[...document.querySelectorAll('.r2-day')].every(e=>e.offsetHeight>0),views:[...document.querySelectorAll('.r2-view')].every(e=>e.offsetHeight>0),tabs:getComputedStyle(document.querySelector('.r2-tabs')).display}));
 assert(printed.days&&printed.views&&printed.tabs==='none','print expands everything '+JSON.stringify(printed));

 // Chuyển về báo cáo cũ dùng lại cùng lần tạo; chế độ khách hàng xóa cả hai.
 await page.locator('.tab-btn[data-tab="operations"]').click();
 assert(await page.locator('#opsPreview').isVisible()&&await page.locator('#ops2Preview').isHidden(),'old report shown from the same run');
 await page.locator('.tab-btn[data-tab="operations2"]').click();
 await page.evaluate(()=>setCustomerView(true));
 assert(await page.locator('#ops2Preview').isHidden()&&await page.locator('#opsDownload').isDisabled(),'audience change clears report 2');
 await generate();
 assert(!(await page.evaluate(()=>opsReportSnapshot.html2)).includes('Gateway'),'customer copy hides Gateway');
 assert(errors.length===0,errors.join('\n'));
 assert(!audit.length,'axe: '+JSON.stringify(audit,null,1));
 console.log('PASS operations report 2');
}finally{await browser.close();server.close();}
