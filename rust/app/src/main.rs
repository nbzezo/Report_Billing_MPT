//! Cửa trước Rust của MPT Call Dashboard (ADR-006): nhận mọi yêu cầu trên cổng của ứng
//! dụng. Phần đã chuyển sang Rust trả lời tại chỗ; phần chưa chuyển được chuyển tiếp
//! nguyên vẹn sang máy chủ Python (`scripts/mpt_dashboard_server.py`) chạy nền trên một
//! cổng riêng, nên ứng dụng dùng được ở mọi bước của đợt chuyển đổi.
//!
//! Dùng: mpt-dashboard [--root <thư mục>] [--host 127.0.0.1] [--port 8787] [--python <python.exe>]
//! Biến môi trường MPT_RUST_OFF=route1,route2: buộc các phần đã chuyển quay về bản Python
//! ("mpt" = mọi phần kết nối MPT của đợt 2: profile, tài khoản, đồng bộ, gateway, sự kiện CID;
//! "ai" = cấu hình AI, hỏi AI, phân tích rủi ro của đợt 3).
//! `mpt-dashboard --risk-json <file>`: chỉ chạy phân tích rủi ro trên một file đầu vào rồi in JSON (bộ so).

mod ai_api;
mod api;
mod backend;
mod cid_events;
mod gateway;
mod ingest;
mod llm;
mod maintenance;
mod mpt;
mod mpt_api;
mod profiles;
mod prompts;
mod pycsv;
mod risk;
mod static_files;
mod store;
mod sync;

use axum::Router;
use axum::extract::{Request, State};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{MethodRouter, get, post};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

/// Trạng thái dùng chung của cửa trước.
pub struct AppState {
    pub backend: backend::Backend,
    pub root: PathBuf,
    pub store: store::Store,
    /// Phần phân tích chạy trong tiến trình (ADR-012); một yêu cầu mỗi lúc như AnalyticsWorker của Python.
    pub analytics: tokio::sync::Mutex<analytics::Worker>,
    /// Tiến độ các job do Rust xử lý (export-progress).
    pub progress: std::sync::Mutex<HashMap<String, (serde_json::Value, Instant)>>,
    pub last_cleanup: std::sync::Mutex<Instant>,
    /// MPT_RUST_OFF: các phần buộc quay về bản Python.
    pub off: HashSet<String>,
    /// Khóa bảo trì: yêu cầu giữ khóa đọc, sắp lại DB giữ khóa ghi (ADR-013).
    pub maintenance: tokio::sync::RwLock<()>,
    pub compact_status: std::sync::Mutex<serde_json::Value>,
    /// Kết nối MPT đã lưu (config/profiles.json, mật khẩu mã hóa).
    pub profiles: profiles::ProfileStore,
    /// Máy khách MPT, chế độ chiều gọi, khóa đồng bộ theo profile.
    pub mpt: sync::MptState,
    /// Cấu hình AI (config/llm_config.json).
    pub llm: llm::LlmConfig,
    /// Kết quả phân tích rủi ro gần đây: (khóa, lúc tính, kết quả), cũ nhất đứng đầu.
    pub risk_cache: std::sync::Mutex<Vec<(String, Instant, serde_json::Value)>>,
}

/// = reject_cross_site_request của bản Python: yêu cầu khác site để Python trả trang 403.
async fn same_site_only(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let cross = {
        let headers = request.headers();
        let header = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string()
        };
        let origin_host = header("origin")
            .split("://")
            .nth(1)
            .unwrap_or("")
            .split('/')
            .next()
            .unwrap_or("")
            .to_string();
        header("sec-fetch-site").eq_ignore_ascii_case("cross-site")
            || (!header("origin").is_empty() && origin_host != header("host"))
    };
    if cross {
        backend::forward(&state.backend, request).await
    } else {
        next.run(request).await
    }
}

/// MPT_RUST_OFF=mpt: các route đợt 2 quay về bản Python.
async fn mpt_switch(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    if state.off.contains("mpt") {
        backend::forward(&state.backend, request).await
    } else {
        next.run(request).await
    }
}

/// MPT_RUST_OFF=ai: cấu hình AI, hỏi AI, phân tích rủi ro quay về bản Python.
async fn ai_switch(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    if state.off.contains("ai") {
        backend::forward(&state.backend, request).await
    } else {
        next.run(request).await
    }
}

/// = end_headers() của bản Python: mọi phản hồi đều có ba header này.
async fn security_headers(mut response: Response) -> Response {
    use axum::http::HeaderValue;
    let h = response.headers_mut();
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    h.insert(
        "content-security-policy",
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    response
}

/// Route Rust cho một phương thức; HEAD và phương thức khác đi sang Python như bản cũ.
fn native(handler: MethodRouter<Arc<AppState>>) -> MethodRouter<Arc<AppState>> {
    MethodRouter::new()
        .head(backend::proxy)
        .merge(handler)
        .fallback(backend::proxy)
}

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
            "--port" => {
                config.port = value()?
                    .parse()
                    .map_err(|_| "cổng không hợp lệ".to_string())?
            }
            "--python" => config.python = value()?,
            other => return Err(format!("tham số lạ: {other}")),
        }
    }
    // Đường dẫn tuyệt đối: máy chủ Python và worker Node của nó ghép đường dẫn từ root
    // (require(path.join(root, 'dashboard-core.js')) với root "." thành tên gói -> Node thoát ngay).
    config.root =
        std::path::absolute(&config.root).map_err(|e| format!("--root không hợp lệ: {e}"))?;
    // Như create_server của bản Python: chỉ nghe trên localhost.
    if !matches!(config.host.as_str(), "127.0.0.1" | "localhost" | "::1") {
        return Err("Dashboard chỉ được phép lắng nghe trên localhost.".into());
    }
    Ok(config)
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() == 3 && args[1] == "--risk-json" {
        match ai_api::risk_cli(&args[2]) {
            Ok(out) => println!("{out}"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }
    let config = match parse_args() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    let backend = match backend::Backend::start(&config).await {
        Ok(b) => b,
        Err(e) => {
            eprintln!("Không khởi động được máy chủ Python: {e}");
            std::process::exit(1);
        }
    };
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get().min(8));
    let state = Arc::new(AppState {
        backend,
        store: store::Store::new(&config.root),
        root: config.root.clone(),
        analytics: tokio::sync::Mutex::new(analytics::Worker::new(threads)),
        progress: std::sync::Mutex::new(HashMap::new()),
        last_cleanup: std::sync::Mutex::new(Instant::now()),
        maintenance: tokio::sync::RwLock::new(()),
        compact_status: std::sync::Mutex::new(serde_json::json!({ "running": false })),
        profiles: profiles::ProfileStore::new(&config.root),
        mpt: sync::MptState::default(),
        llm: llm::LlmConfig::new(&config.root),
        risk_cache: std::sync::Mutex::new(Vec::new()),
        off: std::env::var("MPT_RUST_OFF")
            .unwrap_or_default()
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
    });
    let mut rust_routes = Router::new()
        .route("/", native(get(static_files::serve)))
        .route("/mpt_filter.html", native(get(static_files::legacy_page)))
        .route("/dashboard", native(get(static_files::dashboard)));
    for path in static_files::ALLOWED {
        rust_routes = rust_routes.route(path, native(get(static_files::serve)));
    }
    let mpt_routes = Router::new()
        .route(
            "/api/profiles",
            native(
                get(mpt_api::profiles_get)
                    .post(mpt_api::profiles_post)
                    .delete(mpt_api::profiles_delete),
            ),
        )
        .route(
            "/api/accounts",
            native(get(mpt_api::accounts_get).post(mpt_api::accounts_post)),
        )
        .route(
            "/api/account-names",
            native(get(mpt_api::account_names_get).post(mpt_api::account_names_post)),
        )
        .route("/api/clientlog", native(post(mpt_api::clientlog)))
        .route("/api/cid-events", native(get(mpt_api::cid_events)))
        .route(
            "/api/gateway-map",
            native(get(mpt_api::gateway_map_get).post(mpt_api::gateway_map_post)),
        )
        .route("/api/gateway-cids", native(get(mpt_api::gateway_cids)))
        .route("/api/gateway-sync", native(get(mpt_api::gateway_sync)))
        .route(
            "/api/gateway-automap",
            native(get(mpt_api::gateway_automap)),
        )
        .route_layer(middleware::from_fn_with_state(state.clone(), mpt_switch));
    let ai_routes = Router::new()
        .route(
            "/api/llm-config",
            native(get(ai_api::llm_config_get).post(ai_api::llm_config_post)),
        )
        .route(
            "/api/llm-config/test",
            native(post(ai_api::llm_config_test)),
        )
        .route("/api/llm-ask", native(post(ai_api::llm_ask)))
        .route("/api/risk-analysis", native(post(ai_api::risk_analysis)))
        .route_layer(middleware::from_fn_with_state(state.clone(), ai_switch));
    let rust_routes = rust_routes
        .merge(mpt_routes)
        .merge(ai_routes)
        .route("/api/report-bundle", native(get(api::report_bundle)))
        .route("/api/report-cube", native(get(api::report_cube)))
        .route("/api/call-details", native(get(api::call_details)))
        .route("/api/data-status", native(get(api::data_status)))
        .route("/api/calldata.csv", native(get(api::calldata_csv)))
        .route("/api/export-progress", native(get(api::export_progress)))
        .route("/api/billing-report", native(post(api::billing_report)))
        .route("/api/billing-detail", native(post(api::billing_detail)))
        .route("/api/db-compact", native(post(maintenance::compact_now)))
        .route("/api/maintenance", native(get(maintenance::status)))
        .route_layer(middleware::map_response(security_headers))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            same_site_only,
        ));
    let app = rust_routes
        .fallback(backend::proxy)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            maintenance::gate,
        ))
        .with_state(state.clone());
    // Python đã tự chuyển đổi mật khẩu cũ khi khởi động; bước này dành cho lúc không còn Python.
    if let Err(e) = state.profiles.migrate() {
        eprintln!("Không chuyển đổi được config/profiles.json: {e}");
    }
    maintenance::spawn_auto(state.clone());
    let addr: SocketAddr = match format!(
        "{}:{}",
        if config.host == "localhost" {
            "127.0.0.1"
        } else {
            &config.host
        },
        config.port
    )
    .parse()
    {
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
    state.backend.stop().await;
}
