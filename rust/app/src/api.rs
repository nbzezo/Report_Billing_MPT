//! API dữ liệu trả lời tại chỗ bằng Rust (đợt 1). Mỗi handler làm đúng như handler cùng tên
//! trong scripts/mpt_dashboard_server.py; phần cần MPT (đồng bộ) hoặc lỗi khó tái tạo đúng
//! từng chữ (JSON hỏng) thì chuyển tiếp nguyên yêu cầu sang Python.

use crate::AppState;
use crate::backend::forward;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

const QUERY_KEYS: [&str; 10] = [
    "profile_id",
    "from_day",
    "to_day",
    "account_id",
    "caller_number",
    "dest_number",
    "outbound",
    "hangupcause",
    "calltype",
    "telco",
];
const MAX_JSON_BODY_BYTES: usize = 2 * 1024 * 1024;
const CLEANUP_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// = {k: v[-1] for k, v in parse_qs(query).items()} (bỏ giá trị rỗng, giá trị sau thắng).
fn parse_qs(query: Option<&str>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in form_urlencoded::parse(query.unwrap_or("").as_bytes()) {
        if !v.is_empty() {
            out.insert(k.into_owned(), Value::String(v.into_owned()));
        }
    }
    out
}
fn get<'a>(p: &'a Map<String, Value>, k: &str) -> &'a str {
    p.get(k).and_then(Value::as_str).unwrap_or("")
}
/// = _json_query_value(query, key, default)
fn json_query(p: &Map<String, Value>, k: &str, default: Value) -> Value {
    match get(p, k) {
        "" => default,
        raw => serde_json::from_str(raw).unwrap_or(default),
    }
}

fn json_response(value: &Value, status: StatusCode) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        value.to_string(),
    )
        .into_response()
}
/// = error_response(exc, status): {"error": message}
fn error_response(message: impl Into<String>, status: StatusCode) -> Response {
    let message = message.into();
    let message = if message.is_empty() {
        "Không thể xử lý yêu cầu. Vui lòng thử lại.".to_string()
    } else {
        message
    };
    json_response(&json!({ "error": message }), status)
}

/// "Không đồng bộ": sync none/0/false. Còn lại cần MPT -> Python.
fn no_sync(mode: &str) -> bool {
    matches!(mode.to_lowercase().as_str(), "none" | "0" | "false")
}

/// = date.fromisoformat cho hai dạng hay gặp (YYYY-MM-DD, YYYYMMDD).
fn parse_day(s: &str) -> Option<chrono::NaiveDate> {
    chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .ok()
        .or_else(|| {
            (s.len() == 8 && s.bytes().all(|b| b.is_ascii_digit()))
                .then(|| chrono::NaiveDate::parse_from_str(s, "%Y%m%d").ok())
                .flatten()
        })
        .filter(|_| s.len() == 10 || s.len() == 8)
}

impl AppState {
    /// = account_names(profile) từ config/profiles.json, theo thứ tự khai báo.
    fn account_ids(&self, profile: &str) -> Result<Vec<String>, String> {
        let path = self.root.join("config").join("profiles.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            return Ok(Vec::new());
        };
        let data: Value = serde_json::from_str(&text).map_err(|_| {
            "config/profiles.json bị hỏng; ứng dụng sẽ không ghi đè file này.".to_string()
        })?;
        let profiles =
            match data.as_object().map(|o| o.get("profiles")) {
                Some(None) => return Ok(Vec::new()),
                Some(Some(Value::Array(list))) => list.clone(),
                _ => return Err(
                    "config/profiles.json không đúng định dạng; ứng dụng sẽ không ghi đè file này."
                        .into(),
                ),
            };
        let profile = profiles
            .iter()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(profile));
        let mut ids: Vec<String> = Vec::new();
        for a in profile
            .and_then(|p| p.get("accounts"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = match a.get("id") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => "None".into(),
                Some(v) => v.to_string(),
            };
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        Ok(ids)
    }
    /// = account_scopes(profile, account_ids)
    fn scopes(&self, profile: &str, account_ids: Vec<String>) -> Result<Vec<String>, String> {
        if !account_ids.is_empty() {
            return Ok(account_ids);
        }
        let all = self.account_ids(profile)?;
        Ok(if all.is_empty() {
            vec!["*".into()]
        } else {
            all
        })
    }

    /// Phần kiểm tra + dọn dẹp của _sync_calldata khi không đồng bộ. Trả "DB".
    fn check_range(&self, params: &Map<String, Value>) -> Result<&'static str, String> {
        let (from, to) = (
            parse_day(get(params, "from_day")),
            parse_day(get(params, "to_day")),
        );
        let (Some(start), Some(end)) = (from, to) else {
            return Err("Khoảng ngày không hợp lệ.".into());
        };
        if start > end {
            return Err("Từ ngày phải trước hoặc bằng Đến ngày.".into());
        }
        let today = chrono::Local::now().date_naive();
        if end > today {
            return Err("Đến ngày không được nằm trong tương lai.".into());
        }
        let retention_start = today - chrono::Days::new((crate::store::RETENTION_DAYS - 1) as u64);
        if start < retention_start {
            return Err(format!(
                "Chỉ hỗ trợ dữ liệu trong {} ngày gần nhất (từ {}).",
                crate::store::RETENTION_DAYS,
                retention_start.format("%Y-%m-%d")
            ));
        }
        self.account_ids(get(params, "profile_id"))?;
        let due = self
            .last_cleanup
            .lock()
            .map(|t| t.elapsed() > CLEANUP_EVERY)
            .unwrap_or(false);
        if due {
            self.store.cleanup().map_err(|e| e.to_string())?;
            if let Ok(mut t) = self.last_cleanup.lock() {
                *t = Instant::now();
            }
        }
        Ok("DB")
    }

    fn set_progress(&self, job: &str, stage: &str, percent: i64) {
        if job.is_empty() {
            return;
        }
        if let Ok(mut map) = self.progress.lock() {
            map.retain(|_, (_, at)| at.elapsed() < Duration::from_secs(30 * 60));
            map.insert(job.to_string(), (json!({ "done": i64::from(stage == "finalize"), "total": 1, "current": "", "stage": stage, "percent": percent }), Instant::now()));
        }
    }

    /// = _analytics_request(op, params, **payload): gọi phần phân tích trong tiến trình (ADR-012).
    async fn analytics(
        self: &Arc<Self>,
        op: &str,
        params: &Map<String, Value>,
        extra: Map<String, Value>,
    ) -> Result<Value, String> {
        let profile = get(params, "profile_id").to_string();
        let source: Map<String, Value> = QUERY_KEYS
            .iter()
            .map(|k| ((*k).to_string(), json!(get(params, k))))
            .collect();
        let revision = {
            let s = self.clone();
            tokio::task::spawn_blocking(move || s.store.analytics_revision(&profile))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?
        };
        let mut message = extra;
        message.insert("op".into(), json!(op));
        message.insert(
            "dbPath".into(),
            json!(self.store.path.display().to_string()),
        );
        message.insert(
            "datasetKey".into(),
            json!(json!({ "params": source, "revision": revision }).to_string()),
        );
        message.insert(
            "datasetBaseKey".into(),
            json!(json!({ "params": source }).to_string()),
        );
        message.insert("params".into(), Value::Object(source));
        let worker = self.clone();
        tokio::task::spawn_blocking(move || worker.analytics.blocking_lock().handle(&message))
            .await
            .map_err(|e| e.to_string())?
    }
}

/// = _cube_params(query, params)
fn cube_params(p: &Map<String, Value>) -> Value {
    let or = |k: &str, d: &str| {
        if get(p, k).is_empty() {
            d.to_string()
        } else {
            get(p, k).to_string()
        }
    };
    let mut c = json!({ "startDate": get(p, "from_day"), "endDate": get(p, "to_day"), "startTime": or("start_time", "00:00"),
        "endTime": or("end_time", "23:59"), "account": json_query(p, "cube_account", json!("all")), "ccuScope": or("ccu_scope", "answered"),
        "retry": json_query(p, "retry", json!({})) });
    if let Value::Array(list) = json_query(p, "cube_sections", Value::Null) {
        let str_py = |v: &Value| match v {
            Value::String(s) => s.clone(),
            Value::Null => "None".into(),
            Value::Bool(b) => {
                if *b {
                    "True".into()
                } else {
                    "False".into()
                }
            }
            other => other.to_string(),
        };
        c["sections"] = Value::Array(list.iter().map(|v| json!(str_py(v))).collect());
    }
    c
}

/// GET /api/report-bundle
pub async fn report_bundle(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let mut p = parse_qs(req.uri().query());
    let job = p
        .remove("job_id")
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default();
    let sync = p
        .remove("sync")
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_else(|| "auto".into());
    if !no_sync(&sync) || s.off.contains("report-bundle") {
        return forward(&s.backend, req).await;
    }
    s.set_progress(&job, "prepare", 5);
    let mut sync_params = p.clone();
    if let Some(v) = sync_params.remove("sync_account_id") {
        sync_params.insert("account_id".into(), v);
    }
    p.remove("sync_account_id");
    let cache = match s.check_range(&sync_params) {
        Ok(c) => c,
        Err(e) => return error_response(e, StatusCode::BAD_GATEWAY),
    };
    s.set_progress(&job, "analytics", 58);
    let mut extra = Map::new();
    extra.insert("cubeParams".into(), cube_params(&p));
    extra.insert("previewLimit".into(), json!(5000));
    extra.insert("refreshFrom".into(), json!(""));
    extra.insert("refreshTo".into(), json!(""));
    let mut result = match s.analytics("bundle", &p, extra).await {
        Ok(r) => r,
        Err(e) => return error_response(e, StatusCode::BAD_GATEWAY),
    };
    let accounts: Vec<String> = get(&p, "account_id")
        .split(',')
        .filter(|x| !x.is_empty() && *x != "0")
        .map(String::from)
        .collect();
    let summary = match s
        .scopes(get(&p, "profile_id"), accounts)
        .and_then(|scopes| s.store.scope_summary(&p, &scopes))
    {
        Ok(v) => v,
        Err(e) => return error_response(e, StatusCode::BAD_GATEWAY),
    };
    if let Some(meta) = result.get_mut("meta").and_then(Value::as_object_mut) {
        meta.insert("cache".into(), json!(cache));
        for k in ["lastCall", "syncedAt", "missingDays"] {
            meta.insert(k.into(), summary[k].clone());
        }
    }
    s.set_progress(&job, "finalize", 92);
    json_response(&result, StatusCode::OK)
}

/// GET /api/report-cube
pub async fn report_cube(State(s): State<Arc<AppState>>, req: Request) -> Response {
    if s.off.contains("report-cube") {
        return forward(&s.backend, req).await;
    }
    let mut p = parse_qs(req.uri().query());
    p.remove("job_id");
    p.remove("sync");
    let mut extra = Map::new();
    extra.insert("cubeParams".into(), cube_params(&p));
    match s.analytics("cube", &p, extra).await {
        Ok(r) => json_response(&r, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_GATEWAY),
    }
}

/// int(x) của Python cho chuỗi số nguyên; khác thì None (để Python tự báo đúng câu lỗi).
fn py_int(s: &str) -> Option<i64> {
    js_trim_ascii(s).parse().ok()
}
fn js_trim_ascii(s: &str) -> &str {
    s.trim()
}

/// GET /api/call-details
pub async fn call_details(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let p = parse_qs(req.uri().query());
    let (offset, limit) = match (
        if get(&p, "offset").is_empty() {
            Some(0)
        } else {
            py_int(get(&p, "offset"))
        },
        if get(&p, "limit").is_empty() {
            Some(25)
        } else {
            py_int(get(&p, "limit"))
        },
    ) {
        (Some(o), Some(l)) if !s.off.contains("call-details") => {
            (o.max(0), (if l == 0 { 25 } else { l }).clamp(1, 200))
        }
        _ => return forward(&s.backend, req).await,
    };
    let mut extra = Map::new();
    extra.insert("detailParams".into(), json_query(&p, "detail", json!({})));
    extra.insert("offset".into(), json!(offset));
    extra.insert("limit".into(), json!(limit));
    match s.analytics("detail", &p, extra).await {
        Ok(r) => json_response(&r, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_GATEWAY),
    }
}

/// Thân JSON như read_json_body; None = để Python xử lý (lỗi định dạng, quá lớn...).
async fn json_body(req: Request) -> (Option<Map<String, Value>>, Request) {
    let (parts, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, MAX_JSON_BODY_BYTES + 1)
        .await
        .unwrap_or_default();
    let ok_type = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| {
            t.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        });
    let parsed = if bytes.is_empty() {
        Some(Map::new())
    } else if !ok_type || bytes.len() > MAX_JSON_BODY_BYTES {
        None
    } else {
        std::str::from_utf8(&bytes)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(t).ok())
            .and_then(|v| v.as_object().cloned())
    };
    (parsed, Request::from_parts(parts, Body::from(bytes)))
}
fn obj(v: Option<&Value>) -> Map<String, Value> {
    v.and_then(Value::as_object).cloned().unwrap_or_default()
}
fn body_int(payload: &Map<String, Value>, k: &str, default: i64) -> Option<i64> {
    match payload.get(k) {
        None | Some(Value::Null) => Some(default),
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .map(|v| if v == 0 { default } else { v }),
        Some(Value::String(t)) if t.is_empty() => Some(default),
        Some(Value::String(t)) => py_int(t).map(|v| if v == 0 { default } else { v }),
        Some(Value::Bool(b)) => Some(if *b { 1 } else { default }),
        _ => None,
    }
}

/// POST /api/billing-report
pub async fn billing_report(State(s): State<Arc<AppState>>, req: Request) -> Response {
    if s.off.contains("billing") {
        return forward(&s.backend, req).await;
    }
    let (payload, req) = json_body(req).await;
    let Some(payload) = payload else {
        return forward(&s.backend, req).await;
    };
    let params = obj(payload.get("params"));
    let mut extra = Map::new();
    extra.insert("cfg".into(), Value::Object(obj(payload.get("cfg"))));
    match s.analytics("billing", &params, extra).await {
        Ok(r) => json_response(&r, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_REQUEST),
    }
}

/// POST /api/billing-detail
pub async fn billing_detail(State(s): State<Arc<AppState>>, req: Request) -> Response {
    if s.off.contains("billing") {
        return forward(&s.backend, req).await;
    }
    let (payload, req) = json_body(req).await;
    let Some(payload) = payload else {
        return forward(&s.backend, req).await;
    };
    let (Some(offset), Some(limit)) = (
        body_int(&payload, "offset", 0),
        body_int(&payload, "limit", 5000),
    ) else {
        return forward(&s.backend, req).await;
    };
    let params = obj(payload.get("params"));
    let mut extra = Map::new();
    extra.insert("cfg".into(), Value::Object(obj(payload.get("cfg"))));
    extra.insert("offset".into(), json!(offset.max(0)));
    extra.insert("limit".into(), json!(limit.clamp(1, 10_000)));
    match s.analytics("billingDetail", &params, extra).await {
        Ok(r) => json_response(&r, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_REQUEST),
    }
}

/// GET /api/data-status
pub async fn data_status(State(s): State<Arc<AppState>>, req: Request) -> Response {
    if s.off.contains("data-status") {
        return forward(&s.backend, req).await;
    }
    let p = parse_qs(req.uri().query());
    let (profile, light) = (get(&p, "profile_id").to_string(), get(&p, "light") == "1");
    let st = s.clone();
    match tokio::task::spawn_blocking(move || st.store.status(&profile, light)).await {
        Ok(Ok(v)) => json_response(&v, StatusCode::OK),
        Ok(Err(e)) => error_response(e.to_string(), StatusCode::BAD_GATEWAY),
        Err(e) => error_response(e.to_string(), StatusCode::BAD_GATEWAY),
    }
}

/// GET /api/calldata.csv (không đồng bộ: đọc DB; có đồng bộ: Python).
pub async fn calldata_csv(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let mut p = parse_qs(req.uri().query());
    p.remove("job_id");
    let sync = p
        .remove("sync")
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_else(|| "auto".into());
    if !no_sync(&sync) || s.off.contains("calldata") {
        return forward(&s.backend, req).await;
    }
    let mut sync_params = p.clone();
    if let Some(v) = sync_params.remove("sync_account_id") {
        sync_params.insert("account_id".into(), v);
    }
    p.remove("sync_account_id");
    let cache = match s.check_range(&sync_params) {
        Ok(c) => c,
        Err(e) => return error_response(e, StatusCode::BAD_GATEWAY),
    };
    let accounts: Vec<String> = get(&p, "account_id")
        .split(',')
        .filter(|x| !x.is_empty() && *x != "0")
        .map(String::from)
        .collect();
    let st = s.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<(Value, Vec<u8>), String> {
        let scopes = st.scopes(get(&p, "profile_id"), accounts)?;
        let summary = st.store.scope_summary(&p, &scopes)?;
        Ok((summary, st.store.csv(&p).map_err(|e| e.to_string())?))
    })
    .await;
    let (summary, csv) = match result {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return error_response(e, StatusCode::BAD_GATEWAY),
        Err(e) => return error_response(e.to_string(), StatusCode::BAD_GATEWAY),
    };
    let text = |k: &str| summary[k].as_str().unwrap_or("").to_string();
    let missing = summary["missingDays"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(",")
        })
        .unwrap_or_default();
    let mut res = Response::new(Body::from(Bytes::from(csv)));
    let h = res.headers_mut();
    let set = |h: &mut axum::http::HeaderMap, k: &'static str, v: String| {
        if let Ok(v) = HeaderValue::from_str(&v) {
            h.insert(k, v);
        }
    };
    set(h, "content-type", "text/csv; charset=utf-8".into());
    set(
        h,
        "content-disposition",
        "inline; filename=calldata.csv".into(),
    );
    set(h, "x-mpt-cache", cache.into());
    set(h, "x-mpt-last-call", text("lastCall"));
    set(h, "x-mpt-synced-at", text("syncedAt"));
    set(h, "x-mpt-missing-days", missing);
    res
}

/// GET /api/export-progress?job=…: job của Rust trả tại chỗ, job lạ hỏi Python (đồng bộ còn ở Python).
pub async fn export_progress(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let p = parse_qs(req.uri().query());
    let item = s
        .progress
        .lock()
        .ok()
        .and_then(|m| m.get(get(&p, "job")).map(|(v, _)| v.clone()));
    match item {
        Some(v) => json_response(&v, StatusCode::OK),
        None => forward(&s.backend, req).await,
    }
}
