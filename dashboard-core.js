'use strict';
/* ==========================================================================
   dashboard-core.js — logic thuần (không DOM) dùng chung giữa:
     - trang V2_0_Call_Dashboard_MPT.html  (nạp qua <script src>)
     - Web Worker dashboard-csv-worker.js   (nạp qua importScripts)
     - Node  (tests/cube.test.mjs — nạp qua require, nhờ block export cuối file)

   Ở đây CHỈ được có: chuẩn hoá schema, phân loại cuộc gọi, enrich/filter/dedup,
   các hàm tổng hợp thuần (rows -> data). KHÔNG document / localStorage / Plotly.
   Mọi tham số cấu hình (ngưỡng, top-N, scope…) phải truyền vào, không đọc DOM.
   ========================================================================== */
(function (root) {

// Nhãn giao diện tập trung; giá trị nghiệp vụ (ví dụ connType) giữ nguyên.
const UI_LABELS = Object.freeze({
  status: Object.freeze({
    connected: 'Nghe máy', noAnswer: 'Không nghe', cancelled: 'Hủy',
    fail: 'Lỗi', cidBlocked: 'CID bị khóa', nonSystemFailure: 'Lỗi ngoài hệ thống', unknown: 'Không rõ'
  }),
  kpi: Object.freeze({
    totalCalls: 'Tổng cuộc', connectRate: 'Tỷ lệ nghe máy',
    validAsr: 'Tỷ lệ nghe máy khi đổ chuông', totalMinutes: 'Tổng phút gọi',
    averageBillsec: 'Thời lượng tính cước TB',
    longestFailRun: 'Chuỗi lỗi dài nhất',
    medianRandomNumber: 'Trung vị số ngẫu nhiên (RN)',
    repeatedDestinations: 'Số đích lặp'
  }),
  group: Object.freeze({ accountSummary: 'Tổng hợp theo tài khoản' }),
  action: Object.freeze({ update: 'Cập nhật', savedOnly: 'Chỉ xem dữ liệu đã lưu', forceReload: 'Tải lại toàn bộ từ MPT' }),
  toast: Object.freeze({ loaded: (calls, accounts) => `Đã tải ${calls} cuộc gọi của ${accounts} tài khoản` })
});
function statusLabel(connType) {
  return ({ Connected: UI_LABELS.status.connected, 'No Answer': UI_LABELS.status.noAnswer,
    Cancelled: UI_LABELS.status.cancelled, Fail: UI_LABELS.status.fail,
    CID_Blocked: UI_LABELS.status.cidBlocked,
    'Non-System Failure': UI_LABELS.status.nonSystemFailure,
    Unknown: UI_LABELS.status.unknown })[connType] || UI_LABELS.status.unknown;
}

// Định dạng đầu ra cho UI. Hàm pct nhận số phần trăm (46.5), pctFromRatio nhận tỷ lệ (0.465).
const __uiNumberFormatters = new Map();
function __uiNumber(digits, minimum = digits) {
  const key = `${minimum}:${digits}`;
  if (!__uiNumberFormatters.has(key)) __uiNumberFormatters.set(key,
    new Intl.NumberFormat('vi-VN', { minimumFractionDigits: minimum, maximumFractionDigits: digits }));
  return __uiNumberFormatters.get(key);
}
function __uiFinite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function __uiDateParts(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!match) return null;
  const [, year, month, day, hour = '00', minute = '00'] = match;
  const date = new Date(Number(year), Number(month) - 1, Number(day));
  if (date.getFullYear() !== Number(year) || date.getMonth() !== Number(month) - 1 || date.getDate() !== Number(day) || Number(hour) > 23 || Number(minute) > 59) return null;
  return { year, month, day, hour, minute };
}
const UIFormat = Object.freeze({
  int(value) { const n = __uiFinite(value); return n === null ? '—' : __uiNumber(0).format(n); },
  dec(value, digits = 1) { const n = __uiFinite(value); return n === null ? '—' : __uiNumber(Math.max(0, Math.min(6, digits))).format(n); },
  pct(value, digits = 1) { const n = __uiFinite(value); return n === null ? '—' : `${UIFormat.dec(n, digits)}%`; },
  pctFromRatio(value, digits = 1) { const n = __uiFinite(value); return n === null ? '—' : UIFormat.pct(n * 100, digits); },
  pp(value, digits = 1) { const n = __uiFinite(value); return n === null ? '—' : `${n >= 0 ? '+' : '−'}${UIFormat.dec(Math.abs(n), digits)} điểm`; },
  seconds(value) {
    const n = __uiFinite(value);
    if (n === null) return '—';
    const seconds = Math.round(Math.abs(n)), sign = n < 0 ? '−' : '';
    if (seconds < 60) return `${sign}${UIFormat.int(seconds)} giây`;
    if (seconds < 3600) return `${sign}${UIFormat.int(Math.floor(seconds / 60))} phút ${UIFormat.int(seconds % 60)} giây`;
    return `${sign}${UIFormat.int(Math.floor(seconds / 3600))} giờ ${String(Math.floor(seconds % 3600 / 60)).padStart(2, '0')} phút`;
  },
  minutes(value) { const n = __uiFinite(value); return n === null ? '—' : `${UIFormat.int(n)} phút`; },
  minutesLong(value) { const n = __uiFinite(value); return n === null ? '—' : `${UIFormat.minutes(n)}${Math.abs(n) >= 600 ? ` (≈ ${UIFormat.int(n / 60)} giờ)` : ''}`; },
  vnd(value) { const n = __uiFinite(value); return n === null ? '—' : `${UIFormat.int(n)} đ`; },
  compact(value) {
    const n = __uiFinite(value);
    if (n === null) return '—';
    if (Math.abs(n) >= 1e9) return `${UIFormat.dec(n / 1e9)} Tỷ`;
    if (Math.abs(n) >= 1e6) return `${UIFormat.dec(n / 1e6)} Tr`;
    if (Math.abs(n) >= 1e3) return `${UIFormat.dec(n / 1e3)} N`;
    return UIFormat.int(n);
  },
  date(value) { const p = __uiDateParts(value); return p ? `${p.day}/${p.month}/${p.year}` : '—'; },
  dateShort(value) { const p = __uiDateParts(value); return p ? `${p.day}/${p.month}` : '—'; },
  dateTime(value) { const p = __uiDateParts(value); return p ? `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}` : '—'; }
});

// ---------- Ngày giờ local ----------
function localISODate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function localISODateTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  return `${localISODate(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

// ---------- Retry helpers ----------
function retryTimestamp(row) {
  const value = row && row.start_ts !== undefined ? Number(row.start_ts) : Date.parse(String((row && row.start_stamp) || '').replace(' ', 'T'));
  return Number.isFinite(value) ? value : null;
}
function retryDelayBucket(minutes) {
  if (minutes <= 1) return '0–1 phút';
  if (minutes <= 3) return '1–3 phút';
  if (minutes <= 5) return '3–5 phút';
  if (minutes <= 15) return '5–15 phút';
  if (minutes <= 30) return '15–30 phút';
  return '30–60 phút';
}

// ---------- Prefix nhà mạng ----------
// Tập đầu số dựng MỘT lần (trước đây dựng 6 Set mới cho mỗi dòng — ~1 triệu lần).
const PREFIX_VIETTEL2 = new Set(['32', '33', '34', '35', '36', '37', '38', '39', '86', '96', '97', '98']);
const PREFIX_VINA2 = new Set(['81', '82', '83', '84', '85', '88', '91', '94']);
const PREFIX_MOBI2 = new Set(['70', '76', '77', '78', '79', '89', '90', '93']);
const PREFIX_VIETTEL3 = new Set(['032', '033', '034', '035', '036', '037', '038', '039', '086', '096', '097', '098']);
const PREFIX_VINA3 = new Set(['081', '082', '083', '084', '085', '088', '091', '094']);
const PREFIX_MOBI3 = new Set(['070', '076', '077', '078', '079', '089', '090', '093']);
// Đầu số CID cụ thể và nhóm do người dùng cấu hình là hai chiều riêng.
const CID_PREFIX_UNGROUPED = '(chưa phân nhóm)';
function defaultCidPrefixGroups(){
  return [
    {name:'vbn_vt',prefixes:['032','033','034','035','036','037','038','039','086','096','097','098']},
    {name:'vbn_vina',prefixes:['081','082','083','084','085','088','091','094']},
    {name:'vbn_mobi',prefixes:['070','076','077','078','079','089','090','093']},
    ...['024','028','058','059','092','099'].map(prefix=>({name:'_'+prefix,prefixes:[prefix]}))
  ];
}
function validateCidPrefixGroups(groups){
  if(!Array.isArray(groups)) throw new Error('Danh sách nhóm đầu số CID không hợp lệ.');
  const names=new Set(), prefixes=new Set();
  return groups.map(group=>{
    const name=String(group.name || '').trim();
    if(!name || name===CID_PREFIX_UNGROUPED || names.has(name.toLowerCase())) throw new Error('Tên nhóm phải có nội dung và không trùng nhau.');
    names.add(name.toLowerCase());
    const items=Array.isArray(group.prefixes)?group.prefixes:String(group.prefixes || '').split(/[\s,;]+/);
    const list=items.map(v=>String(v).trim()).filter(Boolean);
    if(!list.length) throw new Error('Nhóm '+name+' cần ít nhất một đầu số CID.');
    list.forEach(prefix=>{
      if(!/^0[0-9]{2}$/.test(prefix)) throw new Error('Đầu số CID phải có 3 chữ số, bắt đầu bằng 0: '+prefix);
      if(prefixes.has(prefix)) throw new Error('Đầu số CID '+prefix+' đang được khai báo nhiều lần.');
      prefixes.add(prefix);
    });
    return {name,prefixes:list};
  });
}
function cidPrefixKey(cid,mode,groups){
  const prefix=normalizeCidNational(cid).slice(0,3);
  if(!/^0[0-9]{2}$/.test(prefix)) return '';
  if(mode!=='group') return prefix;
  const group=(groups || defaultCidPrefixGroups()).find(g=>g.prefixes.includes(prefix));
  return group?group.name:CID_PREFIX_UNGROUPED;
}
// Compact enough for full-period CID statistics; never derived from the preview sample.
function computeCidDailyCalls(rows){
  const cells=new Map();
  (rows || []).forEach(r=>{
    const cid=normalizeCidNational(r.caller_id_number), day=String(r.date || r.start_stamp || '').slice(0,10);
    if(!cid || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const gateway=r.gateway || '(chưa map)', telco=telcoBlockCode(getTelco(r)) || 'OT';
    const key=JSON.stringify([day,cid,gateway,telco]);
    const cell=cells.get(key) || {day,cid,gateway,telco,calls:0};
    cell.calls++; cells.set(key,cell);
  });
  return [...cells.values()];
}
function mapPrefix(caller) {
  const s = normalizeCidNational(caller);
  if (s.length < 2) return 'Other';
  const p2 = s.slice(0, 2);
  const p3 = s.length >= 3 ? s.slice(0, 3) : '';
  const p4 = s.length >= 4 ? s.slice(0, 4) : '';

  // Cố Định
  if (p4 === '8424' || p2 === '24' || p3 === '024') return '_024';
  if (p4 === '8428' || p2 === '28' || p3 === '028') return '_028';

  // GTell
  if (p3 === '099' || p2 === '99') return '_099';
  if (p3 === '059' || p2 === '59') return '_059';

  // Vietnammobile
  if (p3 === '092' || p2 === '92') return '_092';
  if (p3 === '058' || p2 === '58') return '_058';

  if (PREFIX_VIETTEL2.has(p2) || PREFIX_VIETTEL3.has(p3)) return 'vbn_vt';
  if (PREFIX_VINA2.has(p2) || PREFIX_VINA3.has(p3)) return 'vbn_vina';
  if (PREFIX_MOBI2.has(p2) || PREFIX_MOBI3.has(p3)) return 'vbn_mobi';

  return 'Other';
}

// ---------- Phân loại cuộc gọi ----------
// Fail hangup causes (business rule override)
const Fail_Hangup_cause = new Set([
  "NO_ROUTE_DESTINATION",
  "DESTINATION_OUT_OF_ORDER",
  "NORMAL_TEMPORARY_FAILURE",
  "NETWORK_OUT_OF_ORDER",
  "SWITCH_CONGESTION",
  "CONGESTION",
  "RECOVERY_ON_TIMER_EXPIRE",
  "MANDATORY_IE_MISSING",
  "INCOMPATIBLE_DESTINATION",
  "BEARERCAPABILITY_NOTAVAIL",
  "SERVICE_NOT_IMPLEMENTED",
  "FACILITY_NOT_IMPLEMENTED",
  "MEDIA_TIMEOUT",
  "MEDIA_ERROR",
  "INTERWORKING",
  "CALL_BLOCKED",
  "OUTGOING_CALL_BARRED",
  "INCOMING_CALL_BARRED",
  "REQUESTED_CHAN_UNAVAIL",
  "UNKNOWN",
  "UNSPECIFIED",
  "CRASH",
  "SYSTEM_SHUTDOWN"
]);

/* Không phải lỗi tổng đài/nhà mạng: số đích không tồn tại hoặc sai định dạng. */
const NonSystemFailure_Hangup_cause = new Set([
  "UNALLOCATED_NUMBER",
  "INVALID_NUMBER_FORMAT"
]);

/* Thuê bao CÓ phản hồi nhưng cuộc gọi không thành — không phải lỗi mạng. */
const NoAnswer_Hangup_cause = new Set([
  "NO_USER_RESPONSE",
  "NO_ANSWER",
  "USER_BUSY",
  "USER_NOT_REGISTERED",
  "SUBSCRIBER_ABSENT",
  "NORMAL_UNSPECIFIED"
]);

/* Cuộc gọi do PHÍA MÌNH chủ động huỷ trước khi thuê bao kịp trả lời. */
const Cancelled_Hangup_cause = new Set([
  "ORIGINATOR_CANCEL",
  "LOSE_RACE",
  "MANAGER_REQUEST",
  "BLIND_TRANSFER"
]);

/**
 * Giải thích hangup_cause cho bảng lý do Fail. `sip` = cột SIP của bảng mã FreeSWITCH
 * ("Hangup Cause Code Table": mã FreeSWITCH gửi đi cho nguyên nhân này); để trống khi bảng
 * ghi "480*" (không có ánh xạ riêng) hoặc mã không có trong bảng. Nhà mạng trả về mã khác
 * vẫn có thể ra cùng nguyên nhân.
 */
const HANGUP_CAUSE_INFO = Object.freeze({
  UNALLOCATED_NUMBER: { sip: '404', vi: 'Số không tồn tại hoặc chưa được cấp' },
  NO_ROUTE_DESTINATION: { sip: '404', vi: 'Không có tuyến tới số đích' },
  NORMAL_CLEARING: { sip: '', vi: 'Kết thúc bình thường (một bên gác máy)' },
  USER_BUSY: { sip: '486', vi: 'Thuê bao bận' },
  NO_USER_RESPONSE: { sip: '408', vi: 'Thuê bao không phản hồi trong thời gian chờ' },
  NO_ANSWER: { sip: '480', vi: 'Đã đổ chuông nhưng không nhấc máy' },
  SUBSCRIBER_ABSENT: { sip: '480', vi: 'Thuê bao tắt máy hoặc ngoài vùng phủ sóng' },
  CALL_REJECTED: { sip: '603', vi: 'Cuộc gọi bị từ chối (thuê bao hoặc nhà mạng chặn)' },
  REDIRECTION_TO_NEW_DESTINATION: { sip: '410', vi: 'Chuyển hướng sang số khác' },
  DESTINATION_OUT_OF_ORDER: { sip: '502', vi: 'Thiết bị phía đích không hoạt động' },
  INVALID_NUMBER_FORMAT: { sip: '484', vi: 'Sai định dạng số hoặc số chưa đủ chữ số' },
  NORMAL_UNSPECIFIED: { sip: '480', vi: 'Kết thúc bình thường, không rõ lý do' },
  NORMAL_CIRCUIT_CONGESTION: { sip: '503', vi: 'Hết kênh trống' },
  NETWORK_OUT_OF_ORDER: { sip: '503', vi: 'Mạng gặp sự cố' },
  NORMAL_TEMPORARY_FAILURE: { sip: '503', vi: 'Lỗi tạm thời của mạng' },
  SWITCH_CONGESTION: { sip: '503', vi: 'Tổng đài quá tải' },
  REQUESTED_CHAN_UNAVAIL: { sip: '503', vi: 'Kênh yêu cầu không khả dụng' },
  OUTGOING_CALL_BARRED: { sip: '403', vi: 'Bị cấm gọi đi' },
  INCOMING_CALL_BARRED: { sip: '403', vi: 'Thuê bao đích bị cấm nhận cuộc gọi' },
  BEARERCAPABILITY_NOTAUTH: { sip: '403', vi: 'Không được phép dùng dịch vụ truyền tải' },
  BEARERCAPABILITY_NOTAVAIL: { sip: '503', vi: 'Dịch vụ truyền tải tạm thời không có' },
  SERVICE_NOT_IMPLEMENTED: { sip: '501', vi: 'Dịch vụ hoặc tùy chọn chưa được hỗ trợ' },
  FACILITY_NOT_IMPLEMENTED: { sip: '501', vi: 'Tính năng yêu cầu chưa được hỗ trợ' },
  INCOMPATIBLE_DESTINATION: { sip: '488', vi: 'Phía đích không tương thích (codec, thiết bị)' },
  MANDATORY_IE_MISSING: { sip: '', vi: 'Bản tin thiếu trường thông tin bắt buộc' },
  RECOVERY_ON_TIMER_EXPIRE: { sip: '504', vi: 'Hết giờ chờ phản hồi từ phía nhà mạng' },
  PROTOCOL_ERROR: { sip: '', vi: 'Lỗi giao thức' },
  INTERWORKING: { sip: '', vi: 'Lỗi liên mạng, không rõ nguyên nhân' },
  ORIGINATOR_CANCEL: { sip: '487', vi: 'Phía mình hủy trước khi thuê bao nhấc máy' },
  CRASH: { sip: '', vi: 'Lỗi nội bộ tổng đài' },
  SYSTEM_SHUTDOWN: { sip: '', vi: 'Tổng đài đang tắt' },
  LOSE_RACE: { sip: '', vi: 'Một nhánh gọi song song khác đã nhấc máy trước' },
  MANAGER_REQUEST: { sip: '', vi: 'Bị ngắt bởi lệnh quản trị hoặc API' },
  BLIND_TRANSFER: { sip: '', vi: 'Kết thúc sau khi chuyển cuộc gọi' },
  MEDIA_TIMEOUT: { sip: '', vi: 'Mất luồng thoại (RTP) quá thời gian chờ' },
  MEDIA_ERROR: { sip: '', vi: 'Lỗi luồng thoại' },
  CALL_BLOCKED: { sip: '', vi: 'Cuộc gọi bị chặn' },
  USER_NOT_REGISTERED: { sip: '', vi: 'Thuê bao chưa đăng ký' },
  CONGESTION: { sip: '', vi: 'Nghẽn mạng' },
  UNKNOWN: { sip: '', vi: 'Không rõ nguyên nhân' },
  UNSPECIFIED: { sip: '', vi: 'Không xác định' }
});
function hangupCauseInfo(cause) {
  return HANGUP_CAUSE_INFO[String(cause || '').trim().toUpperCase()] || null;
}

/* "Lỗi do đâu": gom nguyên nhân kết thúc của cuộc KHÔNG nghe máy theo nơi gây ra.
   MPT không xuất mã SIP thật (status_code trống), nên chỉ dựa vào hangup_cause. */
const FAIL_ORIGIN_GROUPS = Object.freeze([
  { key: 'route', label: 'Do tuyến / nhà mạng', causes: ['NO_ROUTE_DESTINATION', 'DESTINATION_OUT_OF_ORDER',
    'NORMAL_CIRCUIT_CONGESTION', 'NETWORK_OUT_OF_ORDER', 'NORMAL_TEMPORARY_FAILURE', 'SWITCH_CONGESTION',
    'REQUESTED_CHAN_UNAVAIL', 'BEARERCAPABILITY_NOTAVAIL', 'RECOVERY_ON_TIMER_EXPIRE', 'CONGESTION',
    'MEDIA_TIMEOUT', 'MEDIA_ERROR', 'CALL_BLOCKED'] },
  { key: 'config', label: 'Do cấu hình / hệ thống', causes: ['INCOMPATIBLE_DESTINATION', 'SERVICE_NOT_IMPLEMENTED',
    'FACILITY_NOT_IMPLEMENTED', 'INTERWORKING', 'PROTOCOL_ERROR', 'MANDATORY_IE_MISSING', 'OUTGOING_CALL_BARRED',
    'BEARERCAPABILITY_NOTAUTH', 'CRASH', 'SYSTEM_SHUTDOWN'] },
  { key: 'cid', label: 'CID bị khóa', causes: ['CALL_REJECTED'] },
  { key: 'number', label: 'Số đích sai', causes: [...NonSystemFailure_Hangup_cause, 'REDIRECTION_TO_NEW_DESTINATION'] },
  { key: 'subscriber', label: 'Do thuê bao', causes: [...NoAnswer_Hangup_cause, 'INCOMING_CALL_BARRED'] },
  { key: 'cancel', label: 'Phía mình hủy', causes: [...Cancelled_Hangup_cause] },
  { key: 'other', label: 'Không rõ', causes: [] }
]);
const __failOriginByCause = new Map(FAIL_ORIGIN_GROUPS.flatMap(g => g.causes.map(c => [c, g.key])));
function failOriginOf(cause) {
  return __failOriginByCause.get(String(cause || '').trim().toUpperCase()) || 'other';
}
/** Từ cube.gatewayHangupCause.rows: số cuộc không nghe máy theo Gateway × nhóm, kèm dòng "Tất cả Gateway" đầu tiên. */
function failOriginByGateway(gatewayCauseRows) {
  const empty = () => Object.fromEntries(FAIL_ORIGIN_GROUPS.map(g => [g.key, 0]));
  const all = { gateway: '', total: 0, groups: empty() };
  const byGw = new Map();
  for (const r of gatewayCauseRows || []) {
    const n = (r.total || 0) - (r.connected || 0);
    if (n <= 0) continue;
    let g = byGw.get(r.gateway);
    if (!g) byGw.set(r.gateway, g = { gateway: r.gateway, total: 0, groups: empty() });
    const key = failOriginOf(r.hangup_cause);
    g.groups[key] += n; g.total += n;
    all.groups[key] += n; all.total += n;
  }
  const rows = [...byGw.values()].sort((a, b) => b.total - a.total || String(a.gateway).localeCompare(String(b.gateway)));
  return all.total ? [all, ...rows] : [];
}

/** Tên ngắn tiếng Việt của mã kết thúc (bỏ phần giải thích trong ngoặc); mã lạ giữ nguyên. */
function hangupLabel(cause) {
  const info = hangupCauseInfo(cause);
  if (info) return info.vi.replace(/\s*\([^)]*\)\s*$/, '');
  return String(cause || '').trim() || 'Không rõ';
}

/** Đã nghe máy hay chưa — chỉ cần billsec > 0. */
function isConnectedStrict(rec) {
  return Number(rec && rec.billsec || 0) > 0;
}
/** Thứ tự hiển thị chuẩn của các nhóm phân loại — dùng chung cho mọi biểu đồ. */
const CONN_TYPES = ['Fail', 'CID_Blocked', 'Non-System Failure', 'No Answer', 'Cancelled', 'Connected'];
function emptyConnCounts() {
  return { Fail: 0, CID_Blocked: 0, 'Non-System Failure': 0, 'No Answer': 0, Cancelled: 0, Connected: 0, Unknown: 0 };
}

/**
 * Phân loại cuộc gọi. Thứ tự ưu tiên: khai thác hết thông tin trực tiếp
 * (hangup_cause, billsec) rồi mới suy đoán từ duration.
 */
function classifyCall(rec) {
  const duration = Number(rec.duration || 0);
  const billsec = Number(rec.billsec || 0);
  const hangup = (rec.hangup_cause || "").toString().trim().toUpperCase();

  // Có thời lượng tính cước là nghe máy, xét trước mã lỗi: tỷ lệ nghe máy, phút và cước cùng một tập cuộc.
  if (billsec > 0) return "Connected";
  if (hangup === "CALL_REJECTED") return "CID_Blocked";
  if (NonSystemFailure_Hangup_cause.has(hangup)) return "Non-System Failure";
  if (Fail_Hangup_cause.has(hangup)) return "Fail";
  if (Cancelled_Hangup_cause.has(hangup)) return "Cancelled";
  if (NoAnswer_Hangup_cause.has(hangup)) return "No Answer";
  if (duration > 0) return "No Answer";
  if (duration === 0) return "Fail";
  return "Unknown";
}
function dateKey(ts) { if (!ts) return 'Unknown'; return String(ts).slice(0, 10); }
function normalizeCallDirection(row) {
  const value = String(row && row.direction || '').trim().toLowerCase();
  if (value.includes('outbound') || value === 'out' || value === 'external' || value === '1') return 'Outbound';
  if (value.includes('inbound') || value === 'in' || value === 'internal' || value === '2') return 'Inbound';
  return 'Unknown';
}

// ---------- Telco ----------
const TELCO_NAME_MAP = {
  'vina': 'VinaPhone', 'vinaphone': 'VinaPhone', 'vnpt': 'VinaPhone', 'vinaphon': 'VinaPhone',
  'viettel': 'Viettel', 'vt': 'Viettel',
  'mobi': 'MobiFone', 'mobifone': 'MobiFone', 'mobiphone': 'MobiFone', 'mphone': 'MobiFone',
  'vietnamobile': 'Vietnamobile', 'vietnammobile': 'Vietnamobile', 'vnmobile': 'Vietnamobile', 'vnmobi': 'Vietnamobile',
  'gmobile': 'Gmobile', 'beeline': 'Gmobile', 'gtel': 'Gmobile',
  'fixed': 'Cố định', 'landline': 'Cố định', 'pstn': 'Cố định',
  'itel': 'Itel', 'wintel': 'Wintel', 'reddi': 'Reddi', 'vnsky': 'VNSKY', 'local': 'Cố định'
};
// Chỉ vài chục giá trị telco khác nhau cho cả triệu dòng -> nhớ kết quả.
const __telcoNameMemo = new Map();
function normalizeTelcoName(raw) {
  const v = String(raw || '').trim();
  if (!v) return 'Unknown';
  let out = __telcoNameMemo.get(v);
  if (out !== undefined) return out;
  const key = v.toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9]/g, '');
  out = TELCO_NAME_MAP[key] || v;
  if (__telcoNameMemo.size > 5000) __telcoNameMemo.clear();
  __telcoNameMemo.set(v, out);
  return out;
}
function getTelco(r) {
  const prefer = ['telco'];
  const candidates = [' telco', 'Telco', 'TELCO', 'dest_telco', 'dst_telco', 'telco_dest', 'telcol', 'telco_operator', 'operator', 'carrier'];
  for (const k of prefer) {
    if (r && Object.prototype.hasOwnProperty.call(r, k)) { const v = String(r[k] ?? '').trim(); if (v) return normalizeTelcoName(v); }
  }
  for (const k of candidates) {
    if (r && Object.prototype.hasOwnProperty.call(r, k)) { const v = String(r[k] ?? '').trim(); if (v) return normalizeTelcoName(v); }
  }
  if (r) {
    for (const k of Object.keys(r)) {
      const kl = String(k).toLowerCase().trim();
      if (kl === 'telco' || kl === 'telcol' || kl === 'dest_telco' || kl === 'dst_telco' || kl.includes('telco')) {
        const v = String(r[k] ?? '').trim(); if (v) return normalizeTelcoName(v);
      }
    }
  }
  return 'Unknown';
}

function isLikelyPhoneNumber(x) {
  const s = String(x || '').trim();
  if (!s) return false;
  if (!/^\d+$/.test(s)) return false;
  return (s.length >= 9 && s.length <= 12);
}

/* ==========================================================================
   [SECTION] SCHEMA NORMALIZATION — chuẩn hoá bản ghi thô (CSV/JSON, mẫu cũ &
   mẫu mới) về schema nội bộ snake_case.
   ========================================================================== */
function normalizeHeaderKey(key) {
  return String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const CSV_HEADER_ALIASES = {
  accountid: 'account_id', account: 'account_id', tenant: 'account_id',
  accountname: 'account_name',
  calleridnumber: 'caller_id_number', caller: 'caller_id_number',
  callernumber: 'caller_id_number', callerid: 'caller_id_number',
  fromnumber: 'caller_id_number', outnumber: 'caller_id_number',
  destinationnumber: 'destination_number', destination: 'destination_number',
  destnumber: 'destination_number', called: 'destination_number', tonumber: 'destination_number',
  ani: 'ani',
  uuid: 'uuid', calluuid: 'uuid', callid: 'uuid',
  startstamp: 'start_stamp', starttime: 'start_stamp', calldate: 'start_stamp',
  answerstamp: 'answer_stamp', answertime: 'answer_stamp',
  endstamp: 'end_stamp', endtime: 'end_stamp',
  duration: 'duration', callduration: 'duration',
  billsec: 'billsec', billsecs: 'billsec', billseconds: 'billsec',
  hangupcause: 'hangup_cause', cause: 'hangup_cause',
  statuscode: 'status_code', sipcode: 'status_code',
  telco: 'telco', carrier: 'telco', operator: 'telco',
  direction: 'direction',
  calltype: 'calltype',
  mos: 'mos',
  quality: 'quality_pct', qualitypercent: 'quality_pct',
  jitterminms: 'jitter_min', jittermin: 'jitter_min',
  jittermaxms: 'jitter_max', jittermax: 'jitter_max',
  jitterlossrate: 'jitter_loss_rate',
  packetcount: 'packet_count', skippacketcount: 'skip_packet_count',
  rtcppacketcount: 'rtcp_packet_count',
  rtcprttms: 'rtcp_rtt', rtcprtt: 'rtcp_rtt'
};

const NUMERIC_FIELDS = ['duration', 'billsec', 'status_code', 'mos', 'quality_pct',
  'jitter_min', 'jitter_max', 'jitter_loss_rate', 'packet_count', 'skip_packet_count',
  'rtcp_packet_count', 'rtcp_rtt'];

function toNumberLoose(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  let s = String(v).trim();
  // Chỉ chạy regex khi thật sự có " hoặc dấu phẩy (số từ DB không có).
  if (s.indexOf('"') !== -1 || s.indexOf(',') !== -1) s = s.replace(/^"|"$/g, '').replace(/,/g, '');
  if (s === '') return null;
  const n = Number(s);
  return isFinite(n) ? n : null;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/**
 * Đưa timestamp về "YYYY-MM-DD HH:mm:ss". Trả {value, hasSeconds}.
 */
function normalizeTimestamp(raw) {
  const s = String(raw === null || raw === undefined ? '' : raw).trim().replace(/^"|"$/g, '');
  if (!s) return { value: '', hasSeconds: false };
  // Đường nhanh: đã đúng "YYYY-MM-DD HH:mm:ss" (mọi dữ liệu từ DB) -> nhánh
  // regex đầu tiên bên dưới cũng trả nguyên chuỗi này.
  if (isCanonicalStamp(s)) return { value: s, hasSeconds: true };

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) {
    return {
      value: `${m[1]}-${pad2(+m[2])}-${pad2(+m[3])} ${pad2(+m[4])}:${m[5]}:${m[6] || '00'}`,
      hasSeconds: m[6] !== undefined
    };
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return { value: `${m[1]}-${pad2(+m[2])}-${pad2(+m[3])} 00:00:00`, hasSeconds: false };

  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/);
  if (m) {
    let month = +m[1], day = +m[2];
    if (month > 12 && day <= 12) { month = +m[2]; day = +m[1]; }
    let h = m[4] !== undefined ? +m[4] : 0;
    const ap = (m[7] || '').toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    return {
      value: `${m[3]}-${pad2(month)}-${pad2(day)} ${pad2(h)}:${m[5] || '00'}:${m[6] || '00'}`,
      hasSeconds: m[6] !== undefined
    };
  }

  const t = Date.parse(s);
  if (!isNaN(t)) return { value: localISODateTime(new Date(t)), hasSeconds: true };
  return { value: s, hasSeconds: /\d{1,2}:\d{2}:\d{2}/.test(s) };
}

/** Đúng khuôn "YYYY-MM-DD HH:mm:ss" (kiểm tra theo ký tự, không regex). */
function isCanonicalStamp(s) {
  if (s.length !== 19 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45 || s.charCodeAt(10) !== 32 ||
      s.charCodeAt(13) !== 58 || s.charCodeAt(16) !== 58) return false;
  for (const i of CANONICAL_STAMP_DIGITS) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}
const CANONICAL_STAMP_DIGITS = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];

/**
 * = a.localeCompare(b) cho start_stamp. Hai chuỗi cùng khuôn chuẩn chỉ khác
 * nhau ở chữ số tại cùng vị trí nên thứ tự collation trùng thứ tự mã ký tự ->
 * so sánh thường (nhanh). Khuôn khác -> Intl.Collator (= localeCompare theo ECMA-402).
 */
const __stampCollator = (typeof Intl !== 'undefined' && Intl.Collator) ? new Intl.Collator() : null;
function __stampCompare(a, b) {
  if (a === b) return 0;
  if (isCanonicalStamp(a) && isCanonicalStamp(b)) return a < b ? -1 : 1;
  return __stampCollator ? __stampCollator.compare(a, b) : a.localeCompare(b);
}

/**
 * = Date.parse(stamp.replace(' ', 'T')) (giờ địa phương) nhưng nhanh: nhớ mốc
 * đầu mỗi PHÚT rồi cộng giây (đổi giờ DST chỉ xảy ra ở ranh giới giờ nên
 * cộng giây trong một phút luôn đúng). Khuôn khác -> Date.parse như cũ.
 */
const __minuteMsMemo = new Map();
function stampToMs(value) {
  const v = String(value || '');
  if (isCanonicalStamp(v)) {
    const sec = (v.charCodeAt(17) - 48) * 10 + (v.charCodeAt(18) - 48);
    const hour = (v.charCodeAt(11) - 48) * 10 + (v.charCodeAt(12) - 48);
    if (sec < 60 && hour < 24) {
      const minuteKey = v.slice(0, 16);
      let base = __minuteMsMemo.get(minuteKey);
      if (base === undefined) {
        base = Date.parse(minuteKey.replace(' ', 'T') + ':00');
        if (__minuteMsMemo.size > 200000) __minuteMsMemo.clear();
        __minuteMsMemo.set(minuteKey, base);
      }
      if (!isNaN(base)) return base + sec * 1000;
    }
  }
  return Date.parse(v.replace(' ', 'T'));
}

/** Cộng thêm giây vào timestamp dạng "YYYY-MM-DD HH:mm:ss". */
function addSecondsToStamp(stamp, seconds) {
  const m = String(stamp || '').match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return stamp;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  d.setSeconds(d.getSeconds() + Math.max(0, Math.round(seconds || 0)));
  return localISODateTime(d);
}

/** FNV-1a 32-bit — sinh uuid ổn định cho file không có cột uuid. */
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const __headerAliasMemo = new Map();

/**
 * Hàm dựng object có sẵn đúng các khoá `keys` (theo thứ tự), giá trị lấy từ
 * mảng `values` (thiếu -> undefined).
 *
 * Vì sao: dựng object bằng `o[tenCot] = v` quá 12 khoá làm V8 chuyển object sang
 * chế độ "từ điển" (bảng băm) -> mọi lần đọc thuộc tính và `{...r}` về sau đều
 * chậm; với 1 triệu dòng đó là phần lớn thời gian nạp dữ liệu. Object literal
 * với khoá cố định giữ chế độ nhanh. Mỗi bộ khoá chỉ sinh hàm một lần.
 */
const __rowFactoryMemo = new Map();
function makeRowFactory(keys) {
  const sig = keys.join(String.fromCharCode(1));
  let make = __rowFactoryMemo.get(sig);
  if (make) return make;
  const plain = values => {
    const o = {};
    for (let i = 0; i < keys.length; i++) o[keys[i]] = values ? values[i] : undefined;
    return o;
  };
  make = plain;
  if (keys.length <= 120 && keys.indexOf('__proto__') === -1) {
    try {
      make = new Function('v', 'v = v || []; return {' +
        keys.map((k, i) => JSON.stringify(k) + ': v[' + i + ']').join(', ') + '};');
    } catch (_) { make = plain; }  // CSP chặn eval -> vẫn đúng, chỉ chậm hơn
  }
  if (__rowFactoryMemo.size > 200) __rowFactoryMemo.clear();
  __rowFactoryMemo.set(sig, make);
  return make;
}

// Kế hoạch chuẩn hoá cho MỘT bộ tên cột (mọi dòng CSV giống nhau): khoá đích
// của từng cột + thứ tự khoá đầu ra đúng như khi gán lần lượt.
function __normalizePlan(keys, ctx) {
  const last = ctx.plan;
  if (last && last.keys.length === keys.length) {
    let same = true;
    for (let i = 0; i < keys.length; i++) if (last.keys[i] !== keys[i]) { same = false; break; }
    if (same) return last;
  }
  const targets = [], isAlias = [], outKeys = [], seen = new Set();
  for (const key of keys) {
    let mapped = null;
    if (key !== '__source_file') {
      mapped = __headerAliasMemo.get(key);
      if (mapped === undefined) {
        mapped = CSV_HEADER_ALIASES[normalizeHeaderKey(key)] || null;
        if (__headerAliasMemo.size > 5000) __headerAliasMemo.clear();
        __headerAliasMemo.set(key, mapped);
      }
    }
    const target = mapped || key;
    targets.push(target);
    isAlias.push(!!mapped);
    if (!seen.has(target)) { seen.add(target); outKeys.push(target); }
  }
  ctx.plan = { keys: keys.slice(), targets, isAlias, make: makeRowFactory(outKeys) };
  return ctx.plan;
}

function createNormalizeContext() { return { sigCount: Object.create(null), plan: null }; }

function normalizeCallRecord(raw, ctx) {
  if (!raw || typeof raw !== 'object') return null;
  ctx = ctx || createNormalizeContext();

  // Tên cột giống nhau ở mọi dòng -> dùng lại kế hoạch + object dựng sẵn khoá
  // (giữ chế độ thuộc tính nhanh của V8, xem makeRowFactory).
  const keys = Object.keys(raw);
  const plan = __normalizePlan(keys, ctx);
  const out = plan.make();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const target = plan.targets[i];
    if (plan.isAlias[i]) {
      const cur = out[target];
      if (cur === undefined || cur === null || cur === '') out[target] = raw[key];
    } else {
      out[target] = raw[key];
    }
  }

  if (out.direction === undefined || out.direction === '') {
    const calltypeDirection = ({ outbound: 'Outbound', out: 'Outbound', inbound: 'Inbound', in: 'Inbound' })[
      String(out.calltype || '').trim().toLowerCase()
    ];
    if (calltypeDirection) out.direction = calltypeDirection;
  }

  for (const f of NUMERIC_FIELDS) {
    if (out[f] === undefined) continue;
    const n = toNumberLoose(out[f]);
    out[f] = (n === null && (f === 'duration' || f === 'billsec')) ? 0 : n;
  }
  if (out.duration === undefined) out.duration = 0;
  if (out.billsec === undefined) out.billsec = 0;

  const st = normalizeTimestamp(out.start_stamp);
  const en = normalizeTimestamp(out.end_stamp);
  out.start_stamp = st.value;
  out.end_stamp = en.value;
  out.answer_stamp = normalizeTimestamp(out.answer_stamp).value;

  if (!st.hasSeconds && !en.hasSeconds && st.value && Number(out.duration) > 0) {
    out.end_stamp_raw = en.value;
    out.end_stamp = addSecondsToStamp(st.value, Number(out.duration));
    out.__end_derived = true;
  }

  out.telco = normalizeTelcoName(out.telco);

  if (!String(out.uuid === undefined || out.uuid === null ? '' : out.uuid).trim()) {
    const sig = [out.account_id, out.caller_id_number, out.destination_number,
    out.start_stamp, out.end_stamp, out.duration, out.billsec, out.hangup_cause].join('|');
    const seq = (ctx.sigCount[sig] = (ctx.sigCount[sig] || 0) + 1);
    out.uuid = 'gen-' + hash32(sig) + '-' + seq;
    out.__uuid_generated = true;
  }

  return out;
}

function normalizeCallRecords(rows) {
  const ctx = createNormalizeContext();
  const out = [];
  for (const r of (rows || [])) {
    const rec = normalizeCallRecord(r, ctx);
    if (rec) out.push(rec);
  }
  return out;
}

// ---------- Enrich / filter / dedup ----------
/**
 * @param {Array}  arr             bản ghi đã normalize
 * @param {Object} accountNameMap  map id -> tên hiển thị (worker truyền vào; trang truyền accountNameMap toàn cục)
 * @param {Object} gatewayCidIndex map CID (đã normalizeCidNational) -> {gateway, routing_name, telco_status, ...}
 *                                 Nguồn: /api/gateway-cids (suy 1 lần từ MPT routing/exportCid). Không có -> bỏ qua.
 */
function enrichData(arr, accountNameMap, gatewayCidIndex) {
  const nameMap = accountNameMap || {};
  const gwIndex = (gatewayCidIndex && typeof gatewayCidIndex === 'object') ? gatewayCidIndex : null;
  return arr.map(r => {
    const acc = (r.account_id === undefined || r.account_id === null) ? 'Unknown' : String(r.account_id);
    const mappedName = (r.account_name && String(r.account_name).trim())
      || nameMap[acc]
      || acc;

    const start_ts = (() => { const t = stampToMs(r.start_stamp); return isNaN(t) ? null : t; })();
    const end_ts = (() => { const v = String(r.end_stamp || ''); if (!v) return null; const t = stampToMs(v); return isNaN(t) ? null : t; })();

    const gw = gwIndex ? gwIndex[normalizeCidNational(r.caller_id_number)] : null;

    return {
      ...r,
      account_id: acc,
      account_name: mappedName,
      prefix: mapPrefix(r.caller_id_number),
      connType: classifyCall(r),
      date: dateKey(r.start_stamp),
      hour: (r.start_stamp || '').slice(11, 13),
      start_ts,
      end_ts,
      gateway: gw ? String(gw.gateway || '') : '',
      routing_name: gw ? String(gw.routing_name || '') : '',
      gw_telco_status: gw ? (gw.telco_status || null) : null
    };
  });
}

// ===== Performance helpers: aggregate cache + downsample =====
const __aggCache = new WeakMap(); // rows[] -> Map(key -> value)
function __getAgg(rows, key, computeFn) {
  if (!rows) return computeFn();
  let m = __aggCache.get(rows);
  if (!m) {
    m = new Map();
    __aggCache.set(rows, m);
  }
  if (m.has(key)) return m.get(key);
  const v = computeFn();
  m.set(key, v);
  return v;
}
function __getAggIfPresent(rows, key) {
  const m = rows ? __aggCache.get(rows) : null;
  return (m && m.has(key)) ? m.get(key) : null;
}
/** Downsample chuỗi thời gian đơn điệu: giữ max trong mỗi bucket. */
function downsampleSeriesMax(x, y, maxPoints = 1500) {
  const n = (x && x.length) ? x.length : 0;
  if (n <= maxPoints) return { x, y };
  const step = Math.ceil(n / maxPoints);
  const outX = [];
  const outY = [];
  for (let i = 0; i < n; i += step) {
    const end = Math.min(n, i + step);
    let max = -Infinity;
    let maxIdx = i;
    for (let j = i; j < end; j++) {
      const v = y[j];
      if (v > max) { max = v; maxIdx = j; }
    }
    outX.push(x[maxIdx]);
    outY.push(max);
  }
  return { x: outX, y: outY };
}

/**
 * Như `downsampleSeriesMax` nhưng giữ giá trị NHỎ NHẤT mỗi nhóm.
 *
 * Với đường "% kho số khả dụng", giữ max sẽ che mất chính các đợt tụt — thứ duy
 * nhất đáng nhìn trên biểu đồ đó. Giữ min thì không bao giờ giấu một đợt gián
 * đoạn đi.
 */
function downsampleSeriesMin(x, y, maxPoints = 1500) {
  const n = (x && x.length) ? x.length : 0;
  if (n <= maxPoints) return { x, y };
  const step = Math.ceil(n / maxPoints);
  const outX = [], outY = [];
  for (let i = 0; i < n; i += step) {
    const end = Math.min(n, i + step);
    let min = Infinity, minIdx = i;
    for (let j = i; j < end; j++) {
      const v = y[j];
      if (v < min) { min = v; minIdx = j; }
    }
    outX.push(x[minIdx]);
    outY.push(min);
  }
  return { x: outX, y: outY };
}

function filterData(rows, startDate, endDate, account, startTime, endTime) {
  const st = (startTime && String(startTime).trim()) ? String(startTime).trim() : '00:00';
  const et = (endTime && String(endTime).trim()) ? String(endTime).trim() : '23:59';
  const startClock = st + ':00';
  const endClock = et + ':59';

  return rows.filter(r => {
    const stamp = String(r.start_stamp || '');
    const day = r.date || stamp.slice(0, 10);
    const clock = stamp.slice(11, 19);
    if (day < startDate || day > endDate || clock.length !== 8) return false;
    const outsideHours = startClock <= endClock
      ? clock < startClock || clock > endClock
      : clock < startClock && clock > endClock;
    if (outsideHours) return false;

    if (account && account !== 'all') {
      if (Array.isArray(account)) {
        if (account.length > 0 && !account.includes(String(r.account_id))) return false;
      } else {
        if (String(r.account_id) !== String(account)) return false;
      }
    }
    return true;
  });
}

/**
 * Lọc dữ liệu cho bảng drilldown. Bộ lọc ngày/giờ/account dùng cùng
 * filterData với dashboard; status và gateway dùng key gốc đã enrich, không
 * dùng tên hiển thị nên account trùng tên vẫn tách được.
 */
function filterCallDetails(rows, params) {
  const p = params || {};
  const statuses = Array.isArray(p.statuses)
    ? p.statuses.map(String).filter(Boolean)
    : (p.status ? [String(p.status)] : []);
  const account = p.accountIds || p.account || 'all';
  const gateway = p.gatewayKey === undefined || p.gatewayKey === null
    ? null : String(p.gatewayKey);
  return filterData(
    Array.isArray(rows) ? rows : [],
    p.startDate, p.endDate, account, p.startTime, p.endTime
  ).filter(r => {
    const status = String(r.connType || classifyCall(r));
    if (statuses.length && !statuses.includes(status)) return false;
    if (gateway !== null) {
      const key = String(r.gateway || '(chưa map)');
      if (key !== gateway) return false;
    }
    return true;
  });
}

function queryCallDetails(rows, params, offset, limit) {
  const filtered = filterCallDetails(rows, params);
  const off = Math.max(0, Number(offset) || 0);
  const lim = Math.max(1, Number(limit) || 50);
  const counts = new Map();
  for (const row of filtered) {
    const cause = String(row.hangup_cause || '').trim().toUpperCase() || 'UNKNOWN';
    counts.set(cause, (counts.get(cause) || 0) + 1);
  }
  const hangupCauses = Array.from(counts, ([cause, count]) => ({ cause, count }))
    .sort((a, b) => b.count - a.count || (a.cause < b.cause ? -1 : a.cause > b.cause ? 1 : 0));
  return { rows: filtered.slice(off, off + lim), total: filtered.length, offset: off, limit: lim, hangupCauses };
}

// ---------- Utils: Deduplicate by UUID ----------
function dedupByUUID(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { rows: [], removed: 0, kept: 0 };
  const seen = new Set(); const out = []; let removed = 0;
  for (const r of rows) {
    const key = String(r.uuid || r.UUID || r.Uuid || '').trim();
    if (!key) { out.push(r); continue; }
    if (seen.has(key)) { removed++; continue; }
    seen.add(key); out.push(r);
  }
  return { rows: out, removed, kept: out.length };
}

// ---------- Cum tong hop 'overview' (Milestone 1c) ----------
function computeCallCounts(rows){
  const counts = emptyConnCounts();
  (rows||[]).forEach(r=>{
    const ct = r.connType || classifyCall(r);
    counts[ct] = (counts[ct]||0) + 1;
  });
  return counts;
}

// Trang Chú giải: một định nghĩa cho mỗi chỉ số. `match` dò trên tiêu đề card để nút "Chú giải"
// của card đưa đúng mục lên đầu (giữ thứ tự mảng: chỉ số chính trước định nghĩa nền). Đổi công thức ở đây thì sửa cả hàm tính tương ứng.
const METRIC_GLOSSARY = Object.freeze([
  { id:'connectRate', name:'Tỷ lệ nghe máy', term:'Connect rate',
    formula:'Nghe máy / Tổng cuộc',
    denominator:'Mọi cuộc trong phạm vi lọc, kể cả lỗi, CID bị khóa, hủy và số không tồn tại',
    example:'1.000 cuộc, 300 nghe máy → 30%.',
    match:/tỷ lệ nghe máy(?! khi đổ chuông)|hiệu quả|nghe máy theo|nghe máy lần đầu|khung giờ|sức khỏe/i },
  { id:'answerRate', name:'Tỷ lệ nghe máy khi đổ chuông', term:'ASR',
    formula:'Nghe máy / (Nghe máy + Không nghe)',
    denominator:'Chỉ cuộc đã đổ chuông tới thuê bao; bỏ lỗi, CID bị khóa, hủy, số không tồn tại và không rõ',
    example:'300 nghe máy, 200 không nghe, 500 lỗi → 300 / 500 = 60%.',
    match:/khi đổ chuông|trả lời/i },
  { id:'answered', name:'Nghe máy', term:'Connected',
    formula:'Cuộc có thời lượng tính cước lớn hơn 0 giây (billsec > 0)',
    denominator:'Không áp dụng (đây là cách xếp một cuộc)',
    example:'Cuộc kết thúc bằng mã lỗi nhưng có 12 giây tính cước vẫn là nghe máy, và 12 giây đó vào tổng phút và cước.',
    match:/nghe máy|trạng thái/i },
  { id:'statuses', name:'Nhóm trạng thái cuộc gọi', term:'connType',
    formula:'Xét lần lượt: nghe máy (billsec > 0) → CID bị khóa (CALL_REJECTED) → Lỗi ngoài hệ thống (số không tồn tại, sai định dạng) → Lỗi (lỗi tuyến, mạng) → Hủy → Không nghe → còn lại: có thời gian đổ chuông là Không nghe, không có là Lỗi',
    denominator:'Mỗi cuộc thuộc đúng một nhóm; tổng các nhóm bằng tổng cuộc',
    example:'USER_BUSY, 0 giây tính cước → Không nghe.',
    match:/trạng thái|lỗi|phễu|nguyên nhân/i },
  { id:'failRate', name:'Tỷ lệ lỗi', term:'Fail rate',
    formula:'Lỗi / Tổng cuộc',
    denominator:'Mọi cuộc trong phạm vi lọc',
    example:'1.000 cuộc, 80 lỗi → 8%. CID bị khóa và lỗi ngoài hệ thống có tỷ lệ riêng, không cộng vào đây.',
    match:/lỗi|fail|rủi ro/i },
  { id:'minutes', name:'Phút gọi', term:'billsec / 60',
    formula:'Tổng thời lượng tính cước của mọi cuộc / 60',
    denominator:'Không áp dụng; chỉ cuộc nghe máy có thời lượng tính cước nên cộng mọi cuộc hay chỉ cuộc nghe máy cho cùng một số',
    example:'Ba cuộc 90 giây, 0 giây, 30 giây → 2 phút.',
    match:/phút|thời lượng|lưu lượng/i },
  { id:'billedMinutes', name:'Phút tính cước', term:'billed seconds',
    formula:'Mỗi cuộc làm tròn lên theo block cước (block đầu, block tiếp) rồi cộng lại / 60',
    denominator:'Không áp dụng',
    example:'Block 6 giây + 1 giây: cuộc 4 giây tính 6 giây, cuộc 20 giây tính 20 giây. Vì làm tròn lên nên phút tính cước ≥ phút gọi.',
    match:/cước|chi phí/i },
  { id:'avgBillsec', name:'Thời lượng tính cước trung bình', term:'ACD',
    formula:'Tổng thời lượng tính cước / Số cuộc nghe máy',
    denominator:'Chỉ cuộc nghe máy',
    example:'Hai cuộc nghe máy 60 giây và 120 giây, một cuộc không nghe → 90 giây.',
    match:/thời lượng/i },
  { id:'shortCall', name:'Tỷ lệ cuộc ngắn', term:'Short call rate',
    formula:'Cuộc nghe máy dưới 10 giây / Cuộc nghe máy',
    denominator:'Chỉ cuộc nghe máy',
    example:'200 cuộc nghe máy, 30 cuộc dưới 10 giây → 15%.',
    match:/ngắn/i },
  { id:'concurrency', name:'Cuộc gọi đồng thời', term:'CCU',
    formula:'Số cuộc diễn ra cùng một lúc; báo cáo lấy mức cao nhất trong từng khoảng thời gian',
    denominator:'Không áp dụng. Mặc định chỉ tính cuộc nghe máy, từ lúc bắt đầu tới lúc kết thúc; chọn "chiếm kênh" thì tính thêm cuộc đổ chuông mà không nghe',
    example:'Cuộc A 09:00:00–09:02:00 và cuộc B 09:01:00–09:03:00 → 2 cuộc đồng thời lúc 09:01:30.',
    match:/đồng thời|kênh|tải/i },
  { id:'hangupCause', name:'Nguyên nhân kết thúc', term:'hangup_cause',
    formula:'Mã tổng đài ghi khi cuộc gọi kết thúc; báo cáo hiện tên tiếng Việt, mã gốc nằm trong phần chi tiết khi rê chuột',
    denominator:'Không áp dụng',
    example:'NORMAL_CLEARING = Kết thúc bình thường; USER_BUSY = Thuê bao bận; CALL_REJECTED = Cuộc gọi bị từ chối.',
    match:/nguyên nhân/i },
  { id:'ringTime', name:'Thời gian đổ chuông', term:'duration − billsec',
    formula:'Tổng thời lượng cuộc gọi trừ thời lượng tính cước',
    denominator:'Theo từng cuộc; báo cáo lấy trung vị và các phân vị',
    example:'Cuộc dài 40 giây, tính cước 28 giây → đổ chuông 12 giây.',
    match:/đổ chuông|chờ trả lời|chênh lệch thời lượng/i },
  { id:'cid', name:'Số gọi ra (CID)', term:'Caller ID',
    formula:'Số điện thoại hiện trên máy người nhận; mỗi CID có thể bị một nhà mạng khóa riêng',
    denominator:'Không áp dụng',
    example:'CID 0241234567 có thể đang bị Viettel khóa nhưng vẫn gọi VinaPhone bình thường.',
    match:/\bCID\b|số gọi ra/i },
  { id:'cidBlock', name:'Khóa số và mở lại', term:'Block / Reactive',
    formula:'Khóa: hệ thống MPT gắn cờ CID nghi bị nhà mạng chặn. Mở lại: công cụ tự mở CID đó. Quá 24 giờ chưa mở lại thì cảnh báo đỏ, quá 48 giờ coi như số đã chết',
    denominator:'Một lượt khóa = một CID với một nhà mạng, từ lúc khóa tới lúc mở lại',
    example:'Khóa 09:00 thứ Hai, mở lại 15:00 cùng ngày → khóa 6 giờ.',
    match:/khoá|khóa|hồi phục|phục hồi|chết|khả dụng/i },
  { id:'recovery', name:'Thời gian hồi phục', term:'MTTR, Kaplan–Meier',
    formula:'Trung vị thời gian từ lúc khóa tới lúc mở lại, tính cả các lượt chưa mở lại (ước lượng Kaplan–Meier) để không thiên về lượt mở nhanh',
    denominator:'Mọi lượt khóa trong phạm vi lọc, kể cả lượt chưa mở lại',
    example:'Nếu một nửa số lượt khóa đã mở lại sau 5 giờ thì thời gian hồi phục trung vị là 5 giờ.',
    match:/hồi phục|phục hồi/i },
  { id:'rn', name:'Khoảng cách dùng lại số gọi ra', term:'RN (Random Number)',
    formula:'Số cuộc của cùng tài khoản xen giữa hai lần dùng lại cùng một số gọi ra',
    denominator:'Bỏ lần đầu một số xuất hiện (chưa có khoảng cách)',
    example:'Số A dùng ở cuộc thứ 1 và cuộc thứ 5 → khoảng cách 4. Càng nhỏ thì số bị quay vòng càng dày.',
    match:/dùng lại|\bRN\b|quay vòng/i },
  { id:'failStreak', name:'Chuỗi cuộc lỗi liên tiếp', term:'CF (Call Fail)',
    formula:'Số cuộc Lỗi liền nhau trên cùng một số gọi ra, không xen cuộc thành công',
    denominator:'Không áp dụng',
    example:'Lỗi, Lỗi, Lỗi, Nghe máy → chuỗi dài 3.',
    match:/chuỗi|\bCF\b/i },
  { id:'gateway', name:'Gateway (tuyến gọi)', term:'routing',
    formula:'Tuyến kết nối mà tài khoản dùng để gọi ra nhà mạng; cuộc gọi được gán Gateway qua bảng gán routing ↔ tài khoản',
    denominator:'Chỉ cuộc đã gán được Gateway; độ phủ ghi ngay trên card',
    example:'Tài khoản 101 gắn routing R1 thuộc Gateway GW-HN → mọi CID của R1 tính vào GW-HN.',
    match:/gateway|tuyến/i },
]);
function glossaryForTitle(title){
  const text = String(title || '');
  return METRIC_GLOSSARY.filter(e => e.match.test(text)).map(e => e.id);
}
// Hai tỷ lệ chuẩn cho khách, mọi báo cáo dùng chung (trang Chú giải):
//   Tỷ lệ nghe máy               = nghe máy / tổng cuộc               -> computeConnectRate
//   Tỷ lệ nghe máy khi đổ chuông = nghe máy / (nghe máy + không nghe) -> computeASRExcludingFail
// "Nghe máy" = billsec > 0 (classifyCall xếp Connected trước mọi mã lỗi), nên tử số khớp isConnectedStrict.
function computeASRExcludingFail(rowsOrCounts){
  const counts = Array.isArray(rowsOrCounts) ? computeCallCounts(rowsOrCounts) : (rowsOrCounts||{});
  const connected = counts.Connected || 0;
  const noAnswer = counts['No Answer'] || 0;
  return (connected + noAnswer) ? +(connected/(connected+noAnswer)*100).toFixed(2) : 0;
}

function computeConnectRate(rowsOrCounts){
  const counts = Array.isArray(rowsOrCounts) ? computeCallCounts(rowsOrCounts) : (rowsOrCounts||{});
  const total = (counts.Fail||0) + (counts.CID_Blocked||0) + (counts['Non-System Failure']||0) + (counts['No Answer']||0) + (counts.Cancelled||0)
              + (counts.Connected||0) + (counts.Unknown||0);
  return total ? +((counts.Connected||0)/total*100).toFixed(2) : 0;
}

function computeBillsecMetrics(rows, shortThreshold=10){
  let totalBillsec = 0, connectedBillsec = 0, connected = 0, shortCalls = 0;
  (rows||[]).forEach(r=>{
    const bs = Number(r.billsec||0);
    totalBillsec += bs;
    if(isConnectedStrict(r)){
      connected++;
      connectedBillsec += bs;
      if(bs < shortThreshold) shortCalls++;
    }
  });
  return {
    totalBillsec,
    totalMinutes: +(totalBillsec/60).toFixed(2),
    avgBillsecConnected: connected ? +(connectedBillsec/connected).toFixed(2) : 0,
    shortCallRate: connected ? +(shortCalls/connected*100).toFixed(2) : 0,
    shortCalls,
    connected
  };
}

function computeDestinationQualityMetrics(rows){
  const dns = (rows||[]).map(r=>String(r.destination_number||'').trim()).filter(Boolean);
  const total = (rows||[]).length;
  const unique = new Set(dns).size;
  const invalid = dns.reduce((s,dn)=> s + (!isLikelyPhoneNumber(dn) ? 1 : 0), 0);
  const repeatedRows = dns.length - unique;
  return {
    total,
    destinationCount: dns.length,
    uniqueDestination: unique,
    repeatedDestinationRows: repeatedRows,
    repeatedDestinationRate: dns.length ? +(repeatedRows/dns.length*100).toFixed(2) : 0,
    invalidDestination: invalid,
    invalidDestinationRate: dns.length ? +(invalid/dns.length*100).toFixed(2) : 0
  };
}

function computeRequiredColumnHealth(rows){
  const required = ['account_id','caller_id_number','destination_number','start_stamp','end_stamp','duration','billsec','hangup_cause','uuid'];
  const list = rows || [];
  const n = list.length;
  const present = Object.create(null), filled = Object.create(null);
  required.forEach(c=>{ present[c]=0; filled[c]=0; });

  let billsecPositive = 0, durationPositive = 0;
  for(const r of list){
    for(const c of required){
      if(!(c in r)) continue;
      present[c]++;
      const v = r[c];
      if(v!==null && v!==undefined && (typeof v==='number' || String(v).trim()!=='')) filled[c]++;
    }
    if(Number(r.billsec||0) > 0)  billsecPositive++;
    if(Number(r.duration||0) > 0) durationPositive++;
  }

  const missing = required.filter(c=> present[c]===0);
  const sparse  = required.filter(c=> present[c]>0 && n>0 && filled[c] < n*0.8)
                          .map(c=> `${c} (${Math.round(100*(n-filled[c])/n)}% trống)`);
  const critical = [];
  if(n>0 && billsecPositive===0 && !missing.includes('billsec'))
    critical.push(`Toàn bộ billsec = 0 → không cuộc nào được tính là ${UI_LABELS.status.connected}. Hãy kiểm tra lại nguồn xuất dữ liệu.`);
  if(n>0 && durationPositive===0 && !missing.includes('duration'))
    critical.push(`Toàn bộ duration = 0 → mọi cuộc không xác định được nguyên nhân sẽ rơi về ${UI_LABELS.status.fail}. Hãy kiểm tra lại nguồn xuất dữ liệu.`);

  return {required, missing, sparse, critical, rows:n, billsecPositive, durationPositive};
}

function computeTimeAnomalyMetrics(rows){
  let endBeforeStart = 0, durationLessThanBillsec = 0, answer1970WithBillsec = 0;
  (rows||[]).forEach(r=>{
    const s = r.start_ts ?? Date.parse(String(r.start_stamp||'').replace(' ','T'));
    const e = r.end_ts ?? Date.parse(String(r.end_stamp||'').replace(' ','T'));
    if(isFinite(s) && isFinite(e) && e < s) endBeforeStart++;
    if(Number(r.duration||0) < Number(r.billsec||0)) durationLessThanBillsec++;
    // Mẫu cũ dùng epoch 1970 cho "chưa nghe"; mẫu mới để trống -> tính cả 2 kiểu
    const ans = String(r.answer_stamp||'').trim();
    if((ans==='' || ans.startsWith('1970-01-01')) && Number(r.billsec||0)>0) answer1970WithBillsec++;
  });
  return {endBeforeStart, durationLessThanBillsec, answer1970WithBillsec};
}

function aggregateOverview(rows){
  return __getAgg(rows, 'aggregateOverview', ()=>{ const counts=computeCallCounts(rows);
    const total = counts.Fail + counts.CID_Blocked + counts['Non-System Failure'] + counts['No Answer'] + counts.Cancelled + counts.Connected + counts.Unknown;
    const pct={Fail:0,CIDBlocked:0,NonSystemFailure:0,NoAnswer:0,Cancelled:0,Connected:0};
    if(total>0){
      pct.Fail      = +(counts.Fail/total*100).toFixed(2);
      pct.CIDBlocked = +(counts.CID_Blocked/total*100).toFixed(2);
      pct.NonSystemFailure = +(counts['Non-System Failure']/total*100).toFixed(2);
      pct.NoAnswer  = +(counts['No Answer']/total*100).toFixed(2);
      pct.Cancelled = +(counts.Cancelled/total*100).toFixed(2);
      pct.Connected = +(counts.Connected/total*100).toFixed(2);
    } const billsecMetrics = computeBillsecMetrics(rows); const answerRate = computeASRExcludingFail(counts); const connectRate = computeConnectRate(counts); const destinationQuality = computeDestinationQualityMetrics(rows); return {counts,pct,totalMinutes: billsecMetrics.totalMinutes,totalCalls:total,answerRate,connectRate,billsecMetrics,destinationQuality};
  });
}

// Các cảnh báo vận hành phải được tính trong worker trên TOÀN BỘ tập đã lọc.
// UI chỉ render cấu trúc gọn này, tránh vô tình tính lại trên MAIN_ROW_CAP dòng đầu.
function computeOperationalAlerts(rows, precomputed){
  precomputed = precomputed || {};
  const list = rows || [];
  const total = list.length;
  const connected = precomputed.overview
    ? precomputed.overview.billsecMetrics.connected
    : list.reduce((s,r)=> s + (isConnectedStrict(r) ? 1 : 0), 0);
  const overallRate = total ? connected/total : 0;
  const quality = precomputed.destinationQuality || computeDestinationQualityMetrics(list);
  const invalidRatio = quality.destinationCount
    ? quality.invalidDestination / quality.destinationCount : 0;
  const stats = precomputed.dailyPrefixStats || computeDailyPrefixStats(list);
  const dateSet=new Set();
  let latestStamp='';
  for(const row of list){
    const day=row.date||dateKey(row.start_stamp);
    if(day&&day!=='Unknown') dateSet.add(day);
    if(String(row.start_stamp||'')>latestStamp) latestStamp=String(row.start_stamp);
  }
  const dates=Array.from(dateSet).sort();
  const lastDate = dates[dates.length-1];
  const cutoff = Date.parse(lastDate+'T00:00:00Z')-7*86400000;
  const prevDates = dates.filter(d=>d<lastDate && Date.parse(d+'T00:00:00Z')>=cutoff);
  const liveCutoff=lastDate===localISODate(new Date())&&latestStamp.slice(0,10)===lastDate
    ? latestStamp.slice(11,19) : null;
  const byPrefix = {};
  stats.forEach(s=>{ (byPrefix[s.prefix]||(byPrefix[s.prefix]={}))[s.date]=s; });
  const drops=[];
  Object.keys(byPrefix).forEach(prefix=>{
    const last=byPrefix[prefix][lastDate];
    if(!last || last.tot<50) return;
    const baseRates=prevDates.map(d=>byPrefix[prefix][d]).filter(Boolean).map(s=>s.con/s.tot);
    if(!baseRates.length) return;
    const base=baseRates.reduce((a,b)=>a+b,0)/baseRates.length;
    const diffPp=(last.con/last.tot-base)*100;
    if(diffPp<=-10) drops.push({p:prefix,diffPp,lastTot:last.tot});
  });
  drops.sort((a,b)=>a.diffPp-b.diffPp);

  const hourly={};
  list.forEach(r=>{
    const h=r.hour||String(r.start_stamp||'').slice(11,13)||'Unknown';
    if(!hourly[h]) hourly[h]={hour:h,total:0,failNoAnswer:0};
    hourly[h].total++;
    if(r.connType==='Fail'||r.connType==='CID_Blocked'||r.connType==='No Answer'||r.connType==='Cancelled') hourly[h].failNoAnswer++;
  });
  const issueCount=list.reduce((s,r)=>s+((r.connType==='Fail'||r.connType==='CID_Blocked'||r.connType==='No Answer'||r.connType==='Cancelled')?1:0),0);
  const overallIssueRate=total?issueCount/total:0;
  const hourAnomalies=Object.values(hourly).filter(h=>h.total>=50)
    .map(h=>({...h,rate:h.failNoAnswer/h.total,diffPp:(h.failNoAnswer/h.total-overallIssueRate)*100}))
    .filter(h=>h.diffPp>=10).sort((a,b)=>b.diffPp-a.diffPp);
  const items=[];
  const health=precomputed.columnHealth || computeRequiredColumnHealth(list);
  (health.critical||[]).forEach(msg=>items.push({level:'red',title:'Dữ liệu đầu vào hỏng',desc:msg}));
  if(health.missing.length) items.push({level:'red',title:'Thiếu cột bắt buộc',desc:health.missing.join(', ')});
  else if(health.sparse.length) items.push({level:'yellow',title:'Cột thiếu dữ liệu',desc:health.sparse.join(', ')});
  if(prevDates.length>=2){
    const previous=new Set(prevDates);
    const makeDay=()=>({total:0,fail:0,connected:0,billsec:0,short:0,mapped:0,
      causes:new Map(),accounts:new Map(),gateways:new Map()});
    const today=makeDay(), base=makeDay();
    const accountNames=new Map();
    for(const row of list){
      const day=row.date||dateKey(row.start_stamp);
      const target=day===lastDate?today:previous.has(day)?base:null;
      if(!target) continue;
      if(target===base && liveCutoff && String(row.start_stamp||'').slice(11,19)>liveCutoff) continue;
      target.total++;
      const status=row.connType||classifyCall(row);
      if(status==='Fail') target.fail++;
      if(status==='Connected'){
        target.connected++;
        const seconds=Number(row.billsec)||0;
        target.billsec+=seconds;
        if(seconds>0&&seconds<10) target.short++;
      }
      const account=String(row.account_id||'').trim();
      if(account){
        target.accounts.set(account,(target.accounts.get(account)||0)+1);
        if(row.account_name) accountNames.set(account,String(row.account_name));
      }
      const gateway=String(row.gateway||'').trim();
      if(gateway){ target.mapped++; target.gateways.set(gateway,(target.gateways.get(gateway)||0)+1); }
      const cause=String(row.hangup_cause||'').trim().toUpperCase();
      if(cause) target.causes.set(cause,(target.causes.get(cause)||0)+1);
    }
    const dailyAverage=base.total/prevDates.length;
    if(dailyAverage>=100 && base.total>=200){
      const change=(today.total/dailyAverage-1)*100;
      if(Math.abs(today.total-dailyAverage)>=50 && Math.abs(change)>=50) items.push({
        level:change<=-70?'red':'yellow',title:`Lưu lượng cuộc gọi ${change>0?'tăng':'giảm'} bất thường`,
        desc:`${dailyAverage.toFixed(0)} → ${today.total} cuộc/ngày (${change>0?'+':''}${change.toFixed(1)}%); ngày ${lastDate} so với trung bình ${prevDates.length} ngày trước${liveCutoff?' cùng giờ':''}.`
      });
    }
    const volumeChanges=(current,previousCounts)=>Array.from(previousCounts,([key,count])=>{
      const average=count/prevDates.length, now=current.get(key)||0;
      return {key,average,now,change:average?(now/average-1)*100:0};
    }).filter(x=>x.average>=50 && Math.abs(x.now-x.average)>=30 && Math.abs(x.change)>=50)
      .sort((a,b)=>Math.abs(b.now-b.average)-Math.abs(a.now-a.average)).slice(0,3);
    const accountChanges=volumeChanges(today.accounts,base.accounts);
    if(accountChanges.length) items.push({level:'yellow',title:'Lưu lượng theo tài khoản biến động bất thường',
      desc:accountChanges.map(x=>`${accountNames.get(x.key)||x.key}: ${x.average.toFixed(0)} → ${x.now} cuộc/ngày (${x.change>0?'+':''}${x.change.toFixed(0)}%)`).join('; ')+` · so với ${prevDates.length} ngày trước${liveCutoff?' cùng giờ':''}.`});
    if(today.total && base.total && today.mapped/today.total>=0.8 && base.mapped/base.total>=0.8){
      const gatewayChanges=volumeChanges(today.gateways,base.gateways);
      if(gatewayChanges.length) items.push({level:'yellow',title:'Lưu lượng theo Gateway biến động bất thường',
        desc:gatewayChanges.map(x=>`${x.key}: ${x.average.toFixed(0)} → ${x.now} cuộc/ngày (${x.change>0?'+':''}${x.change.toFixed(0)}%)`).join('; ')+` · so với ${prevDates.length} ngày trước${liveCutoff?' cùng giờ':''}.`});
    }
    if(today.total>=100 && base.total>=300){
      const failNow=100*today.fail/today.total, failBase=100*base.fail/base.total;
      const failDelta=failNow-failBase;
      if(failDelta>=5) items.push({level:failDelta>=10?'red':'yellow',title:'Tỷ lệ Fail tăng bất thường',
        desc:`${failBase.toFixed(1)}% → ${failNow.toFixed(1)}% (+${failDelta.toFixed(1)} điểm %); ${today.fail}/${today.total} cuộc ngày ${lastDate}, so với ${base.total} cuộc của ${prevDates.length} ngày trước.`});
      const changedCauses=[];
      for(const cause of new Set([...today.causes.keys(),...base.causes.keys()])){
        const count=today.causes.get(cause)||0;
        const oldCount=base.causes.get(cause)||0;
        const oldRate=100*oldCount/base.total, nowRate=100*count/today.total;
        const delta=nowRate-oldRate;
        if(Math.abs(delta)<3 || Math.max(count,oldCount*today.total/base.total)<20) continue;
        changedCauses.push({cause,count,oldRate,nowRate,delta});
      }
      changedCauses.sort((a,b)=>Math.abs(b.delta)-Math.abs(a.delta));
      changedCauses.forEach(({cause,count,oldRate,nowRate,delta})=>items.push({
        level:'yellow',
        title:`Hangup cause ${cause} ${delta>0?'tăng':'giảm'} bất thường`,
        desc:`Tỷ trọng trên tổng cuộc ${oldRate.toFixed(1)}% → ${nowRate.toFixed(1)}% (${delta>0?'+':''}${delta.toFixed(1)} điểm %); ${count}/${today.total} cuộc ngày ${lastDate}, so với ${prevDates.length} ngày trước.`
      }));
    }
    if(today.connected>=30 && base.connected>=100){
      const acdNow=today.billsec/today.connected, acdBase=base.billsec/base.connected;
      const change=acdBase?(acdNow/acdBase-1)*100:0;
      if(Math.abs(acdNow-acdBase)>=20 && Math.abs(change)>=25) items.push({
        level:change<=-50?'red':'yellow',
        title:`Thời lượng cuộc nghe máy ${change>0?'tăng':'giảm'} bất thường`,
        desc:`Trung bình ${acdBase.toFixed(0)}s → ${acdNow.toFixed(0)}s/cuộc (${change>0?'+':''}${change.toFixed(1)}%); ${today.connected} cuộc nghe máy ngày ${lastDate}, so với ${base.connected} cuộc của ${prevDates.length} ngày trước.`
      });
    }
    if(today.connected>=100 && base.connected>=300){
      const rateNow=100*today.short/today.connected, rateBase=100*base.short/base.connected;
      const delta=rateNow-rateBase;
      if(today.short>=10 && delta>=5 && (!rateBase || rateNow>=rateBase*1.5)) items.push({
        level:delta>=10?'red':'yellow',title:'Cuộc kết nối dưới 10 giây tăng bất thường',
        desc:`${rateBase.toFixed(1)}% → ${rateNow.toFixed(1)}% (+${delta.toFixed(1)} điểm %); ${today.short}/${today.connected} cuộc nghe máy ngày ${lastDate}, so với ${prevDates.length} ngày trước.`
      });
    }
  }
  items.push({level:overallRate<0.25?'red':overallRate<0.35?'yellow':'green',title:'Tỷ lệ nghe máy tổng',
    desc:`Tỷ lệ nghe máy: ${(100*overallRate).toFixed(2)}% (${connected}/${total})`});
  items.push(invalidRatio>0.05
    ? {level:invalidRatio>0.12?'red':'yellow',title:'Dữ liệu có dấu hiệu kém',desc:`Tỷ lệ số đích không hợp lệ: ${(100*invalidRatio).toFixed(2)}%`}
    : {level:'green',title:'Chất lượng định dạng số đích',desc:`Tỷ lệ số không hợp lệ: ${(100*invalidRatio).toFixed(2)}%`});
  items.push(drops.length
    ? {level:'red',title:'Đầu số giảm mạnh so với mức nền',desc:`Các đầu số nổi bật: ${drops.slice(0,3).map(d=>`${d.p} (${d.diffPp.toFixed(1)} điểm %, n=${d.lastTot})`).join(', ')}`}
    : {level:'green',title:'Biến động đầu số',desc:'Không phát hiện đầu số giảm mạnh theo ngưỡng (≥50 cuộc/ngày và giảm ≥10 điểm %).'});
  items.push(hourAnomalies.length
    ? {level:'yellow',title:`${UI_LABELS.status.fail}/${UI_LABELS.status.noAnswer} tăng bất thường theo giờ`,desc:`Các khung giờ nổi bật: ${hourAnomalies.slice(0,3).map(h=>`${h.hour}h (${(100*h.rate).toFixed(1)}%, n=${h.total})`).join(', ')}. Ngưỡng: số lượng ≥50 và cao hơn mức nền ≥10 điểm %.`}
    : {level:'green',title:`${UI_LABELS.status.fail}/${UI_LABELS.status.noAnswer} theo giờ`,desc:`Không phát hiện khung giờ đủ số lượng có tỷ lệ ${UI_LABELS.status.fail}/${UI_LABELS.status.noAnswer} tăng bất thường.`});
  return {items,scope:{mode:'full',rows:total,dateMin:dates[0]||null,dateMax:lastDate||null}};
}

// Compact full-data cells shared by live reports and exported operations reports.
function computeCidErrorCells(rows){
  const cells=new Map();
  for(const r of rows||[]){
    const cid=normalizeCidNational(r.caller_id_number), day=r.date||dateKey(r.start_stamp);
    if(!cid || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const hour=r.hour||String(r.start_stamp||'').slice(11,13)||'??';
    const key=JSON.stringify([cid,day,hour]);
    let cell=cells.get(key);
    if(!cell) cells.set(key,cell={cid,day,hour,total:0,fail:0,blocked:0});
    cell.total++;
    const status=r.connType||classifyCall(r);
    if(status==='Fail') cell.fail++;
    if(status==='CID_Blocked') cell.blocked++;
  }
  return [...cells.values()].sort((a,b)=>a.cid.localeCompare(b.cid)||a.day.localeCompare(b.day)||a.hour.localeCompare(b.hour));
}
function summarizeCidErrors(cells,mode='cid',groups,grain='day'){
  const map=new Map();
  for(const c of cells||[]){
    const key=mode==='cid'?c.cid:cidPrefixKey(c.cid,mode,groups);
    if(!key) continue;
    let r=map.get(key);
    if(!r) map.set(key,r={key,total:0,fail:0,blocked:0,buckets:new Map()});
    const time=c.day+(grain==='hour'?' '+c.hour+':00':'');
    let b=r.buckets.get(time);
    if(!b) r.buckets.set(time,b={time,total:0,fail:0,blocked:0});
    for(const k of ['total','fail','blocked']){r[k]+=c[k];b[k]+=c[k];}
  }
  return [...map.values()].map(r=>({...r,rate:r.total?100*r.fail/r.total:null,
    buckets:[...r.buckets.values()].sort((a,b)=>a.time.localeCompare(b.time)).map(b=>({...b,rate:b.total?100*b.fail/b.total:null}))
  })).sort((a,b)=>b.total-a.total||a.key.localeCompare(b.key));
}

// Báo cáo vận hành: một lượt duyệt, gom theo ngày/giờ/tài khoản/nhà mạng/gateway/hướng/nguyên nhân.
function computeOperationalReport(rows){
  const dims = {byDay:new Map(), byHour:new Map(), byAccount:new Map(), byTelco:new Map(),
    byGateway:new Map(), byDirection:new Map(), byCause:new Map()};
  const names = new Map();
  // [tên trường, chiều lấy khoá, số dòng giữ lại (0 = tất cả, xếp theo khoá)].
  // Ô: [khoá, tổng, nghe máy, không nghe, lỗi, CID bị khóa, giây tính cước, nghe máy < 10 giây].
  const DAILY_DIMS = [['hours','byHour',0],['accounts','byAccount',10],['telcos','byTelco',12],['causes','byCause',8],['gateways','byGateway',8]];
  const daily = new Map();
  for(const row of rows||[]){
    const status = row.connType || classifyCall(row);
    const seconds = Number(row.billsec)||0;
    const account = String(row.account_id||'Unknown');
    // enrichData điền account_name = mã khi thiếu tên; không để dòng đó ghi đè tên thật.
    const name = String(row.account_name||'').trim();
    if(name && name!==account) names.set(account, name);
    const keys = {
      byDay: row.date || dateKey(row.start_stamp),
      byHour: row.hour || String(row.start_stamp||'').slice(11,13) || '??',
      byAccount: account,
      byTelco: getTelco(row),
      byGateway: String(row.gateway||'').trim() || '(chưa gán)',
      byDirection: normalizeCallDirection(row),
      byCause: String(row.hangup_cause||'').trim().toUpperCase() || '(trống)'
    };
    for(const dim in keys){
      let b = dims[dim].get(keys[dim]);
      if(!b) dims[dim].set(keys[dim], b={key:keys[dim], total:0, seconds:0, short:0, counts:emptyConnCounts()});
      b.total++; b.seconds += seconds; b.counts[status] = (b.counts[status]||0)+1;
      if(status==='Connected' && seconds<10) b.short++;
    }
    // Chân dung từng ngày: ngày × giờ / tài khoản / nhà mạng / nguyên nhân / gateway.
    let dd = daily.get(keys.byDay);
    if(!dd) daily.set(keys.byDay, dd = DAILY_DIMS.map(()=>new Map()));
    for(let k=0; k<DAILY_DIMS.length; k++){
      const key = keys[DAILY_DIMS[k][1]];
      let c = dd[k].get(key);
      if(!c) dd[k].set(key, c = [key,0,0,0,0,0,0,0]);
      c[1]++; c[6] += seconds;
      if(status==='Connected'){ c[2]++; if(seconds<10) c[7]++; }
      else if(status==='No Answer') c[3]++;
      else if(status==='Fail') c[4]++;
      else if(status==='CID_Blocked') c[5]++;
    }
  }
  const pct = (a,b) => b ? +(100*a/b).toFixed(2) : 0;
  const finish = (b, dim) => {
    const c = b.counts, connected = c.Connected||0;
    return {key:b.key, label: dim==='byAccount' ? (names.get(b.key)||b.key) : b.key,
      total:b.total, connected, noAnswer:c['No Answer']||0, fail:c.Fail||0, cidBlocked:c.CID_Blocked||0,
      minutes:+(b.seconds/60).toFixed(2), acd: connected ? +(b.seconds/connected).toFixed(1) : 0,
      connectRate:pct(connected,b.total), asr:pct(connected,connected+(c['No Answer']||0)),
      failRate:pct(c.Fail||0,b.total), cidBlockedRate:pct(c.CID_Blocked||0,b.total),
      shortRate:pct(b.short,connected), share:0, counts:c};
  };
  const total = (rows||[]).length;
  const out = {};
  for(const dim in dims){
    const list = Array.from(dims[dim].values(), b=>finish(b,dim));
    list.forEach(item=>{ item.share = pct(item.total,total); });
    if(dim==='byDay'||dim==='byHour') list.sort((a,b)=>String(a.key).localeCompare(String(b.key)));
    else list.sort((a,b)=>b.total-a.total || String(a.key).localeCompare(String(b.key)));
    out[dim] = list;
  }
  out.daily = Array.from(daily.keys()).sort((a,b)=>String(a).localeCompare(String(b))).map(day=>{
    const item = {day};
    DAILY_DIMS.forEach(([field,,keep],k)=>{
      const list = Array.from(daily.get(day)[k].values());
      if(keep) list.sort((a,b)=>b[1]-a[1] || String(a[0]).localeCompare(String(b[0])));
      else list.sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
      list.forEach(c=>{ c[6] = Math.round(c[6]); });
      item[field] = keep ? list.slice(0,keep) : list;
      if(keep) item[field+'Count'] = list.length;
    });
    return item;
  });
  Object.assign(out, __reportReachAndCid(rows||[]));
  return out;
}

function __pctile(sorted, p){
  return sorted.length ? sorted[Math.min(sorted.length-1, Math.max(0, Math.ceil(sorted.length*p/100)-1))] : 0;
}
// Độ phủ số đích (bao nhiêu khách liên lạc được, gọi mấy lần mới được) và tải/từ chối trên từng CID.
// Hai lượt duyệt: lượt 1 tìm thời điểm kết nối đầu tiên của mỗi số đích, vì dòng không bảo đảm theo thứ tự.
function __reportReachAndCid(rows){
  const tsOf = r => r.start_ts != null ? r.start_ts : stampToMs(r.start_stamp);
  const destOf = r => String(r.destination_number || '').trim();
  const firstCon = new Map();
  for(const row of rows){
    if((row.connType || classifyCall(row)) !== 'Connected') continue;
    const d = destOf(row), ts = tsOf(row);
    if(!d || !Number.isFinite(ts)) continue;
    const cur = firstCon.get(d);
    if(cur === undefined || ts < cur) firstCon.set(d, ts);
  }
  const dest = new Map(), cid = new Map(), cidDay = new Map();
  for(const row of rows){
    const d = destOf(row), ts = tsOf(row);
    if(d){
      let e = dest.get(d);
      if(!e) dest.set(d, e = [0, 0]);
      e[0]++;
      const fc = firstCon.get(d);
      if(fc !== undefined && Number.isFinite(ts) && ts < fc) e[1]++;
    }
    const c = normalizeCidNational(row.caller_id_number);
    if(c){
      let e = cid.get(c);
      if(!e) cid.set(c, e = {calls:0, rejected:0});
      e.calls++;
      if(String(row.hangup_cause||'').trim().toUpperCase() === 'CALL_REJECTED') e.rejected++;
      const k = c + '|' + (row.date || dateKey(row.start_stamp));
      cidDay.set(k, (cidDay.get(k)||0) + 1);
    }
  }
  const buckets = [['1 lần',1,1],['2 lần',2,2],['3 lần',3,3],['4–5 lần',4,5],['6–9 lần',6,9],['≥ 10 lần',10,Infinity]]
    .map(([label,min,max]) => ({label,min,max,destinations:0,reached:0,calls:0}));
  let reached = 0, attemptsSum = 0, firstTry = 0, overDest = 0, overCalls = 0, calls = 0;
  dest.forEach(([n, before], d) => {
    calls += n;
    const ok = firstCon.has(d);
    const b = buckets.find(x => n >= x.min && n <= x.max);
    b.destinations++; b.calls += n; if(ok) b.reached++;
    if(ok){ reached++; attemptsSum += before + 1; if(before === 0) firstTry++; }
    else if(n >= 5){ overDest++; overCalls += n; }
  });
  const loads = Array.from(cidDay.values()).sort((a,b)=>a-b);
  const cids = Array.from(cid, ([number, e]) => ({cid:number, calls:e.calls, rejected:e.rejected,
    rejectRate: e.calls ? +(100*e.rejected/e.calls).toFixed(2) : 0}));
  const rejectedCids = cids.filter(x => x.rejected > 0);
  const pct = (a,b) => b ? +(100*a/b).toFixed(2) : 0;
  return {
    reach: {destinations:dest.size, reached, reachRate:pct(reached,dest.size),
      firstTryRate:pct(firstTry,dest.size), avgAttemptsToConnect: reached ? +(attemptsSum/reached).toFixed(2) : 0,
      callsPerDestination: dest.size ? +(calls/dest.size).toFixed(2) : 0,
      attempts: buckets.map(({label,destinations,reached:r,calls:c}) => ({label,destinations,calls:c,reached:r,reachRate:pct(r,destinations)})),
      overDialed: {destinations:overDest, calls:overCalls, callsShare:pct(overCalls,calls)}},
    cidUsage: {active:cid.size, rejectedCids:rejectedCids.length, rejectedCidsPct:pct(rejectedCids.length,cid.size),
      loadPerCidDay:{p50:__pctile(loads,50), p90:__pctile(loads,90), max:loads.length?loads[loads.length-1]:0},
      topRejected: rejectedCids.sort((a,b)=>b.rejected-a.rejected||b.rejectRate-a.rejectRate).slice(0,10)}
  };
}

// Ý nghĩa vận hành của các hangup cause hay gặp — dùng cho nhận xét tự động.
const HANGUP_CAUSE_HINTS = {
  CALL_REJECTED: 'nhà mạng từ chối cuộc gọi, thường do CID bị chặn — cần xoay/thay CID và giảm tần suất gọi trên CID đó',
  USER_BUSY: 'thuê bao đang bận — nên gọi lại sau một khoảng giãn cách',
  NO_USER_RESPONSE: 'thuê bao không phản hồi/không nghe máy — xem lại khung giờ gọi',
  NO_ANSWER: 'đổ chuông nhưng không nghe máy — xem lại khung giờ gọi và thời gian chờ đổ chuông',
  UNALLOCATED_NUMBER: 'số không tồn tại — cần làm sạch danh sách số đích',
  INVALID_NUMBER_FORMAT: 'sai định dạng số — cần chuẩn hóa danh sách số đích',
  ORIGINATOR_CANCEL: 'phía gọi tự hủy trước khi khách nghe — kiểm tra thời gian chờ đổ chuông',
  SUBSCRIBER_ABSENT: 'thuê bao tắt máy hoặc ngoài vùng phủ sóng',
  NORMAL_TEMPORARY_FAILURE: 'lỗi tạm thời phía mạng/tuyến — kiểm tra Gateway và nhà cung cấp tuyến',
  RECOVERY_ON_TIMER_EXPIRE: 'hết thời gian chờ tín hiệu — kiểm tra kết nối tới Gateway/nhà mạng',
  NETWORK_OUT_OF_ORDER: 'lỗi mạng — kiểm tra tuyến kết nối',
  DESTINATION_OUT_OF_ORDER: 'đích không liên lạc được — kiểm tra tuyến và chất lượng số',
  NORMAL_CIRCUIT_CONGESTION: 'nghẽn kênh — kiểm tra dung lượng kênh/CCU của tuyến',
  SWITCH_CONGESTION: 'tổng đài nghẽn — kiểm tra dung lượng tuyến',
  INCOMPATIBLE_DESTINATION: 'đích không tương thích (codec/định dạng) — kiểm tra cấu hình tuyến'
};
// Bản gửi khách hàng: Gateway là thông tin nội bộ, nên gợi ý không nhắc tới Gateway.
const HANGUP_CAUSE_HINTS_CUSTOMER = {
  NORMAL_TEMPORARY_FAILURE: 'lỗi tạm thời phía mạng/tuyến — báo nhà cung cấp dịch vụ kiểm tra tuyến',
  RECOVERY_ON_TIMER_EXPIRE: 'hết thời gian chờ tín hiệu — báo nhà cung cấp dịch vụ kiểm tra kết nối tới nhà mạng'
};

/**
 * Nhận xét tự động theo quy tắc cho từng phần của báo cáo vận hành.
 * cube: buildCube(..., sections:['common','report']); previous: overview kỳ trước (có thể null);
 * thresholds: {connectRate,failRate,invalidDestination,repeatedDestination:{warn,bad}}.
 * opts.audience = 'customer': bỏ nhận xét và hành động về Gateway (báo cáo gửi khách hàng).
 * Trả {summary:[], sections:{key:[câu]}, actions:[]}; số liệu đều lấy từ cube.
 */
function computeOperationalCommentary(cube, previous, thresholds, opts){
  const customer = (opts||{}).audience === 'customer';
  const th = Object.assign({
    connectRate:{warn:40,bad:30}, failRate:{warn:8,bad:15},
    invalidDestination:{warn:2,bad:5}, repeatedDestination:{warn:10,bad:null}
  }, thresholds||{});
  const ov = cube.overview, rep = cube.report, total = ov.totalCalls||0;
  const f1 = v => UIFormat.dec(v,1), p = v => UIFormat.pct(v,1), int = v => UIFormat.int(v);
  const failRate = total ? 100*ov.counts.Fail/total : 0;
  const cidRate = total ? 100*ov.counts.CID_Blocked/total : 0;
  const shortRate = ov.billsecMetrics.shortCallRate||0;
  const actions = [], sections = {}, summary = [];
  const act = (priority, text) => { if(!actions.some(a=>a.text===text)) actions.push({priority,text}); };
  const level = (v,t,higher) => higher
    ? (t.bad!=null&&v<t.bad?'bad':v<t.warn?'warn':'ok')
    : (t.bad!=null&&v>t.bad?'bad':v>t.warn?'warn':'ok');
  // Mẫu đủ lớn để xếp hạng: tránh kết luận từ vài cuộc gọi.
  const minRows = list => { const avg = list.length ? total/list.length : 0; return Math.max(30, Math.round(avg*0.2)); };
  const ranked = list => { const m = minRows(list); return list.filter(r=>r.total>=m); };
  const names = list => list.map(r=>r.label||r.key).join(', ');

  // --- Tóm tắt điều hành ---
  const connLevel = level(ov.connectRate, th.connectRate, true);
  summary.push(`Tỷ lệ nghe máy ${p(ov.connectRate)} trên ${int(total)} cuộc — ${connLevel==='bad'?`dưới ngưỡng nghiêm trọng ${p(th.connectRate.bad)}`:connLevel==='warn'?`dưới ngưỡng cảnh báo ${p(th.connectRate.warn)}`:`đạt ngưỡng (≥ ${p(th.connectRate.warn)})`}; Tỷ lệ nghe máy khi đổ chuông ${p(ov.answerRate)}.`);
  const failLevel = level(failRate, th.failRate, false);
  summary.push(`Tỷ lệ lỗi ${p(failRate)}${failLevel==='bad'?` vượt ngưỡng nghiêm trọng ${p(th.failRate.bad)}`:failLevel==='warn'?` vượt ngưỡng cảnh báo ${p(th.failRate.warn)}`:', trong ngưỡng cho phép'}${cidRate?`; CID bị khóa chiếm ${p(cidRate)} tổng cuộc`:''}.`);
  if(failLevel!=='ok') act(failLevel==='bad'?0:1, customer ? 'Rà soát nguyên nhân lỗi theo nhà mạng (mục Nguyên nhân kết thúc).'
    : 'Rà soát nguyên nhân lỗi theo Gateway/nhà mạng (mục Nguyên nhân kết thúc) và xử lý tuyến lỗi.');
  if(connLevel!=='ok') act(connLevel==='bad'?0:1,'Tỷ lệ nghe máy thấp: kiểm tra chất lượng danh sách số, khung giờ gọi và trạng thái CID.');
  if(cidRate>=5) act(0,`CID bị khóa chiếm ${p(cidRate)}: xoay/thay CID bị chặn và giảm tải gọi trên mỗi CID.`);
  else if(cidRate>=2) act(1,`CID bị khóa ${p(cidRate)}: theo dõi các CID bị từ chối nhiều.`);
  if(ov.billsecMetrics.connected){
    summary.push(`Thời lượng trung bình mỗi cuộc nghe máy ${UIFormat.seconds(ov.billsecMetrics.avgBillsecConnected)}; ${p(shortRate)} cuộc nghe máy dưới 10 giây${shortRate>=30?' — cao, khách có thể dập máy sớm, nên xem lại kịch bản mở đầu':''}.`);
    if(shortRate>=30) act(1,'Nhiều cuộc nghe máy dưới 10 giây: xem lại kịch bản mở đầu và chất lượng âm thanh tuyến.');
  }
  const prev = previous && previous.overview;
  if(prev && prev.totalCalls){
    const vol = prev.totalCalls ? (total/prev.totalCalls-1)*100 : 0;
    const dConn = ov.connectRate-prev.connectRate;
    summary.push(`So với kỳ trước: lưu lượng ${vol>=0?'tăng':'giảm'} ${f1(Math.abs(vol))}%, tỷ lệ nghe máy ${dConn>=0?'tăng':'giảm'} ${f1(Math.abs(dConn))} điểm %.`);
    if(dConn<=-5) act(0,`Tỷ lệ nghe máy giảm ${f1(-dConn)} điểm % so với kỳ trước: tìm ngày/tài khoản/nhà mạng bắt đầu giảm.`);
  }

  // --- Cảnh báo ---
  const alerts = (cube.operationalAlerts&&cube.operationalAlerts.items)||[];
  const red = alerts.filter(a=>a.level==='red'), yellow = alerts.filter(a=>a.level==='yellow');
  sections.alerts = red.length||yellow.length
    ? [red.length ? `Có ${red.length} cảnh báo cần xử lý${yellow.length?` và ${yellow.length} cảnh báo cần theo dõi`:''}.` : `Không có cảnh báo cần xử lý ngay; ${yellow.length} cảnh báo cần theo dõi.`]
      .concat(red.length?[`Ưu tiên xử lý: ${red.slice(0,3).map(a=>a.title).join('; ')}.`]:[])
    : ['Không có cảnh báo vượt ngưỡng trong kỳ.'];
  red.slice(0,2).forEach(a=>act(0,`Xử lý cảnh báo "${a.title}".`));

  // --- Tài khoản cần chú ý ---
  const watch = rep.byAccount.filter(r=>r.total>=50);
  const badAcc = watch.filter(r=>r.failRate>th.failRate.warn).sort((a,b)=>b.failRate-a.failRate);
  sections.watch = !watch.length ? ['Chưa có tài khoản đạt tối thiểu 50 cuộc để đánh giá.']
    : badAcc.length ? [`${badAcc.length}/${watch.length} tài khoản có tỷ lệ lỗi vượt ngưỡng cảnh báo ${p(th.failRate.warn)}, cao nhất: ${badAcc.slice(0,3).map(r=>`${r.label} (${p(r.failRate)})`).join(', ')}.`]
    : [`Tất cả ${watch.length} tài khoản đủ mẫu đều có tỷ lệ lỗi trong ngưỡng ${p(th.failRate.warn)}.`];
  if(badAcc.length) act(badAcc[0].failRate>th.failRate.bad?0:1,`Kiểm tra tài khoản ${names(badAcc.slice(0,3))}: tỷ lệ lỗi vượt ngưỡng.`);

  // --- Theo ngày ---
  const days = ranked(rep.byDay.filter(r=>r.key!=='Unknown'));
  if(days.length>=2){
    const best = days.reduce((a,b)=>b.connectRate>a.connectRate?b:a), worst = days.reduce((a,b)=>b.connectRate<a.connectRate?b:a);
    const lines = [`Ngày nghe máy tốt nhất ${UIFormat.date(best.key)} (${p(best.connectRate)}), kém nhất ${UIFormat.date(worst.key)} (${p(worst.connectRate)}) — chênh ${f1(best.connectRate-worst.connectRate)} điểm %.`];
    if(days.length>=4){
      const half = Math.floor(days.length/2);
      const avg = list => { const t=list.reduce((s,r)=>s+r.total,0); return t?100*list.reduce((s,r)=>s+r.connected,0)/t:0; };
      const diff = avg(days.slice(-half))-avg(days.slice(0,half));
      lines.push(Math.abs(diff)<2 ? 'Tỷ lệ nghe máy ổn định giữa nửa đầu và nửa sau kỳ.'
        : `Tỷ lệ nghe máy nửa sau kỳ ${diff>0?'tăng':'giảm'} ${f1(Math.abs(diff))} điểm % so với nửa đầu.`);
      if(diff<=-5) act(0,'Tỷ lệ nghe máy đang giảm dần theo ngày: kiểm tra CID bị khóa và chất lượng tuyến gần đây.');
    }
    const avgVol = rep.byDay.reduce((s,r)=>s+r.total,0)/rep.byDay.length;
    const odd = rep.byDay.filter(r=>avgVol>=50 && Math.abs(r.total-avgVol)>=avgVol*0.5);
    if(odd.length) lines.push(`Lưu lượng lệch trên 50% so với trung bình ${int(avgVol)} cuộc/ngày: ${odd.slice(0,5).map(r=>`${UIFormat.date(r.key)} (${int(r.total)})`).join(', ')}.`);
    sections.byDay = lines;
  }else sections.byDay = ['Chưa đủ số ngày có dữ liệu để đánh giá xu hướng.'];

  // --- Theo khung giờ ---
  const hours = ranked(rep.byHour.filter(r=>/^\d\d$/.test(r.key)));
  if(hours.length>=2){
    const byVol = hours.slice().sort((a,b)=>b.total-a.total).slice(0,3);
    const byRate = hours.slice().sort((a,b)=>b.connectRate-a.connectRate);
    // Tốt nhất và kém nhất không được trùng nhau khi có ít khung giờ (2 giờ: mỗi bên 1).
    const k = Math.min(3, Math.floor(byRate.length/2));
    const top = byRate.slice(0,k), low = byRate.slice(-k).reverse();
    sections.byHour = [
      `Giờ cao điểm lưu lượng: ${byVol.map(r=>`${r.key}h`).join(', ')} (${p(byVol.reduce((s,r)=>s+r.share,0))} tổng cuộc).`,
      `Khung giờ nghe máy tốt nhất: ${top.map(r=>`${r.key}h (${p(r.connectRate)})`).join(', ')}; kém nhất: ${low.map(r=>`${r.key}h (${p(r.connectRate)})`).join(', ')}.`
    ];
    if(top[0].connectRate-low[0].connectRate>=10){
      sections.byHour.push('Chênh lệch giữa các khung giờ lớn: nên dồn lưu lượng vào khung nghe máy tốt và giảm gọi ở khung kém.');
      act(2,`Ưu tiên gọi khung ${top.map(r=>`${r.key}h`).join(', ')}; hạn chế khung ${low.map(r=>`${r.key}h`).join(', ')}.`);
    }
  }else sections.byHour = ['Chưa đủ dữ liệu theo giờ để so sánh.'];

  // --- Nhóm theo đối tượng (tài khoản/nhà mạng/Gateway) ---
  const compareGroup = (list, noun) => {
    const lines = [];
    if(!list.length) return ['Không có dữ liệu.'];
    const top3 = list.slice(0,3);
    lines.push(`${int(list.length)} ${noun}; ${top3.length>1?`3 ${noun} lớn nhất`:`${noun} lớn nhất`} (${names(top3)}) chiếm ${p(top3.reduce((s,r)=>s+r.share,0))} lưu lượng.`);
    const enough = ranked(list);
    const low = enough.filter(r=>r.connectRate<=ov.connectRate-10).sort((a,b)=>a.connectRate-b.connectRate);
    const high = enough.filter(r=>r.connectRate>=ov.connectRate+10).sort((a,b)=>b.connectRate-a.connectRate);
    const fail = enough.filter(r=>r.failRate>th.failRate.warn).sort((a,b)=>b.failRate-a.failRate);
    const cid = enough.filter(r=>r.cidBlockedRate>=5).sort((a,b)=>b.cidBlockedRate-a.cidBlockedRate);
    if(low.length) lines.push(`Tỷ lệ nghe máy thấp hơn trung bình (${p(ov.connectRate)}) từ 10 điểm % trở lên: ${low.slice(0,4).map(r=>`${r.label||r.key} (${p(r.connectRate)})`).join(', ')}.`);
    if(high.length) lines.push(`Tỷ lệ nghe máy vượt trội: ${high.slice(0,3).map(r=>`${r.label||r.key} (${p(r.connectRate)})`).join(', ')}.`);
    if(fail.length) lines.push(`Tỷ lệ lỗi vượt ngưỡng ${p(th.failRate.warn)}: ${fail.slice(0,4).map(r=>`${r.label||r.key} (${p(r.failRate)})`).join(', ')}.`);
    if(cid.length) lines.push(`CID bị khóa từ 5% trở lên: ${cid.slice(0,4).map(r=>`${r.label||r.key} (${p(r.cidBlockedRate)})`).join(', ')}.`);
    if(lines.length===1) lines.push(`Các ${noun} đủ mẫu có hiệu quả tương đồng, không có ${noun} lệch đáng kể.`);
    return {lines, fail, cid, low};
  };
  const acc = compareGroup(rep.byAccount,'tài khoản');
  sections.byAccount = acc.lines || acc;
  const telco = compareGroup(rep.byTelco.filter(r=>r.key!=='Unknown'),'nhà mạng');
  sections.byTelco = telco.lines || telco;
  if(telco.cid && telco.cid.length) act(0,`CID bị khóa cao ở nhà mạng ${names(telco.cid.slice(0,2))}: kiểm tra trạng thái CID theo nhà mạng.`);
  if(telco.low && telco.low.length) act(1,`Tỷ lệ nghe máy thấp ở nhà mạng ${names(telco.low.slice(0,2))}: kiểm tra tuyến tới nhà mạng này.`);
  const gwList = customer ? [] : rep.byGateway.filter(r=>r.key!=='(chưa gán)');
  if(gwList.length){
    const gw = compareGroup(gwList,'Gateway');
    sections.byGateway = gw.lines || gw;
    const unassigned = rep.byGateway.find(r=>r.key==='(chưa gán)');
    if(unassigned && unassigned.share>=10) sections.byGateway.push(`${p(unassigned.share)} cuộc gọi chưa gán được Gateway — cần đồng bộ ánh xạ CID ↔ Gateway.`);
    if(gw.fail && gw.fail.length) act(0,`Gateway ${names(gw.fail.slice(0,2))} có tỷ lệ lỗi vượt ngưỡng: kiểm tra tuyến/nhà cung cấp.`);
  }

  // --- Hướng gọi ---
  const dirName = {Outbound:'Gọi ra',Inbound:'Gọi vào',Unknown:'Chưa xác định'};
  sections.byDirection = [rep.byDirection.map(r=>`${dirName[r.key]||r.key} ${p(r.share)} lưu lượng, nghe máy ${p(r.connectRate)}`).join('; ')+'.'];
  const unknownDir = rep.byDirection.find(r=>r.key==='Unknown');
  if(unknownDir && unknownDir.share>=20) sections.byDirection.push(`${p(unknownDir.share)} cuộc chưa xác định hướng gọi — kiểm tra cột direction trong dữ liệu nguồn.`);

  // --- Nguyên nhân kết thúc ---
  const causes = rep.byCause.filter(r=>r.key!=='NORMAL_CLEARING');
  const hint = key => (customer && HANGUP_CAUSE_HINTS_CUSTOMER[key]) || HANGUP_CAUSE_HINTS[key];
  sections.byCause = causes.length ? causes.slice(0,3).map(r=>
    `${r.key} chiếm ${p(r.share)} (${int(r.total)} cuộc)${hint(r.key)?`: ${hint(r.key)}`:''}.`)
    : ['Hầu hết cuộc gọi kết thúc bình thường.'];
  causes.slice(0,2).filter(r=>r.share>=5 && hint(r.key)).forEach(r=>
    act(r.key==='CALL_REJECTED'?0:2,`${r.key} (${p(r.share)}): ${hint(r.key).split(' — ').pop()}.`));

  // --- Chất lượng dữ liệu ---
  const health = cube.columnHealth||{missing:[],sparse:[],critical:[]};
  const dq = ov.destinationQuality||{}, an = cube.timeAnomaly||{};
  const dqLines = [];
  if(health.missing.length) dqLines.push(`Thiếu cột bắt buộc ${health.missing.join(', ')} — một số chỉ số có thể sai.`);
  if(health.critical.length) dqLines.push(...health.critical);
  const inv = dq.invalidDestinationRate||0, invLevel = level(inv, th.invalidDestination, false);
  if(invLevel!=='ok'){ dqLines.push(`Số đích không hợp lệ ${p(inv)} vượt ngưỡng ${p(th.invalidDestination.warn)} — cần làm sạch danh sách gọi.`); act(invLevel==='bad'?1:2,'Làm sạch danh sách số đích không hợp lệ trước khi gọi.'); }
  const rpt = dq.repeatedDestinationRate||0;
  if(rpt>th.repeatedDestination.warn) dqLines.push(`Số đích bị gọi lặp ${p(rpt)} vượt ngưỡng ${p(th.repeatedDestination.warn)} — kiểm tra quy tắc gọi lại để tránh làm phiền khách và bị chặn CID.`);
  const anomalies = (an.endBeforeStart||0)+(an.durationLessThanBillsec||0);
  if(anomalies) dqLines.push(`${int(anomalies)} bản ghi có thời gian bất thường (kết thúc trước khi bắt đầu hoặc duration < billsec).`);
  sections.dataQuality = dqLines.length ? dqLines : ['Dữ liệu đầy đủ, không phát hiện vấn đề ảnh hưởng tới số liệu báo cáo.'];

  actions.sort((a,b)=>a.priority-b.priority);
  return {summary, sections, actions: actions.slice(0,8).map(a=>a.text)};
}

/**
 * Phân tích – suy luận cho báo cáo vận hành: chấm điểm từng mảng, phễu cuộc gọi,
 * phân rã tổn thất, yếu tố tác động, nhóm đóng góp lỗi vượt tỷ trọng, xu hướng,
 * độ phủ khách hàng và dấu hiệu khóa số từ CDR. Mọi kết luận đi kèm số liệu và
 * mẫu tối thiểu; các ước tính nói rõ giả định.
 * cube: buildCube(..., sections:['common','report',...]); opts: {thresholds, cid (computeCidReportAnalysis|null)}.
 */
function computeOperationalInsights(cube, opts){
  const o = opts || {};
  // Báo cáo cho khách hàng: Gateway là thông tin nội bộ, không đưa vào yếu tố tác động hay nhóm gây lỗi.
  const customer = o.audience === 'customer';
  const th = Object.assign({connectRate:{warn:40,bad:30}, failRate:{warn:8,bad:15},
    invalidDestination:{warn:2,bad:5}}, o.thresholds||{});
  const ov = cube.overview, rep = cube.report, c = ov.counts, total = ov.totalCalls||0;
  const p = v => UIFormat.pct(v,1), int = v => UIFormat.int(v), f1 = v => UIFormat.dec(v,1);
  const pct = (a,b) => b ? 100*a/b : 0;
  const notes = {}, actions = [];
  const act = (priority,text) => { if(!actions.some(a=>a.text===text)) actions.push({priority,text}); };

  // ---------- Phễu cuộc gọi ----------
  const reachable = total - (c.Fail||0) - (c['Non-System Failure']||0) - (c.CID_Blocked||0) - (c.Unknown||0);
  const connected = c.Connected||0, conversation = connected - (ov.billsecMetrics.shortCalls||0);
  const funnel = [
    {stage:'Tổng cuộc gọi', count:total},
    {stage:'Qua được mạng (không lỗi tuyến, không bị chặn, số tồn tại)', count:reachable},
    {stage:'Khách nghe máy', count:connected},
    {stage:'Hội thoại thực (≥ 10 giây)', count:conversation}
  ].map((s,i,arr) => Object.assign(s, {pctOfTotal:pct(s.count,total),
    stepRate: i ? pct(s.count, arr[i-1].count) : 100, dropped: i ? arr[i-1].count - s.count : 0}));
  const worstStep = funnel.slice(1).reduce((a,b)=>b.dropped>a.dropped?b:a, funnel[1]||{dropped:0});

  // ---------- Phân rã tổn thất (cuộc không kết nối) ----------
  const lost = total - connected;
  const losses = [
    {group:'Lỗi tuyến/hệ thống', key:'route', count:c.Fail||0, controllable:true,
      meaning: customer ? 'tuyến hoặc cấu hình phía nhà cung cấp gây lỗi — kiểm soát được bằng xử lý tuyến'
        : 'Gateway/nhà cung cấp tuyến hoặc cấu hình gây lỗi — kiểm soát được bằng xử lý tuyến'},
    {group:'CID bị nhà mạng chặn', key:'cid', count:c.CID_Blocked||0, controllable:true,
      meaning:'số gọi ra bị từ chối — kiểm soát được bằng xoay CID, giảm tần suất quay'},
    {group:'Số đích lỗi (không tồn tại, sai định dạng…)', key:'list', count:c['Non-System Failure']||0, controllable:true,
      meaning:'chất lượng danh sách gọi — kiểm soát được bằng làm sạch dữ liệu'},
    {group:'Khách không nghe/bận', key:'customer', count:c['No Answer']||0, controllable:false,
      meaning:'hành vi khách hàng — cải thiện gián tiếp qua khung giờ và chính sách gọi lại'},
    {group:'Phía gọi tự hủy', key:'cancel', count:c.Cancelled||0, controllable:true,
      meaning:'thời gian chờ đổ chuông hoặc kịch bản quay số cắt sớm'},
    {group:'Không xác định', key:'unknown', count:c.Unknown||0, controllable:false, meaning:'thiếu thông tin để phân loại'}
  ].filter(x=>x.count).map(x=>Object.assign(x,{shareOfLost:pct(x.count,lost), shareOfTotal:pct(x.count,total)}))
   .sort((a,b)=>b.count-a.count);
  const controllable = losses.filter(x=>x.controllable).reduce((s,x)=>s+x.count,0);
  // Ước tính: cuộc bị lỗi tuyến/chặn CID nếu đi qua được mạng sẽ kết nối với tỷ lệ của nhóm đã qua mạng.
  const reachableConnectRate = reachable ? connected/reachable : 0;
  const recoverable = (c.Fail||0) + (c.CID_Blocked||0);
  const potential = {calls:recoverable, connections:Math.round(recoverable*reachableConnectRate),
    reachableConnectRate:100*reachableConnectRate,
    connectRateAfter: total ? pct(connected + recoverable*reachableConnectRate, total) : 0};

  // ---------- Yếu tố tác động tới tỷ lệ nghe máy ----------
  const minGroup = Math.max(30, Math.round(total*0.02));
  const dimNames = {byHour:'Khung giờ', byTelco:'Nhà mạng', byAccount:'Tài khoản', byGateway:'Gateway', byDay:'Ngày', byDirection:'Hướng gọi'};
  const drivers = Object.keys(dimNames).filter(dim => !(customer && dim === 'byGateway')).map(dim => {
    const groups = (rep[dim]||[]).filter(r => r.total >= minGroup && !['Unknown','(chưa gán)','??'].includes(r.key));
    if(groups.length < 2) return null;
    const w = groups.reduce((s,r)=>s+r.total,0);
    const mean = groups.reduce((s,r)=>s+r.connectRate*r.total,0)/w;
    const sd = Math.sqrt(groups.reduce((s,r)=>s+r.total*(r.connectRate-mean)**2,0)/w);
    const best = groups.reduce((a,b)=>b.connectRate>a.connectRate?b:a), worst = groups.reduce((a,b)=>b.connectRate<a.connectRate?b:a);
    const name = r => dim==='byHour' ? `${r.key}h` : dim==='byDay' ? UIFormat.date(r.key) : dim==='byDirection' ? ({Outbound:'Gọi ra',Inbound:'Gọi vào'}[r.key]||r.key) : (r.label||r.key);
    // Kết nối thêm nếu nhóm kém nâng lên mức trung bình chung — đo "tác động" bằng số cuộc, không chỉ độ chênh.
    const gain = groups.reduce((s,r)=>s+Math.max(0,mean-r.connectRate)*r.total/100,0);
    return {dim, name:dimNames[dim], groups:groups.length, spread:+(best.connectRate-worst.connectRate).toFixed(2), sd:+sd.toFixed(2),
      best:{key:name(best), rate:best.connectRate, total:best.total},
      worst:{key:name(worst), rate:worst.connectRate, total:worst.total}, gain:Math.round(gain)};
  }).filter(Boolean).sort((a,b)=>b.sd-a.sd);

  // ---------- Nhóm đóng góp lỗi vượt tỷ trọng lưu lượng ----------
  const metrics = [['fail','Lỗi tuyến/hệ thống'],['cidBlocked','CID bị chặn'],['noAnswer','Không nghe']];
  const contributions = [];
  (customer ? ['byAccount','byTelco','byHour'] : ['byGateway','byAccount','byTelco','byHour']).forEach(dim => {
    (rep[dim]||[]).filter(r=>!['(chưa gán)','Unknown'].includes(r.key)).forEach(r => {
      metrics.forEach(([field,label]) => {
        const all = field==='fail'?c.Fail:field==='cidBlocked'?c.CID_Blocked:c['No Answer'];
        if(!all || all < 30 || r[field] < 10) return;
        const metricShare = pct(r[field], all), trafficShare = pct(r.total, total);
        if(metricShare >= trafficShare*1.5 && metricShare - trafficShare >= 10)
          contributions.push({dim, dimName:dimNames[dim], key:r.label||r.key, metric:label, field,
            metricShare, trafficShare, ratio:+(metricShare/trafficShare).toFixed(2), count:r[field]});
      });
    });
  });
  contributions.sort((a,b)=>(b.metricShare-b.trafficShare)-(a.metricShare-a.trafficShare));

  // ---------- Xu hướng: nửa đầu vs nửa sau kỳ ----------
  const days = (rep.byDay||[]).filter(r=>r.key!=='Unknown');
  let trends = [];
  if(days.length >= 4){
    const half = Math.floor(days.length/2), a = days.slice(0,half), b = days.slice(-half);
    const agg = list => { const t = list.reduce((s,r)=>s+r.total,0), con = list.reduce((s,r)=>s+r.connected,0);
      return {perDay:t/list.length, connectRate:pct(con,t), failRate:pct(list.reduce((s,r)=>s+r.fail,0),t),
        cidBlockedRate:pct(list.reduce((s,r)=>s+r.cidBlocked,0),t),
        shortRate:pct(list.reduce((s,r)=>s+r.shortRate*r.connected/100,0),con), acd: con?list.reduce((s,r)=>s+r.acd*r.connected,0)/con:0}; };
    const A = agg(a), B = agg(b);
    trends = [
      ['Lưu lượng/ngày','perDay',true,'vol'],['Tỷ lệ nghe máy','connectRate',true,'pp'],['Tỷ lệ lỗi','failRate',false,'pp'],
      ['Tỷ lệ CID bị chặn','cidBlockedRate',false,'pp'],['Nghe máy < 10 giây','shortRate',false,'pp'],['Thời lượng TB','acd',true,'rel']
    ].map(([label,key,higherBetter,kind]) => {
      const from = A[key], to = B[key];
      const change = kind==='pp' ? to-from : (from ? (to/from-1)*100 : 0);
      const significant = kind==='pp' ? Math.abs(change) >= 2 : Math.abs(change) >= 15;
      const direction = !significant ? 'flat' : (change>0) === higherBetter ? 'better' : 'worse';
      return {label, key, from, to, change:+change.toFixed(2), unit:kind==='pp'?'điểm %':'%', direction,
        neutral:key==='perDay'};
    });
  }

  // ---------- Ổn định theo ngày ----------
  let stability = null;
  const bigDays = days.filter(r=>r.total>=30);
  if(bigDays.length >= 3){
    const w = bigDays.reduce((s,r)=>s+r.total,0), mean = bigDays.reduce((s,r)=>s+r.connectRate*r.total,0)/w;
    const sd = Math.sqrt(bigDays.reduce((s,r)=>s+r.total*(r.connectRate-mean)**2,0)/w);
    const outliers = sd > 0 ? bigDays.filter(r=>Math.abs(r.connectRate-mean) >= 2*sd && Math.abs(r.connectRate-mean) >= 3)
      .map(r=>({day:r.key, rate:r.connectRate, z:+((r.connectRate-mean)/sd).toFixed(1)})) : [];
    stability = {mean:+mean.toFixed(2), sd:+sd.toFixed(2), outliers};
  }

  // ---------- Chấm điểm ----------
  const grade = (v, warn, bad, higherBetter) => higherBetter
    ? (v < bad ? 'bad' : v < warn ? 'warn' : 'good') : (v > bad ? 'bad' : v > warn ? 'warn' : 'good');
  const failRate = pct(c.Fail||0,total), cidRate = pct(c.CID_Blocked||0,total);
  const reach = rep.reach || {}, cidUsage = rep.cidUsage || {};
  const scorecard = [];
  scorecard.push({area:'Tỷ lệ nghe máy', value:p(ov.connectRate), grade:grade(ov.connectRate, th.connectRate.warn, th.connectRate.bad, true),
    reason:`ngưỡng cảnh báo ${p(th.connectRate.warn)}, nghiêm trọng ${p(th.connectRate.bad)}`});
  scorecard.push({area:'Lỗi tuyến/hệ thống', value:p(failRate), grade:grade(failRate, th.failRate.warn, th.failRate.bad, false),
    reason:`ngưỡng cảnh báo ${p(th.failRate.warn)}, nghiêm trọng ${p(th.failRate.bad)}`});
  let cidGrade = grade(cidRate, 2, 5, false), cidReason = `${int(c.CID_Blocked||0)} cuộc bị chặn; ${int(cidUsage.rejectedCids||0)}/${int(cidUsage.active||0)} CID từng bị từ chối`;
  const cidA = o.cid;
  if(cidA && cidA.mttr){
    if(cidA.mttr.presumedDead > 0 && cidGrade === 'good') cidGrade = 'warn';
    if(cidA.loss && cidA.loss.wastedCallPct >= 2) cidGrade = 'bad';
    cidReason += `; ${int(cidA.mttr.presumedDead)} lượt khóa quá 48h chưa mở lại`;
  }
  scorecard.push({area:'Khóa số CID', value:p(cidRate), grade:cidGrade, reason:cidReason});
  if(reach.destinations){
    const over = reach.overDialed.callsShare;
    scorecard.push({area:'Hiệu quả quay số', value:`${p(reach.reachRate)} số đích liên lạc được`,
      grade: over >= 15 || reach.reachRate < 30 ? 'bad' : over >= 5 || reach.reachRate < 50 ? 'warn' : 'good',
      reason:`TB ${f1(reach.callsPerDestination)} cuộc/số đích; ${p(over)} cuộc dồn vào số gọi ≥ 5 lần chưa liên lạc được`});
  }
  scorecard.push({area:'Chất lượng hội thoại', value:`${p(ov.billsecMetrics.shortCallRate)} cuộc nghe máy < 10 giây`,
    grade:grade(ov.billsecMetrics.shortCallRate, 20, 35, false), reason:`thời lượng TB ${UIFormat.seconds(ov.billsecMetrics.avgBillsecConnected)}/cuộc nghe máy`});
  const inv = ov.destinationQuality ? ov.destinationQuality.invalidDestinationRate : 0;
  const missing = (cube.columnHealth && cube.columnHealth.missing.length) || 0;
  scorecard.push({area:'Chất lượng dữ liệu', value:`${p(inv)} số đích không hợp lệ`,
    grade: missing ? 'bad' : grade(inv, th.invalidDestination.warn, th.invalidDestination.bad, false),
    reason: missing ? `thiếu ${missing} cột bắt buộc` : 'đủ cột bắt buộc'});
  const worse = trends.filter(t=>t.direction==='worse' && !t.neutral);
  if(trends.length) scorecard.push({area:'Xu hướng trong kỳ', value: worse.length ? `${worse.length} chỉ số xấu đi` : 'không xấu đi',
    grade: worse.some(t=>t.key==='connectRate'&&t.change<=-5 || t.key!=='connectRate'&&t.change>=5) ? 'bad' : worse.length ? 'warn' : 'good',
    reason: worse.length ? worse.map(t=>t.label).join(', ') : 'so nửa sau với nửa đầu kỳ'});
  const bad = scorecard.filter(s=>s.grade==='bad').length, warnN = scorecard.filter(s=>s.grade==='warn').length;
  const overall = bad >= 2 ? 'bad' : bad || warnN >= 3 ? 'warn' : 'good';

  // ---------- Nhận xét / suy luận ----------
  notes.scorecard = [
    `Đánh giá chung: ${overall==='bad'?'KÉM':overall==='warn'?'CẦN THEO DÕI':'TỐT'} — ${bad} mảng kém, ${warnN} mảng cần theo dõi trên ${scorecard.length} mảng.`
  ].concat(scorecard.filter(s=>s.grade!=='good').map(s=>`${s.area} ${s.grade==='bad'?'kém':'cần theo dõi'}: ${s.value} (${s.reason}).`));

  const q = [];
  if(total){
    q.push(`Trong ${int(total)} cuộc, ${p(funnel[1].pctOfTotal)} qua được mạng, ${p(funnel[2].pctOfTotal)} được khách nghe máy và chỉ ${p(funnel[3].pctOfTotal)} thành hội thoại thực (≥ 10 giây).`);
    if(worstStep && worstStep.dropped) q.push(`Rơi nhiều nhất ở bước "${worstStep.stage}": mất ${int(worstStep.dropped)} cuộc (${p(100-worstStep.stepRate)} so với bước trước) — đây là nơi cần tập trung cải thiện trước.`);
    if(losses.length) q.push(`Trong ${int(lost)} cuộc không nghe máy, nguyên nhân lớn nhất là ${losses[0].group.toLowerCase()} (${p(losses[0].shareOfLost)}): ${losses[0].meaning}. Phần kiểm soát được từ phía vận hành chiếm ${p(pct(controllable,lost))}.`);
    if(potential.connections >= 10) q.push(`Ước tính: nếu khắc phục lỗi tuyến và CID bị chặn (${int(recoverable)} cuộc), có thể thêm khoảng ${int(potential.connections)} cuộc nghe máy, đưa tỷ lệ nghe máy từ ${p(ov.connectRate)} lên ~${p(potential.connectRateAfter)} (giả định các cuộc này được nghe máy như nhóm đã qua mạng, ${p(potential.reachableConnectRate)}).`);
    if(stability){
      q.push(stability.sd < 3 ? `Tỷ lệ nghe máy ổn định giữa các ngày (độ lệch chuẩn ${f1(stability.sd)} điểm %).`
        : `Tỷ lệ nghe máy dao động mạnh giữa các ngày (độ lệch chuẩn ${f1(stability.sd)} điểm %) — vận hành chưa ổn định.`);
      if(stability.outliers.length) q.push(`Ngày bất thường (lệch ≥ 2 độ lệch chuẩn): ${stability.outliers.map(x=>`${UIFormat.date(x.day)} ${p(x.rate)}`).join(', ')} — nên đối chiếu sự cố/thay đổi cấu hình trong các ngày này.`);
    }
  }
  notes.quality = q;
  if(worstStep && worstStep.stage.startsWith('Qua được mạng') && worstStep.dropped/Math.max(total,1) >= 0.1)
    act(0, `Bước qua mạng mất ${p(100-worstStep.stepRate)} cuộc: ưu tiên xử lý lỗi tuyến, CID bị chặn và số đích lỗi trước khi tối ưu kịch bản.`);
  if(worstStep && worstStep.stage.startsWith('Hội thoại') && worstStep.dropped/Math.max(connected,1) >= 0.3)
    act(1, 'Nhiều cuộc nghe máy dưới 10 giây: rà soát lời chào/kịch bản mở đầu và chất lượng âm thanh tuyến.');

  const dr = [];
  if(drivers.length){
    const top = drivers[0];
    dr.push(`Yếu tố gây chênh lệch tỷ lệ nghe máy lớn nhất là ${top.name.toLowerCase()} (độ lệch chuẩn ${f1(top.sd)} điểm %, chênh ${f1(top.spread)} điểm giữa ${top.best.key} ${p(top.best.rate)} và ${top.worst.key} ${p(top.worst.rate)}).`);
    drivers.slice(1,3).forEach(d=>dr.push(`${d.name}: chênh ${f1(d.spread)} điểm (${d.best.key} ${p(d.best.rate)} → ${d.worst.key} ${p(d.worst.rate)}).`));
    const g = drivers.slice().sort((a,b)=>b.gain-a.gain)[0];
    if(g && g.gain >= 10) dr.push(`Nâng các nhóm ${g.name.toLowerCase()} kém lên mức trung bình sẽ thêm ~${int(g.gain)} cuộc nghe máy — đòn bẩy lớn nhất tính theo số cuộc.`);
    const weak = drivers.filter(d=>d.sd < 2);
    if(weak.length) dr.push(`${weak.map(d=>d.name).join(', ')} gần như không tạo khác biệt (độ lệch chuẩn < 2 điểm) — không nên kỳ vọng cải thiện từ các yếu tố này.`);
    // Chỉ khuyến nghị khi chênh lệch đủ lớn (độ lệch chuẩn >= 3 điểm %).
    const actionable = top.sd >= 3;
    if(actionable && top.dim==='byHour') act(1, `Tỷ lệ nghe máy phụ thuộc mạnh vào khung giờ: dồn lưu lượng sang khung ${top.best.key}, giảm khung ${top.worst.key}.`);
    else if(actionable && ['byGateway','byTelco'].includes(top.dim)) act(0, `${top.name} ${top.worst.key} kéo tỷ lệ nghe máy xuống (${p(top.worst.rate)}): kiểm tra tuyến/nhà mạng này trước.`);
    else if(actionable && top.dim==='byAccount') act(1, `Tài khoản ${top.worst.key} có tỷ lệ nghe máy thấp nhất (${p(top.worst.rate)}): rà soát danh sách số và cấu hình quay số của tài khoản này.`);
  }else dr.push('Chưa đủ nhóm có mẫu lớn để xác định yếu tố tác động.');
  notes.drivers = dr;

  notes.contributions = contributions.length
    ? contributions.slice(0,6).map(x=>`${x.dimName} ${x.key} chiếm ${p(x.trafficShare)} lưu lượng nhưng tới ${p(x.metricShare)} số cuộc ${x.metric} (gấp ${f1(x.ratio)} lần) — tập trung bất thường, nhiều khả năng là nguyên nhân cục bộ chứ không phải chung toàn hệ thống.`)
    : [`Lỗi phân bố tương đối đều theo lưu lượng, không có ${customer ? '' : 'Gateway/'}tài khoản/nhà mạng/khung giờ nào gây lỗi vượt hẳn tỷ trọng — vấn đề (nếu có) mang tính toàn hệ thống.`];
  contributions.slice(0,2).forEach(x=>act(x.field==='noAnswer'?2:0, `${x.dimName} ${x.key}: ${p(x.metricShare)} số cuộc ${x.metric} từ ${p(x.trafficShare)} lưu lượng — xử lý cục bộ tại đây.`));

  notes.trends = trends.length ? trends.filter(t=>t.direction!=='flat').map(t=>
      `${t.label} ${t.change>0?'tăng':'giảm'} ${f1(Math.abs(t.change))} ${t.unit} (${t.unit==='điểm %'?`${p(t.from)} → ${p(t.to)}`:`${f1(t.from)} → ${f1(t.to)}`})${t.neutral?'':t.direction==='worse'?' — xấu đi':' — cải thiện'}.`)
    .concat(trends.every(t=>t.direction==='flat')?['Các chỉ số ổn định giữa nửa đầu và nửa sau kỳ.']:[])
    : ['Cần ít nhất 4 ngày dữ liệu để so sánh xu hướng.'];
  worse.filter(t=>t.key==='cidBlockedRate').forEach(()=>act(0,'Tỷ lệ CID bị chặn đang tăng trong kỳ: rà soát tần suất quay số trên mỗi CID và bổ sung/xoay CID.'));
  worse.filter(t=>t.key==='failRate').forEach(()=>act(0, customer ? 'Tỷ lệ lỗi đang tăng trong kỳ: kiểm tra nhà mạng/tuyến có thay đổi gần đây.' : 'Tỷ lệ lỗi đang tăng trong kỳ: kiểm tra Gateway/tuyến có thay đổi gần đây.'));

  const dial = [];
  if(reach.destinations){
    dial.push(`${int(reach.destinations)} số đích được gọi, ${p(reach.reachRate)} liên lạc được ít nhất một lần; ${p(reach.firstTryRate)} liên lạc được ngay lần gọi đầu.`);
    if(reach.reached) dial.push(`Trung bình cần ${f1(reach.avgAttemptsToConnect)} lần gọi để liên lạc được một khách.`);
    const deep = reach.attempts.filter(b=>b.destinations>=20);
    const firstB = deep[0], lastB = deep[deep.length-1];
    if(firstB && lastB && firstB!==lastB) dial.push(`Số đích gọi ${lastB.label} chỉ liên lạc được ${p(lastB.reachRate)} so với ${p(firstB.reachRate)} ở nhóm ${firstB.label} — gọi lặp nhiều không làm tăng khả năng liên lạc tương xứng.`);
    if(reach.overDialed.destinations) dial.push(`${int(reach.overDialed.destinations)} số đích bị gọi ≥ 5 lần mà chưa liên lạc được, tiêu tốn ${int(reach.overDialed.calls)} cuộc (${p(reach.overDialed.callsShare)} lưu lượng). Tần suất quay số là chỉ báo duy nhất đi trước việc CID bị khóa (gấp 1,6 lần nền theo phân tích lịch sử), nên gọi lặp quá mức vừa phí vừa làm tăng rủi ro khóa số.`);
    if(reach.overDialed.callsShare >= 5) act(1, `Giới hạn số lần gọi lại (ví dụ tối đa 4 lần/số) và giãn cách: ${p(reach.overDialed.callsShare)} lưu lượng đang dồn vào số gọi ≥ 5 lần không liên lạc được.`);
  }
  const ccu = cube.concurrency && cube.concurrency.ccuByTelco;
  if(ccu && ccu.meta && ccu.meta.systemPeak) dial.push(`Tải đồng thời cao nhất ${int(ccu.meta.systemPeak)} cuộc lúc ${ccu.meta.systemPeakAtISO}; ${ccu.stats.map(s=>`${s.telco} đỉnh ${int(s.peak)}`).join(', ')}.`);
  const retry = cube.retryPattern;
  if(retry && retry.totalRetries >= 30) dial.push(`Gọi lại sau cuộc không nghe máy: ${int(retry.totalRetries)} lượt, nghe máy ${p(retry.retryASR)} ${retry.retryASR < ov.connectRate-5 ? '— thấp hơn hẳn mức chung, gọi lại ngay sau lỗi ít hiệu quả' : '— tương đương mức chung'}.`);
  notes.dialing = dial.length ? dial : ['Không có thông tin số đích để đánh giá hiệu quả quay số.'];

  const cidNotes = [];
  if(cidUsage.active){
    cidNotes.push(`Từ CDR: ${int(cidUsage.active)} CID gọi ra, ${int(cidUsage.rejectedCids)} CID (${p(cidUsage.rejectedCidsPct)}) từng bị nhà mạng từ chối (CALL_REJECTED); tải trung vị ${int(cidUsage.loadPerCidDay.p50)} cuộc/CID/ngày, P90 ${int(cidUsage.loadPerCidDay.p90)}, cao nhất ${int(cidUsage.loadPerCidDay.max)}.`);
    // Cần ít nhất 10 cuộc trên CID mới kết luận bị chặn — 1/1 cuộc bị từ chối chưa nói lên gì.
    const concentrated = cidUsage.topRejected.filter(x=>x.calls>=10 && x.rejectRate>=30).slice(0,3);
    if(concentrated.length) cidNotes.push(`CID bị từ chối nặng: ${concentrated.map(x=>`${x.cid} (${p(x.rejectRate)} của ${int(x.calls)} cuộc)`).join(', ')} — gần như chắc chắn đang bị chặn, nên ngừng quay trên các CID này.`);
    if(concentrated.length) act(0, `Ngừng/xoay ${concentrated.length} CID bị từ chối ≥ 30% (${concentrated.map(x=>x.cid).join(', ')}).`);
  }
  if(cidA){
    (cidA.findings||[]).forEach(x=>cidNotes.push(x));
    (cidA.actions||[]).forEach(x=>act(x.priority,x.text));
  }else cidNotes.push('Chưa tải lịch sử khóa/mở CID (tab Vòng đời CID) nên chưa phân tích được thời gian hồi phục, số đã chết và thiệt hại do gọi vào số chết.');
  notes.cid = cidNotes;

  actions.sort((a,b)=>a.priority-b.priority);
  return {overall, scorecard, funnel, losses, potential, drivers, contributions, trends, stability,
    reach, cidUsage, cid:cidA||null, notes, actions:actions.map(a=>a.text), actionItems:actions.slice()};
}

/**
 * Các phần bổ sung của báo cáo vận hành, theo các thẻ trên báo cáo trực tiếp: đầu số gọi ra,
 * đầu số tụt so với 7 ngày trước, số đích theo nhà mạng, kết quả theo lần gọi trong ngày,
 * gọi lại số không tồn tại, thời lượng theo nguyên nhân kết thúc, kênh đồng thời theo nhà mạng
 * và "lỗi do đâu" theo Gateway. Chỉ đọc cube (tính trên toàn bộ cuộc trong phạm vi lọc):
 * buildCube(..., sections:['common','quality','time','advanced']). Phần nào cube không có thì null.
 * opts: {audience:'customer'} bỏ phần Gateway. Trả {...dữ liệu, notes:{key:[câu]}, actionItems:[{priority,text}]}.
 */
function computeOperationalExtras(cube, opts){
  const o = opts || {};
  const customer = o.audience === 'customer';
  const ov = cube.overview || {}, total = ov.totalCalls || 0;
  const p = v => UIFormat.pct(v,1), int = v => UIFormat.int(v), f1 = v => UIFormat.dec(v,1);
  const pct = (a,b) => b ? +(100*a/b).toFixed(2) : 0;
  const notes = {}, actions = [];
  const act = (priority,text) => { if(!actions.some(a=>a.text===text)) actions.push({priority,text}); };
  const out = {prefix:null, prefixDrops:null, destTelco:null, attempts:null, wasted:null, hangupDuration:null, ccu:null, gatewayOrigin:null};

  // ---------- Đầu số gọi ra (= thẻ "Trạng thái theo đầu số ra sao?") ----------
  if(cube.byPrefix){
    const list = Object.keys(cube.byPrefix).map(key => {
      const c = cube.byPrefix[key], n = c.total||0, con = c.Connected||0, na = c['No Answer']||0;
      return {key, label:key, total:n, share:pct(n,total), connected:con, connectRate:pct(con,n), asr:pct(con,con+na),
        failRate:pct(c.Fail||0,n), cidBlockedRate:pct(c.CID_Blocked||0,n),
        acd: con ? +((c.connectedBillsec||0)/con).toFixed(1) : 0, minutes:+((c.connectedBillsec||0)/60).toFixed(2)};
    }).filter(r=>r.total).sort((a,b)=>b.total-a.total || String(a.key).localeCompare(String(b.key)));
    out.prefix = list;
    const lines = [];
    if(list.length){
      const top3 = list.slice(0,3);
      lines.push(`${int(list.length)} đầu số gọi ra; ${top3.map(r=>r.key).join(', ')} chiếm ${p(top3.reduce((s,r)=>s+r.share,0))} tổng cuộc.`);
      const min = Math.max(30, Math.round(total*0.02));
      const enough = list.filter(r=>r.total>=min);
      const low = enough.filter(r=>r.connectRate<=ov.connectRate-10).sort((a,b)=>a.connectRate-b.connectRate);
      const high = enough.filter(r=>r.connectRate>=ov.connectRate+10).sort((a,b)=>b.connectRate-a.connectRate);
      const cid = enough.filter(r=>r.cidBlockedRate>=5).sort((a,b)=>b.cidBlockedRate-a.cidBlockedRate);
      if(low.length) lines.push(`Tỷ lệ nghe máy thấp hơn trung bình (${p(ov.connectRate)}) từ 10 điểm % trở lên: ${low.slice(0,4).map(r=>`${r.key} (${p(r.connectRate)})`).join(', ')}.`);
      if(high.length) lines.push(`Tỷ lệ nghe máy vượt trội: ${high.slice(0,3).map(r=>`${r.key} (${p(r.connectRate)})`).join(', ')}.`);
      if(cid.length) lines.push(`CID bị khóa từ 5% trở lên: ${cid.slice(0,4).map(r=>`${r.key} (${p(r.cidBlockedRate)})`).join(', ')}.`);
      if(lines.length===1) lines.push('Các đầu số đủ mẫu có tỷ lệ nghe máy tương đương nhau.');
      if(low.length) act(1, `Đầu số ${low.slice(0,2).map(r=>r.key).join(', ')} có tỷ lệ nghe máy thấp (${low.slice(0,2).map(r=>p(r.connectRate)).join(', ')}): cân nhắc giảm lưu lượng trên đầu số này.`);
    }else lines.push('Không có cuộc gọi nào xác định được đầu số.');
    notes.byPrefix = lines;
  }

  // ---------- Đầu số tụt ở ngày cuối so với TB tối đa 7 ngày trước (= "Đầu số nào hôm nay tụt so với tuần trước?") ----------
  if(Array.isArray(cube.dailyPrefixStats)){
    const stats = cube.dailyPrefixStats;
    const dates = Array.from(new Set(stats.map(s=>s.date))).sort();
    const last = dates[dates.length-1], prev = dates.slice(Math.max(0, dates.length-8), -1);
    const by = {};
    stats.forEach(s=>{ (by[s.prefix] || (by[s.prefix] = {}))[s.date] = s; });
    const drops = [];
    Object.keys(by).forEach(px=>{
      const l = by[px][last];
      if(!l || l.tot < 50) return;
      const base = prev.map(d=>by[px][d]).filter(Boolean).map(s=>s.con/s.tot);
      if(!base.length) return;
      const baseRate = base.reduce((a,b)=>a+b,0)/base.length, rate = l.con/l.tot, diff = 100*(rate-baseRate);
      if(diff <= -10) drops.push({prefix:px, date:last, calls:l.tot, rate:+(100*rate).toFixed(2), baseRate:+(100*baseRate).toFixed(2), diffPp:+diff.toFixed(2), baseDays:base.length});
    });
    drops.sort((a,b)=>a.diffPp-b.diffPp);
    out.prefixDrops = dates.length >= 2 ? {date:last, rows:drops} : null;
    if(out.prefixDrops) (notes.byPrefix = notes.byPrefix || []).push(drops.length
      ? `Ngày ${UIFormat.date(last)} có ${int(drops.length)} đầu số tụt từ 10 điểm % so với trung bình các ngày trước: ${drops.slice(0,3).map(d=>`${d.prefix} ${p(d.rate)} (nền ${p(d.baseRate)})`).join(', ')}.`
      : `Ngày ${UIFormat.date(last)} không có đầu số nào (từ 50 cuộc) tụt từ 10 điểm % so với trung bình các ngày trước.`);
    if(drops.length) act(0, `Kiểm tra đầu số ${drops.slice(0,3).map(d=>d.prefix).join(', ')}: tỷ lệ nghe máy ngày ${UIFormat.date(last)} tụt mạnh so với các ngày trước.`);
  }

  // ---------- Số đích theo nhà mạng (= "Số của nhà mạng nào bị gọi lặp nhiều?") ----------
  const dts = cube.destTelcoShare;
  if(dts && Array.isArray(dts.data) && dts.data.length){
    const callsOf = Object.fromEntries((cube.telcoConnBreakdown||[]).map(d=>[d.tel, d.total||0]));
    const totalCalls = dts.data.reduce((s,x)=>s+(callsOf[x.tel]||0),0);
    const rows = dts.data.map(x=>{ const calls = callsOf[x.tel]||0;
      return {telco:x.tel, destinations:x.count, destShare:pct(x.count,dts.total), calls, callShare:pct(calls,totalCalls),
        perDest: x.count ? +(calls/x.count).toFixed(2) : 0}; });
    const overall = dts.total ? totalCalls/dts.total : 0;
    // Cơ cấu theo ngày: tỷ trọng số đích của nhà mạng ở ngày đầu so với ngày cuối.
    const daily = Array.isArray(cube.destTelcoDaily) ? cube.destTelcoDaily : [];
    const days = Array.from(new Set(daily.map(x=>x.date))).sort();
    let shift = null;
    if(days.length >= 2){
      const share = day => { const list = daily.filter(x=>x.date===day), t = list.reduce((s,x)=>s+x.dests,0);
        return Object.fromEntries(list.map(x=>[x.tel, t ? 100*x.dests/t : 0])); };
      const a = share(days[0]), b = share(days[days.length-1]);
      Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).forEach(tel=>{
        const change = (b[tel]||0)-(a[tel]||0);
        if(!shift || Math.abs(change) > Math.abs(shift.change)) shift = {telco:tel, from:+(a[tel]||0).toFixed(2), to:+(b[tel]||0).toFixed(2), change:+change.toFixed(2), fromDay:days[0], toDay:days[days.length-1]};
      });
    }
    out.destTelco = {rows, totalDestinations:dts.total, totalCalls, callsPerDestination:+overall.toFixed(2), shift};
    const lines = [`${int(dts.total)} số đích riêng biệt, trung bình ${f1(overall)} cuộc/số.`];
    const repeated = rows.filter(r=>r.destinations>=30 && overall && r.perDest>=overall*1.3 && r.callShare-r.destShare>=5);
    if(repeated.length) lines.push(`Số của ${repeated.map(r=>`${r.telco} (${f1(r.perDest)} cuộc/số; ${p(r.destShare)} số đích nhưng ${p(r.callShare)} số cuộc)`).join(', ')} bị gọi lặp nhiều hơn hẳn mức chung.`);
    else lines.push('Không có nhà mạng nào bị gọi lặp nhiều hơn hẳn mức chung.');
    if(shift && Math.abs(shift.change)>=10) lines.push(`Cơ cấu danh sách gọi đổi trong kỳ: số đích ${shift.telco} từ ${p(shift.from)} (${UIFormat.date(shift.fromDay)}) thành ${p(shift.to)} (${UIFormat.date(shift.toDay)}) — tỷ lệ nghe máy theo ngày có thể đổi vì cơ cấu chứ không vì chất lượng.`);
    notes.destTelco = lines;
  }

  // ---------- Kết quả theo lần gọi trong ngày (= "Lần gọi thứ mấy thì còn đáng gọi?") + gọi lại số không tồn tại ----------
  const as = cube.attemptStats;
  if(as && Array.isArray(as.byAttempt)){
    const callsAll = as.byAttempt.reduce((s,b)=>s+b.calls,0);
    const rows = as.byAttempt.filter(b=>b.calls).map(b=>({attempt:b.attempt, label:b.attempt>=as.maxAttempt?`Lần ${b.attempt}+`:`Lần ${b.attempt}`,
      calls:b.calls, share:pct(b.calls,callsAll), connected:b.connected, connectRate:pct(b.connected,b.calls)}));
    out.attempts = rows.length ? {rows, totalCalls:callsAll, maxAttempt:as.maxAttempt} : null;
    const w = as.wasted || {calls:0, destinations:0};
    out.wasted = {calls:w.calls||0, destinations:w.destinations||0, share:pct(w.calls||0,callsAll)};
    const lines = [];
    if(rows.length){
      const first = rows[0];
      const fade = rows.find(r=>r.attempt>1 && r.calls>=30 && first.connectRate && r.connectRate < first.connectRate/2);
      const retryCalls = rows.filter(r=>r.attempt>1).reduce((s,r)=>s+r.calls,0);
      lines.push(`Lần gọi đầu trong ngày nghe máy ${p(first.connectRate)}; ${p(pct(retryCalls,callsAll))} số cuộc là gọi lại cùng số trong ngày.`);
      if(fade){
        const tail = rows.filter(r=>r.attempt>=fade.attempt).reduce((s,r)=>s+r.calls,0);
        lines.push(`Từ ${fade.label.toLowerCase()} tỷ lệ nghe máy chỉ còn ${p(fade.connectRate)}, dưới một nửa lần đầu; các lần này chiếm ${p(pct(tail,callsAll))} số cuộc.`);
        if(pct(tail,callsAll) >= 5) act(1, `Giới hạn gọi lại trong ngày: từ ${fade.label.toLowerCase()} tỷ lệ nghe máy dưới một nửa lần đầu mà vẫn chiếm ${p(pct(tail,callsAll))} số cuộc.`);
      }
    }
    // Gọi lại số không tồn tại là thẻ khách hàng vẫn xem: tách riêng để gộp vào mục Hiệu quả quay số.
    if(out.wasted.calls){
      notes.wasted = [`${int(out.wasted.calls)} cuộc (${p(out.wasted.share)}) gọi lại ${int(out.wasted.destinations)} số đã báo không tồn tại hoặc sai định dạng trong cùng ngày — có thể bỏ hẳn.`];
      act(out.wasted.share>=1?1:2, `Loại số không tồn tại/sai định dạng khỏi danh sách gọi lại sau lần đầu (${int(out.wasted.calls)} cuộc lãng phí).`);
    }else if(rows.length) notes.wasted = ['Không có cuộc gọi lại nào vào số đã báo không tồn tại trong cùng ngày.'];
    if(lines.length) notes.attempts = lines;
  }

  // ---------- Thời lượng theo nguyên nhân kết thúc (= "Mỗi nguyên nhân kết thúc thường kéo dài bao lâu?") ----------
  const hd = cube.hangupDuration;
  if(hd && Array.isArray(hd.causes) && hd.causes.length){
    const hist = hd.causes.map(()=>new Map());
    (hd.rows||[]).forEach(r=>{ const m = hist[r[2]]; if(!m) return; for(let k=3;k+1<r.length;k+=2) m.set(r[k], (m.get(r[k])||0)+r[k+1]); });
    const quant = (m, q) => { const keys = Array.from(m.keys()).sort((a,b)=>a-b); const n = keys.reduce((s,k)=>s+m.get(k),0);
      let acc = 0; for(const k of keys){ acc += m.get(k); if(acc >= q*n) return k; } return keys.length ? keys[keys.length-1] : 0; };
    const rows = hd.causes.map((c,i)=>({cause:c.cause, label:hangupLabel(c.cause), group:c.group, total:c.total,
      share:pct(c.total,total), p50:quant(hist[i],0.5), p15:quant(hist[i],0.15), p85:quant(hist[i],0.85)}))
      .filter(r=>r.total).slice(0,12);
    out.hangupDuration = {rows, maxSec:HANGUP_DURATION_MAX_SEC};
    const lines = [];
    const sec = v => v>=HANGUP_DURATION_MAX_SEC ? '> 5 phút' : `${int(v)} giây`;
    rows.slice(0,3).forEach(r=>lines.push(`${r.cause} (${r.label}): ${int(r.total)} cuộc, một nửa kết thúc trong ${sec(r.p50)}; 70% nằm trong ${sec(r.p15)}–${sec(r.p85)}.`));
    const quickCancel = rows.filter(r=>r.group==='Cancelled' && r.total>=30 && r.p50<=15);
    if(quickCancel.length){
      lines.push(`Cuộc phía mình hủy (${quickCancel.map(r=>r.cause).join(', ')}) kết thúc sau trung vị ${quickCancel.map(r=>sec(r.p50)).join(', ')} tính cả đổ chuông — thời gian chờ đổ chuông có thể đang đặt quá ngắn.`);
      act(2, 'Xem lại thời gian chờ đổ chuông: cuộc phía mình hủy thường kết thúc trong vòng 15 giây.');
    }
    notes.hangupDuration = lines;
  }

  // ---------- Kênh đồng thời theo nhà mạng (= "Mỗi nhà mạng chiếm bao nhiêu kênh lúc cao điểm?") ----------
  const cc = cube.concurrency && cube.concurrency.ccuByTelco;
  if(cc && Array.isArray(cc.stats) && cc.stats.length){
    const scope = (cube.meta && cube.meta.ccuScope) || 'answered';
    out.ccu = {scope, systemPeak:cc.meta.systemPeak, systemPeakAtISO:cc.meta.systemPeakAtISO,
      rows:cc.stats.map(s=>({telco:s.telco, peak:s.peak, peakAtISO:s.peakAtISO, avg:+((s.avgFilter!=null?s.avgFilter:s.avgObserved)||0).toFixed(2),
        atSystemPeak:s.atSystemPeak, atSystemPeakPct:+(s.atSystemPeakPct||0).toFixed(2), loadPct:+(s.loadPct||0).toFixed(2)}))};
    const top = out.ccu.rows.slice().sort((a,b)=>b.loadPct-a.loadPct)[0];
    const lines = [`Toàn hệ thống cao nhất ${int(cc.meta.systemPeak||0)} cuộc đồng thời lúc ${cc.meta.systemPeakAtISO||'—'}; ${top.telco} gánh nhiều tải nhất (${p(top.loadPct)} tổng thời gian chiếm kênh).`];
    lines.push(scope==='occupied' ? 'Số liệu tính cả cuộc đang đổ chuông (chiếm kênh), dùng được để quy hoạch số kênh.'
      : 'Số liệu chỉ tính cuộc đã nghe máy; muốn quy hoạch số kênh hãy chọn "Chiếm kênh" trong Tùy chọn phân tích rồi xuất lại, vì cuộc đổ chuông cũng chiếm kênh.');
    notes.ccu = lines;
  }

  // ---------- Lỗi do đâu theo Gateway (= "Cuộc không nghe máy do số, do tuyến hay do cấu hình?") ----------
  const ghc = cube.gatewayHangupCause;
  if(!customer && ghc && Array.isArray(ghc.rows) && ghc.rows.length){
    const data = failOriginByGateway(ghc.rows);
    if(data.length){
      const share = (r,k) => pct(r.groups[k], r.total);
      out.gatewayOrigin = {groups:FAIL_ORIGIN_GROUPS.map(g=>({key:g.key, label:g.label})),
        rows:data.map(r=>({gateway:r.gateway||'Tất cả Gateway', all:!r.gateway, total:r.total,
          shares:Object.fromEntries(FAIL_ORIGIN_GROUPS.map(g=>[g.key, share(r,g.key)]))}))};
      const all = data[0], allSys = share(all,'route')+share(all,'config');
      const main = FAIL_ORIGIN_GROUPS.slice().sort((a,b)=>all.groups[b.key]-all.groups[a.key])[0];
      const lines = [`Trong ${int(all.total)} cuộc không nghe máy đã gán Gateway, nhóm lớn nhất là "${main.label}" (${p(share(all,main.key))}); do tuyến/nhà mạng và cấu hình cộng lại ${p(allSys)}.`];
      const bad = data.slice(1).filter(r=>r.total>=30 && share(r,'route')+share(r,'config') >= allSys+10)
        .sort((a,b)=>(share(b,'route')+share(b,'config'))-(share(a,'route')+share(a,'config')));
      if(bad.length){
        lines.push(`Gateway lỗi tuyến/cấu hình cao bất thường: ${bad.slice(0,3).map(r=>`${r.gateway} (${p(share(r,'route')+share(r,'config'))})`).join(', ')}.`);
        act(0, `Kiểm tra tuyến Gateway ${bad.slice(0,2).map(r=>r.gateway).join(', ')}: phần cuộc không nghe máy do tuyến/cấu hình cao hơn mức chung từ 10 điểm %.`);
      }else lines.push('Không có Gateway nào có phần lỗi do tuyến/cấu hình cao bất thường so với mức chung.');
      notes.gatewayOrigin = lines;
    }
  }

  actions.sort((a,b)=>a.priority-b.priority);
  return Object.assign(out, {notes, actionItems:actions});
}

const OPS_WEEKDAY_LABELS = ['CN','T2','T3','T4','T5','T6','T7'];
const OPS_WEEKDAY_ORDER = [1,2,3,4,5,6,0]; // hiển thị từ thứ Hai
/**
 * Phần còn lại của tab "Chất lượng kết nối" và "Theo thời gian" cho báo cáo vận hành, chỉ đọc cube
 * (buildCube sections common/quality/time): lỗi theo nguyên nhân × nhà mạng, số đích bất thường, cơ cấu số đích
 * theo ngày, Thứ × giờ, tài khoản theo ngày, đỉnh đồng thời theo ngày, phân bố thời lượng và cuộc ngắn,
 * thời gian đổ chuông, gọi lại sau cuộc không nghe máy, số đích bị gọi lặp, nghe máy lần đầu theo CID,
 * tỷ lệ nghe máy từng đầu số theo ngày.
 * opts: {audience, accountName(id)->tên, retryWindow (phút)}. Phần nội bộ vẫn tính; báo cáo tự bỏ ở bản khách hàng.
 * Trả {...dữ liệu, notes:{key:[câu]}, actionItems:[{priority,text}]}.
 */
function computeOperationalTabExtras(cube, opts){
  const o = opts || {};
  const customer = o.audience === 'customer';
  const nameOf = id => (o.accountName && o.accountName(id)) || String(id);
  const ov = cube.overview || {};
  const p = v => UIFormat.pct(v,1), int = v => UIFormat.int(v);
  const pct = (a,b) => b ? +(100*a/b).toFixed(2) : 0;
  const notes = {}, actions = [];
  const act = (priority,text) => { if(!actions.some(a=>a.text===text)) actions.push({priority,text}); };
  const out = {hangupTelco:null, topDest:null, destDaily:null, weekHour:null, accountDaily:null, ccuDaily:null,
    duration:null, retry:null, repeatDest:null, callerFirst:null, prefixDaily:null};
  const dist = cube.callDist || null;

  // ---------- Nguyên nhân lỗi × nhà mạng (= "Lỗi tập trung ở đâu?" + "Nguyên nhân kết thúc nổi bật theo nhà mạng / đầu số") ----------
  if(dist && Array.isArray(dist.errorCombos) && dist.errorCombos.length){
    const telcoTotal = new Map(), causeTotal = new Map(), cell = new Map();
    let all = 0;
    dist.errorCombos.forEach(([cause, telco, , , n])=>{
      all += n;
      telcoTotal.set(telco, (telcoTotal.get(telco)||0)+n);
      causeTotal.set(cause, (causeTotal.get(cause)||0)+n);
      cell.set(cause+'||'+telco, (cell.get(cause+'||'+telco)||0)+n);
    });
    const telcos = Array.from(telcoTotal.keys()).sort((a,b)=>telcoTotal.get(b)-telcoTotal.get(a));
    const causes = Array.from(causeTotal.keys()).sort((a,b)=>causeTotal.get(b)-causeTotal.get(a)).slice(0,12);
    const groupOf = new Map(dist.errorCombos.map(([c,,,g])=>[c,g]));
    out.hangupTelco = {
      total:all,
      telcos:telcos.map(t=>({telco:t, total:telcoTotal.get(t)})),
      rows:causes.map(c=>({cause:c, label:hangupLabel(c), group:groupOf.get(c), total:causeTotal.get(c), share:pct(causeTotal.get(c),all),
        cells:Object.fromEntries(telcos.map(t=>[t, pct(cell.get(c+'||'+t)||0, telcoTotal.get(t))]))})),
      combos:dist.errorCombos.slice().sort((a,b)=>b[4]-a[4]).slice(0,20)
        .map(([cause,telco,prefix,group,n])=>({cause, label:hangupLabel(cause), telco, prefix, group, count:n, share:pct(n,all)}))
    };
    const lines = [`${int(all)} cuộc lỗi (Lỗi, CID bị khóa, Lỗi ngoài hệ thống); nhiều nhất là ${causes.slice(0,2).map(c=>`${c} (${p(pct(causeTotal.get(c),all))})`).join(', ')}.`];
    telcos.filter(t=>telcoTotal.get(t)>=30).forEach(t=>{
      const top = causes.slice().sort((a,b)=>(cell.get(b+'||'+t)||0)-(cell.get(a+'||'+t)||0))[0];
      const share = pct(cell.get(top+'||'+t)||0, telcoTotal.get(t));
      if(share >= 50) lines.push(`Lỗi của ${t} tập trung ở ${top} (${p(share)} số cuộc lỗi của nhà mạng này).`);
    });
    notes.hangupTelco = lines;
  }

  // ---------- Số đích bất thường nổi bật (= table_top_dest) ----------
  if(Array.isArray(cube.topDest) && cube.topDest.length){
    const data = cube.topDest;
    const byCalls = data.slice().sort((a,b)=>b.total-a.total).slice(0,10);
    const byFail = data.filter(x=>x.total>=5).sort((a,b)=>b.failPct-a.failPct).slice(0,10);
    const keep = new Set([...byCalls, ...byFail].map(x=>x.dn));
    const rows = data.filter(x=>keep.has(x.dn)).sort((a,b)=>(b.total-a.total)||(b.failPct-a.failPct))
      .map(x=>({dn:x.dn, total:x.total, connected:x.connected, noans:x.noans, fail:x.fail, cidBlocked:x.cidBlocked||0, failPct:x.failPct}));
    out.topDest = {rows};
    const top = byCalls[0], neverCon = data.filter(x=>x.total>=5 && !x.connected);
    const lines = [`Số đích bị gọi nhiều nhất: ${top.dn} (${int(top.total)} cuộc, ${int(top.connected)} nghe máy).`];
    if(neverCon.length) lines.push(`${int(neverCon.length)} số đích bị gọi từ 5 lần trở lên mà chưa lần nào nghe máy (trong ${int(data.length)} số nhiều cuộc nhất).`);
    if(byFail.length && byFail[0].failPct >= 50) lines.push(`Số đích lỗi nhiều nhất: ${byFail.slice(0,3).map(x=>`${x.dn} (${p(x.failPct)} của ${int(x.total)} cuộc)`).join(', ')}.`);
    notes.topDest = lines;
    if(neverCon.length >= 10) act(2, `Rà soát ${int(neverCon.length)} số đích gọi từ 5 lần mà chưa nghe máy lần nào: tạm ngừng gọi lại các số này.`);
  }

  // ---------- Cơ cấu số đích theo nhà mạng từng ngày (= chart_dest_telco_daily) ----------
  if(Array.isArray(cube.destTelcoDaily) && cube.destTelcoDaily.length){
    const days = Array.from(new Set(cube.destTelcoDaily.map(x=>x.date))).sort();
    const tels = new Map();
    cube.destTelcoDaily.forEach(x=>tels.set(x.tel, (tels.get(x.tel)||0)+x.dests));
    const telcos = Array.from(tels.keys()).sort((a,b)=>tels.get(b)-tels.get(a));
    out.destDaily = {telcos, rows:days.map(d=>{
      const list = cube.destTelcoDaily.filter(x=>x.date===d), t = list.reduce((s,x)=>s+x.dests,0);
      return {date:d, total:t, shares:Object.fromEntries(telcos.map(tel=>[tel, pct((list.find(x=>x.tel===tel)||{}).dests||0, t)]))};
    })};
  }

  // ---------- Thứ × giờ (= "Khung giờ nào hiệu quả nhất?", "Khung giờ có tỷ lệ nghe máy cao nhất", "Mỗi giờ trong tuần…") ----------
  const gh = cube.goldenHours;
  if(gh && Array.isArray(gh.zTot)){
    const MIN = 30;
    const dayCount = Array(7).fill(0);
    ((cube.report && cube.report.byDay) || []).forEach(d=>{ const wd = weekdayIndex(d.key); if(wd!=null && d.total) dayCount[wd]++; });
    const hours = Array.from({length:24}, (_,h)=>h).filter(h=>gh.zTot.some(r=>r[h]>0));
    const slots = [];
    const rows = OPS_WEEKDAY_ORDER.map(wd=>({wd, label:OPS_WEEKDAY_LABELS[wd], days:dayCount[wd],
      cells:hours.map(h=>{ const tot = gh.zTot[wd][h], con = gh.zCon[wd][h];
        if(tot >= MIN) slots.push({wd, label:OPS_WEEKDAY_LABELS[wd], hour:h, calls:tot, connected:con, rate:pct(con,tot)});
        const avgCon = Array.isArray(cube.timeHeatmap) && dayCount[wd] ? +(cube.timeHeatmap[wd][h]/dayCount[wd]).toFixed(1) : null;
        return {hour:h, calls:tot, connected:con, rate:tot>=MIN ? pct(con,tot) : null, avgConnected:avgCon}; })}))
      .filter(r=>r.cells.some(c=>c.calls));
    slots.sort((a,b)=>b.rate-a.rate || b.calls-a.calls);
    out.weekHour = {hours, minCalls:MIN, rows, best:slots.slice(0,10), worst:slots.slice(-5).reverse(), slots:slots.length};
    const lines = [];
    const hh = s => `${s.label} ${String(s.hour).padStart(2,'0')}h`;
    if(slots.length >= 2){
      lines.push(`Khung Thứ × giờ nghe máy tốt nhất (từ ${MIN} cuộc): ${slots.slice(0,3).map(s=>`${hh(s)} (${p(s.rate)})`).join(', ')}.`);
      lines.push(`Khung kém nhất: ${out.weekHour.worst.slice(0,3).map(s=>`${hh(s)} (${p(s.rate)})`).join(', ')}.`);
      const gap = slots[0].rate - slots[slots.length-1].rate;
      if(gap >= 15 && slots.length >= 6) act(2, `Dồn lịch gọi vào các khung Thứ × giờ tốt (${slots.slice(0,3).map(hh).join(', ')}); khung tốt và kém chênh ${UIFormat.dec(gap,1)} điểm %.`);
    }else lines.push(`Chưa có khung Thứ × giờ nào đủ ${MIN} cuộc để so sánh.`);
    notes.weekHour = lines;
  }

  // ---------- Tài khoản theo ngày (= "Tài khoản nào có tỷ lệ nghe máy khi đổ chuông tốt hơn theo ngày?") ----------
  const arpd = cube.answerRateByAccountPerDay;
  if(arpd && Array.isArray(arpd.series) && arpd.series.length){
    const order = ((cube.report && cube.report.byAccount) || []).map(r=>String(r.key));
    const rank = id => { const i = order.indexOf(String(id)); return i<0 ? 1e9 : i; };
    const series = arpd.series.slice().sort((a,b)=>rank(a.acc)-rank(b.acc)).slice(0,8);
    const days = Array.from(new Set(series.flatMap(s=>s.x))).sort();
    out.accountDaily = {accounts:series.map(s=>({acc:s.acc, name:s.name||nameOf(s.acc)})),
      rows:days.map(d=>({date:d, values:Object.fromEntries(series.map(s=>{ const i = s.x.indexOf(d); return [s.acc, i<0 ? null : s.y[i]]; }))}))};
    const drops = series.map(s=>{
      const ys = s.y.map(v=>v==null?null:Number(v)).filter(v=>v!=null);
      if(ys.length < 3) return null;
      const mean = ys.reduce((a,b)=>a+b,0)/ys.length;
      let worst = null;
      s.x.forEach((d,i)=>{ const v = s.y[i]; if(v!=null && (!worst || v < worst.value)) worst = {date:d, value:Number(v)}; });
      return worst && mean - worst.value >= 15 ? {name:s.name||nameOf(s.acc), mean, ...worst} : null;
    }).filter(Boolean).sort((a,b)=>(a.value-a.mean)-(b.value-b.mean));
    notes.accountDaily = drops.length
      ? [`Ngày tụt mạnh của từng tài khoản (tỷ lệ nghe máy khi đổ chuông): ${drops.slice(0,3).map(d=>`${d.name} ngày ${UIFormat.date(d.date)} còn ${p(d.value)} (TB ${p(d.mean)})`).join('; ')}.`]
      : ['Không có tài khoản nào có ngày tụt từ 15 điểm % so với trung bình của chính nó.'];
  }

  // ---------- Đỉnh đồng thời theo ngày (= "Tải đồng thời đạt đỉnh khi nào?") ----------
  const ca = cube.concurrency && cube.concurrency.all;
  if(ca && Array.isArray(ca.xISO) && ca.xISO.length){
    const daily = new Map();
    ca.xISO.forEach((x,i)=>{ const d = String(x).slice(0,10), y = ca.totalY[i];
      const cur = daily.get(d); if(!cur || y > cur.peak) daily.set(d, {date:d, peak:y, at:String(x).slice(11,16)}); });
    const rows = Array.from(daily.values()).sort((a,b)=>a.date<b.date?-1:1);
    const top = rows.slice().sort((a,b)=>b.peak-a.peak)[0];
    const avg = rows.reduce((s,r)=>s+r.peak,0)/rows.length;
    out.ccuDaily = {rows, systemPeak:ca.systemPeak, scope:(cube.meta && cube.meta.ccuScope) || 'answered'};
    notes.ccuDaily = [`Đỉnh đồng thời cao nhất ${int(top.peak)} cuộc ngày ${UIFormat.date(top.date)} lúc ${top.at}; trung bình đỉnh mỗi ngày ${UIFormat.dec(avg,1)} cuộc.`];
  }

  // ---------- Thời lượng cuộc nghe máy, cuộc ngắn, thời gian đổ chuông ----------
  if(dist && Array.isArray(dist.billsecHist)){
    const hist = dist.billsecHist, over = dist.billsecOver || 0;
    const n = hist.reduce((s,v,i)=>s+(i>0?v:0),0) + over;
    const BUCKETS = [['1–9 giây',1,9],['10–29 giây',10,29],['30–59 giây',30,59],['1–2 phút',60,119],['2–5 phút',120,299],['5–10 phút',300,CALL_DIST_MAX_SEC]];
    const buckets = BUCKETS.map(([label,lo,hi])=>{ let c = 0; for(let s=lo; s<=hi && s<hist.length; s++) c += hist[s]||0; return {label, calls:c, share:pct(c,n)}; });
    buckets.push({label:`Trên ${CALL_DIST_MAX_SEC/60} phút`, calls:over, share:pct(over,n)});
    const quant = q => { let acc = 0; for(let s=1; s<hist.length; s++){ acc += hist[s]||0; if(acc >= q*n) return s; } return null; };
    const sc = dist.shortCalls || {thresholds:[], all:[], byAccount:[], connected:0};
    const short = (sc.thresholds||[]).map((t,i)=>({threshold:t, calls:sc.all[i]||0, share:pct(sc.all[i]||0, sc.connected)}));
    const k10 = (sc.thresholds||[]).indexOf(10);
    const shortByAccount = k10<0 ? [] : (sc.byAccount||[]).map(([acc,tot,...lt])=>({acc, name:nameOf(acc), connected:tot, short:lt[k10]||0, share:pct(lt[k10]||0,tot)}))
      .filter(a=>a.connected>=5).sort((a,b)=>b.share-a.share).slice(0,15);
    const delay = (dist.answerDelay||[]).map(d=>({telco:d.tel, calls:d.n, p50:d.p50, p90:d.p90, p95:d.p95}));
    out.duration = {calls:n, buckets, p50:quant(0.5), p90:quant(0.9), short, shortByAccount, answerDelay:delay};
    const lines = [];
    if(n){
      lines.push(`${int(n)} cuộc có thời lượng tính cước: một nửa dài dưới ${UIFormat.seconds(out.duration.p50||0)}, 90% dưới ${out.duration.p90==null?`hơn ${CALL_DIST_MAX_SEC/60} phút`:UIFormat.seconds(out.duration.p90)}.`);
      const s10 = short.find(x=>x.threshold===10);
      if(s10) lines.push(`${p(s10.share)} cuộc nghe máy kết thúc dưới 10 giây${s10.share>=20?' — khách cúp máy sớm nhiều, nên xem lại lời chào / kịch bản mở đầu':''}.`);
      const worstAcc = shortByAccount.filter(a=>a.connected>=30)[0];
      if(!customer && worstAcc && s10 && worstAcc.share >= s10.share+10) lines.push(`Tài khoản có nhiều cuộc ngắn nhất: ${worstAcc.name} (${p(worstAcc.share)} cuộc nghe máy dưới 10 giây).`);
      if(!customer && delay.length >= 2){
        const slow = delay.slice().sort((a,b)=>b.p50-a.p50)[0], fast = delay.slice().sort((a,b)=>a.p50-b.p50)[0];
        if(slow.p50 - fast.p50 >= 3) lines.push(`Thuê bao ${slow.telco} nhấc máy chậm nhất (trung vị ${int(slow.p50)} giây, ${fast.telco} ${int(fast.p50)} giây) — thời gian chờ đổ chuông nên đủ dài cho nhà mạng này.`);
      }
    }else lines.push('Không có cuộc nào có thời lượng tính cước.');
    notes.duration = lines;
  }

  // ---------- Gọi lại sau cuộc không nghe máy (= "Gọi lại có còn hiệu quả không?") ----------
  const rp = cube.retryPattern;
  if(rp && rp.eligibleFailures!=null){
    const agg = dim => ((rp.eventAgg && rp.eventAgg[dim]) || []).map(x=>({key:x.key, retries:x.retries, connected:x.connected, rate:pct(x.connected,x.retries)}));
    out.retry = {window:o.retryWindow || 5, totalRetries:rp.totalRetries||0, retryConnected:rp.retryConnected||0, retryASR:rp.retryASR||0,
      retryRate:rp.retryRate||0, eligibleFailures:rp.eligibleFailures||0, uniqueDestinations:rp.uniqueDestinations||0,
      chains:rp.chains||0, successfulChains:rp.successfulChains||0, chainASR:rp.chainASR||0,
      accounts:(rp.accArr||[]).slice(0,15).map(a=>({acc:a.acc, name:nameOf(a.acc)!==String(a.acc)?nameOf(a.acc):(a.name||a.acc), retries:a.retries, retryConnected:a.retryConnected,
        retryASR:a.retryASR, destinations:a.uniqueDestinations, chains:a.chains, chainASR:a.chainASR, retry2Plus:a.retry2Plus})),
      byDelay:agg('delayBucket'), byAttempt:agg('attempt')};
    const r = out.retry;
    const lines = [];
    if(r.totalRetries){
      lines.push(`${int(r.totalRetries)} lượt gọi lại trong vòng ${r.window} phút sau cuộc không nghe máy (${p(r.retryRate)} số cuộc không nghe máy được gọi lại ngay); nghe máy ${p(r.retryASR)}, so với ${p(ov.connectRate||0)} chung.`);
      lines.push(`${int(r.chains)} chuỗi gọi lại, ${p(r.chainASR)} chuỗi kết thúc bằng nghe máy.`);
      if(ov.connectRate && r.totalRetries>=50 && r.retryASR < ov.connectRate/2) act(1, `Gọi lại ngay trong ${r.window} phút chỉ nghe máy ${p(r.retryASR)} (chung ${p(ov.connectRate)}): giãn khoảng cách gọi lại.`);
    }else lines.push(`Không có lượt gọi lại nào trong vòng ${r.window} phút sau cuộc không nghe máy.`);
    notes.retry = lines;
  }

  // ---------- Số đích bị gọi lặp nhiều nhất (= table_callback_top) ----------
  // Cube của worker/Rust đã rút gọn ({top}); cube tính tại chỗ còn là mảng đầy đủ.
  const cb = cube.callbackStats ? slimCallbackStats(cube.callbackStats) : null;
  if(cb && Array.isArray(cb.top)){
    const rows = cb.top.filter(x=>x.tot>=3).sort((a,b)=>b.tot-a.tot).slice(0,20)
      .map(x=>({dn:x.dn, calls:x.tot, connected:x.con, rate:pct(x.con,x.tot), firstConnectAttempt:x.firstConnectAttempt}));
    out.repeatDest = {rows};
  }
  // ---------- Nghe máy lần đầu theo CID (= "Số gọi ra nào được nghe máy ngay lần đầu?") ----------
  const as = cube.attemptStats;
  if(as && Array.isArray(as.byCaller) && as.byCaller.length){
    const rows = as.byCaller.slice(0,20).map(c=>({cid:c.cid, calls:c.calls, retryShare:pct(c.retries,c.calls), connectRate:pct(c.connected,c.calls),
      firstCalls:c.firstCalls, firstRate:pct(c.firstConnected,c.firstCalls)}));
    out.callerFirst = {rows, callerTotal:as.callerTotal||as.byCaller.length};
    const enough = as.byCaller.filter(c=>c.firstCalls>=50);
    if(enough.length >= 3){
      const totF = enough.reduce((s,c)=>s+c.firstCalls,0), conF = enough.reduce((s,c)=>s+c.firstConnected,0), base = pct(conF,totF);
      const low = enough.map(c=>({cid:c.cid, rate:pct(c.firstConnected,c.firstCalls), n:c.firstCalls})).filter(c=>c.rate <= base-15).sort((a,b)=>a.rate-b.rate);
      notes.callerFirst = [`Tỷ lệ nghe máy ở lần gọi đầu của các CID có từ 50 lần gọi đầu: ${p(base)}.`]
        .concat(low.length ? [`CID nghe máy lần đầu thấp hơn hẳn (≥ 15 điểm %): ${low.slice(0,4).map(c=>`${c.cid} (${p(c.rate)} của ${int(c.n)})`).join(', ')} — có thể đang bị nhà mạng gắn nhãn.`] : []);
      if(low.length && !customer) act(1, `Kiểm tra/thay CID có tỷ lệ nghe máy lần đầu thấp bất thường: ${low.slice(0,3).map(c=>c.cid).join(', ')}.`);
    }
  }

  // ---------- Tỷ lệ nghe máy từng đầu số theo ngày (= "Đầu số nào đang tụt tỷ lệ nghe máy?") ----------
  if(Array.isArray(cube.dailyPrefixStats) && cube.dailyPrefixStats.length){
    const tot = new Map();
    cube.dailyPrefixStats.forEach(s=>tot.set(s.prefix, (tot.get(s.prefix)||0)+s.tot));
    const prefixes = Array.from(tot.keys()).sort((a,b)=>tot.get(b)-tot.get(a)).slice(0,8);
    const days = Array.from(new Set(cube.dailyPrefixStats.map(s=>s.date))).sort().slice(-14);
    const at = new Map(cube.dailyPrefixStats.map(s=>[s.prefix+'|'+s.date, s]));
    out.prefixDaily = {prefixes, days, minCalls:20, rows:prefixes.map(px=>({prefix:px, total:tot.get(px),
      cells:days.map(d=>{ const s = at.get(px+'|'+d); return s && s.tot>=20 ? {calls:s.tot, rate:pct(s.con,s.tot)} : null; })}))};
  }

  actions.sort((a,b)=>a.priority-b.priority);
  return Object.assign(out, {notes, actionItems:actions});
}

/**
 * Các thẻ tính trên từng dòng CDR (không có trong cube): chuỗi lỗi liên tiếp (call_fail), thời gian đổ chuông trong
 * cuộc nghe máy (duration − billsec) theo tài khoản, số CID hoạt động theo nhà mạng từng ngày.
 * Chỉ gọi khi có đủ dòng của phạm vi lọc (không bị cắt mẫu). opts: {accountName(id)}.
 */
function computeOperationalRowExtras(rows, opts){
  const o = opts || {};
  const nameOf = id => (o.accountName && o.accountName(id)) || String(id);
  const list = Array.isArray(rows) ? rows : [];
  const p = v => UIFormat.pct(v,1), int = v => UIFormat.int(v);
  const notes = {}, actions = [];
  const out = {failStreak:null, ringGap:null, participation:null};
  if(!list.length) return Object.assign(out, {notes, actionItems:actions});

  // Chuỗi lỗi liên tiếp: call_fail là bộ đếm 1..L trong mỗi chuỗi -> số chuỗi dài đúng k = (số dòng = k) − (số dòng = k+1).
  const atLeast = new Map(), maxByAcc = new Map();
  list.forEach(r=>{ const v = Number(r.call_fail||0); if(!(v>0)) return;
    atLeast.set(v, (atLeast.get(v)||0)+1);
    const acc = String(r.account_id||'Unknown'); if(v > (maxByAcc.get(acc)||0)) maxByAcc.set(acc, v); });
  if(atLeast.size){
    const lengths = Array.from(atLeast.keys()).sort((a,b)=>a-b)
      .map(k=>({length:k, streaks:atLeast.get(k)-(atLeast.get(k+1)||0)})).filter(x=>x.streaks>0);
    const total = lengths.reduce((s,x)=>s+x.streaks,0), longest = lengths[lengths.length-1].length;
    const long = lengths.filter(x=>x.length>=5).reduce((s,x)=>s+x.streaks,0);
    out.failStreak = {total, longest, lengths, byAccount:Array.from(maxByAcc.entries()).map(([acc,max])=>({acc, name:nameOf(acc), longest:max}))
      .sort((a,b)=>b.longest-a.longest).slice(0,10)};
    notes.failStreak = [`${int(total)} chuỗi cuộc lỗi liên tiếp; dài nhất ${int(longest)} cuộc; ${int(long)} chuỗi dài từ 5 cuộc.`];
    if(longest >= 10) actions.push({priority:1, text:`Có chuỗi ${int(longest)} cuộc lỗi liên tiếp (${out.failStreak.byAccount[0].name}): đặt cảnh báo dừng quay khi lỗi liên tiếp vượt ngưỡng.`});
  }

  // Thời gian đổ chuông trong cuộc nghe máy theo tài khoản.
  const gaps = new Map(), allGaps = [];
  list.forEach(r=>{ if(r.connType!=='Connected') return; const dur = Number(r.duration||0), bill = Number(r.billsec||0);
    if(!(dur>0)) return; const g = Math.max(0, dur-bill); allGaps.push(g);
    const acc = String(r.account_id||'Unknown'); (gaps.get(acc) || gaps.set(acc, []).get(acc)).push(g); });
  const q = (arr, f) => { if(!arr.length) return null; const s = arr.slice().sort((a,b)=>a-b); return s[Math.min(s.length-1, Math.floor(f*(s.length-1)))]; };
  if(allGaps.length){
    out.ringGap = {calls:allGaps.length, p50:q(allGaps,0.5), p90:q(allGaps,0.9),
      byAccount:Array.from(gaps.entries()).filter(([,a])=>a.length>=5).map(([acc,a])=>({acc, name:nameOf(acc), calls:a.length, p50:q(a,0.5), p90:q(a,0.9)}))
        .sort((a,b)=>b.p50-a.p50).slice(0,15)};
    notes.ringGap = [`Trong cuộc nghe máy, thời gian đổ chuông trung vị ${int(out.ringGap.p50)} giây, 90% dưới ${int(out.ringGap.p90)} giây.`];
  }

  // Số CID hoạt động theo nhà mạng từng ngày.
  const part = new Map(), telcos = new Map();
  list.forEach(r=>{ const cid = String(r.caller_id_number||'').trim(); if(!cid || !r.date) return;
    const tel = String(r.telco||'Unknown'); const key = r.date+'|'+tel;
    (part.get(key) || part.set(key, new Set()).get(key)).add(cid); telcos.set(tel, (telcos.get(tel)||0)+1); });
  if(part.size){
    const tels = Array.from(telcos.keys()).sort((a,b)=>telcos.get(b)-telcos.get(a));
    const days = Array.from(new Set(Array.from(part.keys()).map(k=>k.split('|')[0]))).sort();
    out.participation = {telcos:tels, rows:days.map(d=>({date:d, counts:Object.fromEntries(tels.map(t=>[t, (part.get(d+'|'+t)||new Set()).size]))}))};
    const tot = out.participation.rows.map(r=>tels.reduce((s,t)=>s+r.counts[t],0));
    const mx = Math.max(...tot), mn = Math.min(...tot);
    notes.participation = [`Số CID gọi ra mỗi ngày (cộng các nhà mạng) từ ${int(mn)} đến ${int(mx)}.`];
  }
  return Object.assign(out, {notes, actionItems:actions});
}

/**
 * Phân tích khóa số từ lịch sử Block/Reactive (tab Vòng đời CID) cho báo cáo.
 * input: {timeline, events, rows (CDR đầy đủ hoặc null nếu bị cắt mẫu), currentPaused, cidIndex, accountNames, billing, windowStart, windowEnd, audience}
 * Bám các kết luận đã kiểm định trong docs/cid-lifecycle-analysis.md: không suy "ngưỡng tải an toàn", không chấm điểm rủi ro gộp account.
 */
function computeCidReportAnalysis(input){
  const i = input || {};
  const timeline = i.timeline;
  if(!timeline || !(timeline.intervals||[]).length) return null;
  const p = v => UIFormat.pct(v,1), int = v => UIFormat.int(v), h = min => min==null ? '—' : UIFormat.dec(min/60,1)+' giờ';
  const mttr = computeBlockMttr(timeline);
  const byTelco = mttr.byTelco.map(b=>({telco:b.telco, blocks:b.total, recovered:b.recovered, mttrH:b.kmMedianMin==null?null:+(b.kmMedianMin/60).toFixed(1), // trung vị KM: tính cả ca chưa mở lại; null = quá nửa chưa mở lại
   
    presumedDead:b.presumedDead, deadPct:b.total?+(100*b.presumedDead/b.total).toFixed(1):0}));
  const pressure = computeBlockPressure(i.events||[]);
  const ma = pressure.ma7.filter(v=>v!=null);
  const bursts = computeBlockBursts(i.events||[]);
  const reblock = computeCidReblockStats(timeline,[1,24]);
  const all = reblock.rows.find(r=>r.name==='Tất cả');
  const re24 = all && all.windows.find(w=>w.hour===24);
  const out = {
    mttr:{count:mttr.count, recovered:mttr.recovered, stillBlocked:i.currentPaused!=null?i.currentPaused:mttr.stillBlocked,
      presumedDead:mttr.presumedDead, atRiskNotDead:mttr.atRiskNotDead, p50H:mttr.kmMedianMin==null?null:+(mttr.kmMedianMin/60).toFixed(1),
      p90H:mttr.p90==null?null:+(mttr.p90/60).toFixed(1), recoveredAfterWarnPct:+mttr.recoveredAfterWarnPct.toFixed(1)},
    byTelco,
    pressure:{peak:pressure.peak, peakDay:pressure.peakDay, mean:+pressure.mean.toFixed(1), quietDays:pressure.quietDays,
      trendFrom:ma.length?+ma[0].toFixed(1):null, trendTo:ma.length?+ma[ma.length-1].toFixed(1):null},
    bursts:{count:bursts.bursts.length, largest:bursts.bursts.slice().sort((a,b)=>b.blocks-a.blocks)[0]||null},
    reblock24Pct: re24 && re24.ratePct!=null ? re24.ratePct : null,
    loss:null, worstGateways:[], worstAccounts:[], queue:[]
  };
  if(Array.isArray(i.rows) && i.rows.length){
    const leaks = computeRoutingLeaks(timeline, i.rows, {windowStart:i.windowStart, windowEnd:i.windowEnd});
    out.loss = computeDeadNumberLoss(timeline, i.rows, Object.assign({leaks}, i.billing?{billing:i.billing}:{}));
    out.leaks = {inClosedRate: leaks.inClosed.calls ? 100*leaks.inClosed.connected/leaks.inClosed.calls : null, inClosedCalls:leaks.inClosed.calls,
      outsideRate: leaks.outside.calls ? 100*leaks.outside.connected/leaks.outside.calls : null};
    const dims = name => computeCidDimensionComparison(timeline, i.rows, name, i.cidIndex, i.accountNames)
      .filter(g=>g.blocks>=5 && g.name!=='Unknown' && g.name!=='(chưa map)').slice(0,5);
    out.worstGateways = dims('gateway');
    out.worstAccounts = dims('account');
    out.queue = computeCidActionQueue(timeline, i.rows).filter(x=>x.priority!=='Thấp').slice(0,10);
  }
  // Suy luận
  const f = [], actions = [];
  f.push(`Lịch sử khóa: ${int(mttr.count)} lượt khóa, ${int(mttr.recovered)} đã mở lại; hiện ${int(out.mttr.stillBlocked)} CID đang bị khóa, ${int(mttr.presumedDead)} lượt quá 48h chưa mở lại (coi như nhà mạng đã khóa hẳn).`);
  if(mttr.p50!=null) f.push(`Thời gian hồi phục trung vị ${mttr.kmMedianMin==null?'chưa xác định (quá nửa số lượt khoá chưa mở lại)':h(mttr.kmMedianMin)}, P90 ca đã mở lại ${h(mttr.p90)}${mttr.p90!=null&&mttr.p50&&mttr.p90>mttr.p50*5?' — phân bố hai cực: hoặc mở lại nhanh hoặc gần như không bao giờ, nên ca đã quá 24h ít khả năng tự hồi phục':''}. ${mttr.recoveredAfterWarnPct>=5 ? `${p(mttr.recoveredAfterWarnPct)} ca đã quá 24h vẫn mở lại, vì vậy không nên chốt cứng mốc 24h.` : mttr.atRisk ? 'Hầu như không ca nào quá 24h còn mở lại — có thể coi CID khóa quá 24h là đã mất và thay ngay.' : 'Chưa có ca nào bị khóa quá 24h.'}`);
  // mttrH null = quá nửa số lượt chưa mở lại: đó là nhà mạng TỆ nhất, không phải tốt nhất (không được coi như 0).
  const slow = b=> b.mttrH==null ? Infinity : b.mttrH;
  const worstT = byTelco.filter(b=>b.blocks>=10).sort((a,b)=>slow(b)-slow(a));
  const bestT = worstT[worstT.length-1];
  if(worstT.length>=2 && bestT.mttrH && slow(worstT[0]) >= 2*bestT.mttrH){
    const worstText = worstT[0].mttrH==null ? 'quá nửa số lượt khoá chưa mở lại' : `hồi phục trung vị ${UIFormat.dec(worstT[0].mttrH,1)} giờ, gấp ${UIFormat.dec(worstT[0].mttrH/bestT.mttrH,1)} lần ${bestT.telco}`;
    f.push(`Nhà mạng ${worstT[0].telco} là điểm nghẽn: ${worstText}; ${int(worstT[0].presumedDead)} lượt chết.`);
    actions.push({priority:0, text:`Xử lý riêng nhà mạng ${worstT[0].telco}: hồi phục chậm nhất và nhiều số chết nhất — cân nhắc giảm tải/giãn tần suất trên ${worstT[0].telco}.`});
  }
  if(out.pressure.trendFrom!=null && out.pressure.trendTo!=null && Math.abs(out.pressure.trendTo-out.pressure.trendFrom)>=Math.max(2,out.pressure.trendFrom*0.3))
  {
    const up = out.pressure.trendTo > out.pressure.trendFrom;
    f.push(`Áp lực khóa (TB 7 ngày) ${up?'tăng':'giảm'} từ ${UIFormat.dec(out.pressure.trendFrom,1)} ${up?'lên':'xuống'} ${UIFormat.dec(out.pressure.trendTo,1)} lượt/ngày; đỉnh ${int(pressure.peak)} lượt ngày ${pressure.peakDay}.`);
    if(up) actions.push({priority:1, text:'Số lượt khóa mỗi ngày đang tăng: rà soát tần suất quay số và chính sách xoay CID.'});
  }
  if(out.bursts.count){
    const b = out.bursts.largest;
    f.push(`${int(out.bursts.count)} đợt khóa dồn dập (nhiều CID bị khóa trong vài phút); lớn nhất ${int(b.blocks)} lượt/${int(b.cids)} CID lúc ${b.startISO} — dạng sự cố hoặc chính sách nhà mạng, không phải hành vi từng số, cần xử lý ở cấp tuyến/nhà mạng.`);
    actions.push({priority:1, text:`Đối chiếu ${out.bursts.count} đợt khóa dồn dập với sự kiện nhà mạng/thay đổi cấu hình; xử lý ở cấp tuyến thay vì thay từng CID.`});
  }
  if(out.reblock24Pct!=null) f.push(`${p(out.reblock24Pct)} CID bị khóa lại trong vòng 24 giờ sau khi mở${out.reblock24Pct>=30?' — mở lại rồi quay tiếp ngay khiến số bị khóa lại, nên giảm tải sau khi mở':''}.`);
  if(out.reblock24Pct>=30) actions.push({priority:1, text:'Sau khi CID được mở lại, giảm tần suất quay trong 24 giờ đầu để tránh bị khóa lại.'});
  if(out.loss){
    const L = out.loss;
    if(L.wastedCalls){
      f.push(`${int(L.wastedCalls)} cuộc (${p(L.wastedCallPct)} lưu lượng) vẫn quay vào CID đã chết — 0% nghe máy; ước tính mất ${int(Math.round(L.lostConnections))} cuộc nghe máy và ${int(Math.round(L.lostMinutes))} phút gọi${L.money!=null?`, ~${int(L.money)} đ cước`:''} (theo tỷ lệ nền ${p(L.baseConnectRate)})${L.reliable?'':' — mẫu nền nhỏ, con số chỉ mang tính tham khảo'}.`);
      actions.push({priority:0, text:`Cho bộ quay số loại các CID đã khóa quá 48h: ${int(L.wastedCalls)} cuộc đang bị phí vào số chết.`});
    }else f.push('Không có cuộc gọi nào quay vào CID đã chết trong phạm vi lọc.');
    if(out.leaks && out.leaks.inClosedCalls>=30 && out.leaks.inClosedRate!=null && out.leaks.outsideRate!=null)
      f.push(`Cuộc gọi trong khoảng bị khóa nhưng sau đó đã mở lại có tỷ lệ nghe máy ${p(out.leaks.inClosedRate)} (nền ${p(out.leaks.outsideRate)}) — lượt khóa có mở lại gần như không chặn cuộc gọi, chỉ lượt khóa không mở lại mới làm mất cuộc nghe máy.`);
    // Bảng so sánh Gateway/tài khoản là báo cáo nội bộ: bỏ khi báo cáo gửi khách hàng.
    if(out.worstGateways.length && i.audience!=='customer') f.push(`Gateway có tỷ lệ khóa chưa mở lại cao nhất: ${out.worstGateways.slice(0,3).map(g=>`${g.name} (${p(g.stillBlockedPct)} của ${int(g.blocks)} lượt)`).join(', ')}.`);
    if(out.worstAccounts.length && i.audience!=='customer') f.push(`Tài khoản có tỷ lệ khóa chưa mở lại cao nhất: ${out.worstAccounts.slice(0,3).map(g=>`${g.name} (${p(g.stillBlockedPct)} của ${int(g.blocks)} lượt)`).join(', ')}.`);
    const urgent = out.queue.filter(x=>x.priority==='Khẩn cấp');
    if(urgent.length){
      f.push(`${int(urgent.length)} CID ở mức khẩn cấp (đã chết hoặc vẫn bị quay nhiều sau khi khóa).`);
      actions.push({priority:0, text:`Xử lý ngay ${urgent.length} CID khẩn cấp trong danh sách CID cần xử lý.`});
    }
  }else f.push('Dữ liệu cuộc gọi trên màn hình đang bị cắt mẫu hoặc chưa có, nên chưa tính thiệt hại do gọi vào số đã chết và danh sách CID cần xử lý — hãy thu hẹp bộ lọc.');
  out.findings = f;
  out.actions = actions;
  return out;
}

function aggByPrefix(rows){
  return __getAgg(rows, 'aggByPrefix', ()=>{ 
	const out={}; 
	rows.forEach(r=>{ 
		const p=r.prefix||'Other'; 
			if (p === 'Other') return; // bỏ trường hợp Other khỏi kết quả
		out[p]=out[p]||{Fail:0,CID_Blocked:0,'Non-System Failure':0,'No Answer':0,Cancelled:0,Connected:0,total:0,connectedBillsec:0};
		out[p][r.connType]=(out[p][r.connType]||0)+1; out[p].total++;
		if (r.connType === 'Connected') out[p].connectedBillsec += Number(r.billsec || 0);
		}); 
	return out; 
	
  });
}

function minutesPerDay(rows){
  return __getAgg(rows, 'minutesPerDay', ()=>{
    const map={}, byDirection={
      Outbound:{key:'Outbound',name:'Gọi ra',seconds:{}},
      Inbound:{key:'Inbound',name:'Gọi vào',seconds:{}},
      Unknown:{key:'Unknown',name:'Chưa xác định',seconds:{}}
    };
    rows.forEach(r=>{
      const d=r.date||'Unknown', seconds=Number(r.billsec||0);
      const direction=byDirection[normalizeCallDirection(r)];
      map[d]=(map[d]||0)+seconds;
      direction.seconds[d]=(direction.seconds[d]||0)+seconds;
    });
    const dates=Object.keys(map).sort();
    const series=Object.values(byDirection)
      .map(item=>({key:item.key,name:item.name,minutes:dates.map(d=>(item.seconds[d]||0)/60)}))
      .filter(item=>item.minutes.some(Boolean));
    return {dates,minutes:dates.map(d=>+(map[d]/60).toFixed(2)),series};
  });
}

// ---------- buildCube: dựng dữ liệu tổng hợp gọn cho dashboard ----------
// Milestone 1c: mới phủ phần 'overview' + renderCommon. Các tab khác bổ sung sau.
// params: {startDate,endDate,account,startTime,endTime} (account: 'all' | mảng id)
/**
 * Tổng hợp cho các card trước đây vẽ từ mẫu dòng ở luồng chính (tối đa MAIN_ROW_CAP dòng),
 * nay tính trên toàn bộ dòng đã lọc trong cube (docs/jev-score-plan.md giai đoạn 5).
 * Bản Rust: rust/analytics-proto/src/cube/dist.rs — sửa một bên phải sửa bên kia.
 *  - direction: số cuộc theo chiều gọi (normalizeCallDirection).
 *  - byDay [ngày, tổng, nghe máy, không nghe]; byHour ['ngày HH', …]: tỷ lệ nghe máy theo thời gian.
 *  - billsecHist[s] = số cuộc có thời lượng tính cước s giây (1..CALL_DIST_MAX_SEC), billsecOver = phần lớn hơn.
 *  - funnel: tổng, có tính cước (isConnectedStrict), tính cước ≥ 30 giây.
 *  - shortCalls: cuộc nghe máy dưới từng ngưỡng, tổng và theo tài khoản [acc, nghe máy, <5, <10, <15, <20, <30].
 *  - answerDelay: phân vị 50/90/95 của (tổng thời lượng − tính cước) theo nhà mạng, cuộc nghe máy.
 *  - errorCombos [nguyên nhân, nhà mạng, đầu số, nhóm, số cuộc] cho nhóm Lỗi / CID bị khóa / Lỗi ngoài hệ thống.
 *  - failCauses: mỗi nguyên nhân của nhóm Lỗi: số cuộc, có thuộc Fail_Hangup_cause, số tài khoản và số đích riêng.
 */
const CALL_DIST_MAX_SEC = 600;
const CALL_DIST_SHORT = [5, 10, 15, 20, 30];
const CALL_DIST_COMPLETED_SEC = 30;
const CALL_DIST_ERROR_TYPES = new Set(['Fail', 'CID_Blocked', 'Non-System Failure']);
function __pctSorted(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}
function computeCallDistributions(rows) {
  const direction = { Inbound: 0, Outbound: 0, Unknown: 0 };
  const byDay = new Map(), byHour = new Map();
  const billsecHist = new Array(CALL_DIST_MAX_SEC + 1).fill(0);
  let billsecOver = 0;
  const funnel = { total: 0, connected: 0, completed: 0, completedSec: CALL_DIST_COMPLETED_SEC };
  const shortAll = CALL_DIST_SHORT.map(() => 0);
  let shortConnected = 0;
  const shortByAcc = new Map(), delays = new Map(), combos = new Map(), fail = new Map();
  let failTotal = 0;
  const bump = (map, key, conn) => {
    let v = map.get(key);
    if (!v) map.set(key, v = [key, 0, 0, 0]);
    v[1]++;
    if (conn === 'Connected') v[2]++; else if (conn === 'No Answer') v[3]++;
  };
  for (const r of rows || []) {
    const conn = r.connType;
    direction[normalizeCallDirection(r)]++;
    if (/^\d{4}-\d{2}-\d{2}$/.test(r.date)) {
      bump(byDay, r.date, conn);
      const h = parseInt(r.hour, 10);
      if (h >= 0 && h <= 23) bump(byHour, r.date + ' ' + String(h).padStart(2, '0'), conn);
    }
    const billsec = Number(r.billsec || 0);
    funnel.total++;
    if (billsec > 0) {
      funnel.connected++;
      if (billsec >= CALL_DIST_COMPLETED_SEC) funnel.completed++;
      if (billsec > CALL_DIST_MAX_SEC) billsecOver++; else billsecHist[Math.ceil(billsec)]++;
    }
    if (conn === 'Connected') {
      const acc = String(r.account_id || 'Unknown');
      let a = shortByAcc.get(acc);
      if (!a) shortByAcc.set(acc, a = [acc, 0, ...CALL_DIST_SHORT.map(() => 0)]);
      a[1]++; shortConnected++;
      CALL_DIST_SHORT.forEach((t, k) => { if (billsec < t) { a[k + 2]++; shortAll[k]++; } });
      const delay = Number(r.duration || 0) - billsec;
      if (delay >= 0) {
        const tel = String(r.telco || 'Unknown');
        let d = delays.get(tel);
        if (!d) delays.set(tel, d = []);
        d.push(delay);
      }
    }
    if (CALL_DIST_ERROR_TYPES.has(conn)) {
      const cause = String(r.hangup_cause || '').trim().toUpperCase() || 'UNKNOWN';
      const telco = String(r.telco || 'Unknown'), prefix = String(r.prefix || 'Other');
      const k = cause + '\u0000' + telco + '\u0000' + prefix + '\u0000' + conn;
      let c = combos.get(k);
      if (!c) combos.set(k, c = [cause, telco, prefix, conn, 0]);
      c[4]++;
    }
    if (conn === 'Fail') {
      failTotal++;
      const cause = String(r.hangup_cause || '').trim().toUpperCase();
      let f = fail.get(cause);
      if (!f) fail.set(cause, f = { cause, network: Fail_Hangup_cause.has(cause), count: 0, accs: new Set(), dests: new Set() });
      f.count++;
      const acc = String(r.account_id || r.account_name || '').trim(); if (acc) f.accs.add(acc);
      const dn = String(r.destination_number || '').trim(); if (dn) f.dests.add(dn);
    }
  }
  const sortedRows = map => Array.from(map.values()).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const answerDelay = Array.from(delays.keys()).sort().map(tel => {
    const s = delays.get(tel).sort((a, b) => a - b);
    return { tel, n: s.length, p50: __pctSorted(s, 0.5), p90: __pctSorted(s, 0.9), p95: __pctSorted(s, 0.95) };
  });
  return {
    direction,
    byDay: sortedRows(byDay),
    byHour: sortedRows(byHour),
    billsecHist, billsecOver, funnel,
    shortCalls: { thresholds: CALL_DIST_SHORT.slice(), connected: shortConnected, all: shortAll, byAccount: Array.from(shortByAcc.values()) },
    answerDelay,
    errorCombos: Array.from(combos.values()),
    failCauses: {
      total: failTotal,
      causes: Array.from(fail.values()).map(f => ({ cause: f.cause, network: f.network, count: f.count, accounts: f.accs.size, destinations: f.dests.size }))
    }
  };
}

function buildCube(enrichedRows, params, aggregates = {}) {
  params = params || {};
  // A report refresh only needs the common KPIs plus the tab the user can see.
  // Keep the historical all-in-one behaviour when `sections` is absent so
  // exports/tests and older clients remain compatible.
  const requestedSections = Array.isArray(params.sections)
    ? new Set(params.sections.map(value => String(value || '').toLowerCase()))
    : null;
  const wants = section => !requestedSections || requestedSections.has(section);
  // Keep one filtered array so tabs can share aggregates without retaining old scopes.
  const filterKey = JSON.stringify([
    params.startDate, params.endDate, params.account || 'all',
    params.startTime, params.endTime
  ]);
  const filtered = __getAgg(enrichedRows, 'cubeFilter', () => ({}));
  if (filtered.key !== filterKey) {
    filtered.rows = filterData(
      enrichedRows, params.startDate, params.endDate,
      params.account || 'all', params.startTime, params.endTime
    );
    filtered.key = filterKey;
  }
  const rows = filtered.rows;
  let dateMin = null, dateMax = null;
  const accounts = new Set();
  for (const row of rows) {
    const date = row.date;
    if (date && date !== 'Unknown') {
      if (dateMin === null || date < dateMin) dateMin = date;
      if (dateMax === null || date > dateMax) dateMax = date;
    }
    accounts.add(String(row.account_id || 'Unknown'));
  }
  const ccuScope = params.ccuScope === 'occupied' ? 'occupied' : 'answered';
  const filterSpanSec = filterWindowSec(params);
  const retry = params.retry || {};
  const shared = __getAgg(rows, 'cubeShared', () => ({}));
  if (wants('time') || wants('advanced')) {
    if (!shared.callbackStats) shared.callbackStats = computeCallbackStats(rows);
    const retryKey = JSON.stringify([retry.windowMinutes || 5, retry.scope || 'account']);
    if (shared.retryKey !== retryKey) {
      shared.retryPattern = computeRetryPattern(rows, retry.windowMinutes || 5, retry.scope || 'account');
      shared.retryKey = retryKey;
    }
  }
  const overview = aggregateOverview(rows);
  const result = {
    meta: {
      rows: rows.length,
      accounts: accounts.size,
      dateMin,
      dateMax,
      ccuScope,
      filterSpanSec
    },
    // --- Tổng quan / renderCommon ---
    overview,
    billing: null
  };
  // --- Chung / Tổng quan ---
  if (wants('common') || wants('overview')) {
    const columnHealth = computeRequiredColumnHealth(rows);
    const dailyPrefixStats = computeDailyPrefixStats(rows);
    Object.assign(result, {
      columnHealth,
      timeAnomaly: computeTimeAnomalyMetrics(rows),
      operationalAlerts: computeOperationalAlerts(rows, {
        overview, columnHealth, dailyPrefixStats,
        destinationQuality: overview.destinationQuality
      }),
      accountKPIs: computeAccountKPIs(rows),
      topDest: computeTopDest(rows),
      minutesPerDay: aggregates.minutesPerDay || minutesPerDay(rows),
      dailyPrefixStats
    });
  }
  // Phân bố dùng chung cho Tổng quan / Chất lượng / Vận hành (trước đây tính trên mẫu ở luồng chính).
  if (wants('common') || wants('overview') || wants('quality') || wants('time')) result.callDist = computeCallDistributions(rows);
  // --- Chất lượng ---
  if (wants('quality')) Object.assign(result, {
    byPrefix: aggByPrefix(rows),
    destTelcoShare: aggDestTelcoShare(rows),
    destTelcoDaily: aggDestTelcoDaily(rows),
    telcoConnBreakdown: aggTelcoConnBreakdown(rows),
    dailyPrefixStats: result.dailyPrefixStats || computeDailyPrefixStats(rows)
  });
  // --- Thời gian ---
  if (wants('time')) {
    Object.assign(result, {
      minutesPerDay: result.minutesPerDay || aggregates.minutesPerDay || minutesPerDay(rows),
      timeHeatmap: computeTimeHeatmap(rows),
      goldenHours: computeGoldenHours(rows),
      answerRateByAccountPerDay: computeAnswerRateByAccountPerDay(rows),
      callbackStats: shared.callbackStats,
      attemptStats: shared.attemptStats || (shared.attemptStats = computeAttemptStats(rows)),
      hangupDuration: computeHangupDuration(rows),
      retryPattern: shared.retryPattern
    });
    result.concurrency = (() => {
      const { all, ...byTelco } = __computeConcurrency(rows, getTelco, ccuScope, true);
      return {
        all,
        byTelco,
        ccuByTelco: computeCcuByTelco(rows, { scope: ccuScope, filterSpanSec, byTelco })
      };
    })();
  }
  // --- Nâng cao ---
  if (wants('advanced')) Object.assign(result, {
    agentPerf: computeAgentPerf(rows),
    gatewayByAccount: computeGatewayByAccount(rows),
    gatewayFail: computeGatewayFail(rows),
    gatewayMinutes: computeGatewayMinutes(rows),
    gatewayHangupCause: computeGatewayHangupCause(rows),
    gatewayFailTimeline: computeGatewayFailTimeline(rows, 15),
    gatewayBlockReconcile: computeGatewayBlockReconcile(rows),
    callbackStats: shared.callbackStats,
    retryPattern: shared.retryPattern
  });
  if(wants('time') || (requestedSections && requestedSections.has('report'))) result.cidErrorCells = computeCidErrorCells(rows);
  if(requestedSections && requestedSections.has('cid')) result.cidDailyCalls = computeCidDailyCalls(rows);
  // --- Báo cáo vận hành: chỉ khi được yêu cầu rõ (không tính trong cube mặc định) ---
  if (requestedSections && requestedSections.has('report')) result.report = computeOperationalReport(rows);
  // --- Cước phí (chỉ khi có cấu hình billing) ---
  if (params.billing && wants('billing')) result.billing = computeBilling(rows, params.billing);
  return result;
}

/* ==========================================================================
   [SECTION] SLIM CUBE — bản cube gửi từ worker sang luồng chính.

   buildCube giữ đầy đủ (test/LLM/fallback dùng), nhưng vài nhánh có 1 phần tử
   cho MỖI số đích hoặc MỖI mốc thời gian: 1 triệu cuộc -> ~158 MB phải
   structured-clone sang UI trong khi UI chỉ vẽ top-N / ~2000 điểm. Các hàm
   dưới đây giữ ĐÚNG phần UI dùng, nên bảng/biểu đồ ra kết quả như cũ.
   ========================================================================== */
const SLIM_TOP_KEEP = 500;          // UI vẽ top 10 (topDest) / top 30 (callback)
const SLIM_TOP_DEST_MIN_CALLS = 5;  // = minCallsForFail của renderTopDestTable
const SLIM_CONCURRENCY_POINTS = 1800;   // = downsampleSeriesMax(…, 1800) của plotConcurrentCalls

/**
 * Chỉ số của n phần tử có key LỚN nhất, bằng nhau thì dòng trước đứng trước —
 * đúng kết quả của sort ổn định `(a,b)=>key(b)-key(a)` rồi slice(0,n) mà
 * renderTopDestTable/renderCallbackTopTable làm, nhưng không sort cả triệu
 * phần tử: tìm ngưỡng bằng sort mảng số rồi chỉ sort nhóm ứng viên.
 */
function __stableTopIdx(arr, key, n, keep) {
  const vals = [];
  for (let i = 0; i < arr.length; i++) if (!keep || keep(arr[i])) vals.push(key(arr[i]));
  if (!vals.length || n <= 0) return [];
  const sorted = Float64Array.from(vals).sort();
  const t = sorted[Math.max(0, sorted.length - n)];
  const above = [], at = [];
  for (let i = 0; i < arr.length; i++) {
    if (keep && !keep(arr[i])) continue;
    const k = key(arr[i]);
    if (k > t) above.push(i); else if (k === t) at.push(i);
  }
  const idx = above.concat(at.slice(0, Math.max(0, n - above.length)));
  idx.sort((a, b) => key(arr[b]) - key(arr[a]) || a - b);
  return idx.slice(0, n);
}

function slimTopDest(arr) {
  if (!Array.isArray(arr) || arr.length <= SLIM_TOP_KEEP * 2) return arr;
  const keep = new Set(__stableTopIdx(arr, x => x.total, SLIM_TOP_KEEP));
  // Như renderTopDestTable: chỉ số có >= minCallsForFail cuộc, xếp theo failPct.
  __stableTopIdx(arr, x => x.failPct, SLIM_TOP_KEEP, x => x.total >= SLIM_TOP_DEST_MIN_CALLS)
    .forEach(i => keep.add(i));
  // Giữ thứ tự gốc của mảng đầy đủ.
  return arr.filter((_, i) => keep.has(i));
}

/**
 * callbackStats (mảng mỗi số đích 1 dòng) -> {slim, total, top, firstAttemptHist}.
 * `top` = SLIM_TOP_KEEP số gọi nhiều nhất (đã sắp theo tot giảm dần, ổn định);
 * `firstAttemptHist` = [[số lần gọi tới khi nối, số đích], ...] cho histogram.
 * Gọi lại trên bản đã slim thì trả nguyên (UI gọi cả cho kết quả fallback).
 */
function slimCallbackStats(stats) {
  if (!Array.isArray(stats)) return stats || { slim: true, total: 0, top: [], firstAttemptHist: [] };
  const hist = new Map();
  for (const s of stats) {
    if (s.firstConnectAttempt == null) continue;
    hist.set(s.firstConnectAttempt, (hist.get(s.firstConnectAttempt) || 0) + 1);
  }
  return {
    slim: true,
    total: stats.length,
    top: __stableTopIdx(stats, x => x.tot, SLIM_TOP_KEEP).map(i => stats[i]),
    firstAttemptHist: Array.from(hist.entries()).sort((a, b) => a[0] - b[0])
  };
}

/**
 * Rút chuỗi đồng thời về ~maxPoints mốc: mỗi nhóm giữ mốc có TỔNG cao nhất
 * (như downsampleSeriesMax UI vẫn làm), và lấy giá trị từng nhà mạng tại CÙNG
 * mốc đó để vùng xếp chồng vẫn khớp tổng. peaks/systemPeak... giữ nguyên.
 */
function slimConcurrency(c, maxPoints) {
  maxPoints = maxPoints || SLIM_CONCURRENCY_POINTS;
  if (!c || !Array.isArray(c.times) || c.times.length <= maxPoints) return c;
  const n = c.times.length;
  const step = Math.ceil(n / maxPoints);
  const idx = [];
  for (let i = 0; i < n; i += step) {
    const end = Math.min(n, i + step);
    let best = i;
    for (let j = i; j < end; j++) if (c.totalY[j] > c.totalY[best]) best = j;
    idx.push(best);
  }
  const series = Object.create(null);
  for (const k of (c.keys || [])) {
    const y = (c.series[k] && c.series[k].y) || [];
    series[k] = { y: idx.map(i => y[i]) };
  }
  return Object.assign({}, c, {
    times: idx.map(i => c.times[i]),
    xISO: idx.map(i => c.xISO[i]),
    totalY: idx.map(i => c.totalY[i]),
    series,
    fullPoints: n
  });
}

// UI chỉ đọc retryPattern.events qua retryAggregate theo các chiều này, nên cube
// gửi đi mang bảng gộp sẵn thay cho từng event (2 triệu dòng: 145k event = 43 MB).
const RETRY_EVENT_DIMENSIONS = {
  delayBucket: event => event.delayBucket,
  attempt: event => event.attempt >= 3 ? 'Lần 3+' : `Lần ${event.attempt}`,
  date: event => event.date,
  telco: event => event.telco,
  prefix: event => event.prefix,
  hour: event => event.hour
};
function slimRetryPattern(pattern) {
  if (!pattern || !Array.isArray(pattern.events)) return pattern;
  const { events, ...rest } = pattern;
  const eventAgg = {};
  for (const dimension in RETRY_EVENT_DIMENSIONS) {
    eventAgg[dimension] = retryAggregate(events, RETRY_EVENT_DIMENSIONS[dimension]);
  }
  return Object.assign(rest, {
    eventAgg,
    repeatedRetries: events.filter(event => event.attempt >= 2).length
  });
}
// Bản sao mới mỗi lần: nơi gọi được phép sort mà không đổi thứ tự của cube.
function retryEventRows(pattern, dimension) {
  if (pattern && pattern.eventAgg) return (pattern.eventAgg[dimension] || []).slice();
  return retryAggregate((pattern && pattern.events) || [], RETRY_EVENT_DIMENSIONS[dimension]);
}
function retryRepeatedCount(pattern) {
  if (pattern && typeof pattern.repeatedRetries === 'number') return pattern.repeatedRetries;
  return ((pattern && pattern.events) || []).filter(event => event.attempt >= 2).length;
}

function slimCubeForTransfer(cube) {
  if (!cube) return cube;
  const out = Object.assign({}, cube);
  out.topDest = slimTopDest(cube.topDest);
  out.callbackStats = slimCallbackStats(cube.callbackStats);
  if (cube.retryPattern) out.retryPattern = slimRetryPattern(cube.retryPattern);
  if (cube.concurrency) {
    out.concurrency = Object.assign({}, cube.concurrency, {
      all: slimConcurrency(cube.concurrency.all),
      byTelco: slimConcurrency(cube.concurrency.byTelco)
    });
  }
  return out;
}

// Cube dung cho render UI co the lon (topDest/retryPattern.events co the hang
// nghin dong - moi CID/moi retry event 1 dong). buildLlmContext() cat xuong
// JSON du nho de gui LLM: chi giu cac truong lien quan toi dung 1 tab, cat
// top-N cho mang lon theo tong so giam dan. KHONG gui CDR tho - chi goi ham
// nay tren cube da tong hop (dung nguyen tac skill telecom-cid-risk-optimizer
// muc 1.1: code tinh, LLM chi doc).
const LLM_CONTEXT_TAB_FIELDS = {
  overview: ['meta', 'overview', 'byPrefix', 'minutesPerDay'],
  quality: ['meta', 'overview', 'byPrefix', 'destTelcoShare', 'telcoConnBreakdown', 'dailyPrefixStats', 'topDest'],
  time: ['meta', 'overview', 'timeHeatmap', 'goldenHours', 'answerRateByAccountPerDay', 'concurrency', 'retryPattern', 'attemptStats'],
  advanced: ['meta', 'overview', 'accountKPIs', 'agentPerf', 'gatewayByAccount', 'gatewayFail', 'gatewayMinutes', 'gatewayHangupCause', 'gatewayBlockReconcile', 'columnHealth', 'timeAnomaly'],
  cid: ['meta', 'overview'],
  billing: ['meta', 'overview', 'billing']
};
const LLM_CONTEXT_TOP_N = 20;
// Trần kích thước JSON ngữ cảnh (~125K token). Vượt trần thì bỏ dần các miền
// lớn nhất — tránh lỗi "input token count exceeds" của model (vd Gemini 1M).
const LLM_CONTEXT_MAX_CHARS = 400000;
const LLM_CONTEXT_MAX_KEYS = 200;
const LLM_CONTEXT_MAX_DEPTH = 8;

// Chuỗi đồng thời có 1 điểm cho MỖI mốc bắt đầu/kết thúc cuộc gọi (155K cuộc
// → ~35K điểm × mỗi nhà mạng ≈ 3.5MB JSON). Gửi LLM bản rút gọn: đỉnh theo
// giờ-trong-ngày + dòng thời gian đỉnh theo giờ (hoặc theo ngày nếu dài).
function llmSummarizeConcurrency(c) {
  if (!c || !Array.isArray(c.times) || !Array.isArray(c.totalY)) return c;
  const keys = Array.isArray(c.keys) ? c.keys : [];
  const series = c.series || {};
  const byHour = new Map();
  const byHourOfDay = Array.from({ length: 24 }, (_, h) => ({ hour: h, peak: 0 }));
  for (let i = 0; i < c.times.length; i++) {
    const iso = String((c.xISO && c.xISO[i]) || localISODateTime(c.times[i]) || '');
    const tot = c.totalY[i] || 0;
    const hod = Number(iso.slice(11, 13));
    if (hod >= 0 && hod < 24 && tot > byHourOfDay[hod].peak) byHourOfDay[hod].peak = tot;
    const slot = iso.slice(0, 13);
    let point = byHour.get(slot);
    if (!point) { point = { t: slot + ':00', peak: 0, byKey: {} }; byHour.set(slot, point); }
    if (tot > point.peak) point.peak = tot;
    if (keys.length > 1) {
      for (const k of keys) {
        const v = (series[k] && series[k].y && series[k].y[i]) || 0;
        if (v > (point.byKey[k] || 0)) point.byKey[k] = v;
      }
    }
  }
  let points = Array.from(byHour.values());
  let granularity = 'hour';
  if (points.length > 48) {  // > 2 ngày: gộp theo ngày (mảng > 50 phần tử sẽ bị cắt)
    const byDay = new Map();
    for (const p of points) {
      const day = p.t.slice(0, 10);
      let d = byDay.get(day);
      if (!d) { d = { t: day, peak: 0, byKey: {} }; byDay.set(day, d); }
      if (p.peak > d.peak) d.peak = p.peak;
      for (const k in p.byKey) if (p.byKey[k] > (d.byKey[k] || 0)) d.byKey[k] = p.byKey[k];
    }
    points = Array.from(byDay.values());
    granularity = 'day';
  }
  points.forEach(p => { if (!Object.keys(p.byKey).length) delete p.byKey; });
  const peakAtISO = {};
  for (const k in (c.peakAt || {})) peakAtISO[k] = c.peakAt[k] == null ? null : localISODateTime(c.peakAt[k]);
  return {
    keys, peaks: c.peaks, peakAtISO,
    systemPeak: c.systemPeak,
    systemPeakAtISO: c.systemPeakAt == null ? null : localISODateTime(c.systemPeakAt),
    atSystemPeak: c.atSystemPeak, erlangSec: c.erlangSec, totalErlangSec: c.totalErlangSec,
    observedSpanSec: c.observedSpanSec, calls: c.calls, scope: c.scope,
    peakByHourOfDay: byHourOfDay,
    peakTimeline: { granularity, points: points.slice(-50), totalPoints: points.length },
    _note: `Đã rút gọn từ ${c.times.length} mốc thay đổi thành đỉnh theo ${granularity === 'day' ? 'ngày' : 'giờ'}` +
      (points.length > 50 ? ` (chỉ giữ 50 ${granularity === 'day' ? 'ngày' : 'giờ'} gần nhất).` : '.')
  };
}

// Cắt đệ quy các mảng/đối tượng lồng nhau quá lớn mà llmTrimCubeField không
// nhìn thấy (mảng số dài → thống kê min/max/avg; mảng object → 50 phần tử đầu).
function llmCompactValue(value, depth) {
  if (value == null || typeof value !== 'object') {
    return (typeof value === 'string' && value.length > 2000) ? value.slice(0, 2000) + '…' : value;
  }
  if (depth > LLM_CONTEXT_MAX_DEPTH) return '[đã lược bớt: lồng quá sâu]';
  if (Array.isArray(value)) {
    if (value.length > 50 && value.every(v => typeof v === 'number' || v == null)) {
      const nums = value.filter(v => typeof v === 'number' && isFinite(v));
      let min = Infinity, max = -Infinity, sum = 0;
      for (const v of nums) { if (v < min) min = v; if (v > max) max = v; sum += v; }
      return { _numericSeries: value.length, min: nums.length ? min : null, max: nums.length ? max : null,
               avg: nums.length ? +(sum / nums.length).toFixed(3) : null };
    }
    return value.slice(0, 50).map(v => llmCompactValue(v, depth + 1));
  }
  const keys = Object.keys(value);
  const out = {};
  keys.slice(0, LLM_CONTEXT_MAX_KEYS).forEach(k => { out[k] = llmCompactValue(value[k], depth + 1); });
  if (keys.length > LLM_CONTEXT_MAX_KEYS) out._omittedKeys = keys.length - LLM_CONTEXT_MAX_KEYS;
  return out;
}

function llmTrimCubeField(key, value) {
  if (key === 'concurrency' && value && typeof value === 'object') {
    const out = {};
    for (const k in value) out[k] = llmSummarizeConcurrency(value[k]);
    return out;
  }
  if (key === 'topDest' && Array.isArray(value)) {
    return value.slice()
      .sort((a, b) => (b.total || 0) - (a.total || 0))
      .slice(0, LLM_CONTEXT_TOP_N);
  }
  if (key === 'retryPattern' && value && Array.isArray(value.events)) {
    return Object.assign({}, value, {
      events: value.events.slice(0, LLM_CONTEXT_TOP_N),
      eventsTotalCount: value.events.length
    });
  }
  if (key === 'attemptStats' && value && typeof value === 'object') {
    // Bỏ byHour (mỗi ngày 24 dòng); byDay giữ 50 ngày gần nhất; byCaller đã sắp theo số cuộc.
    const { byHour, ...rest } = value;
    return Object.assign(rest, {
      byDay: (value.byDay || []).slice(-50),
      byCaller: (value.byCaller || []).slice(0, LLM_CONTEXT_TOP_N)
    });
  }
  if (Array.isArray(value) && value.length > 50) {
    return value.slice(0, 50);
  }
  return value;
}

const LLM_SENSITIVE_KEYS = new Set([
  'ani', 'caller', 'callerid', 'calleridnumber', 'cid', 'destination',
  'destinationnumber', 'dn', 'phonenumber'
]);
function llmRedactIdentifiers(value) {
  if (Array.isArray(value)) return value.map(llmRedactIdentifiers);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    out[key] = LLM_SENSITIVE_KEYS.has(normalized) ? '[redacted]' : llmRedactIdentifiers(item);
  }
  return out;
}

function buildLlmContext(cube, tabKey, extra) {
  if (!cube) return null;
  // '__all__' exposes every analytical domain computed from the complete
  // filtered row set. It deliberately does not expose rows outside that set.
  const fields = tabKey === '__all__'
    ? Object.keys(cube)
    : (LLM_CONTEXT_TAB_FIELDS[tabKey] || Object.keys(cube));
  const out = {};
  const coverage = {};
  for (const key of fields) {
    if (!(key in cube) || cube[key] == null) continue;
    out[key] = llmRedactIdentifiers(
      llmCompactValue(llmTrimCubeField(key, cube[key]), 0)
    );
    if (Array.isArray(cube[key]) && cube[key].length > 50) {
      coverage[key] = { total: cube[key].length, included: out[key].length };
    }
  }
  if (extra && typeof extra === 'object') Object.assign(out, llmRedactIdentifiers(extra));
  // Chốt trần kích thước: bỏ miền lớn nhất (trừ meta/overview) tới khi vừa.
  const sizes = Object.keys(out)
    .filter(key => key !== 'meta' && key !== 'overview')
    .map(key => [key, (JSON.stringify(out[key]) || '').length])
    .sort((a, b) => b[1] - a[1]);
  let totalChars = (JSON.stringify(out) || '').length;
  const omitted = {};
  for (const [key, chars] of sizes) {
    if (totalChars <= LLM_CONTEXT_MAX_CHARS) break;
    out[key] = { _omitted: true, reason: 'Quá lớn để gửi kèm câu hỏi AI' };
    omitted[key] = chars;
    totalChars -= chars;
  }
  out._contextMode = tabKey === '__all__' ? 'all-filtered-database-domains' : `tab:${tabKey}`;
  out._availableDomains = fields.filter(key => key in cube && cube[key] != null);
  if (Object.keys(coverage).length) out._arrayCoverage = coverage;
  if (Object.keys(omitted).length) out._omittedDomains = omitted;
  return out;
}


// ---------- Cum tong hop cac tab (Milestone 1c-ii-A) ----------
function computeRetryPattern(rows,windowMinutes=5,scope='account'){
  const windowMs=windowMinutes*60*1000;
  const grouped=new Map();
  let eligibleFailures=0;
  (rows||[]).forEach(row=>{
    const destination=String(row.destination_number||row.out_number||'').trim();
    const ts=retryTimestamp(row);
    if(!destination || ts===null) return;
    const account=String(row.account_id||'Unknown');
    const call={
      ts,destination,account,
      accountName:String(row.account_name||account),
      outcome:String(row.connType||'Unknown'),
      telco:String(row.telco||'Unknown'),
      prefix:String(row.prefix||'Other')
    };
    const key=scope==='account' ? `${account}\u0000${destination}` : destination;
    if(!grouped.has(key)) grouped.set(key,[]);
    grouped.get(key).push(call);
    if(call.outcome==='Fail'||call.outcome==='CID_Blocked'||call.outcome==='No Answer'||call.outcome==='Cancelled') eligibleFailures++;
  });

  const events=[];
  grouped.forEach((calls,key)=>{
    calls.sort((a,b)=>a.ts-b.ts);
    let retryAttempt=0;
    let chainIndex=0;
    for(let i=1;i<calls.length;i++){
      const previous=calls[i-1],current=calls[i];
      const gapMs=current.ts-previous.ts;
      const qualifies=(previous.outcome==='Fail'||previous.outcome==='CID_Blocked'||previous.outcome==='No Answer'||previous.outcome==='Cancelled')
        && gapMs>0 && gapMs<=windowMs;
      if(!qualifies){ retryAttempt=0; continue; }
      if(retryAttempt===0) chainIndex++;
      retryAttempt++;
      const date=new Date(current.ts);
      events.push({
        account:current.account,accountName:current.accountName,destination:current.destination,
        outcome:current.outcome,connected:current.outcome==='Connected',
        ts:current.ts,
        delayMinutes:gapMs/60000,delayBucket:retryDelayBucket(gapMs/60000),
        attempt:retryAttempt,chain:`${key}\u0000${chainIndex}`,
        date:typeof localISODate==='function'?localISODate(date):date.toISOString().slice(0,10),
        hour:`${String(date.getHours()).padStart(2,'0')}:00`,
        telco:current.telco,prefix:current.prefix
      });
    }
  });

  const accountMap=new Map();
  events.forEach(event=>{
    if(!accountMap.has(event.account)) accountMap.set(event.account,{
      acc:event.account,name:event.accountName,retries:0,retryConnected:0,retry2Plus:0,
      destinations:new Set(),chains:new Set(),chainFinals:new Map()
    });
    const item=accountMap.get(event.account);
    item.retries++;
    if(event.connected) item.retryConnected++;
    if(event.attempt>=2) item.retry2Plus++;
    item.destinations.add(event.destination);
    item.chains.add(event.chain);
    item.chainFinals.set(event.chain,event.connected);
  });
  const accArr=Array.from(accountMap.values()).map(item=>({
    acc:item.acc,name:item.name,retries:item.retries,retryConnected:item.retryConnected,
    retryASR:item.retries?+(item.retryConnected*100/item.retries).toFixed(2):0,
    uniqueDestinations:item.destinations.size,chains:item.chains.size,
    successfulChains:Array.from(item.chainFinals.values()).filter(Boolean).length,
    chainASR:item.chains.size?+(Array.from(item.chainFinals.values()).filter(Boolean).length*100/item.chains.size).toFixed(2):0,
    retry2Plus:item.retry2Plus
  })).sort((a,b)=>b.retries-a.retries||b.retryASR-a.retryASR);

  const totalRetries=events.length;
  const retryConnected=events.filter(event=>event.connected).length;
  const chainFinals=new Map();
  events.forEach(event=>chainFinals.set(event.chain,event.connected));
  const successfulChains=Array.from(chainFinals.values()).filter(Boolean).length;
  return {
    totalRetries,retryConnected,
    retryASR:totalRetries?+(retryConnected*100/totalRetries).toFixed(2):0,
    retryRate:eligibleFailures?+(totalRetries*100/eligibleFailures).toFixed(2):0,
    eligibleFailures,
    uniqueDestinations:new Set(events.map(event=>event.destination)).size,
    chains:chainFinals.size,successfulChains,
    chainASR:chainFinals.size?+(successfulChains*100/chainFinals.size).toFixed(2):0,
    events,accArr
  };
}

function retryAggregate(events,keyFn){
  const map=new Map();
  events.forEach(event=>{
    const key=String(keyFn(event));
    if(!map.has(key)) map.set(key,{key,retries:0,connected:0});
    const item=map.get(key);
    item.retries++;
    if(event.connected) item.connected++;
  });
  return Array.from(map.values()).map(item=>({...item,asr:item.retries?+(item.connected*100/item.retries).toFixed(2):0}));
}

function computeAccountKPIs(rows){
  const map = {};
  (rows||[]).forEach(r=>{
    const acc = String(r.account_id||'Unknown');
    if(!map[acc]) map[acc] = {acc, label: (r.account_name && String(r.account_name).trim()) || (typeof accountNameMap!=='undefined' ? accountNameMap[acc] : acc) || acc,
                              total:0, connected:0, noans:0, fail:0, cidBlocked:0, minutes:0};
    const m = map[acc];
    m.total++;
    if(r.connType==='Connected') m.connected++;
    else if(r.connType==='No Answer') m.noans++;
    else if(r.connType==='Fail') m.fail++;
    else if(r.connType==='CID_Blocked') m.cidBlocked++;
    m.minutes += Number(r.billsec||0)/60;
  });
  const arr = Object.values(map).map(m=>{
    const asr = (m.connected + m.noans) === 0 ? 0 : (m.connected/(m.connected+m.noans)*100);
    const failPct = m.total===0 ? 0 : (m.fail/m.total*100);
    return {...m, asr, failPct, minutes:+m.minutes.toFixed(2)};
  });
  return arr;
}

function computeTopDest(rows){
  const map = {};
  (rows||[]).forEach(r=>{
    const dn = String(r.destination_number || r.out_number || '').trim();
    if(!dn) return;
    if(!map[dn]) map[dn] = {dn, total:0, connected:0, noans:0, fail:0, cidBlocked:0};
    const m = map[dn];
    m.total++;
    if(r.connType==='Connected') m.connected++;
    else if(r.connType==='No Answer') m.noans++;
    else if(r.connType==='Fail') m.fail++;
    else if(r.connType==='CID_Blocked') m.cidBlocked++;
  });
  const arr = Object.values(map).map(m=>{
    const failPct = m.total===0 ? 0 : (m.fail/m.total*100);
    // Literal cùng thứ tự khoá như {...m, failPct} nhưng không phải copy động.
    return {dn:m.dn, total:m.total, connected:m.connected, noans:m.noans, fail:m.fail, cidBlocked:m.cidBlocked, failPct:+failPct.toFixed(2)};
  });
  return arr;
}

// Đếm SỐ ĐÍCH riêng biệt theo nhà mạng (không phải số cuộc), bỏ số rỗng. Bản Rust: cube/basic.rs dest_telco_share.
function aggDestTelcoShare(rows){
  const map = {};
  rows.forEach(r=>{
    const dn = String(r.destination_number||'').trim(); if(!dn) return;
    const tel = String(r.telco||'Unknown');
    (map[tel] || (map[tel] = new Set())).add(dn);
  });
  const arr = Object.keys(map).map(t=> ({tel:t, count:map[t].size}));
  arr.sort((a,b)=> b.count - a.count);
  return {data:arr, total:arr.reduce((s,x)=> s+x.count, 0)};
}

// Số đích riêng biệt theo ngày × nhà mạng (tỷ trọng theo ngày), bỏ số rỗng. Bản Rust: cube/basic.rs dest_telco_daily.
function aggDestTelcoDaily(rows){
  const map = {};
  (rows||[]).forEach(r=>{
    const d = r.date; if(!d) return;
    const dn = String(r.destination_number||'').trim(); if(!dn) return;
    const tel = String(r.telco||'Unknown');
    const k = d+'|'+tel;
    (map[k] || (map[k] = {date:d, tel, set:new Set()})).set.add(dn);
  });
  return Object.values(map).map(x=> ({date:x.date, tel:x.tel, dests:x.set.size}));
}

function aggTelcoConnBreakdown(rows){
  const map = {}; // telco -> {Connected, 'No Answer', Fail, total}
  (rows||[]).forEach(r=>{
    const tel = String(r.telco||'Unknown');
    const ct = r.connType || 'Unknown';
    if(!map[tel]) map[tel] = {Connected:0, 'No Answer':0, Cancelled:0, Fail:0, CID_Blocked:0, 'Non-System Failure':0, Unknown:0, total:0};
    if(map[tel][ct] === undefined) map[tel][ct] = 0;
    map[tel][ct]++;
    map[tel].total++;
  });
  const arr = Object.keys(map).map(t=>{
    const d = map[t];
    const total = d.total || 0;
    const pct = (v)=> total>0 ? +(v/total*100).toFixed(2) : 0;
    return {
      tel: t,
      con: d.Connected||0, noans: d['No Answer']||0, canc: d.Cancelled||0, fail: d.Fail||0, cidBlocked: d.CID_Blocked||0,
      nonSystemFailure: d['Non-System Failure']||0, unk: d.Unknown||0, total,
      counts: d,
      conPct: pct(d.Connected||0), noansPct: pct(d['No Answer']||0), cancPct: pct(d.Cancelled||0),
      failPct: pct(d.Fail||0), cidBlockedPct: pct(d.CID_Blocked||0), nonSystemFailurePct: pct(d['Non-System Failure']||0), unkPct: pct(d.Unknown||0)
    };
  });
  arr.sort((a,b)=> b.conPct - a.conPct);
  return arr;
}

// Cả triệu dòng chỉ có vài chục ngày -> nhớ kết quả theo chuỗi ngày.
const __weekdayMemo = new Map();
function weekdayIndex(dateStr){
  const key = String(dateStr);
  if(__weekdayMemo.has(key)) return __weekdayMemo.get(key);
  const d=new Date(dateStr+'T00:00:00');
  const out = isNaN(d) ? null : d.getDay(); // 0=Sun..6=Sat
  if(__weekdayMemo.size > 10000) __weekdayMemo.clear();
  __weekdayMemo.set(key, out);
  return out;
}

function computeTimeHeatmap(rows){
  // 7 (Sun..Sat) x 24 hours
  const z = Array.from({length:7}, ()=> Array(24).fill(0));
  rows.forEach(r=>{
    const wd = weekdayIndex(r.date);
    const h = parseInt(r.hour||'0',10);
    if(wd!=null && h>=0 && h<=23) z[wd][h] += Number(isConnectedStrict(r) ? 1 : 0); // count connected attempts
  });
  return z;
}

function computeAnswerRateByAccountPerDay(rows){
  const map = {}; // {date:{acc:{con,no}}}
  // Dòng ĐẦU TIÊN của mỗi String(account_id) — thay cho rows.find() lặp lại cả
  // triệu dòng cho từng account khi lấy nhãn.
  const firstRowByAcc = new Map();
  rows.forEach(r=>{
    const idKey = String(r.account_id);
    if(!firstRowByAcc.has(idKey)) firstRowByAcc.set(idKey, r);
    const d = r.date;
    const acc = String(r.account_id||'Unknown');
    if(!map[d]) map[d] = {};
    if(!map[d][acc]) map[d][acc] = {con:0,no:0};
    if(r.connType==='Connected') map[d][acc].con++;
    if(r.connType==='No Answer') map[d][acc].no++;
  });
  const dates = Object.keys(map).sort();
  const accSet = new Set();
  dates.forEach(d=> Object.keys(map[d]).forEach(a=> accSet.add(a)));
  const accounts = Array.from(accSet);
  const series = accounts.map(acc=>{
    const y = dates.map(d=>{
      const obj = map[d][acc];
      if(!obj) return null;
      const tot = obj.con + obj.no;
      return tot===0 ? null : +(obj.con / tot * 100).toFixed(2);
    });
    // label
    const row = firstRowByAcc.get(acc);
    const label = (row && row.account_name && String(row.account_name).trim()) || acc;
    return {acc, name:String(label), x:dates, y};
  });
  return {series};
}

function computeGoldenHours(rows){
  const cells = Array.from({length:7}, ()=> Array.from({length:24}, ()=>({tot:0, con:0})));
  (rows||[]).forEach(r=>{
    const wd = weekdayIndex(r.date);
    const h = parseInt(r.hour||'0',10);
    if(wd==null || isNaN(h) || h<0 || h>23) return;
    cells[wd][h].tot += 1;
    if(isConnectedStrict(r)) cells[wd][h].con += 1;
  });
  const zRate = cells.map(row=> row.map(c=> c.tot? +(100*c.con/c.tot).toFixed(2) : null));
  const zTot  = cells.map(row=> row.map(c=> c.tot));
  const zCon  = cells.map(row=> row.map(c=> c.con));
  return {cells, zRate, zTot, zCon};
}

function computeDailyPrefixStats(rows){
  const out={}; // key: date|prefix
  (rows||[]).forEach(r=>{
    const d=r.date; const p=r.prefix||'Other';
    if(!d || !p || p==='Other') return;
    const k=d+'|'+p;
    if(!out[k]) out[k]={date:d,prefix:p,tot:0,con:0};
    out[k].tot+=1; if(isConnectedStrict(r)) out[k].con+=1;
  });
  return Object.values(out);
}

function computeAgentPerf(rows){
  return __getAgg(rows, 'computeAgentPerf', ()=>{
  const out={};
  (rows||[]).forEach(r=>{
    const id=String(r.account_id||'unknown');
    if(!out[id]) out[id]={id, tot:0, con:0, noans:0, canc:0, fail:0, cidBlocked:0, nonSystemFailure:0, unknown:0, billsec:0, conBillsec:0, conCnt:0, shortCalls:0};
    out[id].tot+=1;
    const ct = r.connType;
    if(ct==='Connected') out[id].con+=1;
    else if(ct==='No Answer') out[id].noans+=1;
    else if(ct==='Cancelled') out[id].canc+=1;
    else if(ct==='Fail') out[id].fail+=1;
    else if(ct==='CID_Blocked') out[id].cidBlocked+=1;
    else if(ct==='Non-System Failure') out[id].nonSystemFailure+=1;
    else out[id].unknown+=1;
    const bs=Number(r.billsec)||0;
    out[id].billsec += bs;
    if(ct==='Connected'){
      out[id].conBillsec += bs;
      out[id].conCnt += 1;
      if(bs < 10) out[id].shortCalls += 1;
    }
  });
  return Object.values(out).map(a=>{
    const rate = a.tot? a.con/a.tot : 0;
    const asr = (a.con+a.noans) ? a.con/(a.con+a.noans) : 0;
    const avgCon = a.conCnt? a.conBillsec/a.conCnt : 0;
    const shortRate = a.conCnt ? a.shortCalls/a.conCnt : 0;
    return {...a, rate, asr, minutes: a.billsec/60, avgCon, shortRate};
  });

  });
}

/**
 * So khớp một ô với biểu thức lọc kiểu Excel:
 *   - chữ: chứa chuỗi, không phân biệt hoa/thường
 *   - số (isNumeric): toán tử `>`,`>=`,`<`,`<=`,`=` hoặc khoảng `a-b`;
 *     không có toán tử thì so chuỗi trên giá trị (gõ `13` khớp `13.88`).
 * Dùng cho bộ lọc từng cột của bảng (vd Gateway theo account).
 */
function excelCellMatch(rawValue, expr, isNumeric){
  expr = String(expr == null ? '' : expr).trim();
  if(!expr) return true;
  if(isNumeric){
    const num = Number(rawValue);
    const op = expr.match(/^(>=|<=|>|<|=)\s*(-?\d[\d.]*)$/);
    if(op && Number.isFinite(num)){
      const t = Number(op[2]);
      if(op[1] === '>')  return num >  t;
      if(op[1] === '>=') return num >= t;
      if(op[1] === '<')  return num <  t;
      if(op[1] === '<=') return num <= t;
      return num === t;
    }
    const rng = expr.match(/^(-?\d[\d.]*)\s*-\s*(-?\d[\d.]*)$/);
    if(rng && Number.isFinite(num)){
      const lo = Number(rng[1]), hi = Number(rng[2]);
      return num >= Math.min(lo, hi) && num <= Math.max(lo, hi);
    }
  }
  return String(rawValue == null ? '' : rawValue).toLowerCase().indexOf(expr.toLowerCase()) !== -1;
}
/** row có qua tất cả bộ lọc cột không. filters = {col: expr}; numericCols = Set. */
function rowPassesColFilters(row, filters, numericCols){
  numericCols = numericCols || new Set();
  return Object.keys(filters || {}).every(col =>
    excelCellMatch(row ? row[col] : '', filters[col], numericCols.has(col)));
}

/**
 * Gộp cuộc gọi theo (account_id × gateway). `gateway` do enrichData gắn từ
 * gatewayCidIndex (join qua caller_id_number). Dòng chưa map CID -> gateway ''
 * gom vào nhóm '(chưa map)' để thấy ngay độ phủ.
 */
function computeGatewayByAccount(rows){
  return __getAgg(rows, 'computeGatewayByAccount', ()=>{
    const map = {};
    let total = 0, matched = 0;
    (rows||[]).forEach(r=>{
      total++;
      const acc = String(r.account_id || 'Unknown');
      const gwRaw = String(r.gateway || '');
      if(gwRaw) matched++;
      const gw = gwRaw || '(chưa map)';
      const key = acc + ' ' + gw;
      let m = map[key];
      if(!m) m = map[key] = { account_id: acc, account_name: String(r.account_name || acc),
        gateway: gw, routing_name: String(r.routing_name || ''), mapped: !!gwRaw,
        total:0, connected:0, noans:0, cancelled:0, fail:0, cidBlocked:0, nonSystemFailure:0, unknown:0, billsec:0 };
      m.total++;
      const ct = r.connType || classifyCall(r);
      if(ct==='Connected'){ m.connected++; m.billsec += Number(r.billsec||0); }
      else if(ct==='No Answer') m.noans++;
      else if(ct==='Cancelled') m.cancelled++;
      else if(ct==='Fail') m.fail++;
      else if(ct==='CID_Blocked') m.cidBlocked++;
      else if(ct==='Non-System Failure') m.nonSystemFailure++;
      else m.unknown++;
    });
    const rows_ = Object.values(map).map(m=>({
      ...m,
      minutes: +(m.billsec/60).toFixed(2),
      connectRate: m.total ? +(m.connected/m.total*100).toFixed(2) : 0,
      asr: (m.connected+m.noans) ? +(m.connected/(m.connected+m.noans)*100).toFixed(2) : 0,
      failPct: m.total ? +(m.fail/m.total*100).toFixed(2) : 0,
      cidBlockedPct: m.total ? +(m.cidBlocked/m.total*100).toFixed(2) : 0
    })).sort((a,b)=> String(a.account_id).localeCompare(String(b.account_id)) || (b.total - a.total));
    return { rows: rows_, coverage: { total, matched, pct: total ? +(matched/total*100).toFixed(2) : 0 } };
  });
}

/**
 * Fail % theo GATEWAY, gộp toàn bộ account trong phạm vi lọc (đối trọng với
 * computeGatewayByAccount vốn tách theo account). Chỉ tính cuộc đã map gateway.
 * accountCount = số account khác nhau chảy qua gateway đó.
 */
function computeGatewayFail(rows){
  return __getAgg(rows, 'computeGatewayFail', ()=>{
    const map = {};
    let total = 0, matched = 0;
    (rows||[]).forEach(r=>{
      total++;
      const gw = String(r.gateway || '');
      if(!gw) return;
      matched++;
      let m = map[gw];
      if(!m) m = map[gw] = { gateway: gw, accounts: new Set(),
        total:0, connected:0, noans:0, cancelled:0, fail:0, cidBlocked:0, nonSystemFailure:0, unknown:0, billsec:0 };
      m.accounts.add(String(r.account_id || 'Unknown'));
      m.total++;
      const ct = r.connType || classifyCall(r);
      if(ct==='Connected'){ m.connected++; m.billsec += Number(r.billsec||0); }
      else if(ct==='No Answer') m.noans++;
      else if(ct==='Cancelled') m.cancelled++;
      else if(ct==='Fail') m.fail++;
      else if(ct==='CID_Blocked') m.cidBlocked++;
      else if(ct==='Non-System Failure') m.nonSystemFailure++;
      else m.unknown++;
    });
    const rows_ = Object.values(map).map(m=>({
      gateway: m.gateway,
      accountCount: m.accounts.size,
      total: m.total, connected: m.connected, noans: m.noans,
      cancelled: m.cancelled, fail: m.fail, cidBlocked: m.cidBlocked, nonSystemFailure: m.nonSystemFailure,
      minutes: +(m.billsec/60).toFixed(2),
      connectRate: m.total ? +(m.connected/m.total*100).toFixed(2) : 0,
      asr: (m.connected+m.noans) ? +(m.connected/(m.connected+m.noans)*100).toFixed(2) : 0,
      failPct: m.total ? +(m.fail/m.total*100).toFixed(2) : 0
    })).sort((a,b)=> b.failPct - a.failPct || b.total - a.total);
    return { rows: rows_, coverage: { total, matched, pct: total ? +(matched/total*100).toFixed(2) : 0 } };
  });
}

/**
 * Thời lượng gọi (phút) theo GATEWAY — báo cáo lưu lượng, đối trọng với
 * computeGatewayFail (vốn nhìn theo tỷ lệ lỗi).
 *
 * Phút gọi = billsec của cuộc ĐÃ KẾT NỐI chia 60, đúng cột "Phút gọi" của các
 * bảng Gateway khác nên hai bảng cạnh nhau không ra hai con số khác nhau.
 * Chỉ tính cuộc đã map gateway; `coverage` cho biết phần CDR còn thiếu ánh xạ.
 *
 * Mỗi dòng kèm `series` = phút theo từng ngày trong `days` (cùng thứ tự) để vẽ
 * dòng thời gian mà không phải quét lại CDR.
 */
function computeGatewayMinutes(rows){
  return __getAgg(rows, 'computeGatewayMinutes', ()=>{
    const map = {};
    const daySet = new Set();
    let total = 0, matched = 0, totalBillsec = 0, totalConnected = 0;
    (rows||[]).forEach(r=>{
      total++;
      const gw = String(r.gateway || '');
      if(!gw) return;
      matched++;
      let m = map[gw];
      if(!m) m = map[gw] = { gateway: gw, accounts: new Set(), days: new Map(),
        calls: 0, connected: 0, billsec: 0, shortCalls: 0, longestSec: 0 };
      m.accounts.add(String(r.account_id || 'Unknown'));
      m.calls++;
      const ct = r.connType || classifyCall(r);
      if(ct !== 'Connected') return;
      const bs = Number(r.billsec || 0) || 0;
      m.connected++;
      m.billsec += bs;
      totalConnected++;
      totalBillsec += bs;
      if(bs < 10) m.shortCalls++;
      if(bs > m.longestSec) m.longestSec = bs;
      const day = r.date || 'Unknown';
      daySet.add(day);
      m.days.set(day, (m.days.get(day) || 0) + bs);
    });
    const days = Array.from(daySet).sort();
    const rows_ = Object.values(map).map(m=>{
      let peakDay = '', peakSec = 0;
      m.days.forEach((sec, day)=>{ if(sec > peakSec){ peakSec = sec; peakDay = day; } });
      const activeDays = m.days.size;
      return {
        gateway: m.gateway,
        accountCount: m.accounts.size,
        calls: m.calls,
        connected: m.connected,
        minutes: +(m.billsec/60).toFixed(2),
        minutesShare: totalBillsec ? +(m.billsec/totalBillsec*100).toFixed(2) : 0,
        // ACD: thời lượng trung bình của cuộc đã nghe máy (giây).
        acdSec: m.connected ? +(m.billsec/m.connected).toFixed(1) : 0,
        activeDays,
        minutesPerDay: activeDays ? +(m.billsec/60/activeDays).toFixed(2) : 0,
        peakDay,
        peakMinutes: +(peakSec/60).toFixed(2),
        shortCalls: m.shortCalls,
        shortCallPct: m.connected ? +(m.shortCalls/m.connected*100).toFixed(2) : 0,
        longestSec: m.longestSec,
        series: days.map(day=> +((m.days.get(day) || 0)/60).toFixed(2))
      };
    }).sort((a,b)=> b.minutes - a.minutes || String(a.gateway).localeCompare(String(b.gateway)));
    return {
      rows: rows_,
      days,
      totals: {
        minutes: +(totalBillsec/60).toFixed(2),
        connected: totalConnected,
        gateways: rows_.length,
        acdSec: totalConnected ? +(totalBillsec/totalConnected).toFixed(1) : 0,
        minutesPerDay: days.length ? +(totalBillsec/60/days.length).toFixed(2) : 0
      },
      coverage: { total, matched, pct: total ? +(matched/total*100).toFixed(2) : 0 }
    };
  });
}

/**
 * Thống kê hangup_cause theo từng gateway đã map. Tách nguyên nhân trong phạm
 * vi từng gateway để soi nhanh gateway nào đang fail vì routing/network hay vì
 * nhóm thuê bao không phản hồi.
 */
function computeGatewayHangupCause(rows){
  return __getAgg(rows, 'computeGatewayHangupCause', ()=>{
    const byGateway = {};
    const byCause = {};
    let total = 0, matched = 0;
    (rows||[]).forEach(r=>{
      total++;
      const gw = String(r.gateway || '');
      if(!gw) return;
      matched++;
      byGateway[gw] = (byGateway[gw] || 0) + 1;
      const cause = String(r.hangup_cause || 'UNKNOWN').trim().toUpperCase() || 'UNKNOWN';
      const key = gw + '\u0000' + cause;
      let m = byCause[key];
      if(!m) m = byCause[key] = { gateway: gw, hangup_cause: cause,
        total:0, connected:0, noans:0, cancelled:0, fail:0, cidBlocked:0, nonSystemFailure:0, unknown:0 };
      m.total++;
      const ct = r.connType || classifyCall(r);
      if(ct==='Connected') m.connected++;
      else if(ct==='No Answer') m.noans++;
      else if(ct==='Cancelled') m.cancelled++;
      else if(ct==='Fail') m.fail++;
      else if(ct==='CID_Blocked') m.cidBlocked++;
      else if(ct==='Non-System Failure') m.nonSystemFailure++;
      else m.unknown++;
    });
    const rows_ = Object.values(byCause).map(m=>({
      ...m,
      gatewayTotal: byGateway[m.gateway] || m.total,
      sharePct: byGateway[m.gateway] ? +(m.total/byGateway[m.gateway]*100).toFixed(2) : 0,
      // Mức đóng góp của nguyên nhân này vào tổng Fail trên lưu lượng Gateway.
      // Khác failPct (Fail / Attempt của riêng cause, thường chỉ 0% hoặc 100%).
      failSharePct: byGateway[m.gateway] ? +(m.fail/byGateway[m.gateway]*100).toFixed(2) : 0,
      failPct: m.total ? +(m.fail/m.total*100).toFixed(2) : 0,
      connectRate: m.total ? +(m.connected/m.total*100).toFixed(2) : 0
    })).sort((a,b)=> String(a.gateway).localeCompare(String(b.gateway))
      || b.total - a.total
      || String(a.hangup_cause).localeCompare(String(b.hangup_cause)));
    return { rows: rows_, coverage: { total, matched, pct: total ? +(matched/total*100).toFixed(2) : 0 } };
  });
}

/**
 * Fail % theo (gateway × bucket thời gian). Chỉ tính cuộc đã map gateway.
 * Trả buckets (epoch ms) + series mỗi gateway; failPct để null ở bucket rỗng
 * để đường biểu đồ đứt đoạn thay vì tụt về 0.
 */
function computeGatewayFailTimeline(rows, bucketMin){
  bucketMin = bucketMin || 15;
  const bucketMs = bucketMin * 60000;
  const byGw = {};
  (rows||[]).forEach(r=>{
    const gw = r.gateway || '';
    if(!gw) return;
    const ts = (r.start_ts != null && Number.isFinite(Number(r.start_ts)))
      ? Number(r.start_ts)
      : Date.parse(String(r.start_stamp||'').replace(' ','T'));
    if(!Number.isFinite(ts)) return;
    const b = Math.floor(ts / bucketMs) * bucketMs;
    const m = byGw[gw] || (byGw[gw] = new Map());
    let cell = m.get(b);
    if(!cell){ cell = { total:0, fail:0 }; m.set(b, cell); }
    cell.total++;
    if((r.connType || classifyCall(r)) === 'Fail') cell.fail++;
  });
  const allBuckets = new Set();
  Object.values(byGw).forEach(m=> m.forEach((_, b)=> allBuckets.add(b)));
  const buckets = Array.from(allBuckets).sort((a,b)=> a-b);
  const series = Object.keys(byGw).sort().map(gw=>{
    const m = byGw[gw];
    return {
      gateway: gw,
      total:  buckets.map(b=> (m.get(b)||{}).total || 0),
      fail:   buckets.map(b=> (m.get(b)||{}).fail  || 0),
      failPct: buckets.map(b=>{ const c = m.get(b); return (c && c.total) ? +(c.fail/c.total*100).toFixed(2) : null; })
    };
  });
  return { bucketMin, buckets, series };
}

/**
 * Đối chiếu trạng thái chặn telco khai trong export (gw_telco_status: ON/PAUSE
 * theo viettel/mobi/vina/other) với Fail thực tế của cuộc gọi tới telco đó.
 * Gộp theo (gateway × nhóm telco × trạng thái khai) — PAUSE và ON là hai dòng
 * riêng vì các CID cùng gateway có thể khác trạng thái.
 */
const _GW_TELCO_KEY = { VT:'viettel', MB:'mobi', VN:'vina', OT:'other', '':'other' };
function currentCidBlocked(cid, telco, cidIndex, fallback){
  const info = cidIndex && cidIndex[cid];
  const key = _GW_TELCO_KEY[telcoBlockCode(telco)] || 'other';
  const status = String(info && info.telco_status && info.telco_status[key] || '').toUpperCase();
  if(status === 'ON') return false;
  if(status === 'OFF' || status === 'PAUSE') return true;
  return Boolean(fallback);
}
function countCurrentPausedCids(cidIndex, accountIds){
  const index = (cidIndex && typeof cidIndex === 'object') ? cidIndex : {};
  const entries = Object.values(index);
  if(!entries.length) return null;
  const accounts = new Set((accountIds || []).map(String));
  return entries.filter(info=>{
    if(!info || typeof info !== 'object') return false;
    const accountId = info.account_id == null ? '' : String(info.account_id);
    if(accounts.size && !accounts.has(accountId)) return false;
    const statuses = info.telco_status;
    return statuses && typeof statuses === 'object'
      && Object.values(statuses).some(status=>String(status || '').trim().toUpperCase() === 'PAUSE');
  }).length;
}
function computeGatewayBlockReconcile(rows){
  const map = {};
  (rows||[]).forEach(r=>{
    const gw = r.gateway || '';
    const stt = r.gw_telco_status;
    if(!gw || !stt || typeof stt !== 'object') return;
    const tkey = _GW_TELCO_KEY[telcoBlockCode(getTelco(r))] || 'other';
    const declared = String(stt[tkey] || '').toUpperCase();
    if(declared !== 'ON' && declared !== 'PAUSE') return;
    const k = gw + ' ' + tkey + ' ' + declared;
    let m = map[k];
    if(!m) m = map[k] = { gateway: gw, telco: tkey, declared, total:0, fail:0, cidBlocked:0, connected:0, noans:0 };
    m.total++;
    const ct = r.connType || classifyCall(r);
    if(ct === 'Fail') m.fail++;
    else if(ct === 'CID_Blocked') m.cidBlocked++;
    else if(ct === 'Connected') m.connected++;
    else if(ct === 'No Answer') m.noans++;
  });
  return Object.values(map).map(m=>{
    const failPct = m.total ? +(m.fail/m.total*100).toFixed(2) : 0;
    const cidBlockedPct = m.total ? +(m.cidBlocked/m.total*100).toFixed(2) : 0;
    const connPct = m.total ? +(m.connected/m.total*100).toFixed(2) : 0;
    let verdict;
    if(m.declared === 'PAUSE' && connPct >= 20) verdict = 'PAUSE nhưng vẫn kết nối nhiều — export có thể cũ';
    else if(m.declared === 'PAUSE') verdict = 'Khớp: đang chặn, gần như không kết nối';
    else if(m.declared === 'ON' && cidBlockedPct >= 50) verdict = 'ON nhưng CID bị khóa cao — trạng thái có thể chưa cập nhật';
    else if(m.declared === 'ON' && failPct >= 50) verdict = 'ON nhưng Fail cao — nghi bị chặn chưa ghi nhận';
    else verdict = 'Khớp: mở, kết nối bình thường';
    return { ...m, failPct, cidBlockedPct, connPct, verdict };
  }).sort((a,b)=> String(a.gateway).localeCompare(String(b.gateway))
    || String(a.telco).localeCompare(String(b.telco))
    || a.declared.localeCompare(b.declared));
}

function computeCallbackStats(rows){
  const byDn={};
  (rows||[]).forEach(r=>{
    const dn=String(r.destination_number||'');
    if(!dn) return;
    if(!byDn[dn]) byDn[dn]={dn, tot:0, con:0, firstConnectAttempt:null, seen:0};
    byDn[dn].tot += 1;
    if(isConnectedStrict(r)) byDn[dn].con += 1;
  });

  // Lần gọi thứ mấy thì nối được lần đầu = vị trí (1-based) của cuộc nối sớm
  // nhất theo start_stamp. Trước đây gom mảng + sort cho từng số; nay chỉ tìm
  // cuộc nối sớm nhất rồi đếm số cuộc đứng trước nó theo ĐÚNG thứ tự sort ổn
  // định cũ (so start_stamp, bằng nhau thì theo thứ tự dòng).
  const list = rows || [];
  const firstConn = new Map();   // dn -> {stamp, idx}
  for(let i=0;i<list.length;i++){
    const r=list[i];
    const dn=String(r.destination_number||'');
    if(!dn || !isConnectedStrict(r)) continue;
    const stamp=r.start_stamp||'';
    const cur=firstConn.get(dn);
    if(!cur || __stampCompare(stamp, cur.stamp) < 0) firstConn.set(dn, {stamp, idx:i});
  }
  const before = new Map();      // dn -> số cuộc đứng trước cuộc nối sớm nhất
  for(let i=0;i<list.length;i++){
    const r=list[i];
    const dn=String(r.destination_number||'');
    const fc=dn ? firstConn.get(dn) : null;
    if(!fc) continue;
    const c=__stampCompare(r.start_stamp||'', fc.stamp);
    if(c < 0 || (c === 0 && i < fc.idx)) before.set(dn, (before.get(dn)||0) + 1);
  }
  for(const [dn, fc] of firstConn){
    if(byDn[dn]) byDn[dn].firstConnectAttempt = (before.get(dn)||0) + 1;
  }

  return Object.values(byDn);
}

/**
 * Phân tích theo lần gọi (rust/PLAN-attempt-analysis.md). Lần gọi đánh số lại MỖI NGÀY
 * cho từng số đích (bỏ số rỗng), theo __stampCompare rồi thứ tự dòng. Kết nối = connType
 * 'Connected' (cùng nghĩa biểu đồ ASR). Mọi danh sách là mảng đã sắp (bản Rust: cube/attempt.rs).
 */
const ATTEMPT_MAX = 5;
function computeAttemptStats(rows) {
  const list = rows || [];
  // Lượt 1: gom chỉ số dòng theo (số đích, ngày), sắp từng nhóm -> lần gọi + gọi lại sau Non-System Failure.
  const groups = new Map();
  for (let i = 0; i < list.length; i++) {
    const dn = String(list[i].destination_number || '');
    if (!dn) continue;
    const k = dn + '\u0000' + list[i].date;
    const g = groups.get(k);
    if (g) g.push(i); else groups.set(k, [i]);
  }
  const attempt = new Int32Array(list.length);   // 0 = bỏ qua
  const wastedRow = new Uint8Array(list.length);
  for (const g of groups.values()) {
    g.sort((a, b) => __stampCompare(list[a].start_stamp || '', list[b].start_stamp || '') || a - b);
    let sawNsf = false;
    g.forEach((i, n) => {
      attempt[i] = n + 1;
      if (sawNsf) wastedRow[i] = 1;
      if (list[i].connType === 'Non-System Failure') sawNsf = true;
    });
  }
  // Lượt 2: đếm theo thứ tự dòng (thứ tự CID trong byCaller = lần gặp đầu).
  const byAttempt = Array.from({ length: ATTEMPT_MAX }, (_, i) => ({ attempt: i + 1, calls: 0, connected: 0, conn: emptyConnCounts() }));
  const byDay = new Map(), byHour = new Map(), byCaller = new Map(), wastedDest = new Set();
  let wastedCalls = 0;
  const bump = (map, key, retry, connected) => {
    let v = map.get(key);
    if (!v) map.set(key, v = [key, 0, 0, 0, 0]);
    v[1]++;
    if (retry) v[2]++;
    if (connected) v[retry ? 4 : 3]++;
  };
  for (let i = 0; i < list.length; i++) {
    const n = attempt[i];
    if (!n) continue;
    const r = list[i];
    const retry = n > 1;
    const connected = r.connType === 'Connected';
    const b = byAttempt[Math.min(n, ATTEMPT_MAX) - 1];
    b.calls++;
    if (connected) b.connected++;
    b.conn[r.connType]++;
    if (r.date !== 'Unknown') {
      bump(byDay, r.date, retry, connected);
      bump(byHour, r.date + ' ' + r.hour, retry, connected);
    }
    if (wastedRow[i]) { wastedCalls++; wastedDest.add(String(r.destination_number)); }
    const cid = String(r.caller_id_number || '');
    if (cid) {
      let c = byCaller.get(cid);
      if (!c) byCaller.set(cid, c = { cid, calls: 0, firstCalls: 0, firstConnected: 0, retries: 0, connected: 0 });
      c.calls++;
      if (retry) c.retries++; else c.firstCalls++;
      if (connected) { c.connected++; if (!retry) c.firstConnected++; }
    }
  }
  const sorted = map => Array.from(map.values()).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const callers = Array.from(byCaller.values());
  return {
    maxAttempt: ATTEMPT_MAX,
    byAttempt,
    byDay: sorted(byDay),
    byHour: sorted(byHour),
    wasted: { calls: wastedCalls, destinations: wastedDest.size },
    byCaller: __stableTopIdx(callers, x => x.calls, SLIM_TOP_KEEP).map(i => callers[i]),
    callerTotal: callers.length
  };
}

/**
 * Phân bổ duration theo hangup_cause, chia sẵn theo gateway × đầu số CID để UI lọc
 * mà không gọi lại worker. rows: [gatewayIdx, prefixIdx, causeIdx, giây, số cuộc, giây, số cuộc, ...],
 * giây = phần nguyên duration (âm/rỗng = 0), tăng dần, chặn ở HANGUP_DURATION_MAX_SEC (= "> 5 phút");
 * UI tự gom theo khoảng bins (mốc HANGUP_DURATION_EDGES) hoặc theo bước 1/5 giây.
 * causes[].group = nhóm phân loại gặp nhiều nhất của mã (Fail luôn là Fail). Bản Rust: cube/duration.rs.
 */
const HANGUP_DURATION_EDGES = [3, 6, 11, 21, 31, 46, 61, 121, 301];
const HANGUP_DURATION_MAX_SEC = 301;
const HANGUP_DURATION_BINS = ['0–2s', '3–5s', '6–10s', '11–20s', '21–30s', '31–45s', '46–60s', '1–2 phút', '2–5 phút', '> 5 phút'];
function computeHangupDuration(rows) {
  const list = rows || [];
  const gw = new Map(), px = new Map(), cs = new Map(), cells = new Map();
  const idx = (map, key) => { let v = map.get(key); if (v === undefined) map.set(key, v = map.size); return v; };
  const causeConn = [];
  for (const r of list) {
    const raw = String(r.hangup_cause || '').trim().toUpperCase();
    const c = idx(cs, raw || 'UNKNOWN');
    const g = idx(gw, String(r.gateway || ''));
    const p = idx(px, String(r.prefix || 'Other'));
    const d = Number(r.duration || 0);
    const sec = d > 0 ? Math.min(Math.floor(d), HANGUP_DURATION_MAX_SEC) : 0;
    const key = (g * 64 + p) * 4096 + c;
    let cell = cells.get(key);
    if (!cell) cells.set(key, cell = [g, p, c, new Map()]);
    cell[3].set(sec, (cell[3].get(sec) || 0) + 1);
    const cc = causeConn[c] || (causeConn[c] = emptyConnCounts());
    cc[r.connType]++;
  }
  // Đánh lại chỉ số theo thứ tự hiển thị: gateway/đầu số theo tên, mã theo số cuộc giảm dần.
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const gNames = [...gw.keys()].sort(cmp), pNames = [...px.keys()].sort(cmp);
  const causes = [...cs.keys()].map((cause, i) => {
    const cc = causeConn[i];
    let group = 'Unknown', best = 0;
    for (const k of CONN_TYPES.concat('Unknown')) if (cc[k] > best) { best = cc[k]; group = k; }
    return { cause, group, total: Object.values(cc).reduce((s, v) => s + v, 0), old: i };
  }).sort((a, b) => b.total - a.total || cmp(a.cause, b.cause));
  const gNew = new Map(gNames.map((n, i) => [gw.get(n), i]));
  const pNew = new Map(pNames.map((n, i) => [px.get(n), i]));
  const cNew = new Map(causes.map((x, i) => [x.old, i]));
  const out = [...cells.values()].map(v => [gNew.get(v[0]), pNew.get(v[1]), cNew.get(v[2]), ...[...v[3]].sort((a, b) => a[0] - b[0]).flat()])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return {
    bins: HANGUP_DURATION_BINS,
    gateways: gNames,
    prefixes: pNames,
    causes: causes.map(({ cause, group, total }) => ({ cause, group, total })),
    rows: out
  };
}

// ---------- Billing + CCU engine (Milestone 1c-ii-B) ----------

// Tổng thời lượng các khung giờ được chọn trên từng ngày (giây).
function filterWindowSec(params) {
  if (!params || !params.startDate || !params.endDate) return null;
  const startDay = Date.parse(`${params.startDate}T00:00:00Z`);
  const endDay = Date.parse(`${params.endDate}T00:00:00Z`);
  const parseClock = value => {
    const match = /^(\d{2}):(\d{2})$/.exec(value);
    return match && +match[1] < 24 && +match[2] < 60 ? +match[1] * 3600 + +match[2] * 60 : null;
  };
  const startClock = parseClock(params.startTime || '00:00');
  const endClock = parseClock(params.endTime || '23:59');
  if (!isFinite(startDay) || !isFinite(endDay) || endDay < startDay || startClock === null || endClock === null) return null;
  const days = (endDay - startDay) / 86400000 + 1;
  const secondsPerDay = startClock <= endClock
    ? endClock - startClock + 60
    : 86400 - startClock + endClock + 60;
  return days * secondsPerDay;
}

// Giải khoảng chọn nhanh từ metadata TOÀN BỘ dữ liệu, không suy từ mẫu dòng
// đang giữ ở main thread. preset: all | latest | 7 | 30 (hoặc số ngày).
function resolveDateRangePreset(preset, dateMin, dateMax){
  const min=String(dateMin||''), max=String(dateMax||'');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(min) || !/^\d{4}-\d{2}-\d{2}$/.test(max)) return null;
  if(preset==='all') return {startDate:min,endDate:max};
  const days=preset==='latest'?1:Math.max(1,parseInt(preset,10)||1);
  const d=new Date(max+'T00:00:00');
  d.setDate(d.getDate()-(days-1));
  const calculated=localISODate(d);
  return {startDate:calculated<min?min:calculated,endDate:max};
}

function billedSecondsOf(billsec, firstBlock, nextBlock, chargeZero){
  const b = Math.max(0, Math.floor(Number(billsec)||0));
  const fb = Math.max(1, Math.floor(firstBlock||6));
  const nb = Math.max(1, Math.floor(nextBlock||1));
  if(b <= 0) return chargeZero ? fb : 0;
  if(b <= fb) return fb;
  return fb + Math.ceil((b - fb) / nb) * nb;
}

function roundMoney(v, step){
  const s = Number(step)||0;
  const n = Number(v)||0;
  if(s <= 0) return n;
  return Math.round(n / s) * s;
}

// Lọc rows theo cấu hình tab Cước phí (khoảng ngày/giờ riêng + 1 account + 1 telco).
function billingRows(rows, cfg){
  const src = rows || [];
  if(!src.length) return [];
  const sMs = Date.parse(`${cfg.startDate}T${cfg.startTime}:00`);
  const eMs = Date.parse(`${cfg.endDate}T${cfg.endTime}:59`);
  const hasRange = isFinite(sMs) && isFinite(eMs);
  return src.filter(r=>{
    if(hasRange){
      let t = (r.start_ts!==undefined && r.start_ts!==null) ? r.start_ts : Date.parse(String(r.start_stamp||'').replace(' ','T'));
      if(!isFinite(t)) return false;
      if(t < sMs || t > eMs) return false;
    }
    if(cfg.account && String(r.account_id)!==cfg.account) return false;
    if(cfg.telco && String(r.telco)!==cfg.telco) return false;
    return true;
  });
}

function billingPeriodKey(r, groupBy){
  const s = String(r.start_stamp||'');
  if(groupBy==='hour')  return s.slice(0,13).replace(' ','T').replace('T',' ') + 'h';
  if(groupBy==='month') return s.slice(0,7);
  return s.slice(0,10);
}

function computeBilling(rows, cfg){
  const empty = ()=>({calls:0, billedCalls:0, rawSec:0, billedSec:0});
  const byPeriod = new Map(), byAccount = new Map(), byTelco = new Map(), byPrefix = new Map();
  const totals = empty();
  const detail = [];

  for(const r of (rows||[])){
    const raw = Math.max(0, Math.floor(Number(r.billsec)||0));
    if(cfg.onlyConnected && raw <= 0){
      // vẫn đếm số cuộc để biết tỉ lệ, nhưng không cộng cước
      totals.calls++;
      const pk = billingPeriodKey(r, cfg.groupBy);
      if(!byPeriod.has(pk)) byPeriod.set(pk, empty());
      byPeriod.get(pk).calls++;
      const ak = String(r.account_id||'Unknown');
      if(!byAccount.has(ak)) byAccount.set(ak, empty());
      byAccount.get(ak).calls++;
      const tk = String(r.telco||'Unknown');
      if(!byTelco.has(tk)) byTelco.set(tk, empty());
      byTelco.get(tk).calls++;
      const xk = mapPrefix(r.caller_id_number);
      if(!byPrefix.has(xk)) byPrefix.set(xk, empty());
      byPrefix.get(xk).calls++;
      continue;
    }

    const billed = billedSecondsOf(raw, cfg.firstBlock, cfg.nextBlock, !cfg.onlyConnected);
    const add = (m, k)=>{
      if(!m.has(k)) m.set(k, empty());
      const o = m.get(k);
      o.calls++; if(billed>0) o.billedCalls++;
      o.rawSec += raw; o.billedSec += billed;
    };
    totals.calls++; if(billed>0) totals.billedCalls++;
    totals.rawSec += raw; totals.billedSec += billed;
    add(byPeriod,  billingPeriodKey(r, cfg.groupBy));
    add(byAccount, String(r.account_id||'Unknown'));
    add(byTelco,   String(r.telco||'Unknown'));
    add(byPrefix,  mapPrefix(r.caller_id_number));

    detail.push({
      start_stamp: r.start_stamp, account_id: r.account_id,
      caller_id_number: r.caller_id_number, destination_number: r.destination_number,
      telco: r.telco, hangup_cause: r.hangup_cause, connType: r.connType,
      duration: r.duration, billsec: raw, billed_sec: billed,
      billed_min: +(billed/60).toFixed(4),
      // Lưu ý: cột cost là cước của riêng cuộc này (đã làm tròn tiền);
      // tổng cước của kỳ được tính từ tổng giây nên có thể lệch vài đồng so với tổng cột này.
      cost: roundMoney(billed/60*cfg.rate, cfg.roundStep)
    });
  }

  const finish = (o)=>({
    ...o,
    diffSec: o.billedSec - o.rawSec,
    minutes: +(o.billedSec/60).toFixed(2),
    cost: roundMoney(o.billedSec/60*cfg.rate, cfg.roundStep)
  });
  const toSorted = (m, byCost)=> Array.from(m.entries())
    .map(([k,v])=>({key:k, ...finish(v)}))
    .sort((a,b)=> byCost ? (b.billedSec-a.billedSec) : String(a.key).localeCompare(String(b.key)));

  return {
    periods: toSorted(byPeriod, false),
    accounts: toSorted(byAccount, true),
    telcos: toSorted(byTelco, true),
    // theo đầu số gọi ra: tiền tính từ tổng giây của nhóm như các nhóm khác (không cộng tiền đã làm tròn từng cuộc)
    prefixes: toSorted(byPrefix, true),
    totals: finish(totals),
    detail
  };
}

// Bách phân vị (nội suy tuyến tính) của mảng số đã sắp xếp tăng dần.
function __quantileSorted(sorted, q){
  const n = sorted.length;
  if(!n) return 0;
  if(n === 1) return sorted[0];
  const pos = (n - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Dự đoán cước cuối tháng theo thứ trong tuần.
 *   Dự đoán = Cước thực tế (ngày 1 → D)
 *           + Phần còn lại của ngày D (nếu CDR dừng trước 23h: TB giờ h+1..23 các ngày cùng thứ)
 *           + Σ ước tính ngày D+1..cuối tháng (TB cùng thứ trong 28 ngày trước D;
 *             < 2 mẫu cùng thứ -> TB mọi ngày trong 7 ngày gần nhất)
 *   Khoảng thấp – cao: thay trung bình bằng P20 / P80 của cùng các mẫu.
 * Tính trên giây tính cước (billedSec) rồi mới quy ra tiền -> khớp tổng thành tiền.
 * Tháng dự đoán = tháng của cfg.endDate (không có thì tháng của dữ liệu mới nhất).
 * D, "ngày có dữ liệu" và giờ cuối được xác định trên TOÀN BỘ CDR (không theo
 * account/telco) để account ít gọi không bị hiểu nhầm là dữ liệu tải thiếu.
 */
function computeBillingForecast(rows, cfg, opts){
  const o = opts || {};
  const Q_LOW = o.qLow ?? 0.2, Q_HIGH = o.qHigh ?? 0.8;
  const LOOKBACK = o.lookbackDays ?? 28, FALLBACK = o.fallbackDays ?? 7, MIN_SAMPLES = o.minSamples ?? 2;
  const PARTIAL_BEFORE_HOUR = o.partialBeforeHour ?? 23;
  const src = rows || [];
  const addDays = (iso, n)=>{ const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + n); return localISODate(d); };

  let month = /^\d{4}-\d{2}/.test(String(cfg.endDate||'')) ? String(cfg.endDate).slice(0,7) : '';
  if(!month){
    let max = '';
    for(const r of src){ const d = String(r.start_stamp||'').slice(0,10); if(d > max) max = d; }
    month = max.slice(0,7);
  }
  if(!/^\d{4}-\d{2}$/.test(month)) return {status:'no-data', month:''};
  const [yy, mm] = month.split('-').map(Number);
  const daysInMonth = new Date(yy, mm, 0).getDate();
  const monthStart = month + '-01';
  const monthEnd = month + '-' + String(daysInMonth).padStart(2,'0');
  const windowStart = addDays(monthStart, -(LOOKBACK + 2));

  const covered = new Set();          // ngày có CDR (toàn bộ, không lọc)
  const daySec = new Map();           // ngày -> giây tính cước (đã lọc account/telco)
  const hourSec = new Map();          // ngày -> Float64Array(24)
  let lastStamp = '';                 // cuộc gọi muộn nhất trong tháng (toàn bộ)
  const chargeZero = !cfg.onlyConnected;
  for(const r of src){
    const s = String(r.start_stamp||'');
    const d = s.slice(0,10);
    if(d < windowStart || d > monthEnd) continue;
    covered.add(d);
    if(d >= monthStart && s > lastStamp) lastStamp = s;
    if(cfg.account && String(r.account_id)!==cfg.account) continue;
    if(cfg.telco && String(r.telco)!==cfg.telco) continue;
    const billed = billedSecondsOf(r.billsec, cfg.firstBlock, cfg.nextBlock, chargeZero);
    if(!billed) continue;
    daySec.set(d, (daySec.get(d)||0) + billed);
    let h = hourSec.get(d);
    if(!h){ h = new Float64Array(24); hourSec.set(d, h); }
    const hr = parseInt(s.slice(11,13), 10);
    if(hr >= 0 && hr < 24) h[hr] += billed;
  }
  if(!lastStamp) return {status:'no-data', month, daysInMonth};

  const lastDate = lastStamp.slice(0,10);
  const lastHour = parseInt(lastStamp.slice(11,13), 10) || 0;
  const partialLastDay = lastHour < PARTIAL_BEFORE_HOUR;
  let firstCovered = '';
  for(const d of covered) if(d >= monthStart && (!firstCovered || d < firstCovered)) firstCovered = d;
  const missingMonthStart = firstCovered > monthStart;

  // Mẫu lịch sử: ngày có CDR trong LOOKBACK ngày kết thúc tại D (bỏ D nếu D chưa hết ngày).
  const histEnd = partialLastDay ? addDays(lastDate, -1) : lastDate;
  const histStart = addDays(histEnd, -(LOOKBACK - 1));
  const recentStart = addDays(histEnd, -(FALLBACK - 1));
  const history = [];
  for(let d = histStart; d <= histEnd; d = addDays(d, 1)){
    if(covered.has(d)) history.push({date:d, wd:weekdayIndex(d), sec:daySec.get(d)||0});
  }
  const samplesFor = (wd)=>{
    const same = history.filter(h=>h.wd===wd);
    if(same.length >= MIN_SAMPLES) return {list:same, fallback:false};
    return {list:history.filter(h=>h.date >= recentStart), fallback:true};
  };
  const stats = (vals)=>{
    const sorted = vals.slice().sort((a,b)=>a-b);
    const mean = sorted.length ? sorted.reduce((a,b)=>a+b,0) / sorted.length : 0;
    return {mid:mean, low:__quantileSorted(sorted, Q_LOW), high:__quantileSorted(sorted, Q_HIGH), n:sorted.length};
  };

  let actualSec = 0;
  for(const [d, v] of daySec) if(d >= monthStart && d <= lastDate) actualSec += v;

  let remainder = null;
  if(partialLastDay){
    const wd = weekdayIndex(lastDate);
    const sm = samplesFor(wd);
    const vals = sm.list.map(h=>{
      const arr = hourSec.get(h.date);
      let t = 0; if(arr) for(let i = lastHour + 1; i < 24; i++) t += arr[i];
      return t;
    });
    remainder = {date:lastDate, weekday:wd, fromHour:lastHour + 1, fallback:sm.fallback, ...stats(vals)};
  }

  const days = [];
  for(let d = addDays(lastDate, 1); d <= monthEnd; d = addDays(d, 1)){
    const wd = weekdayIndex(d);
    const sm = samplesFor(wd);
    days.push({date:d, weekday:wd, fallback:sm.fallback, ...stats(sm.list.map(h=>h.sec))});
  }

  const sumOf = k => days.reduce((a,x)=>a + x[k], 0) + (remainder ? remainder[k] : 0);
  const secs = {mid:actualSec + sumOf('mid'), low:actualSec + sumOf('low'), high:actualSec + sumOf('high')};
  const money = sec => roundMoney(sec/60*cfg.rate, cfg.roundStep);
  const status = !history.length ? 'no-history' : 'ok';
  return {
    status, month, daysInMonth, monthStart, monthEnd,
    lastStamp, lastDate, lastHour, partialLastDay,
    firstCovered, missingMonthStart,
    historyDays: history.length, histStart, histEnd,
    remainingDays: days.length,
    complete: !days.length && !partialLastDay,
    actualSec, actualCost: money(actualSec),
    remainder, days,
    forecastSec: secs,
    forecastCost: {mid:money(secs.mid), low:money(secs.low), high:money(secs.high)}
  };
}

function __ccuIntervals(rows, scope){
  const list = []; let derivedEnd = 0;
  const keep = (scope==='occupied')
    ? (r=> Number(r.duration||0) > 0 || Number(r.billsec||0) > 0)
    : isConnectedStrict;
  for(const r of (rows||[])){
    if(!keep(r)) continue;

    let s = (r.start_ts!==undefined && r.start_ts!==null) ? Number(r.start_ts)
          : Date.parse(String(r.start_stamp||'').replace(' ','T'));
    if(!isFinite(s)) continue;

    let e = (r.end_ts!==undefined && r.end_ts!==null) ? Number(r.end_ts)
          : Date.parse(String(r.end_stamp||'').replace(' ','T'));
    if(!isFinite(e) || e<=s){
      // Không có end dùng được -> suy từ độ dài cuộc gọi.
      const d = Number(r.duration||0) || Number(r.billsec||0);
      if(!(d>0)) continue;
      e = s + d*1000;
    }
    if(!(e>s)) continue;

    if(r.__end_derived) derivedEnd++;
    list.push({s, e, r});
  }
  return {list, derivedEnd};
}

function __computeConcurrency(rows, keyFn, scope, includeAll = false){
  const {list, derivedEnd} = __ccuIntervals(rows, scope);
  const changes = new Map();          // ms -> [{k, d}]
  const keySet = new Set();
  const erlangSec = Object.create(null);
  // Preserve the old all-call summation order for fractional-second intervals.
  let allErlangSec = 0;

  for(const it of list){
    const k = String(keyFn(it.r));
    keySet.add(k);
    erlangSec[k] = (erlangSec[k]||0) + (it.e - it.s)/1000;
    allErlangSec += (it.e - it.s)/1000;
    if(!changes.has(it.s)) changes.set(it.s, []);
    if(!changes.has(it.e)) changes.set(it.e, []);
    changes.get(it.s).push({k, d:+1});
    changes.get(it.e).push({k, d:-1});
  }

  const keys  = Array.from(keySet).sort();
  const times = Array.from(changes.keys()).sort((a,b)=> a-b);
  const series = Object.create(null);  // key -> {y:[]}  (dùng chung trục xISO)
  const cur = Object.create(null), peaks = Object.create(null), peakAt = Object.create(null);
  keys.forEach(k=>{ series[k]={y:[]}; cur[k]=0; peaks[k]=0; peakAt[k]=null; });

  const xISO = [], totalY = [];
  let systemPeak = 0, systemPeakAt = null, systemPeakIdx = -1;

  for(let i=0;i<times.length;i++){
    const t = times[i];
    // Cộng dồn hết sự kiện tại mốc t TRƯỚC khi chốt giá trị & so peak.
    for(const ev of changes.get(t)) cur[ev.k] = (cur[ev.k]||0) + ev.d;

    xISO.push(localISODateTime(t));
    let tot = 0;
    for(const k of keys){
      const v = cur[k]||0;
      series[k].y.push(v);
      tot += v;
      if(v > peaks[k]){ peaks[k] = v; peakAt[k] = t; }
    }
    totalY.push(tot);
    if(tot > systemPeak){ systemPeak = tot; systemPeakAt = t; systemPeakIdx = i; }
  }

  // CCU của từng khoá tại ĐÚNG thời điểm hệ thống đạt đỉnh — đây mới là
  // "tỷ trọng lúc căng nhất". Cộng peak riêng lẻ của các khoá là vô nghĩa
  // vì chúng xảy ra ở những thời điểm khác nhau.
  const atSystemPeak = Object.create(null);
  keys.forEach(k=>{ atSystemPeak[k] = systemPeakIdx>=0 ? series[k].y[systemPeakIdx] : 0; });

  const totalErlangSec = keys.reduce((s,k)=> s + (erlangSec[k]||0), 0);

  const result = {
    times, xISO, keys, series, totalY,
    peaks, peakAt, systemPeak, systemPeakAt, atSystemPeak,
    erlangSec, totalErlangSec,
    observedSpanSec: times.length>1 ? (times[times.length-1]-times[0])/1000 : 0,
    derivedEnd, calls: list.length, scope: scope||'answered'
  };
  if (includeAll) {
    const all = Object.assign({}, result, {
      keys: keys.length ? ['Tất cả'] : [],
      series: Object.create(null), peaks: Object.create(null),
      peakAt: Object.create(null), atSystemPeak: Object.create(null),
      erlangSec: Object.create(null), totalErlangSec: allErlangSec
    });
    if (keys.length) {
      all.series['Tất cả'] = { y: totalY };
      all.peaks['Tất cả'] = systemPeak;
      all.peakAt['Tất cả'] = systemPeakAt;
      all.atSystemPeak['Tất cả'] = systemPeak;
      all.erlangSec['Tất cả'] = allErlangSec;
    }
    result.all = all;
  }
  return result;
}

function computeCcuByTelco(rows, opts){
  // opts.byTelco: kết quả __computeConcurrency(rows, getTelco, scope) đã tính
  // sẵn (buildCube) -> khỏi quét lại cả triệu cuộc lần nữa.
  const res = (opts && opts.byTelco) || __computeConcurrency(rows, getTelco, (opts && opts.scope) || 'answered');
  const filterSpan = (opts && opts.filterSpanSec != null) ? opts.filterSpanSec : null;
  const stats = res.keys.map(tel=>{
    const ys = res.series[tel].y;
    // Tích phân CCU theo thời gian = tổng thời lượng chiếm kênh của telco.
    let weightedSec = 0;
    for(let i=0;i<res.times.length-1;i++){
      weightedSec += (ys[i]||0) * (res.times[i+1]-res.times[i]) / 1000;
    }
    const at = res.peakAt[tel];
    return {
      telco: tel,
      peak: res.peaks[tel]||0,
      peakAtISO: at!=null ? localISODateTime(at) : null,
      avgFilter:   filterSpan ? weightedSec/filterSpan : null,
      avgObserved: res.observedSpanSec ? weightedSec/res.observedSpanSec : 0,
      atSystemPeak: res.atSystemPeak[tel]||0,
      atSystemPeakPct: res.systemPeak ? (res.atSystemPeak[tel]||0)*100/res.systemPeak : 0,
      loadPct: res.totalErlangSec ? (res.erlangSec[tel]||0)*100/res.totalErlangSec : 0,
      erlangSec: res.erlangSec[tel]||0
    };
  });
  stats.sort((a,b)=> b.peak - a.peak || b.loadPct - a.loadPct);
  // Trả {stats, meta} thay vì gắn .meta lên mảng — structured-clone (worker) sẽ
  // mất property phụ trên Array, nên phải để meta ở khoá riêng.
  return {
    stats,
    meta: {
      systemPeak: res.systemPeak,
      systemPeakAtISO: res.systemPeakAt!=null ? localISODateTime(res.systemPeakAt) : null,
      filterSpanSec: filterSpan,
      observedSpanSec: res.observedSpanSec,
      derivedEnd: res.derivedEnd,
      calls: res.calls
    }
  };
}

/* ==========================================================================
   [SECTION] CID LIFECYCLE — vòng đời Block/Reactive của CID.

   Nguồn: trang MPT `routing/reports` (xem legacy/scripts/routing_events.py).
   Điểm mấu chốt: MPT khoá ở cấp **(CID × Routing × nhà mạng đích)**, KHÔNG
   phải cấp CID. Một số có thể đang bị VT chặn mà vẫn gọi MB bình thường —
   mọi phép tính dưới đây đều giữ nguyên độ mịn đó.

   Ngữ nghĩa sự kiện: Block = MPT gắn cờ nghi ngờ; Reactive = tool tự mở lại.
   Quy ước vận hành có HAI mốc, không phải một:
     - quá 24h chưa Reactive -> `atRisk`      (đỏ, cần để mắt)
     - quá 48h chưa Reactive -> `presumedDead` (coi như nhà mạng đã khoá thật)
   Tách hai mốc vì đo trên dữ liệu thật, một phần đáng kể số bị đỏ vẫn quay lại
   sau đó. `lateRecovery` giữ lại phần quy tắc đếm nhầm để sai số của nó luôn
   nhìn thấy được thay vì bị làm tròn thành "chết".
   ========================================================================== */

const CID_DEAD_AFTER_MIN = 2880;  // 48h — coi như chết
const CID_WARN_AFTER_MIN = 1440;  // 24h — chuyển đỏ, chưa kết luận chết

function parseEventTs(v){
  if(v==null) return null;
  if(typeof v==='number') return isFinite(v)? v : null;
  const t = Date.parse(String(v).replace(' ','T'));
  return isNaN(t)? null : t;
}

/** Khoá trạng thái = đúng độ mịn mà MPT khoá. */
function cidStateKey(cid, routing, telco){
  return String(cid||'')+'|'+String(routing||'')+'|'+String(telco||'');
}

function __mkInterval(open, closeTs, closeActor, windowEnd, deadAfterMin, warnAfterMin){
  const recovered = closeTs != null;
  const end = recovered ? closeTs : windowEnd;
  const durationMin = Math.max(0, (end - open.blockedFrom) / 60000);
  return {
    cid: open.cid, routing: open.routing, telco: open.telco,
    blockedFrom: open.blockedFrom,
    blockedTo: recovered ? closeTs : null,
    blockActor: open.actor || '',
    reactiveActor: recovered ? (closeActor||'') : '',
    durationMin,
    recovered,
    censored: !recovered,                                   // chưa mở lại tính đến cuối cửa sổ
    atRisk: !recovered && durationMin >= warnAfterMin,       // quá 24h -> đỏ
    presumedDead: !recovered && durationMin >= deadAfterMin, // quá 48h -> coi như chết
    lateRecovery: recovered && durationMin > deadAfterMin,   // quay lại SAU mốc chết
    recoveredAfterWarn: recovered && durationMin > warnAfterMin // đã đỏ nhưng vẫn quay lại
  };
}

/**
 * Dựng chuỗi khoảng BỊ KHOÁ từ log sự kiện.
 * @param {Array} events  [{cid, routing, telco, ts, kind:'block'|'reactive', actor}]
 * @returns {{intervals:Array, orphanReactive:number, windowEnd:number}}
 */
function buildCidTimeline(events, opts){
  const o = opts || {};
  const deadAfterMin = o.deadAfterMin != null ? o.deadAfterMin : CID_DEAD_AFTER_MIN;
  const warnAfterMin = o.warnAfterMin != null ? o.warnAfterMin : CID_WARN_AFTER_MIN;
  // Ngưỡng gộp reactive ghi lặp theo lô. Đo trên 60 ngày thật: 584 cặp cách
  // nhau ≤2s, 13 cặp 3-10s, rồi đứt hẳn — nên 10s tách sạch nhiễu lô khỏi các
  // lần mở lại thật (p10 của MTTR là 1,5 giờ).
  const collapseMs = (o.collapseReactiveSec != null ? o.collapseReactiveSec : 10) * 1000;
  const byKey = new Map();
  let maxTs = 0;

  (events||[]).forEach(ev=>{
    const cid = String(ev && ev.cid || '');
    const ts = parseEventTs(ev && ev.ts);
    const kind = String(ev && ev.kind || '');
    if(!cid || ts==null || (kind!=='block' && kind!=='reactive')) return;
    if(ts > maxTs) maxTs = ts;
    const k = cidStateKey(cid, ev.routing, ev.telco);
    if(!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push({ ts, kind, actor: ev.actor||'',
                        cid, routing: ev.routing||'', telco: ev.telco||'' });
  });

  // Mốc cửa sổ truyền vào không được sớm hơn sự kiện cuối (tránh thời lượng âm).
  const windowEnd = o.windowEnd != null ? Math.max(o.windowEnd, maxTs) : (maxTs || Date.now());
  const intervals = [];
  let orphanReactive = 0;

  byKey.forEach(arr=>{
    // cùng giây thì block đứng trước reactive, nếu không sẽ sinh khoảng âm
    arr.sort((a,b)=> a.ts - b.ts || (a.kind===b.kind ? 0 : (a.kind==='block' ? -1 : 1)));
    let open = null;
    let lastReactiveTs = null;
    for(const e of arr){
      if(e.kind === 'block'){
        if(!open) open = { cid:e.cid, routing:e.routing, telco:e.telco,
                           blockedFrom:e.ts, actor:e.actor };
        // block lặp khi đang mở -> bỏ qua, giữ mốc đầu tiên
        lastReactiveTs = null;
      } else {
        if(open){
          intervals.push(__mkInterval(open, e.ts, e.actor, windowEnd, deadAfterMin, warnAfterMin));
          open = null;
        } else if(lastReactiveTs != null && (e.ts - lastReactiveTs) <= collapseMs){
          // Tool ghi reactive theo lô nên cùng một lần mở lại bị ghi 2 dòng cách
          // nhau ~1s. Dòng thứ hai không phải orphan thật -> nuốt đi, nếu không
          // chỉ số chẩn đoán orphan sẽ bị thổi lên gấp mấy lần.
        } else {
          orphanReactive++;  // block xảy ra TRƯỚC cửa sổ -> không dựng lại được
        }
        lastReactiveTs = e.ts;
      }
    }
    if(open) intervals.push(__mkInterval(open, null, '', windowEnd, deadAfterMin, warnAfterMin));
  });

  intervals.sort((a,b)=> a.blockedFrom - b.blockedFrom);
  return { intervals, orphanReactive, windowEnd };
}

/** Hợp nhất các khoảng chồng nhau -> tổng thời gian bị khoá không đếm trùng. */
function mergeIntervalsMs(list){
  const arr = (list||[]).slice().sort((a,b)=> a[0]-b[0]);
  const out = [];
  for(const iv of arr){
    const last = out[out.length-1];
    if(last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else out.push([iv[0], iv[1]]);
  }
  return out;
}

/**
 * Duty cycle theo (CID × nhà mạng): sống bao nhiêu % thời gian trong cửa sổ.
 * Nhiều routing dùng chung một CID thì khoảng khoá được HỢP NHẤT, không cộng dồn.
 */
function computeCidDutyCycle(timeline, opts){
  const o = opts || {};
  const ivs = (timeline && timeline.intervals) || [];
  const end = o.windowEnd != null ? o.windowEnd : (timeline && timeline.windowEnd) || Date.now();
  const start = o.windowStart != null ? o.windowStart
    : (ivs.length ? ivs[0].blockedFrom : end);
  const span = Math.max(1, end - start);

  const byKey = new Map();
  ivs.forEach(iv=>{
    const k = iv.cid+'|'+iv.telco;
    if(!byKey.has(k)) byKey.set(k, { cid:iv.cid, telco:iv.telco, routings:new Set(),
                                     spans:[], blockCount:0, recoveredMin:[],
                                     atRisk:0, presumedDead:0, lateRecovery:0,
                                     lastBlockedFrom:0 });
    const rec = byKey.get(k);
    const from = Math.max(start, iv.blockedFrom);
    const to = Math.min(end, iv.blockedTo != null ? iv.blockedTo : end);
    if(to > from) rec.spans.push([from, to]);
    rec.routings.add(iv.routing);
    rec.blockCount += 1;
    if(iv.recovered) rec.recoveredMin.push(iv.durationMin);
    if(iv.atRisk) rec.atRisk += 1;
    if(iv.presumedDead) rec.presumedDead += 1;
    if(iv.lateRecovery) rec.lateRecovery += 1;
    if(iv.blockedFrom > rec.lastBlockedFrom) rec.lastBlockedFrom = iv.blockedFrom;
  });

  const out = [];
  byKey.forEach(rec=>{
    const merged = mergeIntervalsMs(rec.spans);
    const blockedMs = merged.reduce((s,iv)=> s + (iv[1]-iv[0]), 0);
    const mttrMin = rec.recoveredMin.length
      ? rec.recoveredMin.reduce((a,b)=>a+b,0) / rec.recoveredMin.length : null;
    out.push({
      cid: rec.cid, telco: rec.telco,
      routings: Array.from(rec.routings).sort(),
      blockCount: rec.blockCount,
      blockedHours: blockedMs/3600000,
      uptimePct: Math.max(0, 100 * (1 - blockedMs/span)),
      mttrMin,
      atRisk: rec.atRisk,
      presumedDead: rec.presumedDead,
      lateRecovery: rec.lateRecovery,
      currentlyBlocked: merged.some(iv=> iv[1] >= end),
      lastBlockedFromISO: localISODateTime(rec.lastBlockedFrom)
    });
  });
  out.sort((a,b)=> a.uptimePct - b.uptimePct || b.blockCount - a.blockCount);
  return out;
}

/**
 * Chuỗi thời gian số CID đang bị khoá, theo nhà mạng.
 *
 * CẢNH BÁO MẪU SỐ: log block chỉ chứa CID ĐÃ TỪNG bị khoá — số chưa bao giờ bị
 * khoá không xuất hiện. Nên mẫu số mặc định là CẬN DƯỚI, và tỷ lệ % tính từ nó
 * sẽ BI QUAN hơn thực tế. Truyền `universeByTelco` (đếm từ CDR — số thật sự
 * đang dùng) để có tỷ lệ đúng; khi không có, `universeIsLowerBound` = true để
 * giao diện nói rõ điều đó thay vì im lặng vẽ một con số sai.
 */
function computeCidAvailability(timeline, opts){
  const o = opts || {};
  const ivs = (timeline && timeline.intervals) || [];
  const end = o.windowEnd != null ? o.windowEnd : (timeline && timeline.windowEnd) || Date.now();
  const universeGiven = o.universeByTelco || null;

  const seen = {};      // telco -> Set(cid) thấy trong log
  const deltas = {};    // telco -> [[ts, +1|-1]]
  // Tử số phải cùng đơn vị mẫu số (CID riêng biệt): nhiều routing khoá cùng CID chồng giờ
  // thì HỢP NHẤT theo CID trước, nếu không một CID bị đếm 2 lần và tỷ lệ tụt sai về 0%.
  const spans = new Map();   // telco|cid -> [[from, to|Infinity]]
  ivs.forEach(iv=>{
    const t = iv.telco || 'Unknown';
    (seen[t] || (seen[t] = new Set())).add(iv.cid);
    const k = t + '|' + iv.cid;
    (spans.get(k) || spans.set(k, []).get(k)).push([iv.blockedFrom, iv.blockedTo != null ? iv.blockedTo : Infinity]);
  });
  spans.forEach((list, k)=>{
    const t = k.slice(0, k.indexOf('|'));
    mergeIntervalsMs(list).forEach(([from, to])=>{
      (deltas[t] || (deltas[t] = [])).push([from, 1]);
      // Khoảng CHƯA mở lại thì không phát mốc đóng: nó vẫn đang khoá tại `end`.
      // Đóng nó ở `end` sẽ kéo đường khả dụng vọt về 100% đúng điểm cuối — sai.
      if(to !== Infinity) deltas[t].push([to, -1]);
    });
  });

  const series = {};
  Object.keys(deltas).forEach(t=>{
    const ds = deltas[t].sort((a,b)=> a[0]-b[0] || a[1]-b[1]);
    const universe = (universeGiven && universeGiven[t]) || seen[t].size;
    const times = [], blocked = [], availablePct = [];
    let cur = 0;
    for(let i=0;i<ds.length;i++){
      cur += ds[i][1];
      // gộp các mốc trùng thời điểm thành một điểm
      if(i+1 < ds.length && ds[i+1][0] === ds[i][0]) continue;
      times.push(ds[i][0]);
      blocked.push(cur);
      availablePct.push(universe ? Math.max(0, 100*(1 - cur/universe)) : 100);
    }
    series[t] = {
      times, blocked, availablePct,
      universe,
      universeIsLowerBound: !(universeGiven && universeGiven[t]),
      peakBlocked: blocked.length ? Math.max.apply(null, blocked) : 0
    };
  });
  return series;
}

/**
 * Chuẩn hoá CID về dạng nội địa `0...` — bản JS của `normalize_cid` bên
 * legacy/scripts/routing_events.py. Phải khớp nhau, nếu không phép nối sẽ hụt âm thầm.
 * Nguồn có 4 dạng: `02479929887`, `0916407599`, `842471060319`, `919362764`.
 */
function normalizeCidNational(raw){
  let d = String(raw == null ? '' : raw).replace(/\D/g, '');
  if(!d) return '';
  if(d.startsWith('84')) d = '0' + d.slice(2);
  else if(!d.startsWith('0')) d = '0' + d;
  return d;
}

/**
 * Suy bản đồ Routing (log block) <-> Account (CDR) qua CID dùng chung.
 *
 * Hai bên là hai namespace khác nhau (`SIP_MTC_AUTOCALL` vs `Mcredit_AutoCallTHN`)
 * nên chỉ nối được gián tiếp qua CID.
 *
 * `uncoveredAccounts` là phần QUAN TRỌNG NHẤT: account có mặt trong CDR nhưng
 * không chia sẻ CID nào với routing nào. Với chúng, "0 block" KHÔNG có nghĩa là
 * tốt — chỉ có nghĩa là ta không quan sát được. Giao diện phải nói *ngoài phạm
 * vi theo dõi*, không được vẽ chúng như số liệu 0.
 */
function deriveRoutingAccountMap(events, cdrRows, opts){
  const o = opts || {};
  const minShare = o.minShare != null ? o.minShare : 0.6;

  const cidToRoutings = new Map();
  (events||[]).forEach(ev=>{
    const cid = normalizeCidNational(ev && ev.cid);
    const routing = String(ev && ev.routing || '');
    if(!cid || !routing) return;
    if(!cidToRoutings.has(cid)) cidToRoutings.set(cid, new Set());
    cidToRoutings.get(cid).add(routing);
  });

  const cidToAccounts = new Map();
  const allAccounts = new Set();
  (cdrRows||[]).forEach(r=>{
    const cid = normalizeCidNational(r && r.caller_id_number);
    const acc = String((r && (r.account_name || r.account_id)) || '').trim();
    if(!acc) return;
    allAccounts.add(acc);
    if(!cid) return;
    if(!cidToAccounts.has(cid)) cidToAccounts.set(cid, new Set());
    cidToAccounts.get(cid).add(acc);
  });

  // Map long thay vi khoa ghep chuoi: ten routing that co chua dau cach
  // (vd "HNI_Duoc Thai Minh_VBN") nen moi ky tu phan tach deu co nguy co va cham.
  const pairCount = new Map();        // routing -> Map(account -> so CID chung)
  const routingTotal = new Map();     // routing -> tong luot khop
  const coveredAccounts = new Set();
  let matchedCids = 0;

  cidToRoutings.forEach((routings, cid)=>{
    const accounts = cidToAccounts.get(cid);
    if(!accounts) return;
    matchedCids++;
    routings.forEach(routing=>{
      if(!pairCount.has(routing)) pairCount.set(routing, new Map());
      const inner = pairCount.get(routing);
      accounts.forEach(acc=>{
        inner.set(acc, (inner.get(acc)||0) + 1);
        routingTotal.set(routing, (routingTotal.get(routing)||0) + 1);
        coveredAccounts.add(acc);
      });
    });
  });

  const byRoutingMap = new Map();
  pairCount.forEach((inner, routing)=>{
    const cands = [];
    inner.forEach((count, account)=>{
      cands.push({ account, sharedCids: count,
                   share: count / (routingTotal.get(routing) || 1) });
    });
    byRoutingMap.set(routing, cands);
  });

  const byRouting = [];
  byRoutingMap.forEach((cands, routing)=>{
    cands.sort((a,b)=> b.sharedCids - a.sharedCids);
    const top = cands[0];
    byRouting.push({
      routing,
      account: top.account,
      sharedCids: top.sharedCids,
      share: top.share,
      ambiguous: cands.length > 1 && top.share < minShare,
      candidates: cands
    });
  });
  byRouting.sort((a,b)=> b.sharedCids - a.sharedCids);

  return {
    byRouting,
    uncoveredAccounts: Array.from(allAccounts).filter(a=> !coveredAccounts.has(a)).sort(),
    unmatchedRoutings: Array.from(cidToRoutings.values()).length
      ? Array.from(new Set(Array.from(cidToRoutings.values()).flatMap(s=> Array.from(s))))
          .filter(r=> !byRoutingMap.has(r)).sort()
      : [],
    stats: {
      eventCids: cidToRoutings.size,
      cdrCids: cidToAccounts.size,
      matchedCids,
      accounts: allAccounts.size,
      coveredAccounts: coveredAccounts.size
    }
  };
}

/**
 * Mã nhà mạng đích của log block (VT/MB/VN/OT) từ tên telco trong CDR.
 *
 * Ba hệ ký hiệu phải quy về một: CDR bản cũ `Viettel/Mobi/Vina`, bản mới
 * `VIETTEL/VINA/MOBI/FIXED`, log block `VT/MB/VN/OT`. `OT` là nhóm gộp của
 * nguồn nên mọi nhà mạng còn lại (Vietnamobile, Itel, cố định...) đều về OT —
 * mất chi tiết, nhưng đó là độ mịn mà log block có.
 */
function telcoBlockCode(raw){
  const code=String(raw == null ? '' : raw).trim().toUpperCase();
  if(['VT','MB','VN','OT'].includes(code)) return code;
  const n = normalizeTelcoName(raw);
  if(n === 'Viettel') return 'VT';
  if(n === 'MobiFone') return 'MB';
  if(n === 'VinaPhone') return 'VN';
  if(n === 'Unknown') return '';
  return 'OT';
}

/**
 * Thu hẹp nguồn sự kiện CID theo bộ lọc account_id của dashboard.
 * Account và Routing là hai namespace; nối bằng tên trùng chính xác và bổ sung
 * bảng mapping account_id -> routing_id/routing_name do người dùng cấu hình.
 */
function filterCidScope(input){
  const o = input || {};
  const selectedIds = (o.selectedAccountIds || []).map(String);
  const accountsAll = o.accounts || [];
  const routingsAll = o.routings || [];
  const eventsAll = o.events || [];
  const mappingRows = o.mappingRows || [];
  if(!selectedIds.length){
    return { filtered:false, accounts:accountsAll, routings:routingsAll,
             events:eventsAll, routingNames:routingsAll.map(r=>String(r.name||'')).filter(Boolean),
             unmappedAccounts:[] };
  }

  const selected = new Set(selectedIds);
  const accounts = selectedIds.map(id=>
    accountsAll.find(a=>String(a.id)===id) || { id, name:id });
  const routingIds = new Set();
  const routingNames = new Set(accounts.map(a=>String(a.name||'')).filter(Boolean));
  const mappedAccountIds = new Set();
  mappingRows.forEach(r=>{
    const accountId = String(r && r.account_id || '');
    if(!selected.has(accountId)) return;
    if(r.routing_id) routingIds.add(String(r.routing_id));
    if(r.routing_name) routingNames.add(String(r.routing_name));
    if(r.routing_id || r.routing_name) mappedAccountIds.add(accountId);
  });
  const routings = routingsAll.filter(r=>
    routingIds.has(String(r.id||'')) || routingNames.has(String(r.name||'')));
  routings.forEach(r=>{ if(r.name) routingNames.add(String(r.name)); });
  accounts.forEach(a=>{
    if(routingsAll.some(r=>String(r.name||'')===String(a.name||'')))
      mappedAccountIds.add(String(a.id));
  });
  const events = eventsAll.filter(ev=>routingNames.has(String(ev && ev.routing || '')));
  return {
    filtered:true, accounts, routings, events, routingNames:Array.from(routingNames),
    unmappedAccounts:accounts.filter(a=>!mappedAccountIds.has(String(a.id)))
  };
}

/**
 * A6 — phủ sóng theo dõi: nối Routing (log block) với Account (danh sách của
 * profile) bằng TÊN CHÍNH XÁC.
 *
 * Đo trên dữ liệu thật: 23/23 routing có account trùng tên tuyệt đối, nên đây
 * là phép nối trực tiếp chứ không phải suy luận. `deriveRoutingAccountMap`
 * (suy qua CID dùng chung) được giữ lại làm phép đối chiếu cho phần lệch.
 *
 * Bốn nhóm, và ranh giới giữa `observedClean` với `unobservable` là điểm cốt lõi:
 *   - observedClean   : có routing, 0 sự kiện -> "0 block" là SỰ THẬT
 *   - unobservable    : không có routing nào -> "0 block" chỉ là KHÔNG THẤY
 * Gộp hai nhóm này lại là khen nhầm khách hàng mà ta không quan sát được.
 */
function buildCidCoverage(input){
  const o = input || {};
  const routings = o.routings || [];
  const accounts = o.accounts || [];
  const events = o.events || [];

  const routingByName = new Map();
  routings.forEach(r=>{ if(r && r.name) routingByName.set(String(r.name), r); });
  const accountByName = new Map();
  accounts.forEach(a=>{ if(a && a.name) accountByName.set(String(a.name), a); });

  const stat = new Map();   // routing name -> {events, cids:Set}
  events.forEach(ev=>{
    const name = String(ev && ev.routing || '');
    if(!name) return;
    if(!stat.has(name)) stat.set(name, { events:0, cids:new Set() });
    const s = stat.get(name);
    s.events += 1;
    if(ev.cid) s.cids.add(ev.cid);
  });

  const observedWithBlocks = [], observedClean = [], unobservable = [], routingWithoutAccount = [];

  accountByName.forEach((acc, name)=>{
    const routing = routingByName.get(name);
    if(!routing){ unobservable.push({ name, accountId: acc.id }); return; }
    const s = stat.get(name);
    if(s) observedWithBlocks.push({ name, accountId: acc.id, routingId: routing.id,
                                    events: s.events, cids: s.cids.size });
    else observedClean.push({ name, accountId: acc.id, routingId: routing.id });
  });
  routingByName.forEach((routing, name)=>{
    if(!accountByName.has(name)){
      const s = stat.get(name);
      routingWithoutAccount.push({ name, routingId: routing.id,
                                   events: s ? s.events : 0 });
    }
  });

  const byEvents = (a,b)=> (b.events||0) - (a.events||0) || a.name.localeCompare(b.name);
  observedWithBlocks.sort(byEvents);
  routingWithoutAccount.sort(byEvents);
  observedClean.sort((a,b)=> a.name.localeCompare(b.name));
  unobservable.sort((a,b)=> a.name.localeCompare(b.name));

  return {
    observedWithBlocks, observedClean, unobservable, routingWithoutAccount,
    stats: {
      routings: routingByName.size,
      accounts: accountByName.size,
      withBlocks: observedWithBlocks.length,
      clean: observedClean.length,
      unobservable: unobservable.length,
      // routing có sự kiện nhưng không có trong dropdown -> log và dropdown lệch nhau
      eventRoutingsNotListed: Array.from(stat.keys()).filter(n=> !routingByName.has(n)).sort()
    }
  };
}

/**
 * B1 — cuộc gọi phát sinh khi (CID × nhà mạng) đang ở trạng thái bị khoá.
 *
 * Ban đầu dựng để tự kiểm timeline ("phải bằng 0"). Dữ liệu thật cho thấy giả
 * định đó sai, và cái sai lại hữu ích — phải TÁCH hai nhóm, gộp lại là gây
 * hiểu nhầm:
 *
 *   - trong khoảng ĐÃ MỞ LẠI  : 62,3% kết nối (cao hơn cả nền 55,7%)
 *       -> Block chỉ là cờ nghi ngờ của MPT, không chặn route. Vô hại.
 *   - trong khoảng CHƯA MỞ LẠI: 0,0% kết nối trên 300 cuộc
 *       -> Số đã chết thật, mà hệ thống vẫn nã cuộc gọi vào. Đây là lãng phí.
 *
 * Chính vì hai nhóm khác nhau tối đa mà đây đồng thời là phép kiểm chứng
 * timeline: timeline sai thì chúng đã trông giống nhau.
 */
function computeRoutingLeaks(timeline, cdrRows, opts){
  const o = opts || {};
  const ivs = (timeline && timeline.intervals) || [];
  const end = o.windowEnd != null ? o.windowEnd : (timeline && timeline.windowEnd) || Date.now();

  // Lãng phí = gọi vào khoá chưa mở lại mà TẠI LÚC GỌI đã khoá quá mốc chết (48h): đúng là cuộc
  // mà quy tắc "loại CID khoá quá 48h" đã chặn được. Gọi vào khoá còn mới -> inPending, chưa tính lãng phí.
  const deadMs = (o.deadAfterMin != null ? o.deadAfterMin : CID_DEAD_AFTER_MIN) * 60000;
  const idx = new Map();    // cid|telcoCode -> [[from, to, routing, censored], ...]
  ivs.forEach(iv=>{
    const k = iv.cid + '|' + (iv.telco || '');
    if(!idx.has(k)) idx.set(k, []);
    idx.get(k).push([iv.blockedFrom, iv.blockedTo != null ? iv.blockedTo : end,
                     iv.routing, iv.censored]);
  });
  idx.forEach(list=> list.sort((a,b)=> a[0]-b[0]));

  // Cộng dồn tại chỗ thay vì dựng mảng `hits`: trên dữ liệu thật mảng đó lên tới
  // 74.339 phần tử / 19,2 MB mà giao diện KHÔNG hiển thị phần tử nào — panel chỉ
  // đọc số đếm và tỷ lệ. Giữ nó lại là trả giá bộ nhớ (và chi phí structured
  // clone nếu chạy trong worker) cho dữ liệu không ai xem.
  // `sampleLimit` cho phép giữ vài dòng ví dụ khi cần soi.
  const sampleLimit = o.sampleLimit != null ? o.sampleLimit : 0;
  const sample = [];
  const inClosed = { calls:0, connected:0 };
  const inCensored = { calls:0, connected:0 };
  const inPending = { calls:0, connected:0 };
  // Nền cũng tích luỹ billsec ở đây luôn để `computeDeadNumberLoss` không phải
  // quét lại toàn bộ CDR lần nữa (đo được: quét lại tốn thêm ~1,6 giây).
  const outside = { calls:0, connected:0, billsec:0 };
  const telcoTally = new Map(), routingTally = new Map();
  let checked = 0, skipped = 0, hitCount = 0;

  (cdrRows||[]).forEach(r=>{
    const cid = normalizeCidNational(r && r.caller_id_number);
    const code = telcoBlockCode(getTelco(r));
    const ts = r && r.start_ts != null ? r.start_ts : parseEventTs(r && r.start_stamp);
    if(!cid || !code || ts == null){ skipped++; return; }
    checked++;
    const connected = isConnectedStrict(r);
    const billsec = Number(r.billsec)||0;
    const list = idx.get(cid + '|' + code);
    // Biết routing của cuộc gọi (qua mapping Gateway) thì chỉ khớp khoá CÙNG routing: CID bị khoá
    // ở routing khác không chặn cuộc này. Không biết routing thì giữ cách khớp theo CID + nhà mạng.
    const callRouting = String((r && r.routing_name) || '');
    let found = null;
    if(list){
      for(const [from, to, routing, censored] of list){
        if(ts < from) break;      // đã sắp xếp -> các khoảng sau còn muộn hơn
        if(callRouting && routing && routing !== callRouting) continue;
        if(ts < to){ found = { from, routing, censored, dead: censored && ts - from >= deadMs }; break; }
      }
    }
    if(!found){
      outside.calls++;
      if(connected){ outside.connected++; outside.billsec += billsec; }
      return;
    }
    hitCount++;
    const bucket = found.dead ? inCensored : found.censored ? inPending : inClosed;
    bucket.calls++;
    if(connected) bucket.connected++;
    telcoTally.set(code, (telcoTally.get(code)||0) + 1);
    routingTally.set(found.routing, (routingTally.get(found.routing)||0) + 1);
    if(sample.length < sampleLimit){
      sample.push({
        cid, telco: code, routing: found.routing, censored: found.censored,
        callTs: ts, callISO: localISODateTime(ts),
        blockedFromISO: localISODateTime(found.from),
        minutesIntoBlock: (ts - found.from)/60000,
        hangup_cause: r.hangup_cause || '', billsec, connected
      });
    }
  });

  const group = g => ({ calls: g.calls, connected: g.connected,
                        connectRate: g.calls ? 100*g.connected/g.calls : 0 });
  const tally = (m, key)=> Array.from(m, ([k,v])=> ({ [key]: k, count: v }))
    .sort((a,b)=> b.count - a.count);

  return {
    hitCount, sample, checked, skipped,
    hitRate: checked ? hitCount / checked : 0,
    // Vô hại: block đã được mở lại, cuộc gọi vẫn chạy bình thường.
    inClosed: group(inClosed),
    // Lãng phí: số đã chết theo quy tắc mà vẫn bị quay số.
    inCensored: group(inCensored),
    // Đang khoá, chưa tới mốc chết: chưa kết luận được.
    inPending: group(inPending),
    // Nền để so sánh — không có nó thì hai số trên không đọc được.
    outside: Object.assign(group(outside), {
      billsec: outside.billsec,
      avgBillsec: outside.connected ? outside.billsec/outside.connected : 0
    }),
    wastedCalls: inCensored.calls,
    byTelco: tally(telcoTally, 'telco'),
    byRouting: tally(routingTally, 'routing')
  };
}

/**
 * A4 — áp lực chặn theo ngày: đếm lượt Block mỗi ngày, tách theo nhà mạng, kèm
 * trung bình trượt 7 ngày.
 *
 * Chỉ đếm `block` chứ không đếm `reactive`: reactive là phản ứng của tool, gộp
 * vào sẽ làm đường áp lực nhân đôi một cách vô nghĩa.
 */
function computeBlockPressure(events, opts){
  const o = opts || {};
  const days = o.days && o.days.length ? o.days.slice() : null;
  const byDay = new Map();          // day -> Map(telco -> count)
  const telcos = new Set();

  (events||[]).forEach(ev=>{
    if(!ev || ev.kind !== 'block') return;
    const day = String(ev.ts || '').slice(0, 10);
    if(!day) return;
    const t = ev.telco || 'Unknown';
    telcos.add(t);
    if(!byDay.has(day)) byDay.set(day, new Map());
    const m = byDay.get(day);
    m.set(t, (m.get(t)||0) + 1);
  });

  const axis = days || Array.from(byDay.keys()).sort();
  const series = {};
  Array.from(telcos).sort().forEach(t=>{
    series[t] = axis.map(d=> (byDay.get(d) && byDay.get(d).get(t)) || 0);
  });
  const total = axis.map(d=>{
    const m = byDay.get(d);
    if(!m) return 0;
    let n = 0; m.forEach(v=> n += v); return n;
  });

  // Trung bình trượt 7 ngày — cửa sổ chưa đủ 7 ngày thì để null thay vì chia
  // cho số ngày ít hơn (làm đầu đường cong vọt lên một cách giả tạo).
  const ma7 = total.map((_, i)=>{
    if(i < 6) return null;
    let sum = 0;
    for(let k = i-6; k <= i; k++) sum += total[k];
    return sum/7;
  });

  const nonZero = total.filter(v=> v > 0);
  return {
    days: axis, byTelco: series, total, ma7,
    peak: total.length ? Math.max.apply(null, total) : 0,
    peakDay: total.length ? axis[total.indexOf(Math.max.apply(null, total))] : null,
    mean: nonZero.length ? nonZero.reduce((a,b)=>a+b,0)/nonZero.length : 0,
    quietDays: total.filter(v=> v === 0).length
  };
}

/**
 * A5 — phát hiện đợt càn quét: cụm Block dồn vào một khoảng ngắn.
 *
 * Nhiều CID bị khoá trong vài phút là sự cố/chính sách phía nhà mạng, KHÔNG
 * phải hành vi của từng số — phản ứng phải khác hẳn, nên phải tách ra khỏi nền.
 *
 * Ngưỡng dùng median + k·MAD thay vì trung bình + k·độ lệch chuẩn: chính các
 * đợt càn quét sẽ thổi phồng độ lệch chuẩn và tự che mất mình. MAD kháng ngoại
 * lai nên không bị vậy. Kèm sàn tuyệt đối để ngày vắng không sinh báo động giả.
 */
function computeBlockBursts(events, opts){
  const o = opts || {};
  const bucketMin = o.bucketMinutes != null ? o.bucketMinutes : 5;
  const k = o.k != null ? o.k : 6;
  const minCount = o.minCount != null ? o.minCount : 8;
  const bucketMs = bucketMin * 60000;

  const buckets = new Map();        // bucketStart -> {cids:Set, routings:Set, telcos:Map}
  (events||[]).forEach(ev=>{
    if(!ev || ev.kind !== 'block') return;
    const ts = parseEventTs(ev.ts);
    if(ts == null) return;
    const start = Math.floor(ts / bucketMs) * bucketMs;
    if(!buckets.has(start)) buckets.set(start, { cids:new Set(), routings:new Set(), telcos:new Map(), n:0 });
    const b = buckets.get(start);
    b.n += 1;
    if(ev.cid) b.cids.add(ev.cid);
    if(ev.routing) b.routings.add(ev.routing);
    const t = ev.telco || 'Unknown';
    b.telcos.set(t, (b.telcos.get(t)||0) + 1);
  });
  if(!buckets.size) return { bursts: [], threshold: 0, median: 0, mad: 0,
                             thresholdSource: 'floor', bucketMinutes: bucketMin };

  const counts = Array.from(buckets.values(), b=> b.n).sort((a,b)=> a-b);
  const med = arr => arr.length % 2 ? arr[(arr.length-1)/2]
                                    : (arr[arr.length/2 - 1] + arr[arr.length/2]) / 2;
  const median = med(counts);
  const mad = med(counts.map(v=> Math.abs(v - median)).sort((a,b)=> a-b));
  // Phân bố lệch mạnh (phần lớn lát chỉ 0-2 sự kiện) nên MAD thường bằng 0 —
  // khi đó ngưỡng thống kê sụp về median và sẽ gắn cờ mọi thứ. Sàn tuyệt đối
  // tiếp quản, và `thresholdSource` nói rõ ngưỡng đến từ đâu để người đọc không
  // tưởng đây là một ngưỡng thống kê chặt chẽ.
  const statThreshold = median + k * mad;
  const threshold = Math.max(minCount, statThreshold);
  const thresholdSource = statThreshold >= minCount ? 'mad' : 'floor';

  const bursts = [];
  buckets.forEach((b, start)=>{
    if(b.n < threshold) return;
    const telcos = Array.from(b.telcos, ([telco, count])=> ({ telco, count }))
      .sort((x,y)=> y.count - x.count);
    bursts.push({
      startTs: start, startISO: localISODateTime(start),
      bucketMinutes: bucketMin,
      blocks: b.n, cids: b.cids.size,
      routings: Array.from(b.routings).sort(),
      telcos,
      // gấp bao nhiêu lần nền — con số này mới nói được mức độ bất thường
      xMedian: median ? b.n / median : null
    });
  });
  bursts.sort((a,b)=> b.blocks - a.blocks);
  return { bursts, threshold, median, mad, thresholdSource, bucketMinutes: bucketMin };
}

/**
 * B2 — tổn thất do quay số vào CID đã chết.
 *
 * KHÔNG ước lượng theo kiểu "năng suất nền × thời gian treo". B1 cho thấy trong
 * khoảng đã mở lại không mất gì (62,3% kết nối, cao hơn cả nền), còn trong
 * khoảng chưa mở lại thì cuộc gọi VẪN được bấm — chỉ là 0% kết nối. Nên thứ mất
 * đi không phải lượt gọi mà là KẾT NỐI đáng lẽ có:
 *
 *     kết nối mất = số lượt đã bấm vào số chết × tỷ lệ nghe máy nền
 *     phút mất    = kết nối mất × billsec trung bình nền
 *
 * Cả hai tham số nền đều đo từ chính tập dữ liệu đang lọc (các cuộc NGOÀI cửa
 * sổ khoá), nên đây là phép nội suy chứ không phải giả định từ bên ngoài.
 */
function computeDeadNumberLoss(timeline, cdrRows, opts){
  const o = opts || {};
  // `computeRoutingLeaks` đã phân loại xong từng cuộc và tích luỹ sẵn nhóm nền,
  // nên KHÔNG quét lại CDR ở đây. Trước đây quét lại tốn thêm ~1,6 giây trên
  // 832k dòng và cho ra đúng những con số ấy.
  const leaks = o.leaks || computeRoutingLeaks(timeline, cdrRows, o);

  const baseCalls = leaks.outside.calls;
  const baseConnectRate = baseCalls ? leaks.outside.connected / baseCalls : 0;
  const baseAvgBillsec = leaks.outside.avgBillsec || 0;
  const wastedCalls = leaks.inCensored.calls;
  const lostConnections = wastedCalls * baseConnectRate;
  const lostBillsec = lostConnections * baseAvgBillsec;

  let money = null;
  if(o.billing && o.billing.rate){
    const cfg = o.billing;
    const billedPer = billedSecondsOf(baseAvgBillsec, cfg.firstBlock, cfg.nextBlock, false);
    money = roundMoney(lostConnections * billedPer / 60 * cfg.rate, cfg.roundStep);
  }

  return {
    wastedCalls,
    wastedCallPct: leaks.checked ? 100 * wastedCalls / leaks.checked : 0,
    baseCalls, baseConnectRate: 100 * baseConnectRate, baseAvgBillsec,
    lostConnections, lostMinutes: lostBillsec / 60, money,
    // Đủ mẫu nền thì con số mới đáng tin; thiếu thì giao diện phải nói rõ.
    reliable: baseCalls >= (o.minBaseCalls != null ? o.minBaseCalls : 200) && wastedCalls > 0
  };
}

/* Chỉ mục khoảng bị khoá theo (CID × nhà mạng), đã sắp xếp — dùng chung cho
   các phép hỏi "lúc T số này có đang bị khoá không". */
function __blockIndex(timeline){
  const idx = new Map();
  ((timeline && timeline.intervals) || []).forEach(iv=>{
    const k = iv.cid + '|' + iv.telco;
    if(!idx.has(k)) idx.set(k, []);
    idx.get(k).push(iv);
  });
  idx.forEach(list=> list.sort((a,b)=> a.blockedFrom - b.blockedFrom));
  return idx;
}
function __blockedAt(list, ts, windowEnd){
  for(const iv of (list||[])){
    if(ts < iv.blockedFrom) return false;          // đã sắp xếp
    const to = iv.blockedTo != null ? iv.blockedTo : windowEnd;
    if(ts < to) return true;
  }
  return false;
}

/**
 * B3 — tải trên mỗi CID/ngày so với rủi ro bị khoá.
 *
 * Mỗi quan sát là một (CID × nhà mạng × ngày): hôm đó gọi bao nhiêu cuộc, và
 * trong `horizonHours` sau cuộc cuối cùng có bị khoá không.
 *
 * LOẠI TRỪ những ngày mà CID ĐANG bị khoá sẵn tại thời điểm cuộc gọi cuối. Số
 * đang khoá thì không thể bị khoá thêm lần nữa, nhưng vẫn phát sinh cuộc gọi
 * (B1: 300 cuộc vào số đã chết) — giữ chúng lại sẽ bơm một đống quan sát
 * "gọi nhiều mà không bị khoá" và làm mọi mức tải trông an toàn hơn thực tế.
 */
function computeLoadVsBlockRisk(timeline, cdrRows, opts){
  const o = opts || {};
  const horizonMs = (o.horizonHours != null ? o.horizonHours : 24) * 3600000;
  const edges = o.edges || [1, 5, 10, 20, 40, 80, 160];
  const windowEnd = o.windowEnd != null ? o.windowEnd
                  : (timeline && timeline.windowEnd) || Date.now();
  const idx = __blockIndex(timeline);

  const cells = new Map();   // cid|telco|day
  (cdrRows||[]).forEach(r=>{
    const cid = normalizeCidNational(r && r.caller_id_number);
    const code = telcoBlockCode(getTelco(r));
    const ts = r && r.start_ts != null ? r.start_ts : parseEventTs(r && r.start_stamp);
    if(!cid || !code || ts == null) return;
    const day = r.date || dateKey(r.start_stamp);
    const k = cid + '|' + code + '|' + day;
    if(!cells.has(k)) cells.set(k, { cid, telco: code, day, calls: 0, minutes: 0, lastTs: 0 });
    const c = cells.get(k);
    c.calls += 1;
    c.minutes += (Number(r.billsec)||0)/60;
    if(ts > c.lastTs) c.lastTs = ts;
  });

  // So sánh cùng loại: chỉ giữ CID đã từng bị khoá ít nhất một lần. Nếu không,
  // các bậc tải thấp sẽ đầy CID chưa bao giờ bị khoá và sinh ra một đường cong
  // liều-đáp-ứng ĐẸP NHƯNG GIẢ — thứ chênh lệch đo được khi đó là thành phần
  // mẫu, không phải ảnh hưởng của tải.
  const eligibleOnly = !!o.eligibleOnly;

  const obs = [];
  let excludedAlreadyBlocked = 0, excludedNoRoom = 0, excludedNeverBlocked = 0;
  cells.forEach(c=>{
    const list = idx.get(c.cid + '|' + c.telco);
    if(eligibleOnly && !list){ excludedNeverBlocked++; return; }
    if(__blockedAt(list, c.lastTs, windowEnd)){ excludedAlreadyBlocked++; return; }
    // Không đủ chỗ quan sát hết horizon -> bỏ, nếu không sẽ đếm thiếu ca bị khoá
    if(c.lastTs + horizonMs > windowEnd){ excludedNoRoom++; return; }
    let blocked = false;
    for(const iv of (list||[])){
      if(iv.blockedFrom > c.lastTs && iv.blockedFrom <= c.lastTs + horizonMs){ blocked = true; break; }
    }
    obs.push({ cid: c.cid, telco: c.telco, day: c.day, calls: c.calls,
               minutes: c.minutes, blocked });
  });

  const bounds = [];
  for(let i = 0; i < edges.length; i++){
    bounds.push([edges[i], i + 1 < edges.length ? edges[i+1] : Infinity]);
  }
  const buckets = bounds.map(([lo, hi])=>{
    const inB = obs.filter(x=> x.calls >= lo && x.calls < hi);
    const blocked = inB.filter(x=> x.blocked).length;
    return {
      label: hi === Infinity ? `${lo}+` : `${lo}–${hi-1}`,
      lo, hi, cidDays: inB.length, blocked,
      blockRate: inB.length ? 100*blocked/inB.length : null,
      medianCalls: inB.length
        ? inB.map(x=> x.calls).sort((a,b)=> a-b)[Math.floor(inB.length/2)] : null
    };
  });
  const overall = obs.length ? 100*obs.filter(x=> x.blocked).length/obs.length : 0;
  buckets.forEach(b=> b.lift = (b.blockRate != null && overall) ? b.blockRate/overall : null);

  return {
    buckets, observations: obs.length, overallBlockRate: overall,
    excludedAlreadyBlocked, excludedNoRoom, excludedNeverBlocked, eligibleOnly,
    horizonHours: horizonMs/3600000,
    // Cỡ mẫu nhỏ thì tỷ lệ theo bucket dao động rất mạnh — giao diện phải nói ra.
    minBucket: buckets.reduce((m,b)=> Math.min(m, b.cidDays || Infinity), Infinity)
  };
}

/**
 * Dựng các cửa sổ CASE (ngay trước mỗi lần Block) và CONTROL (không bị khoá,
 * không có Block theo sau) cho cùng một CID × nhà mạng. Dùng chung cho B4 và
 * cho thống kê tổ hợp tín hiệu — hai bên phải định nghĩa cửa sổ y hệt nhau,
 * nếu không thì không so sánh được với nhau.
 */
function __precursorWindows(timeline, cdrRows, o, winMs, windowEnd){
  const idx = __blockIndex(timeline);
  const byKey = new Map();
  (cdrRows||[]).forEach(r=>{
    const cid = normalizeCidNational(r && r.caller_id_number);
    const code = telcoBlockCode(getTelco(r));
    const ts = r && r.start_ts != null ? r.start_ts : parseEventTs(r && r.start_stamp);
    if(!cid || !code || ts == null) return;
    const k = cid + '|' + code;
    if(!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push({ ts, connected: isConnectedStrict(r), billsec: Number(r.billsec)||0,
                        dest: String(r.destination_number||''), cause: r.hangup_cause||'' });
  });
  byKey.forEach(list=> list.sort((a,b)=> a.ts - b.ts));

  const slice = (list, from, to)=> list.filter(c=> c.ts >= from && c.ts < to);
  const caseWindows = [], controlWindows = [];
  byKey.forEach((list, k)=>{
    const ivs = idx.get(k) || [];
    ivs.forEach(iv=>{
      const w = slice(list, iv.blockedFrom - winMs, iv.blockedFrom);
      if(w.length) caseWindows.push(w);
    });
    if(!list.length) return;
    const first = list[0].ts, last = list[list.length-1].ts;
    for(let t = first + winMs; t <= last; t += winMs){
      if(__blockedAt(ivs, t, windowEnd)) continue;
      if(ivs.some(iv=> iv.blockedFrom > t && iv.blockedFrom <= t + winMs)) continue;
      const w = slice(list, t - winMs, t);
      if(w.length) controlWindows.push(w);
    }
  });
  return { caseWindows, controlWindows };
}

/**
 * Bản công khai của `__precursorWindows` để trang dựng MỘT LẦN rồi truyền vào
 * cả `computeBlockPrecursors` lẫn `computeBlockSignalPatterns` qua `opts.windows`.
 */
function buildPrecursorWindows(timeline, cdrRows, opts){
  const o = opts || {};
  const winMs = (o.windowHours != null ? o.windowHours : 6) * 3600000;
  const windowEnd = o.windowEnd != null ? o.windowEnd
                  : (timeline && timeline.windowEnd) || Date.now();
  return __precursorWindows(timeline, cdrRows, o, winMs, windowEnd);
}

function __percentile(sorted, p){
  if(!sorted.length) return null;
  const i = Math.min(sorted.length-1, Math.max(0, Math.ceil(sorted.length*p/100) - 1));
  return sorted[i];
}

/**
 * Thống kê "nguyên tắc" ĐƠN / KÉP đi trước mỗi lần khoá số.
 *
 * Ba tín hiệu, mỗi tín hiệu bật/tắt:
 *   1. `cause`    — tỷ trọng cuộc bị thuê bao từ chối/không nghe (nhóm
 *                   NoAnswer_Hangup_cause) cao bất thường
 *   2. `duration` — thời lượng kết nối trung bình thấp bất thường
 *   3. `frequency`— tần suất quay số của chính CID đó cao bất thường
 *
 * ĐƠN = đúng 1 tín hiệu bật, KÉP = 2, BA = cả 3.
 *
 * NGƯỠNG "bất thường" lấy từ PHÂN VỊ CỦA NHÓM ĐỐI CHỨNG, không đặt tay: nếu
 * đặt tay thì con số % sau đó chỉ phản ánh lựa chọn ngưỡng của mình.
 *
 * Và luôn tính song song cho cả nhóm đối chứng: "70% lần khoá đi trước bởi tín
 * hiệu kép" chẳng nói lên gì nếu 70% cửa sổ bình thường cũng vậy. `lift` mới là
 * con số đáng đọc.
 */
function computeBlockSignalPatterns(timeline, cdrRows, opts){
  const o = opts || {};
  const winMs = (o.windowHours != null ? o.windowHours : 6) * 3600000;
  const windowEnd = o.windowEnd != null ? o.windowEnd
                  : (timeline && timeline.windowEnd) || Date.now();
  const hiPct = o.hiPercentile != null ? o.hiPercentile : 80;
  const loPct = o.loPercentile != null ? o.loPercentile : 20;
  const minCases = o.minCases != null ? o.minCases : 30;

  // Dùng lại cửa sổ đã dựng nếu người gọi truyền vào: `computeBlockPrecursors`
  // và `computeBlockSignalPatterns` cần y hệt một tập cửa sổ, dựng hai lần là
  // trả giá gấp đôi cho cùng một công việc.
  const { caseWindows, controlWindows } = o.windows
    || __precursorWindows(timeline, cdrRows, o, winMs, windowEnd);
  const winHours = winMs/3600000;

  const feat = w=>{
    const con = w.filter(c=> c.connected);
    const rejected = w.filter(c=>{
      const cause=String(c.cause||'').toUpperCase();
      return cause==='CALL_REJECTED' || NoAnswer_Hangup_cause.has(cause);
    }).length;
    return {
      causeShare: 100*rejected/w.length,
      // Không có cuộc nào nối được thì thời lượng coi như 0 — đó là trạng thái
      // xấu nhất, không phải "thiếu dữ liệu".
      avgBillsec: con.length ? con.reduce((s,c)=> s+c.billsec, 0)/con.length : 0,
      callsPerHour: w.length/winHours
    };
  };
  const caseF = caseWindows.map(feat);
  const ctrlF = controlWindows.map(feat);
  if(!caseF.length || !ctrlF.length){
    return { windowHours: winHours, cases: caseF.length, controls: ctrlF.length,
             insufficientSample: true, minCases, thresholds: null,
             distribution: [], combos: [] };
  }

  const sortNum = a => a.slice().sort((x,y)=> x-y);
  const thresholds = {
    causeShareHi: __percentile(sortNum(ctrlF.map(f=> f.causeShare)), hiPct),
    avgBillsecLo: __percentile(sortNum(ctrlF.map(f=> f.avgBillsec)), loPct),
    callsPerHourHi: __percentile(sortNum(ctrlF.map(f=> f.callsPerHour)), hiPct),
    hiPercentile: hiPct, loPercentile: loPct
  };
  // Ngưỡng thời lượng bằng 0 nghĩa là >=loPct% cửa sổ đối chứng KHÔNG nối được
  // cuộc nào. Khi đó tín hiệu "thời lượng" không còn là "cuộc ngắn bất thường"
  // mà thành "không có cuộc nào nối được" — một thứ khác hẳn. Phải báo ra, nếu
  // không người đọc sẽ hiểu sai ý nghĩa của con số.
  thresholds.durationDegenerate = !(thresholds.avgBillsecLo > 0);
  const flagsOf = f=> ({
    cause: f.causeShare >= thresholds.causeShareHi,
    duration: f.avgBillsec <= thresholds.avgBillsecLo,
    frequency: f.callsPerHour >= thresholds.callsPerHourHi
  });
  const NAMES = { cause:'Nguyên nhân rớt', duration:'Thời lượng kết nối', frequency:'Tần suất quay số' };
  const KEYS = ['cause','duration','frequency'];

  const tallyOf = arr=>{
    const byCount = [0,0,0,0];
    const byCombo = new Map();
    arr.forEach(f=>{
      const fl = flagsOf(f);
      const on = KEYS.filter(k=> fl[k]);
      byCount[on.length] += 1;
      const key = on.length ? on.join('+') : '(không)';
      byCombo.set(key, (byCombo.get(key)||0) + 1);
    });
    return { byCount, byCombo, n: arr.length };
  };
  const C = tallyOf(caseF), K = tallyOf(ctrlF);

  const LABEL = ['Không tín hiệu nào', 'Đơn (1 tín hiệu)', 'Kép (2 tín hiệu)', 'Cả 3 tín hiệu'];
  const distribution = [0,1,2,3].map(i=>{
    const casePct = 100*C.byCount[i]/C.n, controlPct = 100*K.byCount[i]/K.n;
    return { signals: i, label: LABEL[i],
             cases: C.byCount[i], casePct,
             controls: K.byCount[i], controlPct,
             lift: controlPct ? casePct/controlPct : null };
  });

  const comboKeys = new Set([...C.byCombo.keys(), ...K.byCombo.keys()]);
  const combos = Array.from(comboKeys).map(key=>{
    const c = C.byCombo.get(key)||0, k = K.byCombo.get(key)||0;
    const casePct = 100*c/C.n, controlPct = 100*k/K.n;
    return { combo: key,
             label: key === '(không)' ? 'Không tín hiệu nào'
                                      : key.split('+').map(x=> NAMES[x]).join(' + '),
             signals: key === '(không)' ? 0 : key.split('+').length,
             cases: c, casePct, controls: k, controlPct,
             lift: controlPct ? casePct/controlPct : null };
  }).sort((a,b)=> b.casePct - a.casePct);

  return {
    windowHours: winHours, cases: C.n, controls: K.n,
    minCases, insufficientSample: C.n < minCases,
    thresholds, distribution, combos, signalNames: NAMES
  };
}

/**
 * B4 — chân dung trước khi bị khoá (NGHIÊN CỨU, không phải báo cáo bảo đảm).
 *
 * Với mỗi lần Block, đo hành vi của chính CID đó trong `windowHours` trước đó;
 * đối chứng là các cửa sổ cùng độ dài của CÙNG CID nhưng không có Block theo
 * sau. So sánh từng chỉ số.
 *
 * Kết quả hợp lệ bao gồm cả "không chỉ số nào phân biệt được" — khi đó KHÔNG
 * được dựng mô hình chấm điểm lên trên, vì nó sẽ trông rất thuyết phục mà sai.
 */
function computeBlockPrecursors(timeline, cdrRows, opts){
  const o = opts || {};
  const winMs = (o.windowHours != null ? o.windowHours : 24) * 3600000;
  const windowEnd = o.windowEnd != null ? o.windowEnd
                  : (timeline && timeline.windowEnd) || Date.now();
  const idx = __blockIndex(timeline);

  // Dùng lại cửa sổ đã dựng nếu người gọi truyền vào: `computeBlockPrecursors`
  // và `computeBlockSignalPatterns` cần y hệt một tập cửa sổ, dựng hai lần là
  // trả giá gấp đôi cho cùng một công việc.
  const { caseWindows, controlWindows } = o.windows
    || __precursorWindows(timeline, cdrRows, o, winMs, windowEnd);

  const featurize = calls=>{
    if(!calls || !calls.length) return null;
    const con = calls.filter(c=> c.connected);
    const dests = new Set(calls.map(c=> c.dest).filter(Boolean));
    const busy = calls.filter(c=> c.cause === 'USER_BUSY' || c.cause === 'CALL_REJECTED').length;
    const noAns = calls.filter(c=> c.cause === 'NO_USER_RESPONSE' || c.cause === 'NO_ANSWER').length;
    return {
      calls: calls.length,
      connectRate: 100*con.length/calls.length,
      avgBillsec: con.length ? con.reduce((s,c)=> s+c.billsec, 0)/con.length : 0,
      shortCallRate: con.length ? 100*con.filter(c=> c.billsec < 10).length/con.length : 0,
      distinctDest: dests.size,
      repeatRate: dests.size ? calls.length/dests.size : 0,
      busyRejectRate: 100*busy/calls.length,
      noAnswerRate: 100*noAns/calls.length
    };
  };
  const cases = caseWindows.map(featurize).filter(Boolean);
  const controls = controlWindows.map(featurize).filter(Boolean);

  const METRICS = ['calls','connectRate','avgBillsec','shortCallRate',
                   'distinctDest','repeatRate','busyRejectRate','noAnswerRate'];
  const mean = (arr, m)=> arr.length ? arr.reduce((s,x)=> s + x[m], 0)/arr.length : null;
  const median = (arr, m)=>{
    if(!arr.length) return null;
    const v = arr.map(x=> x[m]).sort((a,b)=> a-b);
    return v[Math.floor(v.length/2)];
  };
  const sd = (arr, m, mu)=> arr.length > 1
    ? Math.sqrt(arr.reduce((s,x)=> s + Math.pow(x[m]-mu, 2), 0)/(arr.length-1)) : 0;

  const metrics = METRICS.map(m=>{
    const cMu = mean(cases, m), kMu = mean(controls, m);
    const cSd = sd(cases, m, cMu||0), kSd = sd(controls, m, kMu||0);
    // Cohen's d gộp — đo mức tách BẰNG ĐỘ LỆCH CHUẨN, không phải bằng % chênh.
    // Chênh 50% trên một chỉ số nhiễu loạn thì vô dụng; d mới nói được điều đó.
    const pooled = Math.sqrt(((cases.length-1)*cSd*cSd + (controls.length-1)*kSd*kSd)
                             / Math.max(1, cases.length + controls.length - 2));
    const d = pooled ? (cMu - kMu)/pooled : 0;
    return { metric: m, caseMean: cMu, controlMean: kMu,
             caseMedian: median(cases, m), controlMedian: median(controls, m),
             cohensD: d, absD: Math.abs(d) };
  }).sort((a,b)=> b.absD - a.absD);

  const strong = metrics.filter(x=> x.absD >= 0.5);
  const minCases = o.minCases != null ? o.minCases : 30;
  // BA kết luận, không phải hai. "Mẫu quá nhỏ" khác hẳn "đã đo và không thấy gì":
  // gộp chúng lại sẽ sinh ra câu "không chỉ số nào đạt ngưỡng" ngay bên cạnh một
  // bảng đầy chỉ số vượt ngưỡng — mâu thuẫn ngay trên màn hình.
  const insufficientSample = cases.length < minCases;
  return {
    cases: cases.length, controls: controls.length, windowHours: winMs/3600000,
    metrics, strongest: metrics[0] || null,
    minCases, insufficientSample,
    // Ngưỡng d>=0.5 (mức "trung bình" theo quy ước Cohen) — dưới mức đó thì hai
    // phân bố chồng nhau quá nhiều để dùng làm cảnh báo.
    hasSignal: strong.length > 0 && !insufficientSample,
    signalMetrics: strong.map(x=> x.metric)
  };
}

/**
 * Đếm số ngày CÓ LƯU LƯỢNG THẬT trong tập dữ liệu.
 *
 * Ngày lịch không bằng ngày có dữ liệu: đo trên dữ liệu thật, Chủ nhật gần như
 * bằng 0 và có cả dải 5 ngày gián đoạn liên tiếp. "Lấy 5 ngày gần nhất" mà rơi
 * trúng dải đó thì gần như không còn gì để phân tích — nên phải đếm ngày hoạt
 * động, không đếm ngày lịch.
 */
function countActiveDays(cdrRows, opts){
  const o = opts || {};
  const byDay = new Map();
  (cdrRows||[]).forEach(r=>{
    const d = (r && r.date) || dateKey(r && r.start_stamp);
    if(!d || d === 'Unknown') return;
    byDay.set(d, (byDay.get(d)||0) + 1);
  });
  const days = Array.from(byDay, ([day, calls])=> ({ day, calls })).sort((a,b)=> a.day.localeCompare(b.day));
  if(!days.length) return { calendarDays: 0, activeDays: 0, deadDays: [], days: [], median: 0 };
  // Ngưỡng "ngày chết" tương đối với chính tập dữ liệu: dưới 10% ngày trung vị.
  const sorted = days.map(x=> x.calls).sort((a,b)=> a-b);
  const median = sorted[Math.floor(sorted.length/2)];
  const floor = o.minCalls != null ? o.minCalls : Math.max(1, median*0.1);
  const dead = days.filter(x=> x.calls < floor);
  return {
    calendarDays: days.length,
    activeDays: days.length - dead.length,
    deadDays: dead.map(x=> x.day),
    days, median, floor
  };
}

/**
 * B4 theo TỪNG ACCOUNT.
 *
 * Gộp nhiều account có kiểu quay số khác nhau làm loãng mất tín hiệu: đo trên
 * dữ liệu thật, gộp 2 account thì không chỉ số nào đạt |d| >= 0,5, nhưng tách
 * riêng một account thì có. Nên đây mới là cách đọc đúng, không phải bản gộp.
 */
function computeSignalsByAccount(timeline, cdrRows, opts){
  const o = opts || {};
  const groups = new Map();
  (cdrRows||[]).forEach(r=>{
    const acc = String((r && (r.account_name || r.account_id)) || 'Unknown').trim() || 'Unknown';
    if(!groups.has(acc)) groups.set(acc, []);
    groups.get(acc).push(r);
  });

  const rows = [];
  groups.forEach((accRows, account)=>{
    // Dựng cửa sổ MỘT lần rồi dùng cho cả hai phép phân tích của account này.
    const windows = buildPrecursorWindows(timeline, accRows, o);
    const shared = Object.assign({}, o, { windows });
    const pre = computeBlockPrecursors(timeline, accRows, shared);
    const sig = computeBlockSignalPatterns(timeline, accRows, shared);
    const top = pre.metrics && pre.metrics.length ? pre.metrics[0] : null;
    const enriched = (sig.combos||[])
      .filter(c=> c.signals > 0 && c.lift != null && c.casePct >= 3)
      .sort((a,b)=> b.lift - a.lift)[0] || null;
    const act = countActiveDays(accRows);
    rows.push({
      account, calls: accRows.length,
      activeDays: act.activeDays, calendarDays: act.calendarDays,
      cases: pre.cases, controls: pre.controls,
      insufficientSample: pre.insufficientSample,
      hasSignal: pre.hasSignal,
      topMetric: top ? top.metric : null,
      topD: top ? top.cohensD : null,
      signalMetrics: pre.signalMetrics || [],
      topCombo: enriched ? enriched.label : null,
      topComboLift: enriched ? enriched.lift : null,
      topComboPct: enriched ? enriched.casePct : null
    });
  });
  rows.sort((a,b)=> b.cases - a.cases);
  return { accounts: rows, windowHours: o.windowHours != null ? o.windowHours : 6,
           minCases: o.minCases != null ? o.minCases : 30 };
}

/** Trung vị thời gian hồi phục theo Kaplan–Meier: tính cả ca CHƯA mở lại (kiểm duyệt phải),
 *  nên không lạc quan như trung bình chỉ trên ca đã mở lại. null = quá nửa số ca chưa mở lại. */
function kmMedianRecoveryMin(intervals){
  const recs = (intervals||[]).map(iv=>({t:iv.durationMin, e:!!iv.recovered})).sort((a,b)=> a.t-b.t);
  let atRisk = recs.length, survival = 1;
  for(let i=0;i<recs.length;){
    const t = recs[i].t; let ev = 0, n = 0;
    while(i<recs.length && recs[i].t===t){ if(recs[i].e) ev++; n++; i++; }
    if(atRisk>0 && ev) survival *= 1 - ev/atRisk;
    atRisk -= n;
    if(survival <= 0.5) return t;
  }
  return null;
}

/** Phân bố thời gian hồi phục + phần sai của quy tắc 24h. */
function computeBlockMttr(timeline, opts){
  const o = opts || {};
  const deadAfterMin = o.deadAfterMin != null ? o.deadAfterMin : CID_DEAD_AFTER_MIN;
  const warnAfterMin = o.warnAfterMin != null ? o.warnAfterMin : CID_WARN_AFTER_MIN;
  const ivs = (timeline && timeline.intervals) || [];
  const rec = ivs.filter(iv=> iv.recovered).map(iv=> iv.durationMin).sort((a,b)=> a-b);
  const pct = p => rec.length ? rec[Math.min(rec.length-1, Math.max(0, Math.ceil(rec.length*p/100)-1))] : null;
  const byTelco = {};
  const ivsByTelco = {};
  ivs.forEach(iv=>{
    const t = iv.telco || 'Unknown';
    (ivsByTelco[t] || (ivsByTelco[t] = [])).push(iv);
    const b = byTelco[t] || (byTelco[t] = { telco:t, total:0, recovered:0, atRisk:0,
                                            presumedDead:0, lateRecovery:0, sumMin:0 });
    b.total += 1;
    if(iv.recovered){ b.recovered += 1; b.sumMin += iv.durationMin; }
    if(iv.atRisk) b.atRisk += 1;
    if(iv.presumedDead) b.presumedDead += 1;
    if(iv.lateRecovery) b.lateRecovery += 1;
  });
  Object.values(byTelco).forEach(b=>{
    b.mttrMin = b.recovered ? b.sumMin/b.recovered : null;   // TB chỉ trên ca đã mở lại (thiên lệch), giữ cho tương thích
    b.kmMedianMin = kmMedianRecoveryMin(ivsByTelco[b.telco]);
  });
  return {
    count: ivs.length,
    recovered: rec.length,
    stillBlocked: ivs.filter(iv=> iv.censored).length,
    // đỏ = quá 24h chưa mở lại (bao gồm cả nhóm đã quá 48h)
    atRisk: ivs.filter(iv=> iv.atRisk).length,
    // đỏ NHƯNG chưa tới mốc chết — nhóm còn cứu được
    atRiskNotDead: ivs.filter(iv=> iv.atRisk && !iv.presumedDead).length,
    presumedDead: ivs.filter(iv=> iv.presumedDead).length,
    lateRecovery: ivs.filter(iv=> iv.lateRecovery).length,
    lateRecoveryPct: rec.length ? 100*ivs.filter(iv=> iv.lateRecovery).length/rec.length : 0,
    // đã chuyển đỏ nhưng vẫn quay lại — cái giá của việc chốt cứng ở mốc 24h
    recoveredAfterWarn: ivs.filter(iv=> iv.recoveredAfterWarn).length,
    recoveredAfterWarnPct: rec.length
      ? 100*ivs.filter(iv=> iv.recoveredAfterWarn).length/rec.length : 0,
    deadAfterMin, warnAfterMin,
    p10: pct(10), p25: pct(25), p50: pct(50), p75: pct(75), p90: pct(90), p99: pct(99),
    kmMedianMin: kmMedianRecoveryMin(ivs),
    maxMin: rec.length ? rec[rec.length-1] : null,
    byTelco: Object.values(byTelco).sort((a,b)=> b.total - a.total)
  };
}

function computeCidRecoverySurvival(timeline, thresholdsHours){
  const ivs = (timeline && timeline.intervals) || [];
  const thresholds = thresholdsHours || [1,3,6,12,24,48,72,168];
  const groups = new Map([['Tất cả', ivs]]);
  ivs.forEach(iv=>{
    const key = iv.telco || 'Unknown';
    if(!groups.has(key)) groups.set(key, []);
    groups.get(key).push(iv);
  });
  const series = [];
  groups.forEach((items,name)=>{
    const records = items.map(iv=>({time:iv.durationMin,event:!!iv.recovered})).sort((a,b)=>a.time-b.time);
    let atRisk=records.length, survival=1, pos=0;
    const values=[];
    thresholds.forEach(hour=>{
      const limit=hour*60;
      while(pos<records.length && records[pos].time<=limit){
        const time=records[pos].time;
        let recovered=0,censored=0;
        while(pos<records.length && records[pos].time===time){
          if(records[pos].event) recovered++; else censored++;
          pos++;
        }
        if(atRisk>0 && recovered) survival *= (1-recovered/atRisk);
        atRisk -= recovered+censored;
      }
      values.push(+(survival*100).toFixed(2));
    });
    series.push({name,total:items.length,thresholdsHours:thresholds.slice(),unrecoveredPct:values});
  });
  return {thresholdsHours:thresholds.slice(),series:series.sort((a,b)=>a.name==='Tất cả'?-1:b.name==='Tất cả'?1:b.total-a.total)};
}

function computeCidReblockStats(timeline, windowsHours){
  const ivs=(timeline && timeline.intervals)||[];
  const end=(timeline && timeline.windowEnd)||Date.now();
  const windows=windowsHours||[1,6,24,168];
  const byKey=new Map();
  ivs.forEach(iv=>{
    const key=cidStateKey(iv.cid,iv.routing,iv.telco);
    if(!byKey.has(key)) byKey.set(key,[]);
    byKey.get(key).push(iv);
  });
  const samples=[];
  byKey.forEach(items=>{
    items.sort((a,b)=>a.blockedFrom-b.blockedFrom);
    items.forEach((iv,index)=>{
      if(!iv.recovered) return;
      const next=items[index+1];
      samples.push({telco:iv.telco||'Unknown',recoveredAt:iv.blockedTo,
        nextDelayMin:next ? (next.blockedFrom-iv.blockedTo)/60000 : null});
    });
  });
  const summarize=(name,items)=>({
    name,recovered:items.length,
    windows:windows.map(hour=>{
      const eligible=items.filter(x=>end-x.recoveredAt>=hour*3600000);
      const reblocked=eligible.filter(x=>x.nextDelayMin!=null && x.nextDelayMin<=hour*60).length;
      return {hour,eligible:eligible.length,reblocked,ratePct:eligible.length?+(100*reblocked/eligible.length).toFixed(2):null};
    })
  });
  const groups=new Map([['Tất cả',samples]]);
  samples.forEach(s=>{ if(!groups.has(s.telco)) groups.set(s.telco,[]); groups.get(s.telco).push(s); });
  return {windowsHours:windows.slice(),rows:Array.from(groups,([name,items])=>summarize(name,items))};
}

function computeCidInventoryTrend(timeline, opts){
  const o=opts||{}, ivs=(timeline&&timeline.intervals)||[];
  if(!ivs.length) return [];
  const dayMs=86400000;
  const start=o.windowStart!=null?o.windowStart:Math.floor(ivs[0].blockedFrom/dayMs)*dayMs;
  const end=o.windowEnd!=null?o.windowEnd:(timeline.windowEnd||Date.now());
  const out=[];
  for(let day=start;day<=end;day+=dayMs){
    const dayEnd=Math.min(end,day+dayMs-1);
    const blocks=ivs.filter(iv=>iv.blockedFrom>=day&&iv.blockedFrom<=dayEnd).length;
    const recovered=ivs.filter(iv=>iv.blockedTo!=null&&iv.blockedTo>=day&&iv.blockedTo<=dayEnd).length;
    const crossed48h=ivs.filter(iv=>{
      const crossed=iv.blockedFrom+CID_DEAD_AFTER_MIN*60000;
      return iv.durationMin>=CID_DEAD_AFTER_MIN&&crossed>=day&&crossed<=dayEnd;
    }).length;
    const openKeys=new Set(ivs.filter(iv=>iv.blockedFrom<=dayEnd&&(iv.blockedTo==null||iv.blockedTo>dayEnd))
      .map(iv=>iv.cid+'|'+iv.telco));
    out.push({day:localISODate(new Date(day)),blocks,recovered,crossed48h,currentlyBlocked:openKeys.size,net:blocks-recovered});
  }
  return out;
}

function __cidCallTs(row){ return parseEventTs(row && (row.start_stamp||row.timestamp||row.date)); }
function __cidMetaByNumber(rows){
  const map=new Map();
  (rows||[]).forEach(r=>{
    const cid=normalizeCidNational(r&&r.caller_id_number);
    if(cid&&!map.has(cid)) map.set(cid,{account:String(r.account_name||r.account_id||'Unknown'),gateway:String(r.gateway||'(chưa map)')});
  });
  return map;
}

function computeCidActionQueue(timeline, rows){
  const ivs=(timeline&&timeline.intervals)||[];
  // Một CID bị nhiều routing khoá song song là MỘT việc: gộp theo CID + nhà mạng, giữ mốc khoá sớm nhất.
  const openByKey=new Map();
  ivs.filter(iv=>!iv.recovered).forEach(iv=>{
    const k=iv.cid+'|'+iv.telco, cur=openByKey.get(k);
    if(!cur) openByKey.set(k,{iv,routings:new Set([iv.routing||''])});
    else{ cur.routings.add(iv.routing||''); if(iv.blockedFrom<cur.iv.blockedFrom) cur.iv=iv; }
  });
  // Số lần tái khoá = số đợt khoá RỜI NHAU của CID + nhà mạng (các routing khoá chồng giờ là một đợt).
  const episodes=new Map();
  const spansByKey=new Map();
  ivs.forEach(iv=>{ const k=iv.cid+'|'+iv.telco; (spansByKey.get(k)||spansByKey.set(k,[]).get(k)).push([iv.blockedFrom, iv.blockedTo!=null?iv.blockedTo:Infinity]); });
  spansByKey.forEach((list,k)=>episodes.set(k,mergeIntervalsMs(list).length));
  const meta=__cidMetaByNumber(rows);
  // Cuộc gọi sau khoá chỉ tính trên CÙNG nhà mạng (khoá Viettel không chặn cuộc gọi MobiFone),
  // và cùng routing khi biết routing của cuộc gọi — như computeRoutingLeaks.
  const callsByKey=new Map();
  (rows||[]).forEach(r=>{
    const cid=normalizeCidNational(r&&r.caller_id_number), ts=__cidCallTs(r), code=telcoBlockCode(getTelco(r));
    if(!cid||ts==null||!code) return;
    const k=cid+'|'+code;
    if(!callsByKey.has(k)) callsByKey.set(k,[]);
    callsByKey.get(k).push({ts,routing:String(r.routing_name||''),connected:(r.connType||classifyCall(r))==='Connected'});
  });
  const baseline=(rows||[]).length?(rows||[]).filter(r=>(r.connType||classifyCall(r))==='Connected').length/(rows||[]).length:0;
  return Array.from(openByKey.entries()).map(([k,{iv,routings}])=>{
    const m=meta.get(normalizeCidNational(iv.cid))||{account:'Unknown',gateway:'(chưa map)'};
    const calls=(callsByKey.get(normalizeCidNational(iv.cid)+'|'+iv.telco)||[])
      .filter(x=>x.ts>=iv.blockedFrom&&(!x.routing||routings.has(x.routing)));
    const repeats=episodes.get(k)||1;
    const ageHours=iv.durationMin/60;
    const expectedLost=Math.round(calls.length*baseline);
    const score=(iv.presumedDead?100:iv.atRisk?60:20)+Math.min(40,calls.length)+Math.min(20,(repeats-1)*5);
    return {cid:iv.cid,telco:iv.telco||'Unknown',routing:Array.from(routings).filter(Boolean).sort().join(', '),account:m.account,gateway:m.gateway,
      blockedFrom:iv.blockedFrom,blockedFromISO:localISODateTime(iv.blockedFrom),ageHours,
      callsSinceBlock:calls.length,expectedLost,reblockCount:Math.max(0,repeats-1),
      priority:iv.presumedDead||score>=120?'Khẩn cấp':score>=70?'Theo dõi':'Thấp',score};
  }).sort((a,b)=>b.score-a.score||b.ageHours-a.ageHours);
}

function cidRiskRecommendation(info){
  const type=String(info&&info.risk_type||'').toUpperCase();
  if(type.includes('TYPE_A')||type.includes('LOAD'))
    return 'Giảm tải đỉnh trên mỗi CID: tăng số CID hoạt động, chia đều lưu lượng và cảnh báo theo mật độ 5 phút.';
  if(type.includes('TYPE_B')||type.includes('ERROR'))
    return 'Theo dõi hard error/SIP theo Gateway; hạ route khi lỗi tăng liên tiếp và chỉ mở lại sau khi ổn định.';
  if(type.includes('TYPE_C')||type.includes('STRUCTURAL'))
    return 'Kiểm tra mapping, tuyến và chính sách nhà mạng; giảm ưu tiên hoặc chuyển Gateway, không chỉ bổ sung CID.';
  return 'Theo dõi theo Gateway và thử từng thay đổi nhỏ; chưa tự động chuyển route khi mẫu chưa ổn định.';
}

function computeCidDimensionComparison(timeline, rows, dimension, cidIndex, accountNames){
  const ivs=(timeline&&timeline.intervals)||[], meta=__cidMetaByNumber(rows);
  const index=(cidIndex&&typeof cidIndex==='object')?cidIndex:{};
  const names=(accountNames&&typeof accountNames==='object')?accountNames:{};
  const duty=computeCidDutyCycle(timeline);
  const groups=new Map();
  const groupForCid=cid=>{
    const key=normalizeCidNational(cid);
    let m=meta.get(key);
    if(!m){
      const saved=index[key];
      if(saved){
        const accountId=String(saved.account_id||'');
        m={account:String(names[accountId]||accountId||'Unknown'),gateway:String(saved.gateway||'(chưa map)')};
      }
    }
    m=m||{account:'Unknown',gateway:'(chưa map)'};
    return dimension==='account'?m.account:m.gateway;
  };
  const ensure=name=>{ if(!groups.has(name)) groups.set(name,{name,cids:new Set(),blocks:0,stillBlocked:0,recoveredMin:[],recovered:0,reblocked:0,uptime:[]}); return groups.get(name); };
  const byKey=new Map();
  ivs.forEach(iv=>{
    const g=ensure(groupForCid(iv.cid)); g.cids.add(iv.cid); g.blocks++;
    if(!iv.recovered) g.stillBlocked++; else g.recoveredMin.push(iv.durationMin);
    const key=cidStateKey(iv.cid,iv.routing,iv.telco);
    if(!byKey.has(key)) byKey.set(key,[]); byKey.get(key).push(iv);
  });
  byKey.forEach(items=>{
    items.sort((a,b)=>a.blockedFrom-b.blockedFrom);
    items.forEach((iv,i)=>{ if(iv.recovered){ const g=ensure(groupForCid(iv.cid)); g.recovered++; if(items[i+1]) g.reblocked++; } });
  });
  duty.forEach(d=>ensure(groupForCid(d.cid)).uptime.push(d.uptimePct));
  return Array.from(groups.values()).map(g=>{
    const sorted=g.recoveredMin.sort((a,b)=>a-b);
    return {name:g.name,cids:g.cids.size,blocks:g.blocks,stillBlocked:g.stillBlocked,
      stillBlockedPct:g.blocks?+(100*g.stillBlocked/g.blocks).toFixed(2):0,
      medianRecoveryMin:sorted.length?sorted[Math.floor(sorted.length/2)]:null,
      reblockPct:g.recovered?+(100*g.reblocked/g.recovered).toFixed(2):0,
      avgUptimePct:g.uptime.length?+(g.uptime.reduce((a,b)=>a+b,0)/g.uptime.length).toFixed(2):null};
  }).sort((a,b)=>b.stillBlockedPct-a.stillBlockedPct||b.blocks-a.blocks);
}

/**
 * Đếm sự kiện Block / Reactive theo Gateway, đầu số CID (3 số đầu: 099, 092, 024…),
 * giờ trong ngày và ngày — trả lời "cái nào bị khoá / mở lại nhiều nhất", theo số lượt và theo %.
 * Đếm theo SỰ KIỆN (một lượt khoá = một CID × routing × nhà mạng), không gộp về cấp CID.
 * gatewayOf(cidNational, ev) → tên gateway; f = { gateway, prefix, telco, from, to, minStock } (rỗng = không lọc).
 * inventory = [{cid, gateway}] kho CID đã biết (từ Đồng bộ Gateway) — mẫu số của "% CID bị khoá".
 *   Kho của một nhóm = CID trong inventory ∪ CID có sự kiện, nên % không vượt 100 khi inventory thiếu.
 *   Nhóm "(chưa map)" không có kho thật → % để null.
 * `options` lấy từ toàn bộ dữ liệu, không phụ thuộc bộ lọc, để danh sách chọn không tự co lại.
 */
function computeCidEventBreakdown(events, gatewayOf, f, inventory){
  const o = f || {};
  const minStock = o.minStock != null ? o.minStock : 5;
  const UNMAPPED = '(chưa map)';
  const gwOf = typeof gatewayOf === 'function' ? gatewayOf : (cid, ev)=> ev.routing;
  const maps = { gateway:new Map(), prefix:new Map(), hour:new Map(), day:new Map() };
  const options = { gateway:new Set(), prefix:new Set(), telco:new Set() };
  const total = { block:0, reactive:0 };
  const group = (m, key)=>{
    let g = m.get(key);
    if(!g) m.set(key, g = { key, block:0, reactive:0, cidSet:new Set(), block_cids:new Set(), reactive_cids:new Set(), stock:new Set() });
    return g;
  };
  const bump = (m, key, kind, cid)=>{ const g = group(m, key); g[kind]++; g.cidSet.add(cid); g[kind+'_cids'].add(cid); };
  (inventory||[]).forEach(it=>{
    const cid = normalizeCidNational(it && it.cid);
    if(!cid) return;
    const gateway = String((it && it.gateway) || UNMAPPED), prefix = o.prefixOf ? o.prefixOf(cid) : cidPrefixKey(cid);
    options.gateway.add(gateway); options.prefix.add(prefix);
    if((o.gateway && gateway !== o.gateway) || (o.prefix && prefix !== o.prefix)) return;
    if(gateway !== UNMAPPED) group(maps.gateway, gateway).stock.add(cid);
    group(maps.prefix, prefix).stock.add(cid);
  });
  (events||[]).forEach(ev=>{
    if(!ev || (ev.kind !== 'block' && ev.kind !== 'reactive')) return;
    const ts = String(ev.ts || ''), day = ts.slice(0, 10), hour = ts.slice(11, 13);
    if(!day) return;
    const cid = normalizeCidNational(ev.cid);
    const gateway = String(gwOf(cid, ev) || UNMAPPED);
    const prefix = (o.prefixOf ? o.prefixOf(cid) : cidPrefixKey(cid)) || '?';
    const telco = ev.telco || 'Unknown';
    options.gateway.add(gateway); options.prefix.add(prefix); options.telco.add(telco);
    if((o.gateway && gateway !== o.gateway) || (o.prefix && prefix !== o.prefix)
       || (o.telco && telco !== o.telco) || (o.from && day < o.from) || (o.to && day > o.to)) return;
    total[ev.kind]++;
    bump(maps.gateway, gateway, ev.kind, cid);
    bump(maps.prefix, prefix, ev.kind, cid);
    bump(maps.day, day, ev.kind, cid);
    if(/^\d\d$/.test(hour)) bump(maps.hour, hour, ev.kind, cid);
  });
  const pct = (n, d)=> d ? +(100*n/d).toFixed(2) : null;
  const row = (g, withStock)=>{
    const r = { key:g.key, block:g.block, reactive:g.reactive, cids:g.cidSet.size,
      blockedCids:g.block_cids.size, reactiveCids:g.reactive_cids.size,
      blockShare:pct(g.block, total.block), reactiveShare:pct(g.reactive, total.reactive) };
    if(withStock){
      const known = g.key !== UNMAPPED;
      r.stock = known ? new Set([...g.stock, ...g.cidSet]).size : null;
      r.blockedPct = known ? pct(r.blockedCids, r.stock) : null;
      r.reactivePct = known ? pct(r.reactiveCids, r.stock) : null;
    }
    return r;
  };
  const byCount = (a, b)=> b.block - a.block || b.reactive - a.reactive || String(a.key).localeCompare(String(b.key));
  const empty = key => ({ key, block:0, reactive:0, cidSet:new Set(), block_cids:new Set(), reactive_cids:new Set() });
  const hours = Array.from({ length:24 }, (_, h)=>{
    const key = String(h).padStart(2, '0');
    return row(maps.hour.get(key) || empty(key), false);
  });
  const out = { total, minStock,
    gateway:Array.from(maps.gateway.values()).map(g=>row(g, true)).sort(byCount),
    prefix:Array.from(maps.prefix.values()).map(g=>row(g, true)).sort(byCount),
    hour:hours, day:Array.from(maps.day.values()).map(g=>row(g, false)).sort((a, b)=> a.key < b.key ? -1 : 1),
    options:{ gateway:Array.from(options.gateway).sort(), prefix:Array.from(options.prefix).sort(), telco:Array.from(options.telco).sort() } };
  const pick = (list, field, ok)=> list.reduce((best, r)=> (!ok || ok(r)) && r[field] > (best ? best[field] : 0) ? r : best, null);
  const top = kind => {
    const t = {};
    ['gateway', 'prefix', 'hour', 'day'].forEach(d=>{ const r = pick(out[d], kind); t[d] = r ? { key:r.key, count:r[kind] } : null; });
    // Tỷ lệ chỉ xét nhóm có kho đủ lớn, tránh 1/1 CID = 100% đứng đầu.
    const field = kind === 'block' ? 'blockedPct' : 'reactivePct';
    ['gateway', 'prefix'].forEach(d=>{
      const r = pick(out[d], field, x=> x.stock != null && x.stock >= minStock);
      t[d+'Rate'] = r ? { key:r.key, pct:r[field], cids:r[kind === 'block' ? 'blockedCids' : 'reactiveCids'], stock:r.stock } : null;
    });
    return t;
  };
  out.top = { block:top('block'), reactive:top('reactive') };
  return out;
}

/**
 * Đề xuất gọi theo thứ trong tuần: gateway / đầu số nào ít bị khoá so với lưu lượng.
 *
 * Mẫu số là SỐ CUỘC GỌI ĐẦY ĐỦ (từ cube: gatewayFailTimeline, dailyPrefixStats), không
 * phải kho CID hay mẫu ở luồng chính: gateway ít bị khoá có thể chỉ vì ít được dùng.
 * Nhóm dưới ngưỡng lưu lượng (minCalls) không được đề xuất — "0 khoá" ở đó là chưa đủ
 * quan sát, không phải an toàn. Chỉ tính những ngày có số cuộc gọi.
 * rate = lượt Block / 1.000 cuộc gọi. "Nên dùng" = dưới mức trung bình của phạm vi đó,
 * "nên tránh" = trên mức trung bình; nhóm sát trung bình không nằm ở cột nào.
 * Thứ trong tuần chỉ đáng tin khi có ≥ minDays ngày cùng thứ; ngày trong tháng tương tự:
 *   monthParts = đầu (1–10) / giữa (11–20) / cuối tháng (21–31), monthDays = từng ngày 1..31.
 * eventDays = những ngày ĐÃ CÓ lịch sử khoá số; ngày có cuộc gọi mà chưa có lịch sử bị bỏ,
 *   nếu không chúng thành "0 khoá" và kéo tỷ lệ xuống giả tạo.
 * calls = { gateway:[{key, day, calls}], prefix:[{key, day, calls}] } — prefix theo mapPrefix.
 * opts: { gatewayOf(cid, ev), prefixOf(cid), minCalls, minDays, top, from, to, eventDays }
 */
function computeCidCallingAdvice(events, calls, opts){
  const o = opts || {};
  const minCalls = o.minCalls != null ? o.minCalls : 2000;
  const minDays = o.minDays != null ? o.minDays : 3;
  const topN = o.top || 3;
  const gwOf = typeof o.gatewayOf === 'function' ? o.gatewayOf : (cid, ev)=> ev.routing;
  const pxOf = typeof o.prefixOf === 'function' ? o.prefixOf : mapPrefix;
  const covered = o.eventDays ? new Set(o.eventDays) : null;
  const inRange = day => day.length === 10 && !(o.from && day < o.from) && !(o.to && day > o.to)
    && (!covered || covered.has(day));
  const cells = { gateway:new Map(), prefix:new Map() };   // dim -> scope('all' | 0..6) -> key -> {calls, blocks}
  const cell = (dim, scope, key)=>{
    const m = cells[dim];
    if(!m.has(scope)) m.set(scope, new Map());
    const sm = m.get(scope);
    if(!sm.has(key)) sm.set(key, { key, calls:0, blocks:0 });
    return sm.get(key);
  };
  const monthPart = dom => dom <= 10 ? 0 : dom <= 20 ? 1 : 2;
  const scopesOf = day => { const dom = +day.slice(8, 10); return ['all', weekdayIndex(day), 'p' + monthPart(dom), 'd' + dom]; };
  const add = (dim, key, day, field, n)=>{
    if(!key) return;
    scopesOf(day).forEach(sc=>{ cell(dim, sc, key)[field] += n; });
  };
  const callDays = new Set();
  let blocks = 0;
  ['gateway', 'prefix'].forEach(dim=> ((calls && calls[dim]) || []).forEach(c=>{
    const day = String(c.day || ''), n = Number(c.calls) || 0;
    if(!inRange(day) || n <= 0) return;
    callDays.add(day);
    add(dim, String(c.key || ''), day, 'calls', n);
  }));
  (events||[]).forEach(ev=>{
    if(!ev || ev.kind !== 'block') return;
    const day = String(ev.ts || '').slice(0, 10);
    if(!callDays.has(day)) return;
    blocks++;
    const cid = normalizeCidNational(ev.cid);
    add('gateway', String(gwOf(cid, ev) || ''), day, 'blocks', 1);
    add('prefix', String(pxOf(cid) || ''), day, 'blocks', 1);
  });
  const daysByScope = new Map();
  callDays.forEach(d=> scopesOf(d).forEach(sc=> daysByScope.set(sc, (daysByScope.get(sc)||0) + 1)));
  const group = (scope, label, extra)=>{ const days = daysByScope.get(scope) || 0;
    return Object.assign({ label, days, reliable:days >= minDays }, extra, scopeOut(scope)); };
  const rank = (dim, scope)=>{
    const list = Array.from(((cells[dim].get(scope)) || new Map()).values())
      .filter(c=> c.calls >= minCalls)
      .map(c=>({ key:c.key, calls:c.calls, blocks:c.blocks, rate:+(1000*c.blocks/c.calls).toFixed(3) }));
    const sumCalls = list.reduce((t, x)=> t + x.calls, 0), sumBlocks = list.reduce((t, x)=> t + x.blocks, 0);
    const avg = sumCalls ? +(1000*sumBlocks/sumCalls).toFixed(3) : null;
    const best = list.filter(x=> x.rate < avg).sort((a, b)=> a.rate - b.rate || b.calls - a.calls).slice(0, topN);
    const worst = list.filter(x=> x.rate > avg).sort((a, b)=> b.rate - a.rate || b.calls - a.calls).slice(0, topN);
    return { best, worst, avg, eligible:list.length };
  };
  const scopeOut = scope => ({ gateway:rank('gateway', scope), prefix:rank('prefix', scope) });
  const WD = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
  const weekdays = [1, 2, 3, 4, 5, 6, 0].map(wd=> group(wd, WD[wd], { weekday:wd }));
  const monthParts = ['Đầu tháng (1–10)', 'Giữa tháng (11–20)', 'Cuối tháng (21–31)'].map((label, i)=> group('p' + i, label, { part:i }));
  const monthDays = Array.from({ length:31 }, (_, i)=> group('d' + (i + 1), 'Ngày ' + (i + 1), { day:i + 1 }));
  return { overall:scopeOut('all'), weekdays, monthParts, monthDays, days:callDays.size, blocks, minCalls, minDays };
}

/* "Thêm CID có làm giảm khoá thật không?" Mỗi điểm = (gateway hoặc đầu số) × ngày:
   x = cuộc gọi / CID có gọi, y = lượt khoá / 1.000 cuộc. Không dùng % CID bị khoá vì nó
   luôn giảm khi kho to ra (B/N = B/C × C/N) — chỉ là chia đều, không phải giảm khoá.
   calls: như computeCidCallingAdvice (số cuộc đầy đủ từ cube); rows: dòng CDR để đếm CID có gọi. */
function computeCidLoadLock(events, calls, rows, opts){
  const o = opts || {};
  const dim = o.dim === 'prefix' ? 'prefix' : 'gateway';
  const minCalls = o.minCalls != null ? o.minCalls : 100;
  const minPoints = o.minPoints != null ? o.minPoints : 15;
  const gwOf = typeof o.gatewayOf === 'function' ? o.gatewayOf : (cid, ev)=> ev.routing;
  const pxOf = typeof o.prefixOf === 'function' ? o.prefixOf : mapPrefix;
  const keyOf = (cid, rec)=> String((dim === 'prefix' ? pxOf(cid) : gwOf(cid, rec)) || '');
  const covered = o.eventDays ? new Set(o.eventDays) : null;
  const inRange = day => day.length === 10 && !(o.from && day < o.from) && !(o.to && day > o.to)
    && (!covered || covered.has(day));
  const cells = new Map();
  ((calls && calls[dim]) || []).forEach(c=>{
    const key = String(c.key || ''), day = String(c.day || ''), n = Number(c.calls) || 0;
    if(!key || n <= 0 || !inRange(day)) return;
    const k = key + '\u0001' + day;
    if(!cells.has(k)) cells.set(k, { key, day, calls:0, cids:new Set(), blocks:0 });
    cells.get(k).calls += n;
  });
  const at = (cid, rec, day)=> cells.get(keyOf(cid, rec) + '\u0001' + day);
  (rows||[]).forEach(r=>{
    const cid = normalizeCidNational(r && r.caller_id_number);
    const c = cid && at(cid, r, String(r.date || dateKey(r.start_stamp)));
    if(c) c.cids.add(cid);
  });
  (events||[]).forEach(ev=>{
    if(!ev || ev.kind !== 'block') return;
    const cid = normalizeCidNational(ev.cid);
    const c = cid && at(cid, ev, String(ev.ts || '').slice(0, 10));
    if(c) c.blocks++;
  });
  const all = Array.from(cells.values());
  const points = all.filter(c=> c.calls >= minCalls && c.cids.size > 0)
    .map(c=>({ key:c.key, day:c.day, calls:c.calls, cids:c.cids.size, blocks:c.blocks,
               load:c.calls / c.cids.size, rate:1000 * c.blocks / c.calls }))
    .sort((a, b)=> a.key < b.key ? -1 : a.key > b.key ? 1 : a.day < b.day ? -1 : 1);
  const n = points.length, sum = a => a.reduce((t, v)=> t + v, 0);
  const rank = a => {   // hạng trung bình cho giá trị trùng (nhiều ngày 0 khoá)
    const idx = a.map((v, i)=> [v, i]).sort((p, q)=> p[0] - q[0]), r = new Array(a.length);
    for(let i = 0; i < idx.length;){
      let j = i; while(j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for(let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
      i = j + 1;
    }
    return r;
  };
  const pearson = (a, b)=>{
    const ma = sum(a) / a.length, mb = sum(b) / b.length;
    let ab = 0, aa = 0, bb = 0;
    a.forEach((v, i)=>{ ab += (v - ma) * (b[i] - mb); aa += (v - ma) ** 2; bb += (b[i] - mb) ** 2; });
    return aa && bb ? ab / Math.sqrt(aa * bb) : null;
  };
  const xs = points.map(p=> p.load), ys = points.map(p=> p.rate);
  const rho = n >= 3 ? pearson(rank(xs), rank(ys)) : null;
  // Xu hướng y = a + b·ln(x): trục x vẽ thang log nên đường thẳng trên hình.
  const lx = xs.map(Math.log), mx = n ? sum(lx) / n : 0, my = n ? sum(ys) / n : 0;
  let sxy = 0, sxx = 0;
  lx.forEach((v, i)=>{ sxy += (v - mx) * (ys[i] - my); sxx += (v - mx) ** 2; });
  const slope = sxx ? sxy / sxx : 0;
  const fitAt = x => my + slope * (Math.log(x) - mx);
  const totalCalls = sum(points.map(p=> p.calls)), totalBlocks = sum(points.map(p=> p.blocks));
  const meanRate = totalCalls ? 1000 * totalBlocks / totalCalls : 0;
  const gm = new Map();
  points.forEach(p=>{
    let g = gm.get(p.key);
    if(!g) gm.set(p.key, g = { key:p.key, days:0, calls:0, cidDays:0, blocks:0, resid:0 });
    g.days++; g.calls += p.calls; g.cidDays += p.cids; g.blocks += p.blocks; g.resid += p.rate - fitAt(p.load);
  });
  const groups = Array.from(gm.values()).map(g=>({ key:g.key, days:g.days, calls:g.calls, cidDays:g.cidDays, blocks:g.blocks,
    load:g.calls / g.cidDays, rate:1000 * g.blocks / g.calls, perCid:g.blocks / g.cidDays,
    // độ lệch khỏi đường xu hướng, tính theo phần của mức trung bình: +0,4 = khoá nhiều hơn 40% so với tải giải thích
    residual:meanRate ? g.resid / g.days / meanRate : 0 }));
  const steady = groups.filter(g=> g.days >= 3);
  const above = steady.filter(g=> g.residual >= 0.3).sort((a, b)=> b.residual - a.residual);
  const hiLoad = groups.slice().sort((a, b)=> b.load - a.load)[0] || null;
  const withBlocks = steady.filter(g=> g.blocks > 0).sort((a, b)=> b.perCid - a.perCid);
  let decomp = null;
  if(withBlocks.length >= 2){
    const hi = withBlocks[0], lo = withBlocks[withBlocks.length - 1];
    const loadRatio = hi.load / lo.load, rateRatio = hi.rate / lo.rate;
    decomp = { hi:hi.key, lo:lo.key, total:hi.perCid / lo.perCid, loadRatio, rateRatio,
               main:Math.abs(Math.log(loadRatio)) >= Math.abs(Math.log(rateRatio)) ? 'load' : 'rate' };
  }
  const verdict = !n ? 'nodata' : !totalBlocks ? 'noblocks' : n < minPoints ? 'few'
    : rho == null ? 'flat' : rho >= 0.3 ? 'up' : rho <= -0.3 ? 'down' : 'flat';
  const strength = rho == null ? null : Math.abs(rho) >= 0.5 ? 'mạnh' : Math.abs(rho) >= 0.3 ? 'vừa' : 'yếu';
  return { dim, points, n, excluded:all.length - n, minCalls, minPoints, rho, strength,
           fit:{ a:my - slope * mx, b:slope }, perDoubling:slope * Math.LN2, meanRate,
           groups, above, hiLoad, decomp, verdict, totalBlocks };
}

// ==========================================================================
// Xuất ra: gán vào global (self trong worker, window/globalThis trong trang)
// + module.exports cho Node test.
// ==========================================================================
const __exports = {
  UI_LABELS, statusLabel, UIFormat,
  localISODate, localISODateTime,
  retryTimestamp, retryDelayBucket,
  mapPrefix,
  Fail_Hangup_cause, NonSystemFailure_Hangup_cause, NoAnswer_Hangup_cause, Cancelled_Hangup_cause,
  HANGUP_CAUSE_INFO, hangupCauseInfo, FAIL_ORIGIN_GROUPS, failOriginOf, failOriginByGateway, hangupLabel,
  isConnectedStrict, CONN_TYPES, emptyConnCounts,
  classifyCall, dateKey, normalizeCallDirection,
  normalizeTelcoName, getTelco, isLikelyPhoneNumber,
  normalizeHeaderKey, CSV_HEADER_ALIASES, NUMERIC_FIELDS, toNumberLoose, pad2,
  normalizeTimestamp, addSecondsToStamp, hash32,
  createNormalizeContext, normalizeCallRecord, normalizeCallRecords,
  enrichData, filterData, filterCallDetails, queryCallDetails, dedupByUUID,
  __aggCache, __getAgg, __getAggIfPresent, downsampleSeriesMax, downsampleSeriesMin,
  METRIC_GLOSSARY, glossaryForTitle,
  computeCidErrorCells, summarizeCidErrors, computeCallCounts, computeASRExcludingFail, computeConnectRate, computeBillsecMetrics, computeDestinationQualityMetrics, computeRequiredColumnHealth, computeTimeAnomalyMetrics, computeOperationalAlerts, computeOperationalReport, computeOperationalCommentary, computeOperationalInsights, computeOperationalExtras, computeOperationalTabExtras, computeOperationalRowExtras, computeCidReportAnalysis, HANGUP_CAUSE_HINTS, aggregateOverview, aggByPrefix, minutesPerDay,
  computeRetryPattern, retryAggregate, computeAccountKPIs, computeTopDest, aggDestTelcoShare, aggDestTelcoDaily, aggTelcoConnBreakdown, weekdayIndex, computeTimeHeatmap, computeAnswerRateByAccountPerDay, computeGoldenHours, computeDailyPrefixStats, computeAgentPerf, computeCallbackStats, computeAttemptStats, computeHangupDuration, computeCallDistributions, CALL_DIST_MAX_SEC, CALL_DIST_SHORT, HANGUP_DURATION_BINS, HANGUP_DURATION_EDGES, HANGUP_DURATION_MAX_SEC, excelCellMatch, rowPassesColFilters, computeGatewayByAccount, computeGatewayFail, computeGatewayMinutes, computeGatewayHangupCause, computeGatewayFailTimeline, computeGatewayBlockReconcile, currentCidBlocked, countCurrentPausedCids,
  billedSecondsOf, roundMoney, billingPeriodKey, billingRows, computeBilling, computeBillingForecast, resolveDateRangePreset, __ccuIntervals, __computeConcurrency, computeCcuByTelco, filterWindowSec,
  CID_DEAD_AFTER_MIN, CID_WARN_AFTER_MIN, parseEventTs, cidStateKey, buildCidTimeline, mergeIntervalsMs,
  computeCidDutyCycle, computeCidAvailability, computeBlockMttr, kmMedianRecoveryMin,
  computeCidRecoverySurvival, computeCidReblockStats, computeCidInventoryTrend,
  CID_PREFIX_UNGROUPED, defaultCidPrefixGroups, validateCidPrefixGroups, cidPrefixKey, computeCidDailyCalls,
  computeCidActionQueue, computeCidDimensionComparison, computeCidEventBreakdown, computeCidCallingAdvice, computeCidLoadLock, cidRiskRecommendation,
  normalizeCidNational, deriveRoutingAccountMap, telcoBlockCode, filterCidScope,
  buildCidCoverage, computeRoutingLeaks,
  computeBlockPressure, computeBlockBursts, computeDeadNumberLoss,
  computeLoadVsBlockRisk, computeBlockPrecursors,
  computeBlockSignalPatterns, buildPrecursorWindows,
  countActiveDays, computeSignalsByAccount,
  buildCube, buildLlmContext,
  makeRowFactory,
  slimTopDest, slimCallbackStats, slimConcurrency, slimCubeForTransfer,
  slimRetryPattern, retryEventRows, retryRepeatedCount,
  isCanonicalStamp, stampToMs
};
for (const k in __exports) { if (!(k in root)) root[k] = __exports[k]; }
if (typeof module !== 'undefined' && module.exports) module.exports = __exports;

})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this));
