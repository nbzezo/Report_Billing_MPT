//! = loadDataset / whereOf / readDailyStats / datasetMeta / previewRows của analytics-worker.js.

use crate::js;
use crate::table::{self, RowFilter, Table};
use crate::time;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value, json};
use std::path::Path;

/// Tham số truy vấn (QUERY_KEYS) dạng chuỗi như analytics-worker.js nhận.
pub fn param(p: &Map<String, Value>, key: &str) -> String {
    match p.get(key) {
        Some(v) if js::truthy(Some(v)) => js::to_js_string(Some(v)),
        _ => String::new(),
    }
}

fn direction_filter(value: &str) -> Option<[&'static str; 2]> {
    match value {
        "1" | "outbound" | "external" => Some(["outbound", "external"]),
        "2" | "inbound" | "internal" => Some(["inbound", "internal"]),
        _ => None,
    }
}

/// = whereOf(params) -> (sql, values)
pub fn where_of(p: &Map<String, Value>) -> (String, Vec<String>) {
    let mut clauses = vec![
        "profile_id=?".to_string(),
        "start_stamp>=?".into(),
        "start_stamp<=?".into(),
    ];
    let mut values = vec![
        param(p, "profile_id"),
        format!("{} 00:00:00", param(p, "from_day")),
        format!("{} 23:59:59", param(p, "to_day")),
    ];
    let accounts: Vec<String> = param(p, "account_id")
        .split(',')
        .filter(|x| !x.is_empty() && *x != "0")
        .map(String::from)
        .collect();
    if !accounts.is_empty() {
        clauses.push(format!(
            "account_id IN ({})",
            vec!["?"; accounts.len()].join(",")
        ));
        values.extend(accounts);
    }
    for (name, column) in [
        ("caller_number", "caller_id_number"),
        ("dest_number", "destination_number"),
        ("outbound", "direction"),
        ("hangupcause", "hangup_cause"),
        ("calltype", "calltype"),
        ("telco", "telco"),
    ] {
        let mut value = param(p, name);
        if name == "calltype" {
            value = match value.as_str() {
                "1" => "Unknown".into(),
                "2" => "Local".into(),
                "3" => "External".into(),
                _ => value,
            };
        }
        if value.is_empty() || value == "0" {
            continue;
        }
        let lowered = js::trim(&value).to_lowercase();
        match (name, direction_filter(&lowered)) {
            ("outbound", Some(dirs)) => {
                clauses.push("LOWER(TRIM(direction)) IN (?,?)".into());
                values.extend(dirs.iter().map(|d| d.to_string()));
            }
            ("hangupcause" | "calltype" | "telco", _) => {
                clauses.push(format!("LOWER(TRIM({column}))=?"));
                values.push(lowered);
            }
            _ => {
                clauses.push(format!("{column}=?"));
                values.push(value);
            }
        }
    }
    (clauses.join(" AND "), values)
}

/// Một dòng call_daily_stats như readDailyStats trả về.
pub struct DailyRow {
    pub date: String,
    pub account_id: String,
    pub direction: String,
    pub billsec: f64,
}

/// = readDailyStats(db, params): None khi không dùng được (lọc theo số/nguyên nhân/loại, chưa dựng xong).
fn read_daily_stats(
    db: &Connection,
    p: &Map<String, Value>,
) -> rusqlite::Result<Option<Vec<DailyRow>>> {
    if ["caller_number", "dest_number", "hangupcause", "calltype"]
        .iter()
        .any(|k| {
            let v = param(p, k);
            !v.is_empty() && v != "0"
        })
    {
        return Ok(None);
    }
    let has_state: bool = db.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='daily_stats_state'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0;
    if !has_state {
        return Ok(None);
    }
    let profile = param(p, "profile_id");
    let ready: i64 = db.query_row(
        "SELECT COUNT(*) FROM daily_stats_state s WHERE profile_id=? AND \
        revision=COALESCE((SELECT revision FROM data_revisions WHERE profile_id=s.profile_id),0)",
        [&profile],
        |r| r.get(0),
    )?;
    if ready == 0 {
        return Ok(None);
    }
    let mut clauses = vec!["profile_id=?".to_string(), "day>=?".into(), "day<=?".into()];
    let mut values = vec![profile, param(p, "from_day"), param(p, "to_day")];
    let accounts: Vec<String> = param(p, "account_id")
        .split(',')
        .filter(|x| !x.is_empty() && *x != "0")
        .map(String::from)
        .collect();
    if !accounts.is_empty() {
        clauses.push(format!(
            "account_id IN ({})",
            vec!["?"; accounts.len()].join(",")
        ));
        values.extend(accounts);
    }
    let telco = param(p, "telco");
    if !telco.is_empty() && telco != "0" {
        clauses.push("LOWER(TRIM(telco))=?".into());
        values.push(js::trim(&telco).to_lowercase());
    }
    let outbound = param(p, "outbound");
    if !outbound.is_empty() && outbound != "0" {
        let lowered = js::trim(&outbound).to_lowercase();
        let dirs: Vec<String> = direction_filter(&lowered).map_or_else(
            || vec![lowered.clone()],
            |d| d.iter().map(|x| x.to_string()).collect(),
        );
        clauses.push(format!(
            "LOWER(TRIM(direction)) IN ({})",
            vec!["?"; dirs.len()].join(",")
        ));
        values.extend(dirs);
    }
    let mut stmt = db.prepare(&format!("SELECT day AS date,day||' 00:00:00' AS start_stamp,account_id,direction,total_billsec AS billsec \
        FROM call_daily_stats WHERE {}", clauses.join(" AND ")))?;
    let rows = stmt.query_map(rusqlite::params_from_iter(&values), |r| {
        let text = |i: usize| -> rusqlite::Result<String> {
            Ok(r.get::<_, Option<String>>(i)?.unwrap_or_default())
        };
        Ok(DailyRow {
            date: text(0)?,
            account_id: text(2)?,
            direction: text(3)?,
            billsec: r.get::<_, Option<f64>>(4)?.unwrap_or(0.0),
        })
    })?;
    Ok(Some(rows.collect::<rusqlite::Result<Vec<_>>>()?))
}

impl DailyRow {
    /// = filterData(dailyStats, startDate, endDate, account, '00:00', '23:59') trên các dòng ngày.
    pub fn filter<'a>(rows: &'a [DailyRow], p: &Map<String, Value>) -> Vec<&'a DailyRow> {
        let account = p
            .get("account")
            .filter(|v| js::truthy(Some(v)))
            .cloned()
            .unwrap_or_else(|| json!("all"));
        let f = RowFilter::new(
            p.get("startDate"),
            p.get("endDate"),
            Some(&account),
            Some(&json!("00:00")),
            Some(&json!("23:59")),
        );
        rows.iter()
            .filter(|r| f.keep_daily(&r.date, &r.account_id))
            .collect()
    }
}

pub struct Dataset {
    pub table: Table,
    pub daily: Option<Vec<DailyRow>>,
    pub meta: Value,
    pub revision_key: String,
    pub cubes: Vec<(String, Value)>,
    pub billing: Vec<(String, crate::billing::BillingValue)>,
}

/// = loadDataset(message): nạp mới, hoặc vá khoảng refreshFrom..refreshTo vào dataset cũ.
pub fn load(
    message: &Map<String, Value>,
    previous: Option<Dataset>,
    threads: usize,
) -> rusqlite::Result<Dataset> {
    let db_path = message
        .get("dbPath")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let empty = Map::new();
    let p = message
        .get("params")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let revision_key = param(message, "datasetKey");
    let (where_sql, values) = where_of(p);
    let db = table::open(db_path)?;
    db.execute_batch("BEGIN")?;
    let refresh_from = param(message, "refreshFrom");
    let refresh_to = param(message, "refreshTo");
    let gateways = Table::load_gateways(&db, &param(p, "profile_id"))?;
    let mut table = match previous {
        Some(prev) if !refresh_from.is_empty() && !refresh_to.is_empty() => {
            let (from_stamp, to_stamp) = (
                format!("{refresh_from} 00:00:00"),
                format!("{refresh_to} 23:59:59"),
            );
            let mut patch_values = values.clone();
            patch_values.extend([from_stamp.clone(), to_stamp.clone()]);
            let mut fresh = Table::query(
                &db,
                &format!("{where_sql} AND start_stamp>=? AND start_stamp<=?"),
                &patch_values,
            )?;
            fresh.enrich(&gateways);
            // Dataset cũ đã theo start_stamp: tìm khoảng cần thay bằng tìm nhị phân rồi thay tại chỗ.
            let old = prev.table;
            let idx: Vec<usize> = (0..old.len()).collect();
            let before =
                idx.partition_point(|&i| js::utf16_cmp(&old.start_str(i), &from_stamp).is_lt());
            let after = idx
                .partition_point(|&i| !js::utf16_cmp(&old.start_str(i), &to_stamp).is_gt())
                .max(before);
            drop(idx);
            old.splice(before..after, fresh)
        }
        _ => {
            let plain = values.len() == 3;
            let mut t = if plain {
                // Bản lưu sẵn theo cột (ADR-011) khi dữ liệu thô của profile chưa đổi.
                let snapshots = Path::new(db_path)
                    .parent()
                    .map(|d| d.join("snapshots"))
                    .filter(|_| std::env::var("ANALYTICS_SNAPSHOTS").map_or(true, |v| v != "0"));
                let revision: i64 = db
                    .query_row(
                        "SELECT revision FROM data_revisions WHERE profile_id=?",
                        [&values[0]],
                        |r| r.get(0),
                    )
                    .optional()?
                    .unwrap_or(0);
                match snapshots.as_deref().and_then(|dir| {
                    crate::snapshot::load(dir, &values[0], revision, &values[1], &values[2])
                }) {
                    Some(t) => t,
                    None => {
                        let t = if threads > 1 {
                            Table::load_parallel(
                                db_path, &values[0], &values[1], &values[2], threads,
                            )?
                        } else {
                            Table::query(&db, &where_sql, &values)?
                        };
                        if let Some(dir) = &snapshots {
                            crate::snapshot::save(
                                dir, &values[0], revision, &values[1], &values[2], &t,
                            );
                        }
                        t
                    }
                }
            } else {
                Table::query(&db, &where_sql, &values)?
            };
            t.enrich(&gateways);
            t
        }
    };
    if !table.enriched {
        table.enrich(&gateways);
    }
    let daily = read_daily_stats(&db, p)?;
    db.execute_batch("COMMIT")?;
    let meta = dataset_meta(&table);
    Ok(Dataset {
        table,
        daily,
        meta,
        revision_key,
        cubes: Vec::new(),
        billing: Vec::new(),
    })
}

/// = datasetMeta(rows)
pub fn dataset_meta(t: &Table) -> Value {
    let (mut lo, mut hi) = (i64::MAX, i64::MIN);
    let mut days: Vec<String> = Vec::new();
    let (mut accounts, mut telcos) = (vec![false; t.s.len()], vec![false; t.s.len()]);
    for i in 0..t.len() {
        match t.start_naive(i) {
            Some(v) => {
                let d = v.div_euclid(86_400);
                lo = lo.min(d);
                hi = hi.max(d);
            }
            None => days.push(t.start_str(i).chars().take(10).collect()),
        }
        accounts[t.account(i) as usize] = true;
        telcos[t.telco(i) as usize] = true;
    }
    if lo <= hi {
        days.push(time::date_string(lo));
        days.push(time::date_string(hi));
    }
    days.retain(|d| !d.is_empty());
    let min = days.iter().min_by(|a, b| js::utf16_cmp(a, b)).cloned();
    let max = days.iter().max_by(|a, b| js::utf16_cmp(a, b)).cloned();
    let sorted = |flags: Vec<bool>| {
        let mut v: Vec<&str> = flags
            .iter()
            .enumerate()
            .filter(|(_, f)| **f)
            .map(|(id, _)| t.str(id as u32))
            .collect();
        v.sort_by(|a, b| js::utf16_cmp(a, b));
        v
    };
    // telco: chỉ giá trị "truthy" (account_id thì lấy cả chuỗi rỗng).
    let telco_list: Vec<&str> = sorted(telcos)
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    json!({ "count": t.len(), "dateMin": min, "dateMax": max, "accountIds": sorted(accounts), "telcos": telco_list })
}

/// = previewRows(rows, cap): mẫu đều trên toàn bộ dòng.
pub fn preview_rows(t: &Table, cap: usize) -> Vec<Value> {
    let n = t.len();
    if n <= cap {
        return (0..n).map(|i| t.row_json(i)).collect();
    }
    if cap == 1 {
        return vec![t.row_json(0)];
    }
    (0..cap)
        .map(|i| t.row_json(i * (n - 1) / (cap - 1)))
        .collect()
}
