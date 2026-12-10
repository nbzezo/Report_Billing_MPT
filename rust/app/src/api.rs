//! API dữ liệu trả lời tại chỗ bằng Rust (đợt 1). Mỗi handler làm đúng như handler cùng tên
//! trong legacy/scripts/mpt_dashboard_server.py.

use crate::AppState;
use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use serde_json::{Map, Value, json};
use std::sync::Arc;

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

/// = {k: v[-1] for k, v in parse_qs(query).items()} (bỏ giá trị rỗng, giá trị sau thắng).
pub(crate) fn parse_qs(query: Option<&str>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in form_urlencoded::parse(query.unwrap_or("").as_bytes()) {
        if !v.is_empty() {
            out.insert(k.into_owned(), Value::String(v.into_owned()));
        }
    }
    out
}
pub(crate) fn get<'a>(p: &'a Map<String, Value>, k: &str) -> &'a str {
    p.get(k).and_then(Value::as_str).unwrap_or("")
}
/// = _json_query_value(query, key, default)
fn json_query(p: &Map<String, Value>, k: &str, default: Value) -> Value {
    match get(p, k) {
        "" => default,
        raw => serde_json::from_str(raw).unwrap_or(default),
    }
}

pub(crate) fn json_response(value: &Value, status: StatusCode) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
        value.to_string(),
    )
        .into_response()
}
/// = error_response(exc, status): {"error": message}
pub(crate) fn error_response(message: impl Into<String>, status: StatusCode) -> Response {
    let message = message.into();
    let message = if message.is_empty() {
        "Không thể xử lý yêu cầu. Vui lòng thử lại.".to_string()
    } else {
        message
    };
    json_response(&json!({ "error": message }), status)
}

impl AppState {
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
        tokio::task::spawn_blocking(move || {
            // Bảng chi tiết bằng SQL không cần dataset: không xếp hàng sau cube đang tính (đo: 26 s -> < 1 s).
            if message.get("op").and_then(Value::as_str) == Some("detail")
                && let Some(result) = analytics::detail_sql(&message)
            {
                return result.map_err(|e| e.to_string());
            }
            worker.analytics.blocking_lock().handle(&message)
        })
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
    s.progress(&job, 0, 1, "", Some("prepare"), Some(5));
    let mut sync_params = p.clone();
    if let Some(v) = sync_params.remove("sync_account_id") {
        sync_params.insert("account_id".into(), v);
    }
    p.remove("sync_account_id");
    let synced = match crate::sync::sync_calldata(&s, &sync_params, &job, &sync).await {
        Ok(c) => c,
        Err(e) => return error_response(e, StatusCode::BAD_GATEWAY),
    };
    let cache = synced.cache;
    s.progress(&job, 0, 1, "", Some("analytics"), Some(58));
    let mut extra = Map::new();
    extra.insert("cubeParams".into(), cube_params(&p));
    extra.insert("previewLimit".into(), json!(5000));
    extra.insert("refreshFrom".into(), json!(synced.refresh_from));
    extra.insert("refreshTo".into(), json!(synced.refresh_to));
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
        for k in ["lastCall", "syncedAt", "missingDays", "missingAccounts"] {
            meta.insert(k.into(), summary[k].clone());
        }
    }
    s.progress(&job, 1, 1, "", Some("finalize"), Some(92));
    json_response(&result, StatusCode::OK)
}

/// GET /api/report-cube
pub async fn report_cube(State(s): State<Arc<AppState>>, req: Request) -> Response {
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
        (Some(o), Some(l)) => (o.max(0), (if l == 0 { 25 } else { l }).clamp(1, 200)),
        // ADR-020: câu lỗi riêng thay cho chữ ValueError của int() bên Python.
        _ => {
            return error_response(
                "offset và limit phải là số nguyên.",
                StatusCode::BAD_GATEWAY,
            );
        }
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

/// Thân JSON như read_json_body: rỗng = {}; lỗi = phản hồi lỗi với mã của handler (413 khi quá lớn).
/// JSON hỏng hoặc không phải object: câu lỗi riêng của bản Rust (ADR-020).
pub(crate) async fn json_body(
    req: Request,
    status: StatusCode,
) -> Result<Map<String, Value>, Response> {
    let (parts, body) = req.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, MAX_JSON_BODY_BYTES + 1).await else {
        return Err(error_response(
            "JSON request vượt giới hạn 2 MB.",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    };
    if bytes.is_empty() {
        return Ok(Map::new());
    }
    if bytes.len() > MAX_JSON_BODY_BYTES {
        return Err(error_response(
            "JSON request vượt giới hạn 2 MB.",
            StatusCode::PAYLOAD_TOO_LARGE,
        ));
    }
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
    if !ok_type {
        return Err(error_response(
            "Content-Type phải là application/json.",
            status,
        ));
    }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(o)) => Ok(o),
        Ok(_) => Err(error_response(
            "Dữ liệu gửi lên phải là một object JSON.",
            status,
        )),
        Err(e) => Err(error_response(format!("JSON không hợp lệ: {e}"), status)),
    }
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
    let payload = match json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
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
    let payload = match json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let (Some(offset), Some(limit)) = (
        body_int(&payload, "offset", 0),
        body_int(&payload, "limit", 5000),
    ) else {
        return error_response(
            "offset và limit phải là số nguyên.",
            StatusCode::BAD_REQUEST,
        );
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
    let p = parse_qs(req.uri().query());
    let (profile, light) = (get(&p, "profile_id").to_string(), get(&p, "light") == "1");
    let st = s.clone();
    match tokio::task::spawn_blocking(move || st.store.status(&profile, light)).await {
        Ok(Ok(v)) => json_response(&v, StatusCode::OK),
        Ok(Err(e)) => error_response(e.to_string(), StatusCode::BAD_GATEWAY),
        Err(e) => error_response(e.to_string(), StatusCode::BAD_GATEWAY),
    }
}

/// GET /api/calldata.csv
pub async fn calldata_csv(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let mut p = parse_qs(req.uri().query());
    let job = p
        .remove("job_id")
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default();
    let sync = p
        .remove("sync")
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_else(|| "auto".into());
    let mut sync_params = p.clone();
    if let Some(v) = sync_params.remove("sync_account_id") {
        sync_params.insert("account_id".into(), v);
    }
    p.remove("sync_account_id");
    let cache = match crate::sync::sync_calldata(&s, &sync_params, &job, &sync).await {
        Ok(c) => c.cache,
        Err(e) => return error_response(e, StatusCode::BAD_GATEWAY),
    };
    let accounts: Vec<String> = get(&p, "account_id")
        .split(',')
        .filter(|x| !x.is_empty() && *x != "0")
        .map(String::from)
        .collect();
    let st = s.clone();
    let (p_summary, p_csv) = (p.clone(), p);
    let summary = match tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let scopes = st.scopes(get(&p_summary, "profile_id"), accounts)?;
        st.store.scope_summary(&p_summary, &scopes)
    })
    .await
    {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return error_response(e, StatusCode::BAD_GATEWAY),
        Err(e) => return error_response(e.to_string(), StatusCode::BAD_GATEWAY),
    };
    // Gửi CSV theo khúc: lỗi truy vấn (trước khúc đầu) vẫn thành 502 như cũ; lỗi giữa chừng thì ngắt kết nối.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<Bytes, String>>(8);
    let st = s.clone();
    tokio::task::spawn_blocking(move || {
        let result = st.store.csv_stream(&p_csv, &mut |chunk| {
            tx.blocking_send(Ok(Bytes::from(chunk))).is_ok()
        });
        if let Err(e) = result {
            let _ = tx.blocking_send(Err(e.to_string()));
        }
    });
    let first = match rx.recv().await {
        Some(Ok(b)) => b,
        Some(Err(e)) => return error_response(e, StatusCode::BAD_GATEWAY),
        None => return error_response("", StatusCode::BAD_GATEWAY),
    };
    let rest = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|item| (item.map_err(std::io::Error::other), rx))
    });
    let body =
        futures_util::stream::once(async move { Ok::<_, std::io::Error>(first) }).chain(rest);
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
    let mut res = Response::new(Body::from_stream(body));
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

/// GET /api/export-progress?job=…: mọi job có tiến độ (đồng bộ, gateway, sự kiện CID) đều chạy ở Rust.
pub async fn export_progress(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let p = parse_qs(req.uri().query());
    let item = s
        .progress
        .lock()
        .ok()
        .and_then(|m| m.get(get(&p, "job")).map(|(v, _)| v.clone()));
    json_response(&item.unwrap_or_else(|| json!({})), StatusCode::OK)
}
