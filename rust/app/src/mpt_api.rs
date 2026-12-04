//! Route đợt 2 (kết nối MPT): profile, tài khoản, tên tài khoản, gateway, sự kiện CID, clientlog.
//! Mỗi handler làm đúng như handler cùng tên trong scripts/mpt_dashboard_server.py.

use crate::AppState;
use crate::api::{error_response, get, json_body, json_response, parse_qs};
use crate::backend::forward;
use crate::gateway::{GatewayStore, index_summary};
use crate::mpt::MptClient;
use crate::profiles::{DEFAULT_DOMAINS, normalize_domain, py_str, str_field, truthy};
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Map, Value, json};
use std::sync::Arc;

const BAD: StatusCode = StatusCode::BAD_GATEWAY;

fn reply(result: Result<Value, String>, status: StatusCode) -> Response {
    match result {
        Ok(v) => json_response(&v, StatusCode::OK),
        Err(e) => error_response(e, status),
    }
}

/// GET /api/profiles
pub async fn profiles_get(State(s): State<Arc<AppState>>) -> Response {
    reply(
        s.profiles.public_profiles().map(|p| {
            json!({ "profiles": p, "defaultDomains": DEFAULT_DOMAINS,
                "storagePath": "Mật khẩu được mã hóa cục bộ bằng AES-256-GCM" })
        }),
        BAD,
    )
}

/// POST /api/profiles: chỉ lưu sau khi MPT xác thực và trả đúng trang danh sách tài khoản.
pub async fn profiles_post(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let (payload, req) = json_body(req).await;
    let Some(payload) = payload else {
        return forward(&s.backend, req).await;
    };
    let result = async {
        let id = payload.get("id").and_then(Value::as_str).unwrap_or("");
        let existing = s.profiles.get(id)?.unwrap_or_default();
        let domain = normalize_domain(&str_field(&payload, "domain")?)?;
        let username = str_field(&payload, "username")?.trim().to_string();
        let password = if truthy(payload.get("password")) {
            py_str(payload.get("password"))
        } else {
            existing
                .get("password")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        if domain.is_empty() || username.is_empty() || password.is_empty() {
            return Err("Cần có domain, tên đăng nhập và mật khẩu.".to_string());
        }
        let accounts = MptClient::new(&domain, &username, &password)?
            .get_accounts()
            .await?;
        let profile = s.profiles.upsert(&payload)?;
        let pid = py_str(profile.get("id"));
        s.profiles.update_accounts(&pid, &accounts)?;
        s.mpt.forget(&pid, true).await;
        Ok(profile)
    }
    .await;
    reply(result, StatusCode::BAD_REQUEST)
}

/// DELETE /api/profiles?id=…
pub async fn profiles_delete(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let q = parse_qs(req.uri().query());
    let id = get(&q, "id").to_string();
    let deleted = s.profiles.delete(&id);
    s.mpt.forget(&id, false).await;
    if let Ok(true) = deleted {
        analytics::remove_snapshot(&s.root.join("data").join("snapshots"), &id);
    }
    reply(deleted.map(|d| json!({ "deleted": d })), BAD)
}

/// GET /api/accounts?profile_id=…[&cached=1]
pub async fn accounts_get(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let q = parse_qs(req.uri().query());
    let profile = get(&q, "profile_id").to_string();
    let result = async {
        if get(&q, "cached") == "1"
            && let Some(p) = s.profiles.get(&profile)?
            && truthy(p.get("accounts"))
        {
            return Ok(p["accounts"].clone());
        }
        let client = s.cached_client(&profile).await?;
        let accounts = client.lock().await.get_accounts().await?;
        s.profiles.update_accounts(&profile, &accounts)?;
        Ok(json!(accounts))
    }
    .await;
    reply(result, BAD)
}

/// POST /api/accounts: theo profile đã lưu, hoặc theo domain/tên/mật khẩu chưa lưu.
pub async fn accounts_post(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let (payload, req) = json_body(req).await;
    let Some(payload) = payload else {
        return forward(&s.backend, req).await;
    };
    let result = async {
        let profile = if truthy(payload.get("profile_id")) {
            py_str(payload.get("profile_id"))
        } else {
            String::new()
        };
        let accounts = if !profile.is_empty() {
            let client = s.cached_client(&profile).await?;
            let accounts = client.lock().await.get_accounts().await?;
            s.profiles.update_accounts(&profile, &accounts)?;
            accounts
        } else {
            let domain = normalize_domain(&str_field(&payload, "domain")?)?;
            let username = str_field(&payload, "username")?.trim().to_string();
            let password = if truthy(payload.get("password")) {
                py_str(payload.get("password"))
            } else {
                String::new()
            };
            if domain.is_empty() || username.is_empty() || password.is_empty() {
                return Err("Cần domain, tên đăng nhập và mật khẩu để tải tài khoản.".to_string());
            }
            MptClient::new(&domain, &username, &password)?
                .get_accounts()
                .await?
        };
        Ok(json!(accounts))
    }
    .await;
    reply(result, BAD)
}

/// GET /api/account-names
pub async fn account_names_get(State(s): State<Arc<AppState>>) -> Response {
    reply(
        s.store.load_account_names().map(|n| json!({ "names": n })),
        BAD,
    )
}

/// POST /api/account-names {names: {account_id: tên}}
pub async fn account_names_post(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let (payload, req) = json_body(req).await;
    let names = match payload.as_ref().map(|p| p.get("names")) {
        Some(v) if !truthy(v) => Map::new(),
        Some(Some(Value::Object(o))) if o.values().all(|v| !v.is_array() && !v.is_object()) => {
            o.clone()
        }
        // Kiểu lạ (list, chuỗi, tên dạng object): để bản Python báo đúng câu lỗi của nó.
        _ => return forward(&s.backend, req).await,
    };
    reply(
        s.store
            .save_account_names(&names)
            .map(|_| json!({ "status": "saved", "count": names.len() })),
        BAD,
    )
}

/// POST /api/clientlog: lỗi JS từ cửa sổ ứng dụng -> stderr, trả 204.
pub async fn clientlog(req: Request) -> Response {
    let (payload, _) = json_body(req).await;
    let body = payload.unwrap_or_default();
    let cut = |k: &str, n: usize, d: &str| -> String {
        let v = match body.get(k) {
            None => d.to_string(),
            v => py_str(v),
        };
        v.chars().take(n).collect()
    };
    eprintln!(
        "[CLIENT] {}: {} @ {}",
        cut("kind", usize::MAX, "log"),
        cut("message", 2000, ""),
        cut("where", 400, "")
    );
    StatusCode::NO_CONTENT.into_response()
}

/// GET /api/cid-events?profile_id=…&days=…[&sync=1&job_id=…]
pub async fn cid_events(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let q = parse_qs(req.uri().query());
    let (profile, job) = (
        get(&q, "profile_id").to_string(),
        get(&q, "job_id").to_string(),
    );
    let days = get(&q, "days")
        .trim()
        .parse::<i64>()
        .unwrap_or(crate::cid_events::WINDOW_DAYS);
    let days = days.clamp(1, crate::cid_events::WINDOW_DAYS);
    let result = async {
        let cache = crate::cid_events::EventCache::new(&s.root, &profile);
        let mut synced = Value::Null;
        if get(&q, "sync") == "1" {
            // Phiên riêng: POST vào /routing/reports đổi bộ lọc trong phiên MPT.
            let mut client = s.export_client(&profile)?;
            let progress = |done: usize, total: usize, current: &str| {
                s.progress(&job, done, total, current, None, None)
            };
            synced = crate::cid_events::sync(&mut client, &cache, days, &progress).await?;
        }
        let (events, mut meta) = cache.load_window(days, chrono::Local::now().date_naive());
        meta.insert("synced".into(), synced);
        Ok(json!({ "events": events, "meta": meta, "routings": cache.read_routings() }))
    }
    .await;
    reply(result, BAD)
}

/// GET /api/gateway-map?profile_id=…
pub async fn gateway_map_get(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let q = parse_qs(req.uri().query());
    reply(
        GatewayStore::new(&s.root, get(&q, "profile_id"), &s.store).status(),
        BAD,
    )
}

/// POST /api/gateway-map {profile_id, map}: lưu mapping rồi dựng lại chỉ mục từ cache sẵn có.
pub async fn gateway_map_post(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let (payload, req) = json_body(req).await;
    let Some(payload) = payload else {
        return forward(&s.backend, req).await;
    };
    let profile = if truthy(payload.get("profile_id")) {
        py_str(payload.get("profile_id"))
    } else {
        String::new()
    };
    let store = GatewayStore::new(&s.root, &profile, &s.store);
    let result = (|| {
        let mapping = match payload.get("map") {
            v if !truthy(v) => Map::new(),
            Some(Value::Object(o)) => o.clone(),
            Some(Value::Array(_)) => {
                return Err("'list' object has no attribute 'items'".to_string());
            }
            Some(Value::String(_)) => {
                return Err("'str' object has no attribute 'items'".to_string());
            }
            Some(Value::Number(n)) => {
                return Err(format!(
                    "'{}' object has no attribute 'items'",
                    if n.is_f64() { "float" } else { "int" }
                ));
            }
            _ => return Err("'bool' object has no attribute 'items'".to_string()),
        };
        store.save_map(&mapping)?;
        store.rebuild_index(&store.load_map()?)?;
        store.status()
    })();
    reply(result, BAD)
}

/// GET /api/gateway-cids?profile_id=…: chỉ mục CID cho giao diện ghép với caller_id_number.
pub async fn gateway_cids(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let q = parse_qs(req.uri().query());
    let result = GatewayStore::new(&s.root, get(&q, "profile_id"), &s.store).read_index().map(|idx| {
        let summary = index_summary(&idx);
        json!({ "index": idx.get("index").cloned().unwrap_or(json!({})), "cidCount": summary["cidCount"],
            "builtAt": summary["builtAt"], "conflicts": summary["conflicts"], "multiAccountRoutings": summary["multiAccountRoutings"] })
    });
    reply(result, BAD)
}

/// GET /api/gateway-sync?profile_id=…&job_id=…
pub async fn gateway_sync(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let q = parse_qs(req.uri().query());
    let (profile, job) = (
        get(&q, "profile_id").to_string(),
        get(&q, "job_id").to_string(),
    );
    let store = GatewayStore::new(&s.root, &profile, &s.store);
    let result = async {
        if store.load_map()?.is_empty() {
            return Err(
                "Chưa gán routing_id cho account nào. Hãy điền bảng mapping rồi Lưu trước."
                    .to_string(),
            );
        }
        let mut client = s.export_client(&profile)?;
        let progress = |done: usize, total: usize, current: &str| {
            s.progress(&job, done, total, current, None, None)
        };
        crate::gateway::sync(&mut client, &store, None, &progress).await
    }
    .await;
    reply(result, BAD)
}

/// GET /api/gateway-automap?profile_id=…[&sync=0]: suy mapping từ tên routing == tên tài khoản.
pub async fn gateway_automap(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let q = parse_qs(req.uri().query());
    let (profile, job) = (
        get(&q, "profile_id").to_string(),
        get(&q, "job_id").to_string(),
    );
    let do_sync = q.get("sync").and_then(Value::as_str).unwrap_or("1") != "0";
    let store = GatewayStore::new(&s.root, &profile, &s.store);
    let result = async {
        let Some(p) = s.profiles.get(&profile)? else {
            return Err("Không tìm thấy kết nối. Hãy chọn kết nối trước.".to_string());
        };
        let mut accounts = match p.get("accounts") {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        if accounts.is_empty() {
            let client = s.cached_client(&profile).await?;
            accounts = client.lock().await.get_accounts().await?;
            s.profiles.update_accounts(&profile, &accounts)?;
        }
        let mut client = s.export_client(&profile)?;
        let progress = |done: usize, total: usize, current: &str| {
            s.progress(&job, done, total, current, None, None)
        };
        let mut result =
            crate::gateway::auto_map(&mut client, &store, &accounts, do_sync, &progress).await?;
        result.insert("status".into(), store.status()?);
        Ok(Value::Object(result))
    }
    .await;
    reply(result, BAD)
}
