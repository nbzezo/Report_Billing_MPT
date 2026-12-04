//! Phân tích theo gateway (computeGateway* của dashboard-core.js).

use super::Counts;
use crate::js::{self, fixed, fixed2, share};
use crate::rules::{self, Conn};
use crate::table::{self, Table};
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::cmp::Ordering;

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;
const UNMAPPED: &str = "(chưa map)";

fn coverage(total: u64, matched: u64) -> Value {
    json!({ "total": total, "matched": matched, "pct": share(matched as f64, total as f64) })
}
/// Bộ đếm theo phân loại kèm phút (billsec chỉ cộng cho cuộc kết nối).
#[derive(Default)]
struct Tally {
    counts: Counts,
    billsec: f64,
}
impl Tally {
    fn add(&mut self, t: &Table, i: usize) {
        self.counts.add(t.conn[i]);
        if t.conn[i] == Conn::Connected {
            self.billsec += t.billsec(i);
        }
    }
    fn fields(&self, o: &mut serde_json::Map<String, Value>) {
        let c = &self.counts;
        for (name, k) in [
            ("total", None),
            ("connected", Some(Conn::Connected)),
            ("noans", Some(Conn::NoAnswer)),
            ("cancelled", Some(Conn::Cancelled)),
            ("fail", Some(Conn::Fail)),
            ("cidBlocked", Some(Conn::CidBlocked)),
            ("nonSystemFailure", Some(Conn::NonSystem)),
            ("unknown", Some(Conn::Unknown)),
        ] {
            o.insert(name.into(), json!(k.map_or(c.total(), |k| c.get(k))));
        }
    }
    fn rates(&self, o: &mut serde_json::Map<String, Value>) {
        let c = &self.counts;
        let (total, con, no, fail, cid) = (
            c.total() as f64,
            c.get(Conn::Connected) as f64,
            c.get(Conn::NoAnswer) as f64,
            c.get(Conn::Fail) as f64,
            c.get(Conn::CidBlocked) as f64,
        );
        o.insert("minutes".into(), json!(fixed2(self.billsec / 60.0)));
        o.insert("connectRate".into(), json!(share(con, total)));
        o.insert("asr".into(), json!(share(con, con + no)));
        o.insert(
            "connectExclFailRate".into(),
            json!(share(con, total - fail - cid)),
        );
        o.insert("failPct".into(), json!(share(fail, total)));
    }
}

/// = computeGatewayByAccount(rows)
pub fn by_account(t: &Table, rows: &[u32]) -> Value {
    struct Row {
        acc: u32,
        name: u32,
        gw: String,
        routing: String,
        mapped: bool,
        tally: Tally,
    }
    let mut map: FxIndexMap<(u32, String), Row> = FxIndexMap::default();
    let (mut total, mut matched) = (0u64, 0u64);
    for &r in rows {
        let i = r as usize;
        total += 1;
        let acc = t.account_or(i, t.unknown);
        let raw = t.gateway(i);
        if !raw.is_empty() {
            matched += 1;
        }
        let gw = if raw.is_empty() { UNMAPPED } else { raw };
        let m = map.entry((acc, gw.to_string())).or_insert_with(|| {
            let name = t.account_name(i);
            Row {
                acc,
                name: if t.str(name).is_empty() { acc } else { name },
                gw: gw.to_string(),
                routing: t
                    .gateway_info(i)
                    .map_or(String::new(), |g| t.str(g.routing_name).to_string()),
                mapped: !raw.is_empty(),
                tally: Tally::default(),
            }
        });
        m.tally.add(t, i);
    }
    let mut list: Vec<&Row> = map.values().collect();
    list.sort_by(|a, b| {
        js::locale_cmp(t.str(a.acc), t.str(b.acc))
            .then(b.tally.counts.total().cmp(&a.tally.counts.total()))
    });
    let rows_json: Vec<Value> = list
        .iter()
        .map(|m| {
            let mut o = serde_json::Map::new();
            o.insert("account_id".into(), json!(t.str(m.acc)));
            o.insert("account_name".into(), json!(t.str(m.name)));
            o.insert("gateway".into(), json!(m.gw));
            o.insert("routing_name".into(), json!(m.routing));
            o.insert("mapped".into(), json!(m.mapped));
            m.tally.fields(&mut o);
            o.insert("billsec".into(), json!(m.tally.billsec));
            m.tally.rates(&mut o);
            let c = &m.tally.counts;
            o.insert(
                "cidBlockedPct".into(),
                json!(share(c.get(Conn::CidBlocked) as f64, c.total() as f64)),
            );
            Value::Object(o)
        })
        .collect();
    json!({ "rows": rows_json, "coverage": coverage(total, matched) })
}

/// = computeGatewayFail(rows)
pub fn fail(t: &Table, rows: &[u32]) -> Value {
    let mut map: FxIndexMap<String, (FxHashSet<u32>, Tally)> = FxIndexMap::default();
    let (mut total, mut matched) = (0u64, 0u64);
    for &r in rows {
        let i = r as usize;
        total += 1;
        let gw = t.gateway(i);
        if gw.is_empty() {
            continue;
        }
        matched += 1;
        let m = map.entry(gw.to_string()).or_default();
        m.0.insert(t.account_or(i, t.unknown));
        m.1.add(t, i);
    }
    let order = js::object_order(map.keys().enumerate().map(|(k, s)| (k, s.as_str())));
    let mut list: Vec<(f64, u64, Value)> = order
        .into_iter()
        .map(|k| {
            let (gw, (accounts, tally)) = map
                .get_index(k)
                .unwrap_or_else(|| unreachable!("chỉ số lấy từ chính map"));
            let mut o = serde_json::Map::new();
            o.insert("gateway".into(), json!(gw));
            o.insert("accountCount".into(), json!(accounts.len()));
            tally.fields(&mut o);
            o.remove("unknown");
            tally.rates(&mut o);
            let c = &tally.counts;
            (
                share(c.get(Conn::Fail) as f64, c.total() as f64),
                c.total(),
                Value::Object(o),
            )
        })
        .collect();
    list.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(Ordering::Equal)
            .then(b.1.cmp(&a.1))
    });
    json!({ "rows": list.into_iter().map(|x| x.2).collect::<Vec<_>>(), "coverage": coverage(total, matched) })
}

/// = computeGatewayMinutes(rows)
pub fn minutes(t: &Table, rows: &[u32]) -> Value {
    #[derive(Default)]
    struct Gw {
        accounts: FxHashSet<u32>,
        days: FxIndexMap<u16, f64>,
        calls: u64,
        connected: u64,
        billsec: f64,
        short: u64,
        longest: f64,
    }
    let mut map: FxIndexMap<String, Gw> = FxIndexMap::default();
    let mut day_set: FxHashSet<u16> = FxHashSet::default();
    let (mut total, mut matched, mut total_billsec, mut total_connected) =
        (0u64, 0u64, 0.0f64, 0u64);
    for &r in rows {
        let i = r as usize;
        total += 1;
        let gw = t.gateway(i);
        if gw.is_empty() {
            continue;
        }
        matched += 1;
        let m = map.entry(gw.to_string()).or_default();
        m.accounts.insert(t.account_or(i, t.unknown));
        m.calls += 1;
        if t.conn[i] != Conn::Connected {
            continue;
        }
        let bs = t.billsec(i);
        m.connected += 1;
        m.billsec += bs;
        total_connected += 1;
        total_billsec += bs;
        if bs < 10.0 {
            m.short += 1;
        }
        if bs > m.longest {
            m.longest = bs;
        }
        day_set.insert(t.day[i]);
        *m.days.entry(t.day[i]).or_insert(0.0) += bs;
    }
    let mut days: Vec<u16> = day_set.into_iter().collect();
    days.sort_by(|a, b| js::utf16_cmp(&t.days[*a as usize], &t.days[*b as usize]));
    let order = js::object_order(map.keys().enumerate().map(|(k, s)| (k, s.as_str())));
    let mut list: Vec<(f64, &str, Value)> = order.into_iter().map(|k| {
        let (gw, m) = map.get_index(k).unwrap_or_else(|| unreachable!("chỉ số lấy từ chính map"));
        let (mut peak_day, mut peak_sec) = ("", 0.0f64);
        for (d, &sec) in &m.days { if sec > peak_sec { peak_sec = sec; peak_day = &t.days[*d as usize]; } }
        let active = m.days.len();
        let minutes = fixed2(m.billsec / 60.0);
        (minutes, gw.as_str(), json!({
            "gateway": gw, "accountCount": m.accounts.len(), "calls": m.calls, "connected": m.connected, "minutes": minutes,
            "minutesShare": if total_billsec != 0.0 { fixed2(m.billsec / total_billsec * 100.0) } else { 0.0 },
            "acdSec": if m.connected > 0 { fixed(m.billsec / m.connected as f64, 1) } else { 0.0 },
            "activeDays": active, "minutesPerDay": if active > 0 { fixed2(m.billsec / 60.0 / active as f64) } else { 0.0 },
            "peakDay": peak_day, "peakMinutes": fixed2(peak_sec / 60.0), "shortCalls": m.short,
            "shortCallPct": share(m.short as f64, m.connected as f64), "longestSec": m.longest,
            "series": days.iter().map(|d| fixed2(m.days.get(d).copied().unwrap_or(0.0) / 60.0)).collect::<Vec<_>>()
        }))
    }).collect();
    list.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(Ordering::Equal)
            .then_with(|| js::locale_cmp(a.1, b.1))
    });
    let gateways = list.len();
    json!({
        "rows": list.into_iter().map(|x| x.2).collect::<Vec<_>>(),
        "days": days.iter().map(|d| t.days[*d as usize].as_str()).collect::<Vec<_>>(),
        "totals": { "minutes": fixed2(total_billsec / 60.0), "connected": total_connected, "gateways": gateways,
            "acdSec": if total_connected > 0 { fixed(total_billsec / total_connected as f64, 1) } else { 0.0 },
            "minutesPerDay": if days.is_empty() { 0.0 } else { fixed2(total_billsec / 60.0 / days.len() as f64) } },
        "coverage": coverage(total, matched)
    })
}

/// = computeGatewayHangupCause(rows)
pub fn hangup_cause(t: &Table, rows: &[u32]) -> Value {
    let mut by_gateway: FxHashMap<String, u64> = FxHashMap::default();
    let mut by_cause: FxIndexMap<(String, String), Counts> = FxIndexMap::default();
    let mut cause_of: FxHashMap<u32, String> = FxHashMap::default();
    let (mut total, mut matched) = (0u64, 0u64);
    for &r in rows {
        let i = r as usize;
        total += 1;
        let gw = t.gateway(i);
        if gw.is_empty() {
            continue;
        }
        matched += 1;
        *by_gateway.entry(gw.to_string()).or_insert(0) += 1;
        let h = t.text[table::HANGUP][i];
        let cause = cause_of
            .entry(h)
            .or_insert_with(|| {
                let raw = if h == table::NONE || t.str(h).is_empty() {
                    "UNKNOWN"
                } else {
                    t.str(h)
                };
                let c = js::trim(raw).to_uppercase();
                if c.is_empty() { "UNKNOWN".into() } else { c }
            })
            .clone();
        by_cause
            .entry((gw.to_string(), cause))
            .or_default()
            .add(t.conn[i]);
    }
    let mut list: Vec<(&(String, String), &Counts)> = by_cause.iter().collect();
    list.sort_by(|a, b| {
        js::locale_cmp(&a.0.0, &b.0.0)
            .then(b.1.total().cmp(&a.1.total()))
            .then_with(|| js::locale_cmp(&a.0.1, &b.0.1))
    });
    let rows_json: Vec<Value> = list.into_iter().map(|((gw, cause), c)| {
        let gw_total = by_gateway.get(gw).copied().unwrap_or(0);
        let total = c.total() as f64;
        json!({ "gateway": gw, "hangup_cause": cause, "total": c.total(), "connected": c.get(Conn::Connected), "noans": c.get(Conn::NoAnswer),
            "cancelled": c.get(Conn::Cancelled), "fail": c.get(Conn::Fail), "cidBlocked": c.get(Conn::CidBlocked),
            "nonSystemFailure": c.get(Conn::NonSystem), "unknown": c.get(Conn::Unknown),
            "gatewayTotal": if gw_total > 0 { gw_total } else { c.total() },
            "sharePct": if gw_total > 0 { fixed2(total / gw_total as f64 * 100.0) } else { 0.0 },
            "failSharePct": if gw_total > 0 { fixed2(c.get(Conn::Fail) as f64 / gw_total as f64 * 100.0) } else { 0.0 },
            "failPct": share(c.get(Conn::Fail) as f64, total), "connectRate": share(c.get(Conn::Connected) as f64, total) })
    }).collect();
    json!({ "rows": rows_json, "coverage": coverage(total, matched) })
}

/// = computeGatewayFailTimeline(rows, bucketMin)
pub fn fail_timeline(t: &Table, rows: &[u32], bucket_min: f64) -> Value {
    let bucket_ms = bucket_min * 60_000.0;
    let mut by_gw: FxHashMap<String, FxHashMap<i64, (u64, u64)>> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        let gw = t.gateway(i);
        if gw.is_empty() {
            continue;
        }
        let Some(ts) = t.ts(table::START, i) else {
            continue;
        };
        let b = ((ts as f64 / bucket_ms).floor() * bucket_ms) as i64;
        let cell = by_gw
            .entry(gw.to_string())
            .or_default()
            .entry(b)
            .or_insert((0, 0));
        cell.0 += 1;
        cell.1 += u64::from(t.conn[i] == Conn::Fail);
    }
    let mut buckets: Vec<i64> = by_gw
        .values()
        .flat_map(|m| m.keys().copied())
        .collect::<FxHashSet<_>>()
        .into_iter()
        .collect();
    buckets.sort_unstable();
    let mut gws: Vec<&String> = by_gw.keys().collect();
    gws.sort_by(|a, b| js::utf16_cmp(a, b));
    let series: Vec<Value> = gws.into_iter().map(|gw| {
        let m = &by_gw[gw];
        let cell = |b: &i64| m.get(b).copied().unwrap_or((0, 0));
        json!({ "gateway": gw, "total": buckets.iter().map(|b| cell(b).0).collect::<Vec<_>>(),
            "fail": buckets.iter().map(|b| cell(b).1).collect::<Vec<_>>(),
            "failPct": buckets.iter().map(|b| { let (tot, f) = cell(b); if tot > 0 { json!(share(f as f64, tot as f64)) } else { Value::Null } }).collect::<Vec<_>>() })
    }).collect();
    json!({ "bucketMin": bucket_min, "buckets": buckets, "series": series })
}

/// = computeGatewayBlockReconcile(rows)
pub fn block_reconcile(t: &Table, rows: &[u32]) -> Value {
    #[derive(Default)]
    struct Row {
        total: u64,
        fail: u64,
        cid: u64,
        connected: u64,
        noans: u64,
    }
    let mut map: FxIndexMap<(String, &'static str, String), Row> = FxIndexMap::default();
    let mut key_of: FxHashMap<u32, &'static str> = FxHashMap::default();
    let mut declared_of: FxHashMap<(u32, &'static str), String> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        let Some(info) = t.gateway_info(i) else {
            continue;
        };
        let gw = t.str(info.gateway);
        if gw.is_empty() || !matches!(info.status, Value::Object(_) | Value::Array(_)) {
            continue;
        }
        let tel = t.telco(i);
        let tkey = *key_of
            .entry(tel)
            .or_insert_with(|| rules::telco_block_key(t.str(tel)));
        let declared = declared_of
            .entry((t.gw[i], tkey))
            .or_insert_with(|| info.declared(tkey))
            .clone();
        if declared != "ON" && declared != "PAUSE" {
            continue;
        }
        let m = map.entry((gw.to_string(), tkey, declared)).or_default();
        m.total += 1;
        match t.conn[i] {
            Conn::Fail => m.fail += 1,
            Conn::CidBlocked => m.cid += 1,
            Conn::Connected => m.connected += 1,
            Conn::NoAnswer => m.noans += 1,
            _ => {}
        }
    }
    let mut list: Vec<(&(String, &str, String), &Row)> = map.iter().collect();
    list.sort_by(|a, b| {
        js::locale_cmp(&a.0.0, &b.0.0)
            .then_with(|| js::locale_cmp(a.0.1, b.0.1))
            .then_with(|| js::locale_cmp(&a.0.2, &b.0.2))
    });
    Value::Array(list.into_iter().map(|((gw, tkey, declared), m)| {
        let total = m.total as f64;
        let (fail_pct, cid_pct, conn_pct) = (share(m.fail as f64, total), share(m.cid as f64, total), share(m.connected as f64, total));
        let verdict = if declared == "PAUSE" && conn_pct >= 20.0 { "PAUSE nhưng vẫn kết nối nhiều — export có thể cũ" }
            else if declared == "PAUSE" { "Khớp: đang chặn, gần như không kết nối" }
            else if cid_pct >= 50.0 { "ON nhưng CID bị khóa cao — trạng thái có thể chưa cập nhật" }
            else if fail_pct >= 50.0 { "ON nhưng Fail cao — nghi bị chặn chưa ghi nhận" }
            else { "Khớp: mở, kết nối bình thường" };
        json!({ "gateway": gw, "telco": tkey, "declared": declared, "total": m.total, "fail": m.fail, "cidBlocked": m.cid,
            "connected": m.connected, "noans": m.noans, "failPct": fail_pct, "cidBlockedPct": cid_pct, "connPct": conn_pct, "verdict": verdict })
    }).collect())
}
