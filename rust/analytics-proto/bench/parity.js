'use strict';
// So kết quả theo giao thức worker: chạy analytics-worker.js THẬT (Node) và bản Rust cạnh nhau,
// gửi cùng chuỗi thông điệp, so từng kết quả, đo thời gian mỗi lệnh và RAM đỉnh của mỗi tiến trình.
// Dùng: node parity.js <repo> <rust.exe> <profile_id> <from_day> <to_day> [only-op-index,...]
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const [repo, rustExe, profile, fromDay, toDay, onlyArg] = process.argv.slice(2);
const only = onlyArg ? new Set(onlyArg.split(',').map(Number)) : null;
const dbPath = path.join(repo, 'data', 'calls.sqlite3');
// Thư mục gốc tạm cho worker Node: cache bundle của nó không đụng .cache thật của repo.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-root-'));
// analytics-worker.js nằm trong legacy/ từ 4.4 (ADR-009); dashboard-core.js vẫn ở gốc (ADR-002).
fs.copyFileSync(path.join(repo, 'legacy', 'analytics-worker.js'), path.join(root, 'analytics-worker.js'));
fs.copyFileSync(path.join(repo, 'dashboard-core.js'), path.join(root, 'dashboard-core.js'));

function startEngine(name, cmd, args) {
  const child = spawn(cmd, args, { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const waiters = [];
  child.stdout.setEncoding('utf8'); // giải mã đúng ký tự nhiều byte bị cắt giữa hai mảnh
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      const w = waiters.shift();
      if (w) w(line);
    }
  });
  return {
    name, child,
    send(message) {
      return new Promise(resolve => {
        const t = performance.now();
        waiters.push(line => resolve({ ms: performance.now() - t, response: JSON.parse(line) }));
        child.stdin.write(JSON.stringify(message) + '\n');
      });
    }
  };
}

function diffs(a, b, p = '', out = []) {
  if (out.length >= 8) return out;
  try { assert.deepStrictEqual(b, a); return out; } catch (_) {}
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a) && a.length !== b.length) out.push(`${p}: độ dài node=${a.length} rust=${b.length}`);
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffs(a[k], b[k], p + '.' + k, out);
  } else {
    const show = v => { const s = JSON.stringify(v); return s && s.length > 160 ? s.slice(0, 160) + '…' : s; };
    out.push(`${p}: node=${show(a)} rust=${show(b)}`);
  }
  return out;
}

function peakMemory(pid) {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      `$p=Get-Process -Id ${pid}; '{0} {1}' -f $p.PeakPagedMemorySize64, $p.PeakWorkingSet64`], { encoding: 'utf8' }).trim().split(/\s+/);
    return { peakPrivateMB: Math.round(+out[0] / 1048576), peakWorkingSetMB: Math.round(+out[1] / 1048576) };
  } catch (_) { return null; }
}

(async () => {
  const engines = [
    startEngine('node', process.execPath, ['--max-old-space-size=8192', path.join(root, 'analytics-worker.js'), root]),
    startEngine('rust', rustExe, [root]),
  ];
  const params = { profile_id: profile, from_day: fromDay, to_day: toDay, account_id: '0', caller_number: '', dest_number: '',
    outbound: '', hangupcause: '0', calltype: '', telco: '0' };
  const base = (p, revision) => ({ dbPath, params: p, datasetKey: JSON.stringify({ params: p, revision }), datasetBaseKey: JSON.stringify({ params: p }) });
  const cubeParams = extra => Object.assign({ startDate: fromDay, endDate: toDay, startTime: '00:00', endTime: '23:59', account: 'all',
    ccuScope: 'answered', retry: {} }, extra);
  const billingCfg = extra => Object.assign({ startDate: fromDay, startTime: '00:00', endDate: toDay, endTime: '23:59', account: '', telco: '',
    onlyConnected: true, firstBlock: 6, nextBlock: 6, rate: 800, roundStep: 1, groupBy: 'day' }, extra);
  // Kịch bản: lấy tài khoản/gateway thật từ kết quả đầu tiên.
  const scenarios = [
    ['cube: mọi phần, cả ngày', () => ({ op: 'cube', ...base(params, 'r1'), cubeParams: cubeParams() })],
    ['cube: common+time 08-17h', () => ({ op: 'cube', ...base(params, 'r1'), cubeParams: cubeParams({ startTime: '08:00', endTime: '17:00', sections: ['common', 'time'] }) })],
    ['cube: report+quality', () => ({ op: 'cube', ...base(params, 'r1'), cubeParams: cubeParams({ sections: ['common', 'report', 'quality'] }) })],
    ['cube: 2 tài khoản, occupied, retry 15p system', ctx => ({ op: 'cube', ...base(params, 'r1'),
      cubeParams: cubeParams({ account: ctx.accounts.slice(0, 2), ccuScope: 'occupied', retry: { windowMinutes: 15, scope: 'system' }, sections: ['time', 'advanced'] }) })],
    ['cube: giờ qua đêm 22-06, 1 tài khoản', ctx => ({ op: 'cube', ...base(params, 'r1'),
      cubeParams: cubeParams({ account: ctx.accounts[0], startTime: '22:00', endTime: '06:00', sections: ['common', 'advanced'] }) })],
    ['billing: theo ngày, chỉ cuộc kết nối', () => ({ op: 'billing', ...base(params, 'r1'), cfg: billingCfg() })],
    ['billingDetail: trang 2', () => ({ op: 'billingDetail', ...base(params, 'r1'), cfg: billingCfg(), offset: 1000, limit: 20 })],
    ['billing: theo giờ, mọi cuộc, 1 tài khoản', ctx => ({ op: 'billing', ...base(params, 'r1'),
      cfg: billingCfg({ groupBy: 'hour', onlyConnected: false, account: ctx.accounts[0], firstBlock: 30, nextBlock: 6, roundStep: 100 }) })],
    ['detail: SQL, lọc trạng thái + giờ', () => ({ op: 'detail', ...base(params, 'r1'),
      detailParams: { startDate: fromDay, endDate: toDay, statuses: ['Fail', 'Connected'], startTime: '08:00', endTime: '12:00' }, offset: 10, limit: 25 })],
    ['detail: dataset, theo gateway', ctx => ({ op: 'detail', ...base(params, 'r1'),
      detailParams: { startDate: fromDay, endDate: toDay, gatewayKey: ctx.gateway }, offset: 5, limit: 25 })],
    ['bundle: 5000 dòng xem trước', () => ({ op: 'bundle', ...base(params, 'r1'), cubeParams: cubeParams({ sections: ['common', 'overview'] }), previewLimit: 5000 })],
    ['cube: vá 2 ngày cuối (revision mới)', () => ({ op: 'cube', ...base(params, 'r2'), refreshFrom: toDay, refreshTo: toDay, cubeParams: cubeParams() })],
    ['cube: lọc nhà mạng + chiều gọi (truy vấn đơn)', ctx => {
      const p = { ...params, telco: ctx.telco, outbound: '1' };
      return { op: 'cube', ...base(p, 'r1'), cubeParams: cubeParams() };
    }],
    ['op lạ', () => ({ op: 'nope', ...base(params, 'r1') })],
    ['invalidate', () => ({ op: 'invalidate' })],
  ];
  const ctx = {};
  let id = 0, failed = 0;
  const totals = { node: 0, rust: 0 };
  for (const [index, [label, make]] of scenarios.entries()) {
    if (only && !only.has(index) && index !== 0) continue;
    const message = { id: ++id, ...make(ctx) };
    const results = [];
    for (const e of engines) results.push(await e.send(message));
    const [n, r] = results;
    if (index === 0 && n.response.result) {
      ctx.accounts = n.response.result.meta.accountIds;
      const gw = (n.response.result.cube.gatewayFail || {}).rows || [];
      ctx.gateway = gw.length ? gw[0].gateway : '(chưa map)';
      ctx.telco = n.response.result.meta.telcos.find(t => t !== 'Unknown') || 'Viettel';
    }
    totals.node += n.ms; totals.rust += r.ms;
    let verdict;
    if (n.response.error || r.response.error) {
      verdict = (!!n.response.error === !!r.response.error) ? 'CÙNG LỖI' : `LỖI node=${n.response.error} rust=${r.response.error}`;
      if (!!n.response.error !== !!r.response.error) failed++;
    } else {
      const d = diffs(n.response.result, r.response.result);
      verdict = d.length ? 'KHÁC\n    ' + d.join('\n    ') : 'GIỐNG HỆT';
      if (d.length) failed++;
    }
    console.log(`[${index}] ${label}: node ${Math.round(n.ms)} ms, rust ${Math.round(r.ms)} ms — ${verdict}`);
  }
  console.log(`Tổng: node ${Math.round(totals.node)} ms, rust ${Math.round(totals.rust)} ms; khác: ${failed}`);
  for (const e of engines) console.log(e.name, JSON.stringify(peakMemory(e.child.pid)));
  await Promise.all(engines.map(e => new Promise(resolve => { e.child.once('exit', resolve); e.child.stdin.end(); e.child.kill(); })));
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) { /* thư mục tạm */ }
  process.exitCode = failed ? 1 : 0;
})();
