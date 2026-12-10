//! Tài khoản đăng nhập ở chế độ máy chủ (`--serve`): `config/users.sqlite3`.
//!
//! Dữ liệu cuộc gọi vẫn ở một kho chung `data/calls.sqlite3`, khoá theo nguồn billing (`profile_id`).
//! Mỗi người dùng chỉ có danh sách nguồn được xem (`user_sources`), nên hai người cùng thêm một
//! tài khoản MPT dùng chung một bộ dữ liệu, không lưu hai lần. Admin xem được mọi nguồn.
//! Chế độ ứng dụng (bấm đúp exe) không có đăng nhập: `AppState.users` là None.

use crate::AppState;
use crate::api::{error_response, json_response, parse_qs};
use argon2::Argon2;
use argon2::password_hash::{PasswordHasher, PasswordVerifier, phc::PasswordHash};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub const COOKIE: &str = "mpt_session";
const SESSION_SECS: i64 = 7 * 24 * 3600;
const MAX_BODY: usize = 2 * 1024 * 1024;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, pass_hash TEXT NOT NULL,
    admin INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS user_sources (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, profile_id TEXT NOT NULL,
    PRIMARY KEY(user_id, profile_id));
CREATE INDEX IF NOT EXISTS idx_user_sources_profile ON user_sources(profile_id);
-- ai_shared: người dùng được dùng cấu hình AI của admin khi chưa tự nhập khóa.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL);
";

#[derive(Clone, Debug)]
pub struct User {
    pub id: i64,
    pub name: String,
    pub admin: bool,
    pub ai_shared: bool,
}

pub struct Users {
    path: PathBuf,
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
fn token_hash(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
fn db_err(e: rusqlite::Error) -> String {
    e.to_string()
}

pub fn hash_password(password: &str) -> Result<String, String> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|h| h.to_string())
        .map_err(|e| e.to_string())
}
fn verify_password(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash).is_ok_and(|h| {
        Argon2::default()
            .verify_password(password.as_bytes(), &h)
            .is_ok()
    })
}

impl Users {
    pub fn open(root: &Path) -> Result<Users, String> {
        let dir = root.join("config");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let users = Users {
            path: dir.join("users.sqlite3"),
        };
        let db = users.connect().map_err(db_err)?;
        db.execute_batch(SCHEMA).map_err(db_err)?;
        let has_ai: bool = db
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('users') WHERE name='ai_shared'",
                [],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        if !has_ai {
            db.execute_batch("ALTER TABLE users ADD COLUMN ai_shared INTEGER NOT NULL DEFAULT 0")
                .map_err(db_err)?;
        }
        Ok(users)
    }

    fn connect(&self) -> rusqlite::Result<Connection> {
        let db = Connection::open(&self.path)?;
        db.busy_timeout(Duration::from_secs(10))?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
        Ok(db)
    }

    pub fn count(&self) -> Result<i64, String> {
        self.connect()
            .and_then(|db| db.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0)))
            .map_err(db_err)
    }

    /// Tạo hoặc sửa người dùng. Đổi mật khẩu, khoá hay đổi quyền thì đăng xuất mọi phiên của người đó.
    pub fn save_user(
        &self,
        id: Option<i64>,
        username: &str,
        password: Option<&str>,
        admin: Option<bool>,
        disabled: Option<bool>,
    ) -> Result<i64, String> {
        let username = username.trim();
        let db = self.connect().map_err(db_err)?;
        let hash = match password {
            Some(p) if p.chars().count() < 8 => return Err("Mật khẩu cần ít nhất 8 ký tự.".into()),
            Some(p) => Some(hash_password(p)?),
            None => None,
        };
        let id = match id {
            Some(id) => {
                let n = db
                    .execute(
                        "UPDATE users SET username=COALESCE(NULLIF(?2,''),username), pass_hash=COALESCE(?3,pass_hash), \
                         admin=COALESCE(?4,admin), disabled=COALESCE(?5,disabled) WHERE id=?1",
                        params![id, username, hash, admin, disabled],
                    )
                    .map_err(db_err)?;
                if n == 0 {
                    return Err("Không tìm thấy người dùng.".into());
                }
                if hash.is_some() || admin.is_some() || disabled.is_some() {
                    db.execute("DELETE FROM sessions WHERE user_id=?1", [id])
                        .map_err(db_err)?;
                }
                id
            }
            None => {
                if username.is_empty() {
                    return Err("Cần tên đăng nhập.".into());
                }
                let Some(hash) = hash else {
                    return Err("Cần mật khẩu.".into());
                };
                db.execute(
                    "INSERT INTO users(username, pass_hash, admin, disabled, created_at) VALUES(?1,?2,?3,?4,?5)",
                    params![username, hash, admin.unwrap_or(false), disabled.unwrap_or(false), crate::profiles::now_aware()],
                )
                .map_err(|e| match e {
                    rusqlite::Error::SqliteFailure(f, _) if f.code == rusqlite::ErrorCode::ConstraintViolation => {
                        format!("Tên đăng nhập {username} đã có.")
                    }
                    e => e.to_string(),
                })?;
                db.last_insert_rowid()
            }
        };
        Ok(id)
    }

    /// --add-admin: tạo admin, hoặc đặt lại mật khẩu và quyền admin nếu tên đã có.
    pub fn ensure_admin(&self, username: &str, password: &str) -> Result<i64, String> {
        let existing: Option<i64> = self
            .connect()
            .and_then(|db| {
                db.query_row(
                    "SELECT id FROM users WHERE username=?1",
                    [username.trim()],
                    |r| r.get(0),
                )
                .optional()
            })
            .map_err(db_err)?;
        self.save_user(existing, username, Some(password), Some(true), Some(false))
    }

    pub fn delete_user(&self, id: i64) -> Result<bool, String> {
        let db = self.connect().map_err(db_err)?;
        db.execute("DELETE FROM users WHERE id=?1", [id])
            .map(|n| n > 0)
            .map_err(db_err)
    }

    /// Sai tên hoặc mật khẩu: None (không nói là sai cái nào).
    pub fn login(&self, username: &str, password: &str) -> Result<Option<String>, String> {
        let db = self.connect().map_err(db_err)?;
        let row: Option<(i64, String)> = db
            .query_row(
                "SELECT id, pass_hash FROM users WHERE username=?1 AND disabled=0",
                [username.trim()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db_err)?;
        let Some((id, _)) = row.filter(|(_, h)| verify_password(password, h)) else {
            return Ok(None);
        };
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|e| e.to_string())?;
        let token = hex(&raw);
        let t = now();
        db.execute("DELETE FROM sessions WHERE expires_at<=?1", [t])
            .map_err(db_err)?;
        db.execute(
            "INSERT INTO sessions(token_hash, user_id, expires_at) VALUES(?1,?2,?3)",
            params![token_hash(&token), id, t + SESSION_SECS],
        )
        .map_err(db_err)?;
        Ok(Some(token))
    }

    pub fn session(&self, token: &str) -> Option<User> {
        if token.is_empty() {
            return None;
        }
        let db = self.connect().ok()?;
        db.query_row(
            "SELECT u.id, u.username, u.admin, u.ai_shared FROM sessions s JOIN users u ON u.id=s.user_id \
             WHERE s.token_hash=?1 AND s.expires_at>?2 AND u.disabled=0",
            params![token_hash(token), now()],
            |r| {
                Ok(User {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    admin: r.get(2)?,
                    ai_shared: r.get(3)?,
                })
            },
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn logout(&self, token: &str) {
        if let Ok(db) = self.connect() {
            let _ = db.execute(
                "DELETE FROM sessions WHERE token_hash=?1",
                [token_hash(token)],
            );
        }
    }

    pub fn set_ai_shared(&self, id: i64, shared: bool) -> Result<(), String> {
        self.connect()
            .and_then(|db| {
                db.execute(
                    "UPDATE users SET ai_shared=?2 WHERE id=?1",
                    params![id, shared],
                )
            })
            .map(|_| ())
            .map_err(db_err)
    }

    pub fn can_see(&self, user: &User, profile: &str) -> bool {
        user.admin
            || self
                .connect()
                .and_then(|db| {
                    db.query_row(
                        "SELECT 1 FROM user_sources WHERE user_id=?1 AND profile_id=?2",
                        params![user.id, profile],
                        |_| Ok(()),
                    )
                    .optional()
                })
                .is_ok_and(|r| r.is_some())
    }

    pub fn sources(&self, user_id: i64) -> Result<Vec<String>, String> {
        let db = self.connect().map_err(db_err)?;
        let mut stmt = db
            .prepare("SELECT profile_id FROM user_sources WHERE user_id=?1 ORDER BY profile_id")
            .map_err(db_err)?;
        let rows = stmt.query_map([user_id], |r| r.get(0)).map_err(db_err)?;
        rows.collect::<Result<_, _>>().map_err(db_err)
    }

    pub fn link(&self, user_id: i64, profile: &str) -> Result<(), String> {
        self.connect()
            .and_then(|db| {
                db.execute(
                    "INSERT OR IGNORE INTO user_sources(user_id, profile_id) VALUES(?1,?2)",
                    params![user_id, profile],
                )
            })
            .map(|_| ())
            .map_err(db_err)
    }

    /// Gỡ liên kết; trả số người còn gắn với nguồn đó.
    pub fn unlink(&self, user_id: i64, profile: &str) -> Result<i64, String> {
        let db = self.connect().map_err(db_err)?;
        db.execute(
            "DELETE FROM user_sources WHERE user_id=?1 AND profile_id=?2",
            params![user_id, profile],
        )
        .map_err(db_err)?;
        db.query_row(
            "SELECT COUNT(*) FROM user_sources WHERE profile_id=?1",
            [profile],
            |r| r.get(0),
        )
        .map_err(db_err)
    }

    pub fn set_sources(&self, user_id: i64, profiles: &[String]) -> Result<(), String> {
        let mut db = self.connect().map_err(db_err)?;
        let tx = db.transaction().map_err(db_err)?;
        tx.execute("DELETE FROM user_sources WHERE user_id=?1", [user_id])
            .map_err(db_err)?;
        for p in profiles.iter().filter(|p| !p.is_empty()) {
            tx.execute(
                "INSERT OR IGNORE INTO user_sources(user_id, profile_id) VALUES(?1,?2)",
                params![user_id, p],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)
    }

    /// Admin xoá nguồn: bỏ mọi liên kết tới nó.
    pub fn forget_profile(&self, profile: &str) {
        if let Ok(db) = self.connect() {
            let _ = db.execute("DELETE FROM user_sources WHERE profile_id=?1", [profile]);
        }
    }

    pub fn list(&self) -> Result<Vec<Value>, String> {
        let db = self.connect().map_err(db_err)?;
        let mut stmt = db
            .prepare(
                "SELECT u.id, u.username, u.admin, u.disabled, u.created_at, u.ai_shared, \
                 (SELECT group_concat(profile_id, char(31)) FROM user_sources WHERE user_id=u.id) \
                 FROM users u ORDER BY u.username",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |r| {
                let sources: Option<String> = r.get(6)?;
                Ok(json!({ "id": r.get::<_, i64>(0)?, "username": r.get::<_, String>(1)?,
                    "admin": r.get::<_, bool>(2)?, "disabled": r.get::<_, bool>(3)?,
                    "createdAt": r.get::<_, String>(4)?, "aiShared": r.get::<_, bool>(5)?,
                    "sources": sources.map(|s| s.split('\u{1f}').map(str::to_string).collect::<Vec<_>>()).unwrap_or_default() }))
            })
            .map_err(db_err)?;
        rows.collect::<Result<_, _>>().map_err(db_err)
    }
}

fn cookie_token(req: &Request) -> String {
    req.headers()
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|kv| kv.trim().split_once('='))
        .find(|(k, _)| *k == COOKIE)
        .map(|(_, v)| v.to_string())
        .unwrap_or_default()
}

/// Người dùng thường (không phải admin) của yêu cầu; None = admin hoặc chế độ ứng dụng.
pub fn limited(req_user: Option<&User>) -> Option<&User> {
    req_user.filter(|u| !u.admin)
}

/// Route chỉ admin được gọi ở chế độ máy chủ. Cấu hình AI thì ai cũng sửa được, nhưng người dùng
/// thường chỉ sửa file riêng của mình (ai_api::own_llm). Tên tài khoản: ai cũng đọc được, chỉ admin ghi.
fn admin_only(path: &str, write: bool) -> bool {
    path == "/admin"
        || path.starts_with("/api/admin/")
        || matches!(
            path,
            "/api/db-compact" | "/api/update-check" | "/api/update-apply"
        )
        || (write && path == "/api/account-names")
}

/// Mọi `profile_id` (và `id` của /api/profiles) mà yêu cầu nhắc tới, ở query và thân JSON.
fn mentioned_profiles(path: &str, query: Option<&str>, body: Option<&Value>) -> Vec<String> {
    let id_key = path == "/api/profiles";
    let mut out: Vec<String> = form_urlencoded::parse(query.unwrap_or("").as_bytes())
        .filter(|(k, _)| k == "profile_id" || (id_key && k == "id"))
        .map(|(_, v)| v.into_owned())
        .collect();
    if let Some(Value::Object(o)) = body {
        let mut take = |v: Option<&Value>| match v {
            Some(Value::String(s)) => out.push(s.clone()),
            Some(Value::Null) | None => {}
            Some(other) => out.push(other.to_string()),
        };
        take(o.get("profile_id"));
        if id_key {
            take(o.get("id"));
        }
        if let Some(Value::Object(p)) = o.get("params") {
            take(p.get("profile_id"));
        }
    }
    out.retain(|p| !p.is_empty());
    out
}

/// Lớp chặn đăng nhập + quyền theo nguồn. Chế độ ứng dụng: cho qua hết.
pub async fn gate(State(s): State<Arc<AppState>>, mut req: Request, next: Next) -> Response {
    if s.users.is_none() {
        return next.run(req).await;
    }
    let path = req.uri().path().to_string();
    if matches!(path.as_str(), "/login" | "/api/login" | "/favicon.ico") {
        return next.run(req).await;
    }
    let token = cookie_token(&req);
    let user = {
        let token = token.clone();
        let s = s.clone();
        tokio::task::spawn_blocking(move || s.users.as_ref().and_then(|u| u.session(&token)))
            .await
            .ok()
            .flatten()
    };
    let Some(user) = user else {
        return if path.starts_with("/api/") {
            error_response(
                "Chưa đăng nhập hoặc phiên đã hết hạn.",
                StatusCode::UNAUTHORIZED,
            )
        } else {
            (StatusCode::SEE_OTHER, [(header::LOCATION, "/login")]).into_response()
        };
    };
    if !user.admin {
        let write = !matches!(
            *req.method(),
            axum::http::Method::GET | axum::http::Method::HEAD
        );
        if admin_only(&path, write) {
            return error_response("Chỉ admin được dùng chức năng này.", StatusCode::FORBIDDEN);
        }
        let mut body = None;
        if req.method() != axum::http::Method::GET && req.method() != axum::http::Method::HEAD {
            let (parts, b) = req.into_parts();
            let Ok(bytes) = axum::body::to_bytes(b, MAX_BODY + 1).await else {
                return error_response(
                    "JSON request vượt giới hạn 2 MB.",
                    StatusCode::PAYLOAD_TOO_LARGE,
                );
            };
            if bytes.len() > MAX_BODY {
                return error_response(
                    "JSON request vượt giới hạn 2 MB.",
                    StatusCode::PAYLOAD_TOO_LARGE,
                );
            }
            body = serde_json::from_slice::<Value>(&bytes).ok();
            req = Request::from_parts(parts, Body::from(bytes));
        }
        let wanted = mentioned_profiles(&path, req.uri().query(), body.as_ref());
        if !wanted.is_empty() {
            let (s2, u2) = (s.clone(), user.clone());
            let ok = tokio::task::spawn_blocking(move || {
                wanted
                    .iter()
                    .all(|p| s2.users.as_ref().is_some_and(|us| us.can_see(&u2, p)))
            })
            .await
            .unwrap_or(false);
            if !ok {
                return error_response(
                    "Bạn không có quyền xem nguồn dữ liệu này.",
                    StatusCode::FORBIDDEN,
                );
            }
        }
    }
    req.extensions_mut().insert(user);
    next.run(req).await
}

fn session_cookie(req_https: bool, token: &str, max_age: i64) -> HeaderValue {
    let secure = if req_https { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{secure}"
    ))
    .unwrap_or_else(|_| HeaderValue::from_static(""))
}
fn is_https(req: &Request) -> bool {
    req.headers()
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("https"))
}

fn page(html: &'static str) -> Response {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
}

/// GET /login
pub async fn login_page() -> Response {
    page(include_str!("pages/login.html"))
}

/// GET /admin
pub async fn admin_page() -> Response {
    page(include_str!("pages/admin.html"))
}

/// POST /api/login {username, password}
pub async fn login(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let https = is_https(&req);
    let payload = match crate::api::json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let Some(_) = s.users.as_ref() else {
        return error_response(
            "Ứng dụng không chạy ở chế độ máy chủ.",
            StatusCode::NOT_FOUND,
        );
    };
    let field = |k: &str| {
        payload
            .get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let (name, password) = (field("username"), field("password"));
    let s2 = s.clone();
    let result = tokio::task::spawn_blocking(move || {
        s2.users
            .as_ref()
            .map(|u| u.login(&name, &password))
            .unwrap_or(Ok(None))
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match result {
        Ok(Some(token)) => {
            let mut r = json_response(&json!({ "ok": true }), StatusCode::OK);
            r.headers_mut().insert(
                header::SET_COOKIE,
                session_cookie(https, &token, SESSION_SECS),
            );
            r
        }
        Ok(None) => {
            // Chậm lại để dò mật khẩu tốn thời gian.
            tokio::time::sleep(Duration::from_secs(1)).await;
            error_response("Sai tên đăng nhập hoặc mật khẩu.", StatusCode::UNAUTHORIZED)
        }
        Err(e) => error_response(e, StatusCode::INTERNAL_SERVER_ERROR),
    }
}

/// GET /logout và POST /api/logout
pub async fn logout(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let (token, https) = (cookie_token(&req), is_https(&req));
    if let Some(u) = s.users.as_ref() {
        u.logout(&token);
    }
    let mut r = if req.method() == axum::http::Method::GET {
        (StatusCode::SEE_OTHER, [(header::LOCATION, "/login")]).into_response()
    } else {
        json_response(&json!({ "ok": true }), StatusCode::OK)
    };
    r.headers_mut()
        .insert(header::SET_COOKIE, session_cookie(https, "", 0));
    r
}

/// GET /api/me
pub async fn me(req: Request) -> Response {
    let body = match req.extensions().get::<User>() {
        Some(u) => json!({ "server": true, "username": u.name, "admin": u.admin }),
        None => json!({ "server": false, "admin": true }),
    };
    json_response(&body, StatusCode::OK)
}

/// GET /api/admin/users: người dùng + nguồn (số dòng, số người dùng chung).
pub async fn admin_list(State(s): State<Arc<AppState>>) -> Response {
    let s2 = s.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let users = s2.users.as_ref().ok_or("Không ở chế độ máy chủ.")?.list()?;
        let mut rows = std::collections::HashMap::<String, i64>::new();
        let db = s2.store.connect().map_err(db_err)?;
        let mut stmt = db
            .prepare("SELECT profile_id, SUM(row_count) FROM call_daily_stats GROUP BY profile_id")
            .map_err(db_err)?;
        for r in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .map_err(db_err)?
        {
            let (p, n) = r.map_err(db_err)?;
            rows.insert(p, n);
        }
        let sources: Vec<Value> = s2
            .profiles
            .public_profiles()?
            .into_iter()
            .map(|mut p| {
                let id = p
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let shared = users
                    .iter()
                    .filter(|u| {
                        u["sources"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|x| x == id.as_str()))
                    })
                    .count();
                p["rows"] = json!(rows.get(&id).copied().unwrap_or(0));
                p["users"] = json!(shared);
                p
            })
            .collect();
        Ok(json!({ "users": users, "sources": sources }))
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match result {
        Ok(v) => json_response(&v, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_REQUEST),
    }
}

/// POST /api/admin/users {id?, username, password?, admin?, disabled?, sources?[]}
pub async fn admin_save(
    State(s): State<Arc<AppState>>,
    axum::Extension(me): axum::Extension<User>,
    req: Request,
) -> Response {
    let payload = match crate::api::json_body(req, StatusCode::BAD_REQUEST).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    let s2 = s.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let users = s2.users.as_ref().ok_or("Không ở chế độ máy chủ.")?;
        let id = payload.get("id").and_then(Value::as_i64);
        let flag = |k: &str| payload.get(k).and_then(Value::as_bool);
        if id == Some(me.id) && (flag("admin") == Some(false) || flag("disabled") == Some(true)) {
            return Err("Không tự bỏ quyền admin hoặc tự khoá chính mình.".into());
        }
        let password = payload
            .get("password")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty());
        let username = payload
            .get("username")
            .and_then(Value::as_str)
            .unwrap_or("");
        let uid = users.save_user(id, username, password, flag("admin"), flag("disabled"))?;
        if let Some(Value::Array(list)) = payload.get("sources") {
            let list: Vec<String> = list
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
            users.set_sources(uid, &list)?;
        }
        if let Some(shared) = flag("aiShared") {
            users.set_ai_shared(uid, shared)?;
        }
        Ok(json!({ "id": uid }))
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    match result {
        Ok(v) => json_response(&v, StatusCode::OK),
        Err(e) => error_response(e, StatusCode::BAD_REQUEST),
    }
}

/// DELETE /api/admin/users?id=…
pub async fn admin_delete(
    State(s): State<Arc<AppState>>,
    axum::Extension(me): axum::Extension<User>,
    req: Request,
) -> Response {
    let q = parse_qs(req.uri().query());
    let Some(id) = crate::api::get(&q, "id").parse::<i64>().ok() else {
        return error_response("Thiếu id.", StatusCode::BAD_REQUEST);
    };
    if id == me.id {
        return error_response("Không tự xoá chính mình.", StatusCode::BAD_REQUEST);
    }
    match s.users.as_ref().map(|u| u.delete_user(id)) {
        Some(Ok(d)) => {
            // Cấu hình AI riêng (khóa API của người đó) đi theo tài khoản.
            let _ =
                std::fs::remove_dir_all(s.root.join("config").join("users").join(id.to_string()));
            json_response(&json!({ "deleted": d }), StatusCode::OK)
        }
        Some(Err(e)) => error_response(e, StatusCode::BAD_REQUEST),
        None => error_response("Không ở chế độ máy chủ.", StatusCode::NOT_FOUND),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> (PathBuf, Users) {
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).unwrap();
        let dir = std::env::temp_dir().join(format!("mpt-users-{}", hex(&b)));
        let u = Users::open(&dir).unwrap();
        (dir, u)
    }

    #[test]
    fn login_session_and_sources() {
        let (dir, users) = temp();
        let admin = users.ensure_admin("admin", "matkhau-admin").unwrap();
        let a = users
            .save_user(None, "an", Some("matkhau-an"), None, None)
            .unwrap();
        assert!(
            users
                .save_user(None, "AN", Some("matkhau-an"), None, None)
                .is_err(),
            "tên không phân biệt hoa thường"
        );
        assert!(
            users
                .save_user(None, "ngan", Some("123"), None, None)
                .is_err(),
            "mật khẩu ngắn"
        );
        assert!(users.login("an", "sai-mat-khau").unwrap().is_none());
        let token = users.login("an", "matkhau-an").unwrap().unwrap();
        let u = users.session(&token).unwrap();
        assert_eq!((u.id, u.admin), (a, false));
        assert!(users.session("khong-co").is_none());

        users.link(a, "tala02").unwrap();
        assert!(users.can_see(&u, "tala02"));
        assert!(!users.can_see(&u, "nguon-khac"));
        let ad = User {
            id: admin,
            name: "admin".into(),
            admin: true,
            ai_shared: false,
        };
        assert!(users.can_see(&ad, "nguon-khac"));
        assert_eq!(users.unlink(a, "tala02").unwrap(), 0);

        // Khoá tài khoản: phiên cũ hết hiệu lực, không đăng nhập lại được.
        users
            .save_user(Some(a), "", None, None, Some(true))
            .unwrap();
        assert!(users.session(&token).is_none());
        assert!(users.login("an", "matkhau-an").unwrap().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn profile_ids_from_query_and_body() {
        let body = json!({ "profile_id": "a", "params": { "profile_id": "b" }, "id": "c" });
        assert_eq!(
            mentioned_profiles(
                "/api/billing-report",
                Some("profile_id=x&profile_id=y"),
                Some(&body)
            ),
            ["x", "y", "a", "b"]
        );
        assert_eq!(
            mentioned_profiles("/api/profiles", Some("id=z"), Some(&body)),
            ["z", "a", "c", "b"]
        );
        assert!(mentioned_profiles("/api/report-bundle", Some("profile_id="), None).is_empty());
    }

    #[test]
    fn account_names_readable_by_everyone_writable_by_admin() {
        assert!(!admin_only("/api/account-names", false));
        assert!(admin_only("/api/account-names", true));
        assert!(admin_only("/api/db-compact", false));
        assert!(admin_only("/api/admin/users", false));
        assert!(!admin_only("/api/profiles", true));
    }
}
