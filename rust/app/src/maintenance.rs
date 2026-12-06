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

/// Kiểm tra mỗi 5 phút; chỉ sắp lại khi không có yêu cầu nào đang chạy và đã rảnh IDLE_FOR (ADR-013:
/// "vào lúc không đồng bộ"). Sắp lại DB thật mất 4-11 phút và chặn mọi yêu cầu, nên không chạy lúc mở app.
const CHECK_EVERY: Duration = Duration::from_secs(5 * 60);
const IDLE_FOR: Duration = Duration::from_secs(15 * 60);

/// Thời điểm yêu cầu gần nhất bắt đầu và số yêu cầu đang chạy (qua lớp chặn).
pub struct Activity {
    last: std::sync::Mutex<std::time::Instant>,
    running: std::sync::atomic::AtomicUsize,
}
impl Default for Activity {
    fn default() -> Self {
        Activity {
            last: std::sync::Mutex::new(std::time::Instant::now()),
            running: std::sync::atomic::AtomicUsize::new(0),
        }
    }
}
impl Activity {
    fn idle(&self) -> bool {
        self.running.load(std::sync::atomic::Ordering::SeqCst) == 0
            && self.last.lock().is_ok_and(|t| t.elapsed() >= IDLE_FOR)
    }
}
/// Giảm số yêu cầu đang chạy kể cả khi yêu cầu bị hủy giữa chừng.
struct Running<'a>(&'a Activity);
impl<'a> Running<'a> {
    fn start(a: &'a Activity) -> Self {
        a.running.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut t) = a.last.lock() {
            *t = std::time::Instant::now();
        }
        Running(a)
    }
}
impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0
            .running
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}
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

/// Tác vụ nền: mỗi CHECK_EVERY, nếu đến hạn và app đang rảnh thì sắp lại. MPT_AUTO_COMPACT=0 để tắt (bộ so dùng).
pub fn spawn_auto(s: Arc<AppState>) {
    if std::env::var("MPT_AUTO_COMPACT").is_ok_and(|v| v == "0") {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(CHECK_EVERY).await;
            if !s.activity.idle() {
                continue;
            }
            let st = s.clone();
            let due = tokio::task::spawn_blocking(move || due(&st))
                .await
                .unwrap_or(false);
            if due
                && s.activity.idle()
                && let Err(e) = run(s.clone()).await
            {
                eprintln!("Sắp lại DB thất bại: {e}");
            }
        }
    });
}

/// Lớp chặn: yêu cầu có thể đụng DB giữ khóa đọc trong lúc xử lý. Không qua khóa: file giao diện,
/// /api/maintenance (xem tiến độ), /api/export-progress (chỉ đọc bộ nhớ), /api/clientlog,
/// /api/db-compact (tự lấy khóa ghi, qua lớp này sẽ tự khóa chết).
pub async fn gate(State(s): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    // File giao diện không đụng DB: phải tải được ngay để hiện thông báo tiến độ.
    let path = request.uri().path();
    let free = matches!(
        path,
        "/" | "/mpt_filter.html"
            | "/dashboard"
            | "/api/maintenance"
            | "/api/export-progress"
            | "/api/db-compact"
            | "/api/clientlog"
            | "/login"
            | "/logout"
            | "/admin"
            | "/api/login"
            | "/api/logout"
            | "/api/me"
    ) || crate::static_files::ALLOWED.contains(&path);
    if free {
        return next.run(request).await;
    }
    let _busy = Running::start(&s.activity);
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
