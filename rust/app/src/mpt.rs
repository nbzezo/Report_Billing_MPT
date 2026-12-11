//! Máy khách MPT (= MptClient + mpt_connection_error_message của mpt_dashboard_server.py).
//!
//! Mỗi máy khách giữ một phiên cookie riêng. MPT báo phiên hết hạn bằng trang đăng nhập HTTP 200,
//! nên mỗi bước kiểm tra trang trả về và đăng nhập lại đúng một lần. Lỗi trả ra là câu tiếng Việt
//! người dùng thấy (error_response của bản Python).

use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;
use std::time::Duration;

const UA: &str = "Mozilla/5.0 MPT Dashboard Local";
/// = timeout của urllib: tính khi mạng đứng yên, không tính tổng thời gian tải (file CSV lớn tải lâu vẫn qua).
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Giới hạn tổng cho một lần xuất CSV, chỉ để không treo mãi; mạng đứng thì IDLE_TIMEOUT cắt trước.
const EXPORT_TIMEOUT_SECS: u64 = 30 * 60;
const BOUNDARY: &str = "----mptdashboardboundary";
const SESSION_LOST: &str = "Phiên đăng nhập MPT đã hết hạn và không thể đăng nhập lại. Hãy nhập lại mật khẩu và lưu kết nối.";

static ACCOUNT_SELECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?s)<select[^>]*name="account_id"[^>]*>(.*?)</select>"#).expect("regex")
});
static ACCOUNT_OPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"<option\s+value="(\d+)"[^>]*>([^<]+)</option>"#).expect("regex")
});

/// Phản hồi đã đọc hết thân.
pub struct Page {
    pub content_type: String,
    pub path: String,
    pub body: Vec<u8>,
}
impl Page {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
    /// = _is_login_page: trang HTML có ô đăng nhập, hoặc bị chuyển về /user.
    pub fn is_login(&self) -> bool {
        if !self.content_type.to_lowercase().contains("html") {
            return false;
        }
        let body = self.body.to_ascii_lowercase();
        let has = |needle: &[u8]| body.windows(needle.len()).any(|w| w == needle);
        has(b"username_softswitch")
            || has(b"password_softswitch")
            || self.path.trim_end_matches('/').to_lowercase() == "/user"
    }
}

/// Lỗi mạng/HTTP -> câu báo lỗi như error_response + mpt_connection_error_message.
fn transport_error(e: &reqwest::Error) -> String {
    if let Some(status) = e.status() {
        return status_error(status.as_u16());
    }
    if e.is_timeout() {
        return "Kết nối tới MPT quá thời gian chờ. Hãy kiểm tra mạng hoặc thử lại sau.".into();
    }
    let mut source: Option<&dyn std::error::Error> = Some(e);
    while let Some(err) = source {
        if let Some(io) = err.downcast_ref::<std::io::Error>() {
            if io.kind() == std::io::ErrorKind::PermissionDenied || io.raw_os_error() == Some(10013)
            {
                return "Ứng dụng đang bị Windows hoặc môi trường chạy chặn kết nối mạng ra MPT \
                    (WinError 10013). Hãy chạy ứng dụng bình thường hoặc cho phép qua tường lửa."
                    .into();
            }
            if io.kind() == std::io::ErrorKind::TimedOut {
                return "Kết nối tới MPT quá thời gian chờ. Hãy kiểm tra mạng hoặc thử lại sau."
                    .into();
            }
        }
        let text = err.to_string().to_lowercase();
        if text.contains("dns error") || text.contains("failed to lookup address") {
            return "Không phân giải được tên miền MPT. Hãy kiểm tra DNS hoặc kết nối mạng.".into();
        }
        if text.contains("certificate") || text.contains("tls") || text.contains("handshake") {
            return "Không thiết lập được kết nối HTTPS an toàn tới MPT. Hãy kiểm tra chứng chỉ và ngày giờ máy."
                .into();
        }
        source = err.source();
    }
    "Không kết nối được MPT. Hãy kiểm tra mạng và thử lại.".into()
}
/// urllib báo HTTPError cho mọi mã không phải 2xx (sau khi đã theo chuyển hướng).
fn status_error(code: u16) -> String {
    if code == 401 || code == 403 {
        "Đăng nhập MPT không hợp lệ hoặc phiên đã hết hạn.".into()
    } else {
        "Không kết nối được MPT. Hãy kiểm tra mạng và thử lại.".into()
    }
}

/// Mã hóa x-www-form-urlencoded một giá trị (chỉ giữ ký tự unreserved, còn lại %XX).
fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Thân multipart y như post_multipart của bản Python (boundary cố định, str(value or "")).
fn multipart(fields: &[(&str, &str)]) -> Vec<u8> {
    let mut body = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(format!("--{BOUNDARY}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{BOUNDARY}--\r\n").as_bytes());
    body
}

pub struct MptClient {
    pub base_url: String,
    pub username: String,
    pub password: String,
    http: reqwest::Client,
    logged_in: bool,
}

impl MptClient {
    pub fn new(domain: &str, username: &str, password: &str) -> Result<MptClient, String> {
        Ok(MptClient {
            base_url: crate::profiles::normalize_domain(domain)?,
            username: username.into(),
            password: password.into(),
            http: Self::session()?,
            logged_in: false,
        })
    }
    fn session() -> Result<reqwest::Client, String> {
        reqwest::Client::builder()
            .cookie_store(true)
            .user_agent(UA)
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(IDLE_TIMEOUT)
            .build()
            .map_err(|e| e.to_string())
    }

    async fn read(response: reqwest::Response) -> Result<Page, String> {
        let status = response.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(status_error(status));
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let path = response.url().path().to_string();
        let body = response
            .bytes()
            .await
            .map_err(|e| transport_error(&e))?
            .to_vec();
        Ok(Page {
            content_type,
            path,
            body,
        })
    }

    pub async fn get(&self, path: &str, timeout: u64) -> Result<Page, String> {
        let response = self
            .http
            .get(format!("{}{path}", self.base_url))
            .timeout(Duration::from_secs(timeout))
            .send()
            .await
            .map_err(|e| transport_error(&e))?;
        Self::read(response).await
    }

    /// GET mà lỗi trả về đúng chữ str(exc) của urllib (dùng ở nơi bản Python ghi str(exc) vào kết quả).
    pub async fn get_py(&self, path: &str, timeout: u64) -> Result<Page, String> {
        let response = self
            .http
            .get(format!("{}{path}", self.base_url))
            .timeout(Duration::from_secs(timeout))
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "timed out".to_string()
                } else {
                    format!("<urlopen error {e}>")
                }
            })?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!(
                "HTTP Error {}: {}",
                status.as_u16(),
                status.canonical_reason().unwrap_or("")
            ));
        }
        Self::read(response).await
    }

    pub async fn post_multipart(
        &self,
        path: &str,
        fields: &[(&str, &str)],
    ) -> Result<Page, String> {
        let response = self
            .http
            .post(format!("{}{path}", self.base_url))
            .header(
                "content-type",
                format!("multipart/form-data; boundary={BOUNDARY}"),
            )
            .body(multipart(fields))
            .timeout(Duration::from_secs(120))
            .send()
            .await
            .map_err(|e| transport_error(&e))?;
        Self::read(response).await
    }

    /// POST /routing/reports dạng x-www-form-urlencoded — điểm tiêm của collector SQLi (sqli.rs).
    /// Trả (mã HTTP, thân) mà KHÔNG coi mã ngoài 2xx là lỗi: vòng keyset tự xử 302 (đăng nhập lại).
    pub async fn post_report(&self, payload: &str) -> Result<(u16, String), String> {
        let body = format!(
            "routing_id={}&cid=&from_day=&to_day=&type=0",
            form_encode(payload)
        );
        let response = self
            .http
            .post(format!("{}/routing/reports", self.base_url))
            .header("content-type", "application/x-www-form-urlencoded")
            .body(body)
            .timeout(Duration::from_secs(120))
            .send()
            .await
            .map_err(|e| transport_error(&e))?;
        let code = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|e| transport_error(&e))?;
        Ok((code, text))
    }

    /// = _invalidate_session: phiên mới, không cookie.
    fn invalidate(&mut self) {
        self.logged_in = false;
        if let Ok(fresh) = Self::session() {
            self.http = fresh;
        }
    }

    pub async fn login(&mut self, force: bool) -> Result<(), String> {
        if self.logged_in {
            if !force {
                return Ok(());
            }
            self.invalidate();
        }
        let (user, pass) = (self.username.clone(), self.password.clone());
        let page = self
            .post_multipart(
                "/user/checkAuthen",
                &[
                    ("username_softswitch", &user),
                    ("password_softswitch", &pass),
                ],
            )
            .await?;
        if page.is_login() {
            self.invalidate();
            return Err("Thông tin đăng nhập MPT không hợp lệ hoặc đã hết hạn. \
                Hãy nhập lại mật khẩu và lưu kết nối."
                .into());
        }
        self.logged_in = true;
        Ok(())
    }

    /// = get_accounts(): [{id, name}] từ <select name="account_id"> của /calldata/filter.
    pub async fn get_accounts(&mut self) -> Result<Vec<Value>, String> {
        let mut html = String::new();
        for attempt in 0..2 {
            self.login(false).await?;
            let page = self.get("/calldata/filter", 30).await?;
            if page.is_login() {
                self.invalidate();
                if attempt == 0 {
                    continue;
                }
                return Err(SESSION_LOST.into());
            }
            html = page.text();
            break;
        }
        let Some(block) = ACCOUNT_SELECT.captures(&html) else {
            return Err("MPT không trả về danh sách tài khoản hợp lệ. \
                Danh sách tài khoản đã lưu được giữ nguyên."
                .into());
        };
        Ok(ACCOUNT_OPTION
            .captures_iter(&block[1])
            .filter(|c| &c[1] != "0")
            .map(|c| json!({ "id": &c[1], "name": c[2].trim() }))
            .collect())
    }

    /// = export_csv(params): đặt bộ lọc trong phiên rồi tải CSV.
    pub async fn export_csv(
        &mut self,
        params: &serde_json::Map<String, Value>,
    ) -> Result<Vec<u8>, String> {
        let field = |k: &str, d: &str| -> String {
            match params.get(k) {
                None => d.to_string(),
                v if !crate::profiles::truthy(v) => String::new(),
                v => crate::profiles::py_str(v),
            }
        };
        let fields: Vec<(&str, String)> = [
            ("account_id", "0"),
            ("caller_number", ""),
            ("dest_number", ""),
            ("outbound", ""),
            ("from_day", ""),
            ("to_day", ""),
            ("hangupcause", "0"),
            ("calltype", ""),
            ("telco", "0"),
        ]
        .iter()
        .map(|(k, d)| (*k, field(k, d)))
        .collect();
        let refs: Vec<(&str, &str)> = fields.iter().map(|(k, v)| (*k, v.as_str())).collect();
        for attempt in 0..2 {
            self.login(false).await?;
            let filtered = self.post_multipart("/calldata/filter", &refs).await?;
            if filtered.is_login() {
                self.invalidate();
                if attempt == 0 {
                    continue;
                }
                return Err(SESSION_LOST.into());
            }
            let page = self.get("/calldata/export", EXPORT_TIMEOUT_SECS).await?;
            if page.content_type.to_lowercase().contains("text/csv") {
                return Ok(page.body);
            }
            if page.is_login() {
                self.invalidate();
                if attempt == 0 {
                    continue;
                }
                return Err(SESSION_LOST.into());
            }
            return Err("MPT không trả về CSV. Hãy kiểm tra bộ lọc và thử lại.".into());
        }
        Err("Không thể khôi phục phiên đăng nhập MPT. Hãy nhập lại mật khẩu.".into())
    }
}
