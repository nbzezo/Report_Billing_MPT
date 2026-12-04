//! = slimRetryPattern(computeRetryPattern(rows, windowMinutes, scope)), không dựng từng event.

use super::IdSet;
use crate::js::rate;
use crate::rules::{self, Conn};
use crate::table::{self, NONE, Table};
use crate::time;
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::hash::Hash;

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;

#[derive(Default)]
struct Count {
    retries: u64,
    connected: u64,
}
fn bump<K: Hash + Eq>(map: &mut FxIndexMap<K, Count>, key: K, connected: bool) {
    let item = map.entry(key).or_default();
    item.retries += 1;
    item.connected += u64::from(connected);
}
fn agg_rows<K>(map: &FxIndexMap<K, Count>, label: impl Fn(&K) -> String) -> Value {
    Value::Array(
        map.iter()
            .map(|(k, v)| {
                json!({ "key": label(k), "retries": v.retries, "connected": v.connected,
        "asr": rate(v.connected as f64, v.retries as f64) })
            })
            .collect(),
    )
}

struct AccountRetry {
    name: u32,
    retries: u64,
    connected: u64,
    retry2plus: u64,
    dests: FxHashSet<u32>,
    chains: FxHashMap<(u32, u32), bool>,
}

pub fn pattern(t: &Table, rows: &[u32], window_minutes: f64, by_account: bool) -> Value {
    let window_ms = window_minutes * 60.0 * 1000.0;
    let mut group_of: FxHashMap<(u32, u32), u32> = FxHashMap::default();
    let mut calls: Vec<(u32, i64, u32)> = Vec::with_capacity(rows.len());
    let mut eligible = 0u64;
    for &r in rows {
        let i = r as usize;
        let dest = t.trim(t.text[table::DEST][i]);
        if dest == NONE {
            continue;
        }
        // retryTimestamp: start_ts null -> Number(null) = 0
        let ts = t.ts(table::START, i).unwrap_or(0);
        let account = t.account_or(i, t.unknown);
        let next = group_of.len() as u32;
        let group = *group_of
            .entry((if by_account { account } else { NONE }, dest))
            .or_insert(next);
        calls.push((group, ts, r));
        if t.conn[i].is_issue() {
            eligible += 1;
        }
    }
    // Ổn định như Array.prototype.sort: cùng nhóm, cùng ts -> giữ thứ tự dòng.
    calls.sort_by_key(|&(group, ts, _)| (group, ts));

    let (mut total, mut connected_total, mut repeated) = (0u64, 0u64, 0u64);
    let mut chain_finals: FxHashMap<(u32, u32), bool> = FxHashMap::default();
    let mut dests = IdSet::new(t.s.len());
    let mut accounts: FxIndexMap<u32, AccountRetry> = FxIndexMap::default();
    let mut by_delay: FxIndexMap<u8, Count> = FxIndexMap::default();
    let mut by_attempt: FxIndexMap<u8, Count> = FxIndexMap::default();
    let mut by_date: FxIndexMap<i64, Count> = FxIndexMap::default();
    let mut by_telco: FxIndexMap<u32, Count> = FxIndexMap::default();
    let mut by_prefix: FxIndexMap<u8, Count> = FxIndexMap::default();
    let mut by_hour: FxIndexMap<i64, Count> = FxIndexMap::default();
    for group in calls.chunk_by(|a, b| a.0 == b.0) {
        let (mut attempt, mut chain_index) = (0u64, 0u32);
        for pair in group.windows(2) {
            let ((_, prev_ts, prev), (g, ts, cur)) = (pair[0], pair[1]);
            let gap = ts - prev_ts;
            if !(t.conn[prev as usize].is_issue() && gap > 0 && gap as f64 <= window_ms) {
                attempt = 0;
                continue;
            }
            if attempt == 0 {
                chain_index += 1;
            }
            attempt += 1;
            let i = cur as usize;
            let connected = t.conn[i] == Conn::Connected;
            let account = t.account_or(i, t.unknown);
            let dest = t.trim(t.text[table::DEST][i]);
            let chain = (g, chain_index);
            total += 1;
            connected_total += u64::from(connected);
            repeated += u64::from(attempt >= 2);
            chain_finals.insert(chain, connected);
            dests.insert(dest);
            let item = accounts.entry(account).or_insert_with(|| {
                let name = t.account_name(i);
                AccountRetry {
                    name: if t.str(name).is_empty() {
                        account
                    } else {
                        name
                    },
                    retries: 0,
                    connected: 0,
                    retry2plus: 0,
                    dests: FxHashSet::default(),
                    chains: FxHashMap::default(),
                }
            });
            item.retries += 1;
            item.connected += u64::from(connected);
            item.retry2plus += u64::from(attempt >= 2);
            item.dests.insert(dest);
            item.chains.insert(chain, connected);
            let minutes = gap as f64 / 60_000.0;
            let delay = [1.0, 3.0, 5.0, 15.0, 30.0]
                .iter()
                .position(|&limit| minutes <= limit)
                .unwrap_or(5) as u8;
            bump(&mut by_delay, delay, connected);
            bump(&mut by_attempt, attempt.min(3) as u8, connected);
            let local = time::epoch_to_local(ts as f64);
            bump(&mut by_date, local.div_euclid(86_400), connected);
            bump(&mut by_telco, t.telco(i), connected);
            bump(&mut by_prefix, t.prefix[i], connected);
            bump(&mut by_hour, local.rem_euclid(86_400) / 3600, connected);
        }
    }

    let mut acc_arr: Vec<(u64, f64, Value)> = accounts.iter().map(|(&acc, a)| {
        let successful = a.chains.values().filter(|&&ok| ok).count() as u64;
        let asr = rate(a.connected as f64, a.retries as f64);
        (a.retries, asr, json!({ "acc": t.str(acc), "name": t.str(a.name), "retries": a.retries, "retryConnected": a.connected,
            "retryASR": asr, "uniqueDestinations": a.dests.len(), "chains": a.chains.len(), "successfulChains": successful,
            "chainASR": rate(successful as f64, a.chains.len() as f64), "retry2Plus": a.retry2plus }))
    }).collect();
    // sort((a,b)=>b.retries-a.retries||b.retryASR-a.retryASR), ổn định
    acc_arr.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then(b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
    });
    let successful = chain_finals.values().filter(|&&ok| ok).count() as u64;
    const DELAYS: [&str; 6] = [
        "0–1 phút",
        "1–3 phút",
        "3–5 phút",
        "5–15 phút",
        "15–30 phút",
        "30–60 phút",
    ];
    json!({
        "totalRetries": total, "retryConnected": connected_total, "retryASR": rate(connected_total as f64, total as f64),
        "retryRate": rate(total as f64, eligible as f64), "eligibleFailures": eligible, "uniqueDestinations": dests.len,
        "chains": chain_finals.len(), "successfulChains": successful, "chainASR": rate(successful as f64, chain_finals.len() as f64),
        "accArr": acc_arr.into_iter().map(|(_, _, v)| v).collect::<Vec<_>>(),
        "eventAgg": {
            "delayBucket": agg_rows(&by_delay, |&k| DELAYS[k as usize].to_string()),
            "attempt": agg_rows(&by_attempt, |&k| if k >= 3 { "Lần 3+".to_string() } else { format!("Lần {k}") }),
            "date": agg_rows(&by_date, |&d| time::date_string(d)),
            "telco": agg_rows(&by_telco, |&k| t.str(k).to_string()),
            "prefix": agg_rows(&by_prefix, |&k| rules::PREFIXES[k as usize].to_string()),
            "hour": agg_rows(&by_hour, |&h| format!("{h:02}:00"))
        },
        "repeatedRetries": repeated
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn delay_bucket_thresholds() {
        let bucket = |m: f64| {
            [1.0, 3.0, 5.0, 15.0, 30.0]
                .iter()
                .position(|&limit| m <= limit)
                .unwrap_or(5)
        };
        assert_eq!(
            [bucket(1.0), bucket(1.01), bucket(5.0), bucket(31.0)],
            [0, 1, 2, 5]
        );
        let _ = crate::js::rate(1.0, 2.0);
    }
}
