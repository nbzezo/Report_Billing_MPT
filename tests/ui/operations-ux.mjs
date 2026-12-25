// Kiểm UI/UX báo cáo vận hành: trạng thái lỗi, in, bản cố định, responsive và accessibility.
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
 const page=await browser.newPage({viewport:{width:1440,height:1000}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`);
 await page.waitForFunction(()=>dashState.cube?.overview?.totalCalls>0,null,{timeout:45000});
 await page.waitForFunction(()=>!document.querySelector('#reportLoading.show'));
 await page.evaluate(()=>showTab('operations'));
 await page.locator('#opsComparison').selectOption('custom');
 await page.locator('#opsGenerate').click();
 await page.waitForFunction(()=>!opsReportBusy);
 assert(await page.locator('#opsFormError').isVisible(),'invalid dates have persistent error');
 assert(await page.locator('#opsFormError').evaluate(el=>el===document.activeElement),'failed submit focuses error');
 assert(await page.locator('#opsPreviousStart').getAttribute('aria-invalid')==='true','missing field marked');
 for(const [id,value] of [['opsCurrentStart','2026-10-07'],['opsCurrentEnd','2026-10-12'],['opsPreviousStart','2026-10-01'],['opsPreviousEnd','2026-10-06']])await page.locator('#'+id).fill(value);
 await page.locator('#opsPreviousEnd').dispatchEvent('change');
 const audit=[];
 for(const theme of ['light','dark']){
  await page.evaluate(theme=>window.mptApplyAppearance(theme),theme);
  await page.locator('#opsGenerate').click();
  await page.waitForFunction(()=>!opsReportBusy&&!!opsReportSnapshot,null,{timeout:60000});
  const frame=page.frames().find(f=>f.parentFrame());
  await frame.locator('.report-toc').waitFor();
  assert(await frame.locator('.toolbar').isHidden(),'blocked iframe print control hidden');
  await frame.evaluate(()=>{window.print=()=>{document.body.dataset.printRequested='yes';};});
  await page.locator('#opsPrint').click();
  assert(await frame.locator('body').getAttribute('data-print-requested')==='yes','outer print action reaches preview');
  await page.addScriptTag({path:'tests/ui/vendor/axe.min.js'});
  for(const width of [1440,1024,768,600,390,320]){
   console.log('Auditing',theme,width);
   await page.setViewportSize({width,height:1000});
   const outer=await page.evaluate(()=>({w:innerWidth,scroll:document.documentElement.scrollWidth,panel:document.getElementById('operations_panel').scrollWidth,client:document.getElementById('operations_panel').clientWidth}));
   assert(outer.scroll<=outer.w+1&&outer.panel<=outer.client+1,'outer overflow '+JSON.stringify({theme,width,outer}));
   const inner=await frame.evaluate(()=>({w:innerWidth,scroll:document.documentElement.scrollWidth}));
   assert(inner.scroll<=inner.w+1,'preview overflow '+JSON.stringify({theme,width,inner}));
   if(width===1440||width===390)await page.screenshot({path:`.cache/ops-ux-${theme}-${width}.png`});
   const findings=await page.evaluate(async()=>{const r=await axe.run({include:[['#operations_panel']],exclude:[['#opsPreview']]},{iframes:false,runOnly:{type:'tag',values:['wcag2a','wcag2aa']}});return r.violations.map(v=>({id:v.id,nodes:v.nodes.map(n=>n.target)}));});
   console.log('Form axe complete',findings);
   const report=await frame.evaluate(()=>{
     const errors=[];
     if(!document.documentElement.lang)errors.push({id:'missing-language'});
     if([...document.querySelectorAll('svg[role="img"]')].some(el=>!el.getAttribute('aria-label')))errors.push({id:'unlabelled-svg'});
     if([...document.querySelectorAll('.report-toc a')].some(el=>!document.querySelector(el.getAttribute('href'))))errors.push({id:'broken-toc'});
     const rgb=s=>s.match(/[\d.]+/g).slice(0,3).map(Number).map(c=>{c/=255;return c<=.04045?c/12.92:((c+.055)/1.055)**2.4;});
     for(const el of document.querySelectorAll('.part,.report-toc')){
       const css=getComputedStyle(el),fg=rgb(css.color),bg=rgb(css.backgroundColor);
       const lum=c=>c[0]*.2126+c[1]*.7152+c[2]*.0722;
       const ratio=(Math.max(lum(fg),lum(bg))+.05)/(Math.min(lum(fg),lum(bg))+.05);
       if(ratio<4.5)errors.push({id:'heading-contrast',ratio});
     }
     return errors;
   });
   console.log('Report axe complete',report);
   audit.push({theme,width,findings,report});
   if(width===1440||width===390)await page.screenshot({path:`.cache/ops-ux-${theme}-${width}.png`});
  }
 }
 await page.setViewportSize({width:1440,height:1000});
 await page.locator('#opsComparison').selectOption('month');
 assert((await page.locator('#opsReviewStatus').textContent()).includes('Lựa chọn đã thay đổi'),'draft explicitly distinguished');
 await page.evaluate(()=>{window.savedCubeFn=computeCubeFor;computeCubeFor=async()=>{throw new Error('Lỗi thử nghiệm');};});
 await page.locator('#opsGenerate').click();
 await page.waitForFunction(()=>!opsReportBusy);
 assert(await page.locator('#opsFormError').isVisible(),'server failure visible');
 assert(await page.locator('#opsDownload').isEnabled()&&await page.locator('#opsPrint').isEnabled(),'prior successful snapshot remains usable');
 await page.evaluate(()=>{computeCubeFor=window.savedCubeFn;});
 assert(errors.length===0,errors.join('\n'));
 const fs=await import('node:fs/promises');await fs.writeFile('.cache/ops-ux-audit.json',JSON.stringify(audit,null,2));
 console.log(JSON.stringify(audit));
 assert(audit.every(x=>!x.findings.length&&!x.report.length),'axe violations, see .cache/ops-ux-audit.json');
 console.log('PASS operations UX: errors, print action, retained snapshot, 2 themes × 6 viewports, form axe, report labels/anchors/heading contrast');
}finally{await browser.close();server.close();}
