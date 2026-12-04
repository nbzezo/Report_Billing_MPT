// Máy chủ MPT giả lập cho bộ so (đợt 2): không bao giờ gọi MPT thật khi kiểm tra.
// Dùng: import { startMock } from './mock_mpt.mjs'; const mock = await startMock(); mock.url; mock.close()
// Hoặc chạy riêng: node mock_mpt.mjs [cổng]
//
// Giả lập đúng những gì MptClient/gateway_map/routing_events đọc:
//   POST /user/checkAuthen           đăng nhập (sai mật khẩu -> trang login, HTTP 200 như MPT thật)
//   GET  /calldata/filter            danh sách tài khoản (<select name="account_id">)
//   POST /calldata/filter            lưu bộ lọc vào phiên (MPT giữ bộ lọc trong phiên)
//   GET  /calldata/export            CSV CDR theo bộ lọc của phiên
//   GET  /routing/monitoring         link /routing/cids/<id> (tên routing ~ tên tài khoản)
//   GET  /routing/exportCid/<id>     .xlsx CID/Gateway (id lạ -> trang HTML)
//   GET  /routing/reports            <select name="routing_id">
//   POST /routing/reports            bảng sự kiện Block/Reactive của một ngày
// Chưa đăng nhập: GET chuyển hướng 302 tới /user (trang login), POST trả trang login.
// Dữ liệu sinh tất định theo (tài khoản, ngày) nên hai máy chủ gọi lần lượt nhận y hệt nhau.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');

export const USERS = {
  // CSV có cột Direction (chế độ "native").
  mock: { password: 'mock-pass', direction: true, accounts: [
    ['501', 'HNI_IMAP_DIDONG_PS3'], ['502', 'Công ty Ánh Dương'], ['503', ' Chi nhánh  Đà Nẵng ']] },
  // CSV không có cột chiều gọi: máy chủ phải tải hai lần (outbound=1/2) rồi gắn nhãn ("split").
  nodir: { password: 'mock-pass', direction: false, accounts: [['601', 'Kho Hàng'], ['602', 'Bán Lẻ, "Sỉ"']] },
};
const LOGIN_PAGE = '<html><body><form action="/user/checkAuthen"><input name="username_softswitch">'
  + '<input type="password" name="password_softswitch"></form></body></html>';

// Băm tất định nhỏ (FNV-1a) -> số giả ngẫu nhiên.
function hash(text) {
  let h = 0x811c9dc5;
  for (const ch of text) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}
function* days(from, to) {
  for (let d = new Date(from + 'T00:00:00Z'); d <= new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) yield d.toISOString().slice(0, 10);
}
const pad = n => String(n).padStart(2, '0');
function csvCell(v) {
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** Các cuộc gọi của một tài khoản trong một ngày (có cả ca biên: thiếu UUID, số có dấu phẩy, giờ dạng khác). */
function callsFor(user, account, name, day) {
  const n = hash(`${user}|${account}|${day}`) % 23;
  const telcos = ['Viettel', 'MOBI', 'vina', '', 'Cố định'];
  const causes = ['NORMAL_CLEARING', 'NORMAL_CLEARING', 'NO_ANSWER', 'USER_BUSY', 'CALL_REJECTED', ''];
  const out = [];
  for (let i = 0; i < n; i++) {
    const h = hash(`${account}|${day}|${i}`);
    const hh = h % 24, mm = (h >>> 5) % 60, ss = (h >>> 11) % 60;
    const outbound = (h >>> 3) % 4 !== 0;
    const cause = causes[(h >>> 7) % causes.length];
    const duration = (h >>> 9) % 5 === 0 ? 0 : (h >>> 13) % 1500;
    const billsec = cause === 'NORMAL_CLEARING' && duration ? Math.max(0, duration - (h % 15)) : 0;
    let start = `${day} ${pad(hh)}:${pad(mm)}:${pad(ss)}`;
    if (i === 3) start = `${day.slice(5, 7)}/${day.slice(8, 10)}/${day.slice(0, 4)} ${pad(hh)}:${pad(mm)}`; // m/d/Y H:M
    if (i === 4) start = `${day}T${pad(hh)}:${pad(mm)}:${pad(ss)}`;
    const answer = billsec ? `${day} ${pad(hh)}:${pad(mm)}:${pad(ss)}` : '';
    out.push({
      uuid: i % 7 === 5 ? '' : `${user}-${account}-${day}-${i}`, // thiếu UUID -> máy chủ tự sinh "gen-..."
      account, name: i % 5 === 1 ? '' : name,
      caller: `09${String(h % 100000000).padStart(8, '0')}`, dest: i % 9 === 2 ? '+84 912 345 678' : `03${String((h >>> 2) % 100000000).padStart(8, '0')}`,
      direction: outbound ? 'Outbound' : 'Inbound', calltype: outbound ? 'External' : 'Internal',
      start, answer, end: i % 11 === 6 ? '' : `${day} ${pad(hh)}:${pad(mm)}:${pad(ss)}`,
      duration: i % 13 === 8 ? '1,234' : duration, billsec, cause, telco: telcos[(h >>> 4) % telcos.length],
      mos: billsec ? ((h % 300) / 100 + 1.5).toFixed(2) : '', note: i % 6 === 0 ? 'ghi chú, "có ngoặc"' : '',
    });
  }
  // Hai dòng thiếu UUID trùng mọi trường: phải thành gen-...-1 và gen-...-2.
  if (n > 10) out.push({ ...out[5], uuid: '' }, { ...out[5], uuid: '' });
  return out;
}

function exportCsv(user, filter) {
  const conf = USERS[user];
  const header = ['UUID', 'Account ID', 'Account Name', 'Caller ID Number', 'Destination Number', ...(conf.direction ? ['Direction'] : []),
    'Call Type', 'Start Stamp', 'Answer Stamp', 'End Stamp', 'Duration', 'Billsec', 'Hangup Cause', 'Telco', 'MOS', 'Ghi chú'];
  const lines = [header.join(',')];
  const accounts = conf.accounts.filter(([id]) => !filter.account_id || filter.account_id === '0' || filter.account_id === id);
  for (const day of (filter.from_day && filter.to_day ? days(filter.from_day, filter.to_day) : [])) {
    for (const [id, name] of accounts) {
      for (const c of callsFor(user, id, name, day)) {
        if (filter.outbound === '1' && c.direction !== 'Outbound') continue;
        if (filter.outbound === '2' && c.direction !== 'Inbound') continue;
        lines.push([c.uuid, c.account, c.name, c.caller, c.dest, ...(conf.direction ? [c.direction] : []), c.calltype, c.start, c.answer,
          c.end, c.duration, c.billsec, c.cause, c.telco, c.mos, c.note].map(csvCell).join(','));
      }
    }
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// ------------------------------------------------------------------ xlsx tối thiểu (zip "stored")
function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8'), fname = Buffer.from(name, 'utf8'), crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(fname.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(fname.length, 28); dir.writeUInt32LE(offset, 42);
    parts.push(local, fname, data); central.push(dir, fname);
    offset += 30 + fname.length + data.length;
  }
  const size = central.reduce((s, b) => s + b.length, 0), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}
const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Bảng CID dùng shared string, ô số thô và ô thiếu (không có r) để thử đủ nhánh đọc xlsx. */
function routingXlsx(rid) {
  const header = ['Position', 'Gateway', 'CID', 'Status', 'Viettel', 'Mobi', 'Vina', 'Other', 'Desc', 'Notes'];
  const shared = [], sid = s => { let i = shared.indexOf(s); if (i < 0) { shared.push(s); i = shared.length - 1; } return i; };
  const rows = [header];
  const n = 4 + hash(rid) % 6;
  for (let i = 0; i < n; i++) {
    const h = hash(`${rid}|${i}`);
    const cid = i === 0 ? '842471060319' : i === 1 ? '0912 345 678' : `09${String(h % 100000000).padStart(8, '0')}`; // 0912345678 trùng giữa các routing
    rows.push([String(i + 1), `GW_${rid}_${h % 3}`, cid, 'ON', h % 2 ? 'PAUSE' : 'ON', 'ON', h % 5 ? 'ON' : '', 'ON', '', i === 2 ? 'Block VT by Verifier CID at 09-08 08:45:52<br/>' : '']);
  }
  rows.push(['', '', '', '', '', '', '', '', '', '']); // dòng trống
  const col = i => String.fromCharCode(65 + i);
  const body = rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((v, ci) => {
    if (v === '') return '';
    if (ci === 2 && /^\d+$/.test(v)) return `<c r="${col(ci)}${ri + 1}"><v>${v}</v></c>`;
    if (ci === 0 && ri > 0) return `<c r="${col(ci)}${ri + 1}" t="n"><v>${v}</v></c>`;
    if (ci % 2) return `<c r="${col(ci)}${ri + 1}" t="s"><v>${sid(v)}</v></c>`;
    return `<c r="${col(ci)}${ri + 1}" t="inlineStr"><is><r><t>${xmlEsc(v.slice(0, 2))}</t></r><r><t xml:space="preserve">${xmlEsc(v.slice(2))}</t></r></is></c>`;
  }).join('') + '</row>').join('');
  const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  return zip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${ns}"><sheetData>${body}</sheetData></worksheet>`,
    'xl/sharedStrings.xml': `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="${ns}">${shared.map(s => `<si><t>${xmlEsc(s)}</t></si>`).join('')}</sst>`,
  });
}

// ------------------------------------------------------------------ routing reports
const ROUTINGS = [['6151', 'HNI_IMAP_DIDONG_PS3'], ['6152', 'cong ty anh duong'], ['6153', 'Routing không khớp'], ['6154', 'HNI_Kho_Hang']];
function reportRows(day) {
  const rows = [];
  const n = hash(day) % 9;
  for (let i = 0; i < n; i++) {
    const h = hash(`${day}|ev|${i}`);
    const [, rname] = ROUTINGS[h % ROUTINGS.length];
    const block = h % 3 !== 0;
    const ts = `${day} ${pad(h % 24)}:${pad((h >>> 5) % 60)}:00`;
    const notes = block ? `Block ${['VT', 'VN', 'mobi'][h % 3]} by Verifier CID at ${day.slice(5)} ${pad(h % 24)}:00:00`
      : `ReActive VT because call success to 0982389107 at ${day.slice(5)} 10:00:00`;
    rows.push([String(i + 1), rname, i % 4 === 1 ? '84 2471060319' : `09${String(h % 100000000).padStart(8, '0')}`, ts, notes, block ? 'Block' : 'ReActive']);
    if (i === 2) rows.push([String(i + 2), rname, rows.at(-1)[2], ts, notes + ' (lặp)', block ? 'Block' : 'ReActive']); // trùng khóa -> bỏ
  }
  rows.push(['x', 'R', '', ts0(day), 'thiếu CID', 'Block'], ['y', 'R', '0911', ts0(day), 'loại lạ', 'Khác']);
  return rows;
}
const ts0 = day => `${day} 00:00:00`;

// ------------------------------------------------------------------ máy chủ
function multipart(body) {
  const fields = {};
  for (const m of body.toString('utf8').matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)) fields[m[1]] = m[2];
  return fields;
}

export function startMock(port = 0) {
  const sessions = new Map();
  let next = 1;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://mock');
      const sid = /(?:^|;\s*)sid=(\d+)/.exec(req.headers.cookie || '')?.[1];
      const session = sid && sessions.get(sid);
      const send = (status, type, data, headers = {}) => { res.writeHead(status, { 'Content-Type': type, ...headers }); res.end(data); };
      const html = data => send(200, 'text/html; charset=utf-8', data);
      if (url.pathname === '/user/checkAuthen' && req.method === 'POST') {
        const f = multipart(body);
        const user = USERS[f.username_softswitch];
        if (!user || user.password !== f.password_softswitch) return html(LOGIN_PAGE);
        const id = String(next++);
        sessions.set(id, { user: f.username_softswitch, filter: {} });
        return send(200, 'text/html; charset=utf-8', '<html>Trang chủ</html>', { 'Set-Cookie': `sid=${id}; Path=/; HttpOnly` });
      }
      if (url.pathname === '/user') return html(LOGIN_PAGE);
      if (!session) return req.method === 'GET' ? send(302, 'text/html', '', { Location: '/user' }) : html(LOGIN_PAGE);
      const conf = USERS[session.user];
      if (url.pathname === '/calldata/filter' && req.method === 'GET') {
        return html('<form><select class="x" name="account_id" id="a"><option value="0">Tất cả</option>'
          + conf.accounts.map(([id, name]) => `<option value="${id}" data-x="1">${name}</option>`).join('') + '</select></form>');
      }
      if (url.pathname === '/calldata/filter' && req.method === 'POST') { session.filter = multipart(body); return html('<html>Đã lọc</html>'); }
      if (url.pathname === '/calldata/export') return send(200, 'text/csv; charset=utf-8', exportCsv(session.user, session.filter));
      if (url.pathname === '/routing/monitoring') {
        return html('<html>' + ROUTINGS.map(([id, name]) => `<h5> <a class="r" href="${id === '6152' ? 'https://mpt.example/' : '/'}routing/cids/${id}${id === '6152' ? '?tab=1' : ''}">  ${name}\n</a> </h5>`).join('')
          + '<a href="/routing/cids/6151">trùng</a></html>');
      }
      const cids = /^\/routing\/exportCid\/(\d+)$/.exec(url.pathname);
      if (cids) {
        if (cids[1] === '6151') return send(200, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fs.readFileSync(path.join(repo, 'tests', 'fixtures', 'routing_export_6151.xlsx')));
        if (!ROUTINGS.some(([id]) => id === cids[1])) return html('<html>Không tìm thấy routing</html>');
        return send(200, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', routingXlsx(cids[1]));
      }
      if (url.pathname === '/routing/reports' && req.method === 'GET') {
        return html('<select name="routing_id"><option value="0">Tất cả</option>' + ROUTINGS.map(([id, n]) => `<option value="${id}">${n}</option>`).join('') + '</select>');
      }
      if (url.pathname === '/routing/reports' && req.method === 'POST') {
        const day = multipart(body).from_day || '';
        return html('<table><tr><th>ID</th></tr>' + reportRows(day).map(r => '<tr>' + r.map(c => `<td class="c"> ${xmlEsc(c)} </td>`).join('') + '</tr>').join('') + '</table>');
      }
      send(404, 'text/html', 'not found');
    });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(r => server.close(r)),
  })));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const m = await startMock(Number(process.argv[2] || 0));
  console.log(m.url);
}
