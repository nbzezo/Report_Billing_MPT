//! Cuộc gọi đồng thời: = {all, byTelco, ccuByTelco} của buildCube sau slimConcurrency.
//! Không dựng mảng giá trị theo từng mốc cho mọi nhà mạng (hàng triệu mốc): lượt đầu
//! tính tổng/đỉnh, lượt sau chỉ ghi giá trị tại các mốc slimConcurrency giữ lại.

use super::SLIM_CONCURRENCY_POINTS;
use crate::js;
use crate::rules;
use crate::table::{self, Table};
use crate::time;
use rustc_hash::FxHashMap;
use serde_json::{Map, Value, json};

struct Ccu {
    keys: Vec<String>,
    times: Vec<f64>,
    /// (khoá, +1/-1) tại từng mốc, theo thứ tự mốc.
    deltas: Vec<Vec<(u16, i32)>>,
    total_y: Vec<i64>,
    peaks: Vec<i64>,
    peak_at: Vec<Option<f64>>,
    system_peak: i64,
    system_peak_idx: Option<usize>,
    at_system_peak: Vec<i64>,
    erlang: Vec<f64>,
    all_erlang: f64,
    weighted: Vec<f64>,
    calls: usize,
}

fn compute(t: &Table, rows: &[u32], scope: &str) -> Ccu {
    let mut telco_key: FxHashMap<u32, String> = FxHashMap::default();
    let mut items: Vec<(f64, f64, String)> = Vec::new();
    for &r in rows {
        let i = r as usize;
        let keep = if scope == "occupied" {
            t.num_or_zero(table::DURATION, i) > 0.0 || t.billsec(i) > 0.0
        } else {
            t.billsec(i) > 0.0
        };
        if !keep {
            continue;
        }
        let Some(s) = t.ts(table::START, i) else {
            continue;
        };
        let s = s as f64;
        let mut e = super::basic::end_ts(t, i).map_or(f64::NAN, |v| v as f64);
        if !e.is_finite() || e <= s {
            // Không có end dùng được -> suy từ độ dài cuộc gọi.
            let d = {
                let dur = t.num_or_zero(table::DURATION, i);
                if dur != 0.0 { dur } else { t.billsec(i) }
            };
            // JS: if(!(d>0)) — NaN cũng bị bỏ.
            if d.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
                continue;
            }
            e = s + d * 1000.0;
        }
        if e.partial_cmp(&s) != Some(std::cmp::Ordering::Greater) {
            continue;
        }
        let tel = t.telco(i);
        let key = telco_key
            .entry(tel)
            .or_insert_with(|| rules::normalize_telco(t.str(tel)))
            .clone();
        items.push((s, e, key));
    }
    let mut keys: Vec<String> = items
        .iter()
        .map(|x| x.2.clone())
        .collect::<rustc_hash::FxHashSet<_>>()
        .into_iter()
        .collect();
    keys.sort_by(|a, b| js::utf16_cmp(a, b));
    let key_index: FxHashMap<&str, u16> = keys
        .iter()
        .enumerate()
        .map(|(k, s)| (s.as_str(), k as u16))
        .collect();
    let nk = keys.len();
    let (mut erlang, mut all_erlang) = (vec![0.0f64; nk], 0.0f64);
    let mut events: Vec<(f64, u16, i32)> = Vec::with_capacity(items.len() * 2);
    for (s, e, key) in &items {
        let k = key_index[key.as_str()];
        erlang[k as usize] += (e - s) / 1000.0;
        all_erlang += (e - s) / 1000.0;
        events.push((*s, k, 1));
        events.push((*e, k, -1));
    }
    let calls = items.len();
    drop(items);
    events.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut times = Vec::new();
    let mut deltas: Vec<Vec<(u16, i32)>> = Vec::new();
    for (time, k, d) in events {
        if times.last() != Some(&time) {
            times.push(time);
            deltas.push(Vec::new());
        }
        if let Some(last) = deltas.last_mut() {
            last.push((k, d));
        }
    }
    let mut cur = vec![0i64; nk];
    let (mut peaks, mut peak_at) = (vec![0i64; nk], vec![None; nk]);
    let (mut system_peak, mut system_peak_idx, mut at_system_peak) = (0i64, None, vec![0i64; nk]);
    let mut weighted = vec![0.0f64; nk];
    let mut total_y = Vec::with_capacity(times.len());
    for (i, &time) in times.iter().enumerate() {
        for &(k, d) in &deltas[i] {
            cur[k as usize] += i64::from(d);
        }
        let mut tot = 0;
        for k in 0..nk {
            tot += cur[k];
            if cur[k] > peaks[k] {
                peaks[k] = cur[k];
                peak_at[k] = Some(time);
            }
            if let Some(&next) = times.get(i + 1) {
                weighted[k] += cur[k] as f64 * (next - time) / 1000.0;
            }
        }
        total_y.push(tot);
        if tot > system_peak {
            system_peak = tot;
            system_peak_idx = Some(i);
            at_system_peak.clone_from(&cur);
        }
    }
    Ccu {
        keys,
        times,
        deltas,
        total_y,
        peaks,
        peak_at,
        system_peak,
        system_peak_idx,
        at_system_peak,
        erlang,
        all_erlang,
        weighted,
        calls,
    }
}

impl Ccu {
    /// Chỉ số mốc slimConcurrency giữ lại (mọi mốc khi không cần rút gọn).
    fn kept(&self) -> Option<Vec<usize>> {
        let n = self.times.len();
        if n <= SLIM_CONCURRENCY_POINTS {
            return None;
        }
        let step = n.div_ceil(SLIM_CONCURRENCY_POINTS);
        Some(
            (0..n)
                .step_by(step)
                .map(|i| {
                    let mut best = i;
                    for j in i..(i + step).min(n) {
                        if self.total_y[j] > self.total_y[best] {
                            best = j;
                        }
                    }
                    best
                })
                .collect(),
        )
    }
    /// Giá trị từng khoá tại các mốc `idx` (phát lại các thay đổi).
    fn values_at(&self, idx: &[usize]) -> Vec<Vec<i64>> {
        let mut out = vec![Vec::with_capacity(idx.len()); self.keys.len()];
        let mut cur = vec![0i64; self.keys.len()];
        let mut want = idx.iter().peekable();
        for (i, deltas) in self.deltas.iter().enumerate() {
            for &(k, d) in deltas {
                cur[k as usize] += i64::from(d);
            }
            while want.peek() == Some(&&i) {
                for (k, v) in cur.iter().enumerate() {
                    out[k].push(*v);
                }
                want.next();
            }
        }
        out
    }
}

pub fn concurrency(t: &Table, rows: &[u32], scope: &str, filter_span: Option<f64>) -> Value {
    let c = compute(t, rows, scope);
    let n = c.times.len();
    let kept = c.kept();
    let idx: Vec<usize> = kept.clone().unwrap_or_else(|| (0..n).collect());
    let values = c.values_at(&idx);
    let times: Vec<f64> = idx.iter().map(|&i| c.times[i]).collect();
    let x_iso: Vec<String> = times
        .iter()
        .map(|&ms| time::local_iso_date_time(ms))
        .collect();
    let total_y: Vec<i64> = idx.iter().map(|&i| c.total_y[i]).collect();
    let system_peak_at = c.system_peak_idx.map(|i| c.times[i]);
    let observed = if n > 1 {
        (c.times[n - 1] - c.times[0]) / 1000.0
    } else {
        0.0
    };
    let per_key = |f: &dyn Fn(usize) -> Value| -> Value {
        Value::Object(
            c.keys
                .iter()
                .enumerate()
                .map(|(k, s)| (s.clone(), f(k)))
                .collect(),
        )
    };
    // keys.reduce((s,k)=>s+…, 0): bắt đầu từ +0 (sum() của Rust bắt đầu từ -0.0).
    let total_erlang: f64 = c.erlang.iter().fold(0.0, |a, b| a + b);
    let base = |keys: Value,
                series: Value,
                peaks: Value,
                peak_at: Value,
                at_peak: Value,
                erlang: Value,
                total_erlang: f64| {
        let mut o = Map::new();
        o.insert("times".into(), json!(times));
        o.insert("xISO".into(), json!(x_iso));
        o.insert("keys".into(), keys);
        o.insert("series".into(), series);
        o.insert("totalY".into(), json!(total_y));
        o.insert("peaks".into(), peaks);
        o.insert("peakAt".into(), peak_at);
        o.insert("systemPeak".into(), json!(c.system_peak));
        o.insert("systemPeakAt".into(), json!(system_peak_at));
        o.insert("atSystemPeak".into(), at_peak);
        o.insert("erlangSec".into(), erlang);
        o.insert("totalErlangSec".into(), json!(total_erlang));
        o.insert("observedSpanSec".into(), json!(observed));
        o.insert("derivedEnd".into(), json!(0));
        o.insert("calls".into(), json!(c.calls));
        o.insert("scope".into(), json!(scope));
        if kept.is_some() {
            o.insert("fullPoints".into(), json!(n));
        }
        Value::Object(o)
    };
    let by_telco = base(
        json!(c.keys),
        per_key(&|k| json!({ "y": values[k] })),
        per_key(&|k| json!(c.peaks[k])),
        per_key(&|k| json!(c.peak_at[k])),
        per_key(&|k| json!(c.at_system_peak[k])),
        per_key(&|k| json!(c.erlang[k])),
        total_erlang,
    );
    let one = |v: Value| {
        if c.keys.is_empty() {
            json!({})
        } else {
            json!({ "Tất cả": v })
        }
    };
    let all = base(
        if c.keys.is_empty() {
            json!([])
        } else {
            json!(["Tất cả"])
        },
        one(json!({ "y": total_y })),
        one(json!(c.system_peak)),
        one(json!(system_peak_at)),
        one(json!(c.system_peak)),
        one(json!(c.all_erlang)),
        c.all_erlang,
    );

    // = computeCcuByTelco(rows, {scope, filterSpanSec, byTelco})
    let mut stats: Vec<(i64, f64, Value)> = c.keys.iter().enumerate().map(|(k, tel)| {
        let load = if total_erlang != 0.0 { c.erlang[k] * 100.0 / total_erlang } else { 0.0 };
        let span = filter_span.filter(|s| *s != 0.0 && !s.is_nan());
        (c.peaks[k], load, json!({
            "telco": tel, "peak": c.peaks[k], "peakAtISO": c.peak_at[k].map(time::local_iso_date_time),
            "avgFilter": span.map(|s| c.weighted[k] / s),
            "avgObserved": if observed != 0.0 { c.weighted[k] / observed } else { 0.0 },
            "atSystemPeak": c.at_system_peak[k],
            "atSystemPeakPct": if c.system_peak != 0 { c.at_system_peak[k] as f64 * 100.0 / c.system_peak as f64 } else { 0.0 },
            "loadPct": load, "erlangSec": c.erlang[k] }))
    }).collect();
    stats.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then(b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
    });
    let ccu_by_telco = json!({
        "stats": stats.into_iter().map(|(_, _, v)| v).collect::<Vec<_>>(),
        "meta": { "systemPeak": c.system_peak, "systemPeakAtISO": system_peak_at.map(time::local_iso_date_time),
            "filterSpanSec": filter_span, "observedSpanSec": observed, "derivedEnd": 0, "calls": c.calls }
    });
    json!({ "all": all, "byTelco": by_telco, "ccuByTelco": ccu_by_telco })
}
