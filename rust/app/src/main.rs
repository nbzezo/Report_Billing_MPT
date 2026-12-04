//! Cửa trước Rust của MPT Call Dashboard (ADR-006): nhận mọi yêu cầu trên cổng của ứng
//! dụng. Phần đã chuyển sang Rust trả lời tại chỗ; phần chưa chuyển được chuyển tiếp
//! nguyên vẹn sang máy chủ Python (`scripts/mpt_dashboard_server.py`) chạy nền trên một
//! cổng riêng, nên ứng dụng dùng được ở mọi bước của đợt chuyển đổi.
//!
//! Dùng: mpt-dashboard [--root <thư mục>] [--host 127.0.0.1] [--port 8787] [--python <python.exe>]
//! Biến môi trường MPT_RUST_OFF=route1,route2: buộc các phần đã chuyển quay về bản Python.

mod backend;

use axum::Router;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

pub struct Config {
    pub root: PathBuf,
    pub host: String,
    pub port: u16,
    pub python: String,
}

fn parse_args() -> Result<Config, String> {
    let mut config = Config {
        root: std::env::current_dir().map_err(|e| e.to_string())?,
        host: "127.0.0.1".into(),
        port: 8787,
        python: std::env::var("MPT_PYTHON").unwrap_or_else(|_| "python".into()),
    };
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or(format!("thiếu giá trị cho {flag}"));
        match flag.as_str() {
            "--root" => config.root = PathBuf::from(value()?),
            "--host" => config.host = value()?,
            "--port" => config.port = value()?.parse().map_err(|_| "cổng không hợp lệ".to_string())?,
            "--python" => config.python = value()?,
            other => return Err(format!("tham số lạ: {other}")),
        }
    }
    // Như create_server của bản Python: chỉ nghe trên localhost.
    if !matches!(config.host.as_str(), "127.0.0.1" | "localhost" | "::1") {
        return Err("Dashboard chỉ được phép lắng nghe trên localhost.".into());
    }
    Ok(config)
}

#[tokio::main]
async fn main() {
    let config = match parse_args() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    let backend = match backend::Backend::start(&config).await {
        Ok(b) => Arc::new(b),
        Err(e) => {
            eprintln!("Không khởi động được máy chủ Python: {e}");
            std::process::exit(1);
        }
    };
    let app = Router::new().fallback(backend::proxy).with_state(backend.clone());
    let addr: SocketAddr = match format!("{}:{}", if config.host == "localhost" { "127.0.0.1" } else { &config.host }, config.port).parse() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Không mở được cổng {addr}: {e}");
            std::process::exit(1);
        }
    };
    println!("Filter page: http://{}:{}/", config.host, config.port);
    println!("Press Ctrl+C to stop.");
    let served = axum::serve(listener, app).with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    });
    if let Err(e) = served.await {
        eprintln!("{e}");
    }
    backend.stop().await;
}
