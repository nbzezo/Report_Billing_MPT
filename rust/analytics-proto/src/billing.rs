//! Cước phí: billingRows, computeBilling, computeBillingForecast của dashboard-core.js.

use crate::js::{self, fixed, fixed2, to_number, truthy};
use crate::table::{self, Table};
use crate::time;
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;

type FxIndexMap<K, V> = IndexMap<K, V, FxBuildHasher>;
type Cfg = Map<String, Value>;

fn block(cfg: &Cfg, key: &str, fallback: f64) -> f64 {
    let v = if truthy(cfg.get(key)) {
        to_number(cfg.get(key)).floor()
    } else {
        fallback
    };
    if v.is_nan() { f64::NAN } else { v.max(1.0) }
}
/// = billedSecondsOf(billsec, firstBlock, nextBlock, chargeZero)
fn billed_seconds(billsec: f64, fb: f64, nb: f64, charge_zero: bool) -> f64 {
    let b = billsec.floor().max(0.0);
    if b <= 0.0 {
        return if charge_zero { fb } else { 0.0 };
    }
    if b <= fb {
        return fb;
    }
    fb + ((b - fb) / nb).ceil() * nb
}
/// = roundMoney(v, step)
pub fn round_money(v: f64, step: Option<&Value>) -> f64 {
    let s = {
        let s = to_number(step);
        if s.is_nan() { 0.0 } else { s }
    };
    let n = if v.is_nan() { 0.0 } else { v };
    if s <= 0.0 { n } else { js::round(n / s) * s }
}
/// Number(r.billsec) || 0
fn billsec_js(t: &Table, i: usize) -> f64 {
    t.billsec(i)
}

/// = billingRows(rows, cfg)
pub fn rows(t: &Table, cfg: &Cfg) -> Vec<u32> {
    let parse = |d: &str, c: &str, sec: &str| {
        time::parse_loose(&format!(
            "{}T{}:{sec}",
            js::to_js_string(cfg.get(d)),
            js::to_js_string(cfg.get(c))
        ))
        .map(time::local_to_epoch_ms)
    };
    let range = parse("startDate", "startTime", "00").zip(parse("endDate", "endTime", "59"));
    let account = truthy(cfg.get("account")).then(|| js::to_js_string(cfg.get("account")));
    let telco = truthy(cfg.get("telco")).then(|| js::to_js_string(cfg.get("telco")));
    (0..t.len())
        .filter(|&i| {
            if let Some((s, e)) = range {
                match t.ts(table::START, i) {
                    Some(ts) if ts >= s && ts <= e => {}
                    _ => return false,
                }
            }
            if account.as_deref().is_some_and(|a| t.str(t.account(i)) != a) {
                return false;
            }
            if telco.as_deref().is_some_and(|x| t.str(t.telco(i)) != x) {
                return false;
            }
            true
        })
        .map(|i| i as u32)
        .collect()
}

#[derive(Default, Clone, Copy)]
struct Sum {
    calls: u64,
    billed_calls: u64,
    raw: f64,
    billed: f64,
}

pub struct BillingValue {
    periods: FxIndexMap<String, Sum>,
    /// Khoá = chỉ số chuỗi trong bảng (mỗi chuỗi một chỉ số nên nhóm y như theo chuỗi).
    accounts: FxIndexMap<u32, Sum>,
    telcos: FxIndexMap<u32, Sum>,
    /// Khoá = chỉ số trong rules::PREFIXES (đầu số gọi ra).
    prefixes: FxIndexMap<u8, Sum>,
    totals: Sum,
    /// (dòng, giây tính cước) của từng cuộc được tính cước.
    pub detail: Vec<(u32, f64)>,
    rate: f64,
    round_step: Option<Value>,
    pub row_count: usize,
    pub forecast: Value,
}

fn period_key(t: &Table, i: usize, group_by: &str) -> String {
    let s = t.start_str(i);
    match group_by {
        "hour" => {
            let p: String = s.chars().take(13).collect();
            format!("{}h", p.replacen(' ', "T", 1).replacen('T', " ", 1))
        }
        "month" => s.chars().take(7).collect(),
        // slice(0,10) của start_stamp (không dùng r.date: rỗng thì r.date = 'Unknown').
        _ => s.chars().take(10).collect(),
    }
}

/// = computeBilling(rows, cfg)
pub fn compute(t: &Table, rows: &[u32], cfg: &Cfg) -> BillingValue {
    let only_connected = truthy(cfg.get("onlyConnected"));
    let (fb, nb) = (block(cfg, "firstBlock", 6.0), block(cfg, "nextBlock", 1.0));
    let group_by = js::to_js_string(cfg.get("groupBy"));
    let mut v = BillingValue {
        periods: Default::default(),
        accounts: Default::default(),
        telcos: Default::default(),
        prefixes: Default::default(),
        totals: Sum::default(),
        detail: Vec::new(),
        rate: to_number(cfg.get("rate")),
        round_step: cfg.get("roundStep").cloned(),
        row_count: rows.len(),
        forecast: Value::Null,
    };
    // Khoá kỳ theo (ngày, giờ) của mốc đúng khuôn -> vị trí trong `periods`; mốc lạ tính chuỗi.
    let mut period_of: FxHashMap<(u16, u8), usize> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        let raw = billsec_js(t, i).floor().max(0.0);
        let slot = match t.start_naive(i) {
            Some(v) => (
                t.day[i],
                if group_by == "hour" {
                    (v.rem_euclid(86_400) / 3600) as u8
                } else {
                    255
                },
            ),
            None => (u16::MAX, 0),
        };
        let period = match period_of.get(&slot) {
            Some(&p) if slot.0 != u16::MAX => p,
            _ => {
                let e = v.periods.entry(period_key(t, i, &group_by));
                let p = e.index();
                e.or_default();
                if slot.0 != u16::MAX {
                    period_of.insert(slot, p);
                }
                p
            }
        };
        let (acc, tel) = (t.account_or(i, t.unknown), t.telco(i));
        let sums: [&mut Sum; 4] = [
            &mut v.periods[period],
            v.accounts.entry(acc).or_default(),
            v.telcos.entry(tel).or_default(),
            v.prefixes.entry(t.prefix[i]).or_default(),
        ];
        if only_connected && raw <= 0.0 {
            v.totals.calls += 1;
            for s in sums {
                s.calls += 1;
            }
            continue;
        }
        let billed = billed_seconds(raw, fb, nb, !only_connected);
        for s in sums.into_iter().chain([&mut v.totals]) {
            s.calls += 1;
            if billed > 0.0 {
                s.billed_calls += 1;
            }
            s.raw += raw;
            s.billed += billed;
        }
        v.detail.push((r, billed));
    }
    v
}

impl BillingValue {
    fn finish(&self, key: Option<&str>, s: &Sum) -> Value {
        let mut o = Map::new();
        if let Some(k) = key {
            o.insert("key".into(), json!(k));
        }
        o.insert("calls".into(), json!(s.calls));
        o.insert("billedCalls".into(), json!(s.billed_calls));
        o.insert("rawSec".into(), json!(s.raw));
        o.insert("billedSec".into(), json!(s.billed));
        o.insert("diffSec".into(), json!(s.billed - s.raw));
        o.insert("minutes".into(), json!(fixed2(s.billed / 60.0)));
        o.insert(
            "cost".into(),
            json!(round_money(
                s.billed / 60.0 * self.rate,
                self.round_step.as_ref()
            )),
        );
        Value::Object(o)
    }
    fn sorted<'a>(&self, m: impl Iterator<Item = (&'a str, &'a Sum)>, by_cost: bool) -> Value {
        let mut list: Vec<(&str, &Sum)> = m.collect();
        if by_cost {
            list.sort_by(|a, b| {
                b.1.billed
                    .partial_cmp(&a.1.billed)
                    .unwrap_or(Ordering::Equal)
            });
        } else {
            list.sort_by(|a, b| js::locale_cmp(a.0, b.0));
        }
        Value::Array(
            list.into_iter()
                .map(|(k, s)| self.finish(Some(k), s))
                .collect(),
        )
    }
    pub fn detail_json(&self, t: &Table, d: (u32, f64)) -> Value {
        let (r, billed) = d;
        let i = r as usize;
        let text = |col: usize| match t.text[col][i] {
            table::NONE => Value::Null,
            id => json!(t.str(id)),
        };
        json!({ "start_stamp": t.stamp_str(table::START, i), "account_id": t.str(t.account(i)), "caller_id_number": text(table::CALLER),
            "destination_number": text(table::DEST), "telco": t.str(t.telco(i)), "hangup_cause": text(table::HANGUP),
            "connType": t.conn[i].name(), "duration": t.real_opt(table::DURATION, i), "billsec": billsec_js(t, i).floor().max(0.0),
            "billed_sec": billed, "billed_min": fixed(billed / 60.0, 4),
            "cost": round_money(billed / 60.0 * self.rate, self.round_step.as_ref()) })
    }
    /// Báo cáo computeBilling; `with_detail` = kèm mảng detail.
    pub fn to_json(&self, t: &Table, with_detail: bool) -> Value {
        let mut o = Map::new();
        o.insert(
            "periods".into(),
            self.sorted(self.periods.iter().map(|(k, s)| (k.as_str(), s)), false),
        );
        o.insert(
            "accounts".into(),
            self.sorted(self.accounts.iter().map(|(k, s)| (t.str(*k), s)), true),
        );
        o.insert(
            "telcos".into(),
            self.sorted(self.telcos.iter().map(|(k, s)| (t.str(*k), s)), true),
        );
        o.insert(
            "prefixes".into(),
            self.sorted(
                self.prefixes
                    .iter()
                    .map(|(k, s)| (crate::rules::PREFIXES[*k as usize], s)),
                true,
            ),
        );
        o.insert("totals".into(), self.finish(None, &self.totals));
        if with_detail {
            o.insert(
                "detail".into(),
                Value::Array(
                    self.detail
                        .iter()
                        .map(|&d| self.detail_json(t, d))
                        .collect(),
                ),
            );
        }
        Value::Object(o)
    }
}

fn quantile(sorted: &[f64], q: f64) -> f64 {
    let n = sorted.len();
    if n == 0 {
        return 0.0;
    }
    if n == 1 {
        return sorted[0];
    }
    let pos = (n - 1) as f64 * q;
    let (lo, hi) = (pos.floor() as usize, pos.ceil() as usize);
    sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo as f64)
}
fn stats(vals: &[f64]) -> (f64, f64, f64, usize) {
    let mut sorted = vals.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let mean = if sorted.is_empty() {
        0.0
    } else {
        sorted.iter().fold(0.0, |a, b| a + b) / sorted.len() as f64
    };
    (
        mean,
        quantile(&sorted, 0.2),
        quantile(&sorted, 0.8),
        sorted.len(),
    )
}

/// = computeBillingForecast(rows, cfg) trên TOÀN BỘ dòng của dataset.
pub fn forecast(t: &Table, cfg: &Cfg) -> Value {
    let day_num =
        |d: &str| time::parse_loose(&format!("{d} 00:00:00")).map(|v| v.div_euclid(86_400));
    let add_days = |d: &str, n: i64| {
        day_num(d).map_or_else(|| "NaN-NaN-NaN".to_string(), |x| time::date_string(x + n))
    };
    let end_date = if truthy(cfg.get("endDate")) {
        js::to_js_string(cfg.get("endDate"))
    } else {
        String::new()
    };
    let is_month = |s: &str| {
        s.len() >= 7
            && s.as_bytes()[..4].iter().all(u8::is_ascii_digit)
            && s.as_bytes()[4] == b'-'
            && s.as_bytes()[5..7].iter().all(u8::is_ascii_digit)
    };
    let mut month = if is_month(&end_date) {
        end_date[..7].to_string()
    } else {
        String::new()
    };
    if month.is_empty() {
        let mut max = String::new();
        for i in 0..t.len() {
            let d: String = t.start_str(i).chars().take(10).collect();
            if js::utf16_cmp(&d, &max).is_gt() {
                max = d;
            }
        }
        month = max.chars().take(7).collect();
    }
    if !(month.len() == 7 && is_month(&month)) {
        return json!({ "status": "no-data", "month": "" });
    }
    let (yy, mm): (i64, i64) = (
        month[..4].parse().unwrap_or(0),
        month[5..7].parse().unwrap_or(0),
    );
    let days_in_month = time::days_in_month(yy, if mm == 0 { 12 } else { mm });
    let month_start = format!("{month}-01");
    let month_end = format!("{month}-{days_in_month:02}");
    let window_start = add_days(&month_start, -30);
    let charge_zero = !truthy(cfg.get("onlyConnected"));
    let (fb, nb) = (block(cfg, "firstBlock", 6.0), block(cfg, "nextBlock", 1.0));
    let account = truthy(cfg.get("account")).then(|| js::to_js_string(cfg.get("account")));
    let telco = truthy(cfg.get("telco")).then(|| js::to_js_string(cfg.get("telco")));
    // Tính theo từng ngày (vài chục giá trị) thay vì dựng chuỗi cho từng dòng.
    let mut day_name: Vec<Option<String>> = vec![None; t.days.len()];
    let mut covered: FxHashSet<String> = FxHashSet::default();
    let mut covered_order: Vec<String> = Vec::new();
    let mut day_sec: FxIndexMap<String, f64> = FxIndexMap::default();
    let mut hour_sec: FxHashMap<String, [f64; 24]> = FxHashMap::default();
    let (mut last_naive, mut last_odd): (Option<i64>, String) = (None, String::new());
    for i in 0..t.len() {
        let d = day_name[t.day[i] as usize]
            .get_or_insert_with(|| t.start_str(i).chars().take(10).collect())
            .clone();
        if js::utf16_cmp(&d, &window_start).is_lt() || js::utf16_cmp(&d, &month_end).is_gt() {
            continue;
        }
        if !covered.contains(&d) {
            covered.insert(d.clone());
            covered_order.push(d.clone());
        }
        let naive = t.start_naive(i);
        if js::utf16_cmp(&d, &month_start).is_ge() {
            match naive {
                Some(v) => last_naive = Some(last_naive.map_or(v, |m| m.max(v))),
                None => {
                    let s = t.start_str(i);
                    if js::utf16_cmp(&s, &last_odd).is_gt() {
                        last_odd = s;
                    }
                }
            }
        }
        if account.as_deref().is_some_and(|a| t.str(t.account(i)) != a) {
            continue;
        }
        if telco.as_deref().is_some_and(|x| t.str(t.telco(i)) != x) {
            continue;
        }
        let billed = billed_seconds(billsec_js(t, i), fb, nb, charge_zero);
        if billed == 0.0 || billed.is_nan() {
            continue;
        }
        *day_sec.entry(d.clone()).or_insert(0.0) += billed;
        let hr = match naive {
            Some(v) => Some(v.rem_euclid(86_400) / 3600),
            None => {
                crate::cube::parse_int(&t.start_str(i).chars().skip(11).take(2).collect::<String>())
            }
        };
        let h = hour_sec.entry(d).or_insert([0.0; 24]);
        if let Some(hr) = hr.filter(|h| (0..24).contains(h)) {
            h[hr as usize] += billed;
        }
    }
    let last_stamp = match last_naive.map(time::stamp_string) {
        Some(a) if js::utf16_cmp(&last_odd, &a).is_le() => a,
        _ => last_odd,
    };
    if last_stamp.is_empty() {
        return json!({ "status": "no-data", "month": month, "daysInMonth": days_in_month });
    }
    let last_date: String = last_stamp.chars().take(10).collect();
    let last_hour =
        crate::cube::parse_int(&last_stamp.chars().skip(11).take(2).collect::<String>())
            .unwrap_or(0);
    let partial = last_hour < 23;
    let mut first_covered = String::new();
    for d in &covered_order {
        if js::utf16_cmp(d, &month_start).is_ge()
            && (first_covered.is_empty() || js::utf16_cmp(d, &first_covered).is_lt())
        {
            first_covered.clone_from(d);
        }
    }
    let missing_month_start = js::utf16_cmp(&first_covered, &month_start).is_gt();
    let hist_end = if partial {
        add_days(&last_date, -1)
    } else {
        last_date.clone()
    };
    let hist_start = add_days(&hist_end, -27);
    let recent_start = add_days(&hist_end, -6);
    let weekday = |d: &str| day_num(d).map(time::weekday);
    let mut history: Vec<(String, Option<i64>, f64)> = Vec::new();
    if let (Some(a), Some(b)) = (day_num(&hist_start), day_num(&hist_end)) {
        for x in a..=b {
            let d = time::date_string(x);
            if covered.contains(&d) {
                let sec = day_sec.get(&d).copied().unwrap_or(0.0);
                history.push((d, Some(time::weekday(x)), sec));
            }
        }
    }
    type Hist = (String, Option<i64>, f64);
    let samples = |wd: Option<i64>| -> (Vec<&Hist>, bool) {
        let same: Vec<_> = history.iter().filter(|h| h.1 == wd).collect();
        if same.len() >= 2 {
            (same, false)
        } else {
            (
                history
                    .iter()
                    .filter(|h| js::utf16_cmp(&h.0, &recent_start).is_ge())
                    .collect(),
                true,
            )
        }
    };
    let mut actual = 0.0;
    for (d, v) in &day_sec {
        if js::utf16_cmp(d, &month_start).is_ge() && js::utf16_cmp(d, &last_date).is_le() {
            actual += v;
        }
    }
    let stats_json = |(mid, low, high, n): (f64, f64, f64, usize), o: &mut Map<String, Value>| {
        o.insert("mid".into(), json!(mid));
        o.insert("low".into(), json!(low));
        o.insert("high".into(), json!(high));
        o.insert("n".into(), json!(n));
    };
    let mut remainder: Option<(f64, f64, f64)> = None;
    let remainder_json = if partial {
        let wd = weekday(&last_date);
        let (list, fallback) = samples(wd);
        let vals: Vec<f64> = list
            .iter()
            .map(|h| {
                hour_sec.get(&h.0).map_or(0.0, |arr| {
                    arr[(last_hour + 1) as usize..]
                        .iter()
                        .fold(0.0, |a, b| a + b)
                })
            })
            .collect();
        let st = stats(&vals);
        remainder = Some((st.0, st.1, st.2));
        let mut o = Map::new();
        o.insert("date".into(), json!(last_date));
        o.insert("weekday".into(), json!(wd));
        o.insert("fromHour".into(), json!(last_hour + 1));
        o.insert("fallback".into(), json!(fallback));
        stats_json(st, &mut o);
        Value::Object(o)
    } else {
        Value::Null
    };
    let mut days: Vec<(f64, f64, f64, Value)> = Vec::new();
    if let (Some(a), Some(b)) = (day_num(&last_date), day_num(&month_end)) {
        for x in a + 1..=b {
            let d = time::date_string(x);
            let wd = Some(time::weekday(x));
            let (list, fallback) = samples(wd);
            let st = stats(&list.iter().map(|h| h.2).collect::<Vec<_>>());
            let mut o = Map::new();
            o.insert("date".into(), json!(d));
            o.insert("weekday".into(), json!(wd));
            o.insert("fallback".into(), json!(fallback));
            stats_json(st, &mut o);
            days.push((st.0, st.1, st.2, Value::Object(o)));
        }
    }
    let sum_of = |k: usize| {
        let part = days.iter().fold(0.0, |a, x| a + [x.0, x.1, x.2][k]);
        part + remainder.map_or(0.0, |r| [r.0, r.1, r.2][k])
    };
    let secs = [actual + sum_of(0), actual + sum_of(1), actual + sum_of(2)];
    let rate = to_number(cfg.get("rate"));
    let money = |sec: f64| round_money(sec / 60.0 * rate, cfg.get("roundStep"));
    json!({
        "status": if history.is_empty() { "no-history" } else { "ok" }, "month": month, "daysInMonth": days_in_month,
        "monthStart": month_start, "monthEnd": month_end, "lastStamp": last_stamp, "lastDate": last_date, "lastHour": last_hour,
        "partialLastDay": partial, "firstCovered": first_covered, "missingMonthStart": missing_month_start,
        "historyDays": history.len(), "histStart": hist_start, "histEnd": hist_end, "remainingDays": days.len(),
        "complete": days.is_empty() && !partial, "actualSec": actual, "actualCost": money(actual), "remainder": remainder_json,
        "days": days.into_iter().map(|d| d.3).collect::<Vec<_>>(),
        "forecastSec": { "mid": secs[0], "low": secs[1], "high": secs[2] },
        "forecastCost": { "mid": money(secs[0]), "low": money(secs[1]), "high": money(secs[2]) }
    })
}

/// Kết quả lệnh `billing` (giữ cache theo cfg như billingOf).
pub fn billing_of(t: &Table, cfg: &Cfg) -> BillingValue {
    let rows = rows(t, cfg);
    let mut v = compute(t, &rows, cfg);
    v.forecast = forecast(t, cfg);
    v
}
