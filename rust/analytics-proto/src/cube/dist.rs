//! = computeCallDistributions của dashboard-core.js: các phân bố trước đây tính trên mẫu dòng ở luồng chính
//! (chiều gọi, tỷ lệ nghe máy theo ngày/giờ, thời lượng tính cước, phễu, cuộc ngắn, thời gian đổ chuông,
//! nguyên nhân lỗi). Sửa một bên phải sửa bên kia; bench/parity.js so hai bản.

use crate::js;
use crate::rules::{self, Conn, PREFIXES};
use crate::table::{self, Table};
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashSet};
use serde_json::{Value, json};

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;

const MAX_SEC: usize = 600;
const SHORT: [f64; 5] = [5.0, 10.0, 15.0, 20.0, 30.0];
const COMPLETED_SEC: f64 = 30.0;

/// sorted[min(n-1, max(0, ceil(p*n)-1))] như __pctSorted.
fn pct_sorted(s: &[f64], p: f64) -> Option<f64> {
    if s.is_empty() {
        return None;
    }
    let i = ((p * s.len() as f64).ceil() as i64 - 1).max(0) as usize;
    Some(s[i.min(s.len() - 1)])
}

fn is_iso_date(d: &str) -> bool {
    let b = d.as_bytes();
    b.len() == 10
        && b.iter().enumerate().all(|(k, c)| {
            if k == 4 || k == 7 {
                *c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
}

/// String(x || fallback) cho một cột chữ.
fn text_or<'a>(t: &'a Table, id: u32, fallback: &'a str) -> &'a str {
    if id == table::NONE {
        return fallback;
    }
    let s = t.str(id);
    if s.is_empty() { fallback } else { s }
}

struct Fail {
    network: bool,
    count: u64,
    accs: FxHashSet<String>,
    dests: FxHashSet<u32>,
}

pub fn call_distributions(t: &Table, rows: &[u32]) -> Value {
    let mut direction = [0u64; 3];
    let mut by_day: FxIndexMap<&str, [u64; 3]> = FxIndexMap::default();
    let mut by_hour: FxIndexMap<String, [u64; 3]> = FxIndexMap::default();
    let mut hist = vec![0u64; MAX_SEC + 1];
    let mut over = 0u64;
    let (mut total, mut connected, mut completed) = (0u64, 0u64, 0u64);
    let mut short_all = [0u64; 5];
    let mut short_connected = 0u64;
    let mut short_by_acc: FxIndexMap<u32, [u64; 6]> = FxIndexMap::default();
    let mut delays: FxIndexMap<&str, Vec<f64>> = FxIndexMap::default();
    let mut combos: FxIndexMap<(String, &str, u8, u8), (&'static str, u64)> = FxIndexMap::default();
    let mut fail: FxIndexMap<String, Fail> = FxIndexMap::default();
    let mut fail_total = 0u64;
    let bump = |v: &mut [u64; 3], conn: Conn| {
        v[0] += 1;
        if conn == Conn::Connected {
            v[1] += 1;
        } else if conn == Conn::NoAnswer {
            v[2] += 1;
        }
    };
    for &r in rows {
        let i = r as usize;
        let conn = t.conn[i];
        direction[t.dir[i] as usize] += 1;
        let date = t.date(i);
        if is_iso_date(date) {
            bump(by_day.entry(date).or_default(), conn);
            if let Ok(h) = t.hour(i).parse::<i64>()
                && (0..=23).contains(&h)
            {
                bump(by_hour.entry(format!("{date} {h:02}")).or_default(), conn);
            }
        }
        let billsec = t.billsec(i);
        total += 1;
        if billsec > 0.0 {
            connected += 1;
            if billsec >= COMPLETED_SEC {
                completed += 1;
            }
            if billsec > MAX_SEC as f64 {
                over += 1;
            } else {
                hist[billsec.ceil() as usize] += 1;
            }
        }
        if conn == Conn::Connected {
            let a = short_by_acc.entry(t.account_or(i, t.unknown)).or_default();
            a[0] += 1;
            short_connected += 1;
            for (k, th) in SHORT.iter().enumerate() {
                if billsec < *th {
                    a[k + 1] += 1;
                    short_all[k] += 1;
                }
            }
            let delay = t.num_or_zero(table::DURATION, i) - billsec;
            if delay >= 0.0 {
                delays
                    .entry(text_or(t, t.telco(i), "Unknown"))
                    .or_default()
                    .push(delay);
            }
        }
        if matches!(conn, Conn::Fail | Conn::CidBlocked | Conn::NonSystem) {
            let h = t.text[table::HANGUP][i];
            let raw = if h == table::NONE { "" } else { t.str(h) };
            let up = js::trim(raw).to_uppercase();
            let cause = if up.is_empty() { "UNKNOWN".to_string() } else { up.clone() };
            combos
                .entry((cause, text_or(t, t.telco(i), "Unknown"), t.prefix[i], conn as u8))
                .or_insert((conn.name(), 0))
                .1 += 1;
            if conn == Conn::Fail {
                fail_total += 1;
                let f = fail.entry(up.clone()).or_insert_with(|| Fail {
                    network: rules::FAIL_CAUSES.contains(&up.as_str()),
                    count: 0,
                    accs: FxHashSet::default(),
                    dests: FxHashSet::default(),
                });
                f.count += 1;
                let a = t.text[table::ACCOUNT_ID][i];
                let acc = if a == table::NONE || t.str(a).is_empty() {
                    let n = t.text[table::ACCOUNT_NAME][i];
                    if n == table::NONE { "" } else { t.str(n) }
                } else {
                    t.str(a)
                };
                let acc = js::trim(acc);
                if !acc.is_empty() {
                    f.accs.insert(acc.to_string());
                }
                let dn = t.trim(t.text[table::DEST][i]);
                if dn != table::NONE {
                    f.dests.insert(dn);
                }
            }
        }
    }
    let rows3 = |key: &str, v: &[u64; 3]| json!([key, v[0], v[1], v[2]]);
    let mut days: Vec<(&&str, &[u64; 3])> = by_day.iter().collect();
    days.sort_by(|a, b| js::utf16_cmp(a.0, b.0));
    let mut hours: Vec<(&String, &[u64; 3])> = by_hour.iter().collect();
    hours.sort_by(|a, b| js::utf16_cmp(a.0, b.0));
    let mut tels: Vec<(&&str, &mut Vec<f64>)> = delays.iter_mut().collect();
    tels.sort_by(|a, b| js::utf16_cmp(a.0, b.0));
    let answer_delay: Vec<Value> = tels
        .into_iter()
        .map(|(tel, s)| {
            s.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            json!({ "tel": tel, "n": s.len(), "p50": pct_sorted(s, 0.5), "p90": pct_sorted(s, 0.9), "p95": pct_sorted(s, 0.95) })
        })
        .collect();
    json!({
        "direction": { "Inbound": direction[1], "Outbound": direction[0], "Unknown": direction[2] },
        "byDay": days.iter().map(|(k, v)| rows3(k, v)).collect::<Vec<_>>(),
        "byHour": hours.iter().map(|(k, v)| rows3(k, v)).collect::<Vec<_>>(),
        "billsecHist": hist,
        "billsecOver": over,
        "funnel": { "total": total, "connected": connected, "completed": completed, "completedSec": COMPLETED_SEC },
        "shortCalls": {
            "thresholds": SHORT,
            "connected": short_connected,
            "all": short_all,
            "byAccount": short_by_acc.iter().map(|(acc, v)| {
                let mut row = vec![json!(t.str(*acc))];
                row.extend(v.iter().map(|n| json!(n)));
                Value::Array(row)
            }).collect::<Vec<_>>(),
        },
        "answerDelay": answer_delay,
        "errorCombos": combos.iter().map(|((cause, tel, p, _), (conn, n))| json!([cause, tel, PREFIXES[*p as usize], conn, n])).collect::<Vec<_>>(),
        "failCauses": {
            "total": fail_total,
            "causes": fail.iter().map(|(cause, f)| json!({ "cause": cause, "network": f.network, "count": f.count,
                "accounts": f.accs.len(), "destinations": f.dests.len() })).collect::<Vec<_>>(),
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentile_matches_js_rule() {
        let s = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0];
        assert_eq!(pct_sorted(&s, 0.5), Some(5.0));
        assert_eq!(pct_sorted(&s, 0.9), Some(9.0));
        assert_eq!(pct_sorted(&s, 0.95), Some(10.0));
        assert_eq!(pct_sorted(&[], 0.5), None);
    }

    #[test]
    fn iso_date_check() {
        assert!(is_iso_date("2026-10-01"));
        assert!(!is_iso_date("Unknown"));
        assert!(!is_iso_date("2026/10/01"));
    }
}
