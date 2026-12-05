//! Bảng CDR theo cột: chuỗi lặp lại chỉ lưu một lần (chỉ số u32), mốc thời gian là
//! giây ngây thơ, số là f64. Tương đương mảng dòng đã `enrichData` của analytics-worker.js.

use crate::js;
use crate::rules::{self, Conn};
use crate::time;
use indexmap::IndexSet;
use rusqlite::{Connection, OpenFlags, types::ValueRef};
use rustc_hash::{FxBuildHasher, FxHashMap};
use serde_json::{Map, Value, json};
use std::ops::Range;

pub const NONE: u32 = u32::MAX;
pub const STAMP_NULL: i64 = i64::MIN;
/// Chuỗi thời gian không đúng khuôn: chuỗi gốc nằm trong `stamp_other`.
pub const STAMP_OTHER: i64 = i64::MIN + 1;
/// SQLite không lưu NaN (đổi thành NULL), nên một NaN riêng đánh dấu NULL là an toàn.
const NULL_REAL: u64 = 0x7ff8_dead_0000_0001;

/// Cột chữ, theo chỉ số trong `Table::text`.
pub const ACCOUNT_ID: usize = 0;
pub const ACCOUNT_NAME: usize = 1;
pub const CALLER: usize = 2;
pub const DEST: usize = 3;
pub const ANI: usize = 4;
pub const DIRECTION: usize = 5;
pub const CALLTYPE: usize = 6;
pub const HANGUP: usize = 7;
pub const TELCO: usize = 8;
/// Cột số, theo chỉ số trong `Table::reals`.
pub const DURATION: usize = 0;
pub const BILLSEC: usize = 1;
/// Mốc thời gian, theo chỉ số trong `Table::stamps`.
pub const START: usize = 0;
pub const ANSWER: usize = 1;
pub const END: usize = 2;

/// Cột đọc từ DB (= COLUMNS của analytics-worker.js trừ `gateway`, cột mà enrichData luôn ghi đè).
pub const SELECT: &str = "uuid,account_id,account_name,caller_id_number,destination_number,ani,direction,calltype,\
start_stamp,answer_stamp,end_stamp,duration,billsec,hangup_cause,status_code,telco,mos,quality_pct,jitter_min,\
jitter_max,jitter_loss_rate,packet_count,skip_packet_count,rtcp_packet_count,rtcp_rtt";
const TEXT_SQL_COLUMNS: [(usize, usize); 9] = [
    (ACCOUNT_ID, 1),
    (ACCOUNT_NAME, 2),
    (CALLER, 3),
    (DEST, 4),
    (ANI, 5),
    (DIRECTION, 6),
    (CALLTYPE, 7),
    (HANGUP, 13),
    (TELCO, 15),
];
const REAL_SQL_COLUMNS: [usize; 12] = [11, 12, 14, 16, 17, 18, 19, 20, 21, 22, 23, 24];
const REAL_NAMES: [&str; 12] = [
    "duration",
    "billsec",
    "status_code",
    "mos",
    "quality_pct",
    "jitter_min",
    "jitter_max",
    "jitter_loss_rate",
    "packet_count",
    "skip_packet_count",
    "rtcp_packet_count",
    "rtcp_rtt",
];

/// Chuỗi lặp lại (tài khoản, số gọi, số đích, mã kết thúc...) chỉ lưu một lần.
#[derive(Default, Clone)]
pub struct Strings(pub IndexSet<Box<str>, FxBuildHasher>);
impl Strings {
    pub fn id(&mut self, s: &str) -> u32 {
        match self.0.get_index_of(s) {
            Some(i) => i as u32,
            None => self.0.insert_full(s.into()).0 as u32,
        }
    }
    pub fn get(&self, id: u32) -> &str {
        if id == NONE { "" } else { &self.0[id as usize] }
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
}

/// Một dòng gateway_cids: gateway/routing theo CID gọi ra.
#[derive(Clone)]
pub struct Gateway {
    pub gateway: u32,
    pub routing_name: u32,
    /// JSON.parse(telco_status_json || '{}'), lỗi -> {}.
    pub status: Value,
}
impl Gateway {
    /// = String(stt[key] || '').toUpperCase() khi stt là object; còn lại ''.
    pub fn declared(&self, key: &str) -> String {
        match &self.status {
            Value::Object(m) if js::truthy(m.get(key)) => {
                js::to_js_string(m.get(key)).to_uppercase()
            }
            _ => String::new(),
        }
    }
}

#[derive(Default)]
pub struct Table {
    pub s: Strings,
    pub uuid: Vec<u128>,
    pub uuid_other: FxHashMap<u32, u32>,
    pub text: [Vec<u32>; 9],
    pub stamps: [Vec<i64>; 3],
    pub stamp_other: FxHashMap<(u32, u8), u32>,
    pub reals: [Vec<f64>; 12],
    // --- enrichData ---
    pub enriched: bool,
    pub gateways: Vec<Gateway>,
    pub gw: Vec<u32>,
    pub prefix: Vec<u8>,
    pub conn: Vec<Conn>,
    pub dir: Vec<u8>,
    // --- suy ra, dựng ở `finish` ---
    trimmed: Vec<u32>,
    pub unknown: u32,
    /// r.date của từng dòng, dạng chỉ số trong `days` (vài chục ngày khác nhau).
    pub day: Vec<u16>,
    pub days: Vec<String>,
}

fn parse_uuid(s: &str) -> Option<u128> {
    let b = s.as_bytes();
    if b.len() != 36 || [8, 13, 18, 23].iter().any(|&i| b[i] != b'-') {
        return None;
    }
    let mut v = 0u128;
    for (i, &c) in b.iter().enumerate() {
        if [8, 13, 18, 23].contains(&i) {
            continue;
        }
        let d = match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            _ => return None,
        };
        v = (v << 4) | u128::from(d);
    }
    Some(v)
}
fn uuid_string(v: u128) -> String {
    let h = format!("{v:032x}");
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

pub fn open(db_path: &str) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // Chờ như Store::connect: không có thì đọc báo cáo lúc đang lưu CID/sắp lại DB báo ngay "database is locked".
    db.busy_timeout(std::time::Duration::from_secs(30))?;
    Ok(db)
}

impl Table {
    fn intern(&mut self, v: ValueRef) -> u32 {
        match v {
            ValueRef::Null => NONE,
            ValueRef::Text(t) | ValueRef::Blob(t) => self.s.id(&String::from_utf8_lossy(t)),
            ValueRef::Integer(i) => self.s.id(&i.to_string()),
            ValueRef::Real(f) => self.s.id(&js::number_string(f)),
        }
    }
    fn real(v: ValueRef) -> f64 {
        match v {
            ValueRef::Real(f) => f,
            ValueRef::Integer(i) => i as f64,
            ValueRef::Text(t) => std::str::from_utf8(t)
                .ok()
                .and_then(|s| js::trim(s).parse().ok())
                .unwrap_or(f64::NAN),
            _ => f64::from_bits(NULL_REAL),
        }
    }
    pub fn len(&self) -> usize {
        self.uuid.len()
    }

    /// Một truy vấn `SELECT … WHERE {where} ORDER BY start_stamp, rowid` (ADR-010: thứ tự dòng trùng giờ cố định, như analytics-worker.js).
    /// Không đếm trước: lọc theo nhà mạng/chiều gọi không dùng được index nên COUNT tốn bằng cả truy vấn.
    pub fn query(db: &Connection, where_sql: &str, values: &[String]) -> rusqlite::Result<Table> {
        let mut t = Self::query_with(db, where_sql, values, "", 0)?;
        t.text.iter_mut().for_each(Vec::shrink_to_fit);
        t.uuid.shrink_to_fit();
        t.stamps.iter_mut().for_each(Vec::shrink_to_fit);
        t.reals.iter_mut().for_each(Vec::shrink_to_fit);
        Ok(t)
    }

    /// Như `query`, thêm `tail` sau ORDER BY (vd. LIMIT/OFFSET) và số dòng dự kiến để cấp sẵn bộ nhớ.
    pub fn query_with(
        db: &Connection,
        where_sql: &str,
        values: &[String],
        tail: &str,
        n: usize,
    ) -> rusqlite::Result<Table> {
        let mut t = Table::default();
        t.text.iter_mut().for_each(|c| c.reserve_exact(n));
        t.uuid.reserve_exact(n);
        t.stamps.iter_mut().for_each(|c| c.reserve_exact(n));
        t.reals.iter_mut().for_each(|c| c.reserve_exact(n));
        let mut telco_memo: FxHashMap<u32, u32> = FxHashMap::default();
        let mut stmt = db.prepare(&format!(
            "SELECT {SELECT} FROM call_records WHERE {where_sql} ORDER BY start_stamp, rowid{tail}"
        ))?;
        let mut rows = stmt.query(rusqlite::params_from_iter(values))?;
        while let Some(r) = rows.next()? {
            let i = t.uuid.len() as u32;
            let uuid = r.get_ref(0)?;
            match match uuid {
                ValueRef::Text(b) => std::str::from_utf8(b).ok().and_then(parse_uuid),
                _ => None,
            } {
                Some(v) => t.uuid.push(v),
                None => {
                    let id = t.intern(uuid);
                    t.uuid_other.insert(i, id);
                    t.uuid.push(0);
                }
            }
            for (col, sql) in TEXT_SQL_COLUMNS {
                let v = t.intern(r.get_ref(sql)?);
                let v = if col == TELCO {
                    // = out.telco = normalizeTelcoName(out.telco)
                    match telco_memo.get(&v) {
                        Some(&n) => n,
                        None => {
                            let name = rules::normalize_telco(t.s.get(v));
                            let n = t.s.id(&name);
                            telco_memo.insert(v, n);
                            n
                        }
                    }
                } else {
                    v
                };
                t.text[col].push(v);
            }
            for (k, col) in [8usize, 9, 10].into_iter().enumerate() {
                let stamp = match r.get_ref(col)? {
                    ValueRef::Null => STAMP_NULL,
                    v => match std::str::from_utf8(v.as_bytes().unwrap_or(&[]))
                        .ok()
                        .filter(|_| matches!(v, ValueRef::Text(_)))
                        .and_then(time::parse_stamp)
                    {
                        Some(s) => s,
                        None => {
                            let id = t.intern(v);
                            t.stamp_other.insert((i, k as u8), id);
                            STAMP_OTHER
                        }
                    },
                };
                t.stamps[k].push(stamp);
            }
            for (k, &col) in REAL_SQL_COLUMNS.iter().enumerate() {
                t.reals[k].push(Self::real(r.get_ref(col)?));
            }
        }
        Ok(t)
    }

    /// Đọc song song: chia khoảng start_stamp theo các điểm cắt (cân theo số dòng mỗi
    /// ngày), mỗi luồng một kết nối, rồi ghép theo thứ tự. Mọi dãy điểm cắt đã sắp
    /// xếp đều chia khít khoảng, và mỗi đoạn đi trên cùng index nên thứ tự các dòng
    /// trùng giờ giống hệt một truy vấn. Chỉ dùng khi WHERE chỉ có profile + khoảng ngày.
    pub fn load_parallel(
        db_path: &str,
        profile: &str,
        lo: &str,
        hi: &str,
        threads: usize,
    ) -> rusqlite::Result<Table> {
        let db = open(db_path)?;
        let mut days: Vec<(String, i64)> = Vec::new();
        let mut stmt = db.prepare(
            "SELECT MIN(start_stamp), COUNT(*) FROM call_records WHERE profile_id=?1 \
            AND start_stamp>=?2 AND start_stamp<=?3 GROUP BY substr(start_stamp,1,10) ORDER BY 1",
        )?;
        let mut rows = stmt.query((profile, lo, hi))?;
        while let Some(r) = rows.next()? {
            days.push((r.get(0)?, r.get(1)?));
        }
        drop(rows);
        drop(stmt);
        drop(db);
        let total: i64 = days.iter().map(|d| d.1).sum();
        let per_part = total / threads.max(1) as i64 + 1;
        let (mut cuts, mut acc) = (vec![lo.to_string()], 0i64);
        for (first_stamp, count) in &days {
            if acc >= per_part {
                cuts.push(first_stamp.clone());
                acc = 0;
            }
            acc += count;
        }
        cuts.sort();
        cuts.dedup();
        let parts: Vec<rusqlite::Result<Table>> = std::thread::scope(|scope| {
            let handles: Vec<_> = cuts
                .iter()
                .enumerate()
                .map(|(k, start)| {
                    let end = cuts.get(k + 1).cloned();
                    scope.spawn(move || {
                        let db = open(db_path)?;
                        let (op, upper) = match &end {
                            Some(e) => ("<", e.as_str()),
                            None => ("<=", hi),
                        };
                        let where_sql =
                            format!("profile_id=? AND start_stamp>=? AND start_stamp{op}?");
                        let values = [profile.to_string(), start.clone(), upper.to_string()];
                        // Khoảng (profile, start_stamp) đếm được chỉ bằng index -> cấp đúng bộ nhớ.
                        let n: i64 = db.query_row(
                            &format!("SELECT COUNT(*) FROM call_records WHERE {where_sql}"),
                            rusqlite::params_from_iter(&values),
                            |r| r.get(0),
                        )?;
                        Table::query_with(
                            &db,
                            &where_sql,
                            &values,
                            "",
                            usize::try_from(n).unwrap_or(0),
                        )
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or(Err(rusqlite::Error::InvalidQuery)))
                .collect()
        });
        Ok(Table::merge(
            parts.into_iter().collect::<rusqlite::Result<Vec<_>>>()?,
        ))
    }

    /// Ghép các đoạn theo thứ tự, đổi chỉ số chuỗi sang bảng chuỗi chung; giữ cả phần
    /// đã enrich nếu mọi đoạn đều đã enrich (vá dữ liệu: dòng cũ giữ enrich cũ như JS).
    /// Ghép từng cột rồi trả bộ nhớ cột đó ngay, nên đỉnh RAM chỉ hơn kết quả ~1 cột.
    pub fn merge(mut parts: Vec<Table>) -> Table {
        let n: usize = parts.iter().map(Table::len).sum();
        let enriched = !parts.is_empty() && parts.iter().all(|p| p.enriched);
        let mut t = Table {
            enriched,
            ..Default::default()
        };
        let (mut bases, mut remaps, mut gw_bases, mut base) =
            (Vec::new(), Vec::new(), Vec::new(), 0u32);
        for p in &mut parts {
            bases.push(base);
            base += p.len() as u32;
            let remap: Vec<u32> = std::mem::take(&mut p.s)
                .0
                .iter()
                .map(|s| t.s.id(s))
                .collect();
            gw_bases.push(t.gateways.len() as u32);
            let m = |v: u32| if v == NONE { NONE } else { remap[v as usize] };
            t.gateways.extend(p.gateways.drain(..).map(|g| Gateway {
                gateway: m(g.gateway),
                routing_name: m(g.routing_name),
                status: g.status,
            }));
            remaps.push(remap);
        }
        let m = |k: usize, v: u32| {
            if v == NONE {
                NONE
            } else {
                remaps[k][v as usize]
            }
        };
        for col in 0..9 {
            let mut merged = Vec::with_capacity(n);
            for (k, p) in parts.iter_mut().enumerate() {
                merged.extend(
                    std::mem::take(&mut p.text[col])
                        .into_iter()
                        .map(|v| m(k, v)),
                );
            }
            t.text[col] = merged;
        }
        fn concat<T: Copy>(
            parts: &mut [Table],
            n: usize,
            column: impl Fn(&mut Table) -> &mut Vec<T>,
        ) -> Vec<T> {
            let mut merged = Vec::with_capacity(n);
            for p in parts.iter_mut() {
                merged.extend_from_slice(&std::mem::take(column(p)));
            }
            merged
        }
        t.uuid = concat(&mut parts, n, |x| &mut x.uuid);
        for c in 0..3 {
            t.stamps[c] = concat(&mut parts, n, |x| &mut x.stamps[c]);
        }
        for c in 0..12 {
            t.reals[c] = concat(&mut parts, n, |x| &mut x.reals[c]);
        }
        if enriched {
            t.prefix = concat(&mut parts, n, |x| &mut x.prefix);
            t.conn = concat(&mut parts, n, |x| &mut x.conn);
            t.dir = concat(&mut parts, n, |x| &mut x.dir);
            let mut gw = Vec::with_capacity(n);
            for (k, p) in parts.iter_mut().enumerate() {
                gw.extend(
                    std::mem::take(&mut p.gw)
                        .into_iter()
                        .map(|g| if g == NONE { NONE } else { g + gw_bases[k] }),
                );
            }
            t.gw = gw;
        }
        for (k, p) in parts.iter().enumerate() {
            t.uuid_other.extend(
                p.uuid_other
                    .iter()
                    .map(|(&row, &v)| (row + bases[k], m(k, v))),
            );
            t.stamp_other.extend(
                p.stamp_other
                    .iter()
                    .map(|(&(row, c), &v)| ((row + bases[k], c), m(k, v))),
            );
        }
        t.finish();
        t
    }

    /// Giữ lại các dòng `range` (cắt tại chỗ, không sao chép bảng chuỗi). Chỉ dùng trước khi enrich.
    pub fn keep_range(mut self, range: Range<usize>) -> Table {
        let (a, b) = (range.start, range.end);
        let shift = |row: u32| ((row as usize) >= a && (row as usize) < b).then(|| row - a as u32);
        self.uuid_other = std::mem::take(&mut self.uuid_other)
            .into_iter()
            .filter_map(|(r, v)| shift(r).map(|r| (r, v)))
            .collect();
        self.stamp_other = std::mem::take(&mut self.stamp_other)
            .into_iter()
            .filter_map(|((r, k), v)| shift(r).map(|r| ((r, k), v)))
            .collect();
        fn cut<T>(v: &mut Vec<T>, a: usize, b: usize) {
            v.truncate(b);
            v.drain(..a);
            v.shrink_to_fit();
        }
        cut(&mut self.uuid, a, b);
        for c in &mut self.text {
            cut(c, a, b);
        }
        for c in &mut self.stamps {
            cut(c, a, b);
        }
        for c in &mut self.reals {
            cut(c, a, b);
        }
        self
    }

    /// Thay tại chỗ các dòng `range` bằng `fresh` (vá khoảng ngày vừa đồng bộ). Dòng cũ giữ
    /// nguyên enrich cũ như analytics-worker.js; không sao chép cả bảng nên RAM chỉ tăng bằng `fresh`.
    pub fn splice(mut self, range: Range<usize>, mut fresh: Table) -> Table {
        let (a, b, added) = (range.start, range.end, fresh.len());
        let shift = |row: u32| -> Option<u32> {
            let r = row as usize;
            if r < a {
                Some(row)
            } else if r >= b {
                Some((r - (b - a) + added) as u32)
            } else {
                None
            }
        };
        let remap: Vec<u32> = std::mem::take(&mut fresh.s)
            .0
            .iter()
            .map(|s| self.s.id(s))
            .collect();
        let m = |v: u32| if v == NONE { NONE } else { remap[v as usize] };
        let gw_base = self.gateways.len() as u32;
        self.gateways
            .extend(fresh.gateways.drain(..).map(|g| Gateway {
                gateway: m(g.gateway),
                routing_name: m(g.routing_name),
                status: g.status,
            }));
        let uuid_other = std::mem::take(&mut self.uuid_other)
            .into_iter()
            .filter_map(|(r, v)| shift(r).map(|r| (r, v)))
            .chain(fresh.uuid_other.iter().map(|(&r, &v)| (r + a as u32, m(v))))
            .collect();
        let stamp_other = std::mem::take(&mut self.stamp_other)
            .into_iter()
            .filter_map(|((r, c), v)| shift(r).map(|r| ((r, c), v)))
            .chain(
                fresh
                    .stamp_other
                    .iter()
                    .map(|(&(r, c), &v)| ((r + a as u32, c), m(v))),
            )
            .collect();
        self.uuid_other = uuid_other;
        self.stamp_other = stamp_other;
        for c in 0..9 {
            self.text[c].splice(a..b, std::mem::take(&mut fresh.text[c]).into_iter().map(m));
        }
        self.uuid.splice(a..b, std::mem::take(&mut fresh.uuid));
        for c in 0..3 {
            self.stamps[c].splice(a..b, std::mem::take(&mut fresh.stamps[c]));
        }
        for c in 0..12 {
            self.reals[c].splice(a..b, std::mem::take(&mut fresh.reals[c]));
        }
        self.prefix.splice(a..b, std::mem::take(&mut fresh.prefix));
        self.conn.splice(a..b, std::mem::take(&mut fresh.conn));
        self.dir.splice(a..b, std::mem::take(&mut fresh.dir));
        self.gw.splice(
            a..b,
            std::mem::take(&mut fresh.gw)
                .into_iter()
                .map(|g| if g == NONE { NONE } else { g + gw_base }),
        );
        self.finish();
        self
    }

    pub fn load_gateways(
        db: &Connection,
        profile: &str,
    ) -> rusqlite::Result<Vec<(String, String, String, Value)>> {
        let mut out = Vec::new();
        let mut stmt = db.prepare("SELECT cid,routing_name,gateway,telco_status_json FROM gateway_cids WHERE profile_id=?1")?;
        let mut rows = stmt.query([profile])?;
        while let Some(r) = rows.next()? {
            let text = |v: ValueRef| match v {
                ValueRef::Null => String::new(),
                ValueRef::Integer(i) => i.to_string(),
                ValueRef::Real(f) => js::number_string(f),
                ValueRef::Text(t) | ValueRef::Blob(t) => String::from_utf8_lossy(t).into_owned(),
            };
            let status_text = text(r.get_ref(3)?);
            let status = serde_json::from_str(if status_text.is_empty() {
                "{}"
            } else {
                &status_text
            })
            .unwrap_or_else(|_| json!({}));
            out.push((
                text(r.get_ref(0)?),
                text(r.get_ref(1)?),
                text(r.get_ref(2)?),
                status,
            ));
        }
        Ok(out)
    }

    /// = enrichData(rows, {}, gatewayIndex): tiền tố, phân loại, hướng, gateway theo CID.
    /// Tính theo từng chuỗi khác nhau (vài nghìn số gọi) rồi gán cho từng dòng.
    pub fn enrich(&mut self, gateways: &[(String, String, String, Value)]) {
        let mut index: FxHashMap<&str, u32> = FxHashMap::default();
        self.gateways.clear();
        for (cid, routing, gateway, status) in gateways {
            // gatewayIndex là object: CID trùng thì dòng sau ghi đè.
            index.insert(cid.as_str(), self.gateways.len() as u32);
            let (gateway, routing_name) = (self.s.id(gateway), self.s.id(routing));
            self.gateways.push(Gateway {
                gateway,
                routing_name,
                status: status.clone(),
            });
        }
        let n = self.len();
        let (mut prefix_of, mut gw_of, mut conn_of, mut dir_of) = (
            FxHashMap::default(),
            FxHashMap::default(),
            FxHashMap::default(),
            FxHashMap::default(),
        );
        self.prefix = Vec::with_capacity(n);
        self.gw = Vec::with_capacity(n);
        self.conn = Vec::with_capacity(n);
        self.dir = Vec::with_capacity(n);
        for i in 0..n {
            let caller = self.text[CALLER][i];
            let s = &self.s;
            self.prefix.push(
                *prefix_of
                    .entry(caller)
                    .or_insert_with(|| rules::map_prefix(s.get(caller))),
            );
            self.gw.push(*gw_of.entry(caller).or_insert_with(|| {
                index
                    .get(rules::normalize_cid(s.get(caller)).as_str())
                    .copied()
                    .unwrap_or(NONE)
            }));
            let h = self.text[HANGUP][i];
            let group = *conn_of
                .entry(h)
                .or_insert_with(|| rules::hangup_group(s.get(h)));
            let conn = rules::classify(
                self.num_or_zero(DURATION, i),
                self.num_or_zero(BILLSEC, i),
                group,
            );
            self.conn.push(conn);
            let d = self.text[DIRECTION][i];
            self.dir.push(
                *dir_of
                    .entry(d)
                    .or_insert_with(|| rules::direction_class(s.get(d))),
            );
        }
        self.enriched = true;
        self.finish();
    }

    /// Dựng bảng chuỗi đã trim và chỉ số "Unknown" (sau khi bảng chuỗi đã chốt).
    fn finish(&mut self) {
        self.unknown = self.s.id("Unknown");
        let mut new = Vec::new();
        self.trimmed = (0..self.s.len() as u32)
            .map(|id| {
                let s = self.s.get(id);
                let t = js::trim(s);
                if t.is_empty() {
                    NONE
                } else if t.len() == s.len() {
                    id
                } else {
                    new.push((id, t.to_string()));
                    NONE
                }
            })
            .collect();
        for (id, t) in new {
            let v = self.s.id(&t);
            self.trimmed[id as usize] = v;
        }
        // Chuỗi đã trim vừa thêm vào bảng chuỗi tự trỏ về chính nó.
        let old = self.trimmed.len();
        self.trimmed.extend((old..self.s.len()).map(|id| id as u32));
        let mut by_day: FxHashMap<i64, u16> = FxHashMap::default();
        let mut by_name: FxHashMap<String, u16> = FxHashMap::default();
        self.days.clear();
        self.day = (0..self.len())
            .map(|i| {
                let name = match self.start_naive(i) {
                    Some(v) => match by_day.get(&v.div_euclid(86_400)) {
                        Some(&d) => return d,
                        None => time::date_string(v.div_euclid(86_400)),
                    },
                    None => self.date_slow(i),
                };
                let id = *by_name.entry(name.clone()).or_insert_with(|| {
                    self.days.push(name);
                    (self.days.len() - 1) as u16
                });
                if let Some(v) = self.start_naive(i) {
                    by_day.insert(v.div_euclid(86_400), id);
                }
                id
            })
            .collect();
    }

    // ------------------------------------------------------------ đọc giá trị

    /// Chỉ số chuỗi đã trim (NONE nếu rỗng/null).
    pub fn trim(&self, id: u32) -> u32 {
        if id == NONE {
            NONE
        } else {
            self.trimmed.get(id as usize).copied().unwrap_or(NONE)
        }
    }
    pub fn str(&self, id: u32) -> &str {
        self.s.get(id)
    }
    /// Giá trị số thô (NaN nếu NULL... dùng `real_opt` khi cần phân biệt).
    pub fn real_opt(&self, col: usize, i: usize) -> Option<f64> {
        let v = self.reals[col][i];
        (v.to_bits() != NULL_REAL).then_some(v)
    }
    /// = Number(x || 0)
    pub fn num_or_zero(&self, col: usize, i: usize) -> f64 {
        match self.real_opt(col, i) {
            Some(v) if !v.is_nan() => v,
            _ => 0.0,
        }
    }
    pub fn billsec(&self, i: usize) -> f64 {
        self.num_or_zero(BILLSEC, i)
    }
    /// account_id sau enrich: NULL -> 'Unknown'.
    pub fn account(&self, i: usize) -> u32 {
        let a = self.text[ACCOUNT_ID][i];
        if a == NONE { self.unknown } else { a }
    }
    /// = String(r.account_id || fallback) sau enrich ('' -> fallback).
    pub fn account_or(&self, i: usize, fallback: u32) -> u32 {
        let a = self.account(i);
        if self.str(a).is_empty() { fallback } else { a }
    }
    /// account_name sau enrich: tên đã trim, rỗng thì account_id.
    pub fn account_name(&self, i: usize) -> u32 {
        let n = self.trim(self.text[ACCOUNT_NAME][i]);
        if n == NONE { self.account(i) } else { n }
    }
    pub fn telco(&self, i: usize) -> u32 {
        self.text[TELCO][i]
    }
    /// r.gateway sau enrich ('' nếu chưa map).
    pub fn gateway(&self, i: usize) -> &str {
        match self.gw[i] {
            NONE => "",
            g => self.str(self.gateways[g as usize].gateway),
        }
    }
    pub fn gateway_info(&self, i: usize) -> Option<&Gateway> {
        match self.gw[i] {
            NONE => None,
            g => self.gateways.get(g as usize),
        }
    }
    pub fn stamp_str(&self, k: usize, i: usize) -> Option<String> {
        match self.stamps[k][i] {
            STAMP_NULL => None,
            STAMP_OTHER => Some(self.str(self.stamp_other[&(i as u32, k as u8)]).to_string()),
            v => Some(time::stamp_string(v)),
        }
    }
    /// Mốc `k` có giá trị khác rỗng sau trim (không dựng chuỗi với mốc đúng khuôn).
    pub fn stamp_filled(&self, k: usize, i: usize) -> bool {
        match self.stamps[k][i] {
            STAMP_NULL => false,
            STAMP_OTHER => !js::trim(self.str(self.stamp_other[&(i as u32, k as u8)])).is_empty(),
            _ => true,
        }
    }
    /// String(x || '') của mốc `k` là chuỗi rỗng?
    pub fn stamp_empty(&self, k: usize, i: usize) -> bool {
        match self.stamps[k][i] {
            STAMP_NULL => true,
            STAMP_OTHER => self.str(self.stamp_other[&(i as u32, k as u8)]).is_empty(),
            _ => false,
        }
    }
    /// r.hour mà không cấp phát với mốc đúng khuôn.
    pub fn hour_str(&self, i: usize) -> std::borrow::Cow<'static, str> {
        const HOURS: [&str; 24] = [
            "00", "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13",
            "14", "15", "16", "17", "18", "19", "20", "21", "22", "23",
        ];
        match self.start_naive(i) {
            Some(v) => std::borrow::Cow::Borrowed(HOURS[(v.rem_euclid(86_400) / 3600) as usize]),
            None => std::borrow::Cow::Owned(self.hour(i)),
        }
    }
    /// String(r.start_stamp || '')
    pub fn start_str(&self, i: usize) -> String {
        self.stamp_str(START, i).unwrap_or_default()
    }
    /// start_ts / end_ts của enrichData (epoch ms, None = null).
    pub fn ts(&self, k: usize, i: usize) -> Option<i64> {
        match self.stamps[k][i] {
            STAMP_NULL => None,
            STAMP_OTHER => {
                let s = self.str(self.stamp_other[&(i as u32, k as u8)]);
                if s.is_empty() {
                    None
                } else {
                    time::parse_loose(s).map(time::local_to_epoch_ms)
                }
            }
            v => Some(time::local_to_epoch_ms(v)),
        }
    }
    /// Giây ngây thơ của start_stamp nếu đúng khuôn.
    pub fn start_naive(&self, i: usize) -> Option<i64> {
        match self.stamps[START][i] {
            STAMP_NULL | STAMP_OTHER => None,
            v => Some(v),
        }
    }
    /// r.date = dateKey(start_stamp)
    pub fn date(&self, i: usize) -> &str {
        &self.days[self.day[i] as usize]
    }
    fn date_slow(&self, i: usize) -> String {
        let s = self.start_str(i);
        if s.is_empty() {
            "Unknown".into()
        } else {
            s.chars().take(10).collect()
        }
    }
    /// r.hour = (start_stamp || '').slice(11, 13)
    pub fn hour(&self, i: usize) -> String {
        match self.start_naive(i) {
            Some(v) => format!("{:02}", v.rem_euclid(86_400) / 3600),
            None => self.start_str(i).chars().skip(11).take(2).collect(),
        }
    }

    /// Một dòng đã enrich, đúng thứ tự khoá như `{...row, account_id, …, gw_telco_status}` của JS.
    pub fn row_json(&self, i: usize) -> Value {
        let text = |col: usize| match self.text[col][i] {
            NONE => Value::Null,
            id => Value::String(self.str(id).into()),
        };
        let real = |col: usize| match self.real_opt(col, i) {
            Some(v) => json!(v),
            None => Value::Null,
        };
        let stamp = |k: usize| self.stamp_str(k, i).map_or(Value::Null, Value::String);
        let mut o = Map::new();
        let uuid = match self.uuid_other.get(&(i as u32)) {
            Some(&id) => {
                if id == NONE {
                    Value::Null
                } else {
                    Value::String(self.str(id).into())
                }
            }
            None => Value::String(uuid_string(self.uuid[i])),
        };
        o.insert("uuid".into(), uuid);
        o.insert("account_id".into(), self.str(self.account(i)).into());
        o.insert("account_name".into(), self.str(self.account_name(i)).into());
        o.insert("caller_id_number".into(), text(CALLER));
        o.insert("destination_number".into(), text(DEST));
        o.insert("ani".into(), text(ANI));
        o.insert("direction".into(), text(DIRECTION));
        o.insert("calltype".into(), text(CALLTYPE));
        o.insert("start_stamp".into(), stamp(START));
        o.insert("answer_stamp".into(), stamp(ANSWER));
        o.insert("end_stamp".into(), stamp(END));
        o.insert("duration".into(), real(0));
        o.insert("billsec".into(), real(1));
        o.insert("hangup_cause".into(), text(HANGUP));
        o.insert("status_code".into(), real(2));
        o.insert("telco".into(), text(TELCO));
        for (k, name) in REAL_NAMES.iter().enumerate().skip(3) {
            o.insert((*name).into(), real(k));
        }
        o.insert("gateway".into(), self.gateway(i).into());
        o.insert(
            "prefix".into(),
            rules::PREFIXES[self.prefix[i] as usize].into(),
        );
        o.insert("connType".into(), self.conn[i].name().into());
        o.insert("date".into(), self.date(i).into());
        o.insert("hour".into(), self.hour(i).into());
        o.insert(
            "start_ts".into(),
            self.ts(START, i).map_or(Value::Null, |v| json!(v)),
        );
        // end_ts: chuỗi rỗng -> null
        let end = if self.stamp_str(END, i).unwrap_or_default().is_empty() {
            Value::Null
        } else {
            self.ts(END, i).map_or(Value::Null, |v| json!(v))
        };
        o.insert("end_ts".into(), end);
        let info = self.gateway_info(i);
        o.insert(
            "routing_name".into(),
            info.map_or("", |g| self.str(g.routing_name)).into(),
        );
        o.insert(
            "gw_telco_status".into(),
            info.map_or(Value::Null, |g| {
                if js::truthy(Some(&g.status)) {
                    g.status.clone()
                } else {
                    Value::Null
                }
            }),
        );
        Value::Object(o)
    }
}

/// Bộ lọc của filterData: khoảng ngày (chuỗi), khoảng giờ, tài khoản.
pub struct RowFilter {
    start_date: Option<String>,
    end_date: Option<String>,
    start_clock: String,
    end_clock: String,
    /// None = mọi tài khoản; Some(list) = String(account_id) phải nằm trong list.
    accounts: Option<Vec<String>>,
}
impl RowFilter {
    /// = tham số của filterData(rows, startDate, endDate, account, startTime, endTime).
    pub fn new(
        start_date: Option<&Value>,
        end_date: Option<&Value>,
        account: Option<&Value>,
        start_time: Option<&Value>,
        end_time: Option<&Value>,
    ) -> RowFilter {
        let date = |v: Option<&Value>| match v {
            None | Some(Value::Null) => None,
            Some(x) => Some(js::to_js_string(Some(x))),
        };
        let clock = |v: Option<&Value>, fallback: &str| {
            let s = if js::truthy(v) {
                js::trim(&js::to_js_string(v)).to_string()
            } else {
                String::new()
            };
            if s.is_empty() {
                fallback.to_string()
            } else {
                s
            }
        };
        let accounts = match account {
            Some(Value::Array(list)) if !list.is_empty() => {
                Some(list.iter().map(|x| js::to_js_string(Some(x))).collect())
            }
            Some(Value::Array(_)) => None,
            Some(v) if js::truthy(Some(v)) && v.as_str() != Some("all") => {
                Some(vec![js::to_js_string(Some(v))])
            }
            _ => None,
        };
        RowFilter {
            start_date: date(start_date),
            end_date: date(end_date),
            start_clock: clock(start_time, "00:00") + ":00",
            end_clock: clock(end_time, "23:59") + ":59",
            accounts,
        }
    }

    /// filterData trên một dòng call_daily_stats (start_stamp = ngày + ' 00:00:00').
    pub fn keep_daily(&self, date: &str, account: &str) -> bool {
        let day: &str = if date.is_empty() { "" } else { date };
        let day = if day.is_empty() {
            format!("{date} 00:00:00")
                .chars()
                .take(10)
                .collect::<String>()
        } else {
            day.to_string()
        };
        let (s, e) = (self.start_clock.as_str(), self.end_clock.as_str());
        let clock = "00:00:00";
        let outside = if s <= e {
            clock < s || clock > e
        } else {
            clock < s && clock > e
        };
        !self
            .start_date
            .as_deref()
            .is_some_and(|s| js::utf16_cmp(&day, s).is_lt())
            && !self
                .end_date
                .as_deref()
                .is_some_and(|e| js::utf16_cmp(&day, e).is_gt())
            && !outside
            && self
                .accounts
                .as_ref()
                .is_none_or(|list| list.iter().any(|a| a == account))
    }

    pub fn apply(&self, t: &Table) -> Vec<u32> {
        let mut day_cache: FxHashMap<i64, bool> = FxHashMap::default();
        let canon_clock =
            |s: &str| time::parse_stamp(&format!("2000-01-01 {s}")).map(|v| v.rem_euclid(86_400));
        let (c0, c1) = (canon_clock(&self.start_clock), canon_clock(&self.end_clock));
        let day_ok = |day: &str| {
            !self
                .start_date
                .as_deref()
                .is_some_and(|s| js::utf16_cmp(day, s).is_lt())
                && !self
                    .end_date
                    .as_deref()
                    .is_some_and(|e| js::utf16_cmp(day, e).is_gt())
        };
        let clock_ok = |clock: &str| {
            let (s, e) = (self.start_clock.as_str(), self.end_clock.as_str());
            let outside = if s <= e {
                clock < s || clock > e
            } else {
                clock < s && clock > e
            };
            !outside
        };
        let account_ids: Option<Vec<u32>> = self.accounts.as_ref().map(|list| {
            list.iter()
                .filter_map(|a| t.s.0.get_index_of(a.as_str()).map(|i| i as u32))
                .collect()
        });
        let mut out = Vec::new();
        for i in 0..t.len() {
            let keep_time = match (t.start_naive(i), c0, c1) {
                (Some(v), Some(c0), Some(c1)) => {
                    let ok = *day_cache
                        .entry(v.div_euclid(86_400))
                        .or_insert_with(|| day_ok(&time::date_string(v.div_euclid(86_400))));
                    let clock = v.rem_euclid(86_400);
                    ok && if c0 <= c1 {
                        clock >= c0 && clock <= c1
                    } else {
                        clock >= c0 || clock <= c1
                    }
                }
                _ => {
                    // Chuỗi lạ hoặc giờ lọc không đúng khuôn: so chuỗi đúng như JS.
                    let stamp = t.start_str(i);
                    let clock: String = stamp.chars().skip(11).take(8).collect();
                    day_ok(t.date(i)) && clock.chars().count() == 8 && clock_ok(&clock)
                }
            };
            if !keep_time {
                continue;
            }
            if let Some(ids) = &account_ids
                && !ids.contains(&t.account(i))
            {
                continue;
            }
            out.push(i as u32);
        }
        out
    }
}
