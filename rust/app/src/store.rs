//! Lớp lưu trữ SQLite (= các phần đọc + dọn dẹp của legacy/scripts/call_store.py).

use chrono::{DateTime, FixedOffset, NaiveDateTime};
use rusqlite::{Connection, OptionalExtension, params_from_iter, types::ValueRef};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const RETENTION_DAYS: i64 = 60;
/// COLUMNS của call_store.py (thứ tự cột trong CSV xuất ra).
pub const COLUMNS: [&str; 26] = [
    "uuid",
    "account_id",
    "account_name",
    "caller_id_number",
    "destination_number",
    "ani",
    "direction",
    "calltype",
    "start_stamp",
    "answer_stamp",
    "end_stamp",
    "duration",
    "billsec",
    "hangup_cause",
    "status_code",
    "telco",
    "mos",
    "quality_pct",
    "jitter_min",
    "jitter_max",
    "jitter_loss_rate",
    "packet_count",
    "skip_packet_count",
    "rtcp_packet_count",
    "rtcp_rtt",
    "gateway",
];

/// Bảng/index như CallStore._initialize của call_store.py (không có DROP index telco: compact() lo việc đó).
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS call_records (
    profile_id TEXT NOT NULL, record_key TEXT NOT NULL, uuid TEXT NOT NULL, account_id TEXT, account_name TEXT,
    caller_id_number TEXT, destination_number TEXT, ani TEXT, direction TEXT, calltype TEXT,
    start_stamp TEXT NOT NULL, answer_stamp TEXT, end_stamp TEXT, duration REAL, billsec REAL, hangup_cause TEXT,
    status_code REAL, telco TEXT, mos REAL, quality_pct REAL, jitter_min REAL, jitter_max REAL, jitter_loss_rate REAL,
    packet_count REAL, skip_packet_count REAL, rtcp_packet_count REAL, rtcp_rtt REAL, gateway TEXT,
    raw_json TEXT NOT NULL DEFAULT '{}', ingested_at TEXT NOT NULL,
    PRIMARY KEY (profile_id, record_key));
CREATE INDEX IF NOT EXISTS idx_calls_profile_time ON call_records(profile_id, start_stamp);
CREATE INDEX IF NOT EXISTS idx_calls_time ON call_records(start_stamp);
CREATE INDEX IF NOT EXISTS idx_calls_profile_metrics ON call_records(profile_id,start_stamp,hangup_cause,duration,billsec);
CREATE INDEX IF NOT EXISTS idx_calls_profile_account_time ON call_records(profile_id, account_id, start_stamp);
CREATE INDEX IF NOT EXISTS idx_calls_profile_caller_time ON call_records(profile_id, caller_id_number, start_stamp);
CREATE TABLE IF NOT EXISTS sync_days (
    profile_id TEXT NOT NULL, account_scope TEXT NOT NULL, day TEXT NOT NULL, synced_at TEXT NOT NULL,
    PRIMARY KEY(profile_id, account_scope, day));
CREATE INDEX IF NOT EXISTS idx_sync_days_profile_day_scope ON sync_days(profile_id, day, account_scope);
CREATE TABLE IF NOT EXISTS sync_partitions (
    profile_id TEXT NOT NULL, account_scope TEXT NOT NULL, day TEXT NOT NULL, status TEXT NOT NULL,
    row_count INTEGER NOT NULL DEFAULT 0, source_hash TEXT NOT NULL DEFAULT '', started_at TEXT, completed_at TEXT,
    error TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(profile_id, account_scope, day));
CREATE INDEX IF NOT EXISTS idx_sync_partitions_profile_day_scope ON sync_partitions(profile_id, day, account_scope);
CREATE TABLE IF NOT EXISTS data_revisions (
    profile_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS call_daily_stats (
    profile_id TEXT NOT NULL, day TEXT NOT NULL, account_id TEXT NOT NULL, telco TEXT NOT NULL, direction TEXT NOT NULL,
    row_count INTEGER NOT NULL, total_billsec REAL NOT NULL, min_stamp TEXT NOT NULL, max_stamp TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(profile_id, day, account_id, telco, direction));
CREATE TABLE IF NOT EXISTS daily_stats_state (profile_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
CREATE TRIGGER IF NOT EXISTS invalidate_moved_call_stats
AFTER UPDATE OF start_stamp ON call_records
WHEN substr(OLD.start_stamp,1,10) <> substr(NEW.start_stamp,1,10)
BEGIN
    DELETE FROM daily_stats_state WHERE profile_id=OLD.profile_id;
END;
CREATE TABLE IF NOT EXISTS account_name_maps (
    profile_id TEXT NOT NULL, account_id TEXT NOT NULL, account_name TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(profile_id, account_id));
CREATE TABLE IF NOT EXISTS gateway_mappings (
    profile_id TEXT NOT NULL, account_id TEXT NOT NULL, routing_id TEXT NOT NULL,
    routing_name TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
    PRIMARY KEY(profile_id, account_id, routing_id));
CREATE TABLE IF NOT EXISTS gateway_cids (
    profile_id TEXT NOT NULL, cid TEXT NOT NULL, account_id TEXT NOT NULL, routing_id TEXT NOT NULL,
    routing_name TEXT NOT NULL DEFAULT '', gateway TEXT NOT NULL DEFAULT '', telco_status_json TEXT NOT NULL DEFAULT '{}',
    built_at TEXT NOT NULL,
    PRIMARY KEY(profile_id, cid));
CREATE TABLE IF NOT EXISTS ingestion_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, profile_id TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT NOT NULL,
    from_day TEXT, to_day TEXT, account_scope TEXT, source_rows INTEGER NOT NULL, stored_rows INTEGER NOT NULL,
    source_hash TEXT NOT NULL, status TEXT NOT NULL, error TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_ingestion_runs_profile_finished ON ingestion_runs(profile_id, finished_at DESC);
";

pub struct Store {
    pub path: PathBuf,
    /// Một người ghi mỗi lúc trong tiến trình: ai đến sau thì chờ ở đây thay vì hết 30 s busy_timeout rồi "database is locked".
    write: std::sync::Mutex<()>,
}

/// Thời điểm theo datetime.fromisoformat của Python: có múi giờ hoặc không.
#[derive(Clone, Copy)]
pub enum When {
    Aware(DateTime<FixedOffset>),
    Naive(NaiveDateTime),
}
fn parse_iso(s: &str) -> Option<When> {
    for f in [
        "%Y-%m-%dT%H:%M:%S%:z",
        "%Y-%m-%dT%H:%M:%S%.f%:z",
        "%Y-%m-%d %H:%M:%S%:z",
    ] {
        if let Ok(d) = DateTime::parse_from_str(s, f) {
            return Some(When::Aware(d));
        }
    }
    for f in [
        "%Y-%m-%dT%H:%M:%S",
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M",
    ] {
        if let Ok(d) = NaiveDateTime::parse_from_str(s, f) {
            return Some(When::Naive(d));
        }
    }
    None
}
impl When {
    /// Thời điểm tuyệt đối (giây); không múi giờ thì hiểu theo giờ máy như astimezone() của Python.
    pub fn timestamp(self) -> Option<i64> {
        use chrono::TimeZone;
        match self {
            When::Aware(d) => Some(d.timestamp()),
            When::Naive(d) => chrono::Local
                .from_local_datetime(&d)
                .earliest()
                .map(|x| x.timestamp()),
        }
    }
}
/// isoformat(timespec="seconds")
fn iso_seconds(w: When) -> String {
    match w {
        When::Aware(d) => d.format("%Y-%m-%dT%H:%M:%S%:z").to_string(),
        When::Naive(d) => d.format("%Y-%m-%dT%H:%M:%S").to_string(),
    }
}

/// repr(float) của Python: số ngắn nhất đọc lại đúng; dạng mũ khi mũ < -4 hoặc >= 16.
pub fn py_float(f: f64) -> String {
    if f.is_nan() {
        return "nan".into();
    }
    if f.is_infinite() {
        return if f > 0.0 { "inf".into() } else { "-inf".into() };
    }
    if f == 0.0 {
        return if f.is_sign_negative() {
            "-0.0".into()
        } else {
            "0.0".into()
        };
    }
    let sci = format!("{:e}", f.abs()); // "d.ddde±x", ngắn nhất đọc lại đúng
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let exp: i32 = exp.parse().unwrap_or(0);
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let sign = if f < 0.0 { "-" } else { "" };
    if (-4..16).contains(&exp) {
        let point = exp + 1; // số chữ số trước dấu chấm
        let s = if point <= 0 {
            format!("0.{}{}", "0".repeat((-point) as usize), digits)
        } else if point as usize >= digits.len() {
            format!("{}{}.0", digits, "0".repeat(point as usize - digits.len()))
        } else {
            format!(
                "{}.{}",
                &digits[..point as usize],
                &digits[point as usize..]
            )
        };
        format!("{sign}{s}")
    } else {
        let m = if digits.len() > 1 {
            format!("{}.{}", &digits[..1], &digits[1..])
        } else {
            digits
        };
        format!(
            "{sign}{m}e{}{:02}",
            if exp < 0 { "-" } else { "+" },
            exp.abs()
        )
    }
}
/// Một trường CSV như csv.writer của Python (QUOTE_MINIMAL, lineterminator "\n").
fn csv_field(out: &mut Vec<u8>, v: ValueRef) {
    let text = match v {
        ValueRef::Null => return,
        ValueRef::Integer(i) => i.to_string(),
        ValueRef::Real(f) => py_float(f),
        ValueRef::Text(t) | ValueRef::Blob(t) => String::from_utf8_lossy(t).into_owned(),
    };
    if text.contains([',', '"', '\n', '\r']) {
        out.push(b'"');
        out.extend_from_slice(text.replace('"', "\"\"").as_bytes());
        out.push(b'"');
    } else {
        out.extend_from_slice(text.as_bytes());
    }
}

impl Store {
    pub fn new(root: &Path) -> Store {
        Store {
            path: root.join("data").join("calls.sqlite3"),
            write: std::sync::Mutex::new(()),
        }
    }

    /// Giữ suốt một giao dịch ghi (khóa hỏng vì luồng khác panic thì vẫn dùng tiếp).
    pub(crate) fn write_lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.write.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// = CallStore._initialize(): tạo bảng/index còn thiếu (máy mới chưa có DB thì mọi API báo "no such table").
    /// auto_vacuum phải đặt trước khi file có trang nào, nên dùng kết nối riêng trước khi bật WAL.
    pub fn ensure_schema(&self) -> rusqlite::Result<()> {
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let raw = Connection::open(&self.path)?;
        raw.busy_timeout(Duration::from_secs(30))?;
        raw.execute_batch("PRAGMA auto_vacuum=INCREMENTAL;")?;
        let _: String = raw.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        drop(raw);
        let _w = self.write_lock();
        self.connect()?.execute_batch(SCHEMA)
    }

    /// = CallStore.connect(): WAL, busy_timeout 30 s.
    pub fn connect(&self) -> rusqlite::Result<Connection> {
        let db = Connection::open(&self.path)?;
        db.busy_timeout(Duration::from_secs(30))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;",
        )?;
        Ok(db)
    }

    /// = analytics_revision(profile_id): "{revision}:{gateway built_at}:{tên tài khoản updated_at}"
    pub fn analytics_revision(&self, profile: &str) -> rusqlite::Result<String> {
        let db = self.connect()?;
        let rev: Option<i64> = db
            .query_row(
                "SELECT revision FROM data_revisions WHERE profile_id=?",
                [profile],
                |r| r.get(0),
            )
            .optional()?;
        let gw: String = db.query_row(
            "SELECT COALESCE(MAX(built_at),'') FROM gateway_cids WHERE profile_id=?",
            [profile],
            |r| r.get(0),
        )?;
        let names: String = db.query_row("SELECT COALESCE(MAX(updated_at),'') FROM account_name_maps WHERE profile_id IN (?, '')", [profile], |r| r.get(0))?;
        Ok(format!("{}:{gw}:{names}", rev.unwrap_or(0)))
    }

    /// = _sync_times_by_day: mỗi ngày, thời điểm đồng bộ của từng phạm vi (None = chưa đồng bộ trọn).
    pub(crate) fn sync_times(
        db: &Connection,
        profile: &str,
        scopes: &[String],
        from: &str,
        to: &str,
    ) -> rusqlite::Result<Vec<(String, Vec<Option<When>>)>> {
        let mut candidates: Vec<String> = Vec::new();
        for s in scopes.iter().cloned().chain(["*".to_string()]) {
            if !candidates.contains(&s) {
                candidates.push(s);
            }
        }
        let ph = vec!["?"; candidates.len()].join(",");
        let mut values = vec![profile.to_string(), from.to_string(), to.to_string()];
        values.extend(candidates.iter().cloned());
        let all: Vec<String> = values
            .iter()
            .cloned()
            .chain(values.iter().cloned())
            .collect();
        let sql = format!(
            "SELECT account_scope,day,CASE WHEN status='complete' THEN completed_at ELSE NULL END AS synced_at \
            FROM sync_partitions WHERE profile_id=? AND day>=? AND day<=? AND account_scope IN ({ph}) UNION ALL \
            SELECT d.account_scope,d.day,d.synced_at FROM sync_days d WHERE d.profile_id=? AND d.day>=? AND d.day<=? \
            AND d.account_scope IN ({ph}) AND NOT EXISTS (SELECT 1 FROM sync_partitions p WHERE p.profile_id=d.profile_id \
            AND p.account_scope=d.account_scope AND p.day=d.day)"
        );
        let mut indexed: std::collections::HashMap<(String, String), Option<String>> =
            std::collections::HashMap::new();
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(&all))?;
        while let Some(r) = rows.next()? {
            indexed.insert((r.get(0)?, r.get(1)?), r.get(2)?);
        }
        let (Ok(start), Ok(end)) = (
            chrono::NaiveDate::parse_from_str(from, "%Y-%m-%d"),
            chrono::NaiveDate::parse_from_str(to, "%Y-%m-%d"),
        ) else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        let mut day = start;
        while day <= end {
            let key = day.format("%Y-%m-%d").to_string();
            let times = scopes
                .iter()
                .map(|scope| {
                    let raw = match indexed.get(&(scope.clone(), key.clone())) {
                        None if scope != "*" => indexed
                            .get(&("*".to_string(), key.clone()))
                            .cloned()
                            .flatten(),
                        other => other.cloned().flatten(),
                    };
                    raw.and_then(|s| parse_iso(&s))
                })
                .collect();
            out.push((key, times));
            match day.succ_opt() {
                Some(next) => day = next,
                None => break,
            }
        }
        Ok(out)
    }

    /// = scope_summary(params, account_scopes)
    pub fn scope_summary(
        &self,
        params: &Map<String, Value>,
        scopes: &[String],
    ) -> Result<Value, String> {
        let s = |k: &str| {
            params
                .get(k)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let scopes: Vec<String> = if scopes.is_empty() {
            vec!["*".into()]
        } else {
            scopes.to_vec()
        };
        let (where_sql, values) = analytics::where_of(params);
        let db = self.connect().map_err(|e| e.to_string())?;
        let (rows, last): (i64, Option<String>) = db
            .query_row(
                &format!("SELECT COUNT(*), MAX(start_stamp) FROM call_records WHERE {where_sql}"),
                params_from_iter(&values),
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        let coverage =
            Self::sync_times(&db, &s("profile_id"), &scopes, &s("from_day"), &s("to_day"))
                .map_err(|e| e.to_string())?;
        let mut missing = Vec::new();
        let mut missing_scope = vec![false; scopes.len()];
        let mut synced: Vec<When> = Vec::new();
        for (day, times) in coverage {
            if times.iter().any(Option::is_none) {
                missing.push(day);
            }
            for (flag, t) in missing_scope.iter_mut().zip(&times) {
                *flag |= t.is_none();
            }
            synced.extend(times.into_iter().flatten());
        }
        // min() của Python: so thời điểm thật; trộn có/không múi giờ thì Python báo lỗi.
        let oldest = match (
            synced.iter().all(|w| matches!(w, When::Aware(_))),
            synced.iter().all(|w| matches!(w, When::Naive(_))),
        ) {
            _ if synced.is_empty() => None,
            (true, _) => synced.iter().copied().min_by_key(|w| match w {
                When::Aware(d) => d.timestamp(),
                When::Naive(_) => 0,
            }),
            (_, true) => synced.iter().copied().min_by_key(|w| match w {
                When::Naive(d) => d.and_utc().timestamp(),
                When::Aware(_) => 0,
            }),
            _ => return Err("can't compare offset-naive and offset-aware datetimes".into()),
        };
        Ok(
            json!({ "rows": rows, "lastCall": last.unwrap_or_default(), "syncedAt": oldest.map(iso_seconds).unwrap_or_default(), "missingDays": missing,
                "missingAccounts": scopes.iter().zip(&missing_scope).filter(|(s, m)| **m && s.as_str() != "*").map(|(s, _)| s).collect::<Vec<_>>() }),
        )
    }

    pub(crate) fn daily_stats_ready(db: &Connection, profile: &str) -> rusqlite::Result<bool> {
        db.query_row("SELECT 1 FROM daily_stats_state s WHERE s.profile_id=? AND s.revision=COALESCE((SELECT revision FROM data_revisions \
            WHERE profile_id=s.profile_id),0)", [profile], |_| Ok(())).optional().map(|r| r.is_some())
    }

    pub fn file_bytes(&self) -> u64 {
        ["", "-wal"]
            .iter()
            .filter_map(|suffix| std::fs::metadata(format!("{}{suffix}", self.path.display())).ok())
            .map(|m| m.len())
            .sum()
    }

    /// = status(profile_id, light) (không cache: luôn đọc mới).
    pub fn status(&self, profile: &str, light: bool) -> rusqlite::Result<Value> {
        let db = self.connect()?;
        let value = |r: &rusqlite::Row, i: usize| -> rusqlite::Result<Value> {
            Ok(match r.get_ref(i)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(f) => json!(f),
                ValueRef::Text(t) | ValueRef::Blob(t) => json!(String::from_utf8_lossy(t)),
            })
        };
        let (rows, min_day, max_day, updated) = if Self::daily_stats_ready(&db, profile)? {
            db.query_row("SELECT COALESCE(SUM(row_count),0),MIN(day),MAX(day),MAX(updated_at) FROM call_daily_stats WHERE profile_id=?",
                [profile], |r| Ok((value(r, 0)?, value(r, 1)?, value(r, 2)?, value(r, 3)?)))?
        } else {
            let rows: i64 = db.query_row(
                "SELECT COUNT(*) FROM call_records WHERE profile_id=?",
                [profile],
                |r| r.get(0),
            )?;
            let edge = |order: &str| -> rusqlite::Result<Value> {
                let s: Option<String> = db.query_row(&format!("SELECT start_stamp FROM call_records WHERE profile_id=? ORDER BY start_stamp {order} LIMIT 1"),
                    [profile], |r| r.get(0)).optional()?;
                Ok(s.map_or(Value::Null, |s| {
                    json!(s.chars().take(10).collect::<String>())
                }))
            };
            let updated = if light {
                Value::Null
            } else {
                db.query_row(
                    "SELECT MAX(ingested_at) FROM call_records WHERE profile_id=?",
                    [profile],
                    |r| value(r, 0),
                )?
            };
            (json!(rows), edge("ASC")?, edge("DESC")?, updated)
        };
        // Dòng không đổi giữ ingested_at cũ khi nạp lại, nên lấy thêm giờ của lần nạp cuối có ghi dòng
        // mà khoảng ngày còn dữ liệu (bỏ lần nạp có dữ liệu đã bị xoá hết theo hạn lưu).
        let updated = match (updated, &min_day) {
            (Value::String(at), Value::String(first_day)) => {
                let last: Option<String> = db.query_row(
                    "SELECT MAX(finished_at) FROM ingestion_runs WHERE profile_id=? AND status='ok' AND stored_rows>0 AND to_day>=?",
                    [profile, first_day], |r| r.get(0))?;
                json!(last.filter(|l| *l > at).unwrap_or(at))
            }
            (other, _) => other,
        };
        let total: i64 = db.query_row("SELECT COUNT(*) FROM call_records", [], |r| r.get(0))?;
        let page_size: i64 = db.query_row("PRAGMA page_size", [], |r| r.get(0))?;
        let free_pages: i64 = db.query_row("PRAGMA freelist_count", [], |r| r.get(0))?;
        let auto_vacuum: i64 = db.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
        let run = db.query_row("SELECT started_at,finished_at,from_day,to_day,account_scope,source_rows,stored_rows,status,error FROM ingestion_runs \
            WHERE profile_id=? ORDER BY id DESC LIMIT 1", [profile], |r| {
            let names = ["started_at", "finished_at", "from_day", "to_day", "account_scope", "source_rows", "stored_rows", "status", "error"];
            let mut o = Map::new();
            for (i, n) in names.iter().enumerate() { o.insert((*n).into(), value(r, i)?); }
            Ok(Value::Object(o))
        }).optional()?;
        drop(db);
        Ok(
            json!({ "rows": rows, "dateMin": min_day, "dateMax": max_day, "updatedAt": updated, "retentionDays": RETENTION_DAYS,
            "totalRows": total, "databaseBytes": self.file_bytes(), "freeBytes": free_pages * page_size, "autoVacuum": auto_vacuum,
            "lastSync": run.unwrap_or(Value::Null) }),
        )
    }

    /// = stream_csv(params): BOM + header + mọi dòng theo start_stamp, đúng từng byte như csv.writer.
    pub fn csv(&self, params: &Map<String, Value>) -> rusqlite::Result<Vec<u8>> {
        let mut all = Vec::new();
        self.csv_stream(params, &mut |chunk| {
            all.extend_from_slice(&chunk);
            true
        })?;
        Ok(all)
    }

    /// Như `csv` nhưng gửi từng khúc ~256 KB (59 ngày thật = 648 MB, dựng cả file thì RAM đỉnh 1,8 GB).
    /// Lỗi truy vấn xảy ra trước khúc đầu; `send` trả false (người nhận đã đi) thì dừng.
    pub fn csv_stream(
        &self,
        params: &Map<String, Value>,
        send: &mut dyn FnMut(Vec<u8>) -> bool,
    ) -> rusqlite::Result<()> {
        const CHUNK: usize = 256 * 1024;
        let (where_sql, values) = analytics::where_of(params);
        let db = self.connect()?;
        let mut stmt = db.prepare(&format!(
            "SELECT {} FROM call_records WHERE {where_sql} ORDER BY start_stamp, rowid",
            COLUMNS.join(",")
        ))?;
        let mut rows = stmt.query(params_from_iter(&values))?;
        let mut out = Vec::with_capacity(CHUNK + 4096);
        out.extend_from_slice(b"\xef\xbb\xbf");
        out.extend_from_slice(COLUMNS.join(",").as_bytes());
        out.push(b'\n');
        while let Some(r) = rows.next()? {
            for i in 0..COLUMNS.len() {
                if i > 0 {
                    out.push(b',');
                }
                csv_field(&mut out, r.get_ref(i)?);
            }
            out.push(b'\n');
            if out.len() >= CHUNK
                && !send(std::mem::replace(
                    &mut out,
                    Vec::with_capacity(CHUNK + 4096),
                ))
            {
                return Ok(());
            }
        }
        send(out);
        Ok(())
    }

    /// Sắp lại bảng (ADR-010): chép `call_records` theo (profile_id, start_stamp, rowid) để dữ liệu
    /// một profile nằm liền nhau trên đĩa, tạo lại index (bỏ index telco không dùng) và trigger,
    /// rồi VACUUM. Dữ liệu và thứ tự đọc không đổi nên revision/cache vẫn hợp lệ.
    /// `step` nhận tên bước đang chạy để báo tiến độ. Trả {beforeBytes, afterBytes} như bản Python.
    pub fn compact(&self, step: &dyn Fn(&str)) -> rusqlite::Result<Value> {
        let before = self.file_bytes();
        let _w = self.write_lock();
        let mut db = Connection::open(&self.path)?;
        db.busy_timeout(Duration::from_secs(120))?;
        db.execute_batch("PRAGMA foreign_keys=OFF;")?;
        // WAL ghi mọi trang hai lần (vào -wal rồi checkpoint). Không còn kết nối nào khác thì sắp lại
        // ở DELETE: DB thật 317 s -> 249 s. Còn kết nối khác thì SQLite giữ WAL, chạy như cũ. Nếu dừng
        // giữa chừng, connect() lần sau tự đặt lại WAL.
        let journal: String = db.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
        let table_sql: String = db.query_row(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='call_records'",
            [],
            |r| r.get(0),
        )?;
        let extras: Vec<String> = {
            let mut s = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='call_records' AND type IN ('index','trigger') \
                AND sql IS NOT NULL AND name<>'idx_calls_profile_telco_time' ORDER BY type, name")?;
            s.query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        step("copy");
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch("DROP TABLE IF EXISTS call_records_new;")?;
        tx.execute_batch(&table_sql.replacen("call_records", "call_records_new", 1))?;
        tx.execute_batch("INSERT INTO call_records_new SELECT * FROM call_records ORDER BY profile_id, start_stamp, rowid;")?;
        tx.execute_batch(
            "DROP TABLE call_records; ALTER TABLE call_records_new RENAME TO call_records;",
        )?;
        step("index");
        for sql in &extras {
            tx.execute_batch(sql)?;
        }
        tx.commit()?;
        step("vacuum");
        db.execute_batch(
            "PRAGMA auto_vacuum=INCREMENTAL; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);",
        )?;
        if journal.eq_ignore_ascii_case("delete") {
            let _: String = db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
        }
        Ok(json!({ "beforeBytes": before, "afterBytes": self.file_bytes() }))
    }

    /// Có cần sắp lại không (ADR-013): còn index telco (chưa sắp lần nào), hoặc trang trống > 10%.
    pub fn needs_compact(&self) -> rusqlite::Result<bool> {
        let db = self.connect()?;
        let telco: i64 = db.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name='idx_calls_profile_telco_time'",
            [],
            |r| r.get(0),
        )?;
        let pages: i64 = db.query_row("PRAGMA page_count", [], |r| r.get(0))?;
        let free: i64 = db.query_row("PRAGMA freelist_count", [], |r| r.get(0))?;
        Ok(telco > 0 || (pages > 0 && free * 10 > pages))
    }

    /// = cleanup(): xóa dữ liệu ngoài cửa sổ 60 ngày, tăng revision các profile bị xóa.
    pub fn cleanup(&self) -> rusqlite::Result<usize> {
        let today = analytics::clock::now().date_naive();
        let cutoff = (today - chrono::Days::new((RETENTION_DAYS - 1).max(0) as u64))
            .format("%Y-%m-%d")
            .to_string();
        let stamp = format!("{cutoff} 00:00:00");
        let _w = self.write_lock();
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let affected: Vec<String> = {
            let mut s = tx.prepare("SELECT DISTINCT profile_id FROM call_records INDEXED BY idx_calls_time WHERE start_stamp < ?")?;
            s.query_map([&stamp], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?
        };
        let mut ready = Vec::new();
        for p in &affected {
            if Self::daily_stats_ready(&tx, p)? {
                ready.push(p.clone());
            }
        }
        let calls = tx.execute("DELETE FROM call_records WHERE start_stamp < ?", [&stamp])?;
        tx.execute("DELETE FROM call_daily_stats WHERE day < ?", [&cutoff])?;
        let now = analytics::clock::now()
            .format("%Y-%m-%dT%H:%M:%S%:z")
            .to_string();
        for p in &affected {
            tx.execute("INSERT INTO data_revisions(profile_id,revision,updated_at) VALUES(?,1,?) \
                ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1,updated_at=excluded.updated_at", [p, &now])?;
        }
        for p in &ready {
            tx.execute("UPDATE daily_stats_state SET revision=(SELECT revision FROM data_revisions WHERE profile_id=?) WHERE profile_id=?", [p, p])?;
        }
        tx.execute("DELETE FROM sync_days WHERE day < ?", [&cutoff])?;
        tx.execute("DELETE FROM sync_partitions WHERE day < ?", [&cutoff])?;
        let old = (analytics::clock::now() - chrono::Duration::days(90))
            .format("%Y-%m-%dT%H:%M:%S%:z")
            .to_string();
        tx.execute("DELETE FROM ingestion_runs WHERE finished_at < ?", [&old])?;
        if calls > 0 {
            tx.execute_batch("PRAGMA incremental_vacuum(1024)")?;
        }
        tx.commit()?;
        Ok(calls)
    }
}

#[cfg(test)]
mod tests {
    use super::py_float;

    #[test]
    fn scope_summary_names_accounts_not_synced() {
        let root = std::env::temp_dir().join(format!("mpt-scope-{}", std::process::id()));
        std::fs::create_dir_all(root.join("data")).unwrap();
        let store = super::Store::new(&root);
        let db = store.connect().unwrap();
        db.execute_batch(
            "CREATE TABLE call_records (profile_id TEXT, account_id TEXT, start_stamp TEXT);
             CREATE TABLE sync_partitions (profile_id TEXT, account_scope TEXT, day TEXT, status TEXT, completed_at TEXT);
             CREATE TABLE sync_days (profile_id TEXT, account_scope TEXT, day TEXT, synced_at TEXT);
             INSERT INTO sync_partitions VALUES ('p','514','2026-12-04','complete','2026-12-05T10:00:00+07:00'),
               ('p','514','2026-12-05','complete','2026-12-05T10:00:00+07:00'),
               ('p','565','2026-12-05','complete','2026-12-05T10:00:00+07:00');",
        )
        .unwrap();
        let params: serde_json::Map<String, serde_json::Value> = serde_json::from_str(
            r#"{"profile_id":"p","from_day":"2026-12-04","to_day":"2026-12-05","account_id":"514,565,566"}"#,
        )
        .unwrap();
        let scopes: Vec<String> = ["514", "565", "566"].map(String::from).to_vec();
        let out = store.scope_summary(&params, &scopes).unwrap();
        drop(db);
        let _ = std::fs::remove_dir_all(&root);
        // 565 thiếu ngày 04, 566 chưa tải ngày nào; 514 đủ.
        assert_eq!(out["missingAccounts"], serde_json::json!(["565", "566"]));
        assert_eq!(
            out["missingDays"],
            serde_json::json!(["2026-12-04", "2026-12-05"])
        );
    }

    #[test]
    fn fresh_folder_gets_schema() {
        let root = std::env::temp_dir().join(format!("mpt-schema-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let store = super::Store::new(&root);
        store.ensure_schema().unwrap();
        store.ensure_schema().unwrap(); // chạy lại lần sau khởi động không lỗi
        let status = store.status("p", true).unwrap();
        let db = store.connect().unwrap();
        let auto_vacuum: i64 = db
            .query_row("PRAGMA auto_vacuum", [], |r| r.get(0))
            .unwrap();
        drop(db);
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(status["rows"], serde_json::json!(0));
        assert_eq!(auto_vacuum, 2, "INCREMENTAL phải đặt trước khi bật WAL");
    }

    #[test]
    fn float_repr_like_python() {
        for (f, s) in [
            (38.0, "38.0"),
            (1e-5, "1e-05"),
            (1e-4, "0.0001"),
            (1e16, "1e+16"),
            (1e15, "1000000000000000.0"),
            (123_456_789_012_345_680.0, "1.2345678901234568e+17"),
            (2.5e-7, "2.5e-07"),
            (123_456_789.25, "123456789.25"),
            (0.1, "0.1"),
            (-0.0, "-0.0"),
            (1.5e300, "1.5e+300"),
            (-3.75, "-3.75"),
        ] {
            assert_eq!(py_float(f), s, "{f}");
        }
    }
}
