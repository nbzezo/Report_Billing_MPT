//! Tổng quan, chất lượng, thời gian, hiệu suất tài khoản (các hàm compute*/agg* cùng tên trong dashboard-core.js).

use super::{Counts, IdSet, object_values, parse_int};
use crate::js::{self, fixed2, rate, share};
use crate::rules::{self, Conn, labels};
use crate::table::{self, NONE, Table};
use crate::time;
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap};
use serde_json::{Map, Value, json};

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;

/// = aggregateOverview(rows)
pub fn overview(t: &Table, rows: &[u32]) -> Value {
    let mut counts = Counts::default();
    let (mut total_billsec, mut connected_billsec, mut connected, mut short) =
        (0.0f64, 0.0f64, 0u64, 0u64);
    let mut unique = IdSet::new(t.s.len());
    let (mut dns, mut invalid) = (0u64, 0u64);
    for &r in rows {
        let i = r as usize;
        counts.add(t.conn[i]);
        let bs = t.billsec(i);
        total_billsec += bs;
        if bs > 0.0 {
            connected += 1;
            connected_billsec += bs;
            if bs < 10.0 {
                short += 1;
            }
        }
        let dn = t.trim(t.text[table::DEST][i]);
        if dn != NONE {
            dns += 1;
            unique.insert(dn);
            if !rules::likely_phone(t.str(dn)) {
                invalid += 1;
            }
        }
    }
    let c = |k: Conn| counts.get(k);
    let total = counts.total();
    let pct = if total > 0 {
        json!({ "Fail": share(c(Conn::Fail) as f64, total as f64), "CIDBlocked": share(c(Conn::CidBlocked) as f64, total as f64),
            "NonSystemFailure": share(c(Conn::NonSystem) as f64, total as f64), "NoAnswer": share(c(Conn::NoAnswer) as f64, total as f64),
            "Cancelled": share(c(Conn::Cancelled) as f64, total as f64), "Connected": share(c(Conn::Connected) as f64, total as f64) })
    } else {
        json!({ "Fail": 0, "CIDBlocked": 0, "NonSystemFailure": 0, "NoAnswer": 0, "Cancelled": 0, "Connected": 0 })
    };
    let total_minutes = fixed2(total_billsec / 60.0);
    let repeated = dns - unique.len;
    let con = c(Conn::Connected) as f64;
    json!({
        "counts": counts.json(), "pct": pct, "totalMinutes": total_minutes, "totalCalls": total,
        "answerRate": share(con, con + c(Conn::NoAnswer) as f64),
        "connectRate": share(con, total as f64),
        "billsecMetrics": {
            "totalBillsec": total_billsec, "totalMinutes": total_minutes,
            "avgBillsecConnected": if connected > 0 { fixed2(connected_billsec / connected as f64) } else { 0.0 },
            "shortCallRate": share(short as f64, connected as f64), "shortCalls": short, "connected": connected
        },
        "destinationQuality": {
            "total": rows.len(), "destinationCount": dns, "uniqueDestination": unique.len,
            "repeatedDestinationRows": repeated, "repeatedDestinationRate": share(repeated as f64, dns as f64),
            "invalidDestination": invalid, "invalidDestinationRate": share(invalid as f64, dns as f64)
        }
    })
}

/// = computeRequiredColumnHealth(rows)
pub fn column_health(t: &Table, rows: &[u32]) -> Value {
    const REQUIRED: [&str; 9] = [
        "account_id",
        "caller_id_number",
        "destination_number",
        "start_stamp",
        "end_stamp",
        "duration",
        "billsec",
        "hangup_cause",
        "uuid",
    ];
    let n = rows.len();
    let mut filled = [0usize; 9];
    let (mut billsec_positive, mut duration_positive) = (0u64, 0u64);
    let text_filled = |id: u32| id != NONE && t.trim(id) != NONE;
    for &r in rows {
        let i = r as usize;
        let checks = [
            !js::trim(t.str(t.account(i))).is_empty(),
            text_filled(t.text[table::CALLER][i]),
            text_filled(t.text[table::DEST][i]),
            t.stamp_filled(table::START, i),
            t.stamp_filled(table::END, i),
            t.real_opt(table::DURATION, i).is_some(),
            t.real_opt(table::BILLSEC, i).is_some(),
            text_filled(t.text[table::HANGUP][i]),
            match t.uuid_other.get(&r) {
                Some(&id) => text_filled(id),
                None => true,
            },
        ];
        for (k, ok) in checks.into_iter().enumerate() {
            filled[k] += usize::from(ok);
        }
        billsec_positive += u64::from(t.billsec(i) > 0.0);
        duration_positive += u64::from(t.num_or_zero(table::DURATION, i) > 0.0);
    }
    // Không có dòng nào thì vòng `c in r` không chạy: mọi cột bị coi là thiếu.
    let missing: Vec<&str> = if n == 0 {
        REQUIRED.to_vec()
    } else {
        Vec::new()
    };
    let sparse: Vec<String> = if n == 0 {
        Vec::new()
    } else {
        REQUIRED
            .iter()
            .enumerate()
            .filter(|(k, _)| (filled[*k] as f64) < n as f64 * 0.8)
            .map(|(k, c)| {
                format!(
                    "{c} ({}% trống)",
                    js::number_string(js::round(100.0 * (n - filled[k]) as f64 / n as f64))
                )
            })
            .collect()
    };
    let mut critical = Vec::new();
    if n > 0 && billsec_positive == 0 {
        critical.push(format!("Toàn bộ billsec = 0 → không cuộc nào được tính là {}. Hãy kiểm tra lại nguồn xuất dữ liệu.", labels::CONNECTED));
    }
    if n > 0 && duration_positive == 0 {
        critical.push(format!("Toàn bộ duration = 0 → mọi cuộc không xác định được nguyên nhân sẽ rơi về {}. Hãy kiểm tra lại nguồn xuất dữ liệu.", labels::FAIL));
    }
    json!({ "required": REQUIRED, "missing": missing, "sparse": sparse, "critical": critical, "rows": n,
        "billsecPositive": billsec_positive, "durationPositive": duration_positive })
}

/// = computeTimeAnomalyMetrics(rows)
pub fn time_anomaly(t: &Table, rows: &[u32]) -> Value {
    let (mut end_before_start, mut duration_lt_billsec, mut answer_1970) = (0u64, 0u64, 0u64);
    for &r in rows {
        let i = r as usize;
        if let (Some(s), Some(e)) = (t.ts(table::START, i), end_ts(t, i))
            && e < s
        {
            end_before_start += 1;
        }
        if t.num_or_zero(table::DURATION, i) < t.billsec(i) {
            duration_lt_billsec += 1;
        }
        // String(answer_stamp||'').trim() rỗng hoặc bắt đầu bằng 1970-01-01
        let unanswered = match t.stamps[table::ANSWER][i] {
            table::STAMP_NULL => true,
            table::STAMP_OTHER => {
                let s = t.stamp_str(table::ANSWER, i).unwrap_or_default();
                let s = js::trim(&s);
                s.is_empty() || s.starts_with("1970-01-01")
            }
            v => v.div_euclid(86_400) == 0,
        };
        if unanswered && t.billsec(i) > 0.0 {
            answer_1970 += 1;
        }
    }
    json!({ "endBeforeStart": end_before_start, "durationLessThanBillsec": duration_lt_billsec, "answer1970WithBillsec": answer_1970 })
}
/// end_ts của enrichData (chuỗi rỗng -> null).
pub fn end_ts(t: &Table, i: usize) -> Option<i64> {
    if t.stamp_empty(table::END, i) {
        None
    } else {
        t.ts(table::END, i)
    }
}

/// = computeAccountKPIs(rows)
pub fn account_kpis(t: &Table, rows: &[u32]) -> Value {
    struct Kpi {
        label: String,
        total: u64,
        connected: u64,
        noans: u64,
        fail: u64,
        cid_blocked: u64,
        minutes: f64,
    }
    let mut map: FxIndexMap<u32, Kpi> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        let acc = t.account_or(i, t.unknown);
        let m = map.entry(acc).or_insert_with(|| {
            let name = js::trim(t.str(t.account_name(i)));
            Kpi {
                label: if name.is_empty() {
                    t.str(acc).into()
                } else {
                    name.into()
                },
                total: 0,
                connected: 0,
                noans: 0,
                fail: 0,
                cid_blocked: 0,
                minutes: 0.0,
            }
        });
        m.total += 1;
        match t.conn[i] {
            Conn::Connected => m.connected += 1,
            Conn::NoAnswer => m.noans += 1,
            Conn::Fail => m.fail += 1,
            Conn::CidBlocked => m.cid_blocked += 1,
            _ => {}
        }
        m.minutes += t.billsec(i) / 60.0;
    }
    Value::Array(object_values(t, &map).map(|(acc, m)| {
        let asr = if m.connected + m.noans == 0 { 0.0 } else { m.connected as f64 / (m.connected + m.noans) as f64 * 100.0 };
        json!({ "acc": t.str(acc), "label": m.label, "total": m.total, "connected": m.connected, "noans": m.noans, "fail": m.fail,
            "cidBlocked": m.cid_blocked, "minutes": fixed2(m.minutes), "asr": asr,
            "failPct": if m.total == 0 { 0.0 } else { m.fail as f64 / m.total as f64 * 100.0 } })
    }).collect())
}

pub struct TopDest {
    pub dn: u32,
    pub total: u64,
    pub connected: u64,
    pub noans: u64,
    pub fail: u64,
    pub cid_blocked: u64,
    pub fail_pct: f64,
}
/// = computeTopDest(rows) (chưa rút gọn).
pub fn top_dest(t: &Table, rows: &[u32]) -> Vec<TopDest> {
    let mut map: FxIndexMap<u32, TopDest> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        let dn = t.trim(t.text[table::DEST][i]);
        if dn == NONE {
            continue;
        }
        let m = map.entry(dn).or_insert(TopDest {
            dn,
            total: 0,
            connected: 0,
            noans: 0,
            fail: 0,
            cid_blocked: 0,
            fail_pct: 0.0,
        });
        m.total += 1;
        match t.conn[i] {
            Conn::Connected => m.connected += 1,
            Conn::NoAnswer => m.noans += 1,
            Conn::Fail => m.fail += 1,
            Conn::CidBlocked => m.cid_blocked += 1,
            _ => {}
        }
    }
    let order = js::object_order(map.keys().map(|&k| (k, t.str(k))));
    order
        .into_iter()
        .filter_map(|k| map.swap_remove(&k))
        .map(|mut m| {
            m.fail_pct = share(m.fail as f64, m.total as f64);
            m
        })
        .collect()
}
pub fn top_dest_json(t: &Table, list: &[TopDest]) -> Value {
    Value::Array(list.iter().map(|m| json!({ "dn": t.str(m.dn), "total": m.total, "connected": m.connected, "noans": m.noans,
        "fail": m.fail, "cidBlocked": m.cid_blocked, "failPct": m.fail_pct })).collect())
}
/// = slimTopDest(computeTopDest(rows))
pub fn slim_top_dest(t: &Table, list: Vec<TopDest>) -> Value {
    if list.len() <= super::SLIM_TOP_KEEP * 2 {
        return top_dest_json(t, &list);
    }
    let totals: Vec<f64> = list.iter().map(|m| m.total as f64).collect();
    let fails: Vec<f64> = list.iter().map(|m| m.fail_pct).collect();
    let eligible: Vec<bool> = list
        .iter()
        .map(|m| m.total >= super::SLIM_TOP_DEST_MIN_CALLS)
        .collect();
    let mut keep = vec![false; list.len()];
    for i in super::stable_top_idx(&totals, None, super::SLIM_TOP_KEEP) {
        keep[i] = true;
    }
    for i in super::stable_top_idx(&fails, Some(&eligible), super::SLIM_TOP_KEEP) {
        keep[i] = true;
    }
    let kept: Vec<TopDest> = list
        .into_iter()
        .zip(keep)
        .filter(|(_, k)| *k)
        .map(|(m, _)| m)
        .collect();
    top_dest_json(t, &kept)
}

/// = minutesPerDay(rows) trên các cặp (ngày, giây, hướng).
pub fn minutes_per_day<'a>(items: impl Iterator<Item = (&'a str, f64, u8)>) -> Value {
    let mut map: FxIndexMap<&str, f64> = FxIndexMap::default();
    let mut by_dir: [FxHashMap<&str, f64>; 3] = Default::default();
    for (day, seconds, dir) in items {
        *map.entry(day).or_insert(0.0) += seconds;
        *by_dir[dir as usize].entry(day).or_insert(0.0) += seconds;
    }
    let mut dates: Vec<&str> = map.keys().copied().collect();
    dates.sort_by(|a, b| js::utf16_cmp(a, b));
    const NAMES: [&str; 3] = ["Gọi ra", "Gọi vào", "Chưa xác định"];
    let series: Vec<Value> = (0..3)
        .filter_map(|k| {
            let minutes: Vec<f64> = dates
                .iter()
                .map(|d| by_dir[k].get(d).copied().unwrap_or(0.0) / 60.0)
                .collect();
            minutes.iter().any(|m| *m != 0.0 && !m.is_nan()).then(
                || json!({ "key": rules::DIRECTIONS[k], "name": NAMES[k], "minutes": minutes }),
            )
        })
        .collect();
    json!({ "dates": dates, "minutes": dates.iter().map(|d| fixed2(map[d] / 60.0)).collect::<Vec<_>>(), "series": series })
}
pub fn minutes_per_day_rows(t: &Table, rows: &[u32]) -> Value {
    minutes_per_day(
        rows.iter()
            .map(|&r| (t.date(r as usize), t.billsec(r as usize), t.dir[r as usize])),
    )
}

/// = computeDailyPrefixStats(rows)
/// CID × ngày × gateway × nhà mạng đích, trên toàn bộ dữ liệu đã lọc.
pub fn cid_daily_calls(t: &Table, rows: &[u32]) -> Value {
    let mut map: FxIndexMap<(String, String, String, &'static str), u64> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        let cid = rules::normalize_cid(t.str(t.text[table::CALLER][i]));
        let day = t.date(i);
        if cid.is_empty() || day.len() != 10 || !day.as_bytes()[0].is_ascii_digit() {
            continue;
        }
        let gateway = if t.gateway(i).is_empty() {
            "(chưa map)"
        } else {
            t.gateway(i)
        };
        let raw_telco = t.str(t.telco(i));
        let telco = match raw_telco {
            "VT" => "VT", "MB" => "MB", "VN" => "VN", "OT" => "OT",
            _ => match rules::telco_block_key(raw_telco) {
                "viettel" => "VT", "mobi" => "MB", "vina" => "VN", _ => "OT",
            },
        };
        *map.entry((day.to_string(), cid, gateway.to_string(), telco))
            .or_default() += 1;
    }
    Value::Array(map.into_iter().map(|((day,cid,gateway,telco),calls)|
        json!({"day":day,"cid":cid,"gateway":gateway,"telco":telco,"calls":calls})).collect())
}

pub fn daily_prefix_stats(t: &Table, rows: &[u32]) -> Value {
    let mut map: FxIndexMap<(u16, u8), (u64, u64)> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        if t.prefix[i] == rules::PREFIX_OTHER {
            continue;
        }
        let e = map.entry((t.day[i], t.prefix[i])).or_insert((0, 0));
        e.0 += 1;
        e.1 += u64::from(t.billsec(i) > 0.0);
    }
    Value::Array(map.iter().map(|(&(d, p), &(tot, con))| json!({ "date": t.days[d as usize], "prefix": rules::PREFIXES[p as usize], "tot": tot, "con": con })).collect())
}

/// = aggByPrefix(rows)
pub fn by_prefix(t: &Table, rows: &[u32]) -> Value {
    let mut map: FxIndexMap<u8, (Counts, f64)> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        if t.prefix[i] == rules::PREFIX_OTHER {
            continue;
        }
        let e = map.entry(t.prefix[i]).or_default();
        e.0.add(t.conn[i]);
        if t.conn[i] == Conn::Connected {
            e.1 += t.billsec(i);
        }
    }
    Value::Object(
        map.iter()
            .map(|(&p, (c, sec))| {
                let mut o = Map::new();
                for k in [
                    Conn::Fail,
                    Conn::CidBlocked,
                    Conn::NonSystem,
                    Conn::NoAnswer,
                    Conn::Cancelled,
                    Conn::Connected,
                ] {
                    o.insert(k.name().into(), json!(c.get(k)));
                }
                if c.get(Conn::Unknown) > 0 {
                    o.insert("Unknown".into(), json!(c.get(Conn::Unknown)));
                }
                o.insert("total".into(), json!(c.total()));
                o.insert("connectedBillsec".into(), json!(sec));
                (rules::PREFIXES[p as usize].to_string(), Value::Object(o))
            })
            .collect(),
    )
}

/// = aggDestTelcoShare(rows): số đích riêng biệt theo nhà mạng, bỏ số rỗng.
pub fn dest_telco_share(t: &Table, rows: &[u32]) -> Value {
    let mut map: FxIndexMap<u32, rustc_hash::FxHashSet<u32>> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        let dn = t.trim(t.text[table::DEST][i]);
        if dn == NONE {
            continue;
        }
        map.entry(t.telco(i)).or_default().insert(dn);
    }
    let mut arr: Vec<(u32, u64)> = object_values(t, &map)
        .map(|(k, v)| (k, v.len() as u64))
        .collect();
    arr.sort_by_key(|x| std::cmp::Reverse(x.1));
    let total: u64 = arr.iter().map(|x| x.1).sum();
    json!({ "data": arr.iter().map(|(k, c)| json!({ "tel": t.str(*k), "count": c })).collect::<Vec<_>>(), "total": total })
}

/// = aggDestTelcoDaily(rows): số đích riêng biệt theo ngày × nhà mạng, bỏ số rỗng và ngày rỗng.
pub fn dest_telco_daily(t: &Table, rows: &[u32]) -> Value {
    let mut map: FxIndexMap<(u16, u32), rustc_hash::FxHashSet<u32>> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        let dn = t.trim(t.text[table::DEST][i]);
        if dn == NONE || t.days[t.day[i] as usize].is_empty() {
            continue;
        }
        map.entry((t.day[i], t.telco(i))).or_default().insert(dn);
    }
    Value::Array(
        map.iter()
            .map(|(&(d, tel), set)| json!({ "date": t.days[d as usize], "tel": t.str(tel), "dests": set.len() }))
            .collect(),
    )
}

/// = aggTelcoConnBreakdown(rows)
pub fn telco_conn_breakdown(t: &Table, rows: &[u32]) -> Value {
    let mut map: FxIndexMap<u32, Counts> = FxIndexMap::default();
    for &r in rows {
        map.entry(t.telco(r as usize))
            .or_default()
            .add(t.conn[r as usize]);
    }
    let mut arr: Vec<(f64, Value)> = object_values(t, &map).map(|(tel, c)| {
        let total = c.total() as f64;
        let pct = |k: Conn| share(c.get(k) as f64, total);
        let counts = json!({ "Connected": c.get(Conn::Connected), "No Answer": c.get(Conn::NoAnswer), "Cancelled": c.get(Conn::Cancelled),
            "Fail": c.get(Conn::Fail), "CID_Blocked": c.get(Conn::CidBlocked), "Non-System Failure": c.get(Conn::NonSystem),
            "Unknown": c.get(Conn::Unknown), "total": c.total() });
        (pct(Conn::Connected), json!({ "tel": t.str(tel), "con": c.get(Conn::Connected), "noans": c.get(Conn::NoAnswer),
            "canc": c.get(Conn::Cancelled), "fail": c.get(Conn::Fail), "cidBlocked": c.get(Conn::CidBlocked),
            "nonSystemFailure": c.get(Conn::NonSystem), "unk": c.get(Conn::Unknown), "total": c.total(), "counts": counts,
            "conPct": pct(Conn::Connected), "noansPct": pct(Conn::NoAnswer), "cancPct": pct(Conn::Cancelled), "failPct": pct(Conn::Fail),
            "cidBlockedPct": pct(Conn::CidBlocked), "nonSystemFailurePct": pct(Conn::NonSystem), "unkPct": pct(Conn::Unknown) }))
    }).collect();
    arr.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    Value::Array(arr.into_iter().map(|(_, v)| v).collect())
}

/// Thứ trong tuần của r.date (weekdayIndex), None nếu không đọc được.
pub fn weekday_of_day(t: &Table, day: u16) -> Option<usize> {
    let name = &t.days[day as usize];
    time::parse_loose(&format!("{name} 00:00:00"))
        .map(|v| time::weekday(v.div_euclid(86_400)) as usize)
}
/// parseInt(r.hour || '0', 10)
fn hour_of(t: &Table, i: usize) -> Option<i64> {
    match t.start_naive(i) {
        Some(v) => Some(v.rem_euclid(86_400) / 3600),
        None => {
            let h = t.hour(i);
            parse_int(if h.is_empty() { "0" } else { &h })
        }
    }
}

/// = computeTimeHeatmap(rows)
pub fn time_heatmap(t: &Table, rows: &[u32]) -> Value {
    let wd: Vec<Option<usize>> = (0..t.days.len())
        .map(|d| weekday_of_day(t, d as u16))
        .collect();
    let mut z = [[0u64; 24]; 7];
    for &r in rows {
        let i = r as usize;
        if let (Some(w), Some(h)) = (wd[t.day[i] as usize], hour_of(t, i))
            && (0..24).contains(&h)
            && t.billsec(i) > 0.0
        {
            z[w][h as usize] += 1;
        }
    }
    json!(z)
}

/// = computeGoldenHours(rows)
pub fn golden_hours(t: &Table, rows: &[u32]) -> Value {
    let wd: Vec<Option<usize>> = (0..t.days.len())
        .map(|d| weekday_of_day(t, d as u16))
        .collect();
    let mut cells = [[(0u64, 0u64); 24]; 7];
    for &r in rows {
        let i = r as usize;
        if let (Some(w), Some(h)) = (wd[t.day[i] as usize], hour_of(t, i)) {
            if !(0..24).contains(&h) {
                continue;
            }
            cells[w][h as usize].0 += 1;
            cells[w][h as usize].1 += u64::from(t.billsec(i) > 0.0);
        }
    }
    let map = |f: &dyn Fn(u64, u64) -> Value| -> Value {
        Value::Array(
            cells
                .iter()
                .map(|row| Value::Array(row.iter().map(|&(tot, con)| f(tot, con)).collect()))
                .collect(),
        )
    };
    json!({
        "cells": map(&|tot, con| json!({ "tot": tot, "con": con })),
        "zRate": map(&|tot, con| if tot > 0 { json!(rate(con as f64, tot as f64)) } else { Value::Null }),
        "zTot": map(&|tot, _| json!(tot)),
        "zCon": map(&|_, con| json!(con)),
    })
}

/// = computeAnswerRateByAccountPerDay(rows)
pub fn answer_rate_by_account_per_day(t: &Table, rows: &[u32]) -> Value {
    let mut cells: FxHashMap<(u16, u32), (u64, u64)> = FxHashMap::default();
    let mut accounts_by_day: FxIndexMap<u16, FxIndexMap<u32, ()>> = FxIndexMap::default();
    let mut first_row: FxHashMap<u32, usize> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        first_row.entry(t.account(i)).or_insert(i);
        let (d, acc) = (t.day[i], t.account_or(i, t.unknown));
        accounts_by_day
            .entry(d)
            .or_default()
            .entry(acc)
            .or_insert(());
        let cell = cells.entry((d, acc)).or_insert((0, 0));
        match t.conn[i] {
            Conn::Connected => cell.0 += 1,
            Conn::NoAnswer => cell.1 += 1,
            _ => {}
        }
    }
    let mut dates: Vec<u16> = accounts_by_day.keys().copied().collect();
    dates.sort_by(|a, b| js::utf16_cmp(&t.days[*a as usize], &t.days[*b as usize]));
    let mut accounts: FxIndexMap<u32, ()> = FxIndexMap::default();
    for d in &dates {
        for acc in js::object_order(accounts_by_day[d].keys().map(|&a| (a, t.str(a)))) {
            accounts.entry(acc).or_insert(());
        }
    }
    let x: Vec<&str> = dates.iter().map(|&d| t.days[d as usize].as_str()).collect();
    let series: Vec<Value> = accounts
        .keys()
        .map(|&acc| {
            let y: Vec<Value> = dates
                .iter()
                .map(|&d| match cells.get(&(d, acc)) {
                    Some(&(con, no)) if con + no > 0 => json!(share(con as f64, (con + no) as f64)),
                    _ => Value::Null,
                })
                .collect();
            let label = first_row
                .get(&acc)
                .map(|&i| js::trim(t.str(t.account_name(i))).to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| t.str(acc).into());
            json!({ "acc": t.str(acc), "name": label, "x": x, "y": y })
        })
        .collect();
    json!({ "series": series })
}

/// = computeAgentPerf(rows)
pub fn agent_perf(t: &Table, rows: &[u32]) -> Value {
    #[derive(Default)]
    struct Agent {
        tot: u64,
        con: u64,
        noans: u64,
        canc: u64,
        fail: u64,
        cid: u64,
        nsf: u64,
        unknown: u64,
        billsec: f64,
        con_billsec: f64,
        con_cnt: u64,
        short: u64,
    }
    let mut map: FxIndexMap<u32, Agent> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        let a = map
            .entry(t.account_or(i, super::UNKNOWN_LOWER))
            .or_default();
        a.tot += 1;
        match t.conn[i] {
            Conn::Connected => a.con += 1,
            Conn::NoAnswer => a.noans += 1,
            Conn::Cancelled => a.canc += 1,
            Conn::Fail => a.fail += 1,
            Conn::CidBlocked => a.cid += 1,
            Conn::NonSystem => a.nsf += 1,
            Conn::Unknown => a.unknown += 1,
        }
        let bs = t.billsec(i);
        a.billsec += bs;
        if t.conn[i] == Conn::Connected {
            a.con_billsec += bs;
            a.con_cnt += 1;
            if bs < 10.0 {
                a.short += 1;
            }
        }
    }
    let div = |a: f64, b: f64| if b != 0.0 { a / b } else { 0.0 };
    Value::Array(object_values(t, &map).map(|(id, a)| {
        json!({ "id": super::key_str(t, id), "tot": a.tot, "con": a.con, "noans": a.noans, "canc": a.canc, "fail": a.fail,
            "cidBlocked": a.cid, "nonSystemFailure": a.nsf, "unknown": a.unknown, "billsec": a.billsec, "conBillsec": a.con_billsec,
            "conCnt": a.con_cnt, "shortCalls": a.short, "rate": div(a.con as f64, a.tot as f64),
            "asr": div(a.con as f64, (a.con + a.noans) as f64),
            "minutes": a.billsec / 60.0, "avgCon": div(a.con_billsec, a.con_cnt as f64), "shortRate": div(a.short as f64, a.con_cnt as f64) })
    }).collect())
}

#[cfg(test)]
mod cid_tests {
    use super::*;
    #[test]
    fn daily_cid_calls_normalize_and_preserve_dest_telco() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE call_records (profile_id TEXT, uuid TEXT, account_id TEXT, account_name TEXT, caller_id_number TEXT,
            destination_number TEXT, ani TEXT, direction TEXT, calltype TEXT, start_stamp TEXT, answer_stamp TEXT, end_stamp TEXT,
            duration REAL, billsec REAL, hangup_cause TEXT, status_code REAL, telco TEXT, mos REAL, quality_pct REAL, jitter_min REAL,
            jitter_max REAL, jitter_loss_rate REAL, packet_count REAL, skip_packet_count REAL, rtcp_packet_count REAL, rtcp_rtt REAL);").unwrap();
        for (i, cid, telco) in [
            (0, "+84581234567", "VIETTEL"),
            (1, "0581234567", "Viettel"),
            (2, "0581234567", "MOBI"),
            (3, "0911234567", "VINA"),
        ] {
            db.execute("INSERT INTO call_records(profile_id,uuid,account_id,caller_id_number,destination_number,start_stamp,telco) VALUES('p',?1,'A',?2,'0909999999','2026-12-01 08:00:00',?3)",rusqlite::params![i.to_string(),cid,telco]).unwrap();
        }
        let mut table = Table::query(&db, "profile_id=?", &["p".to_string()]).unwrap();
        table.enrich(&[]);
        let rows = (0..table.len() as u32).collect::<Vec<_>>();
        let calls = cid_daily_calls(&table, &rows);
        let cells = calls.as_array().unwrap();
        assert_eq!(cells.len(), 3);
        assert_eq!(
            cells
                .iter()
                .map(|v| v["calls"].as_u64().unwrap())
                .sum::<u64>(),
            4
        );
        assert!(
            cells
                .iter()
                .any(|v| v["cid"] == "0581234567" && v["telco"] == "VT" && v["calls"] == 2)
        );
        for &r in &rows { table.conn[r as usize] = Conn::Connected; }
        table.conn[0] = Conn::Fail;
        table.conn[1] = Conn::CidBlocked;
        let errors = super::super::report::cid_error_cells(&table, &rows);
        let error_cells = errors.as_array().unwrap();
        assert_eq!(error_cells.len(), 2);
        assert_eq!(error_cells[0]["cid"], "0581234567");
        assert_eq!(error_cells[0]["total"], 3);
        assert_eq!(error_cells[0]["fail"], 1);
        assert_eq!(error_cells[0]["blocked"], 1);
        let report_params = json!({"sections":["report"]});
        let report_cube = super::super::build(&table, report_params.as_object().unwrap(), None);
        assert_eq!(report_cube["cidErrorCells"], errors);
        let params = json!({"sections":["cid"],"startDate":"2026-12-01","endDate":"2026-12-01"});
        let cube = super::super::build(&table, params.as_object().unwrap(), None);
        assert_eq!(cube["cidDailyCalls"], calls);
    }
}
