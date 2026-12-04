//! = computeAttemptStats(rows) của dashboard-core.js (rust/PLAN-attempt-analysis.md):
//! lần gọi đánh số lại mỗi ngày cho từng số đích, kết nối = connType Connected.

use super::{Counts, SLIM_TOP_KEEP, stable_top_idx, stamp_cmp};
use crate::js;
use crate::rules::Conn;
use crate::table::{self, NONE, Table};
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::borrow::Cow;

pub const ATTEMPT_MAX: usize = 5;

/// [calls, retries, firstConnected, retryConnected]
#[derive(Default, Clone, Copy)]
struct Bucket([u64; 4]);
impl Bucket {
    fn add(&mut self, retry: bool, connected: bool) {
        self.0[0] += 1;
        if retry {
            self.0[1] += 1;
        }
        if connected {
            self.0[if retry { 3 } else { 2 }] += 1;
        }
    }
}

#[derive(Default)]
struct Caller {
    calls: u64,
    first_calls: u64,
    first_connected: u64,
    retries: u64,
    connected: u64,
}

/// Mảng `[khóa, calls, retries, firstConnected, retryConnected]` sắp theo khóa (sort chuỗi của JS).
fn sorted(map: FxHashMap<String, Bucket>) -> Vec<Value> {
    let mut v: Vec<(String, Bucket)> = map.into_iter().collect();
    v.sort_by(|a, b| js::utf16_cmp(&a.0, &b.0));
    v.into_iter()
        .map(|(k, b)| json!([k, b.0[0], b.0[1], b.0[2], b.0[3]]))
        .collect()
}

/// Khóa nhóm (số đích, ngày); None = số đích rỗng (không có lần gọi).
fn group_key(t: &Table, i: usize) -> Option<(u32, u16)> {
    let dn = t.text[table::DEST][i];
    (dn != NONE && !t.str(dn).is_empty()).then(|| (dn, t.day[i]))
}

/// Mọi mốc đúng khuôn và không giảm (thứ tự nạp của ADR-010): khi đó thứ tự sắp của mỗi nhóm
/// (giờ rồi vị trí) chính là thứ tự dòng.
fn in_stamp_order(t: &Table, rows: &[u32]) -> bool {
    let mut prev = i64::MIN;
    rows.iter().all(|&r| match t.start_naive(r as usize) {
        Some(v) if v >= prev => {
            prev = v;
            true
        }
        _ => false,
    })
}

/// Lần gọi (0 = bỏ qua) và cờ gọi lại sau Non-System Failure cùng ngày, theo vị trí trong `rows`.
type Numbered = (Vec<u32>, Vec<bool>);

/// Đường nhanh: một lượt đếm theo thứ tự dòng.
fn number_in_row_order(t: &Table, rows: &[u32]) -> Numbered {
    let mut attempt = vec![0u32; rows.len()];
    let mut wasted = vec![false; rows.len()];
    let mut seen: FxHashMap<(u32, u16), (u32, bool)> = FxHashMap::default();
    for (p, &r) in rows.iter().enumerate() {
        let i = r as usize;
        let Some(k) = group_key(t, i) else { continue };
        let e = seen.entry(k).or_default();
        e.0 += 1;
        attempt[p] = e.0;
        wasted[p] = e.1;
        e.1 |= t.conn[i] == Conn::NonSystem;
    }
    (attempt, wasted)
}

/// = cách của JS: gom từng nhóm, sắp theo __stampCompare rồi vị trí.
fn number_by_group(t: &Table, rows: &[u32]) -> Numbered {
    let mut groups: FxHashMap<(u32, u16), Vec<usize>> = FxHashMap::default();
    for (p, &r) in rows.iter().enumerate() {
        if let Some(k) = group_key(t, r as usize) {
            groups.entry(k).or_default().push(p);
        }
    }
    let mut attempt = vec![0u32; rows.len()];
    let mut wasted = vec![false; rows.len()];
    for g in groups.values_mut() {
        g.sort_by(|&a, &b| stamp_cmp(t, rows[a] as usize, rows[b] as usize).then(a.cmp(&b)));
        let mut saw_nsf = false;
        for (n, &p) in g.iter().enumerate() {
            attempt[p] = n as u32 + 1;
            wasted[p] = saw_nsf;
            saw_nsf |= t.conn[rows[p] as usize] == Conn::NonSystem;
        }
    }
    (attempt, wasted)
}

pub fn attempt_stats(t: &Table, rows: &[u32]) -> Value {
    // Lượt 1: lần gọi của từng dòng + gọi lại sau Non-System Failure cùng ngày.
    let (attempt, wasted_row) = if in_stamp_order(t, rows) {
        number_in_row_order(t, rows)
    } else {
        number_by_group(t, rows)
    };

    // Lượt 2: đếm theo thứ tự dòng (thứ tự CID = lần gặp đầu).
    let mut by_attempt = [(0u64, Counts::default()); ATTEMPT_MAX];
    let mut by_day: FxHashMap<u16, Bucket> = FxHashMap::default();
    let mut by_hour: FxHashMap<(u16, Cow<'static, str>), Bucket> = FxHashMap::default();
    let mut callers: IndexMap<u32, Caller, FxBuildHasher> = IndexMap::default();
    let mut wasted_dest: FxHashSet<u32> = FxHashSet::default();
    let mut wasted_calls = 0u64;
    for (p, &r) in rows.iter().enumerate() {
        let n = attempt[p] as usize;
        if n == 0 {
            continue;
        }
        let i = r as usize;
        let (retry, conn) = (n > 1, t.conn[i]);
        let connected = conn == Conn::Connected;
        let b = &mut by_attempt[n.min(ATTEMPT_MAX) - 1];
        b.0 += u64::from(connected);
        b.1.add(conn);
        if t.date(i) != "Unknown" {
            by_day.entry(t.day[i]).or_default().add(retry, connected);
            by_hour
                .entry((t.day[i], t.hour_str(i)))
                .or_default()
                .add(retry, connected);
        }
        if wasted_row[p] {
            wasted_calls += 1;
            wasted_dest.insert(t.text[table::DEST][i]);
        }
        let cid = t.text[table::CALLER][i];
        if cid != NONE && !t.str(cid).is_empty() {
            let c = callers.entry(cid).or_default();
            c.calls += 1;
            if retry {
                c.retries += 1;
            } else {
                c.first_calls += 1;
            }
            if connected {
                c.connected += 1;
                c.first_connected += u64::from(!retry);
            }
        }
    }
    let day_map = by_day
        .into_iter()
        .map(|(d, b)| (t.days[d as usize].clone(), b))
        .collect();
    // Hai cặp (ngày, giờ) khác nhau có thể ra cùng chữ khi mốc sai khuôn: gộp theo chữ như Map của JS.
    let mut hour_map: FxHashMap<String, Bucket> = FxHashMap::default();
    for ((d, h), b) in by_hour {
        let e = hour_map
            .entry(format!("{} {h}", t.days[d as usize]))
            .or_default();
        for k in 0..4 {
            e.0[k] += b.0[k];
        }
    }
    let calls: Vec<f64> = callers.values().map(|c| c.calls as f64).collect();
    let top: Vec<Value> = stable_top_idx(&calls, None, SLIM_TOP_KEEP)
        .into_iter()
        .filter_map(|k| callers.get_index(k))
        .map(|(&cid, c)| {
            json!({ "cid": t.str(cid), "calls": c.calls, "firstCalls": c.first_calls,
                "firstConnected": c.first_connected, "retries": c.retries, "connected": c.connected })
        })
        .collect();
    json!({
        "maxAttempt": ATTEMPT_MAX,
        "byAttempt": by_attempt.iter().enumerate().map(|(k, (connected, conn))| json!({
            "attempt": k + 1, "calls": conn.total(), "connected": connected, "conn": conn.json()
        })).collect::<Vec<_>>(),
        "byDay": sorted(day_map),
        "byHour": sorted(hour_map),
        "wasted": { "calls": wasted_calls, "destinations": wasted_dest.len() },
        "byCaller": top,
        "callerTotal": callers.len()
    })
}

#[cfg(test)]
mod tests {
    //! Cùng các ca với tests/core.test.mjs (computeAttemptStats).
    use super::*;
    use rusqlite::Connection;

    /// (số đích, giờ bắt đầu, billsec, hangup_cause, CID); duration luôn 30.
    fn table(rows: &[(&str, &str, f64, &str, &str)]) -> Table {
        let db = Connection::open_in_memory().unwrap_or_else(|e| panic!("{e}"));
        db.execute_batch("CREATE TABLE call_records (profile_id TEXT, uuid TEXT, account_id TEXT, account_name TEXT, caller_id_number TEXT,
            destination_number TEXT, ani TEXT, direction TEXT, calltype TEXT, start_stamp TEXT, answer_stamp TEXT, end_stamp TEXT,
            duration REAL, billsec REAL, hangup_cause TEXT, status_code REAL, telco TEXT, mos REAL, quality_pct REAL, jitter_min REAL,
            jitter_max REAL, jitter_loss_rate REAL, packet_count REAL, skip_packet_count REAL, rtcp_packet_count REAL, rtcp_rtt REAL);")
            .unwrap_or_else(|e| panic!("{e}"));
        for (k, (dn, stamp, bill, cause, cid)) in rows.iter().enumerate() {
            db.execute(
                "INSERT INTO call_records (profile_id, uuid, account_id, caller_id_number, destination_number, start_stamp, duration, billsec, hangup_cause)
                 VALUES ('p', ?1, 'A', ?2, ?3, ?4, 30, ?5, ?6)",
                rusqlite::params![k.to_string(), cid, dn, stamp, bill, cause],
            )
            .unwrap_or_else(|e| panic!("{e}"));
        }
        let mut t =
            Table::query(&db, "profile_id=?", &["p".to_string()]).unwrap_or_else(|e| panic!("{e}"));
        t.enrich(&[]);
        t
    }
    fn stats(rows: &[(&str, &str, f64, &str, &str)]) -> Value {
        let t = table(rows);
        let all: Vec<u32> = (0..t.len() as u32).collect();
        attempt_stats(&t, &all)
    }
    const NA: (f64, &str) = (0.0, "NO_USER_RESPONSE");
    const OK: (f64, &str) = (20.0, "NORMAL_CLEARING");
    const UN: (f64, &str) = (0.0, "UNALLOCATED_NUMBER");
    fn row<'a>(
        dn: &'a str,
        stamp: &'a str,
        kind: (f64, &'a str),
    ) -> (&'a str, &'a str, f64, &'a str, &'a str) {
        (dn, stamp, kind.0, kind.1, "0241")
    }
    fn col(s: &Value, f: &str) -> Vec<u64> {
        s["byAttempt"]
            .as_array()
            .map(|a| a.iter().map(|b| b[f].as_u64().unwrap_or(99)).collect())
            .unwrap_or_default()
    }

    #[test]
    fn third_attempt_connects_ties_by_row() {
        let s = stats(&[
            row("091", "2026-12-04 10:00:05", OK),
            row("091", "2026-12-04 10:00:01", NA),
            row("091", "2026-12-04 10:00:05", NA),
            row("092", "2026-12-04 10:00:00", NA),
            row("092", "2026-12-04 10:00:00", OK),
        ]);
        assert_eq!(col(&s, "calls"), [2, 2, 1, 0, 0]);
        assert_eq!(col(&s, "connected"), [0, 2, 0, 0, 0]);
        assert_eq!(s["byAttempt"][1]["conn"]["Connected"], 2);
        assert_eq!(s["byAttempt"][0]["conn"]["No Answer"], 2);
        assert_eq!(s["byDay"], json!([["2026-12-04", 5, 3, 0, 2]]));
    }

    #[test]
    fn fifth_plus_merges_and_days_restart() {
        let stamps: Vec<String> = (0..7).map(|i| format!("2026-12-04 10:0{i}:00")).collect();
        let mut rows: Vec<_> = stamps.iter().map(|s| row("091", s, NA)).collect();
        rows.push(row("091", "2026-12-05 08:00:00", OK));
        rows.push(row("", "2026-12-04 10:00:00", OK));
        let s = stats(&rows);
        assert_eq!(col(&s, "calls"), [2, 1, 1, 1, 3]);
        assert_eq!(col(&s, "connected"), [1, 0, 0, 0, 0]);
        assert_eq!(
            s["byDay"],
            json!([["2026-12-04", 7, 6, 0, 0], ["2026-12-05", 1, 0, 1, 0]])
        );
    }

    #[test]
    fn wasted_only_same_day() {
        let s = stats(&[
            row("091", "2026-12-04 09:00:00", NA),
            row("091", "2026-12-04 10:00:00", UN),
            row("091", "2026-12-04 11:00:00", NA),
            row("091", "2026-12-04 12:00:00", UN),
            row("091", "2026-12-05 09:00:00", NA),
            row("092", "2026-12-04 10:00:00", UN),
        ]);
        assert_eq!(s["wasted"], json!({ "calls": 2, "destinations": 1 }));
        assert_eq!(s["byAttempt"][1]["conn"]["Non-System Failure"], 1);
    }

    #[test]
    fn fast_path_matches_grouped_sort() {
        let stamps: Vec<String> = (0..40)
            .map(|k| format!("2026-12-0{} 1{}:00:0{}", 4 + k % 2, k % 3, k % 4))
            .collect();
        let kinds = [NA, OK, UN];
        let rows: Vec<_> = stamps
            .iter()
            .enumerate()
            .map(|(k, s)| row(["091", "092", "", "093"][k % 4], s, kinds[k % 3]))
            .collect();
        let t = table(&rows);
        let all: Vec<u32> = (0..t.len() as u32).collect();
        assert!(in_stamp_order(&t, &all));
        let fast = number_in_row_order(&t, &all);
        assert_eq!(fast, number_by_group(&t, &all));
        assert!(fast.0.iter().any(|&n| n >= 5) && fast.1.iter().any(|&w| w));
        let odd: Vec<u32> = all.iter().copied().filter(|r| r % 3 != 0).collect();
        assert_eq!(number_in_row_order(&t, &odd), number_by_group(&t, &odd));
        assert!(!in_stamp_order(&t, &[1, 0]) || t.start_naive(0) == t.start_naive(1));
    }

    #[test]
    fn empty_keeps_five_buckets() {
        let s = stats(&[]);
        let zero = Counts::default().json();
        assert_eq!(
            s,
            json!({ "maxAttempt": 5,
                "byAttempt": (1..=5).map(|a| json!({ "attempt": a, "calls": 0, "connected": 0, "conn": zero })).collect::<Vec<_>>(),
                "byDay": [], "byHour": [], "wasted": { "calls": 0, "destinations": 0 }, "byCaller": [], "callerTotal": 0 })
        );
    }

    #[test]
    fn hours_unknown_day_and_callers() {
        let s = stats(&[
            ("091", "2026-12-04 10:05:00", NA.0, NA.1, "0242"),
            row("091", "2026-12-04 11:10:00", OK),
            ("093", "2026-12-04 11:20:00", OK.0, OK.1, "0242"),
            ("094", "", NA.0, NA.1, ""),
            ("094", "2026-12-04 09:00:00", NA.0, NA.1, "0242"),
        ]);
        assert_eq!(
            s["byHour"],
            json!([
                ["2026-12-04 09", 1, 0, 0, 0],
                ["2026-12-04 10", 1, 0, 0, 0],
                ["2026-12-04 11", 2, 1, 1, 1]
            ])
        );
        assert_eq!(col(&s, "calls")[0], 4);
        assert_eq!(s["callerTotal"], 2);
        assert_eq!(
            s["byCaller"],
            json!([
                { "cid": "0242", "calls": 3, "firstCalls": 3, "firstConnected": 1, "retries": 0, "connected": 1 },
                { "cid": "0241", "calls": 1, "firstCalls": 0, "firstConnected": 0, "retries": 1, "connected": 1 }
            ])
        );
    }
}
