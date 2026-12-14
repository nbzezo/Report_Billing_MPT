import path from 'node:path';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {server} from './mock-server.mjs';
const require=createRequire(import.meta.url);
const modules=process.env.CODEX_NODE_MODULES || path.join(process.env.USERPROFILE,'.cache','codex-runtimes','codex-primary-runtime','dependencies','node','node_modules');
const {chromium}=(()=>{try{return require('playwright');}catch{return createRequire(path.join(modules,'entry.js'))('playwright');}})();
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}});
 const errors=[]; page.on('pageerror',e=>errors.push(e.message));
 const url=`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`;
 await page.goto(url);
 await page.waitForFunction(()=>dashState?.filtered?.length===8000,null,{timeout:45000});
 await page.getByRole('button',{name:'Cài đặt',exact:true}).click();
 await page.locator('[data-settings-target="settingsCidPrefixes"]').click();
 assert.equal(await page.locator('#cidPrefixGroupsBody tr').count(),9);
 const vina=page.locator('#cidPrefixGroupsBody tr').filter({has:page.locator('input[value="vbn_vina"]')});
 await vina.locator('[data-cid-group-name]').fill('Vina CID');
 await vina.locator('[data-cid-group-prefixes]').fill('091, 094');
 await page.locator('#cidPrefixGroupSave').click();
 assert.match(await page.locator('#cidPrefixGroupStatus').innerText(),/Đã lưu/);
 await page.evaluate(()=>{
  const day='2026-12-01';
  cidState.events=[
   {cid:'0911234567',routing:'A',telco:'VT',kind:'block',ts:day+' 08:00:00'},
   {cid:'0941234567',routing:'A',telco:'VT',kind:'block',ts:day+' 09:00:00'},
   {cid:'0901234567',routing:'A',telco:'MB',kind:'block',ts:day+' 10:00:00'}];
  cidState.loaded=true;cidState.loading=false;cidState.error='';cidState.meta={days:[day],period:{from:day,to:day}};
  cidState.timeline=buildCidTimeline(cidState.events,cidWindowBounds());
  cidState.key=cidPeriodKey();cidState.attemptKey=cidPeriodKey();
  renderCidTab();
 });
 await page.getByRole('button',{name:'Vòng đời CID',exact:true}).click();
 const chart=page.locator('#report_chart_cid_recovery_survival');
 await chart.locator('[data-cid-mode]').selectOption('group');
 await chart.locator('[data-cid-filter="prefix"]').selectOption('Vina CID');
 assert.match(await chart.locator('.cid-recovery-scope').innerText(),/Vina CID.*2 lượt khoá/);
 assert.equal(await page.locator('#panel_cid_coverage [data-cid-filter="prefix"]').inputValue(),'');
 await chart.locator('[data-cid-mode]').selectOption('cid');
 assert.equal(await chart.locator('[data-cid-filter="prefix"]').inputValue(),'');
 await chart.locator('[data-cid-filter="prefix"]').selectOption('091');
 assert.match(await chart.locator('.cid-recovery-scope').innerText(),/091.*1 lượt khoá/);
 await page.getByRole('button',{name:'Cài đặt',exact:true}).click();
 await page.locator('[data-settings-target="settingsCidPrefixes"]').click();
 await page.locator('#cidPrefixGroupsBody [data-cid-group-prefixes]').first().fill('091');
 await page.locator('#cidPrefixGroupSave').click();
 assert.match(await page.locator('#cidPrefixGroupStatus').innerText(),/091.*nhiều lần/);
 assert.ok((await page.evaluate(()=>JSON.parse(localStorage.getItem('mpt.cidPrefixGroups.v1')))).some(g=>g.name==='Vina CID'));
 await page.reload();
 await page.waitForFunction(()=>dashState?.filtered?.length===8000,null,{timeout:45000});
 await page.getByRole('button',{name:'Cài đặt',exact:true}).click();
 await page.locator('[data-settings-target="settingsCidPrefixes"]').click();
 assert.equal(await page.locator('#cidPrefixGroupsBody [data-cid-group-name]').evaluateAll(els=>els.some(e=>e.value==='Vina CID')),true);
 assert.deepEqual(errors,[]);
 console.log('CID group UI: settings/save, duplicate rejection, independent group/CID filters and accurate recovery counts passed.');
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
