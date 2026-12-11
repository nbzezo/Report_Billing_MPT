//! MPT Call Dashboard bằng Rust: máy chủ HTTP của ứng dụng và cửa sổ ứng dụng.
//!
//! Không có `--port` (bấm đúp exe): chế độ ứng dụng như `legacy/scripts/mpt_dashboard_app.py`:
//! thư mục gốc là thư mục chứa exe, máy chủ nghe trên cổng ngẫu nhiên, mở cửa sổ Edge/Chrome
//! `--app` rồi thoát khi cửa sổ đóng. Có `--port`: chỉ chạy máy chủ (bộ so, dùng thử).
//!
//! Dùng: mpt-dashboard [--root <thư mục>] [--host 127.0.0.1] [--port 8787]
//! `mpt-dashboard --serve [--host 0.0.0.0] [--port 8787]`: máy chủ nhiều người dùng, bắt buộc đăng nhập (users.rs).
//! `mpt-dashboard --add-admin <tên>`: tạo/đặt lại admin, mật khẩu lấy từ biến MPT_ADMIN_PASSWORD hoặc dòng đầu stdin.
//! `mpt-dashboard --risk-json <file>`: chỉ chạy phân tích rủi ro trên một file đầu vào rồi in JSON (bộ so).

#![cfg_attr(windows, windows_subsystem = "windows")]

mod ai_api;
mod api;
mod cid_events;
mod gateway;
mod ingest;
mod launcher;
mod llm;
mod maintenance;
mod mpt;
mod mpt_api;
mod profiles;
mod prompts;
mod pycsv;
mod risk;
mod sqli;
mod static_files;
mod store;
mod sync;
mod update;
mod users;

use axum::Router;
use axum::extract::Request;
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{MethodRouter, get, post};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

/// `--serve`: số dataset phân tích giữ trong RAM (ADR-025).
const SERVE_DATASETS: usize = 3;
/// `--serve`: tổng số dòng tối đa của các dataset giữ trong RAM (~330 MB / 1 triệu dòng, đo 12/2026).
const SERVE_DATASET_ROWS: usize = 6_000_000;

/// Trạng thái dùng chung của cửa trước.
pub struct AppState {
    /// Chế độ ứng dụng (exe bấm đúp): mới được tự cập nhật.
    pub packaged: bool,
    pub root: PathBuf,
    pub store: store::Store,
    /// Phần phân tích chạy trong tiến trình (ADR-012). Không có khoá chung: yêu cầu trên các
    /// dataset khác nhau chạy song song, cùng dataset thì lần lượt (ADR-025).
    pub analytics: analytics::Worker,
    /// Tiến độ các job do Rust xử lý (export-progress).
    pub progress: std::sync::Mutex<HashMap<String, (serde_json::Value, Instant)>>,
    pub last_cleanup: std::sync::Mutex<Instant>,
    /// Khóa bảo trì: yêu cầu giữ khóa đọc, sắp lại DB giữ khóa ghi (ADR-013).
    pub maintenance: tokio::sync::RwLock<()>,
    pub compact_status: std::sync::Mutex<serde_json::Value>,
    /// Hoạt động gần nhất qua lớp chặn (lúc bắt đầu yêu cầu cuối, số yêu cầu đang chạy): chỉ tự sắp lại DB khi rảnh.
    pub activity: maintenance::Activity,
    /// Kết nối MPT đã lưu (config/profiles.json, mật khẩu mã hóa).
    pub profiles: profiles::ProfileStore,
    /// Máy khách MPT, chế độ chiều gọi, khóa đồng bộ theo profile.
    pub mpt: sync::MptState,
    /// Cấu hình AI (config/llm_config.json).
    pub llm: llm::LlmConfig,
    /// Kết quả phân tích rủi ro gần đây: (khóa, lúc tính, kết quả), cũ nhất đứng đầu.
    pub risk_cache: std::sync::Mutex<Vec<(String, Instant, serde_json::Value)>>,
    /// Chế độ máy chủ (`--serve`): tài khoản đăng nhập; None = ứng dụng một người, không đăng nhập.
    pub users: Option<users::Users>,
}

/// = reject_cross_site_request của bản Python: yêu cầu khác site nhận trang 403.
async fn same_site_only(request: Request, next: Next) -> Response {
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
        static_files::error_page(axum::http::StatusCode::FORBIDDEN, None)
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

/// Route cho một phương thức (GET kèm luôn HEAD); phương thức khác nhận trang lỗi như http.server.
fn native(handler: MethodRouter<Arc<AppState>>) -> MethodRouter<Arc<AppState>> {
    handler.fallback(static_files::not_routed)
}

pub struct Config {
    pub root: PathBuf,
    pub host: String,
    pub port: u16,
    /// Không có `--port`: chế độ ứng dụng.
    pub app: bool,
    /// `--serve`: nhiều người dùng qua mạng, bắt buộc đăng nhập.
    pub serve: bool,
    pub add_admin: Option<String>,
}

fn parse_args() -> Result<Config, String> {
    let mut config = Config {
        root: PathBuf::new(),
        host: "127.0.0.1".into(),
        port: 0,
        app: true,
        serve: false,
        add_admin: None,
    };
    let mut root = None;
    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or(format!("thiếu giá trị cho {flag}"));
        match flag.as_str() {
            "--root" => root = Some(PathBuf::from(value()?)),
            "--host" => config.host = value()?,
            "--serve" => {
                config.serve = true;
                config.app = false;
                if config.port == 0 {
                    config.port = 8787;
                }
            }
            "--add-admin" => {
                config.app = false;
                config.add_admin = Some(value()?);
            }
            "--port" => {
                config.app = false;
                config.port = value()?
                    .parse()
                    .map_err(|_| "cổng không hợp lệ".to_string())?
            }
            other => return Err(format!("tham số lạ: {other}")),
        }
    }
    // Đường dẫn tuyệt đối cho thư mục gốc. Chế độ ứng dụng: thư mục chứa exe (= app_root() của bản đóng gói); dùng thử: thư mục hiện tại.
    let root = match root {
        Some(r) => r,
        None if config.app => std::env::current_exe()
            .map_err(|e| e.to_string())?
            .parent()
            .map(PathBuf::from)
            .unwrap_or_default(),
        None => std::env::current_dir().map_err(|e| e.to_string())?,
    };
    config.root = std::path::absolute(&root).map_err(|e| format!("--root không hợp lệ: {e}"))?;
    // Như create_server của bản Python: chỉ nghe trên localhost; nghe mạng chỉ khi có đăng nhập (--serve).
    if !config.serve && !matches!(config.host.as_str(), "127.0.0.1" | "localhost" | "::1") {
        return Err("Dashboard chỉ được phép lắng nghe trên localhost.".into());
    }
    Ok(config)
}

/// Khóa độc quyền `data/.server.lock`; đã có tiến trình khác giữ thì báo lỗi. Hệ thống tệp không hỗ trợ khóa thì bỏ qua.
fn lock_data_dir(root: &std::path::Path) -> Result<Option<std::fs::File>, String> {
    let dir = root.join("data");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Không tạo được {}: {e}", dir.display()))?;
    let file = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(".server.lock"))
        .map_err(|e| e.to_string())?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Err(format!(
            "Một máy chủ khác đang dùng dữ liệu ở {}. Tắt nó trước rồi mở lại.",
            dir.display()
        )),
        Err(std::fs::TryLockError::Error(_)) => Ok(None),
    }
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
    if let Some(name) = &config.add_admin {
        let password = std::env::var("MPT_ADMIN_PASSWORD").unwrap_or_else(|_| {
            let mut line = String::new();
            let _ = std::io::stdin().read_line(&mut line);
            line.trim_end_matches(['\r', '\n']).to_string()
        });
        match users::Users::open(&config.root).and_then(|u| u.ensure_admin(name, &password)) {
            Ok(_) => println!("Đã lưu admin {name} trong config/users.sqlite3."),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }
    let users = if config.serve {
        match users::Users::open(&config.root).and_then(|u| u.count().map(|n| (u, n))) {
            Ok((_, 0)) => {
                eprintln!(
                    "Chưa có admin. Chạy trước: mpt-dashboard --add-admin <tên> (mật khẩu trong MPT_ADMIN_PASSWORD)."
                );
                std::process::exit(2);
            }
            Ok((u, _)) => Some(u),
            Err(e) => {
                eprintln!("Không mở được config/users.sqlite3: {e}");
                std::process::exit(2);
            }
        }
    } else {
        None
    };
    if config.app && !launcher::single_instance() {
        launcher::message(&format!("{} đang chạy rồi.", launcher::APP_TITLE), false);
        return;
    }
    // Hai máy chủ trên cùng một DB tranh khóa ghi ("database is locked"): giữ khóa file suốt đời tiến trình.
    let _data_lock = match lock_data_dir(&config.root) {
        Ok(lock) => lock,
        Err(msg) => {
            if config.app {
                launcher::message(&msg, false);
            } else {
                eprintln!("{msg}");
            }
            std::process::exit(3);
        }
    };
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get().min(8));
    // ADR-025: máy chủ nhiều người dùng giữ vài dataset (mỗi người một phạm vi xem); ứng dụng
    // một người giữ một dataset như trước để ít RAM. Biến môi trường ghi đè cả hai chế độ.
    let env_usize = |name: &str| {
        std::env::var(name)
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
    };
    let (default_datasets, default_rows) = if config.serve {
        (SERVE_DATASETS, SERVE_DATASET_ROWS)
    } else {
        (1, usize::MAX)
    };
    let analytics = analytics::Worker::with_limits(
        threads,
        env_usize("ANALYTICS_DATASETS").unwrap_or(default_datasets),
        env_usize("ANALYTICS_DATASET_ROWS").unwrap_or(default_rows),
    );
    let state = Arc::new(AppState {
        packaged: config.app,
        store: store::Store::new(&config.root),
        root: config.root.clone(),
        analytics,
        progress: std::sync::Mutex::new(HashMap::new()),
        last_cleanup: std::sync::Mutex::new(Instant::now()),
        maintenance: tokio::sync::RwLock::new(()),
        compact_status: std::sync::Mutex::new(serde_json::json!({ "running": false })),
        activity: maintenance::Activity::default(),
        profiles: profiles::ProfileStore::new(&config.root),
        mpt: sync::MptState::default(),
        llm: llm::LlmConfig::new(&config.root),
        risk_cache: std::sync::Mutex::new(Vec::new()),
        users,
    });
    let mut rust_routes = Router::new()
        .route("/", native(get(static_files::serve)))
        .route("/mpt_filter.html", native(get(static_files::legacy_page)))
        .route("/dashboard", native(get(static_files::dashboard)))
        .route("/login", native(get(users::login_page)))
        .route("/logout", native(get(users::logout)))
        .route("/admin", native(get(users::admin_page)))
        .route("/api/login", native(post(users::login)))
        .route("/api/logout", native(post(users::logout)))
        .route("/api/me", native(get(users::me)))
        .route(
            "/api/admin/users",
            native(
                get(users::admin_list)
                    .post(users::admin_save)
                    .delete(users::admin_delete),
            ),
        );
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
        );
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
        .route("/api/risk-analysis", native(post(ai_api::risk_analysis)));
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
        .route("/api/update-check", native(get(update::update_check)))
        .route("/api/update-apply", native(post(update::update_apply)));

    let app = rust_routes
        .fallback(static_files::not_routed)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            maintenance::gate,
        ))
        // Đăng nhập + quyền theo nguồn (chỉ chế độ --serve) trước cổng bảo trì.
        .layer(middleware::from_fn_with_state(state.clone(), users::gate))
        // Như bản Python: kiểm tra khác site trước mọi route, ba header bảo mật trên mọi phản hồi.
        .layer(middleware::from_fn(same_site_only))
        .layer(middleware::map_response(security_headers))
        .with_state(state.clone());
    if let Err(e) = state.store.ensure_schema() {
        eprintln!("Không tạo được bảng trong data/calls.sqlite3: {e}");
    }
    // Chuyển mật khẩu dạng cũ (như ProfileStore của bản Python lúc khởi động).
    if let Err(e) = state.profiles.migrate() {
        eprintln!("Không chuyển đổi được config/profiles.json: {e}");
    }
    // Đọc profile lỗi thì không dọn gì (không xóa nhầm bản lưu sẵn của profile còn dùng).
    if let Ok(list) = state.profiles.load() {
        let ids: Vec<&str> = list
            .iter()
            .filter_map(|p| p.get("id").and_then(serde_json::Value::as_str))
            .collect();
        analytics::retain_snapshots(&config.root.join("data").join("snapshots"), &ids);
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
        Err(e) if config.app => {
            launcher::message(&format!("Không khởi động được máy chủ nội bộ:\n{e}"), true);
            std::process::exit(1);
        }
        Err(e) => {
            eprintln!("Không mở được cổng {addr}: {e}");
            std::process::exit(1);
        }
    };
    if config.app {
        let port = listener.local_addr().map(|a| a.port()).unwrap_or_default();
        let url = format!("http://127.0.0.1:{port}/");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let Some(browser) = launcher::find_browser() else {
            launcher::message(
                "Không tìm thấy Microsoft Edge hoặc Google Chrome để mở cửa sổ ứng dụng.\n\
                 Cài Edge (có sẵn trên Windows 10/11) rồi chạy lại.",
                true,
            );
            std::process::exit(1);
        };
        let profile = config.root.join("data").join("edge");
        let _ = std::fs::create_dir_all(&profile);
        let debug = !matches!(
            std::env::var("MPT_DASHBOARD_DEBUG")
                .unwrap_or_default()
                .trim(),
            "" | "0"
        );
        let opened = tokio::task::spawn_blocking(move || {
            launcher::open_and_wait(&browser, &url, &profile, debug)
        })
        .await;
        if let Ok(Err(e)) = opened {
            launcher::message(&e, true);
        }
    } else {
        println!("Filter page: http://{}:{}/", config.host, config.port);
        println!("Press Ctrl+C to stop.");
        let served = axum::serve(listener, app).with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        });
        if let Err(e) = served.await {
            eprintln!("{e}");
        }
    }
}
