//! Ghi CDR tải từ MPT vào SQLite (= ingest_csv, normalize_row, sync_plan, mark_sync_* của
//! legacy/scripts/call_store.py). Mỗi lần nạp là ảnh chụp chuẩn của khoảng ngày + tài khoản được đồng bộ.

use crate::pycsv;
use crate::store::{COLUMNS, Store};
use chrono::{Local, NaiveDate, TimeZone};
use regex::Regex;
use rusqlite::{OptionalExtension, params_from_iter, types::Value as Sql};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::LazyLock;

pub const TODAY_FRESH_SECONDS: i64 = 10 * 60;
const DAY_SETTLE_SECONDS: i64 = 15 * 60;
const NUMERIC: [&str; 12] = [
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

/// ALIASES của call_store.py: tên cột (đã bỏ ký tự lạ, chữ thường) -> cột chuẩn.
pub(crate) fn alias(key: &str) -> Option<&'static str> {
    Some(match key {
        "accountid" | "account" | "tenant" => "account_id",
        "accountname" => "account_name",
        "calleridnumber" | "caller" | "callernumber" | "callerid" | "fromnumber" | "outnumber" => {
            "caller_id_number"
        }
        "destinationnumber" | "destination" | "destnumber" | "called" | "tonumber" => {
            "destination_number"
        }
        "ani" => "ani",
        "uuid" | "calluuid" | "callid" => "uuid",
        "startstamp" | "starttime" | "calldate" => "start_stamp",
        "answerstamp" | "answertime" => "answer_stamp",
        "endstamp" | "endtime" => "end_stamp",
        "duration" | "callduration" => "duration",
        "billsec" | "billsecs" | "billseconds" => "billsec",
        "hangupcause" | "cause" => "hangup_cause",
        "statuscode" | "sipcode" => "status_code",
        "telco" | "carrier" | "operator" => "telco",
        "direction" | "outbound" | "calldirection" => "direction",
        "calltype" => "calltype",
        "mos" => "mos",
        "quality" | "qualitypercent" => "quality_pct",
        "jitterminms" | "jittermin" => "jitter_min",
        "jittermaxms" | "jittermax" => "jitter_max",
        "jitterlossrate" => "jitter_loss_rate",
        "packetcount" => "packet_count",
        "skippacketcount" => "skip_packet_count",
        "rtcppacketcount" => "rtcp_packet_count",
        "rtcprttms" | "rtcprtt" => "rtcp_rtt",
        _ => return None,
    })
}

/// = _key(value): chữ thường, chỉ giữ a-z0-9.
pub fn key(value: &str) -> String {
    value
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .collect()
}

/// Một ô sau chuẩn hóa: chuỗi, số (int/float của Python), hoặc None.
#[derive(Clone, Debug, PartialEq)]
enum Cell {
    None,
    Text(String),
    Num(f64),
}
impl Cell {
    /// str(v or "") của Python (số 0 và chuỗi rỗng là "").
    fn py_or_empty(&self) -> String {
        match self {
            Cell::None => String::new(),
            Cell::Text(s) => s.clone(),
            Cell::Num(f) if *f == 0.0 => String::new(),
            Cell::Num(f) => py_number(*f),
        }
    }
    fn is_empty(&self) -> bool {
        matches!(self, Cell::None) || matches!(self, Cell::Text(s) if s.is_empty())
    }
    fn sql(&self) -> Sql {
        match self {
            Cell::None => Sql::Null,
            Cell::Text(s) => Sql::Text(s.clone()),
            Cell::Num(f) => Sql::Real(*f),
        }
    }
}

/// str() của kết quả _number: số nguyên in không có ".0", số thực theo repr.
fn py_number(f: f64) -> String {
    if f.is_finite() && f.fract() == 0.0 {
        if f.abs() < 9.2e18 {
            format!("{}", f as i64)
        } else {
            // shortcut: Python in int(f) chính xác tới từng chữ số; {:.0} của Rust cũng chính xác với f64.
            format!("{f:.0}")
        }
    } else {
        crate::store::py_float(f)
    }
}

/// float(text) của Python cho chuỗi đã strip (gạch dưới chỉ được nằm giữa hai chữ số).
fn py_float_parse(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if *b == b'_'
            && !(i > 0
                && bytes[i - 1].is_ascii_digit()
                && bytes.get(i + 1).is_some_and(u8::is_ascii_digit))
        {
            return None;
        }
    }
    let cleaned = text.replace('_', "");
    let lower = cleaned.to_ascii_lowercase();
    let body = lower.trim_start_matches(['+', '-']);
    // Rust nhận "infinity"/"inf"/"nan" như Python; chặn các dạng Python không nhận (vd "0x10").
    if body.is_empty()
        || !(body
            .bytes()
            .all(|b| b.is_ascii_digit() || b".e+-".contains(&b))
            || matches!(body, "inf" | "infinity" | "nan"))
    {
        return None;
    }
    cleaned.parse::<f64>().ok()
}

/// = _number(value, default)
fn number(value: &Cell, default: Cell) -> Cell {
    let text = match value {
        Cell::None => String::new(),
        Cell::Text(s) => s.clone(),
        Cell::Num(f) => py_number(*f),
    };
    let text = text.trim().replace(',', "");
    if text.is_empty() {
        return default;
    }
    match py_float_parse(&text) {
        Some(f) => Cell::Num(f),
        None => default,
    }
}

static STAMP_PATTERNS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    // Như _strptime của Python: khoảng trắng trong mẫu = \s+, khớp từ đầu chuỗi rồi bắt buộc hết chuỗi.
    // shortcut: \d ở đây chỉ nhận chữ số ASCII (Python nhận cả chữ số Unicode); dữ liệu MPT là ASCII.
    let y = r"(?P<Y>[0-9][0-9][0-9][0-9])";
    let m = r"(?P<m>1[0-2]|0[1-9]|[1-9])";
    let d = r"(?P<d>3[01]|[12][0-9]|0[1-9]|[1-9]| [1-9])";
    let h = r"(?P<H>2[0-3]|[0-1][0-9]|[0-9])";
    let mi = r"(?P<M>[0-5][0-9]|[0-9])";
    let s = r"(?P<S>6[0-1]|[0-5][0-9]|[0-9])";
    [
        format!(r"{y}-{m}-{d}\s+{h}:{mi}:{s}"),
        format!(r"{y}-{m}-{d}\s+{h}:{mi}"),
        format!(r"{y}-{m}-{d}"),
        format!(r"{m}/{d}/{y}\s+{h}:{mi}:{s}"),
        format!(r"{m}/{d}/{y}\s+{h}:{mi}"),
        format!(r"{d}/{m}/{y}\s+{h}:{mi}:{s}"),
        format!(r"{d}/{m}/{y}\s+{h}:{mi}"),
    ]
    .into_iter()
    .map(|p| (Regex::new(&format!("^(?:{p})")).expect("regex"), ""))
    .collect()
});

/// = _timestamp(value): chuẩn hóa về "YYYY-MM-DD HH:MM:SS", không đọc được thì "".
pub fn timestamp(value: Option<&str>) -> String {
    let text = value.unwrap_or("").trim().trim_matches('"');
    if text.is_empty() {
        return String::new();
    }
    let normalized = text.replace('T', " ");
    for (re, _) in STAMP_PATTERNS.iter() {
        let Some(c) = re.captures(&normalized) else {
            continue;
        };
        if c.get(0).map_or(0, |m| m.end()) != normalized.len() {
            continue;
        }
        let n = |k: &str| {
            c.name(k)
                .map_or(0, |m| m.as_str().trim().parse::<u32>().unwrap_or(0))
        };
        let (year, month, day) = (n("Y"), n("m"), n("d"));
        let (hour, minute, second) = (n("H"), n("M"), n("S"));
        if year == 0 || second > 59 {
            continue;
        }
        if NaiveDate::from_ymd_opt(year as i32, month, day).is_none() {
            continue;
        }
        return format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}");
    }
    String::new()
}

/// Một dòng đã chuẩn hóa: cột chuẩn -> ô, theo thứ tự gán như dict của Python.
struct Row {
    cells: Vec<(&'static str, Cell)>,
    raw_json: String,
}
impl Row {
    fn get(&self, k: &str) -> &Cell {
        self.cells
            .iter()
            .find(|(c, _)| *c == k)
            .map_or(&Cell::None, |(_, v)| v)
    }
    fn set(&mut self, k: &'static str, v: Cell) {
        match self.cells.iter_mut().find(|(c, _)| *c == k) {
            Some(slot) => slot.1 = v,
            None => self.cells.push((k, v)),
        }
    }
    fn has(&self, k: &str) -> bool {
        self.cells.iter().any(|(c, _)| *c == k)
    }
    fn text(&self, k: &str) -> String {
        self.get(k).py_or_empty()
    }
}

/// = normalize_row(raw, account_names, occurrence)
fn normalize_row(
    raw: &pycsv::DictRow,
    names: &HashMap<String, String>,
    occurrence: &mut HashMap<String, usize>,
) -> Row {
    let mut row = Row {
        cells: Vec::new(),
        raw_json: String::new(),
    };
    let mut extras = Map::new();
    for (original, value) in &raw.pairs {
        let cell = value.as_ref().map_or(Cell::None, |v| Cell::Text(v.clone()));
        match alias(&key(original)) {
            Some(mapped) => {
                if row.get(mapped).is_empty() {
                    row.set(mapped, cell);
                }
            }
            None => {
                extras.insert(
                    original.clone(),
                    value.as_ref().map_or(Value::Null, |v| json!(v)),
                );
            }
        }
    }
    if let Some(rest) = &raw.rest {
        extras.insert("null".into(), json!(rest));
    }
    let empty_direction = match row.get("direction") {
        Cell::Num(f) => *f == 0.0,
        other => other.is_empty(),
    };
    if empty_direction {
        let calltype = row.text("calltype").trim().to_lowercase();
        let direction = match calltype.as_str() {
            "outbound" | "out" => Some("Outbound"),
            "inbound" | "in" => Some("Inbound"),
            _ => None,
        };
        if let Some(d) = direction {
            row.set("direction", Cell::Text(d.into()));
        }
    }
    for field in NUMERIC {
        if row.has(field) {
            let default = if field == "duration" || field == "billsec" {
                Cell::Num(0.0)
            } else {
                Cell::None
            };
            let v = number(row.get(field), default);
            row.set(field, v);
        }
    }
    if !row.has("duration") {
        row.set("duration", Cell::Num(0.0));
    }
    if !row.has("billsec") {
        row.set("billsec", Cell::Num(0.0));
    }
    for field in ["start_stamp", "answer_stamp", "end_stamp"] {
        let raw_text = match row.get(field) {
            Cell::Text(s) => Some(s.clone()),
            _ => None,
        };
        row.set(field, Cell::Text(timestamp(raw_text.as_deref())));
    }
    let account_id = row.text("account_id").trim().to_string();
    row.set("account_id", Cell::Text(account_id.clone()));
    let name = match row.text("account_name") {
        n if !n.is_empty() => n,
        _ => names.get(&account_id).cloned().unwrap_or_default(),
    };
    row.set("account_name", Cell::Text(name));
    let signature = [
        "account_id",
        "caller_id_number",
        "destination_number",
        "ani",
        "start_stamp",
        "answer_stamp",
        "end_stamp",
        "duration",
        "billsec",
        "hangup_cause",
        "status_code",
        "direction",
        "calltype",
        "telco",
        "packet_count",
        "rtcp_rtt",
        "jitter_loss_rate",
        "raw_json",
    ]
    .iter()
    .map(|k| row.text(k))
    .collect::<Vec<_>>()
    .join("|");
    let mut uuid = row.text("uuid").trim().to_string();
    if uuid.is_empty() {
        let n = occurrence.entry(signature.clone()).or_insert(0);
        *n += 1;
        let digest = Sha256::digest(signature.as_bytes());
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        uuid = format!("gen-{}-{n}", &hex[..16]);
    }
    row.set("uuid", Cell::Text(uuid));
    row.raw_json = Value::Object(extras).to_string();
    row
}

fn days(from: &str, to: &str) -> Result<Vec<String>, String> {
    let parse = |s: &str| {
        NaiveDate::parse_from_str(s, "%Y-%m-%d")
            .map_err(|_| format!("Invalid isoformat string: '{s}'"))
    };
    let (mut d, end) = (parse(from)?, parse(to)?);
    let mut out = Vec::new();
    while d <= end {
        out.push(d.format("%Y-%m-%d").to_string());
        d = d.succ_opt().ok_or("ngày vượt giới hạn")?;
    }
    Ok(out)
}

/// = _refresh_daily_stats(db, profile_id, from_day, to_day)
fn refresh_daily_stats(
    db: &rusqlite::Connection,
    profile: &str,
    range: Option<(&str, &str)>,
) -> Result<(), String> {
    let e = |e: rusqlite::Error| e.to_string();
    let mut clauses = "profile_id=?".to_string();
    let mut values = vec![profile.to_string()];
    if let Some((from, to)) = range {
        let next = NaiveDate::parse_from_str(to, "%Y-%m-%d")
            .map_err(|e| e.to_string())?
            .succ_opt()
            .ok_or("ngày vượt giới hạn")?;
        clauses += " AND start_stamp>=? AND start_stamp<?";
        values.push(format!("{from} 00:00:00"));
        values.push(format!("{} 00:00:00", next.format("%Y-%m-%d")));
        db.execute(
            "DELETE FROM call_daily_stats WHERE profile_id=? AND day>=? AND day<=?",
            [profile, from, to],
        )
        .map_err(e)?;
    } else {
        db.execute("DELETE FROM call_daily_stats WHERE profile_id=?", [profile])
            .map_err(e)?;
    }
    db.execute(
        &format!(
            "INSERT INTO call_daily_stats SELECT profile_id,substr(start_stamp,1,10),\
            COALESCE(account_id,''),COALESCE(telco,''),COALESCE(direction,''),\
            COUNT(*),SUM(COALESCE(billsec,0)),MIN(start_stamp),MAX(start_stamp),MAX(ingested_at) \
            FROM call_records WHERE {clauses} \
            GROUP BY profile_id,substr(start_stamp,1,10),COALESCE(account_id,''),\
            COALESCE(telco,''),COALESCE(direction,'')"
        ),
        params_from_iter(&values),
    )
    .map_err(e)?;
    stats_current(db, profile).map_err(e)
}

/// Ghi nhận call_daily_stats đã khớp revision dữ liệu hiện tại của profile.
fn stats_current(db: &rusqlite::Connection, profile: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO daily_stats_state(profile_id,revision) VALUES(?,\
        COALESCE((SELECT revision FROM data_revisions WHERE profile_id=?),0)) \
        ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision",
        [profile, profile],
    )?;
    Ok(())
}

/// Giá trị một dòng như lưu trong call_records: record_key, COLUMNS..., raw_json.
fn stored_values(row: &Row) -> Vec<Sql> {
    let mut v = vec![Sql::Text(row.text("uuid"))];
    v.extend(COLUMNS.iter().map(|c| row.get(c).sql()));
    v.push(Sql::Text(row.raw_json.clone()));
    v
}

/// Một dòng đang có trong DB: rowid, có thuộc phạm vi đang nạp không, và giá trị (chỉ với dòng trong phạm vi).
type Existing = (i64, bool, Vec<Sql>);

/// Chọn những gì phải ghi để kết quả giống hệt "xoá cả khoảng rồi chèn lại theo thứ tự đã sắp".
/// Thứ tự đọc là (start_stamp, rowid) nên chỉ các dòng cùng giây mới phụ thuộc rowid: một giây được
/// giữ nguyên khi dòng trong phạm vi giống hệt dòng mới, cùng thứ tự, và nằm sau mọi dòng ngoài phạm vi.
/// Trả về (rowid cần xoá, chỉ số dòng mới cần chèn theo thứ tự của `rows`, các ngày có ghi).
fn diff_by_second(
    tx: &rusqlite::Connection,
    profile: &str,
    rows: &[Row],
    scopes: &[String],
    from: &str,
    to: &str,
) -> rusqlite::Result<(Vec<i64>, Vec<usize>, Vec<String>)> {
    let mut fresh: std::collections::BTreeMap<String, Vec<usize>> = Default::default();
    let mut keys = std::collections::HashSet::new();
    // uuid trùng trong CSV: lần chèn sau ghi đè lần trước, phải chèn lại cả khoảng như cũ.
    let mut rewrite_all = false;
    for (i, row) in rows.iter().enumerate() {
        let stamp = row.text("start_stamp");
        if !stamp.is_empty() {
            rewrite_all |= !keys.insert(row.text("uuid"));
            fresh.entry(stamp).or_default().push(i);
        }
    }
    drop(keys);
    let all = scopes == ["*"];
    let (mut delete, mut insert) = (Vec::new(), Vec::new());
    let mut changed = std::collections::BTreeSet::new();
    let mut settle = |stamp: &str, existing: &[Existing], new: Vec<usize>| {
        let ours: Vec<&Existing> = existing.iter().filter(|x| x.1).collect();
        let last_other = existing.iter().filter(|x| !x.1).map(|x| x.0).max();
        let same = !rewrite_all
            && ours.len() == new.len()
            && last_other.is_none_or(|o| ours.first().is_none_or(|f| o < f.0))
            && ours
                .iter()
                .zip(&new)
                .all(|(x, &i)| x.2 == stored_values(&rows[i]));
        if !same {
            changed.insert(stamp.chars().take(10).collect::<String>());
            delete.extend(ours.iter().map(|x| x.0));
            insert.extend(new);
        }
    };
    let mut stmt = tx.prepare(&format!(
        "SELECT rowid, start_stamp, account_id, record_key, {}, raw_json FROM call_records \
        WHERE profile_id=? AND start_stamp>=? AND start_stamp<=? ORDER BY start_stamp, rowid",
        COLUMNS.join(",")
    ))?;
    let mut q = stmt.query([
        profile,
        &format!("{from} 00:00:00"),
        &format!("{to} 23:59:59"),
    ])?;
    let (mut stamp, mut group) = (String::new(), Vec::<Existing>::new());
    while let Some(r) = q.next()? {
        let s: String = r.get(1)?;
        if s != stamp {
            settle(&stamp, &group, fresh.remove(&stamp).unwrap_or_default());
            (stamp, group) = (s, Vec::new());
        }
        let account: Option<String> = r.get(2)?;
        let ours = all || account.is_some_and(|a| scopes.contains(&a));
        let values = if ours {
            (3..COLUMNS.len() + 5)
                .map(|i| r.get::<_, Sql>(i))
                .collect::<rusqlite::Result<_>>()?
        } else {
            Vec::new()
        };
        group.push((r.get(0)?, ours, values));
    }
    settle(&stamp, &group, fresh.remove(&stamp).unwrap_or_default());
    for (stamp, new) in fresh {
        settle(&stamp, &[], new);
    }
    insert.sort_unstable();
    Ok((delete, insert, changed.into_iter().collect()))
}

impl Store {
    /// = mark_sync_started: đánh dấu các ngày đang tải (status running).
    pub fn mark_sync_started(
        &self,
        profile: &str,
        scopes: &[String],
        from: &str,
        to: &str,
    ) -> Result<(), String> {
        let now = crate::profiles::now_aware();
        let _w = self.write_lock();
        let mut db = self.connect().map_err(|e| e.to_string())?;
        let db = db.transaction().map_err(|e| e.to_string())?;
        for day in days(from, to)? {
            for scope in scopes {
                db.execute(
                    "INSERT INTO sync_partitions(profile_id,account_scope,day,status,started_at,error) \
                    VALUES(?,?,?,'running',?,'') ON CONFLICT(profile_id,account_scope,day) \
                    DO UPDATE SET status='running',started_at=excluded.started_at,error=''",
                    [profile, scope, &day, &now],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        db.commit().map_err(|e| e.to_string())
    }

    /// = mark_sync_failed: ghi lỗi vào partition + một dòng ingestion_runs status error.
    pub fn mark_sync_failed(
        &self,
        profile: &str,
        scopes: &[String],
        from: &str,
        to: &str,
        error: &str,
    ) -> Result<(), String> {
        let message: String = error.chars().take(2000).collect();
        let now = crate::profiles::now_aware();
        let _w = self.write_lock();
        let mut db = self.connect().map_err(|e| e.to_string())?;
        let db = db.transaction().map_err(|e| e.to_string())?;
        for day in days(from, to)? {
            for scope in scopes {
                db.execute(
                    "UPDATE sync_partitions SET status='error',error=? WHERE profile_id=? AND account_scope=? AND day=?",
                    [&message, profile, scope, &day],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        db.execute(
            "INSERT INTO ingestion_runs(profile_id,started_at,finished_at,from_day,to_day,\
            account_scope,source_rows,stored_rows,source_hash,status,error) VALUES(?,?,?,?,?,?,0,0,'','error',?)",
            [profile, &now, &now, from, to, &scopes.join(","), &message],
        )
        .map_err(|e| e.to_string())?;
        db.commit().map_err(|e| e.to_string())
    }

    /// Các ngày phải tải lại từ MPT, tách theo từng phạm vi (tài khoản): [(scope, [ngày])] theo thứ
    /// tự `scopes`, chỉ gồm phạm vi có ngày cần tải. Tiêu chí của mỗi ô giống sync_plan["staleDays"].
    pub fn stale_by_scope(
        &self,
        profile: &str,
        scopes: &[String],
        from: &str,
        to: &str,
        max_age: i64,
    ) -> Result<Vec<(String, Vec<String>)>, String> {
        let db = self.connect().map_err(|e| e.to_string())?;
        let coverage =
            Self::sync_times(&db, profile, scopes, from, to).map_err(|e| e.to_string())?;
        let now = analytics::clock::now();
        let mut stale: Vec<(String, Vec<String>)> =
            scopes.iter().map(|s| (s.clone(), Vec::new())).collect();
        for (day, times) in coverage {
            let next = NaiveDate::parse_from_str(&day, "%Y-%m-%d")
                .map_err(|e| e.to_string())?
                .succ_opt()
                .ok_or("ngày vượt giới hạn")?;
            let complete_after = Local
                .from_local_datetime(&next.and_hms_opt(0, 0, 0).ok_or("giờ")?)
                .earliest()
                .ok_or("giờ địa phương không tồn tại")?
                .timestamp()
                + DAY_SETTLE_SECONDS;
            for (slot, synced) in stale.iter_mut().zip(times) {
                let day_stale = match synced.and_then(crate::store::When::timestamp) {
                    None => true,
                    // Python so cả phần micro giây của "bây giờ": tính theo mili giây.
                    Some(at) => {
                        at < complete_after && now.timestamp_millis() - at * 1000 > max_age * 1000
                    }
                };
                if day_stale {
                    slot.1.push(day.clone());
                }
            }
        }
        stale.retain(|(_, days)| !days.is_empty());
        Ok(stale)
    }

    /// = ingest_csv(profile_id, csv_bytes, account_names, account_scopes, from_day, to_day)
    pub fn ingest_csv(
        &self,
        profile: &str,
        bytes: &[u8],
        names: &HashMap<String, String>,
        scopes: &[String],
        from: &str,
        to: &str,
    ) -> Result<Value, String> {
        let started = crate::profiles::now_aware();
        let digest: String = Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let text = pycsv::decode_sig(bytes);
        let (fieldnames, mut reader) = pycsv::dict_read(&text)?;
        let Some(start_field) = fieldnames
            .unwrap_or_default()
            .into_iter()
            .find(|n| alias(&key(n)) == Some("start_stamp"))
        else {
            return Err("CSV MPT không có header hoặc cột thời gian bắt đầu.".into());
        };
        if reader
            .iter()
            .any(|r| timestamp(r.get(&start_field)).is_empty())
        {
            return Err("CSV MPT có thời gian bắt đầu trống hoặc không hợp lệ.".into());
        }
        let pick = |r: &pycsv::DictRow, keys: &[&str]| -> String {
            keys.iter()
                .find_map(|k| r.get(k).filter(|v| !v.is_empty()))
                .unwrap_or("")
                .to_string()
        };
        reader.sort_by_cached_key(|r| {
            (
                pick(r, &["start_stamp", "starttime", "calldate"]),
                pick(r, &["caller_id_number", "caller", "callernumber"]),
                pick(r, &["destination_number", "destination", "destnumber"]),
                pick(r, &["duration", "callduration"]),
                pick(r, &["account_id", "account"]),
            )
        });
        let mut occurrence = HashMap::new();
        let mut rows: Vec<Row> = reader
            .iter()
            .map(|r| normalize_row(r, names, &mut occurrence))
            .collect();
        if rows.iter().any(|r| {
            let day: String = r.text("start_stamp").chars().take(10).collect();
            !(from <= day.as_str() && day.as_str() <= to)
        }) {
            return Err("CSV MPT có dữ liệu nằm ngoài khoảng ngày đang đồng bộ.".into());
        }
        if scopes.len() == 1 && scopes[0] != "*" {
            for row in &mut rows {
                if row.text("account_id").is_empty() {
                    let name = match row.text("account_name") {
                        n if !n.is_empty() => n,
                        _ => names.get(&scopes[0]).cloned().unwrap_or_default(),
                    };
                    row.set("account_id", Cell::Text(scopes[0].clone()));
                    row.set("account_name", Cell::Text(name));
                }
            }
        }
        if scopes != ["*"] {
            let mut unexpected: Vec<String> = rows
                .iter()
                .map(|r| r.text("account_id"))
                .filter(|a| !a.is_empty() && !scopes.contains(a))
                .collect();
            unexpected.sort();
            unexpected.dedup();
            if !unexpected.is_empty() {
                return Err(format!(
                    "MPT trả dữ liệu ngoài account đang đồng bộ: {}",
                    unexpected
                        .iter()
                        .take(10)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
        }
        let now = crate::profiles::now_aware();
        let e = |e: rusqlite::Error| e.to_string();
        let _w = self.write_lock();
        let mut db = self.connect().map_err(e)?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(e)?;
        let new_profile = tx
            .query_row(
                "SELECT 1 FROM call_records WHERE profile_id=? LIMIT 1",
                [profile],
                |_| Ok(()),
            )
            .optional()
            .map_err(e)?
            .is_none();
        let mut stats_ready = new_profile || Self::daily_stats_ready(&tx, profile).map_err(e)?;
        let (delete, insert, changed) =
            diff_by_second(&tx, profile, &rows, scopes, from, to).map_err(e)?;
        {
            let mut stmt = tx
                .prepare("DELETE FROM call_records WHERE rowid=?")
                .map_err(e)?;
            for rowid in delete {
                stmt.execute([rowid]).map_err(e)?;
            }
        }
        {
            let updates: Vec<String> = COLUMNS
                .iter()
                .skip(1)
                .map(|c| format!("{c}=excluded.{c}"))
                .collect();
            let sql = format!(
                "INSERT INTO call_records (profile_id, record_key, {}, raw_json, ingested_at) VALUES ({}) \
                ON CONFLICT(profile_id, record_key) DO UPDATE SET {}, raw_json=excluded.raw_json, ingested_at=excluded.ingested_at",
                COLUMNS.join(","),
                vec!["?"; COLUMNS.len() + 4].join(","),
                updates.join(", ")
            );
            let mut stmt = tx.prepare(&sql).map_err(e)?;
            for &i in &insert {
                let mut values = vec![Sql::Text(profile.into())];
                values.extend(stored_values(&rows[i]));
                values.push(Sql::Text(now.clone()));
                stmt.execute(params_from_iter(values)).map_err(e)?;
            }
        }
        stats_ready =
            stats_ready && (new_profile || Self::daily_stats_ready(&tx, profile).map_err(e)?);
        let mut partition_counts: Vec<((String, String), i64)> = Vec::new();
        for row in &rows {
            let stamp = row.text("start_stamp");
            if !stamp.is_empty() {
                let account = match row.text("account_id") {
                    a if a.is_empty() => "*".to_string(),
                    a => a,
                };
                let k = (account, stamp.chars().take(10).collect::<String>());
                match partition_counts.iter_mut().find(|(x, _)| *x == k) {
                    Some(slot) => slot.1 += 1,
                    None => partition_counts.push((k, 1)),
                }
            }
        }
        let revision: i64 = tx
            .query_row(
                "SELECT revision FROM data_revisions WHERE profile_id=?",
                [profile],
                |r| r.get(0),
            )
            .optional()
            .map_err(e)?
            .unwrap_or(0)
            + 1;
        tx.execute(
            "INSERT INTO data_revisions(profile_id,revision,updated_at) VALUES(?,?,?) \
            ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at",
            rusqlite::params![profile, revision, now],
        )
        .map_err(e)?;
        for day in days(from, to)? {
            for scope in scopes {
                tx.execute(
                    "INSERT INTO sync_days(profile_id,account_scope,day,synced_at) VALUES(?,?,?,?) \
                    ON CONFLICT(profile_id,account_scope,day) DO UPDATE SET synced_at=excluded.synced_at",
                    [profile, scope, &day, &now],
                )
                .map_err(e)?;
                let count: i64 = partition_counts
                    .iter()
                    .filter(|((account, d), _)| *d == day && (scope == "*" || account == scope))
                    .map(|(_, n)| n)
                    .sum();
                tx.execute(
                    "INSERT INTO sync_partitions(profile_id,account_scope,day,status,row_count,source_hash,started_at,completed_at,error,revision) \
                    VALUES(?,?,?,'complete',?,?,?,?,'',?) ON CONFLICT(profile_id,account_scope,day) DO UPDATE SET \
                    status='complete',row_count=excluded.row_count,source_hash=excluded.source_hash,\
                    completed_at=excluded.completed_at,error='',revision=excluded.revision",
                    rusqlite::params![profile, scope, day, count, digest, started, now, revision],
                )
                .map_err(e)?;
            }
        }
        let stored = rows
            .iter()
            .filter(|r| !r.text("start_stamp").is_empty())
            .count();
        tx.execute(
            "INSERT INTO ingestion_runs(profile_id,started_at,finished_at,from_day,to_day,account_scope,source_rows,stored_rows,source_hash,status,error) \
            VALUES(?,?,?,?,?,?,?,?,?,?,'')",
            rusqlite::params![profile, started, now, from, to, scopes.join(","), rows.len() as i64, stored as i64, digest, "ok"],
        )
        .map_err(e)?;
        if new_profile {
            refresh_daily_stats(&tx, profile, None)?;
        } else if stats_ready {
            // Ngày không có dòng nào ghi lại thì thống kê cũ vẫn đúng.
            for day in &changed {
                refresh_daily_stats(&tx, profile, Some((day, day)))?;
            }
            stats_current(&tx, profile).map_err(e)?;
        }
        tx.commit().map_err(e)?;
        Ok(
            json!({ "sourceRows": rows.len(), "storedRows": stored, "sourceHash": digest, "revision": revision }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_like_python() {
        // Kết quả của call_store._timestamp (Python 3.11).
        for (input, out) in [
            ("2026-12-04 10:05:06", "2026-12-04 10:05:06"),
            ("2026-12-04T10:05:06", "2026-12-04 10:05:06"),
            ("\"2026-12-04 10:05\"", "2026-12-04 10:05:00"),
            ("2026-12-04", "2026-12-04 00:00:00"),
            ("12/04/2026 10:00", "2026-12-04 10:00:00"),
            ("31/12/2026 10:00:01", "2026-12-31 10:00:01"),
            ("2026-2-3  1:2:3", "2026-02-03 01:02:03"),
            ("2026-02-30 10:00:00", ""),
            ("2026-12-04 10:00:60", ""),
            ("2026-12-04 10:00:00.5", ""),
            ("0000-01-01", ""),
            ("abc", ""),
        ] {
            assert_eq!(timestamp(Some(input)), out, "{input}");
        }
    }

    #[test]
    fn stale_days_are_split_per_account() {
        let root = std::env::temp_dir().join(format!("mpt-stale-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("data")).unwrap();
        let store = Store::new(&root);
        store.ensure_schema().unwrap();
        let now = Local::now();
        let day = |n: u64| {
            (now.date_naive() - chrono::Days::new(n))
                .format("%Y-%m-%d")
                .to_string()
        };
        let at = |t: chrono::DateTime<Local>| t.format("%Y-%m-%dT%H:%M:%S%:z").to_string();
        let (done, hour_ago) = (at(now), at(now - chrono::Duration::hours(1)));
        let db = store.connect().unwrap();
        for (scope, d, status, completed) in [
            ("514", day(3), "complete", &done),
            ("514", day(2), "complete", &done),
            ("514", day(0), "complete", &hour_ago),
            ("565", day(3), "complete", &done),
            ("565", day(2), "running", &done),
        ] {
            db.execute(
                "INSERT INTO sync_partitions(profile_id,account_scope,day,status,completed_at) VALUES('p',?,?,?,?)",
                [scope, d.as_str(), status, completed.as_str()],
            )
            .unwrap();
        }
        drop(db);
        let scopes = ["514", "565"].map(String::from).to_vec();
        let (from, to) = (day(3), day(0));
        let fresh_ok = store
            .stale_by_scope("p", &scopes, &from, &to, 2 * 60 * 60)
            .unwrap();
        let explicit = store.stale_by_scope("p", &scopes, &from, &to, 0).unwrap();
        let none = store
            .stale_by_scope("p", &scopes[..1], &day(3), &day(2), 0)
            .unwrap();
        let _ = std::fs::remove_dir_all(&root);
        // 514: ngày 1 chưa tải; hôm nay vừa tải 1 giờ trước nên còn tươi với ngưỡng 2 giờ.
        // 565: ngày 2 đang chạy dở, ngày 1 và hôm nay chưa tải.
        assert_eq!(
            fresh_ok,
            vec![
                ("514".to_string(), vec![day(1)]),
                ("565".to_string(), vec![day(2), day(1), day(0)]),
            ]
        );
        assert_eq!(explicit[0], ("514".to_string(), vec![day(1), day(0)]));
        // Phạm vi đủ hết thì không xuất hiện.
        assert!(none.is_empty());
    }

    #[test]
    fn reingest_writes_only_changed_seconds() {
        let root = std::env::temp_dir().join(format!("mpt-diff-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (a, b) = (Store::new(&root.join("a")), Store::new(&root.join("b")));
        a.ensure_schema().unwrap();
        b.ensure_schema().unwrap();
        let csv = |lines: &[&str]| {
            format!(
                "uuid,account_id,start_stamp,caller_id_number,destination_number,duration\n{}\n",
                lines.join("\n")
            )
        };
        let v1 = csv(&[
            "u1,a1,2026-12-01 10:00:00,1,9,5",
            "u2,a2,2026-12-01 10:00:00,2,9,5",
            "u3,a1,2026-12-01 11:00:00,3,9,5",
            "u4,a1,2026-12-02 08:00:00,4,9,5",
            "u5,a2,2026-12-02 08:00:00,5,9,5",
        ]);
        // u2 đổi thời lượng, u5 bị xoá, u6 mới chen vào giây đã có, u3 và u4 không đổi.
        let v2 = csv(&[
            "u1,a1,2026-12-01 10:00:00,1,9,5",
            "u2,a2,2026-12-01 10:00:00,2,9,7",
            "u3,a1,2026-12-01 11:00:00,3,9,5",
            "u4,a1,2026-12-02 08:00:00,4,9,5",
            "u6,a1,2026-12-02 08:00:00,0,9,5",
        ]);
        let all = ["*".to_string()];
        let names = HashMap::new();
        let ingest = |s: &Store, data: &str, scopes: &[String]| {
            s.ingest_csv(
                "p",
                data.as_bytes(),
                &names,
                scopes,
                "2026-12-01",
                "2026-12-02",
            )
            .unwrap()
        };
        let read = |s: &Store| -> Vec<(i64, String, String)> {
            let db = s.connect().unwrap();
            let mut st = db
                .prepare("SELECT rowid, record_key, raw_json || account_id || duration FROM call_records ORDER BY start_stamp, rowid")
                .unwrap();
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        ingest(&a, &v1, &all);
        let before = read(&a);
        ingest(&a, &v2, &all);
        ingest(&b, &v2, &all);
        let (after, fresh) = (read(&a), read(&b));
        let strip = |v: &[(i64, String, String)]| {
            v.iter()
                .map(|x| (x.1.clone(), x.2.clone()))
                .collect::<Vec<_>>()
        };
        assert_eq!(strip(&after), strip(&fresh), "giống hệt nạp mới từ đầu");
        let stats = |s: &Store| -> Vec<String> {
            let db = s.connect().unwrap();
            let mut st = db
                .prepare("SELECT day||account_id||telco||direction||row_count||total_billsec||min_stamp||max_stamp FROM call_daily_stats ORDER BY 1")
                .unwrap();
            st.query_map([], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(stats(&a), stats(&b), "thống kê ngày giống nạp mới");
        assert_eq!(stats(&a).len(), 3);
        let rowid = |v: &[(i64, String, String)], k: &str| v.iter().find(|x| x.1 == k).unwrap().0;
        assert_eq!(
            rowid(&after, "u3"),
            rowid(&before, "u3"),
            "giây không đổi giữ nguyên dòng"
        );
        assert_ne!(
            rowid(&after, "u4"),
            rowid(&before, "u4"),
            "giây có dòng mới được ghi lại cả giây"
        );

        // Nạp riêng a1 (không đổi): giây 10:00 có a1 nằm trước a2 nên phải ghi lại để a1 xếp sau a2 như cũ.
        let a1 = csv(&[
            "u1,a1,2026-12-01 10:00:00,1,9,5",
            "u3,a1,2026-12-01 11:00:00,3,9,5",
            "u4,a1,2026-12-02 08:00:00,4,9,5",
            "u6,a1,2026-12-02 08:00:00,0,9,5",
        ]);
        let stats_before = stats(&a);
        ingest(&a, &a1, &["a1".to_string()]);
        assert_eq!(stats(&a), stats_before);
        let scoped = read(&a);
        let order: Vec<&str> = scoped.iter().map(|x| x.1.as_str()).collect();
        assert_eq!(order, ["u2", "u1", "u3", "u6", "u4"]);
        assert_eq!(rowid(&scoped, "u3"), rowid(&before, "u3"));
        let status = a.status("p", false).unwrap();
        let _ = std::fs::remove_dir_all(&root);
        assert!(status["updatedAt"].is_string());
    }

    #[test]
    fn numbers_like_python() {
        let n = |s: &str| number(&Cell::Text(s.into()), Cell::None);
        assert_eq!(n("1,234"), Cell::Num(1234.0));
        assert_eq!(n(" 12.50 "), Cell::Num(12.5));
        assert_eq!(n("1_000"), Cell::Num(1000.0));
        assert_eq!(n("1__0"), Cell::None);
        assert_eq!(n("0x10"), Cell::None);
        assert_eq!(n("abc"), Cell::None);
        assert_eq!(n("1e3"), Cell::Num(1000.0));
        assert_eq!(py_number(1234.0), "1234");
        assert_eq!(py_number(2.5), "2.5");
        assert_eq!(Cell::Num(0.0).py_or_empty(), "");
    }
}
