//! Phục vụ file giao diện (= SimpleHTTPRequestHandler + is_allowed_static_path của bản Python).

use crate::AppState;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use std::sync::Arc;
use std::time::SystemTime;

pub const DASHBOARD_FILE: &str = "V2_0_Call_Dashboard_MPT.html";
/// Các file giao diện được phép tải (is_allowed_static_path).
pub const ALLOWED: [&str; 8] = [
    "/V2_0_Call_Dashboard_MPT.html",
    "/dashboard-core.js",
    "/dashboard.css",
    "/dashboard-csv-worker.js",
    "/vendor/plotly-2.24.2.min.js",
    "/vendor/UbuntuSans-variable.woff2",
    "/vendor/NotoSans-vietnamese.woff2",
    "/favicon.ico",
];

/// = guess_type của DashboardHandler (mimetypes của Python trên Windows cho phần còn lại).
fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "woff2" => "font/woff2",
        "js" => "application/javascript",
        "css" => "text/css",
        "ico" => "image/x-icon",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

/// = send_error(code, message) của http.server: trang HTML mặc định.
pub fn error_page(status: StatusCode, message: Option<&str>) -> Response {
    let (phrase, explain) = match status.as_u16() {
        404 => ("Not Found", "Nothing matches the given URI"),
        403 => (
            "Forbidden",
            "Request forbidden -- authorization will not help",
        ),
        501 => ("Not Implemented", "Server does not support this operation"),
        _ => (status.canonical_reason().unwrap_or(""), ""),
    };
    let message = message.unwrap_or(phrase);
    let body = format!(
        "<!DOCTYPE HTML>\n<html lang=\"en\">\n    <head>\n        <meta charset=\"utf-8\">\n        <title>Error response</title>\n    \
        </head>\n    <body>\n        <h1>Error response</h1>\n        <p>Error code: {}</p>\n        <p>Message: {}.</p>\n        \
        <p>Error code explanation: {} - {}.</p>\n    </body>\n</html>\n",
        status.as_u16(),
        html_escape(message),
        status.as_u16(),
        explain
    );
    (
        status,
        [
            (header::CONTENT_TYPE, "text/html;charset=utf-8"),
            (header::CONNECTION, "close"),
        ],
        body,
    )
        .into_response()
}
fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Đường dẫn/phương thức không có route: như do_GET/do_POST/do_DELETE của bản Python (404) và
/// http.server với phương thức khác (501). HEAD không có file: 404 (ADR-020).
pub async fn not_routed(method: axum::http::Method) -> Response {
    use axum::http::Method;
    if [Method::GET, Method::HEAD, Method::POST, Method::DELETE].contains(&method) {
        error_page(StatusCode::NOT_FOUND, None)
    } else {
        error_page(
            StatusCode::NOT_IMPLEMENTED,
            Some(&format!("Unsupported method ('{method}')")),
        )
    }
}

/// email.utils.formatdate(usegmt=True)
fn http_date(t: SystemTime) -> String {
    let dt: chrono::DateTime<chrono::Utc> = t.into();
    dt.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

/// GET / và các file giao diện được phép.
pub async fn serve(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let path = if req.uri().path() == "/" {
        format!("/{DASHBOARD_FILE}")
    } else {
        req.uri().path().to_string()
    };
    let file = s.root.join(path.trim_start_matches('/'));
    let Ok(meta) = std::fs::metadata(&file) else {
        return error_page(StatusCode::NOT_FOUND, Some("File not found"));
    };
    let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    // = send_head: If-Modified-Since (khi không có If-None-Match) -> 304.
    let ims = req
        .headers()
        .get(header::IF_MODIFIED_SINCE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| chrono::DateTime::parse_from_rfc2822(v).ok());
    if req.headers().get(header::IF_NONE_MATCH).is_none()
        && let Some(ims) = ims
    {
        let secs = modified
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64);
        if secs <= ims.timestamp() {
            return StatusCode::NOT_MODIFIED.into_response();
        }
    }
    let Ok(bytes) = tokio::fs::read(&file).await else {
        return error_page(StatusCode::NOT_FOUND, Some("File not found"));
    };
    let mut res = Response::new(Body::from(bytes));
    let h = res.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type(&path)),
    );
    if let Ok(v) = HeaderValue::from_str(&http_date(modified)) {
        h.insert(header::LAST_MODIFIED, v);
    }
    res
}

/// GET /mpt_filter.html -> 308 về trang chủ.
pub async fn legacy_page() -> Response {
    (StatusCode::PERMANENT_REDIRECT, [(header::LOCATION, "/")]).into_response()
}

/// GET /dashboard?csv=… -> 302 /?csv=… (= handle_dashboard).
pub async fn dashboard(req: Request) -> Response {
    let qs = req.uri().query().unwrap_or("");
    let mut csv_url = qs
        .split('&')
        .find_map(|part| part.strip_prefix("csv="))
        .map(|v| {
            // urllib.parse.unquote: giải %xx, KHÔNG đổi '+' thành khoảng trắng.
            percent_decode(v)
        })
        .unwrap_or_default();
    if csv_url.is_empty() {
        let pairs: Vec<(String, String)> = {
            let mut last: Vec<(String, String)> = Vec::new();
            for (k, v) in form_urlencoded::parse(qs.as_bytes()) {
                if v.is_empty() {
                    continue;
                }
                match last.iter_mut().find(|(key, _)| *key == k) {
                    Some(e) => e.1 = v.into_owned(),
                    None => last.push((k.into_owned(), v.into_owned())),
                }
            }
            last
        };
        csv_url = format!(
            "/api/calldata.csv?{}",
            form_urlencoded::Serializer::new(String::new())
                .extend_pairs(pairs)
                .finish()
        );
    }
    // urllib.parse.quote(csv_url, safe=""): chỉ giữ chữ, số và _.-~
    let encoded: String = csv_url
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"_.-~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    (
        StatusCode::FOUND,
        [(header::LOCATION, format!("/?csv={encoded}"))],
    )
        .into_response()
}
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |i: usize| b.get(i).and_then(|c| (*c as char).to_digit(16));
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && let (Some(h), Some(l)) = (hex(i + 1), hex(i + 2))
        {
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
