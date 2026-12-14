import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../dashboard-core.js');
const html = fs.readFileSync(new URL('../V2_0_Call_Dashboard_MPT.html', import.meta.url), 'utf8');
const controls = {cidBdGateway:{value:''},cidBdPrefix:{value:''},cidBdTelco:{value:''}};
const events = [
  {cid:'84901234567',telco:'VT',kind:'block',routing:'A',ts:'2026-12-01 08:00:00'},
  {cid:'0901234567',telco:'MB',kind:'reactive',routing:'A',ts:'2026-12-01 09:00:00'},
  {cid:'0911234567',telco:'VT',kind:'block',routing:'A',ts:'2026-12-01 10:00:00'},
];
const rows = events.map(e=>({caller_id_number:e.cid,telco:e.telco}));
const base = {events,timeline:core.buildCidTimeline(events),selectedIds:[]};
const context = vm.createContext({...core,document:{getElementById:id=>controls[id]},
  gatewayCidIndex:{'0901234567':{gateway:'G1',telco_status:{viettel:'PAUSE',mobi:'ON'}},'0911234567':{gateway:'G2',telco_status:{viettel:'ON'}}},
  cidPrefixGroups:core.defaultCidPrefixGroups(), cidReportPrefix:(cid,f)=>core.cidPrefixKey(cid,f?.prefixMode,core.defaultCidPrefixGroups()), dashState:{filtered:rows},getCidAccountScope:()=>base,cidWindowBounds:()=>({}),getTelco:r=>r.telco});
vm.runInContext(html.slice(html.indexOf("let cidActiveReport = '';"),html.indexOf('function cidTimeline(){')),context);
const run = expression=>vm.runInContext(expression,context);
context.cidReportPrefix=(cid,f=run('cidReportFilters()'))=>core.cidPrefixKey(cid,f.prefixMode,context.cidPrefixGroups);
run("cidActiveReport = 'panel_cid_breakdown'; let cidCalcCache = {};");
assert.equal(run('getCidScope().events.length'),3);
controls.cidBdGateway.value='G1';
assert.equal(run('getCidScope().events.length'),2);
assert.equal(run('cidReportRows().length'),2);
controls.cidBdTelco.value='VT';
assert.equal(run('getCidScope().events.length'),1);
assert.equal(run('cidReportRows().length'),1);
assert.equal(run('Object.keys(cidReportInventory()["0901234567"].telco_status).length'),1);
controls.cidBdPrefix.value='091';
assert.equal(run('getCidScope().events.length'),0);
assert.equal(run('cidReportRows().length'),0);
Object.values(controls).forEach(c=>c.value='');
assert.equal(run('getCidScope()'),base);
assert.equal(run('cidReportRows()'),rows);
// Two reports retain separate filters, and restoring context prevents a filter leaking to another report.
run("cidCardFilters.set('chart_cid_pressure',{gateway:'G1',prefix:'',telco:'VT'}); cidCardFilters.set('chart_cid_availability',{gateway:'G2',prefix:'',telco:''});");
assert.equal(run("cidWithReport('chart_cid_pressure',()=>getCidScope().events.length)"),1);
assert.equal(run("cidWithReport('chart_cid_availability',()=>getCidScope().events.length)"),1);
assert.equal(run("cidWithReport('chart_cid_pressure',()=>cidReportRows()[0].caller_id_number)"),'84901234567');
assert.equal(run("cidWithReport('chart_cid_availability',()=>cidReportRows()[0].caller_id_number)"),'0911234567');
assert.equal(run('getCidScope().events.length'),3);
run("cidCardFilters.delete('chart_cid_pressure');");
assert.equal(run("cidWithReport('chart_cid_pressure',()=>getCidScope().events.length)"),3);
assert.equal(run("cidWithReport('chart_cid_availability',()=>getCidScope().events.length)"),1);
assert.throws(()=>run("cidWithReport('chart_cid_pressure',()=>{throw new Error('test');})"));
assert.equal(run('cidActiveReport'),'panel_cid_breakdown');
console.log('CID per-report filters: independent events/CDR, inventory, combined filters, reset and context restoration passed.');

// Recovery chart: filtering keeps Block/ReActive pairs and the original observation end.
const recoveryEvents = [
  {cid:'0901234567',routing:'A',telco:'VT',kind:'block',ts:'2026-12-01 08:00:00'},
  {cid:'0901234567',routing:'A',telco:'VT',kind:'reactive',ts:'2026-12-01 10:00:00'},
  {cid:'0901234567',routing:'A',telco:'MB',kind:'block',ts:'2026-12-01 08:00:00'},
  {cid:'0901234567',routing:'A',telco:'MB',kind:'reactive',ts:'2026-12-01 14:00:00'},
  {cid:'0911234567',routing:'B',telco:'VT',kind:'block',ts:'2026-12-01 08:00:00'},
];
const bounds = {windowEnd:Date.parse('2026-12-01T20:00:00')};
base.events = recoveryEvents;
base.timeline = core.buildCidTimeline(recoveryEvents,bounds);
context.cidWindowBounds = ()=>bounds;
run("cidCardFilters.set('chart_cid_recovery_survival',{gateway:'G1',prefix:'090',telco:'VT'});");
const filtered = run("cidWithReport('chart_cid_recovery_survival',()=>getCidScope().timeline)");
assert.equal(filtered.intervals.length,1);
assert.equal(filtered.intervals[0].recovered,true);
assert.equal(filtered.intervals[0].durationMin,120);
assert.equal(filtered.windowEnd,bounds.windowEnd);
const survival = core.computeCidRecoverySurvival(filtered);
assert.deepEqual(survival.series[0].unrecoveredPct,[100,0,0,0,0,0,0,0]);
assert.deepEqual(survival.series.map(s=>s.name),['Tất cả','VT']);
run("cidCardFilters.set('chart_cid_recovery_survival',{gateway:'G2',prefix:'091',telco:'VT'});");
const censored = run("cidWithReport('chart_cid_recovery_survival',()=>getCidScope().timeline)");
assert.equal(censored.intervals[0].recovered,false);
assert.equal(censored.intervals[0].durationMin,720);
assert.ok(core.computeCidRecoverySurvival(censored).series[0].unrecoveredPct.every(v=>v===100));
console.log('CID recovery chart: paired recovery, fixed observation end and unrecovered cases passed.');

// The recovery renderer itself must follow its card filters, including an empty result.
let plotted = null, empty = '';
Object.assign(context,{
  cidState:{loaded:true,timeline:base.timeline},
  resolveReportCard:()=>null,
  cidTimeline:()=>vm.runInContext('getCidScope().timeline',context),
  categoryColor:()=> '#123456',
  Plotly:{react:(id,traces)=>{plotted=traces;empty='';}},
  showNoData:(id,message)=>{empty=message;plotted=null;},
});
vm.runInContext(html.slice(html.indexOf('function plotCidRecoverySurvivalContent(){'),html.indexOf('function renderCidReblockTableContent(){')),context);
run("cidCardFilters.set('chart_cid_recovery_survival',{gateway:'G1',prefix:'090',telco:'VT'}); plotCidRecoverySurvivalContent();");
assert.deepEqual(Array.from(plotted,s=>s.name),['VT']);
assert.deepEqual(Array.from(plotted[0].y),[100,0,0,0,0,0,0,0]);
run("cidCardFilters.set('chart_cid_recovery_survival',{gateway:'G2',prefix:'090',telco:'VT'}); plotCidRecoverySurvivalContent();");
assert.equal(plotted,null);
assert.ok(empty.includes('Không có lượt khoá phù hợp'));
run("cidCardFilters.delete('chart_cid_recovery_survival'); plotCidRecoverySurvivalContent();");
assert.equal(plotted.length,3);
assert.equal(plotted[0].name,'Tổng hợp');
console.log('CID recovery renderer: selected scope changes curves; incompatible filters show empty; reset restores aggregate.');

// Advice reads the full aggregate even while only one preview row is present.
Object.assign(context,{serverBackedReport:true,loadedRowTotal:6000});
vm.runInContext(html.slice(html.indexOf('function cidAdviceRecords(cube){'),html.indexOf('const cidPeriodCubes =')),context);
context.fullCube={cidDailyCalls:[{day:'2026-12-01',cid:'0901234567',gateway:'G1',telco:'VT',calls:4000},{day:'2026-12-01',cid:'0931234567',gateway:'G1',telco:'VT',calls:2000},{day:'2026-12-01',cid:'0911234567',gateway:'G2',telco:'MB',calls:9000}]};
run("cidCardFilters.set('panel_cid_waste',{gateway:'',prefix:'vbn_mobi',telco:'VT',prefixMode:'group'});");
const groupedCalls=run("cidWithReport('panel_cid_waste',()=>cidAdviceCalls(fullCube))");
assert.equal(groupedCalls.prefix.length,1);
assert.equal(groupedCalls.prefix[0].key,'vbn_mobi');
assert.equal(groupedCalls.prefix[0].calls,6000);
assert.equal(groupedCalls.gateway[0].calls,6000);
assert.throws(()=>run("cidWithReport('panel_cid_waste',()=>cidAdviceCalls({}))"),/thống kê CID đầy đủ/);
console.log('CID group advice: full aggregate retains 6000 calls and refuses sampled denominators.');
