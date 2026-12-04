//! Sắp lại DB tự động, có thông báo (ADR-010, ADR-013).
//!
//! Trong lúc sắp lại, mọi yêu cầu khác (kể cả chuyển tiếp sang Python) chờ ở khóa bảo trì,
//! nên không có ghi nào chen vào bảng đang chép. `/api/maintenance` không qua khóa để giao
//! diện hiện được tiến độ.

use crate::AppState;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
const WEEK_SECS: i64 = 7 * 24 * 60 * 60;

fn state_file(s: &AppState) -> std::path::PathBuf {
    s.root.join("data").join("compact-state.json")
}
fn now_iso() -> String {
    analytics::clock::now()
        .format("%Y-%m-%dT%H:%M:%S%:z")
        .to_string()
}

/// Chưa sắp lần nào (chưa có file trạng thái), quá 7 ngày, hoặc trang trống > 10%.
fn due(s: &AppState) -> bool {
    let last = std::fs::read_to_string(state_file(s))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| {
            v["lastCompactAt"]
                .as_str()
                .and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok())
        });
    match last {
        None => true,
        Some(at) => {
            analytics::clock::now().timestamp() - at.timestamp() > WEEK_SECS
                || s.store.needs_compact().unwrap_or(false)
        }
    }
}

fn set(s: &AppState, value: Value) {
    if let Ok(mut st) = s.compact_status.lock() {
        *st = value;
    }
}

/// Chạy một lần sắp lại: chờ các yêu cầu đang chạy xong, chặn yêu cầu mới tới khi xong.
pub async fn run(s: Arc<AppState>) -> Result<Value, String> {
    let _guard = s.maintenance.write().await;
    let started = now_iso();
    set(
        &s,
        json!({ "running": true, "step": "start", "startedAt": started }),
    );
    let worker = s.clone();
    let started_clone = started.clone();
    let result = tokio::task::spawn_blocking(move || {
        let step = |name: &str| {
            set(
                &worker,
                json!({ "running": true, "step": name, "startedAt": started_clone }),
            )
        };
        worker.store.compact(&step)
    })
    .await
    .map_err(|e| e.to_string())
    .and_then(|r| r.map_err(|e| e.to_string()));
    match &result {
        Ok(v) => {
            let _ = std::fs::write(
                state_file(&s),
                json!({ "lastCompactAt": now_iso(), "result": v }).to_string(),
            );
            set(
                &s,
                json!({ "running": false, "startedAt": started, "finishedAt": now_iso(), "result": v }),
            );
        }
        Err(e) => set(
            &s,
            json!({ "running": false, "startedAt": started, "finishedAt": now_iso(), "error": e }),
        ),
    }
    result
}

/// Tác vụ nền: kiểm tra lúc khởi động rồi mỗi 6 giờ. MPT_AUTO_COMPACT=0 để tắt (bộ so dùng).
pub fn spawn_auto(s: Arc<AppState>) {
    if std::env::var("MPT_AUTO_COMPACT").is_ok_and(|v| v == "0") {
        return;
    }
    tokio::spawn(async move {
        loop {
            if due(&s)
                && let Err(e) = run(s.clone()).await
            {
                eprintln!("Sắp lại DB thất bại: {e}");
            }
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

/// Lớp chặn: yêu cầu có thể đụng DB giữ khóa đọc trong lúc xử lý. Không qua khóa: file giao diện,
/// /api/maintenance (xem tiến độ), /api/clientlog, /api/db-compact (tự lấy khóa ghi, qua lớp này sẽ tự khóa chết).
pub async fn gate(State(s): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    // File giao diện không đụng DB: phải tải được ngay để hiện thông báo tiến độ.
    let path = request.uri().path();
    let free = matches!(
        path,
        "/" | "/mpt_filter.html"
            | "/dashboard"
            | "/api/maintenance"
            | "/api/db-compact"
            | "/api/clientlog"
    ) || crate::static_files::ALLOWED.contains(&path);
    if free {
        return next.run(request).await;
    }
    let _guard = s.maintenance.read().await;
    next.run(request).await
}

/// GET /api/maintenance: trạng thái sắp lại DB cho giao diện.
pub async fn status(State(s): State<Arc<AppState>>) -> Response {
    let v = s
        .compact_status
        .lock()
        .map(|v| v.clone())
        .unwrap_or(Value::Null);
    (
        StatusCode::OK,
        [("content-type", "application/json; charset=utf-8")],
        v.to_string(),
    )
        .into_response()
}

/// POST /api/db-compact (nút "Thu gọn DB"): chạy ngay, trả {beforeBytes, afterBytes}.
pub async fn compact_now(State(s): State<Arc<AppState>>) -> Response {
    match run(s).await {
        Ok(v) => (
            StatusCode::OK,
            [("content-type", "application/json; charset=utf-8")],
            v.to_string(),
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            [("content-type", "application/json; charset=utf-8")],
            json!({ "error": e }).to_string(),
        )
            .into_response(),
    }
}
