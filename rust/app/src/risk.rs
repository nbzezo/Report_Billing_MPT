//! Phân tích rủi ro CID/Gateway (= legacy/scripts/risk_engine.py, bản pandas/numpy).
//!
//! Chuyển theo hành vi: đọc CSV như pandas.read_csv (suy kiểu cột), rồi tính đúng từng con số như
//! pandas/numpy, gồm cả hai kiểu làm tròn (round() của Python cho số Python, round của numpy cho
//! np.float64). Cuộc gọi/sự kiện cùng giây giữ thứ tự đọc (ADR-018).

use crate::cid_events::normalize_cid;
use crate::profiles::{py_str, truthy};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

const HARD_ERRORS: [&str; 5] = [
    "RECOVERY_ON_TIMER_EXPIRE",
    "NORMAL_TEMPORARY_FAILURE",
    "INCOMPATIBLE_DESTINATION",
    "SERVICE_NOT_IMPLEMENTED",
    "NETWORK_OUT_OF_ORDER",
];
const BEHAVIORAL: [&str; 4] = [
    "USER_BUSY",
    "ORIGINATOR_CANCEL",
    "NO_USER_RESPONSE",
    "NO_ANSWER",
];
const CARRIERS: [&str; 4] = ["Viettel", "Mobi", "Vina", "Other"];
const NA_VALUES: [&str; 19] = [
    "", "#N/A", "#N/A N/A", "#NA", "-1.#IND", "-1.#QNAN", "-NaN", "-nan", "1.#IND", "1.#QNAN",
    "<NA>", "N/A", "NA", "NULL", "NaN", "None", "n/a", "nan", "null",
];

// ------------------------------------------------------------------ số học như Python/numpy

/// round(x, n) của Python: làm tròn đúng theo giá trị nhị phân, hòa thì về chẵn.
pub fn py_round(x: f64, n: usize) -> f64 {
    if !x.is_finite() {
        return x;
    }
    format!("{x:.n$}").parse().unwrap_or(x)
}
/// round của numpy cho np.float64: rint(x * 10^n) / 10^n.
pub fn np_round(x: f64, n: i32) -> f64 {
    let f = 10f64.powi(n);
    (x * f).round_ties_even() / f
}
/// np.percentile(a, q) (phương pháp linear, cùng công thức _lerp của numpy). None khi mảng rỗng.
fn percentile(values: &[f64], q: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut a = values.to_vec();
    a.sort_by(f64::total_cmp);
    let n = a.len();
    let virtual_index = (n as f64 - 1.0) * (q / 100.0);
    let (lo, hi, gamma) = if virtual_index >= (n - 1) as f64 {
        (n - 1, n - 1, 0.0)
    } else if virtual_index < 0.0 {
        (0, 0, 0.0)
    } else {
        let lo = virtual_index.floor() as usize;
        (lo, (lo + 1).min(n - 1), virtual_index - lo as f64)
    };
    let (x, y) = (a[lo], a[hi]);
    let diff = y - x;
    Some(if gamma >= 0.5 {
        y - diff * (1.0 - gamma)
    } else {
        x + diff * gamma
    })
}
const EMPTY_PERCENTILE: &str = "index -1 is out of bounds for axis 0 with size 0";
/// int(np.percentile(a, q))
fn pct_int(values: &[f64], q: f64) -> Result<i64, String> {
    percentile(values, q)
        .map(|v| v.trunc() as i64)
        .ok_or_else(|| EMPTY_PERCENTILE.into())
}
/// = pctile(a, qs): {"p50": round(float(np.percentile), 1) | None}
fn pctile(values: &[f64], qs: &[u32]) -> Map<String, Value> {
    qs.iter()
        .map(|q| {
            (
                format!("p{q}"),
                percentile(values, f64::from(*q)).map_or(Value::Null, |v| json!(py_round(v, 1))),
            )
        })
        .collect()
}
/// Số thực in ra JSON như Python (1.0 vẫn là số thực).
fn f(v: f64) -> Value {
    json!(v)
}

// ------------------------------------------------------------------ đọc CSV như pandas

/// Một ô sau khi pandas suy kiểu cột.
#[derive(Clone, Debug, PartialEq)]
enum Cell {
    Na,
    Int(i64),
    Float(f64),
    Text(String),
}
impl Cell {
    /// astype(str) của pandas 3: NaN vẫn là NaN (None ở đây).
    fn as_str(&self) -> Option<String> {
        match self {
            Cell::Na => None,
            Cell::Int(i) => Some(i.to_string()),
            Cell::Float(x) if x.is_nan() => None,
            Cell::Float(x) => Some(crate::store::py_float(*x)),
            Cell::Text(s) => Some(s.clone()),
        }
    }
    fn as_f64(&self) -> Option<f64> {
        match self {
            Cell::Int(i) => Some(*i as f64),
            Cell::Float(x) if !x.is_nan() => Some(*x),
            Cell::Text(s) => parse_float(s),
            _ => None,
        }
    }
}

fn parse_int(s: &str) -> Option<i64> {
    let t = s.trim();
    let digits = t.strip_prefix(['+', '-']).unwrap_or(t);
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
        .then(|| t.parse().ok())
        .flatten()
}
fn parse_float(s: &str) -> Option<f64> {
    let t = s.trim();
    let lower = t.to_ascii_lowercase();
    let body = lower.trim_start_matches(['+', '-']);
    if matches!(body, "inf" | "infinity") {
        return Some(if lower.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        });
    }
    let ok = !body.is_empty()
        && body.bytes().any(|b| b.is_ascii_digit())
        && body
            .bytes()
            .all(|b| b.is_ascii_digit() || b".e+-".contains(&b));
    if ok { t.parse().ok() } else { None }
}

/// Suy kiểu một cột như pandas.read_csv: int64 -> float64 -> chuỗi (giữ nguyên chữ).
fn infer(raw: &[Option<&str>]) -> Vec<Cell> {
    let vals: Vec<Option<&str>> = raw
        .iter()
        .map(|v| v.filter(|s| !NA_VALUES.contains(s)))
        .collect();
    let present: Vec<&str> = vals.iter().flatten().copied().collect();
    if present.is_empty() {
        return vec![Cell::Na; vals.len()];
    }
    let any_na = present.len() != vals.len();
    if !any_na && present.iter().all(|s| parse_int(s).is_some()) {
        return vals
            .iter()
            .map(|v| v.and_then(parse_int).map_or(Cell::Na, Cell::Int))
            .collect();
    }
    if present
        .iter()
        .all(|s| parse_int(s).is_some() || parse_float(s).is_some())
    {
        return vals
            .iter()
            .map(|v| {
                v.map_or(Cell::Float(f64::NAN), |s| {
                    Cell::Float(parse_float(s).unwrap_or(f64::NAN))
                })
            })
            .collect();
    }
    vals.iter()
        .map(|v| v.map_or(Cell::Na, |s| Cell::Text(s.to_string())))
        .collect()
}

/// Giờ "YYYY-MM-DD HH:MM:SS" -> giây (pd.to_datetime, lỗi thì NaT).
// shortcut: chỉ nhận đúng dạng giờ mà call_store/routing reports ghi; pandas còn tự đoán các dạng khác.
fn parse_time(s: &str) -> Option<i64> {
    chrono::NaiveDateTime::parse_from_str(s.trim(), "%Y-%m-%d %H:%M:%S")
        .ok()
        .map(|d| d.and_utc().timestamp())
}
fn time_str(t: i64) -> String {
    chrono::DateTime::from_timestamp(t, 0)
        .map_or_else(String::new, |d| d.format("%Y-%m-%d %H:%M:%S").to_string())
}

/// = norm_telco(x)
fn norm_telco(x: Option<String>) -> String {
    let Some(x) = x else { return "Unknown".into() };
    let s = x.trim().to_string();
    match s.to_uppercase().as_str() {
        "VT" | "VIETTEL" => "Viettel".into(),
        "MB" | "MOBIFONE" | "MOBI" => "Mobi".into(),
        "VN" | "VINAPHONE" | "VINA" => "Vina".into(),
        _ => s,
    }
}

struct Call {
    cid: String,
    telco: String,
    start: i64,
    end: Option<i64>,
    hangup: Option<String>,
    account: Option<String>,
    gateway: Option<String>,
    success: bool,
    is_hard: bool,
    is_reject: bool,
    is_anyfail: bool,
    calls_5m: i64,
}

/// = load_cdr_bytes(csv_bytes): CSV đã chuẩn hóa của dự án -> các cuộc gọi.
fn load_cdr(csv: &[u8]) -> Result<Vec<Call>, String> {
    let records = crate::pycsv::read(&crate::pycsv::decode_sig(csv))?;
    let mut it = records.into_iter().filter(|r| !r.is_empty());
    let header = it.next().unwrap_or_default();
    let rows: Vec<Vec<String>> = it.collect();
    let pick = |keys: &[&str]| -> Option<usize> {
        keys.iter().find_map(|k| {
            header
                .iter()
                .rposition(|h| h.to_lowercase() == k.to_lowercase())
        })
    };
    let column = |i: Option<usize>| -> Option<Vec<Cell>> {
        i.map(|i| {
            infer(
                &rows
                    .iter()
                    .map(|r| r.get(i).map(String::as_str))
                    .collect::<Vec<_>>(),
            )
        })
    };
    let (Some(cid_col), Some(start_col)) = (
        column(pick(&[
            "caller_id_number",
            "caller_id",
            "cid",
            "callerid",
            "from_number",
        ])),
        column(pick(&["start_stamp", "start", "start_time", "setup_time"])),
    ) else {
        return Err(
            "CDR thiếu cột CID hoặc start_stamp — kiểm tra ALIASES trong risk_engine.py.".into(),
        );
    };
    let telco = column(pick(&["telco", "carrier", "operator", "network"]));
    let end = column(pick(&["end_stamp", "end", "end_time", "hangup_time"]));
    let billsec = column(pick(&["billsec", "bill_sec", "billed_seconds"]));
    let hangup = column(pick(&["hangup_cause", "cause", "hangupcause", "sip_cause"]));
    let account = column(pick(&["account_id", "account", "acc_id"]));
    let mut out = Vec::new();
    for i in 0..rows.len() {
        let cid = normalize_cid(&cid_col[i].as_str().unwrap_or_else(|| "nan".into()));
        let start = start_col[i].as_str().as_deref().and_then(parse_time);
        let (Some(start), false) = (start, cid.is_empty()) else {
            continue;
        };
        let b = billsec
            .as_ref()
            .map_or(0.0, |c| c[i].as_f64().unwrap_or(0.0));
        let h = match &hangup {
            Some(c) => c[i].as_str(),
            None => Some(String::new()),
        };
        let hs = h.as_deref().unwrap_or("");
        out.push(Call {
            cid,
            telco: telco
                .as_ref()
                .map_or_else(|| "Unknown".into(), |c| norm_telco(c[i].as_str())),
            start,
            end: end
                .as_ref()
                .and_then(|c| c[i].as_str())
                .as_deref()
                .and_then(parse_time),
            is_hard: h.is_some() && HARD_ERRORS.contains(&hs),
            is_reject: hs == "CALL_REJECTED",
            hangup: h,
            account: match &account {
                Some(c) => c[i].as_str(),
                None => Some("NA".into()),
            },
            gateway: None,
            success: b > 0.0,
            is_anyfail: b == 0.0,
            calls_5m: 0,
        });
    }
    Ok(out)
}

/// Bảng routing (= routing_df_from_gateway_index): CID chuẩn hóa, Gateway, trạng thái từng nhà mạng.
struct Routing {
    cid: String,
    gateway: Value,
    status: [Value; 4],
}
fn routing(index: &Map<String, Value>) -> Vec<Routing> {
    index
        .iter()
        .map(|(cid, info)| {
            let get =
                |v: Option<&Value>| v.filter(|x| truthy(Some(x))).cloned().unwrap_or(json!(""));
            let st = info.get("telco_status").filter(|s| truthy(Some(s)));
            Routing {
                cid: normalize_cid(cid),
                gateway: get(info.get("gateway")),
                status: ["viettel", "mobi", "vina", "other"]
                    .map(|k| get(st.and_then(|s| s.get(k)))),
            }
        })
        .collect()
}

struct Event {
    cid: String,
    telco: Option<String>,
    kind: String,
    time: i64,
}
/// = events_df_from_cache(events)
fn events(list: &[Value]) -> Vec<Event> {
    let pick = |e: &Value, k: &str| {
        e.get(k)
            .filter(|v| truthy(Some(v)))
            .map(|v| py_str(Some(v)))
    };
    list.iter()
        .filter_map(|e| {
            let cid = normalize_cid(
                &pick(e, "cid")
                    .or_else(|| pick(e, "cid_raw"))
                    .unwrap_or_default(),
            );
            let ts = pick(e, "ts").unwrap_or_default();
            let kind = pick(e, "kind").unwrap_or_default().to_uppercase();
            if cid.is_empty() || ts.is_empty() || kind.is_empty() {
                return None;
            }
            Some(Event {
                cid,
                telco: pick(e, "telco").map(|t| norm_telco(Some(t))),
                kind,
                time: parse_time(&ts)?,
            })
        })
        .collect()
}

/// Các nhóm theo CID (thứ tự CID tăng dần như groupby), giữ thứ tự dòng trong nhóm.
fn by_cid<'a, T>(
    rows: impl Iterator<Item = (usize, &'a T)>,
    cid: impl Fn(&T) -> &str,
) -> BTreeMap<String, Vec<usize>>
where
    T: 'a,
{
    let mut out: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (i, r) in rows {
        out.entry(cid(r).to_string()).or_default().push(i);
    }
    out
}

/// = backtest(vt, flag, final_block): cảnh báo khi đạt x lỗi liên tiếp, có khóa trong W phút sau không.
fn backtest(tf: &[Call], flag: fn(&Call) -> bool, final_block: &HashMap<String, i64>) -> Value {
    let total = final_block.len();
    let groups = by_cid(tf.iter().enumerate(), |c| &c.cid);
    let mut out = Map::new();
    for w in [5.0, 10.0, 15.0] {
        for x in 1..=6 {
            let (mut trig, mut tp) = (0usize, 0usize);
            let mut caught = HashSet::new();
            for (cid, idx) in &groups {
                // tf đã sắp theo giờ (ổn định), nhóm giữ thứ tự đó.
                let fb = final_block.get(cid);
                let mut streak = 0;
                for &i in idx {
                    streak = if flag(&tf[i]) { streak + 1 } else { 0 };
                    if streak == x {
                        trig += 1;
                        streak = 0;
                        if let Some(fb) = fb {
                            let dt = (fb - tf[i].start) as f64 / 60.0;
                            if (0.0..=w).contains(&dt) {
                                tp += 1;
                                caught.insert(cid.clone());
                            }
                        }
                    }
                }
            }
            // Python: `tp / trig if trig else 0` -> khi không có mẫu số, giá trị là số nguyên 0 (JSON "0", không phải "0.0").
            let ratio = |num: f64, den: f64| if den != 0.0 { Some(num / den) } else { None };
            let prec = ratio(tp as f64, trig as f64);
            let rec = ratio(caught.len() as f64, total as f64);
            let (p, r) = (prec.unwrap_or(0.0), rec.unwrap_or(0.0));
            let f1 = ratio(2.0 * p * r, p + r);
            let f2 = ratio(5.0 * p * r, 4.0 * p + r);
            let out3 = |v: Option<f64>| v.map_or(json!(0), |x| f(py_round(x, 3)));
            out.insert(
                format!("W{w}_x{x}"),
                json!({ "triggers": trig, "tp": tp, "unique_locks": caught.len(), "precision": out3(prec),
                    "recall": out3(rec), "f1": out3(f1), "f2": out3(f2) }),
            );
        }
    }
    Value::Object(out)
}

fn mean(n: usize, total: usize) -> f64 {
    n as f64 / total as f64
}

/// = compute(cdr, rt, ev, telco) -> analysis_result
fn compute(
    mut cdr: Vec<Call>,
    rt: &[Routing],
    ev: Option<&[Event]>,
    t: &str,
) -> Result<Value, String> {
    let cid2gw: HashMap<&str, &Value> = rt.iter().map(|r| (r.cid.as_str(), &r.gateway)).collect();
    for c in &mut cdr {
        c.gateway = cid2gw.get(c.cid.as_str()).map(|g| py_str(Some(g)));
    }
    let n = cdr.len();
    let mut r = Map::new();
    let accounts: HashSet<&str> = cdr.iter().filter_map(|c| c.account.as_deref()).collect();
    r.insert("meta".into(), json!({ "telco_focus": t, "cdr_rows": n,
        "date_min": cdr.iter().map(|c| c.start).min().map(time_str), "date_max": cdr.iter().map(|c| c.start).max().map(time_str),
        "accounts": if n > 0 { accounts.len() } else { 0 } }));
    let rt_cids: HashSet<&str> = rt.iter().map(|x| x.cid.as_str()).collect();
    let matched = cdr
        .iter()
        .filter(|c| rt_cids.contains(c.cid.as_str()))
        .count();
    r.insert("data_quality".into(), json!({
        "cid_match_routing_pct": if n > 0 && !rt.is_empty() { np_round(mean(matched, n) * 100.0, 1) } else { 0.0 },
        "multiple_account_id": n > 0 && accounts.len() > 1, "cost_available": false,
        "events_available": ev.is_some_and(|e| !e.is_empty()) }));
    let mut eod = Map::new();
    for (k, name) in CARRIERS.iter().enumerate() {
        let mut m = Map::new();
        for s in ["ON", "PAUSE"] {
            let count = rt.iter().filter(|x| x.status[k] == json!(s)).count();
            if count > 0 {
                m.insert(s.into(), json!(count));
            }
        }
        eod.insert((*name).into(), Value::Object(m));
    }
    r.insert("eod_lock_truth".into(), Value::Object(eod));
    // rt.get(T) chỉ có nghĩa với các cột của bảng routing.
    let column = |x: &Routing| -> Option<Value> {
        match t {
            "CID" => Some(json!(x.cid)),
            "Gateway" => Some(x.gateway.clone()),
            _ => CARRIERS
                .iter()
                .position(|c| *c == t)
                .map(|k| x.status[k].clone()),
        }
    };
    let has_column = matches!(t, "CID" | "Gateway") || CARRIERS.contains(&t);
    let with = |s: &str| -> HashSet<String> {
        rt.iter()
            .filter(|x| has_column && column(x) == Some(json!(s)))
            .map(|x| x.cid.clone())
            .collect()
    };
    let (locked, alive) = (with("PAUSE"), with("ON"));
    r.insert("locked_n".into(), json!(locked.len()));
    r.insert("alive_n".into(), json!(alive.len()));

    let mut tf: Vec<Call> = cdr.into_iter().filter(|c| c.telco == t).collect();
    tf.sort_by_key(|c| c.start); // ổn định (ADR-018)
    let m = tf.len();
    r.insert("telco_calls".into(), json!(m));

    let mut final_block: HashMap<String, i64> = HashMap::new();
    if let Some(ev) = ev {
        for e in ev.iter().filter(|e| {
            e.kind.contains("BLOCK") && (e.telco.as_deref() == Some(t) || e.telco.is_none())
        }) {
            let slot = final_block.entry(e.cid.clone()).or_insert(e.time);
            *slot = (*slot).max(e.time);
        }
    }
    r.insert("cids_with_block".into(), json!(final_block.len()));

    if m > 0 {
        let count = |p: &dyn Fn(&Call) -> bool| tf.iter().filter(|c| p(c)).count();
        r.insert("hangup_class_pct".into(), json!({
            "success": np_round(mean(count(&|c| c.success), m) * 100.0, 1),
            "hard_error": np_round(mean(count(&|c| c.is_hard), m) * 100.0, 1),
            "behavioral": np_round(mean(count(&|c| c.hangup.as_deref().is_some_and(|h| BEHAVIORAL.contains(&h))), m) * 100.0, 1),
            "call_rejected": np_round(mean(count(&|c| c.is_reject), m) * 100.0, 1) }));

        // Mật độ 5 phút cuốn chiếu theo từng CID.
        for idx in by_cid(tf.iter().enumerate(), |c| &c.cid).values() {
            let (mut j, mut run) = (0usize, 0i64);
            for &i in idx {
                run += 1;
                while tf[i].start - tf[idx[j]].start > 300 {
                    run -= 1;
                    j += 1;
                }
                tf[i].calls_5m = run;
            }
        }
        let c5: Vec<f64> = tf.iter().map(|c| c.calls_5m as f64).collect();
        let mut calls_5m = pctile(&c5, &[50, 75, 90, 95, 99]);
        calls_5m.insert(
            "max".into(),
            json!(tf.iter().map(|c| c.calls_5m).max().unwrap_or(0)),
        );
        r.insert("calls_5m".into(), Value::Object(calls_5m));

        // number_random hiệu dụng: số CID khác nhau trong mỗi khung 5 phút.
        let mut buckets: BTreeMap<i64, (usize, BTreeSet<&str>)> = BTreeMap::new();
        for c in &tf {
            let b = buckets.entry(c.start.div_euclid(300) * 300).or_default();
            b.0 += 1;
            b.1.insert(&c.cid);
        }
        let eff: Vec<f64> = buckets.values().map(|(_, s)| s.len() as f64).collect();
        let mut enr = Map::new();
        for q in [25, 50, 75, 95] {
            enr.insert(format!("p{q}"), json!(pct_int(&eff, f64::from(q))?));
        }
        enr.insert(
            "max".into(),
            json!(buckets.values().map(|(_, s)| s.len()).max().unwrap_or(0)),
        );
        r.insert("effective_number_random".into(), Value::Object(enr));
        r.insert(
            "distinct_cid_total".into(),
            json!(
                tf.iter()
                    .map(|c| c.cid.as_str())
                    .collect::<HashSet<_>>()
                    .len()
            ),
        );
        let max_calls = buckets.values().map(|(n, _)| *n).max().unwrap_or(0);
        let peak = buckets
            .values()
            .find(|(n, _)| *n == max_calls)
            .map_or(0, |(_, s)| s.len());
        r.insert("peak_calls_5m".into(), json!(max_calls));
        r.insert("eff_cid_at_peak".into(), json!(peak));
        r.insert(
            "calls_per_eff_cid_at_peak".into(),
            f(np_round(max_calls as f64 / peak as f64, 1)),
        );

        // Số cuộc đồng thời: quét điểm bắt đầu/kết thúc (kết thúc trước khi cùng giờ).
        let mut sweep: Vec<(i64, i64)> = Vec::new();
        for c in &tf {
            if let Some(e) = c.end.filter(|e| *e >= c.start) {
                sweep.push((c.start, 1));
                sweep.push((e, -1));
            }
        }
        sweep.sort();
        let mut cur = 0;
        let ser: Vec<f64> = sweep
            .iter()
            .map(|(_, d)| {
                cur += d;
                cur as f64
            })
            .collect();
        let mut conc = Map::new();
        for q in [50, 90, 95, 99] {
            conc.insert(format!("p{q}"), json!(pct_int(&ser, f64::from(q))?));
        }
        conc.insert(
            "max".into(),
            json!(ser.iter().fold(0.0f64, |a, b| a.max(*b)) as i64),
        );
        r.insert("concurrent".into(), Value::Object(conc));

        // Khoảng cách giữa hai lần dùng lại cùng CID.
        let mut gaps: Vec<f64> = Vec::new();
        for idx in by_cid(tf.iter().enumerate(), |c| &c.cid).values() {
            let mut ts: Vec<i64> = idx.iter().map(|&i| tf[i].start).collect();
            ts.sort();
            gaps.extend(ts.windows(2).map(|w| (w[1] - w[0]) as f64));
        }
        r.insert(
            "reuse_sec".into(),
            if gaps.is_empty() {
                Value::Null
            } else {
                let mut o = Map::new();
                for q in [5, 10, 25, 50, 90] {
                    o.insert(format!("p{q}"), json!(pct_int(&gaps, f64::from(q))?));
                }
                Value::Object(o)
            },
        );

        // Mô phỏng number_random = N: chia vòng tròn các cuộc cho N CID.
        let mut sim = Map::new();
        for big_n in [10usize, 20, 30, 40, 50, 75, 100, 150] {
            let mut pk: BTreeMap<(usize, i64), usize> = BTreeMap::new();
            for (i, c) in tf.iter().enumerate() {
                *pk.entry((i % big_n, c.start.div_euclid(300))).or_default() += 1;
            }
            let sizes: Vec<f64> = pk.values().map(|v| *v as f64).collect();
            sim.insert(
                big_n.to_string(),
                json!({ "peak_calls_per_cid_5m": pk.values().max().copied().unwrap_or(0),
                "p95": pct_int(&sizes, 95.0)? }),
            );
        }
        r.insert("number_random_sim".into(), Value::Object(sim));

        if !final_block.is_empty() {
            let mut bt = Map::new();
            bt.insert("total_positive_locks".into(), json!(final_block.len()));
            bt.insert(
                "CALL_REJECTED".into(),
                backtest(&tf, |c| c.is_reject, &final_block),
            );
            bt.insert(
                "HARD_ERROR".into(),
                backtest(&tf, |c| c.is_hard, &final_block),
            );
            bt.insert(
                "ANYFAIL".into(),
                backtest(&tf, |c| c.is_anyfail, &final_block),
            );
            r.insert("backtest".into(), Value::Object(bt));
        }
    }

    if let Some(ev) = ev.filter(|e| !e.is_empty()) {
        let mut allev: Vec<&Event> = ev
            .iter()
            .filter(|e| e.telco.as_deref() == Some(t))
            .collect();
        allev.sort_by_key(|e| e.time);
        let (mut surv, mut reblk, mut durable) = (Vec::new(), 0, 0);
        for idx in by_cid(allev.iter().enumerate(), |e| &e.cid).values() {
            for (k, &i) in idx.iter().enumerate() {
                let e = allev[i];
                if !e.kind.contains("REACTIVE") {
                    continue;
                }
                match idx[k + 1..]
                    .iter()
                    .map(|&j| allev[j])
                    .find(|n| n.kind.contains("BLOCK"))
                {
                    Some(next) => {
                        reblk += 1;
                        surv.push((next.time - e.time) as f64 / 60.0);
                    }
                    None if alive.contains(&e.cid) => durable += 1,
                    None => {}
                }
            }
        }
        r.insert("reactive".into(), json!({
            "total": allev.iter().filter(|e| e.kind.contains("REACTIVE")).count(), "reblocked": reblk, "durable_est": durable,
            "time_to_reblock_min": if surv.is_empty() { json!("insufficient") } else { Value::Object(pctile(&surv, &[25, 50, 75, 90])) },
            "confidence": if surv.len() < 30 { "LOW" } else { "MEDIUM" } }));
        let mut by_day: BTreeMap<String, i64> = BTreeMap::new();
        for e in &allev {
            let delta = match e.kind.as_str() {
                "BLOCK" => 1,
                "REACTIVE" => -1,
                _ => 0,
            };
            *by_day
                .entry(time_str(e.time)[..10].to_string())
                .or_default() += delta;
        }
        let days = by_day.len();
        r.insert("R_net_loss_by_day".into(), json!(by_day));
        r.insert(
            "R_confidence".into(),
            json!(if days < 7 { "LOW" } else { "MEDIUM" }),
        );
    }

    if m > 0 && !cid2gw.is_empty() {
        let mut groups: BTreeMap<String, Vec<&Call>> = BTreeMap::new();
        for c in &tf {
            if let Some(g) = &c.gateway {
                groups.entry(g.clone()).or_default().push(c);
            }
        }
        let mut gw = Map::new();
        for (g, gd) in groups {
            let cids: HashSet<&str> = gd.iter().map(|c| c.cid.as_str()).collect();
            let mut dens: Vec<i64> = gd.iter().map(|c| c.calls_5m).collect();
            dens.sort();
            let k = dens.len();
            let median = if k % 2 == 1 {
                dens[k / 2] as f64
            } else {
                (dens[k / 2 - 1] + dens[k / 2]) as f64 / 2.0
            };
            let n_locked = cids.iter().filter(|c| locked.contains(**c)).count();
            let n_alive = cids.iter().filter(|c| alive.contains(**c)).count();
            let lr = n_locked as f64 / cids.len().max(1) as f64;
            let rate = |p: fn(&Call) -> bool| mean(gd.iter().filter(|c| p(c)).count(), gd.len());
            let (reject, hard, success) = (
                rate(|c| c.is_reject),
                rate(|c| c.is_hard),
                rate(|c| c.success),
            );
            let gtype = if lr > 0.9 && median < 20.0 && reject < 0.02 {
                "TYPE_C_STRUCTURAL"
            } else if median >= 50.0 {
                "TYPE_A_LOAD_SENSITIVE"
            } else if hard > 0.15 {
                "TYPE_B_ERROR_SENSITIVE"
            } else {
                "MIXED"
            };
            gw.insert(g, json!({ "cids": cids.len(), "locked": n_locked, "alive": n_alive, "lock_rate": f(py_round(lr, 3)),
                "reject_rate": f(np_round(reject, 3)), "hard_rate": f(np_round(hard, 3)), "success_rate": f(np_round(success, 3)),
                "prelock_density_5m": f(py_round(median, 1)), "risk_type": gtype }));
        }
        r.insert("gateway".into(), Value::Object(gw));
    }
    Ok(Value::Object(r))
}

/// = run_analysis(cdr_csv_bytes, gateway_index, events, telco)
pub fn run_analysis(
    csv: &[u8],
    index: &Map<String, Value>,
    event_list: &[Value],
    telco: &str,
) -> Result<Value, String> {
    let cdr = load_cdr(csv)?;
    let rt = routing(index);
    let ev = (!event_list.is_empty()).then(|| events(event_list));
    compute(cdr, &rt, ev.as_deref(), telco)
}

/// = redact_sensitive_identifiers(value): ẩn số điện thoại trước khi gửi AI.
pub fn redact(value: &Value) -> Value {
    const KEYS: [&str; 9] = [
        "ani",
        "caller",
        "callerid",
        "calleridnumber",
        "cid",
        "destination",
        "destinationnumber",
        "dn",
        "phonenumber",
    ];
    match value {
        Value::Array(a) => Value::Array(a.iter().map(redact).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, v)| {
                    let norm: String = k
                        .to_lowercase()
                        .chars()
                        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
                        .collect();
                    (
                        k.clone(),
                        if KEYS.contains(&norm.as_str()) {
                            json!("[redacted]")
                        } else {
                            redact(v)
                        },
                    )
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounding_like_python_and_numpy() {
        // round() của Python và round của numpy (giá trị lấy từ Python 3.11 / numpy 2.4).
        for (x, py1, np1) in [
            (1.15, 1.1, 1.2),
            (2.675, 2.7, 2.7),
            (0.35, 0.3, 0.4),
            (0.45, 0.5, 0.4),
            (66.65, 66.7, 66.6),
            (0.25, 0.2, 0.2),
        ] {
            assert_eq!(py_round(x, 1), py1, "py {x}");
            assert_eq!(np_round(x, 1), np1, "np {x}");
        }
        assert_eq!(py_round(0.125, 2), 0.12);
        assert_eq!(py_round(0.375, 2), 0.38);
        assert_eq!(
            percentile(&[1.0, 2.0, 3.0, 4.0], 95.0),
            Some(3.8499999999999996)
        );
        assert_eq!(percentile(&[5.0], 50.0), Some(5.0));
    }

    #[test]
    fn csv_inference_like_pandas() {
        let t = |v: &[Option<&str>]| infer(v).into_iter().map(|c| c.as_str()).collect::<Vec<_>>();
        assert_eq!(
            t(&[Some("0912"), Some("")]),
            [Some("912.0".to_string()), None]
        );
        assert_eq!(
            t(&[Some("0912"), Some(" 0913")]),
            [Some("912".to_string()), Some("913".to_string())]
        );
        assert_eq!(
            t(&[Some("101"), Some("acc")]),
            [Some("101".to_string()), Some("acc".to_string())]
        );
        assert_eq!(t(&[Some("NA"), Some("x")]), [None, Some("x".to_string())]);
    }
}
