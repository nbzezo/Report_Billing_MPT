//! Kết nối MPT đã lưu (= ProfileStore + SecretProtector của legacy/scripts/mpt_dashboard_server.py).
//!
//! `config/profiles.json` = {"profiles": [...]}. Mật khẩu ở `passwordEncrypted`:
//! "portable-gcm:" + base64(nonce 12 byte || ciphertext+tag), AES-256-GCM, khóa = base64 32 byte trong
//! `config/secret.key` (ADR-005). Blob cũ `dpapi:` / `dpapi-machine:` chỉ đọc (Windows) và tự chuyển sang dạng mới.

use aes_gcm::Aes256Gcm;
use aes_gcm::aead::{Aead, KeyInit};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const PREFIX: &str = "portable-gcm:";
const LEGACY_PREFIXES: [&str; 2] = ["dpapi-machine:", "dpapi:"];
const CORRUPT: &str = "config/profiles.json bị hỏng; ứng dụng sẽ không ghi đè file này.";
const BAD_SHAPE: &str =
    "config/profiles.json không đúng định dạng; ứng dụng sẽ không ghi đè file này.";
pub const DEFAULT_DOMAINS: [&str; 3] = [
    "https://customer-billing.mpt.com.vn",
    "https://customer-omihub1.mpt.com.vn",
    "https://customer-billing01.mpt.com.vn",
];

/// = _atomic_write_text: ghi file tạm cùng thư mục, fsync, rồi thay thế.
pub fn atomic_write(path: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let mut suffix = [0u8; 6];
    getrandom::fill(&mut suffix).map_err(std::io::Error::other)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = dir.join(format!(
        "{name}.{}.tmp",
        suffix
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    ));
    let written = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    let _ = std::fs::remove_file(&tmp);
    written
}

/// datetime.now().astimezone().isoformat(timespec="seconds")
pub fn now_aware() -> String {
    analytics::clock::now()
        .format("%Y-%m-%dT%H:%M:%S%:z")
        .to_string()
}
/// datetime.now().isoformat(timespec="seconds") (giờ máy, không múi giờ)
pub fn now_naive() -> String {
    analytics::clock::now()
        .format("%Y-%m-%dT%H:%M:%S")
        .to_string()
}

/// json.dumps(value, ensure_ascii=False, indent=2)
pub fn json_indent2(value: &Value) -> String {
    serde_json::to_string_pretty(value).unwrap_or_default()
}

pub struct SecretProtector {
    key_path: PathBuf,
    key: Mutex<Option<[u8; 32]>>,
}

impl SecretProtector {
    pub fn new(key_path: PathBuf) -> SecretProtector {
        SecretProtector {
            key_path,
            key: Mutex::new(None),
        }
    }

    fn key_material(&self, create: bool) -> Result<[u8; 32], String> {
        let mut guard = self.key.lock().map_err(|e| e.to_string())?;
        if let Some(k) = *guard {
            return Ok(k);
        }
        let key = if self.key_path.exists() {
            let text = std::fs::read_to_string(&self.key_path).map_err(|e| e.to_string())?;
            let raw = B64
                .decode(text.trim())
                .map_err(|e| format!("Incorrect padding: {e}"))?;
            <[u8; 32]>::try_from(raw.as_slice())
                .map_err(|_| "config/secret.key không hợp lệ (cần 32 byte).".to_string())?
        } else if create {
            let mut k = [0u8; 32];
            getrandom::fill(&mut k).map_err(|e| e.to_string())?;
            atomic_write(&self.key_path, &B64.encode(k)).map_err(|e| e.to_string())?;
            k
        } else {
            return Err("Thiếu config/secret.key để giải mã mật khẩu đã lưu.".into());
        };
        *guard = Some(key);
        Ok(key)
    }

    pub fn protect(&self, value: &str) -> Result<String, String> {
        if value.is_empty() {
            return Ok(String::new());
        }
        let cipher =
            Aes256Gcm::new_from_slice(&self.key_material(true)?).map_err(|e| e.to_string())?;
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
        let sealed = cipher
            .encrypt(&nonce.into(), value.as_bytes())
            .map_err(|e| e.to_string())?;
        let mut blob = nonce.to_vec();
        blob.extend_from_slice(&sealed);
        Ok(format!("{PREFIX}{}", B64.encode(blob)))
    }

    pub fn unprotect(&self, value: &str) -> Result<String, String> {
        if value.is_empty() {
            return Ok(String::new());
        }
        if let Some(rest) = value.strip_prefix(PREFIX) {
            let raw = B64.decode(rest).map_err(|e| e.to_string())?;
            if raw.len() < 12 {
                return Err("blob quá ngắn".into());
            }
            let cipher =
                Aes256Gcm::new_from_slice(&self.key_material(false)?).map_err(|e| e.to_string())?;
            let nonce: [u8; 12] = raw[..12].try_into().map_err(|_| "nonce".to_string())?;
            let plain = cipher
                .decrypt(&nonce.into(), &raw[12..])
                .map_err(|e| e.to_string())?;
            return String::from_utf8(plain).map_err(|e| e.to_string());
        }
        for prefix in LEGACY_PREFIXES {
            if let Some(rest) = value.strip_prefix(prefix) {
                return dpapi_unprotect(rest);
            }
        }
        Ok(value.to_string())
    }
}

/// Blob DPAPI cũ: chỉ giải được trên đúng máy (và tài khoản) đã mã hóa.
#[cfg(windows)]
fn dpapi_unprotect(encoded: &str) -> Result<String, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptUnprotectData};
    let mut data = B64.decode(encoded).map_err(|e| e.to_string())?;
    let source = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_mut_ptr(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // SAFETY: `source` trỏ vào `data` còn sống trong suốt lời gọi; các tham số tùy chọn là null như
    // bản Python; cờ 0x01 = CRYPTPROTECT_UI_FORBIDDEN. Khi thành công, `output.pbData` do Windows cấp
    // phát, có đúng `cbData` byte, được chép ra rồi trả lại bằng LocalFree đúng một lần.
    unsafe {
        let ok = CryptUnprotectData(
            &source,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
            std::ptr::null(),
            0x01,
            &mut output,
        );
        if ok == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        String::from_utf8(bytes).map_err(|e| e.to_string())
    }
}
#[cfg(not(windows))]
fn dpapi_unprotect(_: &str) -> Result<String, String> {
    Err("Không thể đọc mật khẩu DPAPI bên ngoài Windows.".into())
}

/// = normalize_domain(value): "host" -> "https://host"; chỉ giữ scheme://netloc.
pub fn normalize_domain(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(String::new());
    }
    let value = if value.starts_with("http://") || value.starts_with("https://") {
        value.to_string()
    } else {
        format!("https://{value}")
    };
    // urlsplit bỏ \t \r \n ở mọi vị trí.
    let value: String = value
        .chars()
        .filter(|c| !matches!(c, '\t' | '\r' | '\n'))
        .collect();
    let (scheme, rest) = value.split_once("://").unwrap_or(("https", ""));
    let netloc = rest.split(['/', '?', '#']).next().unwrap_or("");
    if netloc.contains('[') != netloc.contains(']') {
        return Err("Invalid IPv6 URL".into());
    }
    if netloc.is_empty() {
        return Ok(String::new());
    }
    Ok(format!("{scheme}://{netloc}")
        .trim_end_matches('/')
        .to_string())
}

/// urlparse(domain).netloc cho domain đã chuẩn hóa.
fn netloc(domain: &str) -> &str {
    domain.split_once("://").map_or("", |(_, r)| r)
}

/// str(value) của Python cho giá trị JSON đơn (dùng trong chuỗi định dạng).
pub fn py_str(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => "None".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => if *b { "True" } else { "False" }.into(),
        Some(other) => other.to_string(),
    }
}
/// Giá trị "thật" theo Python (bool(x)).
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}
/// (payload.get(k) or "") cho trường chuỗi; giá trị không phải chuỗi -> lỗi như Python (.strip()).
pub fn str_field(p: &Map<String, Value>, k: &str) -> Result<String, String> {
    match p.get(k) {
        v if !truthy(v) => Ok(String::new()),
        Some(Value::String(s)) => Ok(s.clone()),
        Some(Value::Number(n)) => Err(format!(
            "'{}' object has no attribute 'strip'",
            if n.is_f64() { "float" } else { "int" }
        )),
        Some(Value::Bool(_)) => Err("'bool' object has no attribute 'strip'".into()),
        Some(Value::Array(_)) => Err("'list' object has no attribute 'strip'".into()),
        _ => Err("'dict' object has no attribute 'strip'".into()),
    }
}

/// uuid.uuid4() dạng chuỗi.
fn uuid4() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

pub struct ProfileStore {
    path: PathBuf,
    secrets: SecretProtector,
    lock: Mutex<()>,
}

pub type Profile = Map<String, Value>;

impl ProfileStore {
    pub fn new(root: &Path) -> ProfileStore {
        let config = root.join("config");
        ProfileStore {
            path: config.join("profiles.json"),
            secrets: SecretProtector::new(config.join("secret.key")),
            lock: Mutex::new(()),
        }
    }

    fn read_raw(&self) -> Result<Vec<Profile>, String> {
        let Ok(bytes) = std::fs::read(&self.path) else {
            return Ok(Vec::new());
        };
        let text = std::str::from_utf8(&bytes).map_err(|_| CORRUPT.to_string())?;
        // BOM đầu file: json.loads của Python cũng từ chối -> "bị hỏng".
        let data: Value = serde_json::from_str(text).map_err(|_| CORRUPT.to_string())?;
        let Value::Object(obj) = data else {
            return Err(BAD_SHAPE.into());
        };
        match obj.get("profiles") {
            None => Ok(Vec::new()),
            Some(Value::Array(list)) => Ok(list
                .iter()
                .map(|p| p.as_object().cloned().unwrap_or_default())
                .collect()),
            Some(_) => Err(BAD_SHAPE.into()),
        }
    }

    /// = load(): giải mã mật khẩu vào "password"; hỏng thì password "" + credentialError.
    pub fn load(&self) -> Result<Vec<Profile>, String> {
        let mut profiles = self.read_raw()?;
        for p in &mut profiles {
            let protected = p
                .get("passwordEncrypted")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if !protected.is_empty() {
                match self.secrets.unprotect(&protected) {
                    Ok(pw) => {
                        p.insert("password".into(), json!(pw));
                    }
                    Err(_) => {
                        p.insert("password".into(), json!(""));
                        p.insert("credentialError".into(), json!(true));
                    }
                }
            }
        }
        Ok(profiles)
    }

    /// = save_all(profiles): mã hóa lại mật khẩu, bỏ "password", ghi atomic.
    pub fn save_all(&self, profiles: Vec<Profile>) -> Result<(), String> {
        let mut safe = Vec::new();
        for mut item in profiles {
            let password = item.remove("password");
            let protected = item.remove("passwordEncrypted");
            let encrypted = match password.as_ref() {
                Some(Value::String(pw)) if !pw.is_empty() => json!(self.secrets.protect(pw)?),
                _ => protected.unwrap_or(json!("")),
            };
            item.insert("passwordEncrypted".into(), encrypted);
            safe.push(Value::Object(item));
        }
        atomic_write(&self.path, &json_indent2(&json!({ "profiles": safe })))
            .map_err(|e| e.to_string())
    }

    /// Hai bước chuyển đổi lúc khởi động (_migrate_plaintext_passwords, _migrate_legacy_encryption).
    pub fn migrate(&self) -> Result<(), String> {
        let _g = self.lock.lock().map_err(|e| e.to_string())?;
        let raw = self.read_raw()?;
        if raw.iter().any(|p| p.contains_key("password")) {
            self.save_all(raw)?;
        }
        let mut raw = self.read_raw()?;
        let mut changed = false;
        for p in &mut raw {
            let protected = p
                .get("passwordEncrypted")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if LEGACY_PREFIXES.iter().any(|x| protected.starts_with(x))
                && let Ok(pw) = self.secrets.unprotect(&protected)
            {
                p.insert("password".into(), json!(pw));
                changed = true;
            }
        }
        if changed {
            self.save_all(raw)?;
        }
        Ok(())
    }

    pub fn public_profiles(&self) -> Result<Vec<Value>, String> {
        Ok(self
            .load()?
            .iter()
            .map(|p| {
                let name = if truthy(p.get("name")) {
                    p["name"].clone()
                } else {
                    json!(format!("{} @ {}", py_str(p.get("username")), py_str(p.get("domain"))))
                };
                let count = match p.get("accounts") {
                    Some(Value::Array(a)) => a.len(),
                    Some(Value::Object(o)) => o.len(),
                    Some(Value::String(s)) => s.chars().count(),
                    _ => 0,
                };
                json!({ "id": p.get("id"), "name": name, "domain": p.get("domain"), "username": p.get("username"),
                    "accountCount": count, "credentialAvailable": !truthy(p.get("credentialError")),
                    "lastVerifiedAt": p.get("lastVerifiedAt") })
            })
            .collect())
    }

    /// Nguồn đã lưu cùng tài khoản MPT (domain không phân biệt hoa thường, tên đăng nhập khớp đúng):
    /// thêm lại thì dùng chung, không tạo profile/dữ liệu thứ hai.
    pub fn find_login(&self, domain: &str, username: &str) -> Result<Option<Profile>, String> {
        Ok(self.load()?.into_iter().find(|p| {
            normalize_domain(&py_str(p.get("domain")))
                .is_ok_and(|d| d.eq_ignore_ascii_case(domain))
                && py_str(p.get("username")).trim() == username
        }))
    }

    pub fn get(&self, id: &str) -> Result<Option<Profile>, String> {
        Ok(self
            .load()?
            .into_iter()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(id)))
    }

    /// = upsert(payload): trả {id, name, domain, username}.
    pub fn upsert(&self, payload: &Map<String, Value>) -> Result<Value, String> {
        let _g = self.lock.lock().map_err(|e| e.to_string())?;
        let profiles = self.load()?;
        let domain = normalize_domain(&str_field(payload, "domain")?)?;
        let username = str_field(payload, "username")?.trim().to_string();
        let id = if truthy(payload.get("id")) {
            payload["id"].clone()
        } else {
            json!(uuid4())
        };
        let existing = profiles.iter().find(|p| p.get("id") == Some(&id));
        let password = if truthy(payload.get("password")) {
            payload["password"].clone()
        } else {
            existing
                .and_then(|e| e.get("password"))
                .cloned()
                .unwrap_or(json!(""))
        };
        if domain.is_empty() || username.is_empty() || !truthy(Some(&password)) {
            return Err("Cần có domain, tên đăng nhập và mật khẩu.".into());
        }
        let name = if truthy(payload.get("name")) {
            str_field(payload, "name")?
        } else {
            format!("{username} @ {}", netloc(&domain))
        }
        .trim()
        .to_string();
        let mut item = Map::new();
        item.insert("id".into(), id.clone());
        item.insert("name".into(), json!(name));
        item.insert("domain".into(), json!(domain));
        item.insert("username".into(), json!(username));
        item.insert("password".into(), password);
        item.insert(
            "accounts".into(),
            existing
                .and_then(|e| e.get("accounts"))
                .cloned()
                .unwrap_or(json!([])),
        );
        item.insert(
            "lastVerifiedAt".into(),
            existing
                .and_then(|e| e.get("lastVerifiedAt"))
                .cloned()
                .unwrap_or(Value::Null),
        );
        let mut profiles: Vec<Profile> = profiles
            .into_iter()
            .filter(|p| p.get("id") != Some(&id))
            .collect();
        profiles.push(item.clone());
        self.save_all(profiles)?;
        Ok(
            json!({ "id": id, "name": item["name"], "domain": item["domain"], "username": item["username"] }),
        )
    }

    pub fn delete(&self, id: &str) -> Result<bool, String> {
        let _g = self.lock.lock().map_err(|e| e.to_string())?;
        let profiles = self.load()?;
        let before = profiles.len();
        let kept: Vec<Profile> = profiles
            .into_iter()
            .filter(|p| p.get("id").and_then(Value::as_str) != Some(id))
            .collect();
        let deleted = kept.len() != before;
        self.save_all(kept)?;
        Ok(deleted)
    }

    pub fn update_accounts(&self, id: &str, accounts: &[Value]) -> Result<(), String> {
        let _g = self.lock.lock().map_err(|e| e.to_string())?;
        let mut profiles = self.load()?;
        let Some(p) = profiles
            .iter_mut()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(id))
        else {
            return Ok(());
        };
        p.insert("accounts".into(), json!(accounts));
        p.insert("lastVerifiedAt".into(), json!(now_aware()));
        self.save_all(profiles)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domain_like_python() {
        for (input, out) in [
            ("", ""),
            ("  ", ""),
            ("host.vn", "https://host.vn"),
            ("http://h:8080/a/b?x=1", "http://h:8080"),
            ("https://h/", "https://h"),
            ("HTTPS://x", "https://HTTPS:"),
            ("https:///path", ""),
            ("ho\tst", "https://host"),
        ] {
            assert_eq!(normalize_domain(input).unwrap(), out, "{input}");
        }
        assert!(normalize_domain("https://[::1").is_err());
    }

    #[test]
    fn roundtrip_and_python_blob() {
        let dir = std::env::temp_dir().join(format!("mpt-secret-{}", uuid4()));
        let s = SecretProtector::new(dir.join("secret.key"));
        let blob = s.protect("mật khẩu").unwrap();
        assert!(blob.starts_with(PREFIX));
        assert_eq!(s.unprotect(&blob).unwrap(), "mật khẩu");
        assert_eq!(s.unprotect("plain").unwrap(), "plain");
        assert!(s.unprotect(&format!("{PREFIX}AAAA")).is_err());
        // Blob do cryptography (Python) tạo với khóa 32 byte 0x01..0x20, nonce 12 byte 0.
        let key: Vec<u8> = (1..=32).collect();
        std::fs::write(dir.join("k2"), B64.encode(&key)).unwrap();
        let s2 = SecretProtector::new(dir.join("k2"));
        let python_blob = "portable-gcm:AAAAAAAAAAAAAAAApxu4W9G5IyGvKCFAX8LEuAKikQ==";
        assert_eq!(s2.unprotect(python_blob).unwrap(), "abc");
        let _ = std::fs::remove_dir_all(dir);
    }
}
