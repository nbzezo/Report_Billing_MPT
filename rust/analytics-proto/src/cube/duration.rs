//! = computeHangupDuration của dashboard-core.js: phân bổ duration theo hangup_cause,
//! chia sẵn theo gateway × đầu số CID để UI lọc tại chỗ. Mỗi dòng: [gw, đầu số, mã, giây, số cuộc, ...],
//! giây = phần nguyên duration (âm = 0), tăng dần, chặn ở MAX_SEC (= "> 5 phút").

use super::Counts;
use crate::js;
use crate::rules::{Conn, PREFIXES};
use crate::table::{self, Table};
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap};
use serde_json::{Value, json};
use std::collections::BTreeMap;

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;

const MAX_SEC: u64 = 301;
const BINS: [&str; 10] = [
    "0–2s",
    "3–5s",
    "6–10s",
    "11–20s",
    "21–30s",
    "31–45s",
    "46–60s",
    "1–2 phút",
    "2–5 phút",
    "> 5 phút",
];

pub fn hangup_duration(t: &Table, rows: &[u32]) -> Value {
    let mut gw: FxIndexMap<&str, ()> = FxIndexMap::default();
    let mut cs: FxIndexMap<String, Counts> = FxIndexMap::default();
    let mut cause_of: FxHashMap<u32, usize> = FxHashMap::default();
    let mut cells: FxIndexMap<(usize, u8, usize), BTreeMap<u64, u64>> = FxIndexMap::default();
    for &r in rows {
        let i = r as usize;
        let h = t.text[table::HANGUP][i];
        // Hai id chuỗi khác nhau có thể cùng tên sau trim/upper: gộp theo tên.
        let c = *cause_of.entry(h).or_insert_with(|| {
            let raw = if h == table::NONE { "" } else { t.str(h) };
            let up = js::trim(raw).to_uppercase();
            let e = cs.entry(if up.is_empty() {
                "UNKNOWN".to_string()
            } else {
                up
            });
            let k = e.index();
            e.or_default();
            k
        });
        cs[c].add(t.conn[i]);
        let (g, _) = gw.insert_full(t.gateway(i), ());
        let d = t.num_or_zero(table::DURATION, i);
        let sec = if d > 0.0 {
            (d.floor() as u64).min(MAX_SEC)
        } else {
            0
        };
        *cells
            .entry((g, t.prefix[i], c))
            .or_default()
            .entry(sec)
            .or_insert(0) += 1;
    }
    let mut g_names: Vec<(usize, &str)> = gw.keys().copied().enumerate().collect();
    g_names.sort_by(|a, b| js::utf16_cmp(a.1, b.1));
    let mut p_used: Vec<u8> = cells.keys().map(|k| k.1).collect();
    p_used.sort_unstable();
    p_used.dedup();
    let mut p_names: Vec<(u8, &str)> = p_used.iter().map(|&p| (p, PREFIXES[p as usize])).collect();
    p_names.sort_by(|a, b| js::utf16_cmp(a.1, b.1));
    let mut causes: Vec<(usize, &str, &'static str, u64)> = cs
        .iter()
        .enumerate()
        .map(|(k, (name, cnt))| {
            let (mut group, mut best) = ("Unknown", 0);
            for c in Conn::ALL {
                if cnt.get(c) > best {
                    best = cnt.get(c);
                    group = c.name();
                }
            }
            (k, name.as_str(), group, cnt.total())
        })
        .collect();
    causes.sort_by(|a, b| b.3.cmp(&a.3).then_with(|| js::utf16_cmp(a.1, b.1)));
    let pos = |n: usize, list: &mut dyn Iterator<Item = usize>| {
        let mut v = vec![0usize; n];
        for (new, old) in list.enumerate() {
            v[old] = new;
        }
        v
    };
    let g_new = pos(gw.len(), &mut g_names.iter().map(|x| x.0));
    let mut p_new = [0usize; 256];
    for (new, (old, _)) in p_names.iter().enumerate() {
        p_new[*old as usize] = new;
    }
    let c_new = pos(cs.len(), &mut causes.iter().map(|x| x.0));
    let mut out: Vec<(usize, usize, usize, &BTreeMap<u64, u64>)> = cells
        .iter()
        .map(|((g, p, c), n)| (g_new[*g], p_new[*p as usize], c_new[*c], n))
        .collect();
    out.sort_unstable_by_key(|x| (x.0, x.1, x.2));
    json!({
        "bins": BINS,
        "gateways": g_names.iter().map(|x| x.1).collect::<Vec<_>>(),
        "prefixes": p_names.iter().map(|x| x.1).collect::<Vec<_>>(),
        "causes": causes.iter().map(|x| json!({ "cause": x.1, "group": x.2, "total": x.3 })).collect::<Vec<_>>(),
        "rows": out.iter().map(|(g, p, c, n)| {
            let mut v = vec![*g as u64, *p as u64, *c as u64];
            v.extend(n.iter().flat_map(|(s, k)| [*s, *k]));
            v
        }).collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// (CID, duration, billsec, hangup_cause)
    fn run(rows: &[(&str, f64, f64, &str)]) -> Value {
        let db = Connection::open_in_memory().unwrap_or_else(|e| panic!("{e}"));
        db.execute_batch("CREATE TABLE call_records (profile_id TEXT, uuid TEXT, account_id TEXT, account_name TEXT, caller_id_number TEXT,
            destination_number TEXT, ani TEXT, direction TEXT, calltype TEXT, start_stamp TEXT, answer_stamp TEXT, end_stamp TEXT,
            duration REAL, billsec REAL, hangup_cause TEXT, status_code REAL, telco TEXT, mos REAL, quality_pct REAL, jitter_min REAL,
            jitter_max REAL, jitter_loss_rate REAL, packet_count REAL, skip_packet_count REAL, rtcp_packet_count REAL, rtcp_rtt REAL);")
            .unwrap_or_else(|e| panic!("{e}"));
        for (k, (cid, dur, bill, cause)) in rows.iter().enumerate() {
            db.execute(
                "INSERT INTO call_records (profile_id, uuid, account_id, caller_id_number, destination_number, start_stamp, duration, billsec, hangup_cause)
                 VALUES ('p', ?1, 'A', ?2, '0900000000', '2026-12-01 08:00:00', ?3, ?4, ?5)",
                rusqlite::params![k.to_string(), cid, dur, bill, cause],
            )
            .unwrap_or_else(|e| panic!("{e}"));
        }
        let mut t =
            Table::query(&db, "profile_id=?", &["p".to_string()]).unwrap_or_else(|e| panic!("{e}"));
        t.enrich(&[]);
        let all: Vec<u32> = (0..t.len() as u32).collect();
        hangup_duration(&t, &all)
    }

    #[test]
    fn bins_causes_and_groups() {
        let v = run(&[
            ("0241234567", 2.9, 0.0, "no_route_destination"),
            ("0241234567", 3.0, 0.0, " NO_ROUTE_DESTINATION "),
            ("0991234567", 45.0, 0.0, "NO_ANSWER"),
            ("0991234567", 400.0, 380.0, "NORMAL_CLEARING"),
            ("0991234567", 61.0, 50.0, "NORMAL_CLEARING"),
            ("0991234567", 0.0, 0.0, "NORMAL_CLEARING"),
            ("0991234567", -5.0, 0.0, ""),
        ]);
        assert_eq!(v["gateways"], json!([""]));
        assert_eq!(v["prefixes"], json!(["_024", "_099"]));
        assert_eq!(
            v["causes"],
            json!([
                { "cause": "NORMAL_CLEARING", "group": "Connected", "total": 3 },
                { "cause": "NO_ROUTE_DESTINATION", "group": "Fail", "total": 2 },
                { "cause": "NO_ANSWER", "group": "No Answer", "total": 1 },
                { "cause": "UNKNOWN", "group": "Unknown", "total": 1 },
            ])
        );
        assert_eq!(
            v["rows"],
            json!([
                [0, 0, 1, 2, 1, 3, 1],
                [0, 1, 0, 0, 1, 61, 1, 301, 1],
                [0, 1, 2, 45, 1],
                [0, 1, 3, 0, 1],
            ])
        );
    }
}
