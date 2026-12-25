//! = computeOperationalReport(rows) (gồm __reportReachAndCid).

use super::Counts;
use crate::js::{self, fixed, fixed2, rate};
use crate::rules::{self, Conn};
use crate::table::{self, NONE, Table};
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;

#[derive(Default)]
struct Bucket {
    total: u64,
    seconds: f64,
    short: u64,
    counts: Counts,
}

/// (tên trường, vị trí khoá trong `keys`, số dòng giữ lại; 0 = tất cả, xếp theo khoá).
/// Ô: [khoá, tổng, nghe máy, không nghe, lỗi, CID bị khóa, giây tính cước, nghe máy < 10 giây].
const DAILY_DIMS: [(&str, usize, usize); 5] = [
    ("hours", 1, 0),
    ("accounts", 2, 10),
    ("telcos", 3, 12),
    ("causes", 6, 8),
    ("gateways", 4, 8),
];

pub fn compute(t: &Table, rows: &[u32]) -> Value {
    const DIMS: [&str; 7] = [
        "byDay",
        "byHour",
        "byAccount",
        "byTelco",
        "byGateway",
        "byDirection",
        "byCause",
    ];
    let mut dims: Vec<FxIndexMap<String, Bucket>> = (0..7).map(|_| FxIndexMap::default()).collect();
    let mut names: FxHashMap<String, String> = FxHashMap::default();
    let mut daily: FxIndexMap<String, [FxIndexMap<String, Bucket>; 5]> = FxIndexMap::default();
    let (mut telco_of, mut cause_of): (FxHashMap<u32, String>, FxHashMap<u32, String>) =
        Default::default();
    for &r in rows {
        let i = r as usize;
        let status = t.conn[i];
        let seconds = t.billsec(i);
        let account = t.str(t.account_or(i, t.unknown)).to_string();
        let name = js::trim(t.str(t.account_name(i)));
        if !name.is_empty() && name != account {
            names.insert(account.clone(), name.to_string());
        }
        let hour = t.hour(i);
        let tel = t.telco(i);
        let h = t.text[table::HANGUP][i];
        let gateway = js::trim(t.gateway(i));
        let keys = [
            t.date(i).to_string(),
            if hour.is_empty() { "??".into() } else { hour },
            account,
            telco_of
                .entry(tel)
                .or_insert_with(|| rules::normalize_telco(t.str(tel)))
                .clone(),
            if gateway.is_empty() {
                "(chưa gán)".into()
            } else {
                gateway.to_string()
            },
            rules::DIRECTIONS[t.dir[i] as usize].into(),
            cause_of
                .entry(h)
                .or_insert_with(|| {
                    let c = js::trim(t.str(h)).to_uppercase();
                    if c.is_empty() { "(trống)".into() } else { c }
                })
                .clone(),
        ];
        // Chân dung từng ngày: ngày × giờ / tài khoản / nhà mạng / nguyên nhân / gateway.
        if !daily.contains_key(&keys[0]) {
            daily.insert(keys[0].clone(), Default::default());
        }
        if let Some(dd) = daily.get_mut(&keys[0]) {
            for (k, &(_, src, _)) in DAILY_DIMS.iter().enumerate() {
                let m = &mut dd[k];
                if !m.contains_key(&keys[src]) {
                    m.insert(keys[src].clone(), Bucket::default());
                }
                if let Some(b) = m.get_mut(&keys[src]) {
                    b.total += 1;
                    b.seconds += seconds;
                    b.counts.add(status);
                    if status == Conn::Connected && seconds < 10.0 {
                        b.short += 1;
                    }
                }
            }
        }
        for (d, key) in keys.into_iter().enumerate() {
            let b = dims[d].entry(key).or_default();
            b.total += 1;
            b.seconds += seconds;
            b.counts.add(status);
            if status == Conn::Connected && seconds < 10.0 {
                b.short += 1;
            }
        }
    }
    let total = rows.len() as f64;
    let mut out = Map::new();
    for (d, dim) in DIMS.iter().enumerate() {
        let mut list: Vec<(&String, &Bucket)> = dims[d].iter().collect();
        if d < 2 {
            list.sort_by(|a, b| js::locale_cmp(a.0, b.0));
        } else {
            list.sort_by(|a, b| {
                b.1.total
                    .cmp(&a.1.total)
                    .then_with(|| js::locale_cmp(a.0, b.0))
            });
        }
        out.insert((*dim).into(), Value::Array(list.into_iter().map(|(key, b)| {
            let c = &b.counts;
            let con = c.get(Conn::Connected);
            let label = if *dim == "byAccount" { names.get(key).unwrap_or(key) } else { key };
            json!({ "key": key, "label": label, "total": b.total, "connected": con, "noAnswer": c.get(Conn::NoAnswer),
                "fail": c.get(Conn::Fail), "cidBlocked": c.get(Conn::CidBlocked), "minutes": fixed2(b.seconds / 60.0),
                "acd": if con > 0 { fixed(b.seconds / con as f64, 1) } else { 0.0 },
                "connectRate": rate(con as f64, b.total as f64), "asr": rate(con as f64, (con + c.get(Conn::NoAnswer)) as f64),
                "failRate": rate(c.get(Conn::Fail) as f64, b.total as f64), "cidBlockedRate": rate(c.get(Conn::CidBlocked) as f64, b.total as f64),
                "shortRate": rate(b.short as f64, con as f64), "share": rate(b.total as f64, total), "counts": c.json() })
        }).collect()));
    }
    let mut days: Vec<(&String, &[FxIndexMap<String, Bucket>; 5])> = daily.iter().collect();
    days.sort_by(|a, b| js::locale_cmp(a.0, b.0));
    out.insert(
        "daily".into(),
        Value::Array(
            days.into_iter()
                .map(|(day, dd)| {
                    let mut item = Map::new();
                    item.insert("day".into(), json!(day));
                    for (k, &(field, _, keep)) in DAILY_DIMS.iter().enumerate() {
                        let mut list: Vec<(&String, &Bucket)> = dd[k].iter().collect();
                        if keep > 0 {
                            list.sort_by(|a, b| {
                                b.1.total
                                    .cmp(&a.1.total)
                                    .then_with(|| js::locale_cmp(a.0, b.0))
                            });
                        } else {
                            list.sort_by(|a, b| js::locale_cmp(a.0, b.0));
                        }
                        let count = list.len();
                        if keep > 0 {
                            list.truncate(keep);
                        }
                        item.insert(
                            field.into(),
                            Value::Array(
                                list.into_iter()
                                    .map(|(key, b)| {
                                        let c = &b.counts;
                                        json!([
                                            key,
                                            b.total,
                                            c.get(Conn::Connected),
                                            c.get(Conn::NoAnswer),
                                            c.get(Conn::Fail),
                                            c.get(Conn::CidBlocked),
                                            b.seconds.round() as u64,
                                            b.short
                                        ])
                                    })
                                    .collect(),
                            ),
                        );
                        if keep > 0 {
                            item.insert(format!("{field}Count"), json!(count));
                        }
                    }
                    Value::Object(item)
                })
                .collect(),
        ),
    );
    reach_and_cid(t, rows, &mut out);
    Value::Object(out)
}

fn pctile(sorted: &[u64], p: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let idx =
        ((sorted.len() as f64 * p / 100.0).ceil() as i64 - 1).clamp(0, sorted.len() as i64 - 1);
    sorted[idx as usize]
}

/// = __reportReachAndCid(rows)
fn reach_and_cid(t: &Table, rows: &[u32], out: &mut Map<String, Value>) {
    let mut first_con: FxHashMap<u32, i64> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        if t.conn[i] != Conn::Connected {
            continue;
        }
        let (d, ts) = (t.trim(t.text[table::DEST][i]), t.ts(table::START, i));
        let (true, Some(ts)) = (d != NONE, ts) else {
            continue;
        };
        first_con
            .entry(d)
            .and_modify(|cur| {
                if ts < *cur {
                    *cur = ts
                }
            })
            .or_insert(ts);
    }
    let mut dest: FxIndexMap<u32, (u64, u64)> = FxIndexMap::default();
    let mut cids: FxIndexMap<String, (u64, u64)> = FxIndexMap::default();
    let mut cid_day: FxHashMap<(String, u16), u64> = FxHashMap::default();
    let mut cid_of: FxHashMap<u32, String> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        let d = t.trim(t.text[table::DEST][i]);
        if d != NONE {
            let e = dest.entry(d).or_insert((0, 0));
            e.0 += 1;
            if let (Some(&fc), Some(ts)) = (first_con.get(&d), t.ts(table::START, i))
                && ts < fc
            {
                e.1 += 1;
            }
        }
        let caller = t.text[table::CALLER][i];
        let c = cid_of
            .entry(caller)
            .or_insert_with(|| rules::normalize_cid(t.str(caller)))
            .clone();
        if !c.is_empty() {
            let e = cids.entry(c.clone()).or_insert((0, 0));
            e.0 += 1;
            if js::trim(t.str(t.text[table::HANGUP][i])).to_uppercase() == "CALL_REJECTED" {
                e.1 += 1;
            }
            *cid_day.entry((c, t.day[i])).or_insert(0) += 1;
        }
    }
    const BUCKETS: [(&str, u64, u64); 6] = [
        ("1 lần", 1, 1),
        ("2 lần", 2, 2),
        ("3 lần", 3, 3),
        ("4–5 lần", 4, 5),
        ("6–9 lần", 6, 9),
        ("≥ 10 lần", 10, u64::MAX),
    ];
    let mut buckets = [(0u64, 0u64, 0u64); 6]; // destinations, reached, calls
    let (mut reached, mut attempts_sum, mut first_try, mut over_dest, mut over_calls, mut calls) =
        (0u64, 0u64, 0u64, 0u64, 0u64, 0u64);
    for (d, &(n, before)) in &dest {
        calls += n;
        let ok = first_con.contains_key(d);
        if let Some(k) = BUCKETS.iter().position(|b| n >= b.1 && n <= b.2) {
            buckets[k].0 += 1;
            buckets[k].2 += n;
            if ok {
                buckets[k].1 += 1;
            }
        }
        if ok {
            reached += 1;
            attempts_sum += before + 1;
            if before == 0 {
                first_try += 1;
            }
        } else if n >= 5 {
            over_dest += 1;
            over_calls += n;
        }
    }
    let mut loads: Vec<u64> = cid_day.values().copied().collect();
    loads.sort_unstable();
    let mut rejected: Vec<(&String, u64, u64, f64)> = cids
        .iter()
        .filter(|(_, e)| e.1 > 0)
        .map(|(c, &(n, rej))| (c, n, rej, rate(rej as f64, n as f64)))
        .collect();
    let rejected_count = rejected.len();
    rejected.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then(b.3.partial_cmp(&a.3).unwrap_or(Ordering::Equal))
    });
    let n_dest = dest.len() as f64;
    out.insert("reach".into(), json!({
        "destinations": dest.len(), "reached": reached, "reachRate": rate(reached as f64, n_dest),
        "firstTryRate": rate(first_try as f64, n_dest),
        "avgAttemptsToConnect": if reached > 0 { fixed2(attempts_sum as f64 / reached as f64) } else { 0.0 },
        "callsPerDestination": if dest.is_empty() { 0.0 } else { fixed2(calls as f64 / n_dest) },
        "attempts": BUCKETS.iter().zip(buckets).map(|(b, (dests, r, c))| json!({ "label": b.0, "destinations": dests, "calls": c,
            "reached": r, "reachRate": rate(r as f64, dests as f64) })).collect::<Vec<_>>(),
        "overDialed": { "destinations": over_dest, "calls": over_calls, "callsShare": rate(over_calls as f64, calls as f64) }
    }));
    out.insert("cidUsage".into(), json!({
        "active": cids.len(), "rejectedCids": rejected_count, "rejectedCidsPct": rate(rejected_count as f64, cids.len() as f64),
        "loadPerCidDay": { "p50": pctile(&loads, 50.0), "p90": pctile(&loads, 90.0), "max": loads.last().copied().unwrap_or(0) },
        "topRejected": rejected.into_iter().take(10).map(|(c, n, rej, rr)| json!({ "cid": c, "calls": n, "rejected": rej, "rejectRate": rr })).collect::<Vec<_>>()
    }));
}

/// Full-data CID/day/hour cells; groups are applied in the UI using local settings.
pub fn cid_error_cells(t: &Table, rows: &[u32]) -> Value {
    let mut cells: FxHashMap<(String, String, String), (u64, u64, u64)> = FxHashMap::default();
    let mut callers: FxHashMap<u32, String> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        let cid = callers
            .entry(t.text[table::CALLER][i])
            .or_insert_with(|| rules::normalize_cid(t.str(t.text[table::CALLER][i])));
        let day = t.date(i);
        if cid.is_empty() || day.len() != 10 || day == "Unknown" {
            continue;
        }
        let hour = t.hour(i);
        let b = cells
            .entry((
                cid.clone(),
                day.to_string(),
                if hour.is_empty() { "??".into() } else { hour },
            ))
            .or_default();
        b.0 += 1;
        if t.conn[i] == Conn::Fail {
            b.1 += 1;
        }
        if t.conn[i] == Conn::CidBlocked {
            b.2 += 1;
        }
    }
    let mut list: Vec<_> = cells.into_iter().collect();
    list.sort_by(|a, b| a.0.cmp(&b.0));
    json!(list.into_iter().map(|((cid,day,hour),(total,fail,blocked))|
        json!({"cid":cid,"day":day,"hour":hour,"total":total,"fail":fail,"blocked":blocked})).collect::<Vec<_>>())
}
