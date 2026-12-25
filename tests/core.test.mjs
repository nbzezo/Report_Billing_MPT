// Chạy:  node --test tests/
// Kiểm tra dashboard-core.js (logic thuần dùng chung trang + worker).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const core = require(path.join(ROOT, 'dashboard-core.js'));

test('Caller chuẩn hóa 84/+84 trước khi phân loại, độc lập số đích', () => {
  const cases = [
    ['02479923672', '_024'], ['02871012345', '_028'],
    ['0592123345', '_059'], ['0991234567', '_099'],
    ['0581234567', '_058'], ['0921234567', '_092'],
    ['0981234567', 'vbn_vt'], ['0841234567', 'vbn_vina'], ['0901234567', 'vbn_mobi']
  ];
  for (const [national, prefix] of cases) {
    for (const caller of [national, '84' + national.slice(1), '+84' + national.slice(1)]) {
      assert.equal(core.normalizeCidNational(caller), national, caller);
      assert.equal(core.mapPrefix(caller), prefix, caller);
      const row = core.enrichData([core.normalizeCallRecord({ Caller: caller, Destination: '0912345678', Telco: 'Viettel' })])[0];
      assert.equal(row.prefix, prefix, caller);
      assert.equal(row.destination_number, '0912345678');
      assert.equal(row.telco, 'Viettel');
    }
  }
  assert.equal(core.normalizeCidNational('+84592123345'), '0592123345');
  assert.equal(core.normalizeCidNational('84592123345'), '0592123345');
  for (const caller of ['', null, undefined, '+84']) assert.equal(core.mapPrefix(caller), 'Other');
});

test('UI_LABELS bao phủ mọi trạng thái cuộc gọi', () => {
  assert.equal(Object.isFrozen(core.UI_LABELS), true);
  for (const value of ['Connected', 'No Answer', 'Cancelled', 'Fail', 'CID_Blocked', 'Non-System Failure', 'Unknown']) {
    assert.ok(core.statusLabel(value).trim(), value);
  }
  assert.equal(core.statusLabel('No Answer'), 'Không nghe');
  assert.equal(core.statusLabel('CID_Blocked'), 'CID bị khóa');
  assert.equal(core.statusLabel('Unknown'), 'Không rõ');
});

test('UIFormat thống nhất số, thời lượng, tiền và ngày theo vi-VN', () => {
  const f = core.UIFormat;
  assert.equal(f.int(8000), '8.000');
  assert.equal(f.dec(200.64), '200,6');
  assert.equal(f.pct(46.51), '46,5%');
  assert.equal(f.pctFromRatio(.4651), '46,5%');
  assert.equal(f.pp(-.8), '−0,8 điểm');
  assert.equal(f.seconds(45), '45 giây');
  assert.equal(f.seconds(200), '3 phút 20 giây');
  assert.equal(f.seconds(7500), '2 giờ 05 phút');
  assert.equal(f.minutesLong(12424), '12.424 phút (≈ 207 giờ)');
  assert.equal(f.vnd(1250000), '1.250.000 đ');
  assert.equal(f.compact(12400), '12,4 N');
  assert.equal(f.compact(1200000), '1,2 Tr');
  assert.equal(f.date('2026-10-01'), '01/10/2026');
  assert.equal(f.dateShort('2026-10-01'), '01/10');
  assert.equal(f.dateTime('2026-10-01 13:05:00'), '01/10/2026 13:05');
  for (const method of ['int', 'dec', 'pct', 'pctFromRatio', 'pp', 'seconds', 'minutes', 'minutesLong', 'vnd', 'compact']) {
    assert.equal(f[method](null), '—', method);
    assert.equal(f[method](NaN), '—', method);
  }
  assert.equal(f.date('2026-02-30'), '—');
  assert.equal(f.int(-12000000), '−12.000.000'.replace('−', '-'));
});

test('classifyCall theo thứ tự ưu tiên nghiệp vụ', () => {
  assert.equal(core.classifyCall({ hangup_cause: 'UNALLOCATED_NUMBER', billsec: 0 }), 'Non-System Failure');
  assert.equal(core.classifyCall({ hangup_cause: 'INVALID_NUMBER_FORMAT', billsec: 0 }), 'Non-System Failure');
  assert.equal(core.classifyCall({ hangup_cause: 'CALL_REJECTED', billsec: 0 }), 'CID_Blocked');
  assert.equal(core.classifyCall({ hangup_cause: 'NO_ROUTE_DESTINATION', billsec: 5 }), 'Connected'); // có billsec là nghe máy, xét trước mã lỗi
  assert.equal(core.classifyCall({ hangup_cause: 'CALL_REJECTED', billsec: 5 }), 'Connected');
  assert.equal(core.classifyCall({ hangup_cause: 'NO_ROUTE_DESTINATION', billsec: 0 }), 'Fail');
  assert.equal(core.classifyCall({ hangup_cause: 'NORMAL_CLEARING', billsec: 30 }), 'Connected');
  assert.equal(core.classifyCall({ hangup_cause: 'ORIGINATOR_CANCEL', billsec: 0, duration: 0 }), 'Cancelled');
  assert.equal(core.classifyCall({ hangup_cause: 'USER_BUSY', billsec: 0, duration: 0 }), 'No Answer');
  assert.equal(core.classifyCall({ hangup_cause: 'NORMAL_CLEARING', billsec: 0, duration: 4 }), 'No Answer');
  assert.equal(core.classifyCall({ hangup_cause: 'NORMAL_CLEARING', billsec: 0, duration: 0 }), 'Fail');
});

test('Non-System Failure và CID_Blocked tách khỏi Fail nhưng vẫn nằm trong tổng cuộc', () => {
  const overview = core.aggregateOverview([
    { hangup_cause:'UNALLOCATED_NUMBER', duration:0, billsec:0 },
    { hangup_cause:'INVALID_NUMBER_FORMAT', duration:0, billsec:0 },
    { hangup_cause:'CALL_REJECTED', duration:0, billsec:0 },
    { hangup_cause:'NO_ROUTE_DESTINATION', duration:0, billsec:0 },
    { hangup_cause:'NORMAL_CLEARING', duration:10, billsec:5 }
  ]);
  assert.equal(overview.totalCalls, 5);
  assert.equal(overview.counts['Non-System Failure'], 2);
  assert.equal(overview.counts.CID_Blocked, 1);
  assert.equal(overview.counts.Fail, 1);
  assert.equal(overview.pct.NonSystemFailure, 40);
  assert.equal(overview.pct.CIDBlocked, 20);
  assert.equal(overview.pct.Fail, 20);
});

test('chuỗi ASR theo Account giữ ID ổn định khi gán màu biểu đồ', () => {
  const rows = [
    { date:'2026-10-12', account_id:'351', account_name:'VCLASS BOT', connType:'Connected' },
    { date:'2026-10-12', account_id:'548', account_name:'Sales', connType:'No Answer' }
  ];
  const series = core.computeAnswerRateByAccountPerDay(rows).series;
  assert.deepEqual(series.map(({acc,name})=>({acc,name})), [
    {acc:'351',name:'VCLASS BOT'}, {acc:'548',name:'Sales'}
  ]);
});

test('normalizeCallRecord — mẫu cũ snake_case', () => {
  const rec = core.normalizeCallRecord({
    account_id: '548', caller_id_number: '0916', destination_number: '84288',
    direction: 'Inbound', start_stamp: '2026-09-03 06:21:01', answer_stamp: '1970-01-01 08:00:00',
    end_stamp: '2026-09-03 06:21:41', duration: 40, billsec: 12,
    hangup_cause: 'NORMAL_CLEARING', uuid: 'u-1', telco: 'VIETTEL', calltype: 'External'
  });
  assert.equal(rec.start_stamp, '2026-09-03 06:21:01');
  assert.equal(rec.billsec, 12);
  assert.equal(rec.telco, 'Viettel');
  assert.equal(rec.uuid, 'u-1');
});

test('normalizeCallRecord — mẫu mới Title Case + M/D/YYYY + số có phẩy', () => {
  const rec = core.normalizeCallRecord({
    Account: '548', Caller: '0916', Destination: '84288', 'Call type': 'Outbound',
    'Start time': '9/3/2026 6:21', 'End time': '9/3/2026 6:21', Duration: '95',
    Billsec: '1,234', Telco: 'MOBI', 'Hangup Cause': 'NORMAL_CLEARING'
  });
  assert.equal(rec.direction, 'Outbound');
  assert.equal(rec.billsec, 1234);
  assert.equal(rec.telco, 'MobiFone');
  assert.equal(rec.start_stamp, '2026-09-03 06:21:00');
  // end bị làm tròn tới phút -> tái tạo end = start + duration(95s)
  assert.equal(rec.end_stamp, '2026-09-03 06:22:35');
  assert.ok(String(rec.uuid).startsWith('gen-'), 'thiếu uuid -> sinh khoá ổn định');
});

test('enrichData precompute + accountNameMap truyền vào', () => {
  const [row] = core.enrichData(
    core.normalizeCallRecords([{
      account_id: '351', caller_id_number: '0987654321',
      start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:01:00',
      duration: 60, billsec: 55, hangup_cause: 'NORMAL_CLEARING', uuid: 'u-2'
    }]),
    { '351': 'VCLASS BOT' }
  );
  assert.equal(row.account_name, 'VCLASS BOT');
  assert.equal(row.connType, 'Connected');
  assert.equal(row.date, '2026-09-03');
  assert.equal(row.hour, '08');
  assert.equal(typeof row.start_ts, 'number');
});

test('filterData theo ngày/giờ/account', () => {
  const rows = core.enrichData(core.normalizeCallRecords([
    { account_id: 'A', start_stamp: '2026-09-03 08:30:00', end_stamp: '2026-09-03 08:31:00', duration: 60, billsec: 10, uuid: 'a' },
    { account_id: 'B', start_stamp: '2026-09-03 23:30:00', end_stamp: '2026-09-03 23:31:00', duration: 60, billsec: 10, uuid: 'b' },
    { account_id: 'A', start_stamp: '2026-09-04 08:30:00', end_stamp: '2026-09-04 08:31:00', duration: 60, billsec: 10, uuid: 'c' }
  ]), {});
  assert.equal(core.filterData(rows, '2026-09-03', '2026-09-03', 'all', '00:00', '23:59').length, 2);
  assert.equal(core.filterData(rows, '2026-09-03', '2026-09-03', 'all', '00:00', '12:00').length, 1);
  assert.equal(core.filterData(rows, '2026-09-03', '2026-09-04', ['A'], '00:00', '23:59').length, 2);
  assert.deepEqual(core.filterData(rows, '2026-09-03', '2026-09-04', 'all', '08:00', '09:00').map(r => r.uuid), ['a', 'c']);
});

test('dedupByUUID', () => {
  const r = core.dedupByUUID([{ uuid: 'x' }, { uuid: 'x' }, { uuid: 'y' }, { uuid: '' }]);
  assert.equal(r.kept, 3);
  assert.equal(r.removed, 1);
});

test('minutesPerDay tách phút theo chiều gọi và vẫn giữ đúng tổng ngày', () => {
  const result = core.minutesPerDay([
    { date:'2026-11-01', direction:'Outbound', billsec:60 },
    { date:'2026-11-01', direction:'Internal', billsec:120 },
    { date:'2026-11-02', direction:'External', billsec:30 },
    { date:'2026-11-02', direction:'', billsec:30 }
  ]);
  assert.deepEqual(result.dates, ['2026-11-01','2026-11-02']);
  assert.deepEqual(result.minutes, [3,1]);
  assert.deepEqual(result.series, [
    { key:'Outbound', name:'Gọi ra', minutes:[1,0.5] },
    { key:'Inbound', name:'Gọi vào', minutes:[2,0] },
    { key:'Unknown', name:'Chưa xác định', minutes:[0,0.5] }
  ]);
});

test('buildCube — overview trên dữ liệu mẫu 2 định dạng', () => {
  const raw = core.normalizeCallRecords([
    // mẫu cũ
    { account_id: '351', caller_id_number: '0987654321', destination_number: '0912000001',
      start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:02:00',
      duration: 120, billsec: 90, hangup_cause: 'NORMAL_CLEARING', uuid: 'c1', telco: 'VIETTEL' },
    { account_id: '351', caller_id_number: '0333000000', destination_number: '0912000002',
      start_stamp: '2026-09-03 09:30:00', end_stamp: '2026-09-03 09:30:00',
      duration: 0, billsec: 0, hangup_cause: 'USER_BUSY', uuid: 'c2', telco: 'VIETTEL' },
    // mẫu mới
    { Account: '351', Caller: '0912345678', Destination: '0912000003', 'Call type': 'Outbound',
      'Start time': '9/3/2026 10:15', 'End time': '9/3/2026 10:15', Duration: '45',
      Billsec: '30', 'Hangup Cause': 'NORMAL_CLEARING' },
    // ngoài ngày lọc -> phải bị loại
    { account_id: '351', caller_id_number: '0987000000', start_stamp: '2026-09-04 08:00:00',
      end_stamp: '2026-09-04 08:01:00', duration: 60, billsec: 60, hangup_cause: 'NORMAL_CLEARING', uuid: 'c4' }
  ]);
  const enriched = core.enrichData(raw, { '351': 'VCLASS BOT' });
  const cube = core.buildCube(enriched, {
    startDate: '2026-09-03', endDate: '2026-09-03', account: 'all',
    startTime: '00:00', endTime: '23:59'
  });

  assert.equal(cube.meta.rows, 3, 'lọc bỏ cuộc ngày 04');
  assert.equal(cube.meta.dateMin, '2026-09-03');
  assert.equal(cube.overview.totalCalls, 3);
  assert.deepEqual(cube.overview.counts,
    { Fail: 0, CID_Blocked: 0, 'Non-System Failure': 0, 'No Answer': 1, Cancelled: 0, Connected: 2, Unknown: 0 });
  assert.equal(cube.overview.answerRate, +(2 / 3 * 100).toFixed(2)); // ASR = Connected/(Connected+NoAnswer)
  assert.equal(cube.overview.billsecMetrics.totalBillsec, 120);      // 90 + 0 + 30
  assert.equal(cube.minutesPerDay.dates[0], '2026-09-03');
  assert.equal(cube.minutesPerDay.minutes[0], +(120 / 60).toFixed(2));
  assert.ok(cube.byPrefix && typeof cube.byPrefix === 'object');
  assert.ok(cube.columnHealth && Array.isArray(cube.columnHealth.required));
  assert.ok(cube.timeAnomaly && typeof cube.timeAnomaly.endBeforeStart === 'number');
  assert.equal(cube.operationalAlerts.scope.mode, 'full');
  assert.equal(cube.operationalAlerts.scope.rows, 3);
});

test('cảnh báo Fail, thời lượng và từng hangup_cause so với các ngày trước, bỏ mẫu nhỏ', () => {
  const rows=[];
  const addDay=(date,total,failed,billsec)=>{
    for(let i=0;i<total;i++){
      const fail=i<failed;
      rows.push({date,prefix:'_090',account_id:'A',caller_id_number:'0901234567',destination_number:'0912345678',
        start_stamp:`${date} 12:00:00`,end_stamp:`${date} 12:03:00`,duration:fail?0:billsec,
        billsec:fail?0:billsec,hangup_cause:fail?'NO_ROUTE_DESTINATION':'NORMAL_CLEARING',
        connType:fail?'Fail':'Connected',uuid:`${date}-${i}`});
    }
  };
  addDay('2026-09-01',200,20,100);
  addDay('2026-09-02',200,20,100);
  addDay('2026-09-03',200,20,100);
  addDay('2026-09-04',200,70,180);
  const alerts=core.computeOperationalAlerts(rows).items;
  assert.ok(alerts.some(item=>item.title==='Tỷ lệ Fail tăng bất thường'));
  assert.ok(alerts.some(item=>item.title==='Thời lượng cuộc nghe máy tăng bất thường'));
  assert.ok(alerts.some(item=>item.title==='Hangup cause NO_ROUTE_DESTINATION tăng bất thường'));
  assert.ok(alerts.some(item=>item.title==='Hangup cause NORMAL_CLEARING giảm bất thường'));
  assert.equal(core.computeOperationalAlerts(rows.slice(0,620)).items.some(item=>/^(Tỷ lệ Fail|Thời lượng cuộc nghe máy|Hangup cause)/.test(item.title)),false);
  const stale=rows.map(row=>row.date==='2026-09-04'?row:{...row,date:row.date.replace('2026-09','2026-08')});
  assert.equal(core.computeOperationalAlerts(stale).items.some(item=>/bất thường$/.test(item.title)),false);
});

test('ngày đang chạy chỉ so với cùng giờ của các ngày trước', () => {
  const day=offset=>{ const d=new Date(); d.setDate(d.getDate()+offset); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
  const rows=[];
  const add=(date,hour,total,failed)=>{
    for(let i=0;i<total;i++) rows.push({date,start_stamp:`${date} ${hour}:00:00`,prefix:'_090',
      connType:i<failed?'Fail':'Connected',billsec:i<failed?0:100,
      hangup_cause:i<failed?'NO_ROUTE_DESTINATION':'NORMAL_CLEARING'});
  };
  for(const offset of [-2,-1]){ add(day(offset),'08',150,75); add(day(offset),'18',150,0); }
  add(day(0),'09',100,50);
  assert.equal(core.computeOperationalAlerts(rows).items.some(item=>item.title==='Tỷ lệ Fail tăng bất thường'),false);
});

test('cảnh báo biến động lưu lượng toàn hệ thống, account, Gateway và cuộc ngắn', () => {
  const rows=[];
  const add=(date,total,short)=>{
    for(let i=0;i<total;i++) rows.push({date,start_stamp:`${date} 09:00:00`,prefix:'_090',
      account_id:'A',account_name:'Tài khoản A',gateway:'GW-1',connType:'Connected',
      billsec:i<short?5:100,hangup_cause:'NORMAL_CLEARING'});
  };
  add('2026-09-01',200,10);
  add('2026-09-02',200,10);
  add('2026-09-03',400,80);
  const titles=core.computeOperationalAlerts(rows).items.map(item=>item.title);
  assert.ok(titles.includes('Lưu lượng cuộc gọi tăng bất thường'));
  assert.ok(titles.includes('Lưu lượng theo tài khoản biến động bất thường'));
  assert.ok(titles.includes('Lưu lượng theo Gateway biến động bất thường'));
  assert.ok(titles.includes('Cuộc kết nối dưới 10 giây tăng bất thường'));
  const low=rows.slice(0,400).concat(rows.slice(400,450));
  const lowTitles=core.computeOperationalAlerts(low).items.map(item=>item.title);
  assert.ok(lowTitles.includes('Lưu lượng cuộc gọi giảm bất thường'));
  assert.ok(!lowTitles.includes('Cuộc kết nối dưới 10 giây tăng bất thường'));
});

test('Tỷ lệ nghe máy và tỷ lệ nghe máy khi đổ chuông dùng hai mẫu số khác nhau', () => {
  const counts={Fail:2,CID_Blocked:2,'No Answer':3,Cancelled:4,Connected:5,Unknown:1};
  assert.equal(core.computeASRExcludingFail(counts), 62.5);          // 5/(5+3)
  assert.equal(core.computeConnectRate(counts), 29.41);             // 5/17
});

test('resolveDateRangePreset dùng metadata toàn bộ thay vì mẫu 50k dòng đầu', () => {
  assert.deepEqual(core.resolveDateRangePreset('all','2026-09-14','2026-09-20'),
    {startDate:'2026-09-14',endDate:'2026-09-20'});
  assert.deepEqual(core.resolveDateRangePreset('latest','2026-09-14','2026-09-20'),
    {startDate:'2026-09-20',endDate:'2026-09-20'});
  assert.deepEqual(core.resolveDateRangePreset(7,'2026-09-14','2026-09-20'),
    {startDate:'2026-09-14',endDate:'2026-09-20'});
  assert.deepEqual(core.resolveDateRangePreset(30,'2026-09-14','2026-09-20'),
    {startDate:'2026-09-14',endDate:'2026-09-20'});
});

test('buildCube — phủ đủ các nhóm biểu đồ 5 tab', () => {
  const raw = core.normalizeCallRecords([
    { account_id: 'A', caller_id_number: '0912345678', destination_number: '0900000001',
      start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:03:00',
      duration: 180, billsec: 150, hangup_cause: 'NORMAL_CLEARING', uuid: '1', telco: 'VIETTEL' },
    { account_id: 'A', caller_id_number: '0333000000', destination_number: '0900000001',
      start_stamp: '2026-09-03 08:01:00', end_stamp: '2026-09-03 08:01:00',
      duration: 0, billsec: 0, hangup_cause: 'USER_BUSY', uuid: '2', telco: 'MOBI' },
    { account_id: 'B', caller_id_number: '0777000000', destination_number: '0900000002',
      start_stamp: '2026-09-03 09:00:00', end_stamp: '2026-09-03 09:05:00',
      duration: 300, billsec: 280, hangup_cause: 'NORMAL_CLEARING', uuid: '3', telco: 'VINA' }
  ]);
  const cube = core.buildCube(core.enrichData(raw, {}), {
    startDate: '2026-09-03', endDate: '2026-09-03', account: 'all',
    startTime: '00:00', endTime: '23:59',
    billing: { firstBlock: 6, nextBlock: 1, rate: 1000, roundStep: 0, onlyConnected: true, groupBy: 'day' }
  });

  for (const k of ['overview', 'byPrefix', 'minutesPerDay', 'accountKPIs', 'topDest',
    'destTelcoShare', 'destTelcoDaily', 'telcoConnBreakdown', 'dailyPrefixStats', 'timeHeatmap', 'goldenHours',
    'answerRateByAccountPerDay', 'agentPerf', 'gatewayByAccount', 'gatewayHangupCause', 'gatewayFailTimeline', 'operationalAlerts',
    'gatewayBlockReconcile', 'gatewayMinutes', 'callbackStats', 'attemptStats', 'retryPattern', 'concurrency', 'billing']) {
    assert.ok(k in cube, `thiếu cube.${k}`);
  }
  // gateway trên toàn bộ dòng (không có gwIndex -> mọi cuộc vào nhóm '(chưa map)')
  assert.equal(cube.gatewayByAccount.coverage.total, 3);
  assert.equal(cube.gatewayByAccount.coverage.matched, 0);
  assert.equal(cube.gatewayFailTimeline.bucketMin, 15);
  assert.deepEqual(cube.gatewayFailTimeline.series, []);   // chưa map gateway -> không series
  assert.deepEqual(cube.gatewayBlockReconcile, []);
  assert.equal(cube.timeHeatmap.length, 7);
  assert.equal(cube.timeHeatmap[0].length, 24);
  assert.equal(cube.goldenHours.zRate.length, 7);
  assert.equal(cube.concurrency.all.systemPeak, 1); // 2 cuộc connected không chồng nhau
  assert.ok(Array.isArray(cube.concurrency.byTelco.keys));
  assert.equal(cube.concurrency.ccuByTelco.stats.length, 2); // {stats, meta} — structured-clone-safe
  assert.ok(cube.concurrency.ccuByTelco.meta && 'systemPeak' in cube.concurrency.ccuByTelco.meta);
  assert.equal(cube.billing.totals.billedSec, 430); // 150 + 280
  assert.equal(cube.agentPerf.length, 2);
  assert.equal(cube.accountKPIs.length, 2);
  // 3 cuộc nhưng chỉ 2 số đích; tỷ trọng đếm số đích riêng theo nhà mạng.
  assert.equal(cube.destTelcoShare.total, 3); // VIETTEL{0900000001} MOBI{0900000001} VINA{0900000002}
  assert.deepEqual(core.aggDestTelcoShare([
    { telco: 'VIETTEL', destination_number: '0901' }, { telco: 'VIETTEL', destination_number: '0901' },
    { telco: 'VIETTEL', destination_number: '0902' }, { telco: 'MOBI', destination_number: ' ' },
  ]), { data: [{ tel: 'VIETTEL', count: 2 }], total: 2 });
  // Theo ngày: số đích riêng trong từng ngày × nhà mạng; số rỗng và ngày rỗng bị bỏ.
  assert.deepEqual(core.aggDestTelcoDaily([
    { date: '2026-12-01', telco: 'VIETTEL', destination_number: '0901' },
    { date: '2026-12-01', telco: 'VIETTEL', destination_number: '0901' },
    { date: '2026-12-01', telco: 'MOBI', destination_number: '0911' },
    { date: '2026-12-02', telco: 'VIETTEL', destination_number: '0901' },
    { date: '2026-12-02', telco: 'VIETTEL', destination_number: ' ' },
    { date: '', telco: 'VIETTEL', destination_number: '0902' },
  ]), [
    { date: '2026-12-01', tel: 'VIETTEL', dests: 1 },
    { date: '2026-12-01', tel: 'MOBI', dests: 1 },
    { date: '2026-12-02', tel: 'VIETTEL', dests: 1 },
  ]);
});

test('buildCube — không có billing config -> billing null', () => {
  const cube = core.buildCube(core.enrichData(core.normalizeCallRecords([
    { account_id: 'A', caller_id_number: '09', start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:01:00', duration: 60, billsec: 20, hangup_cause: 'NORMAL_CLEARING', uuid: 'a' }
  ]), {}), { startDate: '2026-09-03', endDate: '2026-09-03', account: 'all', startTime: '00:00', endTime: '23:59' });
  assert.equal(cube.billing, null);
  assert.equal(cube.meta.filterSpanSec, 86400);
});

test('filterWindowSec cộng khung giờ đã chọn trên từng ngày', () => {
  assert.equal(core.filterWindowSec({startDate:'2026-09-03',endDate:'2026-09-07',startTime:'15:00',endTime:'23:59'}), 5 * 9 * 3600);
});

test('buildCube — account filter (mảng id)', () => {
  const enriched = core.enrichData(core.normalizeCallRecords([
    { account_id: 'A', caller_id_number: '09', start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:01:00', duration: 60, billsec: 20, hangup_cause: 'NORMAL_CLEARING', uuid: 'a' },
    { account_id: 'B', caller_id_number: '09', start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:01:00', duration: 60, billsec: 20, hangup_cause: 'NORMAL_CLEARING', uuid: 'b' }
  ]), {});
  const cube = core.buildCube(enriched, {
    startDate: '2026-09-03', endDate: '2026-09-03', account: ['A'], startTime: '00:00', endTime: '23:59'
  });
  assert.equal(cube.meta.rows, 1);
  assert.equal(cube.meta.accounts, 1);
});

test('buildCube chia sẻ callback/retry giữa tab, phân biệt bộ lọc và cấu hình', () => {
  const rows = core.enrichData(core.normalizeCallRecords([
    { account_id:'A', destination_number:'0911', start_stamp:'2026-09-03 10:00:00', duration:0, billsec:0 },
    { account_id:'B', destination_number:'0911', start_stamp:'2026-09-03 10:00:00', duration:0, billsec:0 },
    { account_id:'B', destination_number:'0911', start_stamp:'2026-09-03 10:02:00', duration:30, billsec:20 },
    { account_id:'A', destination_number:'0911', start_stamp:'2026-09-03 10:03:00', duration:30, billsec:20 },
    { account_id:'A', destination_number:'0922', start_stamp:'2026-09-04 00:02:00', duration:30, billsec:20 }
  ]), {});
  const params = { startDate:'2026-09-03', endDate:'2026-09-04', account:'all',
    startTime:'00:00', endTime:'23:59', retry:{ windowMinutes:5, scope:'account' } };
  const time = core.buildCube(rows, { ...params, sections:['time'] });
  const advanced = core.buildCube(rows, { ...params, sections:['advanced'] });
  assert.strictEqual(time.callbackStats, advanced.callbackStats);
  assert.strictEqual(time.retryPattern, advanced.retryPattern);
  assert.strictEqual(time.overview, advanced.overview);
  assert.equal(time.retryPattern.totalRetries, 2);

  for (const retry of [{ windowMinutes:1, scope:'account' }, { windowMinutes:5, scope:'all' }]) {
    const cube = core.buildCube(rows, { ...params, retry, sections:['advanced'] });
    assert.notStrictEqual(cube.retryPattern, time.retryPattern);
    assert.strictEqual(cube.callbackStats, time.callbackStats);
    assert.deepEqual(cube.retryPattern, core.computeRetryPattern(rows, retry.windowMinutes, retry.scope));
  }
  for (const changes of [
    { account:['A'] }, { startDate:'2026-09-04' }, { endDate:'2026-09-03' },
    { startTime:'10:01' }, { endTime:'10:01' }, { startTime:'23:00', endTime:'01:00' }
  ]) {
    const p = { ...params, ...changes, sections:['advanced'] };
    const filtered = core.filterData(rows, p.startDate, p.endDate, p.account, p.startTime, p.endTime);
    const cube = core.buildCube(rows, p);
    assert.deepEqual(cube.overview, core.aggregateOverview(filtered));
    assert.deepEqual(cube.callbackStats, core.computeCallbackStats(filtered));
    assert.deepEqual(cube.retryPattern, core.computeRetryPattern(filtered, 5, 'account'));
  }
  const updated = core.buildCube(rows.slice(0, 1), { ...params, sections:['advanced'] });
  assert.equal(updated.overview.totalCalls, 1);
  assert.equal(updated.retryPattern.totalRetries, 0);
});

test('buildCube tái sử dụng concurrency nhưng giữ đủ kết quả tổng ở mọi scope', () => {
  const t = Date.parse('2026-09-03T23:59:50');
  const rows = [
    { account_id:'A', start_stamp:'2026-09-03 23:59:50', start_ts:t, end_ts:t+20000, billsec:20, telco:'Viettel' },
    { account_id:'A', start_stamp:'2026-09-03 23:59:50', start_ts:t, end_ts:t+1000, billsec:1, telco:'MobiFone' },
    { account_id:'A', start_stamp:'2026-09-04 00:00:00', start_ts:t+10000, end_ts:null, duration:1.001, billsec:1, telco:'Viettel', __end_derived:true },
    { account_id:'A', start_stamp:'2026-09-04 00:00:01', start_ts:t+11000, duration:0.003, billsec:0, telco:'Unknown' },
    { account_id:'A', start_stamp:'2026-09-04 00:00:02', start_ts:NaN, billsec:1, telco:'Viettel' }
  ];
  const params = { startDate:'2026-09-03', endDate:'2026-09-04', account:'all',
    startTime:'00:00', endTime:'23:59', sections:['time'] };
  for (const sample of [[], rows, rows.slice(2, 4)]) {
    for (const ccuScope of ['answered', 'occupied']) {
      const { concurrency } = core.buildCube(sample, { ...params, ccuScope });
      assert.deepEqual(concurrency.all, core.__computeConcurrency(sample, () => 'Tất cả', ccuScope));
      assert.deepEqual(concurrency.byTelco, core.__computeConcurrency(sample, core.getTelco, ccuScope));
      assert.strictEqual(concurrency.all.times, concurrency.byTelco.times);
      assert.strictEqual(concurrency.all.totalY, concurrency.byTelco.totalY);
    }
  }
});

test('dashboard-core.js không tham chiếu DOM', () => {
  const raw = require('node:fs').readFileSync(path.join(ROOT, 'dashboard-core.js'), 'utf8');
  // Bỏ comment để không bắt nhầm phần mô tả.
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const bad of ['document.', 'localStorage.', 'getElementById', 'Plotly.', 'window.']) {
    assert.ok(!src.includes(bad), `dashboard-core.js chứa "${bad}" — phải giữ thuần logic`);
  }
});

// ===== CID lifecycle (Block/Reactive tu routing/reports) =====

const E = (cid, telco, ts, kind, routing = 'R1', actor = '') =>
  ({ cid, telco, ts, kind, routing, actor });

test('buildCidTimeline — ghep block/reactive thanh khoang bi khoa', () => {
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0901', 'VT', '2026-09-01 14:00:00', 'reactive'),
  ], { windowEnd: Date.parse('2026-09-02T00:00:00') });
  assert.equal(tl.intervals.length, 1);
  const iv = tl.intervals[0];
  assert.equal(iv.recovered, true);
  assert.equal(iv.censored, false);
  assert.equal(iv.durationMin, 240);
  assert.equal(iv.presumedDead, false);
  assert.equal(iv.lateRecovery, false);
});

test('buildCidTimeline — khoa o cap (CID x routing x telco), khong phai cap CID', () => {
  // cung mot so: VT chan, MB van song -> phai la 2 khoa doc lap
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0901', 'MB', '2026-09-01 11:00:00', 'block'),
    E('0901', 'MB', '2026-09-01 11:30:00', 'reactive'),
  ], { windowEnd: Date.parse('2026-09-01T12:00:00') });
  assert.equal(tl.intervals.length, 2);
  const vt = tl.intervals.find(i => i.telco === 'VT');
  const mb = tl.intervals.find(i => i.telco === 'MB');
  assert.equal(vt.recovered, false);   // VT con bi khoa
  assert.equal(mb.recovered, true);    // MB da mo lai
});

test('buildCidTimeline — ba trang thai: binh thuong / do >24h / chet >48h', () => {
  const end = Date.parse('2026-09-08T00:00:00');
  const tl = core.buildCidTimeline([
    // A: chua reactive, da qua 48h -> CHET (va dĩ nhien cung dang do)
    E('0901', 'VT', '2026-09-01 00:00:00', 'block'),
    // B: chua reactive, moi qua 24h chua toi 48h -> DO nhung CHUA chet
    E('0902', 'VT', '2026-09-06 12:00:00', 'block'),
    // C: chua reactive, moi 6h -> chua do
    E('0903', 'VT', '2026-09-07 18:00:00', 'block'),
    // D: quay lai sau 30h -> da tung do nhung KHONG duoc dem la chet
    E('0904', 'VT', '2026-09-01 00:00:00', 'block'),
    E('0904', 'VT', '2026-09-02 06:00:00', 'reactive'),
    // E: quay lai sau 60h -> muon hon ca moc chet
    E('0905', 'VT', '2026-09-01 00:00:00', 'block'),
    E('0905', 'VT', '2026-09-03 12:00:00', 'reactive'),
  ], { windowEnd: end });
  const pick = cid => tl.intervals.find(iv => iv.cid === cid);

  assert.equal(pick('0901').presumedDead, true);
  assert.equal(pick('0901').atRisk, true);          // chet thi cung nam trong nhom do
  assert.equal(pick('0902').atRisk, true);
  assert.equal(pick('0902').presumedDead, false);   // chua toi 48h
  assert.equal(pick('0903').atRisk, false);
  assert.equal(pick('0904').recoveredAfterWarn, true);
  assert.equal(pick('0904').lateRecovery, false);   // 30h: qua moc do, chua qua moc chet
  assert.equal(pick('0905').lateRecovery, true);    // 60h: qua ca moc chet

  const m = core.computeBlockMttr(tl);
  assert.equal(m.warnAfterMin, 1440);
  assert.equal(m.deadAfterMin, 2880);
  assert.equal(m.presumedDead, 1);
  assert.equal(m.atRisk, 2);                        // 0901 + 0902
  assert.equal(m.atRiskNotDead, 1);                 // rieng 0902 con cuu duoc
  assert.equal(m.recoveredAfterWarn, 2);            // 0904 + 0905
  assert.equal(m.lateRecovery, 1);                  // rieng 0905
});

test('buildCidTimeline — block lap khi dang mo thi giu moc dau; reactive mo coi la orphan', () => {
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0901', 'VT', '2026-09-01 11:00:00', 'block'),   // lap -> bo qua
    E('0901', 'VT', '2026-09-01 12:00:00', 'reactive'),
    E('0902', 'VT', '2026-09-01 12:00:00', 'reactive'), // block xay ra truoc cua so
  ], { windowEnd: Date.parse('2026-09-01T13:00:00') });
  assert.equal(tl.intervals.length, 1);
  assert.equal(tl.intervals[0].durationMin, 120);       // tu 10:00 chu khong phai 11:00
  assert.equal(tl.orphanReactive, 1);
});

test('buildCidTimeline — block va reactive cung giay: block dung truoc, khong sinh khoang am', () => {
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'reactive'),
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
  ], { windowEnd: Date.parse('2026-09-01T11:00:00') });
  assert.equal(tl.intervals.length, 1);
  assert.equal(tl.intervals[0].durationMin, 0);
  assert.ok(tl.intervals[0].durationMin >= 0);
});

test('computeCidDutyCycle — nhieu routing dung chung CID thi HOP NHAT, khong cong don', () => {
  const start = Date.parse('2026-09-01T00:00:00');
  const end = Date.parse('2026-09-01T10:00:00');   // cua so 10h
  const tl = core.buildCidTimeline([
    // hai routing khoa cung mot so, khoang chong nhau 09:00-10:00
    E('0901', 'VT', '2026-09-01 00:00:00', 'block', 'R1'),
    E('0901', 'VT', '2026-09-01 02:00:00', 'reactive', 'R1'),
    E('0901', 'VT', '2026-09-01 01:00:00', 'block', 'R2'),
    E('0901', 'VT', '2026-09-01 03:00:00', 'reactive', 'R2'),
  ], { windowEnd: end });
  const duty = core.computeCidDutyCycle(tl, { windowStart: start, windowEnd: end });
  assert.equal(duty.length, 1);
  // hop nhat [0h,2h] va [1h,3h] = [0h,3h] = 3h khoa / 10h -> uptime 70%
  assert.equal(Math.round(duty[0].blockedHours), 3);
  assert.equal(Math.round(duty[0].uptimePct), 70);
  assert.equal(duty[0].blockCount, 2);
  assert.deepEqual(duty[0].routings, ['R1', 'R2']);
});

test('computeCidDimensionComparison — dùng mapping đã lưu khi mẫu CDR không có CID', () => {
  const end = Date.parse('2026-09-01T10:00:00');
  const tl = core.buildCidTimeline([
    E('0994345507', 'VT', '2026-09-01 09:00:00', 'block', 'SIP_MTC_AUTOCALL'),
  ], { windowEnd: end });
  const index = {
    '0994345507': { account_id: '548', gateway: 'GIP2_new', routing_name: 'SIP_MTC_AUTOCALL' },
  };
  const gateways = core.computeCidDimensionComparison(tl, [], 'gateway', index, { '548': 'HNI_MTC' });
  const accounts = core.computeCidDimensionComparison(tl, [], 'account', index, { '548': 'HNI_MTC' });
  assert.deepEqual(gateways.map(x => x.name), ['GIP2_new']);
  assert.deepEqual(accounts.map(x => x.name), ['HNI_MTC']);
});

test('computeCidAvailability — mau so mac dinh la can duoi va phai tu khai bao', () => {
  const end = Date.parse('2026-09-01T12:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
  ], { windowEnd: end });

  const a = core.computeCidAvailability(tl, { windowEnd: end });
  assert.equal(a.VT.universe, 1);                  // chi thay 1 CID trong log
  assert.equal(a.VT.universeIsLowerBound, true);   // -> phai bao la can duoi
  assert.equal(a.VT.availablePct[0], 0);           // 1/1 bi khoa = 0% kha dung

  // truyen mau so that tu CDR: 10 so dang dung -> 90% kha dung
  const b = core.computeCidAvailability(tl, { windowEnd: end, universeByTelco: { VT: 10 } });
  assert.equal(b.VT.universe, 10);
  assert.equal(b.VT.universeIsLowerBound, false);
  assert.equal(b.VT.availablePct[0], 90);
});

test('kmMedianRecoveryMin — tinh ca ca chua mo lai, khong thien lech nguoi song sot', () => {
  const iv = (durationMin, recovered) => ({ durationMin, recovered });
  // dung nua so ca mo lai trong 60' -> trung vi 60'; chi 1/3 mo lai -> trung vi chua toi (null),
  // trong khi TB chi tren ca da mo lai van bao 60' (lac quan sai)
  assert.equal(core.kmMedianRecoveryMin([iv(60, true), iv(60, true), iv(600, false), iv(600, false)]), 60);
  assert.equal(core.kmMedianRecoveryMin([iv(60, true), iv(600, false), iv(600, false)]), null);
  assert.equal(core.kmMedianRecoveryMin([iv(30, true), iv(90, true), iv(120, true)]), 90);
  const tl = { intervals: [{ telco: 'VT', durationMin: 60, recovered: true }, { telco: 'VT', durationMin: 600, recovered: false, censored: true }] };
  const m = core.computeBlockMttr(tl);
  assert.equal(m.byTelco[0].kmMedianMin, 60);
  assert.equal(m.kmMedianMin, m.byTelco[0].kmMedianMin);   // hang Tong cung cong thuc voi hang
});

test('computeCidAvailability — 2 routing khoa cung CID chong gio chi tinh 1 CID', () => {
  const end = Date.parse('2026-09-01T10:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 00:00:00', 'block', 'R1'),
    E('0901', 'VT', '2026-09-01 02:00:00', 'reactive', 'R1'),
    E('0901', 'VT', '2026-09-01 01:00:00', 'block', 'R2'),
    E('0901', 'VT', '2026-09-01 03:00:00', 'reactive', 'R2'),
  ], { windowEnd: end });
  const a = core.computeCidAvailability(tl, { windowEnd: end, universeByTelco: { VT: 2 } });
  assert.equal(a.VT.peakBlocked, 1);                       // truoc day = 2 (dem theo CID x routing)
  assert.deepEqual(a.VT.availablePct, [50, 100]);          // khoa 00:00-03:00, khong tut ve 0%
});

test('computeCidAvailability — khoang chua mo lai KHONG duoc dong o cuoi cua so', () => {
  // regression: dong censored interval tai `end` lam duong kha dung vot ve 100%
  // dung diem cuoi, mau thuan voi "dang bi khoa".
  const end = Date.parse('2026-09-01T12:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
  ], { windowEnd: end });
  const a = core.computeCidAvailability(tl, { windowEnd: end, universeByTelco: { VT: 4 } });
  const last = a.VT.availablePct[a.VT.availablePct.length - 1];
  assert.equal(last, 75);            // 1/4 con bi khoa -> 75%, KHONG phai 100%
  assert.equal(a.VT.blocked[a.VT.blocked.length - 1], 1);
});

test('buildCidTimeline — reactive ghi lap theo lo khong bi dem thanh orphan', () => {
  const end = Date.parse('2026-09-01T13:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0901', 'VT', '2026-09-01 12:00:00', 'reactive'),
    E('0901', 'VT', '2026-09-01 12:00:01', 'reactive'),  // lo ghi lap ~1s
  ], { windowEnd: end });
  assert.equal(tl.intervals.length, 1);
  assert.equal(tl.orphanReactive, 0);        // truoc khi sua: 1

  // reactive that su le loi (block nam truoc cua so) van phai dem la orphan
  const tl2 = core.buildCidTimeline([
    E('0902', 'VT', '2026-09-01 12:00:00', 'reactive'),
  ], { windowEnd: end });
  assert.equal(tl2.orphanReactive, 1);
});

// ===== A6: ban do Routing <-> Account =====

const CDR = (caller, account) => ({ caller_id_number: caller, account_name: account });

test('deriveRoutingAccountMap — noi qua CID dung chung, bat ca khi CID khac dinh dang', () => {
  const map = core.deriveRoutingAccountMap(
    [E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R_ALPHA'),
     E('0902', 'VT', '2026-09-01 10:00:00', 'block', 'R_ALPHA')],
    // CDR ghi dang 84... con log ghi dang 0... -> van phai khop
    [CDR('84901', 'AcmeCorp'), CDR('0902', 'AcmeCorp')],
  );
  assert.equal(map.byRouting.length, 1);
  assert.equal(map.byRouting[0].routing, 'R_ALPHA');
  assert.equal(map.byRouting[0].account, 'AcmeCorp');
  assert.equal(map.byRouting[0].sharedCids, 2);
  assert.equal(map.byRouting[0].ambiguous, false);
  assert.equal(map.stats.matchedCids, 2);
});

test('deriveRoutingAccountMap — account khong chia se CID nao = NGOAI PHAM VI, khong phai "0 block"', () => {
  const map = core.deriveRoutingAccountMap(
    [E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R_ALPHA')],
    [CDR('0901', 'CoDuoiTheoDoi'), CDR('0999', 'NgoaiPhamVi')],
  );
  assert.deepEqual(map.uncoveredAccounts, ['NgoaiPhamVi']);
  assert.equal(map.stats.accounts, 2);
  assert.equal(map.stats.coveredAccounts, 1);
});

test('deriveRoutingAccountMap — routing dinh vao nhieu account thi phai bao nhap nhang', () => {
  const map = core.deriveRoutingAccountMap(
    [E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R_MIX'),
     E('0902', 'VT', '2026-09-01 10:00:00', 'block', 'R_MIX')],
    [CDR('0901', 'AccA'), CDR('0902', 'AccB')],   // 50/50 -> duoi nguong 0.6
  );
  const r = map.byRouting[0];
  assert.equal(r.ambiguous, true);
  assert.equal(r.candidates.length, 2);
  assert.equal(r.share, 0.5);
});

test('deriveRoutingAccountMap — khong co CDR thi khong bia ra anh xa nao', () => {
  const map = core.deriveRoutingAccountMap(
    [E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R_ALPHA')], []);
  assert.equal(map.byRouting.length, 0);
  assert.deepEqual(map.unmatchedRoutings, ['R_ALPHA']);
  assert.equal(map.stats.matchedCids, 0);
});

test('deriveRoutingAccountMap — ten routing co dau cach khong lam vo phep gom nhom', () => {
  // Du lieu that co "HNI_Duoc Thai Minh_VBN". Ghep khoa bang chuoi roi split
  // se cat ten thanh manh -> phai dung Map long.
  const R = 'HNI_Duoc Thai Minh_VBN';
  const map = core.deriveRoutingAccountMap(
    [E('0901', 'VT', '2026-09-01 10:00:00', 'block', R),
     E('0902', 'VT', '2026-09-01 10:00:00', 'block', R)],
    [CDR('0901', 'Duoc Thai Minh'), CDR('0902', 'Duoc Thai Minh')],
  );
  assert.equal(map.byRouting.length, 1);
  assert.equal(map.byRouting[0].routing, R);              // nguyen ven, khong bi cat
  assert.equal(map.byRouting[0].account, 'Duoc Thai Minh'); // account co dau cach cung vay
  assert.equal(map.byRouting[0].sharedCids, 2);
  assert.equal(map.byRouting[0].ambiguous, false);
});

// ===== A6 (noi bang ten) + B1 =====

test('telcoBlockCode — quy ca 3 he ky hieu ve ma cua log block', () => {
  assert.equal(core.telcoBlockCode('Viettel'), 'VT');   // CDR ban cu
  assert.equal(core.telcoBlockCode('VIETTEL'), 'VT');   // CDR ban moi
  assert.equal(core.telcoBlockCode('Mobi'), 'MB');
  assert.equal(core.telcoBlockCode('Vina'), 'VN');
  assert.equal(core.telcoBlockCode('Vietnammobile'), 'OT');  // gop vao OT
  assert.equal(core.telcoBlockCode('FIXED'), 'OT');
  assert.equal(core.telcoBlockCode(''), '');            // khong doan bua
});

test('filterCidScope — bộ lọc account chỉ giữ routing và sự kiện tương ứng', () => {
  const scoped = core.filterCidScope({
    selectedAccountIds: ['a1', 'a2', 'a3'],
    accounts: [
      { id: 'a1', name: 'ROUTE_BY_NAME' },
      { id: 'a2', name: 'Account mapped' },
      { id: 'a3', name: 'Chưa map' },
    ],
    routings: [
      { id: 'r1', name: 'ROUTE_BY_NAME' },
      { id: 'r2', name: 'ROUTE_BY_ID' },
      { id: 'r9', name: 'ROUTE_OTHER' },
    ],
    mappingRows: [{ account_id: 'a2', routing_id: 'r2', routing_name: 'ROUTE_BY_ID' }],
    events: [
      E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'ROUTE_BY_NAME'),
      E('0902', 'VT', '2026-09-01 10:00:00', 'block', 'ROUTE_BY_ID'),
      E('0909', 'VT', '2026-09-01 10:00:00', 'block', 'ROUTE_OTHER'),
    ],
  });
  assert.equal(scoped.filtered, true);
  assert.deepEqual(scoped.routings.map(r => r.id), ['r1', 'r2']);
  assert.deepEqual(scoped.events.map(e => e.routing), ['ROUTE_BY_NAME', 'ROUTE_BY_ID']);
  assert.deepEqual(scoped.unmappedAccounts.map(a => a.id), ['a3']);
});

test('filterCidScope — không chọn account nghĩa là xem toàn bộ routing', () => {
  const events = [E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R1')];
  const scoped = core.filterCidScope({ selectedAccountIds: [], accounts: [],
    routings: [{ id: '1', name: 'R1' }], events });
  assert.equal(scoped.filtered, false);
  assert.equal(scoped.events, events);
  assert.equal(scoped.routings.length, 1);
});

test('buildCidCoverage — tach "0 block that su" khoi "khong quan sat duoc"', () => {
  const cov = core.buildCidCoverage({
    routings: [{ id: '1', name: 'R_CO_BLOCK' }, { id: '2', name: 'R_SACH' },
               { id: '3', name: 'R_KHONG_CO_ACCOUNT' }],
    accounts: [{ id: 'a1', name: 'R_CO_BLOCK' }, { id: 'a2', name: 'R_SACH' },
               { id: 'a3', name: 'ACC_KHONG_CO_ROUTING' }],
    events: [E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R_CO_BLOCK')],
  });
  assert.deepEqual(cov.observedWithBlocks.map(x => x.name), ['R_CO_BLOCK']);
  assert.deepEqual(cov.observedClean.map(x => x.name), ['R_SACH']);          // 0 block THAT
  assert.deepEqual(cov.unobservable.map(x => x.name), ['ACC_KHONG_CO_ROUTING']); // khong thay
  assert.deepEqual(cov.routingWithoutAccount.map(x => x.name), ['R_KHONG_CO_ACCOUNT']);
  assert.equal(cov.observedWithBlocks[0].cids, 1);
});

test('buildCidCoverage — routing co su kien nhung khong co trong dropdown thi phai bao', () => {
  const cov = core.buildCidCoverage({
    routings: [], accounts: [],
    events: [E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R_LA')],
  });
  assert.deepEqual(cov.stats.eventRoutingsNotListed, ['R_LA']);
});

test('computeRoutingLeaks — khoa chua mo lai nhung chua qua 48h la "dang cho", chua tinh lang phi', () => {
  const end = Date.parse('2026-09-01T12:00:00');
  const tl = core.buildCidTimeline([E('0902', 'VT', '2026-09-01 10:00:00', 'block')], { windowEnd: end });
  const rows = core.enrichData(core.normalizeCallRecords([
    { caller_id_number: '0902', telco: 'Viettel', start_stamp: '2026-09-01 11:00:00', billsec: 0, hangup_cause: 'NO_USER_RESPONSE' },
  ]), {});
  const res = core.computeRoutingLeaks(tl, rows, { windowEnd: end });
  assert.equal(res.inPending.calls, 1);
  assert.equal(res.wastedCalls, 0);
  // Khoa nay ve sau qua 48h, nhung luc goi moi khoa 1h: quy tac 48h chua chan duoc -> van la "dang cho".
  const later = core.buildCidTimeline([E('0902', 'VT', '2026-09-01 10:00:00', 'block')], { windowEnd: Date.parse('2026-09-04T00:00:00') });
  const res2 = core.computeRoutingLeaks(later, rows, { windowEnd: Date.parse('2026-09-04T00:00:00') });
  assert.equal(res2.inPending.calls, 1);
  assert.equal(res2.wastedCalls, 0);
});

test('computeRoutingLeaks — biet routing cua cuoc goi thi chi khop khoa cung routing', () => {
  const end = Date.parse('2026-09-04T00:00:00');
  const tl = core.buildCidTimeline([E('0901', 'VT', '2026-09-01 10:00:00', 'block', 'R1')], { windowEnd: end });
  const call = routing_name => ({ caller_id_number: '0901', telco: 'Viettel', start_stamp: '2026-09-03 12:00:00',
    billsec: 0, hangup_cause: 'NO_USER_RESPONSE', routing_name });
  const rows = core.normalizeCallRecords([call('R2'), call('R1'), call('')]).map(r => ({ ...core.enrichData([r], {})[0], routing_name: r.routing_name }));
  const res = core.computeRoutingLeaks(tl, rows, { windowEnd: end });
  assert.equal(res.outside.calls, 1);      // R2: CID chi bi khoa o R1
  assert.equal(res.wastedCalls, 2);        // R1 va cuoc khong ro routing
});

test('computeRoutingLeaks — tach khoang da mo lai (vo hai) khoi chua mo lai (lang phi)', () => {
  const end = Date.parse('2026-09-04T00:00:00');   // 0902 khoa 62h chua mo lai -> qua moc chet 48h
  const tl = core.buildCidTimeline([
    // 0901: block roi mo lai -> khoang DA DONG
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0901', 'VT', '2026-09-01 12:00:00', 'reactive'),
    // 0902: block va khong bao gio mo lai -> CENSORED
    E('0902', 'VT', '2026-09-01 10:00:00', 'block'),
  ], { windowEnd: end });

  const call = (caller, stamp, billsec) => ({
    caller_id_number: caller, telco: 'Viettel', start_stamp: stamp,
    billsec, hangup_cause: billsec ? 'NORMAL_CLEARING' : 'NO_USER_RESPONSE',
  });
  const rows = core.enrichData(core.normalizeCallRecords([
    call('0901', '2026-09-01 11:00:00', 20),   // trong khoang da dong, ket noi
    call('0902', '2026-09-03 11:00:00', 0),    // censored, da khoa 49h luc goi -> lang phi
    call('0902', '2026-09-03 13:00:00', 0),    // van trong censored
    call('0901', '2026-09-01 20:00:00', 30),   // ngoai khoang (da mo lai luc 12h)
  ]), {});

  const res = core.computeRoutingLeaks(tl, rows, { windowEnd: end });
  assert.equal(res.checked, 4);
  assert.equal(res.inClosed.calls, 1);
  assert.equal(res.inClosed.connectRate, 100);
  assert.equal(res.inCensored.calls, 2);
  assert.equal(res.inCensored.connectRate, 0);
  assert.equal(res.wastedCalls, 2);            // chi dem nhom censored
  assert.equal(res.outside.calls, 1);
});

test('computeRoutingLeaks — CID dang bi VT chan van goi MB thi khong tinh la trung khoang', () => {
  const end = Date.parse('2026-09-02T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
  ], { windowEnd: end });
  const rows = core.enrichData(core.normalizeCallRecords([
    { caller_id_number: '0901', telco: 'Mobi', start_stamp: '2026-09-01 11:00:00',
      billsec: 20, hangup_cause: 'NORMAL_CLEARING' },
  ]), {});
  const res = core.computeRoutingLeaks(tl, rows, { windowEnd: end });
  assert.equal(res.hitCount, 0);         // khoa VT khong anh huong cuoc goi MB
  assert.equal(res.outside.calls, 1);
});

test('timeline va CDR phai parse gio trong CUNG mot he — khong duoc lech mui gio', () => {
  // Log block ghi "2026-09-01 10:00:00" (gio dia phuong, khong co offset) va CDR
  // cung vay. Neu mot ben parse UTC con ben kia local thi lech 7 tieng va moi
  // cuoc goi se roi nham nhom ma khong bao loi gi.
  const end = Date.parse('2026-09-02T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0901', 'VT', '2026-09-01 14:00:00', 'reactive'),
  ], { windowEnd: end });

  const rows = core.enrichData(core.normalizeCallRecords([
    { caller_id_number: '0901', telco: 'Viettel', start_stamp: '2026-09-01 12:00:00',
      billsec: 10, hangup_cause: 'NORMAL_CLEARING' },
  ]), {});
  // moc cua CDR va cua timeline phai cung he quy chieu
  assert.equal(rows[0].start_ts, core.parseEventTs('2026-09-01 12:00:00'));

  const res = core.computeRoutingLeaks(tl, rows, { windowEnd: end });
  assert.equal(res.inClosed.calls, 1);   // 12:00 nam giua 10:00 va 14:00
  assert.equal(res.outside.calls, 0);
});

// ===== Dot 3: ap luc chan, dot can quet, ton that =====

test('computeBlockPressure — chi dem block, khong dem reactive', () => {
  const pr = core.computeBlockPressure([
    E('0901', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0901', 'VT', '2026-09-01 12:00:00', 'reactive'),   // khong duoc dem
    E('0902', 'MB', '2026-09-01 11:00:00', 'block'),
    E('0903', 'VT', '2026-09-02 10:00:00', 'block'),
  ], { days: ['2026-09-01', '2026-09-02'] });
  assert.deepEqual(pr.total, [2, 1]);
  assert.deepEqual(pr.byTelco.VT, [1, 1]);
  assert.deepEqual(pr.byTelco.MB, [1, 0]);
  assert.equal(pr.peakDay, '2026-09-01');
});

test('computeCidEventBreakdown — dem block/reactive theo gateway, dau so, gio, ngay + loc', () => {
  const ev = [
    E('0991111111', 'VT', '2026-09-01 09:10:00', 'block', 'R1'),
    E('0992222222', 'VT', '2026-09-01 09:40:00', 'block', 'R1'),
    E('84991111111', 'VT', '2026-09-01 13:00:00', 'reactive', 'R1'),   // 84… quy ve 099
    E('02433333333', 'MB', '2026-09-02 09:05:00', 'block', 'R2'),
    E('0921234567', 'MB', '2026-09-02 22:00:00', 'reactive', 'R2'),
  ];
  const gw = (cid, e) => e.routing === 'R1' ? 'GW-A' : 'GW-B';
  const r = core.computeCidEventBreakdown(ev, gw);
  assert.deepEqual(r.total, { block: 3, reactive: 2 });
  assert.deepEqual(r.top.block.gateway, { key: 'GW-A', count: 2 });
  assert.deepEqual(r.top.block.prefix, { key: '099', count: 2 });
  assert.deepEqual(r.top.block.hour, { key: '09', count: 3 });
  assert.deepEqual(r.top.block.day, { key: '2026-09-01', count: 2 });
  assert.equal(r.prefix.find(p => p.key === '099').cids, 2);
  assert.equal(r.hour.length, 24);
  assert.deepEqual(r.options.prefix, ['024', '092', '099']);

  const f = core.computeCidEventBreakdown(ev, gw, { telco: 'MB', from: '2026-09-02' });
  assert.deepEqual(f.total, { block: 1, reactive: 1 });
  assert.deepEqual(f.top.reactive.hour, { key: '22', count: 1 });
  assert.deepEqual(f.options.gateway, ['GW-A', 'GW-B']);   // danh sach chon khong co theo bo loc
  assert.equal(core.computeCidEventBreakdown(ev, gw, { prefix: '028' }).top.block.gateway, null);
});

test('computeCidEventBreakdown — ty le %: kho CID lam mau so, khong vuot 100, bo nhom kho nho', () => {
  // Kho: GW-A 10 CID 099, GW-B 2 CID (1 so 024 + 1 so 092)
  const inv = Array.from({ length: 10 }, (_, i) => ({ cid: '099000000' + i, gateway: 'GW-A' }))
    .concat([{ cid: '02433333333', gateway: 'GW-B' }, { cid: '0921234567', gateway: 'GW-B' }]);
  const gw = cid => (inv.find(x => x.cid === cid) || {}).gateway;
  const ev = [
    E('0990000000', 'VT', '2026-09-01 09:00:00', 'block'),
    E('0990000000', 'MB', '2026-09-01 09:30:00', 'block'),     // cung CID, khac nha mang: 2 luot, 1 CID
    E('0990000001', 'VT', '2026-09-01 10:00:00', 'block'),
    E('0990000001', 'VT', '2026-09-01 12:00:00', 'reactive'),
    E('02433333333', 'MB', '2026-09-02 09:00:00', 'block'),
    E('0988888888', 'VT', '2026-09-02 11:00:00', 'block'),     // khong co trong kho -> (chua map)
  ];
  const r = core.computeCidEventBreakdown(ev, gw, {}, inv);
  const A = r.gateway.find(g => g.key === 'GW-A');
  assert.deepEqual([A.block, A.blockedCids, A.stock, A.blockedPct, A.reactivePct], [3, 2, 10, 20, 10]);
  assert.equal(A.blockShare, 60);                                 // 3/5 luot block
  const B = r.gateway.find(g => g.key === 'GW-B');
  assert.deepEqual([B.stock, B.blockedPct], [2, 50]);
  assert.equal(r.gateway.find(g => g.key === '(chưa map)').blockedPct, null);
  const p098 = r.prefix.find(g => g.key === '098');                // ngoai kho -> kho = CID co su kien
  assert.deepEqual([p098.stock, p098.blockedPct], [1, 100]);
  // GW-B 50% nhung kho 2 < minStock 5 -> khong dung dau; dau so 098 (kho 1) cung bi bo qua
  assert.deepEqual(r.top.block.gatewayRate, { key: 'GW-A', pct: 20, cids: 2, stock: 10 });
  assert.equal(r.top.block.prefixRate.key, '099');
  assert.equal(core.computeCidEventBreakdown(ev, gw, { minStock: 1 }, inv).top.block.prefixRate.key, '024');
  assert.equal(r.hour.find(h => h.key === '09').blockShare, 60);
});

test('computeCidCallingAdvice — luot khoa / 1.000 cuoc, so voi trung binh, bo nhom it luu luong, danh dau thu it ngay', () => {
  // 2026-09-07 la thu Hai
  const calls = {
    gateway: [
      { key: 'GW-A', day: '2026-09-07', calls: 1000 },   // 10 khoa -> 10/1000 (tren TB)
      { key: 'GW-B', day: '2026-09-07', calls: 1000 },   // 1 khoa  -> 1/1000 (duoi TB)
      { key: 'GW-C', day: '2026-09-07', calls: 50 },     // duoi nguong luu luong
      { key: 'GW-D', day: '2026-09-07', calls: 2000 },   // 0 khoa  -> 0/1000
    ],
    prefix: [{ key: '_099', day: '2026-09-07', calls: 2000 }, { key: '_059', day: '2026-09-07', calls: 2000 }],
  };
  const ev = [];
  for (let i = 0; i < 10; i++) ev.push(E('0991111111', 'VT', '2026-09-07 10:00:00', 'block'));
  ev.push(E('0592222222', 'VT', '2026-09-07 11:00:00', 'block'));
  ev.push(E('0583333333', 'VT', '2026-09-07 11:00:00', 'block'));
  ev.push(E('0991111111', 'VT', '2026-09-08 11:00:00', 'block'));   // ngay khong co so cuoc goi -> bo
  const gwOf = cid => ({ '0991111111': 'GW-A', '0592222222': 'GW-B', '0583333333': 'GW-C' })[cid];
  const r = core.computeCidCallingAdvice(ev, calls, { gatewayOf: gwOf, minCalls: 100, minDays: 3 });
  const g = r.overall.gateway;
  assert.equal(g.eligible, 3);                                            // GW-C bi loai
  assert.equal(g.avg, 2.75);                                              // 11 / 4000
  assert.deepEqual(g.best.map(x => [x.key, x.rate]), [['GW-D', 0], ['GW-B', 1]]);
  assert.deepEqual(g.worst.map(x => [x.key, x.rate]), [['GW-A', 10]]);
  assert.deepEqual(r.overall.prefix.worst.map(x => x.key), ['_099']);     // 10/2000 vs 1/2000
  assert.deepEqual(r.overall.prefix.best.map(x => x.key), ['_059']);
  const mon = r.weekdays.find(w => w.label === 'T2');
  assert.deepEqual([mon.days, mon.reliable], [1, false]);
  assert.equal(r.weekdays.find(w => w.label === 'T3').gateway.eligible, 0);
  // Ngay trong thang: 07/09 thuoc dau thang, ngay 7
  assert.deepEqual(r.monthParts.map(p => p.days), [1, 0, 0]);
  assert.deepEqual(r.monthParts[0].gateway.worst.map(x => x.key), ['GW-A']);
  assert.equal(r.monthDays.length, 31);
  assert.deepEqual([r.monthDays[6].label, r.monthDays[6].days, r.monthDays[6].reliable], ['Ngày 7', 1, false]);
  assert.equal(r.monthDays[7].gateway.eligible, 0);
  assert.equal(core.computeCidCallingAdvice(ev, calls, { gatewayOf: gwOf, minCalls: 100, from: '2026-09-08' }).days, 0);
  assert.equal(r.blocks, 12);                                             // ngay 08/09 khong co cuoc goi -> khong dem
  // Ngay chua co lich su khoa so bi bo, khong bien thanh "0 khoa"
  const cov = core.computeCidCallingAdvice(ev, calls, { gatewayOf: gwOf, minCalls: 100, eventDays: ['2026-09-08'] });
  assert.deepEqual([cov.days, cov.blocks, cov.overall.gateway.eligible], [0, 0, 0]);
});

test('computeCidLoadLock — tai/CID co goi vs khoa/1.000 cuoc, Spearman, phan ra, du diem', () => {
  const day = i => `2026-09-${String(i + 1).padStart(2, '0')}`;
  const calls = { gateway: [], prefix: [] }, rows = [], ev = [];
  const cidOf = (g, i, k) => `09${g === 'GW-A' ? 1 : 2}${String(i).padStart(2, '0')}${String(k).padStart(5, '0')}`;
  // GW-A: 16 ngay, 1.000 cuoc/ngay, CID co goi giam 20 -> 5 (tai tang), khoa tang 0 -> 15
  for (let i = 0; i < 16; i++) {
    calls.gateway.push({ key: 'GW-A', day: day(i), calls: 1000 });
    for (let k = 0; k < 20 - i; k++) rows.push({ caller_id_number: cidOf('GW-A', i, k), date: day(i) });
    for (let b = 0; b < i; b++) ev.push(E(cidOf('GW-A', i, 0), 'VT', `${day(i)} 10:00:00`, 'block'));
  }
  // GW-B: 3 ngay, 10 CID, 1 khoa/ngay
  for (let i = 0; i < 3; i++) {
    calls.gateway.push({ key: 'GW-B', day: day(i), calls: 1000 });
    for (let k = 0; k < 10; k++) rows.push({ caller_id_number: cidOf('GW-B', i, k), date: day(i) });
    ev.push(E(cidOf('GW-B', i, 0), 'VT', `${day(i)} 11:00:00`, 'block'));
  }
  calls.gateway.push({ key: 'GW-C', day: day(0), calls: 50 });   // duoi minCalls -> bo
  const gwOf = cid => (cid.startsWith('091') ? 'GW-A' : 'GW-B');
  const r = core.computeCidLoadLock(ev, calls, rows, { gatewayOf: gwOf });
  assert.equal(r.n, 19);
  assert.equal(r.excluded, 1);
  const a5 = r.points.find(p => p.key === 'GW-A' && p.day === day(5));
  assert.deepEqual([a5.cids, a5.load, a5.blocks, a5.rate], [15, 1000 / 15, 5, 5]);
  assert.ok(r.rho > 0.3, 'tai tang thi khoa tang -> rho duong');
  assert.equal(r.verdict, 'up');
  assert.ok(r.perDoubling > 0);
  const A = r.groups.find(g => g.key === 'GW-A');
  assert.deepEqual([A.cidDays, A.load, A.rate, A.perCid], [200, 80, 7.5, 0.6]);
  // GW-A khoa/CID gap 6 lan GW-B (0,6 vs 0,1) = tai x0,8 * khoa/cuoc x7,5 -> chu yeu do khoa/cuoc
  assert.equal(r.decomp.hi, 'GW-A');
  assert.equal(r.decomp.lo, 'GW-B');
  assert.ok(Math.abs(r.decomp.total - 6) < 1e-9);
  assert.ok(Math.abs(r.decomp.loadRatio - 0.8) < 1e-9);
  assert.equal(r.decomp.main, 'rate');
  assert.equal(r.hiLoad.key, 'GW-B');
  // It diem -> chua ket luan; khong co khoa -> noblocks; ngay chua co lich su khoa bi bo
  assert.equal(core.computeCidLoadLock(ev, calls, rows, { gatewayOf: gwOf, minPoints: 20 }).verdict, 'few');
  assert.equal(core.computeCidLoadLock([], calls, rows, { gatewayOf: gwOf }).verdict, 'noblocks');
  assert.equal(core.computeCidLoadLock(ev, calls, rows, { gatewayOf: gwOf, from: '2027-01-01' }).verdict, 'nodata');
  assert.equal(core.computeCidLoadLock(ev, calls, rows, { gatewayOf: gwOf, eventDays: [day(0), day(1)] }).n, 4);
});

test('computeBlockPressure — MA7 de null khi chua du 7 ngay', () => {
  const days = Array.from({ length: 9 }, (_, i) => `2026-09-0${i + 1}`);
  const ev = days.map((d, i) => E('090' + i, 'VT', d + ' 10:00:00', 'block'));
  const pr = core.computeBlockPressure(ev, { days });
  // 6 diem dau phai la null, khong duoc chia cho so ngay it hon
  assert.deepEqual(pr.ma7.slice(0, 6), [null, null, null, null, null, null]);
  assert.equal(pr.ma7[6], 1);
});

test('computeBlockBursts — bat cum dong, bo qua nen thua thot', () => {
  const ev = [];
  // nen: moi lat 1 su kien, rai deu
  for (let i = 0; i < 40; i++) ev.push(E('09' + i, 'VT', `2026-09-01 ${String(i % 24).padStart(2, '0')}:03:00`, 'block'));
  // dot can quet: 12 CID bi khoa trong cung 1 lat 5 phut
  for (let i = 0; i < 12; i++) ev.push(E('088' + i, 'MB', '2026-09-02 09:31:0' + (i % 10), 'block'));

  const r = core.computeBlockBursts(ev, { bucketMinutes: 5, minCount: 8 });
  assert.equal(r.bursts.length, 1);
  assert.equal(r.bursts[0].blocks, 12);
  assert.equal(r.bursts[0].cids, 12);
  assert.deepEqual(r.bursts[0].telcos, [{ telco: 'MB', count: 12 }]);
});

test('computeBlockBursts — noi ro nguong den tu san tuyet doi khi MAD=0', () => {
  // phan bo lech (hau het lat co 1 su kien) -> MAD=0 -> nguong thong ke sup do
  const ev = Array.from({ length: 30 }, (_, i) =>
    E('09' + i, 'VT', `2026-09-01 ${String(i).padStart(2, '0')}:00:00`, 'block'));
  const r = core.computeBlockBursts(ev, { bucketMinutes: 5, minCount: 8 });
  assert.equal(r.mad, 0);
  assert.equal(r.thresholdSource, 'floor');   // phai bao, khong duoc im lang
  assert.equal(r.threshold, 8);
});

test('computeDeadNumberLoss — ton that la KET NOI mat, suy tu nen quan sat duoc', () => {
  const end = Date.parse('2026-09-04T00:00:00');   // khoa 62h > moc chet 48h
  const tl = core.buildCidTimeline([
    E('0902', 'VT', '2026-09-01 10:00:00', 'block'),   // khong bao gio mo lai
  ], { windowEnd: end });

  const call = (caller, stamp, billsec) => ({
    caller_id_number: caller, telco: 'Viettel', start_stamp: stamp, billsec,
    hangup_cause: billsec ? 'NORMAL_CLEARING' : 'NO_USER_RESPONSE',
  });
  const rows = [];
  // nen: 10 cuoc ngoai khoang khoa, 5 ket noi, moi cuoc 60s -> 50% & 60s
  for (let i = 0; i < 10; i++) rows.push(call('0901', '2026-09-01 08:0' + i + ':00', i < 5 ? 60 : 0));
  // 4 cuoc bam vao so da chet, khong cuoc nao ket noi
  for (let i = 0; i < 4; i++) rows.push(call('0902', '2026-09-03 11:0' + i + ':00', 0));

  const loss = core.computeDeadNumberLoss(tl, core.enrichData(core.normalizeCallRecords(rows), {}),
                                          { minBaseCalls: 5 });
  assert.equal(loss.wastedCalls, 4);
  assert.equal(loss.baseCalls, 10);
  assert.equal(loss.baseConnectRate, 50);
  assert.equal(loss.baseAvgBillsec, 60);
  assert.equal(loss.lostConnections, 2);      // 4 luot x 50%
  assert.equal(loss.lostMinutes, 2);          // 2 ket noi x 60s
  assert.equal(loss.reliable, true);
});

test('computeDeadNumberLoss — thieu mau nen thi phai bao khong dang tin', () => {
  const end = Date.parse('2026-09-04T00:00:00');   // khoa 62h > moc chet 48h
  const tl = core.buildCidTimeline([E('0902', 'VT', '2026-09-01 10:00:00', 'block')], { windowEnd: end });
  const rows = core.enrichData(core.normalizeCallRecords([
    { caller_id_number: '0902', telco: 'Viettel', start_stamp: '2026-09-03 11:00:00',
      billsec: 0, hangup_cause: 'NO_USER_RESPONSE' },
  ]), {});
  const loss = core.computeDeadNumberLoss(tl, rows);
  assert.equal(loss.wastedCalls, 1);
  assert.equal(loss.baseCalls, 0);
  assert.equal(loss.reliable, false);         // khong co nen -> khong duoc tin
});

// ===== Dot 4: tai vs rui ro, chi bao som =====

const callAt = (caller, stamp, billsec, dest) => ({
  caller_id_number: caller, telco: 'Viettel', start_stamp: stamp, billsec,
  destination_number: dest || '0912000001',
  hangup_cause: billsec ? 'NORMAL_CLEARING' : 'NO_USER_RESPONSE',
});

test('computeLoadVsBlockRisk — loai ngay ma CID DANG bi khoa san', () => {
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0902', 'VT', '2026-09-01 08:00:00', 'block'),   // khong mo lai -> chet
  ], { windowEnd: end });
  // 0902 van bi quay so trong luc dang khoa -> khong duoc tinh la quan sat
  const rows = core.enrichData(core.normalizeCallRecords([
    callAt('0902', '2026-09-02 09:00:00', 0),
    callAt('0902', '2026-09-03 09:00:00', 0),
  ]), {});
  const r = core.computeLoadVsBlockRisk(tl, rows, { windowEnd: end });
  assert.equal(r.observations, 0);
  assert.equal(r.excludedAlreadyBlocked, 2);
});

test('computeLoadVsBlockRisk — bo ngay khong du horizon de khong dem thieu ca bi khoa', () => {
  const end = Date.parse('2026-09-02T00:00:00');
  const tl = core.buildCidTimeline([], { windowEnd: end });
  const rows = core.enrichData(core.normalizeCallRecords([
    callAt('0901', '2026-09-01 20:00:00', 10),   // chi con 4h den cuoi cua so
  ]), {});
  const r = core.computeLoadVsBlockRisk(tl, rows, { windowEnd: end, horizonHours: 24 });
  assert.equal(r.observations, 0);
  assert.equal(r.excludedNoRoom, 1);
});

test('computeLoadVsBlockRisk — eligibleOnly loai CID chua tung bi khoa (bay thanh phan mau)', () => {
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0902', 'VT', '2026-09-03 08:00:00', 'block'),
    E('0902', 'VT', '2026-09-03 12:00:00', 'reactive'),
  ], { windowEnd: end });
  const rows = core.enrichData(core.normalizeCallRecords([
    callAt('0901', '2026-09-01 09:00:00', 10),   // chua bao gio bi khoa
    callAt('0902', '2026-09-02 09:00:00', 10),   // co trong log block
  ]), {});

  const all = core.computeLoadVsBlockRisk(tl, rows, { windowEnd: end });
  assert.equal(all.observations, 2);
  assert.equal(all.excludedNeverBlocked, 0);

  const elig = core.computeLoadVsBlockRisk(tl, rows, { windowEnd: end, eligibleOnly: true });
  assert.equal(elig.observations, 1);           // chi con 0902
  assert.equal(elig.excludedNeverBlocked, 1);
  assert.equal(elig.eligibleOnly, true);
});

test('computeBlockPrecursors — khong du tach bach thi hasSignal phai la false', () => {
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-05 12:00:00', 'block'),
  ], { windowEnd: end });
  // luu luong deu nhau truoc va sau -> khong co gi phan biet
  const raw = [];
  for(let d = 1; d <= 8; d++)
    for(let h = 0; h < 6; h++)
      raw.push(callAt('0901', `2026-09-0${d} 0${h}:00:00`, 20, '09120000' + h));
  const r = core.computeBlockPrecursors(tl, core.enrichData(core.normalizeCallRecords(raw), {}),
                                        { windowHours: 24, minCases: 1 });
  assert.ok(r.cases >= 1);
  assert.equal(r.hasSignal, false);            // khong duoc bao co tin hieu
  assert.deepEqual(r.signalMetrics, []);
});

test('computeBlockPrecursors — cua so doi chung khong duoc lay tu luc dang bi khoa', () => {
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-02 00:00:00', 'block'),   // chet han tu 02/09
  ], { windowEnd: end });
  const raw = [];
  for(let d = 1; d <= 9; d++) raw.push(callAt('0901', `2026-09-0${d} 10:00:00`, 0));
  const r = core.computeBlockPrecursors(tl, core.enrichData(core.normalizeCallRecords(raw), {}),
                                        { windowHours: 24 });
  // moi thoi diem tu 02/09 tro di deu nam trong khoang bi khoa -> khong control nao
  assert.equal(r.controls, 0);
});

test('computeBlockPrecursors — "mau qua nho" phai tach khoi "da do, khong thay gi"', () => {
  // Bug that: gop hai ket luan lam mot sinh ra cau "khong chi so nao dat nguong"
  // ngay ben canh mot bang day chi so vuot nguong.
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-05 12:00:00', 'block'),
    E('0901', 'VT', '2026-09-05 18:00:00', 'reactive'),
  ], { windowEnd: end });
  const raw = [];
  // truoc block: khong ket noi cuoc nao
  for(let h = 0; h < 20; h++) raw.push(callAt('0901', `2026-09-05 ${String(h % 12).padStart(2,'0')}:30:00`, 0));
  // doi chung: ket noi tot NHUNG PHAI DAO DONG giua cac ngay — neu moi cua so
  // giong het nhau thi do lech chuan = 0, pooled SD = 0 va d = 0 cho tat ca.
  for(let d = 1; d <= 4; d++)
    for(let h = 0; h < 20; h++)
      raw.push(callAt('0901', `2026-09-0${d} ${String(h % 12).padStart(2,'0')}:30:00`,
                      h < 12 + d ? 40 + d * 5 : 0));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});

  const r = core.computeBlockPrecursors(tl, rows, { windowHours: 24, minCases: 30 });
  assert.ok(r.cases < 30);
  assert.equal(r.insufficientSample, true);
  assert.equal(r.hasSignal, false);
  // co chi so vuot nguong -> khong duoc noi "khong chi so nao dat nguong"
  assert.ok(r.metrics.some(m => m.absD >= 0.5),
    'fixture phai sinh it nhat mot chi so manh de bat duoc mau thuan');

  // du mau thi moi duoc ket luan
  const r2 = core.computeBlockPrecursors(tl, rows, { windowHours: 24, minCases: 1 });
  assert.equal(r2.insufficientSample, false);
  assert.equal(r2.hasSignal, true);
});

// ===== Nguyen tac don / kep truoc khi khoa =====

test('computeBlockSignalPatterns — nguong lay tu PHAN VI DOI CHUNG, khong dat tay', () => {
  const end = Date.parse('2026-09-20T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-10 12:00:00', 'block'),
    E('0901', 'VT', '2026-09-10 18:00:00', 'reactive'),
  ], { windowEnd: end });
  const raw = [];
  // doi chung: 2 cuoc/gio, ket noi 30s
  for(let d = 1; d <= 9; d++)
    for(let h = 0; h < 12; h++)
      raw.push(callAt('0901', `2026-09-0${d} ${String(h).padStart(2,'0')}:00:00`, 30));
  // truoc block: quay so day dac hon han
  for(let m = 0; m < 40; m++)
    raw.push(callAt('0901', `2026-09-10 ${String(6 + Math.floor(m/10)).padStart(2,'0')}:${String((m%10)*6).padStart(2,'0')}:00`, 30));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});

  const r = core.computeBlockSignalPatterns(tl, rows, { windowHours: 6, minCases: 1 });
  assert.ok(r.cases >= 1 && r.controls >= 1);
  assert.ok(r.thresholds.callsPerHourHi > 0, 'ngưỡng tần suất phải suy từ dữ liệu');
  assert.equal(r.thresholds.hiPercentile, 80);
  assert.equal(r.thresholds.loPercentile, 20);
  // tong phan bo phai bang 100%
  const sum = r.distribution.reduce((s, d) => s + d.casePct, 0);
  assert.ok(Math.abs(sum - 100) < 0.001);
});

test('computeBlockSignalPatterns — bao ngay khi nguong thoi luong bi suy bien ve 0', () => {
  const end = Date.parse('2026-09-20T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-10 12:00:00', 'block'),
  ], { windowEnd: end });
  const raw = [];
  // phan lon cua so doi chung KHONG noi duoc cuoc nao -> p20 cua avgBillsec = 0
  for(let d = 1; d <= 9; d++)
    for(let h = 0; h < 12; h++)
      raw.push(callAt('0901', `2026-09-0${d} ${String(h).padStart(2,'0')}:00:00`, 0));
  // phai co cuoc trong 6h ngay truoc block, khong thi khong sinh case nao
  for(let h = 6; h < 12; h++) raw.push(callAt('0901', `2026-09-10 ${String(h).padStart(2,'0')}:00:00`, 0));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});
  const r = core.computeBlockSignalPatterns(tl, rows, { windowHours: 6, minCases: 1 });
  assert.equal(r.thresholds.avgBillsecLo, 0);
  assert.equal(r.thresholds.durationDegenerate, true);
});

test('computeBlockSignalPatterns — luon tinh song song doi chung de co lift', () => {
  const end = Date.parse('2026-09-20T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-10 12:00:00', 'block'),
  ], { windowEnd: end });
  const raw = [];
  for(let d = 1; d <= 9; d++)
    for(let h = 0; h < 12; h++) raw.push(callAt('0901', `2026-09-0${d} ${String(h).padStart(2,'0')}:00:00`, 30));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});
  const r = core.computeBlockSignalPatterns(tl, rows, { windowHours: 6, minCases: 1 });
  // moi dong phai co ca hai phia; khong co doi chung thi % truoc khoa vo nghia
  r.distribution.forEach(d=>{
    assert.equal(typeof d.casePct, 'number');
    assert.equal(typeof d.controlPct, 'number');
  });
  assert.ok(r.combos.every(c => typeof c.controlPct === 'number'));
});

test('computeBlockSignalPatterns — thieu case hoac control thi bao insufficientSample', () => {
  const end = Date.parse('2026-09-20T00:00:00');
  const tl = core.buildCidTimeline([], { windowEnd: end });   // khong co block nao
  const rows = core.enrichData(core.normalizeCallRecords([
    callAt('0901', '2026-09-10 10:00:00', 30),
  ]), {});
  const r = core.computeBlockSignalPatterns(tl, rows, { windowHours: 6 });
  assert.equal(r.cases, 0);
  assert.equal(r.insufficientSample, true);
  assert.deepEqual(r.distribution, []);
});

test('computeRoutingLeaks — khong dung mang `hits` nua, chi giu so lieu', () => {
  // Tren du lieu that mang do len toi 74.339 phan tu / 19,2 MB ma giao dien
  // khong hien thi phan tu nao.
  const end = Date.parse('2026-09-03T00:00:00');
  const tl = core.buildCidTimeline([
    E('0902', 'VT', '2026-09-01 10:00:00', 'block'),
  ], { windowEnd: end });
  const rows = core.enrichData(core.normalizeCallRecords([
    { caller_id_number: '0902', telco: 'Viettel', start_stamp: '2026-09-01 11:00:00',
      billsec: 0, hangup_cause: 'NO_USER_RESPONSE' },
    { caller_id_number: '0902', telco: 'Viettel', start_stamp: '2026-09-01 12:00:00',
      billsec: 0, hangup_cause: 'NO_USER_RESPONSE' },
  ]), {});

  const r = core.computeRoutingLeaks(tl, rows, { windowEnd: end });
  assert.equal(r.hitCount, 2);
  assert.equal(r.hits, undefined);        // khong con tra ve mang day du
  assert.deepEqual(r.sample, []);         // mac dinh khong giu mau nao

  // van lay duoc vai dong vi du khi can soi
  const r2 = core.computeRoutingLeaks(tl, rows, { windowEnd: end, sampleLimit: 1 });
  assert.equal(r2.sample.length, 1);
  assert.equal(r2.sample[0].cid, '0902');
});

test('computeDeadNumberLoss — dung lai nen tu leaks, khong quet lai CDR', () => {
  const end = Date.parse('2026-09-04T00:00:00');   // khoa 62h > moc chet 48h
  const tl = core.buildCidTimeline([
    E('0902', 'VT', '2026-09-01 10:00:00', 'block'),
  ], { windowEnd: end });
  const call = (caller, stamp, billsec) => ({
    caller_id_number: caller, telco: 'Viettel', start_stamp: stamp, billsec,
    hangup_cause: billsec ? 'NORMAL_CLEARING' : 'NO_USER_RESPONSE',
  });
  const rows = [];
  for(let i = 0; i < 10; i++) rows.push(call('0901', '2026-09-01 08:0' + i + ':00', i < 5 ? 60 : 0));
  for(let i = 0; i < 4; i++)  rows.push(call('0902', '2026-09-03 11:0' + i + ':00', 0));
  const enriched = core.enrichData(core.normalizeCallRecords(rows), {});

  const auto = core.computeDeadNumberLoss(tl, enriched, { windowEnd: end, minBaseCalls: 5 });
  const leaks = core.computeRoutingLeaks(tl, enriched, { windowEnd: end });
  const reused = core.computeDeadNumberLoss(tl, enriched, { windowEnd: end, minBaseCalls: 5, leaks });

  // truyen leaks vao hay de tu tinh deu phai ra y het nhau
  assert.deepEqual(reused, auto);
  assert.equal(auto.baseCalls, 10);
  assert.equal(auto.baseConnectRate, 50);
  assert.equal(auto.baseAvgBillsec, 60);
  assert.equal(auto.lostConnections, 2);
});

test('buildPrecursorWindows — dung mot lan, dung chung cho ca hai phep phan tich', () => {
  const end = Date.parse('2026-09-20T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-10 12:00:00', 'block'),
    E('0901', 'VT', '2026-09-10 18:00:00', 'reactive'),
  ], { windowEnd: end });
  const raw = [];
  for(let d = 1; d <= 9; d++)
    for(let h = 0; h < 12; h++) raw.push(callAt('0901', `2026-09-0${d} ${String(h).padStart(2,'0')}:00:00`, 30));
  for(let h = 6; h < 12; h++) raw.push(callAt('0901', `2026-09-10 ${String(h).padStart(2,'0')}:00:00`, 30));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});
  const opts = { windowHours: 6, windowEnd: end, minCases: 1 };

  const windows = core.buildPrecursorWindows(tl, rows, opts);
  assert.ok(windows.caseWindows.length >= 1);
  assert.ok(windows.controlWindows.length >= 1);

  // ket qua phai y het du dung cua so truyen vao hay de tu dung
  const a1 = core.computeBlockPrecursors(tl, rows, opts);
  const a2 = core.computeBlockPrecursors(tl, rows, { ...opts, windows });
  assert.deepEqual(a2, a1);
  const b1 = core.computeBlockSignalPatterns(tl, rows, opts);
  const b2 = core.computeBlockSignalPatterns(tl, rows, { ...opts, windows });
  assert.deepEqual(b2, b1);
});

// ===== Ngay hoat dong + tin hieu theo tung account =====

test('countActiveDays — ngay lich khac ngay CO luu luong', () => {
  const raw = [];
  // 3 ngay binh thuong 100 cuoc/ngay
  for(const d of ['01','02','03'])
    for(let i = 0; i < 100; i++) raw.push(callAt('0901', `2026-09-${d} 10:${String(i%60).padStart(2,'0')}:00`, 20));
  // 1 ngay gan nhu chet (2 cuoc)
  raw.push(callAt('0901', '2026-09-04 10:00:00', 20));
  raw.push(callAt('0901', '2026-09-04 10:01:00', 20));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});

  const a = core.countActiveDays(rows);
  assert.equal(a.calendarDays, 4);
  assert.equal(a.activeDays, 3);              // ngay 04 khong tinh
  assert.deepEqual(a.deadDays, ['2026-09-04']);
});

test('computeSignalsByAccount — tach theo account, gop lai co the lam loang tin hieu', () => {
  const end = Date.parse('2026-09-20T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901', 'VT', '2026-09-10 12:00:00', 'block'),
    E('0901', 'VT', '2026-09-10 18:00:00', 'reactive'),
    E('0902', 'VT', '2026-09-10 12:00:00', 'block'),
    E('0902', 'VT', '2026-09-10 18:00:00', 'reactive'),
  ], { windowEnd: end });

  const mk = (caller, acc, stamp, billsec) => ({
    caller_id_number: caller, account_name: acc, telco: 'Viettel',
    start_stamp: stamp, billsec, destination_number: '09120000' + (billsec % 9),
    hangup_cause: billsec ? 'NORMAL_CLEARING' : 'NO_USER_RESPONSE',
  });
  const raw = [];
  for(let d = 1; d <= 9; d++)
    for(let h = 0; h < 12; h++){
      raw.push(mk('0901', 'AccA', `2026-09-0${d} ${String(h).padStart(2,'0')}:00:00`, 30));
      raw.push(mk('0902', 'AccB', `2026-09-0${d} ${String(h).padStart(2,'0')}:00:00`, 30));
    }
  for(let h = 6; h < 12; h++){
    raw.push(mk('0901', 'AccA', `2026-09-10 ${String(h).padStart(2,'0')}:00:00`, 30));
    raw.push(mk('0902', 'AccB', `2026-09-10 ${String(h).padStart(2,'0')}:00:00`, 30));
  }
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});

  const r = core.computeSignalsByAccount(tl, rows, { windowHours: 6, windowEnd: end, minCases: 1 });
  assert.equal(r.accounts.length, 2);
  assert.deepEqual(r.accounts.map(a => a.account).sort(), ['AccA', 'AccB']);
  r.accounts.forEach(a=>{
    assert.ok(a.calls > 0);
    assert.ok(a.activeDays > 0);
    assert.equal(typeof a.hasSignal, 'boolean');
    // moi account phai duoc do rieng, khong dung lai ket qua cua nhau
    assert.ok(a.cases >= 1);
  });
});

test('computeSignalsByAccount — account khong co ten thi gom vao Unknown, khong bi mat', () => {
  const end = Date.parse('2026-09-20T00:00:00');
  const tl = core.buildCidTimeline([E('0901', 'VT', '2026-09-10 12:00:00', 'block')], { windowEnd: end });
  const rows = core.enrichData(core.normalizeCallRecords([
    { caller_id_number: '0901', telco: 'Viettel', start_stamp: '2026-09-10 10:00:00', billsec: 10 },
  ]), {});
  const r = core.computeSignalsByAccount(tl, rows, { windowHours: 6, windowEnd: end });
  assert.equal(r.accounts.length, 1);
  assert.ok(r.accounts[0].account);   // co nhan, khong phai chuoi rong
});

test('downsampleSeriesMin — giu day, khong che mat dot tut', () => {
  const x = [], y = [];
  for(let i = 0; i < 100; i++){ x.push(i); y.push(100); }
  y[37] = 5;                                  // mot dot tut duy nhat
  const d = core.downsampleSeriesMin(x, y, 10);
  assert.ok(d.x.length <= 10);
  assert.equal(Math.min(...d.y), 5, 'dot tut phai con lai sau khi rut gon');
  assert.ok(d.x.includes(37), 'phai giu dung moc thoi gian cua day');

  // duoi nguong thi tra ve nguyen ban
  const small = core.downsampleSeriesMin([1,2,3], [9,8,7], 10);
  assert.deepEqual(small, { x:[1,2,3], y:[9,8,7] });
});

test('downsampleSeriesMax van giu dinh — hai ham khong lan nhau', () => {
  const x = [], y = [];
  for(let i = 0; i < 100; i++){ x.push(i); y.push(50); }
  y[37] = 5; y[62] = 95;
  assert.equal(Math.min(...core.downsampleSeriesMin(x, y, 10).y), 5);
  assert.equal(Math.max(...core.downsampleSeriesMax(x, y, 10).y), 95);
});

test('CID lifecycle nâng cao — survival, tái khóa và biến động kho', () => {
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901','VT','2026-09-01 00:00:00','block'),
    E('0901','VT','2026-09-01 02:00:00','reactive'),
    E('0901','VT','2026-09-01 05:00:00','block'),
    E('0901','VT','2026-09-01 06:00:00','reactive'),
    E('0902','MB','2026-09-02 00:00:00','block'),
  ], {windowEnd:end});
  const survival = core.computeCidRecoverySurvival(tl,[1,3,48]);
  assert.equal(survival.series[0].name,'Tất cả');
  assert.equal(survival.series[0].total,3);
  assert.ok(survival.series[0].unrecoveredPct[0] >= survival.series[0].unrecoveredPct[1]);

  const reblock = core.computeCidReblockStats(tl,[1,6,24]);
  const all = reblock.rows.find(r=>r.name==='Tất cả');
  assert.equal(all.recovered,2);
  assert.equal(all.windows.find(w=>w.hour===6).reblocked,1);

  const trend = core.computeCidInventoryTrend(tl,{windowStart:Date.parse('2026-09-01T00:00:00'),windowEnd:end});
  assert.ok(trend.length>=9);
  assert.equal(trend[0].blocks,2);
  assert.ok(trend.some(d=>d.crossed48h===1));
});

test('CID lifecycle nâng cao — hàng đợi hành động và so sánh dimension', () => {
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901','VT','2026-09-01 00:00:00','block'),
    E('0902','MB','2026-09-08 00:00:00','block'),
  ], {windowEnd:end});
  const rows = core.enrichData(core.normalizeCallRecords([
    {account_id:'A1',caller_id_number:'0901',destination_number:'d1',start_stamp:'2026-09-03 00:00:00',billsec:0,duration:0,hangup_cause:'NO_ROUTE_DESTINATION',uuid:'q1'},
    {account_id:'A1',caller_id_number:'0901',destination_number:'d2',start_stamp:'2026-09-04 00:00:00',billsec:20,duration:30,hangup_cause:'NORMAL_CLEARING',uuid:'q2'},
    {account_id:'A2',caller_id_number:'0902',destination_number:'d3',start_stamp:'2026-09-09 00:00:00',billsec:0,duration:0,hangup_cause:'NO_ROUTE_DESTINATION',uuid:'q3'},
  ]),{}, {'0901':{gateway:'GW1'},'0902':{gateway:'GW2'}});
  const queue = core.computeCidActionQueue(tl,rows);
  assert.equal(queue.length,2);
  assert.equal(queue[0].cid,'0901');
  assert.equal(queue[0].priority,'Khẩn cấp');
  assert.equal(queue[0].gateway,'GW1');
  const gateways = core.computeCidDimensionComparison(tl,rows,'gateway');
  assert.deepEqual(gateways.map(x=>x.name).sort(),['GW1','GW2']);
  assert.equal(gateways.find(x=>x.name==='GW1').stillBlockedPct,100);
});

test('computeCidActionQueue — routing khoa song song la 1 viec, chi dem cuoc cung nha mang', () => {
  const end = Date.parse('2026-09-10T00:00:00');
  const tl = core.buildCidTimeline([
    E('0901','VT','2026-09-01 00:00:00','block','R1'),
    E('0901','VT','2026-09-01 01:00:00','block','R2'),   // song song voi R1, khong phai tai khoa
  ], {windowEnd:end});
  const call = (telco, stamp) => ({caller_id_number:'0901', telco, start_stamp:stamp, billsec:0, hangup_cause:'NO_USER_RESPONSE'});
  const rows = core.enrichData(core.normalizeCallRecords([
    call('Viettel','2026-09-02 00:00:00'), call('Viettel','2026-09-03 00:00:00'), call('Mobi','2026-09-03 00:00:00'),
  ]), {});
  const queue = core.computeCidActionQueue(tl, rows);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].routing, 'R1, R2');
  assert.equal(queue[0].reblockCount, 0);
  assert.equal(queue[0].callsSinceBlock, 2);   // cuoc Mobi khong bi khoa Viettel chan
});

test('computeGatewayMinutes — phút gọi theo gateway, ACD, tỷ trọng và chuỗi theo ngày', () => {
  const rows = [
    { account_id: '1', gateway: 'GW1', date: '2026-10-01', connType: 'Connected', billsec: 120 },
    { account_id: '1', gateway: 'GW1', date: '2026-10-02', connType: 'Connected', billsec: 60 },
    { account_id: '2', gateway: 'GW1', date: '2026-10-02', connType: 'Fail', billsec: 0 },
    { account_id: '2', gateway: 'GW2', date: '2026-10-01', connType: 'Connected', billsec: 6 },
    // cuộc chưa map gateway: không vào bảng, chỉ hạ độ phủ
    { account_id: '2', gateway: '', date: '2026-10-01', connType: 'Connected', billsec: 300 },
  ];
  const res = core.computeGatewayMinutes(rows);
  assert.deepEqual(res.days, ['2026-10-01', '2026-10-02']);
  assert.equal(res.coverage.total, 5);
  assert.equal(res.coverage.matched, 4);
  assert.equal(res.coverage.pct, 80);

  const [gw1, gw2] = res.rows;                 // sắp theo tổng phút giảm dần
  assert.equal(gw1.gateway, 'GW1');
  assert.equal(gw1.minutes, 3);                // 180 giây
  assert.equal(gw1.calls, 3);                  // kể cả cuộc Fail
  assert.equal(gw1.connected, 2);              // phút chỉ tính cuộc đã nghe máy
  assert.equal(gw1.accountCount, 2);
  assert.equal(gw1.acdSec, 90);
  assert.equal(gw1.activeDays, 2);
  assert.equal(gw1.minutesPerDay, 1.5);
  assert.equal(gw1.peakDay, '2026-10-01');
  assert.equal(gw1.peakMinutes, 2);
  assert.equal(gw1.shortCalls, 0);
  assert.equal(gw1.longestSec, 120);
  assert.deepEqual(gw1.series, [2, 1]);

  assert.equal(gw2.gateway, 'GW2');
  assert.equal(gw2.shortCalls, 1);             // < 10 giây
  assert.equal(gw2.shortCallPct, 100);
  assert.deepEqual(gw2.series, [0.1, 0]);      // ngày không có lưu lượng -> 0

  assert.equal(+(gw1.minutesShare + gw2.minutesShare).toFixed(2), 100);
  assert.equal(res.totals.minutes, 3.1);
  assert.equal(res.totals.connected, 3);
  assert.equal(res.totals.gateways, 2);
  // Tổng phút phải khớp cột "Phút gọi" của computeGatewayFail để hai bảng cạnh
  // nhau không ra hai con số khác nhau.
  const fail = core.computeGatewayFail(rows);
  assert.equal(
    +fail.rows.reduce((sum, r) => sum + r.minutes, 0).toFixed(2),
    res.totals.minutes);
});

test('enrichData — gắn gateway/routing_name từ gatewayCidIndex (join qua caller_id_number)', () => {
  const raw = core.normalizeCallRecords([
    { account_id: '548', caller_id_number: '0994345507', destination_number: '0900000001',
      start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:01:00',
      duration: 60, billsec: 40, hangup_cause: 'NORMAL_CLEARING', uuid: 'g1' },
    // 84-prefix trong CDR phải khớp CID dạng 0... trong index
    { account_id: '548', caller_id_number: '842888820733', destination_number: '0900000002',
      start_stamp: '2026-09-03 08:02:00', end_stamp: '2026-09-03 08:02:00',
      duration: 0, billsec: 0, hangup_cause: 'NO_ROUTE_DESTINATION', uuid: 'g2' },
    // CID không có trong index -> gateway rỗng
    { account_id: '548', caller_id_number: '0900999999', destination_number: '0900000003',
      start_stamp: '2026-09-03 08:03:00', end_stamp: '2026-09-03 08:03:30',
      duration: 30, billsec: 20, hangup_cause: 'NORMAL_CLEARING', uuid: 'g3' }
  ]);
  const gwIndex = {
    '0994345507': { account_id: '548', routing_id: '6151', routing_name: 'SIP_MTC_AUTOCALL', gateway: 'GIP2_new', telco_status: { viettel: 'PAUSE' } },
    '02888820733': { account_id: '548', routing_id: '6151', routing_name: 'SIP_MTC_AUTOCALL', gateway: 'Digi_bk', telco_status: {} }
  };
  const enriched = core.enrichData(raw, {}, gwIndex);
  assert.equal(enriched[0].gateway, 'GIP2_new');
  assert.equal(enriched[0].routing_name, 'SIP_MTC_AUTOCALL');
  assert.deepEqual(enriched[0].gw_telco_status, { viettel: 'PAUSE' });
  assert.equal(enriched[1].gateway, 'Digi_bk');       // 84... -> 0... join
  assert.equal(enriched[2].gateway, '');              // ngoài index
  // không truyền index -> không có gateway, không vỡ
  assert.equal(core.enrichData(raw, {})[0].gateway, '');
});

test('computeGatewayByAccount — gộp account×gateway + độ phủ', () => {
  const raw = core.normalizeCallRecords([
    { account_id: '548', caller_id_number: '0994345507', destination_number: '0900000001',
      start_stamp: '2026-09-03 08:00:00', end_stamp: '2026-09-03 08:01:00', duration: 60, billsec: 60, hangup_cause: 'NORMAL_CLEARING', uuid: 'a1' },
    { account_id: '548', caller_id_number: '0994345507', destination_number: '0900000002',
      start_stamp: '2026-09-03 08:01:00', end_stamp: '2026-09-03 08:01:00', duration: 0, billsec: 0, hangup_cause: 'NO_ROUTE_DESTINATION', uuid: 'a2' },
    { account_id: '548', caller_id_number: '0994999999', destination_number: '0900000003',
      start_stamp: '2026-09-03 08:02:00', end_stamp: '2026-09-03 08:02:30', duration: 30, billsec: 20, hangup_cause: 'NORMAL_CLEARING', uuid: 'a3' }
  ]);
  const gwIndex = { '0994345507': { account_id: '548', routing_name: 'SIP_MTC_AUTOCALL', gateway: 'GIP2_new', telco_status: {} } };
  const res = core.computeGatewayByAccount(core.enrichData(raw, {}, gwIndex));
  assert.equal(res.coverage.total, 3);
  assert.equal(res.coverage.matched, 2);
  assert.equal(res.coverage.pct, 66.67);
  const gip = res.rows.find(r => r.gateway === 'GIP2_new');
  assert.equal(gip.total, 2);
  assert.equal(gip.connected, 1);
  assert.equal(gip.fail, 1);
  assert.equal(gip.failPct, 50);
  assert.equal(gip.connectRate, 50);
  const unmapped = res.rows.find(r => r.gateway === '(chưa map)');
  assert.equal(unmapped.total, 1);
  assert.equal(unmapped.mapped, false);
});

test('computeGatewayFail — gộp toàn bộ account theo gateway, xếp Fail% giảm dần', () => {
  const raw = core.normalizeCallRecords([
    // GIP2_new: 2 account, 4 cuộc, 3 fail -> 75%
    { account_id:'548', caller_id_number:'0994345507', destination_number:'d1', start_stamp:'2026-09-03 08:00:00', end_stamp:'2026-09-03 08:00:00', duration:0, billsec:0, hangup_cause:'NO_ROUTE_DESTINATION', uuid:'x1' },
    { account_id:'548', caller_id_number:'0994345507', destination_number:'d2', start_stamp:'2026-09-03 08:01:00', end_stamp:'2026-09-03 08:01:00', duration:0, billsec:0, hangup_cause:'NO_ROUTE_DESTINATION', uuid:'x2' },
    { account_id:'514', caller_id_number:'0994345507', destination_number:'d3', start_stamp:'2026-09-03 08:02:00', end_stamp:'2026-09-03 08:02:00', duration:0, billsec:0, hangup_cause:'NO_ROUTE_DESTINATION', uuid:'x3' },
    { account_id:'514', caller_id_number:'0994345507', destination_number:'d4', start_stamp:'2026-09-03 08:03:00', end_stamp:'2026-09-03 08:03:40', duration:40, billsec:30, hangup_cause:'NORMAL_CLEARING', uuid:'x4' },
    // Digi_bk: 1 account, 2 cuộc, 0 fail -> 0%
    { account_id:'548', caller_id_number:'02888820733', destination_number:'d5', start_stamp:'2026-09-03 08:04:00', end_stamp:'2026-09-03 08:04:30', duration:30, billsec:20, hangup_cause:'NORMAL_CLEARING', uuid:'x5' },
    { account_id:'548', caller_id_number:'02888820733', destination_number:'d6', start_stamp:'2026-09-03 08:05:00', end_stamp:'2026-09-03 08:05:00', duration:12, billsec:0, hangup_cause:'ORIGINATOR_CANCEL', uuid:'x6' },
    // chưa map -> không tính
    { account_id:'999', caller_id_number:'0900999999', destination_number:'d7', start_stamp:'2026-09-03 08:06:00', end_stamp:'2026-09-03 08:06:00', duration:0, billsec:0, hangup_cause:'NO_ROUTE_DESTINATION', uuid:'x7' }
  ]);
  const gwIndex = {
    '0994345507': { gateway:'GIP2_new', routing_name:'R1', telco_status:{} },
    '02888820733': { gateway:'Digi_bk', routing_name:'R2', telco_status:{} }
  };
  const res = core.computeGatewayFail(core.enrichData(raw, {}, gwIndex));
  assert.equal(res.coverage.total, 7);
  assert.equal(res.coverage.matched, 6);
  assert.deepEqual(res.rows.map(r => r.gateway), ['GIP2_new', 'Digi_bk']);  // Fail% giảm dần
  const gip = res.rows[0];
  assert.equal(gip.accountCount, 2);
  assert.equal(gip.total, 4);
  assert.equal(gip.fail, 3);
  assert.equal(gip.failPct, 75);
  assert.equal(gip.connectRate, 25);
  assert.equal(res.rows[1].failPct, 0);
  assert.equal(res.rows[1].accountCount, 1);
});

test('computeGatewayHangupCause — thống kê hangup_cause theo từng gateway', () => {
  const raw = core.normalizeCallRecords([
    { account_id:'548', caller_id_number:'0994345507', destination_number:'d1', start_stamp:'2026-09-03 08:00:00', end_stamp:'2026-09-03 08:00:00', duration:0, billsec:0, hangup_cause:'NO_ROUTE_DESTINATION', uuid:'h1' },
    { account_id:'548', caller_id_number:'0994345507', destination_number:'d2', start_stamp:'2026-09-03 08:01:00', end_stamp:'2026-09-03 08:01:00', duration:0, billsec:0, hangup_cause:'NO_ROUTE_DESTINATION', uuid:'h2' },
    { account_id:'548', caller_id_number:'0994345507', destination_number:'d3', start_stamp:'2026-09-03 08:02:00', end_stamp:'2026-09-03 08:03:00', duration:60, billsec:50, hangup_cause:'NORMAL_CLEARING', uuid:'h3' },
    { account_id:'548', caller_id_number:'02888820733', destination_number:'d4', start_stamp:'2026-09-03 08:04:00', end_stamp:'2026-09-03 08:04:20', duration:20, billsec:0, hangup_cause:'ORIGINATOR_CANCEL', uuid:'h4' },
    { account_id:'999', caller_id_number:'0900999999', destination_number:'d5', start_stamp:'2026-09-03 08:05:00', end_stamp:'2026-09-03 08:05:00', duration:0, billsec:0, hangup_cause:'NO_ROUTE_DESTINATION', uuid:'h5' }
  ]);
  const gwIndex = {
    '0994345507': { gateway:'GIP2_new', routing_name:'R1', telco_status:{} },
    '02888820733': { gateway:'Digi_bk', routing_name:'R2', telco_status:{} }
  };
  const res = core.computeGatewayHangupCause(core.enrichData(raw, {}, gwIndex));
  assert.equal(res.coverage.total, 5);
  assert.equal(res.coverage.matched, 4);
  const route = res.rows.find(r => r.gateway === 'GIP2_new' && r.hangup_cause === 'NO_ROUTE_DESTINATION');
  assert.equal(route.total, 2);
  assert.equal(route.gatewayTotal, 3);
  assert.equal(route.sharePct, 66.67);
  assert.equal(route.fail, 2);
  assert.equal(route.failSharePct, 66.67);
  assert.equal(route.failPct, 100);
  const normal = res.rows.find(r => r.gateway === 'GIP2_new' && r.hangup_cause === 'NORMAL_CLEARING');
  assert.equal(normal.connected, 1);
  const cancel = res.rows.find(r => r.gateway === 'Digi_bk' && r.hangup_cause === 'ORIGINATOR_CANCEL');
  assert.equal(cancel.cancelled, 1);
});

test('excelCellMatch — lọc cột kiểu Excel (chữ / toán tử số / khoảng)', () => {
  // chữ: chứa chuỗi, không phân biệt hoa/thường
  assert.equal(core.excelCellMatch('HNI_IMAP_VBN', 'imap', false), true);
  assert.equal(core.excelCellMatch('HNI_IMAP_VBN', 'xyz', false), false);
  assert.equal(core.excelCellMatch('bất kỳ', '', false), true);          // rỗng -> qua hết
  // số: toán tử
  assert.equal(core.excelCellMatch(13.88, '>10', true), true);
  assert.equal(core.excelCellMatch(13.88, '>20', true), false);
  assert.equal(core.excelCellMatch(80, '>=80', true), true);
  assert.equal(core.excelCellMatch(50, '<50', true), false);
  assert.equal(core.excelCellMatch(0, '=0', true), true);
  // số: khoảng a-b (kể cả đảo cận)
  assert.equal(core.excelCellMatch(15, '10-20', true), true);
  assert.equal(core.excelCellMatch(25, '10-20', true), false);
  assert.equal(core.excelCellMatch(15, '20-10', true), true);
  // số: không toán tử -> so chuỗi trên giá trị hiển thị
  assert.equal(core.excelCellMatch(13.88, '13', true), true);
  // rowPassesColFilters: AND nhiều cột
  const row = { gateway:'GIP2_new', failPct: 42, total: 500 };
  const num = new Set(['failPct','total']);
  assert.equal(core.rowPassesColFilters(row, { gateway:'gip', failPct:'>40' }, num), true);
  assert.equal(core.rowPassesColFilters(row, { gateway:'gip', failPct:'>50' }, num), false);
  assert.equal(core.rowPassesColFilters(row, {}, num), true);
});

test('computeGatewayFailTimeline — Fail% theo gateway × bucket, đứt đoạn khi rỗng', () => {
  const gwIndex = {
    '0994345507': { gateway: 'GIP2_new', routing_name: 'R', telco_status: {} },
    '02888820733': { gateway: 'Digi_bk', routing_name: 'R', telco_status: {} }
  };
  const mk = (cid, ts, hc, uuid) => ({ account_id:'548', caller_id_number:cid, destination_number:'0900000001',
    start_stamp: ts, end_stamp: ts, duration: hc==='NORMAL_CLEARING'?30:0, billsec: hc==='NORMAL_CLEARING'?20:0,
    hangup_cause: hc, uuid });
  const raw = core.normalizeCallRecords([
    mk('0994345507', '2026-09-05 09:00:00', 'NORMAL_CLEARING', 't1'),
    mk('0994345507', '2026-09-05 09:10:00', 'NO_ROUTE_DESTINATION', 't2'),  // cùng bucket 09:00
    mk('0994345507', '2026-09-05 10:05:00', 'NO_ROUTE_DESTINATION', 't3'),  // bucket 10:00
    mk('02888820733', '2026-09-05 09:20:00', 'NORMAL_CLEARING', 't4'),      // Digi_bk bucket 09:00
    { account_id:'548', caller_id_number:'0900999999', destination_number:'0900000001',
      start_stamp:'2026-09-05 09:30:00', end_stamp:'2026-09-05 09:30:00', duration:0, billsec:0,
      hangup_cause:'NO_ROUTE_DESTINATION', uuid:'t5' }  // chưa map -> bỏ
  ]);
  const tl = core.computeGatewayFailTimeline(core.enrichData(raw, {}, gwIndex), 30);
  assert.equal(tl.bucketMin, 30);
  assert.equal(tl.buckets.length, 2);   // gộp 30 phút: {09:00, 10:00}
  const gip = tl.series.find(s => s.gateway === 'GIP2_new');
  const digi = tl.series.find(s => s.gateway === 'Digi_bk');
  // bucket đầu (09:00): GIP có 2 cuộc, 1 fail -> 50
  assert.equal(gip.failPct[0], 50);
  // bucket có 10:05 cho GIP -> 100; Digi không có cuộc -> null (đứt đoạn)
  const idx10 = tl.buckets.findIndex(b => new Date(b).getHours() === 10);
  assert.equal(gip.failPct[idx10], 100);
  assert.equal(digi.failPct[idx10], null);
});

test('computeGatewayBlockReconcile — đối chiếu PAUSE/ON với Fail thực tế', () => {
  const gwIndex = {
    // CID này khai PAUSE cho Viettel
    '0994345507': { gateway: 'GIP2_new', routing_name: 'R', telco_status: { viettel:'PAUSE', mobi:'ON', vina:'ON', other:'ON' } },
    // CID này khai ON hết
    '02888820733': { gateway: 'Digi_bk', routing_name: 'R', telco_status: { viettel:'ON', mobi:'ON', vina:'ON', other:'ON' } }
  };
  const mk = (cid, telco, hc, uuid) => ({ account_id:'548', caller_id_number:cid, destination_number:'0900000001',
    start_stamp:'2026-09-05 09:00:00', end_stamp:'2026-09-05 09:00:00',
    duration: hc==='NORMAL_CLEARING'?30:0, billsec: hc==='NORMAL_CLEARING'?20:0, hangup_cause:hc, uuid, telco });
  const raw = core.normalizeCallRecords([
    mk('0994345507', 'VIETTEL', 'NO_ROUTE_DESTINATION', 'r1'),   // PAUSE + Fail -> khớp
    mk('0994345507', 'VIETTEL', 'NO_ROUTE_DESTINATION', 'r2'),   // PAUSE + Fail
    mk('0994345507', 'VIETTEL', 'NORMAL_CLEARING', 'r3'),        // PAUSE + Connected (1/3 = 33% >=20 -> "export có thể cũ")
    mk('02888820733', 'VIETTEL', 'NO_ROUTE_DESTINATION', 'r4'),  // ON + Fail
    mk('02888820733', 'VIETTEL', 'NO_ROUTE_DESTINATION', 'r5'),  // ON + Fail (2/2 = 100% >=50 -> "nghi bị chặn")
    mk('02888820733', 'VIETTEL', 'CALL_REJECTED', 'r6'),
    mk('02888820733', 'VIETTEL', 'CALL_REJECTED', 'r7'),
  ]);
  const rec = core.computeGatewayBlockReconcile(core.enrichData(raw, {}, gwIndex));
  const pause = rec.find(m => m.gateway === 'GIP2_new' && m.telco === 'viettel');
  assert.equal(pause.declared, 'PAUSE');
  assert.equal(pause.total, 3);
  assert.equal(pause.fail, 2);
  assert.equal(pause.connPct, 33.33);
  assert.match(pause.verdict, /export có thể cũ/);
  const on = rec.find(m => m.gateway === 'Digi_bk' && m.telco === 'viettel');
  assert.equal(on.declared, 'ON');
  assert.equal(on.failPct, 50);
  assert.equal(on.cidBlockedPct, 50);
  assert.match(on.verdict, /CID bị khóa cao/);
});

test('currentCidBlocked — trạng thái nhà mạng hiện tại ghi đè lịch sử sự kiện', () => {
  const index = {
    '0327816379': { telco_status: { viettel:'ON' } },
    '0327821786': { telco_status: { viettel:'OFF' } },
    '0327842399': { telco_status: { viettel:'PAUSE' } }
  };
  assert.equal(core.currentCidBlocked('0327816379', 'VT', index, true), false);
  assert.equal(core.currentCidBlocked('0327821786', 'Viettel', index, false), true);
  assert.equal(core.currentCidBlocked('0327842399', 'VT', index, false), true);
  assert.equal(core.currentCidBlocked('0900000000', 'VT', index, true), true);
});

test('countCurrentPausedCids — đếm snapshot PAUSE hiện tại theo account', () => {
  const index = {
    '0327819739': { account_id:'388', telco_status:{ viettel:'PAUSE', mobi:'OFF' } },
    '0327864539': { account_id:'388', telco_status:{ viettel:'pause', mobi:'PAUSE' } },
    '0327816379': { account_id:'388', telco_status:{ viettel:'ON', mobi:'OFF' } },
    '0900000001': { account_id:'999', telco_status:{ viettel:'PAUSE' } }
  };
  assert.equal(core.countCurrentPausedCids(index, ['388']), 2);
  assert.equal(core.countCurrentPausedCids(index, []), 3);
  assert.equal(core.countCurrentPausedCids({}, ['388']), null);
});

test('buildLlmContext — chỉ giữ trường liên quan tab, cắt top-N mảng lớn', () => {
  const bigTopDest = Array.from({ length: 50 }, (_, i) => ({ dn: `09${i}`, total: i, con: 0, fail: i }));
  const bigEvents = Array.from({ length: 100 }, (_, i) => ({ id: i }));
  const cube = {
    meta: { rows: 10 },
    overview: { connectRate: 50 },
    byPrefix: { _090: { total: 1 } },
    topDest: bigTopDest,
    retryPattern: { events: bigEvents, accArr: [] },
    gatewayFail: { some: 'thing' } // chỉ thuộc tab advanced
  };
  const quality = core.buildLlmContext(cube, 'quality');
  assert.ok(quality.meta && quality.overview && quality.topDest);
  assert.equal(quality.topDest.length, 20);
  // Sắp giảm dần theo total — CID có total lớn nhất (49) phải đứng đầu.
  assert.equal(quality.topDest[0].total, 49);
  assert.equal(quality.topDest[0].dn, '[redacted]');
  assert.equal(quality.gatewayFail, undefined); // không thuộc tab quality

  const time = core.buildLlmContext(cube, 'time');
  assert.equal(time.retryPattern.events.length, 20);
  assert.equal(time.retryPattern.eventsTotalCount, 100);
  assert.equal(time.topDest, undefined); // topDest không thuộc tab time

  const attemptStats = core.computeAttemptStats(core.enrichData(Array.from({ length: 70 }, (_, i) => ({
    destination_number: '091', caller_id_number: `02${i}`, start_stamp: `2026-${i < 35 ? 10 : 11}-${String(i % 30 + 1).padStart(2, '0')} 10:00:00`
  })), {}));
  const withAttempt = core.buildLlmContext({ ...cube, attemptStats }, 'time').attemptStats;
  assert.equal(withAttempt.byHour, undefined);
  assert.equal(withAttempt.byDay.length, 50);
  assert.deepEqual(withAttempt.byDay[49], attemptStats.byDay[59]);
  assert.equal(withAttempt.byCaller.length, 20);
  assert.equal(withAttempt.byCaller[0].cid, '[redacted]');

  assert.equal(core.buildLlmContext(null, 'overview'), null);
});

test('buildLlmContext — rút gọn chuỗi đồng thời và giữ dưới trần kích thước', () => {
  const n = 20000;
  const base = Date.UTC(2026, 8, 22, 1, 0, 0);
  const times = Array.from({ length: n }, (_, i) => base + i * 30000);
  const y = times.map((_, i) => (i === 12345 ? 99 : i % 7));
  const series = { all: { times, xISO: times.map(t => core.localISODateTime ? core.localISODateTime(t) : null),
    keys: ['A', 'B'], series: { A: { y }, B: { y: y.map(v => v ? 1 : 0) } }, totalY: y,
    peaks: { A: 99, B: 1 }, peakAt: { A: times[12345], B: times[1] }, systemPeak: 99, systemPeakAt: times[12345] } };
  const cube = {
    meta: { rows: n }, overview: { totalCalls: n },
    concurrency: series,
    nested: { deep: { values: Array.from({ length: 5000 }, (_, i) => i) } },
    huge: Array.from({ length: 40 }, (_, i) => ({ id: i, blob: 'x'.repeat(1900) })).reduce((o, v) => { o['k' + v.id] = v; return o; }, {})
  };
  cube.huge2 = JSON.parse(JSON.stringify(cube.huge)); cube.huge3 = JSON.parse(JSON.stringify(cube.huge));
  for (let i = 0; i < 6; i++) cube['wide' + i] = JSON.parse(JSON.stringify(cube.huge));
  const out = core.buildLlmContext(cube, '__all__', {});
  const text = JSON.stringify(out);
  assert.ok(text.length <= 400000 + 2000, `context ${text.length} ký tự`);
  const c = out.concurrency.all;
  assert.equal(c.times, undefined);
  assert.equal(c.systemPeak, 99);
  assert.equal(Math.max(...c.peakTimeline.points.map(p => p.peak)), 99);
  assert.equal(c.peakByHourOfDay.length, 24);
  assert.equal(out.nested.deep.values._numericSeries, 5000);
  assert.equal(out.nested.deep.values.max, 4999);
  assert.ok(out._omittedDomains && Object.keys(out._omittedDomains).length > 0);
  assert.equal(out.meta.rows, n);
});

test('buildLlmContext — extra gộp thêm vào context (vd dữ liệu CID rời cube)', () => {
  const out = core.buildLlmContext({ meta: {} }, 'cid', {
    cidSummary: { locked: 3, cid: '0901234567', nested: { destination: '0912345678' } }
  });
  assert.deepEqual(out.cidSummary, {
    locked: 3, cid: '[redacted]', nested: { destination: '[redacted]' }
  });
});

test('buildLlmContext — chế độ AI toàn DB đọc mọi miền nhưng vẫn là cube đã lọc', () => {
  const cube = {
    meta: { rows: 7 }, overview: { totalCalls: 7 },
    gatewayFail: [{ gateway: 'GW1', total: 7 }],
    billing: { total: 1000 }
  };
  const out = core.buildLlmContext(cube, '__all__', { activeTab: 'overview' });
  assert.equal(out._contextMode, 'all-filtered-database-domains');
  assert.equal(out.meta.rows, 7);
  assert.equal(out.gatewayFail[0].gateway, 'GW1');
  assert.equal(out.billing.total, 1000);
  assert.equal(out.activeTab, 'overview');
});

test('filterCallDetails — kết hợp status + account_id + gateway key + ngày/giờ', () => {
  const raw = [
    { account_id: 'A1', caller_id_number: '0901', destination_number: 'd1', start_stamp: '2026-09-03 08:00:00', duration: 0, billsec: 0, hangup_cause: 'NO_ROUTE_DESTINATION', uuid: 'd1' },
    { account_id: 'A1', caller_id_number: '0901', destination_number: 'd2', start_stamp: '2026-09-03 08:30:00', duration: 30, billsec: 20, hangup_cause: 'NORMAL_CLEARING', uuid: 'd2' },
    { account_id: 'A2', caller_id_number: '0902', destination_number: 'd3', start_stamp: '2026-09-03 09:00:00', duration: 30, billsec: 20, hangup_cause: 'NORMAL_CLEARING', uuid: 'd3' },
    { account_id: 'A2', caller_id_number: '0903', destination_number: 'd4', start_stamp: '2026-09-04 09:00:00', duration: 0, billsec: 0, hangup_cause: 'NO_ROUTE_DESTINATION', uuid: 'd4' }
  ];
  const rows = core.enrichData(core.normalizeCallRecords(raw), { A1: '<same>', A2: '<same>' }, {
    '0901': { gateway: 'GW-1' }, '0902': { gateway: 'GW-2' }
  });
  const params = { startDate: '2026-09-03', endDate: '2026-09-03', startTime: '08:15', endTime: '09:15', accountIds: ['A2'], statuses: ['Connected'], gatewayKey: 'GW-2' };
  const result = core.queryCallDetails(rows, params, 0, 25);
  assert.equal(result.total, 1);
  assert.equal(result.rows[0].uuid, 'd3');
  assert.equal(result.rows[0].account_name, '<same>');
});

test('queryCallDetails — gateway chưa map, zero result và phân trang', () => {
  const rows = core.enrichData(core.normalizeCallRecords([
    { account_id: 'A', caller_id_number: '0901', start_stamp: '2026-09-03 08:00:00', duration: 0, billsec: 0, hangup_cause: 'NO_ROUTE_DESTINATION', uuid: 'p1' },
    { account_id: 'A', caller_id_number: '0902', start_stamp: '2026-09-03 08:01:00', duration: 0, billsec: 0, hangup_cause: 'NO_ROUTE_DESTINATION', uuid: 'p2' },
    { account_id: 'A', caller_id_number: '0903', start_stamp: '2026-09-03 08:02:00', duration: 0, billsec: 0, hangup_cause: 'NO_ROUTE_DESTINATION', uuid: 'p3' }
  ]), { A: 'A' }, { '0901': { gateway: 'GW-X' } });
  const base = { startDate: '2026-09-03', endDate: '2026-09-03', accountIds: ['A'], statuses: ['Fail'] };
  const page = core.queryCallDetails(rows, { ...base, gatewayKey: '(chưa map)' }, 1, 1);
  assert.equal(page.total, 2);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].uuid, 'p3');
  assert.equal(core.queryCallDetails(rows, { ...base, gatewayKey: 'missing' }, 0, 25).total, 0);
});

test('queryCallDetails — phân bổ lý do trên toàn bộ kết quả lọc, độc lập phân trang', () => {
  const params = { startDate: '2026-09-03', endDate: '2026-09-03', accountIds: ['A'], statuses: ['Connected'], gatewayKey: 'GW' };
  const rows = ['NORMAL_CLEARING', '\t normal_clearing\u00a0', 'USER_BUSY', '', null, '__proto__'].map(hangup_cause => ({
    start_stamp: '2026-09-03 08:00:00', account_id: 'A', connType: 'Connected', gateway: 'GW', hangup_cause
  }));
  rows.push({ ...rows[0], account_id: 'B' }, { ...rows[0], connType: 'Fail' },
    { ...rows[0], gateway: 'other' }, { ...rows[0], start_stamp: '2026-09-04 08:00:00' });
  const first = core.queryCallDetails(rows, params, 0, 1);
  assert.equal(first.rows.length, 1);
  assert.equal(first.total, 6);
  assert.deepEqual(first.hangupCauses, [
    { cause: 'NORMAL_CLEARING', count: 2 }, { cause: 'UNKNOWN', count: 2 },
    { cause: 'USER_BUSY', count: 1 }, { cause: '__PROTO__', count: 1 }
  ]);
  assert.deepEqual(core.queryCallDetails(rows, params, 5, 1).hangupCauses, first.hangupCauses);
  assert.deepEqual(core.queryCallDetails([], params, 0, 25).hangupCauses, []);
});

// ---- Hiệu năng nạp dữ liệu lớn: phải cho KẾT QUẢ Y HỆT cách làm cũ ----

test('makeRowFactory — đúng khoá/thứ tự/giá trị, cột trùng tên lấy giá trị sau', () => {
  const make = core.makeRowFactory(['a', 'b', 'a', 'c d']);
  const row = make(['1', '2', '3']);
  assert.deepEqual(Object.keys(row), ['a', 'b', 'c d']);
  assert.deepEqual(row, { a: '3', b: '2', 'c d': undefined });
  assert.strictEqual(core.makeRowFactory(['a', 'b', 'a', 'c d']), make);  // dùng lại
  assert.deepEqual(core.makeRowFactory(['__proto__', 'x'])(['1', '2']).x, '2');
});

test('normalizeCallRecord — cột alias trùng đích: giá trị không rỗng đầu tiên thắng', () => {
  const [row] = core.normalizeCallRecords([{ Caller: '', caller_id_number: '0901', Start: 'x', 'Start time': '2026-09-23 10:00:05' }]);
  assert.equal(row.caller_id_number, '0901');
  assert.equal(row.start_stamp, '2026-09-23 10:00:05');
  assert.equal(row.Start, 'x');
});

test('stampToMs = Date.parse cho cả khuôn chuẩn và khuôn lạ', () => {
  for (const s of ['2026-09-23 10:00:59', '2026-09-23 00:00:00', '2026-02-29 10:00:00', '2026-09-23 10:00', '', 'rác'])
    assert.equal(String(core.stampToMs(s)), String(Date.parse(s.replace(' ', 'T'))), s);
});

test('computeCallbackStats — lần nối đầu theo thứ tự sort ổn định cũ (cùng giây, khuôn lạ)', () => {
  const reference = rows => {
    const byDn = {};
    rows.forEach(r => { const dn = String(r.destination_number || ''); if (!dn) return; (byDn[dn] = byDn[dn] || []).push(r); });
    const out = {};
    for (const dn in byDn) {
      const arr = byDn[dn].slice().sort((a, b) => (a.start_stamp || '').localeCompare(b.start_stamp || ''));
      const i = arr.findIndex(r => Number(r.billsec || 0) > 0);
      out[dn] = i < 0 ? null : i + 1;
    }
    return out;
  };
  const rows = [
    { destination_number: 'A', start_stamp: '2026-09-23 10:00:05', billsec: 5 },
    { destination_number: 'A', start_stamp: '2026-09-23 10:00:01', billsec: 0 },
    { destination_number: 'A', start_stamp: '2026-09-23 10:00:05', billsec: 0 },
    { destination_number: 'B', start_stamp: '2026-09-23 09:00:00', billsec: 0 },
    { destination_number: 'B', start_stamp: '', billsec: 3 },
    { destination_number: 'C', start_stamp: '23/09/2026 10:00', billsec: 0 },
    { destination_number: 'C', start_stamp: '2026-09-23 10:00:00', billsec: 2 },
    { destination_number: 'D', start_stamp: '2026-09-23 10:00:00', billsec: 0 }
  ];
  const got = Object.fromEntries(core.computeCallbackStats(rows).map(s => [s.dn, s.firstConnectAttempt]));
  assert.deepEqual(got, reference(rows));
});

test('HANGUP_CAUSE_INFO giải thích mọi mã mà classifyCall dùng', () => {
  const codes = [...core.Fail_Hangup_cause, ...core.NonSystemFailure_Hangup_cause, ...core.NoAnswer_Hangup_cause,
    ...core.Cancelled_Hangup_cause, 'CALL_REJECTED', 'NORMAL_CLEARING'];
  const missing = codes.filter(code => !(core.hangupCauseInfo(code) && core.hangupCauseInfo(code).vi));
  assert.deepEqual(missing, [], 'thêm mã vào HANGUP_CAUSE_INFO');
  assert.equal(core.hangupCauseInfo(' user_busy ').sip, '486');
  assert.equal(core.hangupCauseInfo('KHONG_CO'), null);
});

test('Lỗi do đâu: mỗi mã thuộc đúng một nhóm, gom theo Gateway chỉ tính cuộc không nghe máy', () => {
  const all = core.FAIL_ORIGIN_GROUPS.flatMap(g => g.causes);
  assert.equal(new Set(all).size, all.length, 'một mã nằm ở hai nhóm');
  // Mọi mã lỗi phía mạng của classifyCall đều có nhóm riêng, trừ mã "không rõ".
  const unmapped = [...core.Fail_Hangup_cause].filter(c => core.failOriginOf(c) === 'other');
  assert.deepEqual(unmapped.sort(), ['UNKNOWN', 'UNSPECIFIED']);
  assert.equal(core.failOriginOf(' call_rejected '), 'cid');
  assert.equal(core.failOriginOf('UNALLOCATED_NUMBER'), 'number');
  assert.equal(core.failOriginOf('NORMAL_CLEARING'), 'other');

  const rows = [
    { gateway: 'GW1', hangup_cause: 'RECOVERY_ON_TIMER_EXPIRE', total: 6, connected: 0 },
    { gateway: 'GW1', hangup_cause: 'NORMAL_CLEARING', total: 10, connected: 9 },
    { gateway: 'GW2', hangup_cause: 'USER_BUSY', total: 3, connected: 0 },
    { gateway: 'GW2', hangup_cause: 'UNALLOCATED_NUMBER', total: 1, connected: 0 },
    { gateway: 'GW3', hangup_cause: 'NORMAL_CLEARING', total: 4, connected: 4 }
  ];
  const got = core.failOriginByGateway(rows);
  assert.deepEqual(got.map(r => [r.gateway, r.total]), [['', 11], ['GW1', 7], ['GW2', 4]]);
  assert.equal(got[0].groups.route, 6);
  assert.equal(got[1].groups.other, 1);
  assert.deepEqual([got[2].groups.subscriber, got[2].groups.number], [3, 1]);
  assert.deepEqual(core.failOriginByGateway([]), []);
});

// Ca chung với bản Rust (rust/analytics-proto/src/cube/attempt.rs).
const attemptRows = list => core.enrichData(list.map((r, i) => ({
  account_id: 'A', caller_id_number: '0241', uuid: String(i), duration: 30, billsec: 0, hangup_cause: 'NO_USER_RESPONSE', ...r
})), {});
const OK = { billsec: 20, hangup_cause: 'NORMAL_CLEARING' };
const UNALLOC = { duration: 3, hangup_cause: 'UNALLOCATED_NUMBER' };

test('computeAttemptStats — lần 3 kết nối, sắp theo giờ rồi thứ tự dòng (cùng giây)', () => {
  const s = core.computeAttemptStats(attemptRows([
    { destination_number: '091', start_stamp: '2026-12-04 10:00:05', ...OK },
    { destination_number: '091', start_stamp: '2026-12-04 10:00:01' },
    { destination_number: '091', start_stamp: '2026-12-04 10:00:05' },
    { destination_number: '092', start_stamp: '2026-12-04 10:00:00' },
    { destination_number: '092', start_stamp: '2026-12-04 10:00:00', ...OK }
  ]));
  assert.deepEqual(s.byAttempt.map(b => [b.attempt, b.calls, b.connected]), [[1, 2, 0], [2, 2, 2], [3, 1, 0], [4, 0, 0], [5, 0, 0]]);
  assert.equal(s.byAttempt[1].conn.Connected, 2);
  assert.equal(s.byAttempt[0].conn['No Answer'], 2);
  assert.deepEqual(s.byDay, [['2026-12-04', 5, 3, 0, 2]]);
});

test('computeAttemptStats — lần 5+ gộp, đánh số lại mỗi ngày, bỏ số đích rỗng', () => {
  const day1 = Array.from({ length: 7 }, (_, i) => ({ destination_number: '091', start_stamp: `2026-12-04 10:0${i}:00` }));
  const s = core.computeAttemptStats(attemptRows([
    ...day1,
    { destination_number: '091', start_stamp: '2026-12-05 08:00:00', ...OK },
    { destination_number: '', start_stamp: '2026-12-04 10:00:00', ...OK },
    { start_stamp: '2026-12-04 10:00:00' }
  ]));
  assert.deepEqual(s.byAttempt.map(b => b.calls), [2, 1, 1, 1, 3]);
  assert.deepEqual(s.byAttempt.map(b => b.connected), [1, 0, 0, 0, 0]);
  assert.deepEqual(s.byDay, [['2026-12-04', 7, 6, 0, 0], ['2026-12-05', 1, 0, 1, 0]]);
});

test('computeAttemptStats — gọi lại sau UNALLOCATED chỉ tính trong cùng ngày', () => {
  const s = core.computeAttemptStats(attemptRows([
    { destination_number: '091', start_stamp: '2026-12-04 09:00:00' },
    { destination_number: '091', start_stamp: '2026-12-04 10:00:00', ...UNALLOC },
    { destination_number: '091', start_stamp: '2026-12-04 11:00:00' },
    { destination_number: '091', start_stamp: '2026-12-04 12:00:00', ...UNALLOC },
    { destination_number: '091', start_stamp: '2026-12-05 09:00:00' },
    { destination_number: '092', start_stamp: '2026-12-04 10:00:00', ...UNALLOC }
  ]));
  assert.deepEqual(s.wasted, { calls: 2, destinations: 1 });
  assert.equal(s.byAttempt[1].conn['Non-System Failure'], 1);
});

test('computeAttemptStats — không có dòng: khung rỗng đủ 5 lần', () => {
  const s = core.computeAttemptStats([]);
  assert.deepEqual(s, {
    maxAttempt: 5,
    byAttempt: [1, 2, 3, 4, 5].map(attempt => ({ attempt, calls: 0, connected: 0, conn: core.emptyConnCounts() })),
    byDay: [], byHour: [], wasted: { calls: 0, destinations: 0 }, byCaller: [], callerTotal: 0
  });
});

test('computeAttemptStats — theo giờ, ngày Unknown, theo CID', () => {
  const s = core.computeAttemptStats(attemptRows([
    { destination_number: '091', start_stamp: '2026-12-04 10:05:00', caller_id_number: '0242' },
    { destination_number: '091', start_stamp: '2026-12-04 11:10:00', ...OK },
    { destination_number: '093', start_stamp: '2026-12-04 11:20:00', caller_id_number: '0242', ...OK },
    { destination_number: '094', start_stamp: '', caller_id_number: '' },
    { destination_number: '094', start_stamp: '2026-12-04 09:00:00', caller_id_number: '0242' }
  ]));
  assert.deepEqual(s.byHour, [['2026-12-04 09', 1, 0, 0, 0], ['2026-12-04 10', 1, 0, 0, 0], ['2026-12-04 11', 2, 1, 1, 1]]);
  assert.equal(s.byAttempt[0].calls, 4);
  assert.equal(s.callerTotal, 2);
  assert.deepEqual(s.byCaller, [
    { cid: '0242', calls: 3, firstCalls: 3, firstConnected: 1, retries: 0, connected: 1 },
    { cid: '0241', calls: 1, firstCalls: 0, firstConnected: 0, retries: 1, connected: 1 }
  ]);
});

test('buildCube — attemptStats chỉ ở tab Vận hành, dùng chung giữa các lần', () => {
  const rows = attemptRows([{ destination_number: '091', start_stamp: '2026-09-03 10:00:00' }]);
  const params = { startDate: '2026-09-03', endDate: '2026-09-03', account: 'all', startTime: '00:00', endTime: '23:59' };
  const time = core.buildCube(rows, { ...params, sections: ['time'] });
  assert.equal(time.attemptStats.byAttempt[0].calls, 1);
  assert.strictEqual(core.buildCube(rows, { ...params, sections: ['time'] }).attemptStats, time.attemptStats);
  assert.ok(!('attemptStats' in core.buildCube(rows, { ...params, sections: ['advanced'] })));
});

test('slimCubeForTransfer — giữ đúng phần UI vẽ, bỏ phần theo từng số/mốc', () => {
  const topDest = Array.from({ length: 3000 }, (_, i) => ({ dn: 'd' + i, total: i % 7, connected: 0, noans: 0, fail: i % 5, failPct: (i % 5) * 10 }));
  const slim = core.slimTopDest(topDest);
  assert.ok(slim.length < topDest.length);
  const ui = data => {
    const byCalls = data.slice().sort((a, b) => b.total - a.total).slice(0, 10);
    const byFail = data.filter(x => x.total >= 5).sort((a, b) => b.failPct - a.failPct).slice(0, 10);
    const set = new Set([...byCalls, ...byFail].map(x => x.dn));
    return data.filter(x => set.has(x.dn)).map(x => x.dn);
  };
  assert.deepEqual(ui(slim), ui(topDest));

  const cb = core.slimCallbackStats([{ dn: 'a', tot: 3, con: 1, firstConnectAttempt: 2 }, { dn: 'b', tot: 5, con: 0, firstConnectAttempt: null }, { dn: 'c', tot: 3, con: 1, firstConnectAttempt: 2 }]);
  assert.deepEqual(cb.firstAttemptHist, [[2, 2]]);
  assert.deepEqual(cb.top.map(x => x.dn), ['b', 'a', 'c']);
  assert.strictEqual(core.slimCallbackStats(cb), cb);  // gọi lại không đổi

  const n = 10000, times = Array.from({ length: n }, (_, i) => i * 1000);
  const totalY = times.map((_, i) => (i * 7919) % 97);
  const c = { times, xISO: times.map(String), totalY, keys: ['x'], series: { x: { y: totalY.slice() } }, systemPeak: 96 };
  const s = core.slimConcurrency(c);
  assert.equal(s.fullPoints, n);
  assert.deepEqual(core.downsampleSeriesMax(c.xISO, c.totalY, 1800), { x: s.xISO, y: s.totalY });
  assert.deepEqual(s.series.x.y, s.totalY);
});

test('slimRetryPattern — bảng gộp sẵn cho đúng kết quả như gộp từ events', () => {
  const outcomes = ['Fail', 'No Answer', 'Connected', 'Cancelled', 'CID_Blocked'];
  const rows = Array.from({ length: 4000 }, (_, i) => ({
    start_ts: Date.UTC(2026, 10, 1) + i * 25000,  // cùng số đích cách nhau ~57 phút, trải 2 ngày
    destination_number: 'd' + (i % 137), account_id: String(i % 4), account_name: 'A' + (i % 4),
    connType: outcomes[(i * 31) % outcomes.length], telco: ['VTL', 'VNP', 'VMS'][i % 3], prefix: 'p' + (i % 11)
  }));
  const full = core.computeRetryPattern(rows, 60, 'system');
  assert.ok(full.events.length > 100);
  const slim = core.slimRetryPattern(full);
  assert.equal(slim.events, undefined);
  for (const dimension of ['delayBucket', 'attempt', 'date', 'telco', 'prefix', 'hour']) {
    assert.deepEqual(core.retryEventRows(slim, dimension), core.retryEventRows(full, dimension), dimension);
  }
  assert.equal(core.retryRepeatedCount(slim), core.retryRepeatedCount(full));
  const { events, ...summary } = full;
  assert.deepEqual({ ...slim, eventAgg: undefined, repeatedRetries: undefined }, { ...summary, eventAgg: undefined, repeatedRetries: undefined });
  assert.ok(full.events.length && core.slimCubeForTransfer({ retryPattern: full }).retryPattern.eventAgg);
  // Nơi gọi sort bản trả về không được làm đổi bảng trong cube.
  core.retryEventRows(slim, 'telco').sort((a, b) => a.retries - b.retries);
  assert.deepEqual(core.retryEventRows(slim, 'telco'), core.retryEventRows(full, 'telco'));
});

// ---------- Dự đoán cước cuối tháng ----------
function fcRow(stamp, billsec, extra){
  return { start_stamp: stamp, billsec, account_id: '1', telco: 'VIETTEL', ...(extra||{}) };
}
const FC_CFG = { firstBlock: 6, nextBlock: 1, rate: 60, roundStep: 0, onlyConnected: true, endDate: '2026-09-24' };

test('computeBillingForecast — theo thứ trong tuần, ngày cuối chưa hết ngày', () => {
  const rows = [];
  // 01/08 -> 23/09: mỗi ngày 1 cuộc 10h; Chủ nhật 60s, ngày khác 120s; thêm 1 cuộc 20h = 60s.
  for (let d = new Date('2026-08-01T00:00:00'); d <= new Date('2026-09-23T00:00:00'); d.setDate(d.getDate() + 1)) {
    const iso = core.localISODate(d);
    rows.push(fcRow(`${iso} 10:00:00`, d.getDay() === 0 ? 60 : 120));
    rows.push(fcRow(`${iso} 20:00:00`, 60));
  }
  rows.push(fcRow('2026-09-24 10:00:00', 120)); // 24/09 (T5): CDR dừng lúc 10h
  rows.push(fcRow('2026-09-24 11:00:00', 0));   // chưa kết nối -> không tính
  rows.push(fcRow('2026-09-24 12:00:00', 30, { account_id: '2' })); // account khác
  const fc = core.computeBillingForecast(rows, { ...FC_CFG, account: '1' });
  assert.equal(fc.status, 'ok');
  assert.equal(fc.lastDate, '2026-09-24');
  assert.equal(fc.lastHour, 12);            // giờ cuối xét trên toàn bộ CDR
  assert.equal(fc.partialLastDay, true);
  assert.equal(fc.missingMonthStart, false);
  assert.equal(fc.historyDays, 28);         // 27/08 -> 23/09
  // Thực tế: 01..23/09 có 3 CN (06,13,20): 3*120 + 20*180 = 3960; + 24/09: 120
  assert.equal(fc.actualSec, 4080);
  // Phần còn lại 24/09 từ 13h: TB các T5 trước = 60s (cuộc 20h)
  assert.equal(fc.remainder.mid, 60);
  // 25..30/09: 1 CN (27) = 120, 5 ngày khác = 900
  assert.equal(fc.days.length, 6);
  assert.equal(fc.days.find(d => d.date === '2026-09-27').mid, 120);
  assert.equal(fc.forecastSec.mid, 4080 + 60 + 1020);
  assert.equal(fc.forecastCost.mid, (4080 + 60 + 1020) / 60 * 60);
  assert.ok(fc.forecastSec.low <= fc.forecastSec.mid && fc.forecastSec.mid <= fc.forecastSec.high);
});

test('computeBillingForecast — thiếu dữ liệu đầu tháng, fallback 7 ngày, tháng đã đủ', () => {
  const rows = [];
  for (let day = 20; day <= 24; day++) rows.push(fcRow(`2026-09-${day} 23:30:00`, 60));
  const fc = core.computeBillingForecast(rows, FC_CFG);
  assert.equal(fc.missingMonthStart, true);
  assert.equal(fc.firstCovered, '2026-09-20');
  assert.equal(fc.partialLastDay, false);
  assert.ok(fc.days.every(d => d.fallback)); // mỗi thứ có < 2 mẫu
  assert.equal(fc.days[0].mid, 60);

  const done = core.computeBillingForecast([fcRow('2026-02-28 23:10:00', 60)], { ...FC_CFG, endDate: '2026-02-10' });
  assert.equal(done.complete, true);
  assert.equal(done.forecastSec.mid, 60);

  assert.equal(core.computeBillingForecast([], FC_CFG).status, 'no-data');
});

test('cidRiskRecommendation — mỗi loại rủi ro có hành động giảm khoá phù hợp', () => {
  assert.match(core.cidRiskRecommendation({ risk_type:'TYPE_A_LOAD_SENSITIVE' }), /Giảm tải đỉnh/);
  assert.match(core.cidRiskRecommendation({ risk_type:'TYPE_B_ERROR_SENSITIVE' }), /hard error\/SIP/);
  assert.match(core.cidRiskRecommendation({ risk_type:'TYPE_C_STRUCTURAL' }), /mapping, tuyến/);
  assert.match(core.cidRiskRecommendation({ risk_type:'MIXED' }), /chưa tự động/);
});

test('báo cáo vận hành gom đúng theo ngày/giờ/tài khoản/nguyên nhân, chỉ tính khi xin section report', () => {
  const raw = [
    { uuid:'a', account_id:'1', account_name:'Sale', start_stamp:'2026-11-01 08:10:00', billsec:5, duration:9, hangup_cause:'NORMAL_CLEARING', telco:'viettel', direction:'outbound' },
    { uuid:'b', account_id:'1', start_stamp:'2026-11-01 09:00:00', billsec:0, duration:0, hangup_cause:'CALL_REJECTED', telco:'vina' },
    { uuid:'c', account_id:'2', start_stamp:'2026-11-02 08:30:00', billsec:0, duration:20, hangup_cause:'NO_ANSWER', telco:'viettel', direction:'outbound' },
    { uuid:'d', account_id:'2', start_stamp:'2026-11-02 08:40:00', billsec:120, duration:130, hangup_cause:'NORMAL_CLEARING', telco:'viettel', direction:'outbound' }
  ];
  const enriched = core.enrichData(raw, {});
  const params = { startDate:'2026-11-01', endDate:'2026-11-02', account:'all', startTime:'00:00', endTime:'23:59' };
  assert.equal(core.buildCube(enriched, params).report, undefined, 'cube mặc định không tốn công tính báo cáo');
  const rep = core.buildCube(enriched, { ...params, sections:['report'] }).report;
  assert.deepEqual(rep.byDay.map(r => [r.key, r.total, r.connected]), [['2026-11-01', 2, 1], ['2026-11-02', 2, 1]]);
  assert.deepEqual(rep.byHour.map(r => [r.key, r.total]), [['08', 3], ['09', 1]]);
  // Chân dung từng ngày: ô gọn [khoá, tổng, nghe máy, không nghe, lỗi, CID bị khóa, giây, nghe máy < 10 giây].
  assert.deepEqual(rep.daily.map(d => d.day), ['2026-11-01', '2026-11-02']);
  assert.deepEqual(rep.daily[0].hours, [['08', 1, 1, 0, 0, 0, 5, 1], ['09', 1, 0, 0, 0, 1, 0, 0]]);
  assert.deepEqual(rep.daily[1].hours, [['08', 2, 1, 1, 0, 0, 120, 0]]);
  assert.deepEqual(rep.daily[1].accounts, [['2', 2, 1, 1, 0, 0, 120, 0]]);
  assert.equal(rep.daily[0].accountsCount, 1);
  assert.deepEqual(rep.daily[0].causes.map(c => c[0]), ['CALL_REJECTED', 'NORMAL_CLEARING']);
  for (const d of rep.daily) assert.equal(d.hours.reduce((n, c) => n + c[1], 0), rep.byDay.find(r => r.key === d.day).total);
  const sale = rep.byAccount.find(r => r.key === '1');
  assert.equal(sale.label, 'Sale');
  assert.equal(sale.cidBlocked, 1);
  assert.equal(sale.cidBlockedRate, 50);
  assert.equal(sale.shortRate, 100, 'cuộc nghe máy 5 giây là dưới 10 giây');
  const acc2 = rep.byAccount.find(r => r.key === '2');
  assert.equal(acc2.asr, 50);
  assert.equal(acc2.acd, 120);
  assert.equal(acc2.minutes, 2);
  assert.deepEqual(rep.byTelco.map(r => [r.key, r.total]), [['Viettel', 3], ['VinaPhone', 1]]);
  assert.equal(rep.byGateway[0].key, '(chưa gán)');
  assert.equal(rep.byCause[0].key, 'NORMAL_CLEARING');
  assert.equal(rep.byCause[0].share, 50);
  assert.equal(rep.byDirection.find(r => r.key === 'Outbound').total, 3);
});

test('nhận xét tự động bám ngưỡng cài đặt và nêu đúng đối tượng lệch', () => {
  const raw = [];
  let id = 0;
  const add = (n, row) => { for (let i = 0; i < n; i++) raw.push({ uuid: String(id++), ...row(i) }); };
  for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
    // Tài khoản 1 tốt; tài khoản 2 bị nhà mạng từ chối nhiều (CID khóa) và Fail cao.
    add(60, i => ({ account_id: '1', account_name: 'Tốt', start_stamp: `${day} 09:${String(i % 60).padStart(2, '0')}:00`, billsec: i % 2 ? 60 : 0, duration: 70, hangup_cause: i % 2 ? 'NORMAL_CLEARING' : 'NO_ANSWER', telco: 'viettel' }));
    add(60, i => ({ account_id: '2', account_name: 'Kém', start_stamp: `${day} 15:${String(i % 60).padStart(2, '0')}:00`, billsec: 0, duration: 0,
      hangup_cause: i % 3 === 0 ? 'CALL_REJECTED' : i % 3 === 1 ? 'NORMAL_TEMPORARY_FAILURE' : 'NO_ANSWER', telco: 'vina' }));
  }
  const cube = core.buildCube(core.enrichData(raw, {}), { startDate: '2026-11-01', endDate: '2026-11-04', account: 'all', startTime: '00:00', endTime: '23:59', sections: ['common', 'report'] });
  const note = core.computeOperationalCommentary(cube, null, { failRate: { warn: 8, bad: 15 }, connectRate: { warn: 40, bad: 30 } });
  assert.match(note.summary[0], /25,0%.*dưới ngưỡng nghiêm trọng 30,0%/);
  assert.match(note.sections.watch[0], /Kém/);
  assert.doesNotMatch(note.sections.watch[0], /Tốt \(/);
  assert.match(note.sections.byHour[1], /tốt nhất: 09h/);
  assert.match(note.sections.byCause.join(' '), /CALL_REJECTED.*CID bị chặn/);
  assert.match(note.sections.byTelco.join(' '), /CID bị khóa từ 5%.*VinaPhone/);
  assert.ok(note.actions.length > 0 && note.actions.length <= 8);
  assert.match(note.actions[0], /CID|lỗi|nghe máy/);
  // Ngưỡng nới rộng thì không còn cảnh báo Fail theo tài khoản.
  const relaxed = core.computeOperationalCommentary(cube, null, { failRate: { warn: 90, bad: 95 } });
  assert.match(relaxed.sections.watch[0], /đều có tỷ lệ lỗi trong ngưỡng/);
});

test('phân tích vận hành: phễu, phân rã tổn thất, yếu tố tác động, nhóm đóng góp lỗi và quay số quá mức', () => {
  const raw = [];
  let id = 0;
  const add = (n, row) => { for (let i = 0; i < n; i++) raw.push({ uuid: String(id++), ...row(i) }); };
  for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
    // GW_A: tuyến tốt, sáng kết nối tốt; GW_B: tuyến lỗi (Fail dồn vào đây), chiều.
    add(100, i => ({ account_id: '1', caller_id_number: '0981000' + String(i % 10).padStart(3, '0'), destination_number: '09120' + String(i).padStart(5, '0'),
      start_stamp: `${day} 09:${String(i % 60).padStart(2, '0')}:00`, billsec: i % 4 ? 40 : 0, duration: 50,
      hangup_cause: i % 4 ? 'NORMAL_CLEARING' : 'NO_ANSWER', telco: 'viettel', gateway: 'GW_A' }));
    add(100, i => ({ account_id: '2', caller_id_number: '0982000' + String(i % 5).padStart(3, '0'), destination_number: '0913000' + String(i % 20).padStart(3, '0'),
      start_stamp: `${day} 15:${String(i % 60).padStart(2, '0')}:00`, billsec: i % 5 === 0 ? 30 : 0, duration: i % 5 === 0 ? 40 : 0,
      hangup_cause: i % 5 === 0 ? 'NORMAL_CLEARING' : i % 5 === 1 ? 'CALL_REJECTED' : i % 5 === 2 ? 'NO_ANSWER' : 'NORMAL_TEMPORARY_FAILURE',
      telco: 'vina', gateway: 'GW_B' }));
  }
  const enriched = core.enrichData(raw, {}).map(r => ({ ...r, gateway: raw[Number(r.uuid)].gateway }));
  const cube = core.buildCube(enriched, { startDate: '2026-11-01', endDate: '2026-11-04', account: 'all', startTime: '00:00', endTime: '23:59', sections: ['common', 'report'] });
  const ins = core.computeOperationalInsights(cube, { thresholds: { connectRate: { warn: 40, bad: 30 }, failRate: { warn: 8, bad: 15 } } });

  // Phễu: tổng 800, Fail 160 + CID 80 -> qua mạng 560; kết nối 300+80=380.
  assert.deepEqual(ins.funnel.map(s => s.count).slice(0, 3), [800, 560, 380]);
  assert.equal(ins.losses[0].key, 'customer');
  assert.ok(ins.potential.connections > 0);
  // Gateway B chiếm 50% lưu lượng nhưng 100% Fail -> nhóm đóng góp vượt tỷ trọng.
  const gw = ins.contributions.find(x => x.dim === 'byGateway' && x.field === 'fail');
  assert.equal(gw.key, 'GW_B');
  assert.equal(Math.round(gw.metricShare), 100);
  // Yếu tố tác động: chênh giữa hai nhóm là 75% vs 20%.
  const hour = ins.drivers.find(d => d.dim === 'byHour');
  assert.equal(hour.spread, 55);
  // Quay số: account 1 gọi 100 số (lặp mỗi ngày), account 2 gọi 20 số x 20 lần; chỉ số 0,5,10,15 của account 2 từng kết nối.
  assert.equal(ins.reach.destinations, 120);
  assert.equal(ins.reach.overDialed.destinations, 16);
  assert.equal(ins.reach.overDialed.calls, 16 * 20);
  // CDR: cuộc bị từ chối (i % 5 === 1) luôn rơi vào cùng CID thứ 2 của account 2 -> 100% từ chối.
  assert.equal(ins.cidUsage.active, 15);
  assert.equal(ins.cidUsage.rejectedCids, 1);
  assert.equal(ins.cidUsage.topRejected[0].rejectRate, 100);
  assert.match(ins.notes.cid.join(' '), /ngừng quay/);
  assert.ok(['bad', 'warn'].includes(ins.overall));
  assert.ok(ins.scorecard.find(s => s.area === 'Lỗi tuyến/hệ thống').grade === 'bad');
  assert.match(ins.notes.contributions[0], /Gateway GW_B .*Lỗi tuyến/);
  assert.match(ins.notes.cid.join(' '), /Chưa tải lịch sử/);
  assert.ok(ins.actions.length > 0);
});

test('báo cáo vận hành — phần bổ sung: đầu số, số đích theo nhà mạng, lần gọi, gọi lại số không tồn tại, thời lượng, kênh, lỗi do đâu', () => {
  const raw = [];
  let id = 0;
  const add = (n, row) => { for (let i = 0; i < n; i++) raw.push({ uuid: String(id++), ...row(i) }); };
  for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) {
    // GW_A + đầu số 098: nghe máy tốt; GW_B + đầu số 024: lỗi tuyến nhiều.
    add(100, i => ({ account_id: '1', caller_id_number: '0981000' + String(i % 10).padStart(3, '0'), destination_number: '09120' + String(i).padStart(5, '0'),
      start_stamp: `${day} 09:${String(i % 60).padStart(2, '0')}:00`, billsec: i % 4 ? 40 : 0, duration: i % 4 ? 50 : 20,
      hangup_cause: i % 4 ? 'NORMAL_CLEARING' : 'NO_ANSWER', telco: 'viettel', gateway: 'GW_A' }));
    add(100, i => ({ account_id: '2', caller_id_number: '0241000' + String(i % 5).padStart(3, '0'), destination_number: '0913000' + String(i % 20).padStart(3, '0'),
      start_stamp: `${day} 15:${String(i % 60).padStart(2, '0')}:${String(i).padStart(2, '0').slice(-2)}`, billsec: i % 5 === 0 ? 30 : 0, duration: i % 5 === 0 ? 40 : 0,
      hangup_cause: i % 5 === 0 ? 'NORMAL_CLEARING' : i % 5 === 1 ? 'UNALLOCATED_NUMBER' : 'NORMAL_TEMPORARY_FAILURE',
      telco: 'vina', gateway: 'GW_B' }));
  }
  const enriched = core.enrichData(raw, {}).map(r => ({ ...r, gateway: raw[Number(r.uuid)].gateway }));
  const params = { startDate: '2026-11-01', endDate: '2026-11-04', account: 'all', startTime: '00:00', endTime: '23:59',
    sections: ['common', 'report', 'quality', 'time', 'advanced'] };
  const cube = core.buildCube(enriched, params);
  const ex = core.computeOperationalExtras(cube, {});

  // Đầu số: hai đầu số, cộng đủ 800 cuộc, đầu số tuyến lỗi có tỷ lệ nghe máy thấp.
  assert.equal(ex.prefix.reduce((s, r) => s + r.total, 0), 800);
  const good = ex.prefix.find(r => r.connectRate === 75), bad = ex.prefix.find(r => r.connectRate === 20);
  assert.ok(good && bad, JSON.stringify(ex.prefix.map(r => [r.key, r.connectRate])));
  assert.match(ex.notes.byPrefix.join(' '), new RegExp(`thấp hơn trung bình.*${bad.key}`));
  // Số đích theo nhà mạng: Vina 20 số bị gọi 400 lần = 20 cuộc/số.
  const vina = ex.destTelco.rows.find(r => r.calls === 400 && r.destinations === 20);
  assert.ok(vina, JSON.stringify(ex.destTelco.rows));
  assert.match(ex.notes.destTelco.join(' '), /bị gọi lặp nhiều/);
  // Lần gọi trong ngày: tổng cuộc theo lần gọi = tổng cuộc có số đích.
  assert.equal(ex.attempts.totalCalls, 800);
  assert.equal(ex.attempts.rows[0].attempt, 1);
  // Gọi lại số đã báo UNALLOCATED trong ngày: mỗi số đích Vina bị báo không tồn tại rồi vẫn được gọi lại.
  assert.ok(ex.wasted.calls > 0 && ex.wasted.destinations > 0);
  assert.match(ex.notes.wasted[0], /không tồn tại/);
  // Thời lượng theo nguyên nhân: đủ mã, trung vị NORMAL_CLEARING nằm trong 40–50 giây.
  const nc = ex.hangupDuration.rows.find(r => r.cause === 'NORMAL_CLEARING');
  assert.ok(nc.p50 >= 40 && nc.p50 <= 50, String(nc.p50));
  // Kênh đồng thời: có số liệu theo nhà mạng.
  assert.ok(ex.ccu.rows.length >= 1 && ex.ccu.systemPeak >= 1);
  // Lỗi do đâu: dòng đầu là tất cả Gateway; GW_B lỗi tuyến cao hơn mức chung -> hành động kiểm tra tuyến.
  assert.equal(ex.gatewayOrigin.rows[0].all, true);
  const gwB = ex.gatewayOrigin.rows.find(r => r.gateway === 'GW_B');
  assert.ok(gwB.shares.route > ex.gatewayOrigin.rows[0].shares.route);
  assert.ok(ex.actionItems.some(a => /Gateway GW_B/.test(a.text)));

  // Bản khách hàng: không có phần Gateway ở phần bổ sung, phân tích và nhận xét.
  const exC = core.computeOperationalExtras(cube, { audience: 'customer' });
  assert.equal(exC.gatewayOrigin, null);
  assert.ok(!exC.actionItems.some(a => /Gateway/.test(a.text)));
  const insC = core.computeOperationalInsights(cube, { audience: 'customer' });
  assert.ok(!insC.drivers.some(d => d.dim === 'byGateway'));
  assert.ok(!insC.contributions.some(x => x.dim === 'byGateway'));
  const noteC = core.computeOperationalCommentary(cube, null, null, { audience: 'customer' });
  assert.equal(noteC.sections.byGateway, undefined);
  assert.ok(![...noteC.actions, ...insC.actions].some(t => /Gateway/.test(t)), [...noteC.actions, ...insC.actions].join(' | '));
  // Bản đầy đủ vẫn có.
  assert.ok(core.computeOperationalInsights(cube, {}).contributions.some(x => x.dim === 'byGateway'));
  // Chỉ 2 khung giờ: tốt nhất và kém nhất không được trùng nhau.
  const full = core.computeOperationalCommentary(cube, null, null, {});
  assert.match(full.sections.byHour[1], /tốt nhất: 09h \(75,0%\); kém nhất: 15h \(20,0%\)/);
  assert.ok(full.actions.some(t => t === 'Ưu tiên gọi khung 09h; hạn chế khung 15h.'), full.actions.join(' | '));
});

test('báo cáo vận hành — các thẻ còn lại của tab Chất lượng kết nối / Theo thời gian và thẻ tính trên dòng CDR', () => {
  const raw = [];
  let id = 0;
  const add = (n, row) => { for (let i = 0; i < n; i++) raw.push({ uuid: String(id++), ...row(i) }); };
  // 2026-11-02 là thứ Hai, 2026-11-03 thứ Ba.
  for (const day of ['2026-11-02', '2026-11-03']) {
    add(60, i => ({ account_id: '1', caller_id_number: '098100000' + (i % 3), destination_number: '09120' + String(i).padStart(5, '0'),
      start_stamp: `${day} 09:${String(i).padStart(2, '0')}:00`, billsec: i % 4 ? (i % 8 === 1 ? 5 : 90) : 0, duration: i % 4 ? 100 : 20,
      hangup_cause: i % 4 ? 'NORMAL_CLEARING' : 'NO_ANSWER', telco: 'viettel', call_fail: 0 }));
    add(60, i => ({ account_id: '2', caller_id_number: '024100000' + (i % 2), destination_number: '0913000' + String(i % 10).padStart(3, '0'),
      start_stamp: `${day} 15:${String(i).padStart(2, '0')}:00`, billsec: i % 5 === 0 ? 30 : 0, duration: i % 5 === 0 ? 45 : 0,
      hangup_cause: i % 5 === 0 ? 'NORMAL_CLEARING' : i % 5 === 1 ? 'UNALLOCATED_NUMBER' : 'CALL_REJECTED',
      telco: 'vina', call_fail: i % 5 === 0 ? 0 : (i % 5) }));
  }
  const enriched = core.enrichData(raw, {}).map(r => ({ ...r, call_fail: raw[Number(r.uuid)].call_fail }));
  const params = { startDate: '2026-11-02', endDate: '2026-11-03', account: 'all', startTime: '00:00', endTime: '23:59',
    sections: ['common', 'report', 'quality', 'time', 'advanced'] };
  const cube = core.buildCube(enriched, params);
  const tx = core.computeOperationalTabExtras(cube, { accountName: id => 'TK ' + id });

  // Lỗi × nhà mạng: chỉ nhà mạng có lỗi; mỗi cột cộng đủ 100%.
  const ht = tx.hangupTelco;
  assert.equal(ht.telcos.length, 1);
  const col = ht.telcos[0].telco;
  assert.ok(Math.abs(ht.rows.reduce((s, r) => s + r.cells[col], 0) - 100) < 0.1);
  assert.ok(ht.combos.every(c => c.count > 0));
  assert.match(tx.notes.hangupTelco.join(' '), /cuộc lỗi/);
  // Thứ × giờ: hàng đầu là thứ Hai; 09h thứ Hai đủ 60 cuộc, nghe máy 75%.
  assert.equal(tx.weekHour.rows[0].label, 'T2');
  const mon9 = tx.weekHour.rows[0].cells.find(c => c.hour === 9);
  assert.equal(mon9.calls, 60);
  assert.equal(mon9.rate, 75);
  assert.equal(tx.weekHour.best[0].rate, 75);
  assert.equal(tx.weekHour.worst[0].rate, 20);
  assert.equal(mon9.avgConnected, 45); // 1 ngày thứ Hai trong kỳ
  // Tài khoản theo ngày: 2 tài khoản × 2 ngày.
  assert.equal(tx.accountDaily.accounts.length, 2);
  assert.equal(tx.accountDaily.rows.length, 2);
  // Đỉnh đồng thời theo ngày: mỗi ngày một dòng.
  assert.equal(tx.ccuDaily.rows.length, 2);
  assert.ok(tx.ccuDaily.rows.every(r => r.peak >= 1 && /^\d\d:\d\d$/.test(r.at)));
  // Thời lượng: cộng các khoảng = số cuộc có billsec > 0; có cuộc dưới 10 giây.
  assert.equal(tx.duration.buckets.reduce((s, b) => s + b.calls, 0), tx.duration.calls);
  assert.ok(tx.duration.short.find(x => x.threshold === 10).calls > 0);
  assert.ok(tx.duration.shortByAccount.some(a => a.name === 'TK 1'));
  // Gọi lại, số đích gọi lặp, CID lần đầu, đầu số theo ngày.
  assert.ok(tx.retry && tx.retry.eligibleFailures > 0);
  assert.ok(tx.repeatDest.rows.every(r => r.calls >= 3));
  assert.ok(tx.callerFirst.rows.length > 0);
  assert.equal(tx.prefixDaily.days.length, 2);

  // Thẻ tính trên dòng: chuỗi lỗi (call_fail 1..4), đổ chuông trong cuộc nghe máy, số CID theo nhà mạng.
  const rx = core.computeOperationalRowExtras(enriched, { accountName: id => 'TK ' + id });
  assert.equal(rx.failStreak.longest, 4);
  assert.equal(rx.failStreak.byAccount[0].name, 'TK 2');
  assert.equal(rx.ringGap.p50, 10); // TK 1: 100 − 90; TK 2: 45 − 30 = 15
  assert.equal(rx.participation.rows.length, 2);
  assert.ok(Object.values(rx.participation.rows[0].counts).reduce((a, b) => a + b, 0) === 5);
  assert.deepEqual(core.computeOperationalRowExtras([], {}).failStreak, null);
});

test('phân tích khóa số: hồi phục, số chết, gọi vào số chết và đợt khóa dồn dập', () => {
  const ev = [];
  // 6 CID Viettel bị khóa cùng lúc, 3 cái không bao giờ mở lại; 2 CID Vina mở lại nhanh.
  for (let k = 0; k < 6; k++) {
    ev.push(E('09810000' + k, 'VT', '2026-11-01 08:0' + k + ':00', 'block'));
    if (k < 3) ev.push(E('09810000' + k, 'VT', '2026-11-01 20:00:00', 'reactive'));
  }
  for (let k = 0; k < 2; k++) {
    ev.push(E('09820000' + k, 'VN', '2026-11-02 08:00:00', 'block'));
    ev.push(E('09820000' + k, 'VN', '2026-11-02 09:00:00', 'reactive'));
  }
  const windowEnd = Date.parse('2026-11-05T00:00:00');
  const timeline = core.buildCidTimeline(ev, { windowEnd });
  // Cuộc gọi vào CID chết (098100005) sau khi khóa: 0 kết nối; cuộc nền bình thường.
  const rows = [];
  for (let i = 0; i < 300; i++) rows.push({ caller_id_number: '0999000001', telco: 'Viettel', start_stamp: '2026-11-03 10:00:00', billsec: i % 2 ? 30 : 0, duration: 40, hangup_cause: 'NORMAL_CLEARING', account_id: 'A' });
  for (let i = 0; i < 20; i++) rows.push({ caller_id_number: '098100005', telco: 'Viettel', start_stamp: '2026-11-03 11:00:00', billsec: 0, duration: 0, hangup_cause: 'CALL_REJECTED', account_id: 'A' });
  const enriched = core.enrichData(rows, {});
  const a = core.computeCidReportAnalysis({ timeline, events: ev, rows: enriched, windowEnd });
  assert.equal(a.mttr.count, 8);
  assert.equal(a.mttr.presumedDead, 3);
  assert.equal(a.byTelco.find(t => t.telco === 'VT').presumedDead, 3);
  assert.equal(a.loss.wastedCalls, 20);
  assert.ok(a.findings.some(x => /vẫn quay vào CID đã chết/.test(x)));
  assert.ok(a.actions.some(x => /loại các CID đã khóa quá 48h/.test(x.text)));
  assert.equal(core.computeCidReportAnalysis({ timeline: core.buildCidTimeline([]) }), null);
  // Đưa vào phân tích tổng hợp thì điểm khóa số bị hạ và nhận xét CID dùng kết quả lịch sử.
  const cube = core.buildCube(enriched, { startDate: '2026-11-03', endDate: '2026-11-03', account: 'all', startTime: '00:00', endTime: '23:59', sections: ['common', 'report'] });
  const ins = core.computeOperationalInsights(cube, { cid: a });
  assert.equal(ins.scorecard.find(s => s.area === 'Khóa số CID').grade, 'bad');
  assert.ok(ins.notes.cid.some(x => /Lịch sử khóa: 8 lượt/.test(x)));
});

test('computeBilling — nhóm theo đầu số gọi ra cộng giây trước khi quy tiền, khớp tổng', () => {
  const row = (caller, billsec) => ({ start_stamp: '2026-09-01 10:00:00', account_id: '1', telco: 'Viettel',
    caller_id_number: caller, billsec });
  const rows = [row('0241234567', 6), row('0241234568', 6), row('0281234567', 0), row('0981234567', 125)];
  const cfg = { firstBlock: 6, nextBlock: 1, rate: 250, roundStep: 1000, onlyConnected: true, groupBy: 'day' };
  const res = core.computeBilling(rows, cfg);
  const byKey = Object.fromEntries(res.prefixes.map(p => [p.key, p]));
  assert.equal(byKey[core.mapPrefix('0241234567')].billedSec, 12);
  assert.equal(byKey[core.mapPrefix('0241234567')].billedCalls, 2);
  assert.equal(byKey[core.mapPrefix('0281234567')].billedCalls, 0);   // không tính cước nhưng vẫn đếm cuộc
  assert.equal(byKey[core.mapPrefix('0281234567')].calls, 1);
  assert.equal(res.prefixes.reduce((s, p) => s + p.billedSec, 0), res.totals.billedSec);
  // 12s × 250đ/phút = 50đ, làm tròn theo nhóm -> 0đ; trước đây cộng tiền từng cuộc 25đ đã làm tròn
  assert.equal(byKey[core.mapPrefix('0241234567')].cost, core.roundMoney(12 / 60 * 250, 1000));
});

test('computeHangupDuration — cùng kết quả với cube/duration.rs', () => {
  const rows = core.enrichData([
    ['0241234567', 2.9, 0, 'no_route_destination'],
    ['0241234567', 3, 0, ' NO_ROUTE_DESTINATION '],
    ['0991234567', 45, 0, 'NO_ANSWER'],
    ['0991234567', 400, 380, 'NORMAL_CLEARING'],
    ['0991234567', 61, 50, 'NORMAL_CLEARING'],
    ['0991234567', 0, 0, 'NORMAL_CLEARING'],
    ['0991234567', -5, 0, ''],
  ].map(([cid, duration, billsec, hangup_cause], k) => ({
    uuid: String(k), account_id: 'A', caller_id_number: cid, destination_number: '0900000000',
    start_stamp: '2026-12-01 08:00:00', duration, billsec, hangup_cause
  })), {});
  const v = core.computeHangupDuration(rows);
  assert.equal(v.bins.length, 10);
  assert.deepEqual(v.gateways, ['']);
  assert.deepEqual(v.prefixes, ['_024', '_099']);
  assert.deepEqual(v.causes, [
    { cause: 'NORMAL_CLEARING', group: 'Connected', total: 3 },
    { cause: 'NO_ROUTE_DESTINATION', group: 'Fail', total: 2 },
    { cause: 'NO_ANSWER', group: 'No Answer', total: 1 },
    { cause: 'UNKNOWN', group: 'Unknown', total: 1 },
  ]);
  assert.deepEqual(v.rows, [
    // [gw, đầu số, mã, giây, số cuộc, ...]: 2.9s→2, 3s→3, 400s chặn ở 301, âm→0
    [0, 0, 1, 2, 1, 3, 1],
    [0, 1, 0, 0, 1, 61, 1, 301, 1],
    [0, 1, 2, 45, 1],
    [0, 1, 3, 0, 1],
  ]);
  const params = { startDate: '2026-12-01', endDate: '2026-12-01', account: 'all', startTime: '00:00', endTime: '23:59' };
  assert.ok('hangupDuration' in core.buildCube(rows, { ...params, sections: ['time'] }));
  assert.ok(!('hangupDuration' in core.buildCube(rows, { ...params, sections: ['advanced'] })));
});

test('cùng một chỉ số khớp giữa mọi card (sample.csv + cuộc mã lỗi có billsec)', () => {
  const lines = require('node:fs').readFileSync(path.join(ROOT, 'tests/ui/fixtures/sample.csv'), 'utf8').trim().split(/\r?\n/);
  const head = lines[0].split(',');
  const raw = lines.slice(1).map(l => Object.fromEntries(l.split(',').map((v, i) => [head[i], v])));
  // Ca biên: mã lỗi nhưng có billsec -> vẫn là nghe máy, phút và cước cộng đúng một lần.
  const edge = (uuid, hangup_cause, billsec, duration) => ({ uuid, account_id: '101', caller_id_number: '0900000000',
    destination_number: '0919999999', start_stamp: '2026-10-05 09:00:00', end_stamp: '2026-10-05 09:01:00',
    duration, billsec, hangup_cause, telco: 'Viettel' });
  raw.push(edge('e1', 'NO_ROUTE_DESTINATION', 12, 20), edge('e2', 'CALL_REJECTED', 5, 9), edge('e3', 'UNALLOCATED_NUMBER', 7, 7));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});
  const cube = core.buildCube(rows, {});
  const ov = cube.overview, sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
  const answered = rows.filter(core.isConnectedStrict).length;
  const total = rows.length;

  // Tử số "nghe máy" và mẫu số "tổng cuộc" ở mọi nơi.
  const connected = {
    overview: ov.counts.Connected,
    goldenHours: sum(cube.goldenHours.cells.flat(), c => c.con),
    lineHealth: sum(cube.dailyPrefixStats, r => r.con),
    accountPerf: sum(cube.agentPerf, a => a.con),
    accountKpi: sum(cube.accountKPIs, a => a.connected),
    telco: sum(cube.telcoConnBreakdown, t => t.con),
    prefix: sum(Object.values(cube.byPrefix), p => p.Connected),
    attempt: sum(cube.attemptStats.byAttempt, a => a.connected),
  };
  for (const [card, n] of Object.entries(connected)) assert.equal(n, answered, `nghe máy ở ${card}`);
  for (const [card, n] of Object.entries({
    goldenHours: sum(cube.goldenHours.cells.flat(), c => c.tot), lineHealth: sum(cube.dailyPrefixStats, r => r.tot),
    accountPerf: sum(cube.agentPerf, a => a.tot), telco: sum(cube.telcoConnBreakdown, t => t.total),
  })) assert.equal(n, total, `tổng cuộc ở ${card}`);
  assert.equal(ov.connectRate, +(answered / total * 100).toFixed(2));
  assert.equal(ov.answerRate, core.computeASRExcludingFail(rows));
  const ins = core.computeOperationalInsights(core.buildCube(rows, { sections: ['common', 'report'] }), {});
  assert.equal(ins.funnel[2].count, answered, 'phễu');

  // Phút: tổng billsec / 60 của mọi cuộc, giống cước trước khi làm tròn block.
  const billsec = sum(rows, r => Number(r.billsec) || 0);
  const billing = core.computeBilling(rows, { firstBlock: 1, nextBlock: 1, rate: 0, onlyConnected: true, groupBy: 'day' });
  for (const [card, m] of Object.entries({
    overview: ov.totalMinutes, perDay: sum(cube.minutesPerDay.minutes, m => m),
    accountPerf: sum(cube.agentPerf, a => a.minutes), accountKpi: sum(cube.accountKPIs, a => a.minutes),
    billingRaw: billing.totals.rawSec / 60,
  })) assert.ok(Math.abs(m - billsec / 60) < 0.05, `phút ở ${card}: ${m} vs ${billsec / 60}`);
});

test('chú giải: mỗi chỉ số có công thức, mẫu số, ví dụ; tiêu đề card dẫn đúng mục', () => {
  for (const e of core.METRIC_GLOSSARY) for (const k of ['name', 'formula', 'denominator', 'example']) assert.ok(e[k], `${e.id}.${k}`);
  assert.deepEqual(new Set(core.METRIC_GLOSSARY.map(e => e.id)).size, core.METRIC_GLOSSARY.length);
  assert.ok(core.glossaryForTitle('Nhà mạng nào có tỷ lệ nghe máy cao nhất?').includes('connectRate'));
  assert.ok(!core.glossaryForTitle('Tỷ lệ nghe máy khi đổ chuông đạt bao nhiêu?').includes('connectRate'));
  assert.ok(core.glossaryForTitle('Tỷ lệ nghe máy khi đổ chuông đạt bao nhiêu?').includes('answerRate'));
  assert.ok(core.glossaryForTitle('Chi phí biến động theo kỳ thế nào?').includes('billedMinutes'));
});

test('computeCallDistributions: biên thời lượng, phễu, cuộc ngắn, phân vị đổ chuông, nguyên nhân lỗi', () => {
  const row = (o) => ({ date: '2026-12-01', hour: '09', account_id: 'A', telco: 'VIETTEL', prefix: 'vbn_vt', duration: 0, billsec: 0, ...o });
  const rows = [
    row({ connType: 'Connected', billsec: 0.4, duration: 10 }),          // 0,4 giây -> cột 1 (làm tròn lên), ngắn < 5
    row({ connType: 'Connected', billsec: 30, duration: 40 }),           // đúng ngưỡng hoàn tất
    row({ connType: 'Connected', billsec: 600, duration: 605 }),         // cột cuối
    row({ connType: 'Connected', billsec: 601, duration: 601, hour: '10' }), // quá 600 -> billsecOver
    row({ connType: 'No Answer' }),
    row({ connType: 'Fail', hangup_cause: ' normal_temporary_failure ', destination_number: '0901', account_id: 'B' }),
    row({ connType: 'Fail', hangup_cause: '', destination_number: '0901', account_id: 'B' }),
    row({ connType: 'CID_Blocked', hangup_cause: 'CALL_REJECTED', telco: '' }),
    row({ connType: 'Connected', billsec: 5, duration: 3, date: 'Unknown' }), // delay âm -> bỏ; ngày lỗi -> không vào byDay
  ];
  const d = core.computeCallDistributions(rows);
  assert.deepEqual(d.funnel, { total: 9, connected: 5, completed: 3, completedSec: 30 });
  assert.equal(d.billsecHist.length, core.CALL_DIST_MAX_SEC + 1);
  assert.equal(d.billsecHist[1], 1); assert.equal(d.billsecHist[30], 1); assert.equal(d.billsecHist[600], 1); assert.equal(d.billsecHist[5], 1);
  assert.equal(d.billsecOver, 1);
  assert.deepEqual(d.byDay, [['2026-12-01', 8, 4, 1]]);
  assert.deepEqual(d.byHour, [['2026-12-01 09', 7, 3, 1], ['2026-12-01 10', 1, 1, 0]]);
  assert.equal(Object.values(d.direction).reduce((a, b) => a + b, 0), 9);
  assert.deepEqual(d.shortCalls.thresholds, [5, 10, 15, 20, 30]);
  assert.equal(d.shortCalls.connected, 5);
  assert.deepEqual(d.shortCalls.all, [1, 2, 2, 2, 2]);              // 0,4 và 5 giây (5 không < 5)
  assert.deepEqual(d.shortCalls.byAccount, [['A', 5, 1, 2, 2, 2, 2]]);
  assert.deepEqual(d.answerDelay, [{ tel: 'VIETTEL', n: 4, p50: 5, p90: 10, p95: 10 }]); // delay 9,6 / 10 / 5 / 0
  assert.deepEqual(d.errorCombos.map(c => c.join('|')).sort(), [
    'CALL_REJECTED|Unknown|vbn_vt|CID_Blocked|1', 'NORMAL_TEMPORARY_FAILURE|VIETTEL|vbn_vt|Fail|1', 'UNKNOWN|VIETTEL|vbn_vt|Fail|1']);
  assert.equal(d.failCauses.total, 2);
  const byCause = Object.fromEntries(d.failCauses.causes.map(c => [c.cause, c]));
  assert.equal(byCause.NORMAL_TEMPORARY_FAILURE.network, true);
  assert.equal(byCause[''].network, false);
  assert.deepEqual([byCause[''].accounts, byCause[''].destinations], [1, 1]);
});

test('buildCube.callDist tính trên toàn bộ dòng đã lọc (không lấy mẫu)', () => {
  const raw = Array.from({ length: 1200 }, (_, i) => ({
    uuid: 'u' + i, start_stamp: `2026-12-0${1 + (i % 3)} 0${i % 10}:00:00`, caller_id_number: '0981234567',
    destination_number: '090' + String(i).padStart(7, '0'), account_id: 'A' + (i % 4),
    duration: 20 + (i % 7), billsec: i % 5 ? (i % 700) : 0, hangup_cause: i % 5 ? 'NORMAL_CLEARING' : 'NO_ANSWER',
  }));
  const rows = core.enrichData(core.normalizeCallRecords(raw), {});
  const cube = core.buildCube(rows, { sections: ['common'] });
  assert.equal(cube.callDist.funnel.total, rows.length);
  assert.deepEqual(cube.callDist, core.computeCallDistributions(rows));
  assert.equal(cube.callDist.billsecHist.reduce((a, b) => a + b, 0) + cube.callDist.billsecOver, rows.filter(r => Number(r.billsec) > 0).length);
  assert.ok(!core.buildCube(rows, { sections: ['billing'] }).callDist, 'tab không cần thì không tính');
});


test('CID prefix groups — normalize caller CID, exact prefixes, configurable disjoint groups',()=>{
  const groups=core.validateCidPrefixGroups([{name:'Vina CID',prefixes:'091, 094'},{name:'Mobi CID',prefixes:['090','093']}]);
  assert.equal(core.cidPrefixKey('+84911234567','cid',groups),'091');
  assert.equal(core.cidPrefixKey('84941234567','group',groups),'Vina CID');
  assert.equal(core.cidPrefixKey('0901234567','group',groups),'Mobi CID');
  assert.equal(core.cidPrefixKey('0581234567','group',groups),core.CID_PREFIX_UNGROUPED);
  assert.equal(core.cidPrefixKey('','cid',groups),'');
  assert.throws(()=>core.validateCidPrefixGroups([{name:'A',prefixes:'091'},{name:'B',prefixes:'091'}]),/091/);
  assert.throws(()=>core.validateCidPrefixGroups([{name:'A',prefixes:'91'}]),/3 chữ số/);
  assert.throws(()=>core.validateCidPrefixGroups([{name:'A',prefixes:'091'},{name:'a',prefixes:'094'}]),/Tên nhóm/);
  assert.equal(core.mapPrefix('0911234567'),'vbn_vina');
});

test('CID daily calls — full counts, destination independent, telco/gateway separated',()=>{
  const rows=Array.from({length:6000},(_,i)=>({caller_id_number:i<3000?'+84581234567':'0581234567',destination_number:'0909999999',date:'2026-12-01',start_stamp:'2026-12-01 08:00:00',telco:i<4000?'Viettel':'Mobi',gateway:'G1'}));
  const daily=core.computeCidDailyCalls(rows);
  assert.equal(daily.reduce((n,r)=>n+r.calls,0),6000);
  assert.equal(daily.length,2);
  assert.ok(daily.every(r=>r.cid==='0581234567'));
  assert.deepEqual(daily.map(r=>r.calls),[4000,2000]);
  const cube=core.buildCube(rows,{sections:['cid'],startDate:'2026-12-01',endDate:'2026-12-01',account:'all'});
  assert.equal(cube.cidDailyCalls.reduce((n,r)=>n+r.calls,0),6000);
  assert.ok(Array.isArray(core.slimCubeForTransfer(cube).cidDailyCalls));
});

test('CID advice and correlation — exact prefix and configured group join the same calls and blocks',()=>{
  const day='2026-12-01',groups=core.validateCidPrefixGroups([{name:'Vina CID',prefixes:'091,094'}]);
  const events=[{cid:'0911234567',routing:'A',telco:'VT',kind:'block',ts:day+' 08:00:00'},{cid:'0941234567',routing:'A',telco:'VT',kind:'block',ts:day+' 09:00:00'}];
  for(const mode of ['cid','group']){
    const prefixOf=cid=>core.cidPrefixKey(cid,mode,groups);
    const calls={gateway:[],prefix:mode==='cid'?[{key:'091',day,calls:2000},{key:'094',day,calls:2000}]:[{key:'Vina CID',day,calls:4000}]};
    const opts={prefixOf,minCalls:1,minDays:1,dim:'prefix'};
    const advice=core.computeCidCallingAdvice(events,calls,opts);
    assert.equal(advice.overall.prefix.avg,0.5);
    const rows=events.map(e=>({caller_id_number:e.cid,date:day}));
    const load=core.computeCidLoadLock(events,calls,rows,opts);
    assert.equal(load.n,mode==='cid'?2:1);
    assert.ok(load.points.every(p=>p.rate===0.5));
    const breakdown=core.computeCidEventBreakdown(events,()=> 'G1',{prefixOf},[]);
    assert.equal(breakdown.prefix.length,mode==='cid'?2:1);
    assert.equal(breakdown.prefix.reduce((n,r)=>n+r.block,0),2);
  }
});


test('CID telco filter — log codes and destination carrier names use the same keys',()=>{
  for(const [code,name] of [['VT','Viettel'],['MB','MobiFone'],['VN','VinaPhone'],['OT','Other']]) {
    assert.equal(core.telcoBlockCode(code),code);
    assert.equal(core.telcoBlockCode(name),code);
  }
  assert.notEqual(core.telcoBlockCode('MB'),core.telcoBlockCode('VN'));
});


test('CID error cells: normalized CID, weighted groups, separate blocks and hourly/day buckets',()=>{
  const rows=[
    ...Array.from({length:9},()=>({caller_id_number:'84901234567',date:'2026-12-01',hour:'08',connType:'Connected'})),
    {caller_id_number:'0901234567',date:'2026-12-01',hour:'09',connType:'Fail'},
    {caller_id_number:'0931234567',date:'2026-12-02',hour:'08',connType:'CID_Blocked'},
    {caller_id_number:'',date:'2026-12-02',hour:'08',connType:'Fail'}
  ];
  const cells=core.computeCidErrorCells(rows);
  assert.equal(cells.length,3);
  const cids=core.summarizeCidErrors(cells);
  assert.equal(cids[0].total,10);assert.equal(cids[0].rate,10);
  assert.equal(cids[0].buckets.length,1);
  assert.equal(core.summarizeCidErrors(cells,'cid',null,'hour')[0].buckets.length,2);
  const groups=core.summarizeCidErrors(cells,'group',[{name:'test',prefixes:['090','093']}]);
  assert.equal(groups.length,1);assert.equal(groups[0].total,11);
  assert.equal(groups[0].rate,100/11);assert.equal(groups[0].blocked,1);
  assert.equal(groups[0].buckets[1].rate,0);
  assert.deepEqual(core.summarizeCidErrors([]),[]);
});
