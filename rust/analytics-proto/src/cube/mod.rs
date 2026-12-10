//! = buildCube + slimCubeForTransfer của dashboard-core.js.

pub mod alerts;
pub mod attempt;
pub mod basic;
pub mod ccu;
pub mod dist;
pub mod duration;
pub mod gateway;
pub mod report;
pub mod retry;

use crate::js;
use crate::rules::Conn;
use crate::table::{self, NONE, RowFilter, Table};
use indexmap::IndexMap;
use rustc_hash::{FxBuildHasher, FxHashMap};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;

pub const SLIM_TOP_KEEP: usize = 500;
pub const SLIM_TOP_DEST_MIN_CALLS: u64 = 5;
pub const SLIM_CONCURRENCY_POINTS: usize = 1800;
/// Khoá giả cho chuỗi không có trong bảng chuỗi: 'unknown' (computeAgentPerf).
pub const UNKNOWN_LOWER: u32 = u32::MAX - 1;

pub fn key_str(t: &Table, id: u32) -> &str {
    if id == UNKNOWN_LOWER {
        "unknown"
    } else {
        t.str(id)
    }
}

/// Duyệt map theo thứ tự Object.values của một object JS có khoá = chuỗi của id.
pub fn object_values<'a, V>(
    t: &'a Table,
    map: &'a IndexMap<u32, V, FxBuildHasher>,
) -> impl Iterator<Item = (u32, &'a V)> + 'a {
    js::object_order(map.keys().map(|&k| (k, key_str(t, k))))
        .into_iter()
        .map(move |k| (k, &map[&k]))
}

/// Đếm theo phân loại cuộc gọi (emptyConnCounts).
#[derive(Default, Clone, Copy)]
pub struct Counts([u64; 7]);
impl Counts {
    pub fn add(&mut self, c: Conn) {
        self.0[c as usize] += 1;
    }
    pub fn get(&self, c: Conn) -> u64 {
        self.0[c as usize]
    }
    pub fn total(&self) -> u64 {
        self.0.iter().sum()
    }
    pub fn json(&self) -> Value {
        Value::Object(
            Conn::ALL
                .iter()
                .map(|&k| (k.name().to_string(), json!(self.get(k))))
                .collect(),
        )
    }
}

/// Tập chỉ số chuỗi dạng bitset.
pub struct IdSet {
    bits: Vec<u64>,
    pub len: u64,
}
impl IdSet {
    pub fn new(n: usize) -> Self {
        IdSet {
            bits: vec![0; n.div_ceil(64)],
            len: 0,
        }
    }
    pub fn insert(&mut self, id: u32) -> bool {
        let (w, b) = (id as usize / 64, 1u64 << (id % 64));
        if w >= self.bits.len() {
            self.bits.resize(w + 1, 0);
        }
        let new = self.bits[w] & b == 0;
        if new {
            self.bits[w] |= b;
            self.len += 1;
        }
        new
    }
}

/// = parseInt(s, 10)
pub fn parse_int(s: &str) -> Option<i64> {
    let s = js::trim(s);
    let (neg, rest) = match s.as_bytes().first() {
        Some(b'-') => (true, &s[1..]),
        Some(b'+') => (false, &s[1..]),
        _ => (false, s),
    };
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    let v: i64 = digits.parse().ok()?;
    Some(if neg { -v } else { v })
}

/// = __stableTopIdx(arr, key, n, keep): chỉ số n phần tử có key lớn nhất, bằng nhau
/// thì phần tử trước đứng trước; đã xếp theo key giảm dần.
pub fn stable_top_idx(keys: &[f64], keep: Option<&[bool]>, n: usize) -> Vec<usize> {
    let kept = |i: usize| keep.is_none_or(|k| k[i]);
    let mut vals: Vec<f64> = (0..keys.len())
        .filter(|&i| kept(i))
        .map(|i| keys[i])
        .collect();
    if vals.is_empty() || n == 0 {
        return Vec::new();
    }
    vals.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let t = vals[vals.len().saturating_sub(n)];
    let (mut above, mut at) = (Vec::new(), Vec::new());
    for i in (0..keys.len()).filter(|&i| kept(i)) {
        if keys[i] > t {
            above.push(i);
        } else if keys[i] == t {
            at.push(i);
        }
    }
    let room = n.saturating_sub(above.len());
    above.extend(at.into_iter().take(room));
    above.sort_by(|&a, &b| {
        keys[b]
            .partial_cmp(&keys[a])
            .unwrap_or(Ordering::Equal)
            .then(a.cmp(&b))
    });
    above.truncate(n);
    above
}

/// = __stampCompare(start_stamp a, start_stamp b) của hai dòng.
pub fn stamp_cmp(t: &Table, a: usize, b: usize) -> Ordering {
    match (t.start_naive(a), t.start_naive(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        _ => {
            let (x, y) = (t.start_str(a), t.start_str(b));
            if x == y {
                Ordering::Equal
            } else {
                js::locale_cmp(&x, &y)
            }
        }
    }
}

pub struct Callback {
    pub dn: u32,
    pub tot: u64,
    pub con: u64,
    pub first: Option<u64>,
}
/// = computeCallbackStats(rows)
pub fn callback_stats(t: &Table, rows: &[u32]) -> Vec<Callback> {
    let mut map: IndexMap<u32, Callback, FxBuildHasher> = IndexMap::default();
    let stamp_cmp = |a: usize, b: usize| stamp_cmp(t, a, b);
    let mut first: FxHashMap<u32, usize> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        let dn = t.text[table::DEST][i];
        if dn == NONE || t.str(dn).is_empty() {
            continue;
        }
        let e = map.entry(dn).or_insert(Callback {
            dn,
            tot: 0,
            con: 0,
            first: None,
        });
        e.tot += 1;
        if t.billsec(i) > 0.0 {
            e.con += 1;
            match first.get(&dn) {
                Some(&cur) if stamp_cmp(i, cur) != Ordering::Less => {}
                _ => {
                    first.insert(dn, i);
                }
            }
        }
    }
    let mut before: FxHashMap<u32, u64> = FxHashMap::default();
    for &r in rows {
        let i = r as usize;
        let dn = t.text[table::DEST][i];
        let Some(&fc) = first.get(&dn) else { continue };
        let c = stamp_cmp(i, fc);
        if c == Ordering::Less || (c == Ordering::Equal && i < fc) {
            *before.entry(dn).or_insert(0) += 1;
        }
    }
    let order = js::object_order(map.keys().map(|&k| (k, t.str(k))));
    order
        .into_iter()
        .filter_map(|k| map.swap_remove(&k))
        .map(|mut c| {
            if first.contains_key(&c.dn) {
                c.first = Some(before.get(&c.dn).copied().unwrap_or(0) + 1);
            }
            c
        })
        .collect()
}
fn callback_json(t: &Table, c: &Callback) -> Value {
    json!({ "dn": t.str(c.dn), "tot": c.tot, "con": c.con, "firstConnectAttempt": c.first, "seen": 0 })
}
/// = slimCallbackStats(stats)
pub fn slim_callback_stats(t: &Table, stats: Option<&[Callback]>) -> Value {
    let Some(stats) = stats else {
        return json!({ "slim": true, "total": 0, "top": [], "firstAttemptHist": [] });
    };
    let mut hist: IndexMap<u64, u64, FxBuildHasher> = IndexMap::default();
    for s in stats {
        if let Some(f) = s.first {
            *hist.entry(f).or_insert(0) += 1;
        }
    }
    let mut hist: Vec<(u64, u64)> = hist.into_iter().collect();
    hist.sort_by_key(|h| h.0);
    let tots: Vec<f64> = stats.iter().map(|s| s.tot as f64).collect();
    json!({ "slim": true, "total": stats.len(),
        "top": stable_top_idx(&tots, None, SLIM_TOP_KEEP).into_iter().map(|i| callback_json(t, &stats[i])).collect::<Vec<_>>(),
        "firstAttemptHist": hist.into_iter().map(|(a, b)| json!([a, b])).collect::<Vec<_>>() })
}

/// = filterWindowSec(params)
pub fn filter_window_sec(p: &Map<String, Value>) -> Option<f64> {
    if !js::truthy(p.get("startDate")) || !js::truthy(p.get("endDate")) {
        return None;
    }
    let day = |k: &str| {
        crate::time::parse_loose(&format!("{} 00:00:00", js::to_js_string(p.get(k))))
            .map(|v| v.div_euclid(86_400))
    };
    let clock = |k: &str, fallback: &str| {
        let s = if js::truthy(p.get(k)) {
            js::to_js_string(p.get(k))
        } else {
            fallback.to_string()
        };
        let b = s.as_bytes();
        if b.len() != 5 || b[2] != b':' || !b[..2].iter().chain(&b[3..]).all(u8::is_ascii_digit) {
            return None;
        }
        let (h, m) = (
            i64::from((b[0] - b'0') * 10 + b[1] - b'0'),
            i64::from((b[3] - b'0') * 10 + b[4] - b'0'),
        );
        (h < 24 && m < 60).then_some(h * 3600 + m * 60)
    };
    let (start, end) = (day("startDate")?, day("endDate")?);
    let (sc, ec) = (clock("startTime", "00:00")?, clock("endTime", "23:59")?);
    if end < start {
        return None;
    }
    let days = (end - start + 1) as f64;
    let per_day = if sc <= ec {
        ec - sc + 60
    } else {
        86_400 - sc + ec + 60
    };
    Some(days * per_day as f64)
}

/// = slimCubeForTransfer(buildCube(rows, params, aggregates)).
/// `minutes_override` = aggregates.minutesPerDay (từ call_daily_stats).
/// ANALYTICS_PROFILE=1: in thời gian từng phần ra stderr.
fn timed<T>(name: &str, f: impl FnOnce() -> T) -> T {
    static ON: std::sync::LazyLock<bool> =
        std::sync::LazyLock::new(|| std::env::var("ANALYTICS_PROFILE").is_ok());
    let start = std::time::Instant::now();
    let v = f();
    if *ON {
        eprintln!("  {name}: {} ms", start.elapsed().as_millis());
    }
    v
}

pub fn build(t: &Table, p: &Map<String, Value>, minutes_override: Option<Value>) -> Value {
    let sections: Option<Vec<String>> = p.get("sections").and_then(Value::as_array).map(|a| {
        a.iter()
            .map(|v| {
                if js::truthy(Some(v)) {
                    js::to_js_string(Some(v)).to_lowercase()
                } else {
                    String::new()
                }
            })
            .collect()
    });
    let wants = |s: &str| {
        sections
            .as_ref()
            .is_none_or(|list| list.iter().any(|x| x == s))
    };
    let account = p
        .get("account")
        .filter(|v| js::truthy(Some(v)))
        .cloned()
        .unwrap_or_else(|| json!("all"));
    let rows = timed("filter", || {
        RowFilter::new(
            p.get("startDate"),
            p.get("endDate"),
            Some(&account),
            p.get("startTime"),
            p.get("endTime"),
        )
        .apply(t)
    });

    let mut accounts = IdSet::new(t.s.len());
    let (mut date_min, mut date_max): (Option<&str>, Option<&str>) = (None, None);
    for &r in &rows {
        let i = r as usize;
        let d = t.date(i);
        if !d.is_empty() && d != "Unknown" {
            if date_min.is_none_or(|m| js::utf16_cmp(d, m).is_lt()) {
                date_min = Some(d);
            }
            if date_max.is_none_or(|m| js::utf16_cmp(d, m).is_gt()) {
                date_max = Some(d);
            }
        }
        accounts.insert(t.account_or(i, t.unknown));
    }
    let ccu_scope = if p.get("ccuScope").and_then(Value::as_str) == Some("occupied") {
        "occupied"
    } else {
        "answered"
    };
    let span = filter_window_sec(p);
    let empty = Map::new();
    let retry = p
        .get("retry")
        .filter(|v| js::truthy(Some(v)))
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let mut out = Map::new();
    out.insert("meta".into(), json!({ "rows": rows.len(), "accounts": accounts.len, "dateMin": date_min, "dateMax": date_max,
        "ccuScope": ccu_scope, "filterSpanSec": span }));
    let overview = timed("overview", || basic::overview(t, &rows));
    out.insert("overview".into(), overview.clone());
    out.insert("billing".into(), Value::Null);

    let (mut callbacks, mut retry_pattern) = (None, None);
    if wants("time") || wants("advanced") {
        callbacks = Some(timed("callbackStats", || callback_stats(t, &rows)));
        let window = if js::truthy(retry.get("windowMinutes")) {
            js::to_number(retry.get("windowMinutes"))
        } else {
            5.0
        };
        let scope = if js::truthy(retry.get("scope")) {
            js::to_js_string(retry.get("scope"))
        } else {
            "account".into()
        };
        retry_pattern = Some(timed("retryPattern", || {
            retry::pattern(t, &rows, window, scope == "account")
        }));
    }
    let mut minutes = None;
    let mut daily_prefix = None;
    if wants("common") || wants("overview") {
        let health = timed("columnHealth", || basic::column_health(t, &rows));
        let dps = timed("dailyPrefixStats", || basic::daily_prefix_stats(t, &rows));
        out.insert(
            "timeAnomaly".into(),
            timed("timeAnomaly", || basic::time_anomaly(t, &rows)),
        );
        out.insert(
            "operationalAlerts".into(),
            timed("operationalAlerts", || {
                alerts::compute(t, &rows, &overview, &health, &dps)
            }),
        );
        out.insert("columnHealth".into(), health);
        out.insert(
            "accountKPIs".into(),
            timed("accountKPIs", || basic::account_kpis(t, &rows)),
        );
        out.insert(
            "topDest".into(),
            timed("topDest", || {
                basic::slim_top_dest(t, basic::top_dest(t, &rows))
            }),
        );
        let m = minutes_override
            .clone()
            .unwrap_or_else(|| basic::minutes_per_day_rows(t, &rows));
        out.insert("minutesPerDay".into(), m.clone());
        minutes = Some(m);
        out.insert("dailyPrefixStats".into(), dps.clone());
        daily_prefix = Some(dps);
    }
    // = callDist: phân bố dùng chung cho Tổng quan / Chất lượng / Vận hành (computeCallDistributions).
    if wants("common") || wants("overview") || wants("quality") || wants("time") {
        out.insert(
            "callDist".into(),
            timed("callDist", || dist::call_distributions(t, &rows)),
        );
    }
    if wants("quality") {
        out.insert(
            "byPrefix".into(),
            timed("byPrefix", || basic::by_prefix(t, &rows)),
        );
        out.insert(
            "destTelcoShare".into(),
            timed("destTelcoShare", || basic::dest_telco_share(t, &rows)),
        );
        out.insert(
            "destTelcoDaily".into(),
            timed("destTelcoDaily", || basic::dest_telco_daily(t, &rows)),
        );
        out.insert(
            "telcoConnBreakdown".into(),
            timed("telcoConnBreakdown", || {
                basic::telco_conn_breakdown(t, &rows)
            }),
        );
        out.insert(
            "dailyPrefixStats".into(),
            daily_prefix.unwrap_or_else(|| basic::daily_prefix_stats(t, &rows)),
        );
    }
    if wants("time") {
        let m = minutes
            .or(minutes_override)
            .unwrap_or_else(|| basic::minutes_per_day_rows(t, &rows));
        out.insert("minutesPerDay".into(), m);
        out.insert(
            "timeHeatmap".into(),
            timed("timeHeatmap", || basic::time_heatmap(t, &rows)),
        );
        out.insert(
            "goldenHours".into(),
            timed("goldenHours", || basic::golden_hours(t, &rows)),
        );
        out.insert(
            "answerRateByAccountPerDay".into(),
            timed("answerRateByAccountPerDay", || {
                basic::answer_rate_by_account_per_day(t, &rows)
            }),
        );
        out.insert(
            "attemptStats".into(),
            timed("attemptStats", || attempt::attempt_stats(t, &rows)),
        );
        out.insert(
            "hangupDuration".into(),
            timed("hangupDuration", || duration::hangup_duration(t, &rows)),
        );
        out.insert(
            "concurrency".into(),
            timed("concurrency", || {
                ccu::concurrency(t, &rows, ccu_scope, span)
            }),
        );
    }
    if wants("advanced") {
        out.insert(
            "agentPerf".into(),
            timed("agentPerf", || basic::agent_perf(t, &rows)),
        );
        out.insert(
            "gatewayByAccount".into(),
            timed("gatewayByAccount", || gateway::by_account(t, &rows)),
        );
        out.insert(
            "gatewayFail".into(),
            timed("gatewayFail", || gateway::fail(t, &rows)),
        );
        out.insert(
            "gatewayMinutes".into(),
            timed("gatewayMinutes", || gateway::minutes(t, &rows)),
        );
        out.insert(
            "gatewayHangupCause".into(),
            timed("gatewayHangupCause", || gateway::hangup_cause(t, &rows)),
        );
        out.insert(
            "gatewayFailTimeline".into(),
            timed("gatewayFailTimeline", || {
                gateway::fail_timeline(t, &rows, 15.0)
            }),
        );
        out.insert(
            "gatewayBlockReconcile".into(),
            timed("gatewayBlockReconcile", || {
                gateway::block_reconcile(t, &rows)
            }),
        );
    }
    if (wants("time") || wants("advanced"))
        && let Some(rp) = retry_pattern
    {
        out.insert("retryPattern".into(), rp);
    }
    if sections
        .as_ref()
        .is_some_and(|list| list.iter().any(|x| x == "report"))
    {
        out.insert(
            "report".into(),
            timed("report", || report::compute(t, &rows)),
        );
    }
    if let Some(cfg) = p
        .get("billing")
        .filter(|v| js::truthy(Some(v)))
        .and_then(Value::as_object)
        && wants("billing")
    {
        out.insert(
            "billing".into(),
            crate::billing::compute(t, &rows, cfg).to_json(t, true),
        );
    }
    // slimCubeForTransfer luôn gán callbackStats (rỗng khi không tính).
    out.insert(
        "callbackStats".into(),
        slim_callback_stats(t, callbacks.as_deref()),
    );
    Value::Object(out)
}
