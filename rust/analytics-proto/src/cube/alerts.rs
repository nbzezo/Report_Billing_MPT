//! = computeOperationalAlerts(rows, {overview, columnHealth, dailyPrefixStats, destinationQuality}).

use crate::js::{self, to_fixed};
use crate::rules::{Conn, labels};
use crate::table::{self, Table};
use crate::time;
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use serde_json::{Value, json};
use std::cmp::Ordering;

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;

#[derive(Default)]
struct Day {
    total: u64,
    fail: u64,
    connected: u64,
    billsec: f64,
    short: u64,
    mapped: u64,
    causes: FxIndexMap<String, u64>,
    accounts: FxIndexMap<String, u64>,
    gateways: FxIndexMap<String, u64>,
}

fn item(level: &str, title: impl Into<String>, desc: impl Into<String>) -> Value {
    json!({ "level": level, "title": title.into(), "desc": desc.into() })
}
fn sign(x: f64) -> &'static str {
    if x > 0.0 { "+" } else { "" }
}
/// Ngày "YYYY-MM-DD" -> số ngày (Date.parse(d + 'T00:00:00Z')), None = NaN.
fn utc_day(d: &str) -> Option<i64> {
    time::parse_loose(&format!("{d} 00:00:00")).map(|v| v.div_euclid(86_400))
}

pub fn compute(
    t: &Table,
    rows: &[u32],
    overview: &Value,
    health: &Value,
    daily_prefix: &Value,
) -> Value {
    let total = rows.len() as u64;
    let connected = overview["billsecMetrics"]["connected"]
        .as_u64()
        .unwrap_or(0);
    let overall_rate = if total > 0 {
        connected as f64 / total as f64
    } else {
        0.0
    };
    let quality = &overview["destinationQuality"];
    let dest_count = quality["destinationCount"].as_f64().unwrap_or(0.0);
    let invalid_ratio = if dest_count != 0.0 {
        quality["invalidDestination"].as_f64().unwrap_or(0.0) / dest_count
    } else {
        0.0
    };

    // Ngày có dữ liệu + mốc muộn nhất.
    let mut day_seen = vec![false; t.days.len()];
    let (mut latest_naive, mut latest_odd): (Option<i64>, Option<String>) = (None, None);
    for &r in rows {
        let i = r as usize;
        day_seen[t.day[i] as usize] = true;
        match t.start_naive(i) {
            Some(v) => latest_naive = Some(latest_naive.map_or(v, |m| m.max(v))),
            None => {
                let s = t.start_str(i);
                if latest_odd
                    .as_ref()
                    .is_none_or(|m| js::utf16_cmp(&s, m).is_gt())
                {
                    latest_odd = Some(s);
                }
            }
        }
    }
    let latest_stamp = match (latest_naive.map(time::stamp_string), latest_odd) {
        (Some(a), Some(b)) => {
            if js::utf16_cmp(&b, &a).is_gt() {
                b
            } else {
                a
            }
        }
        (a, b) => a.or(b).unwrap_or_default(),
    };
    let mut dates: Vec<&str> = day_seen
        .iter()
        .enumerate()
        .filter(|(d, seen)| **seen && t.days[*d] != "Unknown" && !t.days[*d].is_empty())
        .map(|(d, _)| t.days[d].as_str())
        .collect();
    dates.sort_by(|a, b| js::utf16_cmp(a, b));
    let last_date = dates.last().copied();
    let cutoff = last_date.and_then(utc_day).map(|d| d - 7);
    let prev_dates: Vec<&str> = dates
        .iter()
        .copied()
        .filter(|d| {
            last_date.is_some_and(|l| js::utf16_cmp(d, l).is_lt())
                && matches!((utc_day(d), cutoff), (Some(x), Some(c)) if x >= c)
        })
        .collect();
    let today_local = time::date_string(
        time::epoch_to_local(crate::clock::now().timestamp_millis() as f64).div_euclid(86_400),
    );
    let live_cutoff: Option<String> = (last_date == Some(today_local.as_str())
        && latest_stamp.chars().take(10).collect::<String>() == last_date.unwrap_or_default())
    .then(|| latest_stamp.chars().skip(11).take(8).collect());

    // Đầu số giảm mạnh so với nền.
    let mut by_prefix: FxIndexMap<String, FxHashMap<String, (f64, f64)>> = FxIndexMap::default();
    for s in daily_prefix.as_array().into_iter().flatten() {
        let (p, d) = (
            s["prefix"].as_str().unwrap_or_default().to_string(),
            s["date"].as_str().unwrap_or_default().to_string(),
        );
        by_prefix.entry(p).or_default().insert(
            d,
            (
                s["tot"].as_f64().unwrap_or(0.0),
                s["con"].as_f64().unwrap_or(0.0),
            ),
        );
    }
    let mut drops: Vec<(String, f64, f64)> = Vec::new();
    for (p, by_date) in &by_prefix {
        let Some(&(last_tot, last_con)) = last_date.and_then(|l| by_date.get(l)) else {
            continue;
        };
        if last_tot < 50.0 {
            continue;
        }
        let base_rates: Vec<f64> = prev_dates
            .iter()
            .filter_map(|d| by_date.get(*d))
            .map(|&(tot, con)| con / tot)
            .collect();
        if base_rates.is_empty() {
            continue;
        }
        let base = base_rates.iter().fold(0.0, |a, b| a + b) / base_rates.len() as f64;
        let diff = (last_con / last_tot - base) * 100.0;
        if diff <= -10.0 {
            drops.push((p.clone(), diff, last_tot));
        }
    }
    drops.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(Ordering::Equal));

    // Fail/No Answer bất thường theo giờ (Object.values: "10".."23" là chỉ số mảng nên đứng trước).
    let mut hourly: FxIndexMap<String, (u64, u64)> = FxIndexMap::default();
    let mut issues = 0u64;
    for &r in rows {
        let i = r as usize;
        let h = t.hour_str(i);
        let e = match hourly.get_mut(h.as_ref()) {
            Some(e) => e,
            None => hourly
                .entry(if h.is_empty() {
                    "Unknown".into()
                } else {
                    h.into_owned()
                })
                .or_insert((0, 0)),
        };
        e.0 += 1;
        if t.conn[i].is_issue() {
            e.1 += 1;
            issues += 1;
        }
    }
    let overall_issue = if total > 0 {
        issues as f64 / total as f64
    } else {
        0.0
    };
    let order = js::object_order(hourly.keys().enumerate().map(|(k, s)| (k, s.as_str())));
    let mut anomalies: Vec<(String, u64, f64, f64)> = order
        .into_iter()
        .filter_map(|k| {
            let (h, &(tot, bad)) = hourly.get_index(k)?;
            if tot < 50 {
                return None;
            }
            let rate = bad as f64 / tot as f64;
            let diff = (rate - overall_issue) * 100.0;
            (diff >= 10.0).then(|| (h.clone(), tot, rate, diff))
        })
        .collect();
    anomalies.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap_or(Ordering::Equal));

    let mut items = Vec::new();
    for msg in health["critical"].as_array().into_iter().flatten() {
        items.push(item(
            "red",
            "Dữ liệu đầu vào hỏng",
            msg.as_str().unwrap_or_default(),
        ));
    }
    let join = |v: &Value| {
        v.as_array()
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default()
    };
    if health["missing"].as_array().is_some_and(|a| !a.is_empty()) {
        items.push(item("red", "Thiếu cột bắt buộc", join(&health["missing"])));
    } else if health["sparse"].as_array().is_some_and(|a| !a.is_empty()) {
        items.push(item("yellow", "Cột thiếu dữ liệu", join(&health["sparse"])));
    }

    if prev_dates.len() >= 2 {
        let previous: FxHashSet<&str> = prev_dates.iter().copied().collect();
        let (mut today, mut base) = (Day::default(), Day::default());
        let mut account_names: FxHashMap<String, String> = FxHashMap::default();
        let n_prev = prev_dates.len() as f64;
        let last = last_date.unwrap_or_default();
        for &r in rows {
            let i = r as usize;
            let day = t.date(i);
            let is_today = day == last;
            if !is_today && !previous.contains(day) {
                continue;
            }
            if !is_today && let Some(cut) = &live_cutoff {
                let clock: String = t.start_str(i).chars().skip(11).take(8).collect();
                if js::utf16_cmp(&clock, cut).is_gt() {
                    continue;
                }
            }
            let target = if is_today { &mut today } else { &mut base };
            target.total += 1;
            match t.conn[i] {
                Conn::Fail => target.fail += 1,
                Conn::Connected => {
                    target.connected += 1;
                    let seconds = t.billsec(i);
                    target.billsec += seconds;
                    if seconds > 0.0 && seconds < 10.0 {
                        target.short += 1;
                    }
                }
                _ => {}
            }
            let account = js::trim(t.str(t.account(i)));
            if !account.is_empty() {
                *target.accounts.entry(account.to_string()).or_insert(0) += 1;
                let name = t.str(t.account_name(i));
                if !name.is_empty() {
                    account_names.insert(account.to_string(), name.to_string());
                }
            }
            let gateway = js::trim(t.gateway(i));
            if !gateway.is_empty() {
                target.mapped += 1;
                *target.gateways.entry(gateway.to_string()).or_insert(0) += 1;
            }
            let cause = js::trim(t.str(t.text[table::HANGUP][i])).to_uppercase();
            if !cause.is_empty() {
                *target.causes.entry(cause).or_insert(0) += 1;
            }
        }
        let same_hour = if live_cutoff.is_some() {
            " cùng giờ"
        } else {
            ""
        };
        let daily_average = base.total as f64 / n_prev;
        if daily_average >= 100.0 && base.total >= 200 {
            let change = (today.total as f64 / daily_average - 1.0) * 100.0;
            if (today.total as f64 - daily_average).abs() >= 50.0 && change.abs() >= 50.0 {
                items.push(item(if change <= -70.0 { "red" } else { "yellow" },
                    format!("Lưu lượng cuộc gọi {} bất thường", if change > 0.0 { "tăng" } else { "giảm" }),
                    format!("{} → {} cuộc/ngày ({}{}%); ngày {last} so với trung bình {} ngày trước{same_hour}.",
                        to_fixed(daily_average, 0), today.total, sign(change), to_fixed(change, 1), prev_dates.len())));
            }
        }
        let volume_changes = |current: &FxIndexMap<String, u64>,
                              previous: &FxIndexMap<String, u64>| {
            let mut list: Vec<(String, f64, u64, f64)> = previous
                .iter()
                .map(|(key, &count)| {
                    let average = count as f64 / n_prev;
                    let now = current.get(key).copied().unwrap_or(0);
                    (
                        key.clone(),
                        average,
                        now,
                        if average != 0.0 {
                            (now as f64 / average - 1.0) * 100.0
                        } else {
                            0.0
                        },
                    )
                })
                .filter(|x| x.1 >= 50.0 && (x.2 as f64 - x.1).abs() >= 30.0 && x.3.abs() >= 50.0)
                .collect();
            list.sort_by(|a, b| {
                (b.2 as f64 - b.1)
                    .abs()
                    .partial_cmp(&(a.2 as f64 - a.1).abs())
                    .unwrap_or(Ordering::Equal)
            });
            list.truncate(3);
            list
        };
        let account_changes = volume_changes(&today.accounts, &base.accounts);
        if !account_changes.is_empty() {
            let desc = account_changes
                .iter()
                .map(|(key, avg, now, change)| {
                    format!(
                        "{}: {} → {now} cuộc/ngày ({}{}%)",
                        account_names
                            .get(key)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(key),
                        to_fixed(*avg, 0),
                        sign(*change),
                        to_fixed(*change, 0)
                    )
                })
                .collect::<Vec<_>>()
                .join("; ");
            items.push(item(
                "yellow",
                "Lưu lượng theo tài khoản biến động bất thường",
                format!(
                    "{desc} · so với {} ngày trước{same_hour}.",
                    prev_dates.len()
                ),
            ));
        }
        if today.total > 0
            && base.total > 0
            && today.mapped as f64 / today.total as f64 >= 0.8
            && base.mapped as f64 / base.total as f64 >= 0.8
        {
            let gateway_changes = volume_changes(&today.gateways, &base.gateways);
            if !gateway_changes.is_empty() {
                let desc = gateway_changes
                    .iter()
                    .map(|(key, avg, now, change)| {
                        format!(
                            "{key}: {} → {now} cuộc/ngày ({}{}%)",
                            to_fixed(*avg, 0),
                            sign(*change),
                            to_fixed(*change, 0)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                items.push(item(
                    "yellow",
                    "Lưu lượng theo Gateway biến động bất thường",
                    format!(
                        "{desc} · so với {} ngày trước{same_hour}.",
                        prev_dates.len()
                    ),
                ));
            }
        }
        if today.total >= 100 && base.total >= 300 {
            let (fail_now, fail_base) = (
                100.0 * today.fail as f64 / today.total as f64,
                100.0 * base.fail as f64 / base.total as f64,
            );
            let delta = fail_now - fail_base;
            if delta >= 5.0 {
                items.push(item(if delta >= 10.0 { "red" } else { "yellow" }, "Tỷ lệ Fail tăng bất thường",
                    format!("{}% → {}% (+{} điểm %); {}/{} cuộc ngày {last}, so với {} cuộc của {} ngày trước.",
                        to_fixed(fail_base, 1), to_fixed(fail_now, 1), to_fixed(delta, 1), today.fail, today.total, base.total, prev_dates.len())));
            }
            let mut causes: Vec<&String> = today.causes.keys().collect();
            for c in base.causes.keys() {
                if !today.causes.contains_key(c) {
                    causes.push(c);
                }
            }
            let mut changed: Vec<(&String, u64, f64, f64, f64)> = causes
                .into_iter()
                .filter_map(|cause| {
                    let count = today.causes.get(cause).copied().unwrap_or(0);
                    let old = base.causes.get(cause).copied().unwrap_or(0);
                    let old_rate = 100.0 * old as f64 / base.total as f64;
                    let now_rate = 100.0 * count as f64 / today.total as f64;
                    let delta = now_rate - old_rate;
                    if delta.abs() < 3.0
                        || (count as f64).max(old as f64 * today.total as f64 / base.total as f64)
                            < 20.0
                    {
                        return None;
                    }
                    Some((cause, count, old_rate, now_rate, delta))
                })
                .collect();
            changed.sort_by(|a, b| b.4.abs().partial_cmp(&a.4.abs()).unwrap_or(Ordering::Equal));
            for (cause, count, old_rate, now_rate, delta) in changed {
                items.push(item("yellow", format!("Hangup cause {cause} {} bất thường", if delta > 0.0 { "tăng" } else { "giảm" }),
                    format!("Tỷ trọng trên tổng cuộc {}% → {}% ({}{} điểm %); {count}/{} cuộc ngày {last}, so với {} ngày trước.",
                        to_fixed(old_rate, 1), to_fixed(now_rate, 1), sign(delta), to_fixed(delta, 1), today.total, prev_dates.len())));
            }
        }
        if today.connected >= 30 && base.connected >= 100 {
            let (acd_now, acd_base) = (
                today.billsec / today.connected as f64,
                base.billsec / base.connected as f64,
            );
            let change = if acd_base != 0.0 {
                (acd_now / acd_base - 1.0) * 100.0
            } else {
                0.0
            };
            if (acd_now - acd_base).abs() >= 20.0 && change.abs() >= 25.0 {
                items.push(item(if change <= -50.0 { "red" } else { "yellow" },
                    format!("Thời lượng cuộc nghe máy {} bất thường", if change > 0.0 { "tăng" } else { "giảm" }),
                    format!("Trung bình {}s → {}s/cuộc ({}{}%); {} cuộc nghe máy ngày {last}, so với {} cuộc của {} ngày trước.",
                        to_fixed(acd_base, 0), to_fixed(acd_now, 0), sign(change), to_fixed(change, 1), today.connected, base.connected, prev_dates.len())));
            }
        }
        if today.connected >= 100 && base.connected >= 300 {
            let (rate_now, rate_base) = (
                100.0 * today.short as f64 / today.connected as f64,
                100.0 * base.short as f64 / base.connected as f64,
            );
            let delta = rate_now - rate_base;
            if today.short >= 10
                && delta >= 5.0
                && (rate_base == 0.0 || rate_now >= rate_base * 1.5)
            {
                items.push(item(if delta >= 10.0 { "red" } else { "yellow" }, "Cuộc kết nối dưới 10 giây tăng bất thường",
                    format!("{}% → {}% (+{} điểm %); {}/{} cuộc nghe máy ngày {last}, so với {} ngày trước.",
                        to_fixed(rate_base, 1), to_fixed(rate_now, 1), to_fixed(delta, 1), today.short, today.connected, prev_dates.len())));
            }
        }
    }
    items.push(item(
        if overall_rate < 0.25 {
            "red"
        } else if overall_rate < 0.35 {
            "yellow"
        } else {
            "green"
        },
        "Tỷ lệ nghe máy tổng",
        format!(
            "Tỷ lệ nghe máy: {}% ({connected}/{total})",
            to_fixed(100.0 * overall_rate, 2)
        ),
    ));
    items.push(if invalid_ratio > 0.05 {
        item(
            if invalid_ratio > 0.12 {
                "red"
            } else {
                "yellow"
            },
            "Dữ liệu có dấu hiệu kém",
            format!(
                "Tỷ lệ số đích không hợp lệ: {}%",
                to_fixed(100.0 * invalid_ratio, 2)
            ),
        )
    } else {
        item(
            "green",
            "Chất lượng định dạng số đích",
            format!(
                "Tỷ lệ số không hợp lệ: {}%",
                to_fixed(100.0 * invalid_ratio, 2)
            ),
        )
    });
    items.push(if drops.is_empty() {
        item(
            "green",
            "Biến động đầu số",
            "Không phát hiện đầu số giảm mạnh theo ngưỡng (≥50 cuộc/ngày và giảm ≥10 điểm %).",
        )
    } else {
        let list = drops
            .iter()
            .take(3)
            .map(|(p, diff, n)| {
                format!(
                    "{p} ({} điểm %, n={})",
                    to_fixed(*diff, 1),
                    js::number_string(*n)
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        item(
            "red",
            "Đầu số giảm mạnh so với mức nền",
            format!("Các đầu số nổi bật: {list}"),
        )
    });
    let (fail, no_answer) = (labels::FAIL, labels::NO_ANSWER);
    items.push(if anomalies.is_empty() {
        item(
            "green",
            format!("{fail}/{no_answer} theo giờ"),
            format!(
                "Không phát hiện khung giờ đủ số lượng có tỷ lệ {fail}/{no_answer} tăng bất thường."
            ),
        )
    } else {
        let list = anomalies
            .iter()
            .take(3)
            .map(|(h, tot, rate, _)| format!("{h}h ({}%, n={tot})", to_fixed(100.0 * rate, 1)))
            .collect::<Vec<_>>()
            .join(", ");
        item(
            "yellow",
            format!("{fail}/{no_answer} tăng bất thường theo giờ"),
            format!(
                "Các khung giờ nổi bật: {list}. Ngưỡng: số lượng ≥50 và cao hơn mức nền ≥10 điểm %."
            ),
        )
    });
    json!({ "items": items, "scope": { "mode": "full", "rows": total, "dateMin": dates.first(), "dateMax": last_date } })
}
