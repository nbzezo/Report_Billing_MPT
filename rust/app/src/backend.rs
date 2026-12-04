//! Máy chủ Python chạy nền và việc chuyển tiếp yêu cầu sang nó (chỉ cho MPT_RUST_OFF, ADR-006).

use crate::Config;
use axum::body::Body;
use axum::extract::Request;
use axum::http::{HeaderName, StatusCode, header};
use axum::response::{IntoResponse, Response};
use std::time::Duration;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

pub struct Backend {
    port: u16,
    client: reqwest::Client,
    child: Mutex<Option<Child>>,
}

/// Header chỉ có nghĩa trên một chặng kết nối, không chuyển tiếp.
fn hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

impl Backend {
    pub async fn start(config: &Config, python: &str) -> Result<Backend, String> {
        // Cổng trống ngẫu nhiên cho máy chủ Python.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .map_err(|e| e.to_string())?
            .port();
        let script = config.root.join("scripts").join("mpt_dashboard_server.py");
        let child = Command::new(python)
            .arg(&script)
            .arg("--root")
            .arg(&config.root)
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .current_dir(&config.root)
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("{python}: {e}"))?;
        kill_with_parent(&child);
        let backend = Backend {
            port,
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| e.to_string())?,
            child: Mutex::new(Some(child)),
        };
        for _ in 0..600 {
            if tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_ok()
            {
                return Ok(backend);
            }
            if let Some(child) = backend.child.lock().await.as_mut()
                && let Ok(Some(status)) = child.try_wait()
            {
                return Err(format!("máy chủ Python đã thoát ({status})"));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err("máy chủ Python không mở cổng sau 60 giây".into())
    }

    pub async fn stop(&self) {
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.kill().await;
        }
    }
}

/// Gắn tiến trình con (và cháu: worker Node của Python) vào một Job Object "đóng là kill":
/// khi tiến trình Rust chết vì bất kỳ lý do gì (kể cả bị kill từ Task Manager), Windows đóng
/// handle job và kill luôn các tiến trình con, không để máy chủ Python mồ côi giữ cổng/DB.
#[cfg(windows)]
fn kill_with_parent(child: &Child) {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
    };
    let Some(handle) = child.raw_handle() else {
        return;
    };
    // SAFETY: các con trỏ null hợp lệ cho CreateJobObjectW (không tên, bảo mật mặc định);
    // `info` là struct POD khởi tạo về 0 rồi gán cờ, truyền đúng kích thước; `handle` là handle
    // tiến trình con còn sống do tokio giữ. Handle job cố ý không đóng: nó phải sống tới khi
    // tiến trình này kết thúc thì Windows mới đóng và kill tiến trình con.
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const info).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        AssignProcessToJobObject(job, handle as _);
    }
}
#[cfg(not(windows))]
fn kill_with_parent(_: &Child) {}

/// Chuyển nguyên yêu cầu (phương thức, đường dẫn, header kể cả Host, thân) sang Python
/// và trả nguyên phản hồi (không theo chuyển hướng, không giải nén).
pub async fn forward(backend: &Option<Backend>, request: Request) -> Response {
    let Some(backend) = backend else {
        return (
            StatusCode::BAD_GATEWAY,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            "MPT_RUST_OFF cần máy chủ Python: chạy kèm --python <python.exe> hoặc đặt MPT_PYTHON.",
        )
            .into_response();
    };
    let (parts, body) = request.into_parts();
    let path = parts.uri.path_and_query().map_or("/", |p| p.as_str());
    let body = match axum::body::to_bytes(body, usize::MAX).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let mut upstream = backend
        .client
        .request(
            parts.method,
            format!("http://127.0.0.1:{}{path}", backend.port),
        )
        .body(body);
    for (name, value) in &parts.headers {
        if !hop_by_hop(name) {
            upstream = upstream.header(name, value);
        }
    }
    match upstream.send().await {
        Ok(response) => {
            let mut out = Response::builder().status(response.status());
            for (name, value) in response.headers() {
                if !hop_by_hop(name) {
                    out = out.header(name, value);
                }
            }
            out.body(Body::from_stream(response.bytes_stream()))
                .unwrap_or_else(|e| {
                    (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
                })
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            format!("Máy chủ Python không trả lời: {e}"),
        )
            .into_response(),
    }
}
