//! Bảng chi tiết cuộc gọi: queryDetails (SQL trực tiếp) và queryCallDetails (trên dataset).

use crate::dataset;
use crate::js;
use crate::rules;
use crate::table::{self, RowFilter, Table};
use indexmap::IndexMap;
use rustc_hash::FxBuildHasher;
use serde_json::{Map, Value, json};

const WS: &str = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";

fn statuses(p: &Map<String, Value>) -> Vec<String> {
    match p.get("statuses") {
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| js::to_js_string(Some(v)))
            .filter(|s| !s.is_empty())
            .collect(),
        _ if js::truthy(p.get("status")) => vec![js::to_js_string(p.get("status"))],
        _ => Vec::new(),
    }
}
fn account_param(p: &Map<String, Value>) -> Value {
    ["accountIds", "account"]
        .iter()
        .find_map(|k| p.get(*k).filter(|v| js::truthy(Some(v))).cloned())
        .unwrap_or_else(|| json!("all"))
}
/// Số dòng theo nguyên nhân kết thúc của bộ lọc đang xem: đếm trên cả khoảng mất 7-8 s với 3 triệu dòng,
/// nên lật trang trong cùng bộ lọc dùng lại. Khóa có datasetKey (kèm revision dữ liệu) nên dữ liệu mới là khóa mới.
type CauseCounts = Vec<(String, i64)>;
static CAUSES: std::sync::Mutex<Vec<(String, CauseCounts)>> = std::sync::Mutex::new(Vec::new());
const CAUSES_CACHE: usize = 8;

fn int_or(v: Option<&Value>, fallback: f64) -> f64 {
    let n = js::to_number(v);
    if n == 0.0 || n.is_nan() { fallback } else { n }
}

/// = queryDetails(message): None khi lọc theo gateway (phải dùng dataset).
pub fn query_sql(message: &Map<String, Value>) -> Option<rusqlite::Result<Value>> {
    let empty = Map::new();
    let p = message
        .get("detailParams")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    if p.get("gatewayKey").is_some_and(|v| !v.is_null()) {
        return None;
    }
    Some((|| {
        let params = message
            .get("params")
            .and_then(Value::as_object)
            .unwrap_or(&empty);
        let db = table::open(
            message
                .get("dbPath")
                .and_then(Value::as_str)
                .unwrap_or_default(),
        )?;
        db.execute_batch("BEGIN")?;
        let (mut sql, mut values) = dataset::where_of(params);
        for (field, op, suffix) in [
            ("startDate", ">=", " 00:00:00"),
            ("endDate", "<=", " 23:59:59"),
        ] {
            if js::truthy(p.get(field)) {
                sql += &format!(" AND start_stamp{op}?");
                values.push(js::to_js_string(p.get(field)) + suffix);
            }
        }
        let clock = |k: &str, d: &str| {
            js::trim(&if js::truthy(p.get(k)) {
                js::to_js_string(p.get(k))
            } else {
                d.into()
            })
            .to_string()
        };
        let (start, end) = (
            clock("startTime", "00:00") + ":00",
            clock("endTime", "23:59") + ":59",
        );
        if start != "00:00:00" || end != "23:59:59" {
            sql += &format!(
                " AND (substr(start_stamp,12,8)>=? {} substr(start_stamp,12,8)<=?)",
                if start <= end { "AND" } else { "OR" }
            );
            values.extend([start, end]);
        }
        let accounts: Vec<String> = match account_param(p) {
            Value::Array(a) => a.iter().map(|v| js::to_js_string(Some(v))).collect(),
            v if v.as_str() != Some("all") => vec![js::to_js_string(Some(&v))],
            _ => Vec::new(),
        };
        if !accounts.is_empty() {
            sql += &format!(
                " AND account_id IN ({})",
                vec!["?"; accounts.len()].join(",")
            );
            values.extend(accounts);
        }
        let st = statuses(p);
        if !st.is_empty() {
            sql += &format!(
                " AND ({}) IN ({})",
                rules::classification_sql(),
                vec!["?"; st.len()].join(",")
            );
            values.extend(st);
        }
        let mut stmt = db.prepare(&format!("SELECT COALESCE(NULLIF(UPPER(TRIM(hangup_cause,{WS})),''),'UNKNOWN') AS cause,COUNT(*) AS count \
            FROM call_records WHERE {sql} GROUP BY cause ORDER BY count DESC,cause"))?;
        let revision = dataset::param(message, "datasetKey");
        let cache_key = (!revision.is_empty())
            .then(|| format!("{revision}\u{1}{sql}\u{1}{}", values.join("\u{1}")));
        let cached = cache_key.as_ref().and_then(|k| {
            CAUSES
                .lock()
                .ok()?
                .iter()
                .find(|(x, _)| x == k)
                .map(|(_, v)| v.clone())
        });
        let causes: Vec<(String, i64)> = match cached {
            Some(c) => c,
            None => {
                let c: Vec<(String, i64)> = stmt
                    .query_map(rusqlite::params_from_iter(&values), |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })?
                    .collect::<rusqlite::Result<_>>()?;
                if let (Some(k), Ok(mut cache)) = (cache_key, CAUSES.lock()) {
                    cache.push((k, c.clone()));
                    if cache.len() > CAUSES_CACHE {
                        cache.remove(0);
                    }
                }
                c
            }
        };
        drop(stmt);
        let total: i64 = causes.iter().map(|c| c.1).sum();
        let offset = js::to_number(message.get("offset")).max(0.0);
        let offset = if offset.is_nan() { 0.0 } else { offset.floor() };
        let limit = int_or(message.get("limit"), 50.0).max(1.0).floor();
        let mut page_values = values.clone();
        page_values.extend([limit.to_string(), offset.to_string()]);
        let mut page = Table::query_with(
            &db,
            &sql,
            &page_values,
            " LIMIT CAST(? AS INTEGER) OFFSET CAST(? AS INTEGER)",
            limit as usize,
        )?;
        page.enrich(&Table::load_gateways(
            &db,
            &dataset::param(params, "profile_id"),
        )?);
        db.execute_batch("COMMIT")?;
        Ok(
            json!({ "rows": (0..page.len()).map(|i| page.row_json(i)).collect::<Vec<_>>(), "total": total,
            "offset": offset, "limit": limit, "hangupCauses": causes.iter().map(|(c, n)| json!({ "cause": c, "count": n })).collect::<Vec<_>>() }),
        )
    })())
}

/// = queryCallDetails(rows, params, offset, limit)
pub fn query_dataset(t: &Table, p: &Map<String, Value>, offset: f64, limit: f64) -> Value {
    let account = account_param(p);
    let filtered = RowFilter::new(
        p.get("startDate"),
        p.get("endDate"),
        Some(&account),
        p.get("startTime"),
        p.get("endTime"),
    )
    .apply(t);
    let st = statuses(p);
    let gateway = p
        .get("gatewayKey")
        .filter(|v| !v.is_null())
        .map(|v| js::to_js_string(Some(v)));
    let rows: Vec<u32> = filtered
        .into_iter()
        .filter(|&r| {
            let i = r as usize;
            if !st.is_empty() && !st.iter().any(|s| s == t.conn[i].name()) {
                return false;
            }
            if let Some(g) = &gateway {
                let key = if t.gateway(i).is_empty() {
                    "(chưa map)"
                } else {
                    t.gateway(i)
                };
                if key != g {
                    return false;
                }
            }
            true
        })
        .collect();
    let off = if offset.is_nan() {
        0.0
    } else {
        offset.max(0.0).floor()
    };
    let lim = if limit == 0.0 || limit.is_nan() {
        50.0
    } else {
        limit.max(1.0).floor()
    };
    let mut counts: IndexMap<String, u64, FxBuildHasher> = IndexMap::default();
    for &r in &rows {
        let c = js::trim(t.str(t.text[table::HANGUP][r as usize])).to_uppercase();
        *counts
            .entry(if c.is_empty() { "UNKNOWN".into() } else { c })
            .or_insert(0) += 1;
    }
    let mut causes: Vec<(String, u64)> = counts.into_iter().collect();
    causes.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js::utf16_cmp(&a.0, &b.0)));
    let page = rows
        .iter()
        .skip(off as usize)
        .take(lim as usize)
        .map(|&r| t.row_json(r as usize))
        .collect::<Vec<_>>();
    json!({ "rows": page, "total": rows.len(), "offset": off, "limit": lim,
        "hangupCauses": causes.into_iter().map(|(c, n)| json!({ "cause": c, "count": n })).collect::<Vec<_>>() })
}
