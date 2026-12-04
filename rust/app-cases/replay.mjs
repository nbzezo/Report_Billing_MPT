// So máy chủ Python gốc với cửa trước Rust trên cùng dữ liệu mẫu tổng hợp (ADR-004, ADR-006).
// Dùng: node replay.mjs <mpt-dashboard.exe> [số dòng mẫu] [lọc tên ca]
// Mỗi lần chạy dựng dữ liệu mới theo ngày hôm nay (make_fixture.py), chép thành hai thư mục gốc
// riêng (thao tác ghi bên này không ảnh hưởng bên kia), chạy hai máy chủ rồi gửi cùng các yêu cầu.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock_mpt.mjs';
import { startMockAi } from './mock_ai.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const [rustExe, rowArg, filter] = process.argv.slice(2);
const python = process.env.MPT_PYTHON || 'python';
const RUNTIME_FILES = ['V2_0_Call_Dashboard_MPT.html', 'dashboard-core.js', 'dashboard.css', 'dashboard-csv-worker.js',
  'analytics-worker.js', 'favicon.ico', 'version.json', 'vendor'];

function freePort() {
  return new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}
async function waitPort(port, ms = 90000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise(r => { const c = net.connect(port, '127.0.0.1', () => { c.end(); r(true); }); c.on('error', () => r(false)); });
    if (ok) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`cổng ${port} không mở`);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mpt-replay-'));
const rootA = path.join(work, 'python'), rootB = path.join(work, 'rust');
const mock = await startMock();
// Claude/Gemini của cả hai bản (SDK Python và HTTP của Rust) đi vào máy chủ AI giả lập.
const mockAi = await startMockAi();
process.env.ANTHROPIC_BASE_URL = mockAi.url;
process.env.GOOGLE_GEMINI_BASE_URL = mockAi.url;
const fixture = JSON.parse(execFileSync(python, [path.join(here, 'make_fixture.py'), rootA, rowArg || '30000', mock.url], { encoding: 'utf8' }).trim().split('\n').pop());
for (const f of RUNTIME_FILES) if (fs.existsSync(path.join(repo, f))) fs.cpSync(path.join(repo, f), path.join(rootA, f), { recursive: true });
fs.mkdirSync(path.join(rootA, 'scripts'), { recursive: true });
fs.cpSync(path.join(repo, 'scripts'), path.join(rootA, 'scripts'), { recursive: true, filter: s => !s.includes('__pycache__') });
fs.cpSync(rootA, rootB, { recursive: true });

const [portA, portB] = [await freePort(), await freePort()];
const procs = [
  spawn(python, [path.join(rootA, 'scripts', 'mpt_dashboard_server.py'), '--root', rootA, '--port', String(portA)], { cwd: rootA, stdio: 'ignore' }),
  spawn(rustExe, ['--root', rootB, '--port', String(portB), '--python', python], { cwd: rootB, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, MPT_AUTO_COMPACT: '0' } }),
];
const stop = () => procs.forEach(p => { try { p.kill(); } catch (_) {} });
process.on('exit', stop);
await Promise.all([waitPort(portA), waitPort(portB)]);

// ------------------------------------------------------------------ các ca
const P = fixture.profile, from = fixture.from, to = fixture.to;
const q = obj => new URLSearchParams(obj).toString();
const base = { profile_id: P, account_id: '0', caller_number: '', dest_number: '', outbound: '', from_day: from, to_day: to,
  hangupcause: '0', calltype: '', telco: '0' };
const json = body => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const billingCfg = extra => ({ startDate: from, startTime: '00:00', endDate: to, endTime: '23:59', account: '', telco: '',
  onlyConnected: true, firstBlock: 6, nextBlock: 6, rate: 800, roundStep: 1, groupBy: 'day', ...extra });
// Thời điểm thực (đồng bộ lúc nào, xác minh lúc nào...) khác nhau giữa hai lần gọi: bỏ khỏi so sánh.
const VOLATILE_KEYS = new Set(['databaseBytes', 'syncedAt', 'lastVerifiedAt', 'fetchedAt', 'builtAt', 'started_at', 'finished_at', 'updatedAt', 'lastSuccessfulAt']);
const vol = v => Array.isArray(v) ? v.map(vol) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).filter(([k]) => !VOLATILE_KEYS.has(k)).map(([k, x]) => [k, vol(x)])) : v;
const dayBefore = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() - n); return x.toISOString().slice(0, 10); };
const mockBase = { ...base, profile_id: 'mock-profile', from_day: dayBefore(to, 2), to_day: to };
// Ca lỗi của Claude/Gemini: chữ lỗi khác nhau có chủ ý (ADR-019), chỉ so có trường error.
const errorShape = v => ({ ...v, error: typeof v.error });
const askScope = { appliedFilterKey: 'k1', from: '2026-12-01', accounts: ['501'], ratio: 1.5, big: 12345678901234 };
const askContext = { meta: { rows: 10, note: 'có "ngoặc" và \\ gạch' }, overview: { asr: 0.4285714285714286, x: [1, 2.0, -0.5, 1e-7] } };
const cases = [
  ['trang chủ', '/'], ['file giao diện', '/V2_0_Call_Dashboard_MPT.html'], ['dashboard-core.js', '/dashboard-core.js'],
  ['css', '/dashboard.css'], ['plotly', '/vendor/plotly-2.24.2.min.js'], ['favicon', '/favicon.ico'],
  ['404 file lạ', '/scripts/call_store.py'], ['308 trang cũ', '/mpt_filter.html'], ['302 dashboard csv', '/dashboard?csv=%2Fapi%2Fcalldata.csv%3Fa%3D1%2B2'],
  ['302 dashboard tham số', '/dashboard?profile_id=x&from_day=2026-01-01&to_day=&a=1&a=2'],
  ['304 chưa đổi', '/dashboard.css', { headers: { 'If-Modified-Since': 'Fri, 01 Jan 2100 00:00:00 GMT' } }],
  ['HEAD file', '/dashboard.css', { method: 'HEAD' }],
  ['403 khác site', '/api/profiles', { headers: { 'Sec-Fetch-Site': 'cross-site' } }],
  ['profiles', '/api/profiles'], ['accounts cached', `/api/accounts?${q({ profile_id: P, cached: '1' })}`],
  ['account-names', '/api/account-names'], ['data-status', `/api/data-status?${q({ profile_id: P })}`],
  ['data-status light', `/api/data-status?${q({ profile_id: P, light: '1' })}`],
  ['export-progress lạ', '/api/export-progress?job_id=khong-co'],
  ['cid-events', `/api/cid-events?${q({ profile_id: P, days: '7' })}`],
  ['gateway-map', `/api/gateway-map?${q({ profile_id: P })}`], ['gateway-cids', `/api/gateway-cids?${q({ profile_id: P })}`],
  ['llm-config', '/api/llm-config'],
  ['bundle', `/api/report-bundle?${q({ ...base, sync: 'none', cube_sections: JSON.stringify(['common', 'overview']) })}`],
  ['bundle 1 tài khoản', `/api/report-bundle?${q({ ...base, account_id: '2003', sync: 'none' })}`],
  ['cube giờ', `/api/report-cube?${q({ ...base, start_time: '08:00', end_time: '17:00', cube_sections: JSON.stringify(['common', 'time']) })}`],
  ['cube nâng cao, retry', `/api/report-cube?${q({ ...base, ccu_scope: 'occupied', retry: JSON.stringify({ windowMinutes: 15, scope: 'system' }), cube_sections: JSON.stringify(['advanced', 'report']) })}`],
  ['cube lọc nhà mạng', `/api/report-cube?${q({ ...base, telco: 'viettel', outbound: '1' })}`],
  ['call-details SQL', `/api/call-details?${q({ ...base, detail: JSON.stringify({ startDate: from, endDate: to, statuses: ['Fail', 'Connected'] }), offset: '3', limit: '20' })}`],
  ['call-details gateway', `/api/call-details?${q({ ...base, detail: JSON.stringify({ gatewayKey: 'GW-1' }), limit: '20' })}`],
  ['billing-report', '/api/billing-report', json({ params: base, cfg: billingCfg() })],
  ['billing-report giờ', '/api/billing-report', json({ params: base, cfg: billingCfg({ groupBy: 'hour', onlyConnected: false, account: '101' }) })],
  ['billing-detail', '/api/billing-detail', json({ params: base, cfg: billingCfg(), offset: 2, limit: 15 })],
  ['billing JSON hỏng', '/api/billing-report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{hỏng' }],
  ['calldata.csv', `/api/calldata.csv?${q({ ...base, sync: 'none' })}`],
  ['calldata.csv lọc', `/api/calldata.csv?${q({ ...base, sync: 'none', account_id: '101,acc-x', dest_number: '' })}`],
  ['ngày sai', `/api/report-bundle?${q({ ...base, from_day: 'abc', sync: 'none' })}`],
  ['ngoài 60 ngày', `/api/report-bundle?${q({ ...base, from_day: '2020-01-01', sync: 'none' })}`],
  ['đến ngày tương lai', `/api/report-bundle?${q({ ...base, to_day: '2099-01-01', sync: 'none' })}`],
  ['clientlog', '/api/clientlog', json({ kind: 'test', message: 'xin chào' })],
  ['POST 404', '/api/khong-co', json({})], ['DELETE profile lạ', `/api/profiles?id=khong-co`, { method: 'DELETE' }],
  // Bản Rust sắp lại bảng thật (ADR-010) nên số byte khác: chỉ so cấu trúc kết quả.
  ['db-compact', '/api/db-compact', { ...json({}), normalize: v => ({ keys: Object.keys(v).sort(), numbers: Object.values(v).every(Number.isFinite) }) }],
  // Sau khi sắp lại: dữ liệu và thứ tự dòng phải y như trước.
  ['bundle sau sắp lại', `/api/report-bundle?${q({ ...base, sync: 'none' })}`],
  ['csv sau sắp lại', `/api/calldata.csv?${q({ ...base, sync: 'none' })}`],
  ['chi tiết sau sắp lại', `/api/call-details?${q({ ...base, detail: JSON.stringify({ startDate: from, endDate: to }), offset: '100', limit: '50' })}`],
  // ---- đợt 2: kết nối MPT qua máy chủ giả lập (mock_mpt.mjs). Trường thời gian thực bỏ qua (vol).
  ['accounts live', `/api/accounts?${q({ profile_id: 'mock-profile' })}`],
  ['accounts live nodir', `/api/accounts?${q({ profile_id: 'mock-nodir' })}`],
  ['accounts cached sau tải', `/api/accounts?${q({ profile_id: 'mock-profile', cached: '1' })}`],
  ['accounts POST thông tin mới', '/api/accounts', json({ domain: mock.url.replace('http://', 'http://'), username: 'nodir', password: 'mock-pass' })],
  ['accounts POST thiếu', '/api/accounts', json({ domain: '', username: 'x' })],
  ['accounts sai mật khẩu', `/api/accounts?${q({ profile_id: 'mock-badpass' })}`],
  ['accounts profile lạ', `/api/accounts?${q({ profile_id: 'khong-co' })}`],
  ['lưu profile sai mật khẩu', '/api/profiles', json({ id: 'mock-new', domain: mock.url, username: 'mock', password: 'x' })],
  ['lưu profile không kết nối', '/api/profiles', json({ domain: 'http://127.0.0.1:9', username: 'a', password: 'b' })],
  ['lưu profile thiếu', '/api/profiles', json({ domain: '  ', username: 'a', password: 'b' })],
  ['lưu profile', '/api/profiles', json({ id: 'mock-new', name: '', domain: mock.url + '/duong/dan?x=1', username: ' mock ', password: 'mock-pass' })],
  ['lưu profile giữ mật khẩu', '/api/profiles', json({ id: 'mock-new', name: ' Đổi tên ', domain: mock.url, username: 'mock' })],
  ['profiles sau lưu', '/api/profiles', { normalize: vol }],
  ['bundle đồng bộ auto', `/api/report-bundle?${q({ ...mockBase, sync: 'auto', job_id: 'job-sync' })}`, { normalize: vol }],
  ['tiến độ job đồng bộ', '/api/export-progress?job=job-sync'],
  ['bundle lần hai (còn tươi)', `/api/report-bundle?${q({ ...mockBase, sync: 'auto' })}`, { normalize: vol }],
  ['csv force 1 tài khoản', `/api/calldata.csv?${q({ ...mockBase, account_id: '502', sync: 'force' })}`],
  ['bundle update 2 tài khoản', `/api/report-bundle?${q({ ...mockBase, account_id: '501,503', sync: 'update' })}`, { normalize: vol }],
  ['bundle nodir (tách chiều gọi)', `/api/report-bundle?${q({ ...mockBase, profile_id: 'mock-nodir', sync: 'auto' })}`, { normalize: vol }],
  ['csv nodir chiều vào', `/api/calldata.csv?${q({ ...mockBase, profile_id: 'mock-nodir', outbound: '2', sync: 'auto' })}`],
  ['bundle sync_account_id', `/api/report-bundle?${q({ ...mockBase, profile_id: 'mock-nodir', account_id: '602', sync_account_id: '602', sync: 'force' })}`, { normalize: vol }],
  ['đồng bộ sai mật khẩu', `/api/report-bundle?${q({ ...mockBase, profile_id: 'mock-badpass', sync: 'auto' })}`],
  ['đồng bộ profile lạ', `/api/calldata.csv?${q({ ...mockBase, profile_id: 'khong-co', sync: 'force' })}`],
  ['data-status sau đồng bộ', `/api/data-status?${q({ profile_id: 'mock-profile' })}`, { normalize: vol }],
  ['account-names POST', '/api/account-names', json({ names: { '501': ' Tên mới ', '': 'x', '502': 5, '503': null } })],
  ['account-names GET', '/api/account-names'],
  ['gateway-sync chưa map', `/api/gateway-sync?${q({ profile_id: 'mock-profile' })}`],
  ['gateway-map POST', '/api/gateway-map', { ...json({ profile_id: 'mock-profile', map: { '501': [{ routing_id: '6151', routing_name: 'R1' }],
    '502': ['6152', 'abc', '9999', '6152'], '503': { routing_id: ' 6151 ' }, ' ': ['1'] } }), normalize: vol }],
  ['gateway-sync', `/api/gateway-sync?${q({ profile_id: 'mock-profile', job_id: 'job-gw' })}`, { normalize: vol }],
  ['tiến độ job gateway', '/api/export-progress?job=job-gw'],
  ['gateway-cids sau đồng bộ', `/api/gateway-cids?${q({ profile_id: 'mock-profile' })}`, { normalize: vol }],
  ['gateway-automap không tải', `/api/gateway-automap?${q({ profile_id: 'mock-nodir', sync: '0' })}`, { normalize: vol }],
  ['gateway-automap', `/api/gateway-automap?${q({ profile_id: 'mock-profile' })}`, { normalize: vol }],
  ['gateway-map sau automap', `/api/gateway-map?${q({ profile_id: 'mock-profile' })}`, { normalize: vol }],
  ['bundle sau gateway', `/api/report-bundle?${q({ ...mockBase, sync: 'none' })}`, { normalize: vol }],
  ['cid-events đồng bộ', `/api/cid-events?${q({ profile_id: 'mock-profile', days: '4', sync: '1', job_id: 'job-cid' })}`],
  ['cid-events đọc cache', `/api/cid-events?${q({ profile_id: 'mock-profile', days: '4' })}`],
  ['cid-events days lạ', `/api/cid-events?${q({ profile_id: 'mock-profile', days: 'abc' })}`],
  // ---- đợt 3: AI (máy chủ AI giả lập mock_ai.mjs) và phân tích rủi ro.
  ['llm-config lưu', '/api/llm-config', json({ activeProvider: 'anthropic', providers: {
    anthropic: { apiKey: ' key-good ', model: 'claude-x' }, gemini: { apiKey: 'key-good', model: 'gem-x', baseUrl: 'bỏ qua' },
    deepseek: { apiKey: 'key-good', model: 'ds', baseUrl: mockAi.url + '/ds/' }, gateway: { apiKey: 'key-bad', model: 'gw', baseUrl: mockAi.url + '/v1' },
    khac: { apiKey: 'x' } }, features: { explain: { provider: 'gemini' }, chat: { provider: 'deepseek', enabled: 1 },
    riskReport: { provider: 'gateway' }, summary: { enabled: true, provider: 'lạ' }, khac: { enabled: false } } })],
  ['llm-config sau lưu', '/api/llm-config'],
  ['llm test đã lưu', '/api/llm-config/test', json({ provider: 'anthropic' })],
  ['llm test deepseek', '/api/llm-config/test', json({ provider: 'deepseek', model: 'ds-2' })],
  ['llm test cổng sai key', '/api/llm-config/test', json({ provider: 'gateway' })],
  ['llm test thiếu base url', '/api/llm-config/test', json({ provider: 'gateway', baseUrl: '' })],
  ['llm test provider lạ', '/api/llm-config/test', json({ provider: 'x' })],
  ['llm test model rỗng', '/api/llm-config/test', json({ provider: 'anthropic', model: 'empty' })],
  ['llm test gemini sai key', '/api/llm-config/test', { ...json({ provider: 'gemini', apiKey: 'key-bad' }), normalize: errorShape }],
  ['llm test claude sai key', '/api/llm-config/test', { ...json({ provider: 'anthropic', apiKey: 'sai' }), normalize: errorShape }],
  ['llm-ask tóm tắt', '/api/llm-ask', json({ mode: 'summary', context: askContext, scope: askScope, question: 'Tình hình thế nào?' })],
  ['llm-ask giải thích markdown', '/api/llm-ask', json({ mode: 'explain', context: { row: { cid: '0912', fail: 3 } }, question: 'MARKDOWN giúp tôi' })],
  ['llm-ask chat có lịch sử', '/api/llm-ask', json({ mode: 'chat', context: askContext, scope: askScope, question: 'FENCE thử',
    history: [{ role: 'user', content: 'câu 1' }, { role: 'assistant', content: { a: 1 } }, { role: 'system', content: 'bỏ' }, 'lạ',
      { role: 'user', content: '' }, { role: 'user', content: 'câu 2' }, { role: 'assistant', content: 'đáp 2' }, { role: 'user', content: 'câu 3' }] })],
  ['llm-ask nhận xét báo cáo', '/api/llm-ask', json({ mode: 'report', context: askContext, scope: askScope })],
  ['llm-ask mode lạ', '/api/llm-ask', json({ mode: 'x' })],
  ['llm-ask thiếu phạm vi', '/api/llm-ask', json({ mode: 'summary', context: askContext, scope: { appliedFilterKey: '' } })],
  ['llm-ask quá lớn', '/api/llm-ask', json({ mode: 'summary', context: { meta: {}, big: 'x'.repeat(800001) }, scope: askScope })],
  ['rủi ro thiếu profile', '/api/risk-analysis', json({ telco: 'Viettel' })],
  ['rủi ro (AI lỗi)', '/api/risk-analysis', json({ profile_id: 'mock-profile', from_day: mockBase.from_day, to_day: mockBase.to_day })],
  ['llm-config tắt chat, đổi riskReport', '/api/llm-config', json({ features: { chat: { enabled: false }, riskReport: { provider: 'deepseek' } },
    providers: { gemini: { clearApiKey: true } } })],
  ['llm-ask chat đã tắt', '/api/llm-ask', json({ mode: 'chat', context: askContext, scope: askScope })],
  ['rủi ro có nhận xét AI', '/api/risk-analysis', json({ profile_id: 'mock-profile', telco: ' Mobi ', from_day: mockBase.from_day, to_day: mockBase.to_day })],
  ['rủi ro lần hai (cache)', '/api/risk-analysis', json({ profile_id: 'mock-profile', telco: ' Mobi ', from_day: mockBase.from_day, to_day: mockBase.to_day })],
  ['rủi ro ngày sai', '/api/risk-analysis', json({ profile_id: 'mock-profile', from_day: 'abc', to_day: mockBase.to_day })],
  ['xóa profile', '/api/profiles?id=mock-new', { method: 'DELETE' }],
  ['profiles cuối', '/api/profiles', { normalize: vol }],
].filter(([name]) => !filter || name.includes(filter));

// Header so sánh: những header người dùng/giao diện phụ thuộc vào.
const HEADERS = ['content-type', 'content-disposition', 'location', 'cache-control', 'content-security-policy', 'x-frame-options',
  'x-mpt-cache', 'x-mpt-last-call', 'x-mpt-synced-at', 'x-mpt-missing-days'];
async function call(port, url, opt = {}) {
  const t = performance.now();
  const { normalize, ...init } = opt;
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { redirect: 'manual', ...init });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: Object.fromEntries(HEADERS.map(h => [h, res.headers.get(h)])), body, ms: performance.now() - t };
}
function compareBodies(a, b, type, normalize = v => v) {
  if (/json/.test(type || '')) {
    try { assert.deepStrictEqual(normalize(JSON.parse(b.toString('utf8'))), normalize(JSON.parse(a.toString('utf8')))); return null; }
    catch (e) { return 'JSON khác: ' + String(e.message).split('\n').slice(0, 12).join('\n      '); }
  }
  return a.equals(b) ? null : `thân khác (${a.length} vs ${b.length} byte)`;
}
// Ngày/giờ hiện tại trong một số trường làm hai lần gọi khác nhau theo thời gian thực: bỏ qua.
const VOLATILE = ['x-mpt-synced-at'];
let failed = 0;
const totals = { python: 0, rust: 0 };
for (const [name, url, opt] of cases) {
  const a = await call(portA, url, opt), b = await call(portB, url, opt);
  totals.python += a.ms; totals.rust += b.ms;
  const problems = [];
  if (a.status !== b.status) problems.push(`status ${a.status} vs ${b.status}`);
  for (const h of HEADERS) if (!VOLATILE.includes(h) && a.headers[h] !== b.headers[h]) problems.push(`header ${h}: ${a.headers[h]} vs ${b.headers[h]}`);
  const d = compareBodies(a.body, b.body, a.headers['content-type'], opt && opt.normalize);
  if (d) problems.push(d);
  // REPLAY_DUMP=<thư mục>: ghi thân hai bên của ca lệch để xem toàn bộ khác biệt.
  if (problems.length && process.env.REPLAY_DUMP) {
    fs.mkdirSync(process.env.REPLAY_DUMP, { recursive: true });
    const safe = name.replace(/[^\p{L}\p{N}]+/gu, '_');
    fs.writeFileSync(path.join(process.env.REPLAY_DUMP, `${safe}.python`), a.body);
    fs.writeFileSync(path.join(process.env.REPLAY_DUMP, `${safe}.rust`), b.body);
  }
  if (problems.length) failed++;
  console.log(`${problems.length ? 'KHÁC ' : 'KHỚP '} ${name}: python ${Math.round(a.ms)} ms, rust ${Math.round(b.ms)} ms${problems.length ? '\n    ' + problems.join('\n    ') : ''}`);
}
// Trạng thái DB và file cache sau mọi ca phải giống nhau (bỏ cột thời gian thực).
if (!filter) {
  const dump = root => execFileSync(python, [path.join(here, 'dump_state.py'), root], { encoding: 'utf8', maxBuffer: 1 << 30 });
  const [da, db] = [dump(rootA), dump(rootB)];
  if (da !== db) {
    failed++;
    const la = da.split('\n'), lb = db.split('\n');
    const i = la.findIndex((l, k) => l !== lb[k]);
    console.log(`KHÁC  trạng thái DB/cache: dòng ${i + 1}\n    python: ${la[i]}\n    rust:   ${lb[i]}`);
  } else console.log(`KHỚP  trạng thái DB/cache (${da.split('\n').length} dòng)`);
  cases.push(['trạng thái DB/cache']);
}
console.log(`\n${cases.length - failed}/${cases.length} ca khớp; tổng python ${Math.round(totals.python)} ms, rust ${Math.round(totals.rust)} ms`);
stop();
mock.close();
mockAi.close();
setTimeout(() => { try { fs.rmSync(work, { recursive: true, force: true }); } catch (_) {} process.exit(failed ? 1 : 0); }, 500);
