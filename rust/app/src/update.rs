//! Tự cập nhật (= check_update / apply_update của bản Python): so version.json với bản phát hành
//! mới nhất trên GitHub, tải gói zip + .sha256, giải nén rồi giao cho apply-update.ps1 trong gói mới.

use crate::AppState;
use crate::api::json_response;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::Response;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const RELEASES_API: &str = "https://api.github.com/repos/nbzezo/Report_Billing_MPT/releases/latest";
const DOWNLOAD_PREFIX: &str = "https://github.com/nbzezo/Report_Billing_MPT/releases/download/";
const CACHE_SECS: u64 = 6 * 3600;
static CACHE: Mutex<Option<(Instant, Value)>> = Mutex::new(None);

/// = _ver_tuple: ba dãy chữ số đầu tiên, so như tuple.
fn ver_tuple(text: &str) -> Vec<u64> {
    text.split(|c: char| !c.is_ascii_digit())
        .filter(|p| !p.is_empty())
        .take(3)
        // shortcut: số > u64 coi như u64::MAX, đủ cho số phiên bản thật.
        .map(|p| p.parse().unwrap_or(u64::MAX))
        .collect()
}

fn py_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "None".into(),
        other => other.to_string(),
    }
}

/// Ghép kết quả từ phản hồi releases/latest của GitHub.
fn shape(current: &Value, rel: &Value) -> Value {
    let mut out = Map::new();
    out.insert("current".into(), current.clone());
    out.insert("available".into(), json!(false));
    let latest = py_str(rel.get("tag_name").unwrap_or(&json!("")))
        .trim_start_matches('v')
        .to_string();
    if !latest.is_empty() && ver_tuple(&latest) > ver_tuple(&py_str(current)) {
        let zip_name = format!("MPT-Call-Dashboard-{latest}.zip");
        let asset = |name: &str| {
            rel.get("assets")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|a| a.get("name").and_then(Value::as_str) == Some(name))
                .filter_map(|a| a.get("browser_download_url").cloned())
                .next_back()
                .unwrap_or(Value::Null)
        };
        out.insert("available".into(), json!(true));
        out.insert("latest".into(), json!(latest));
        out.insert(
            "url".into(),
            rel.get("html_url").cloned().unwrap_or(json!("")),
        );
        out.insert("zip".into(), asset(&zip_name));
        out.insert("sha".into(), asset(&format!("{zip_name}.sha256")));
    }
    Value::Object(out)
}

fn client(timeout: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("mpt-dashboard")
        .timeout(Duration::from_secs(timeout))
        .build()
        .map_err(|e| e.to_string())
}

/// = check_update(root): lỗi mạng/repo private -> available=false, không báo lỗi; cache 6 giờ.
pub async fn check(root: &Path) -> Value {
    let current = std::fs::read(root.join("version.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("version").cloned());
    let Some(current) = current else {
        return json!({ "current": null, "available": false });
    };
    if let Ok(cache) = CACHE.lock()
        && let Some((at, v)) = cache.as_ref()
        && at.elapsed() < Duration::from_secs(CACHE_SECS)
    {
        return v.clone();
    }
    let fetched = async {
        let body = client(5)?
            .get(RELEASES_API)
            .send()
            .await
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?
            .bytes()
            .await
            .map_err(|e| e.to_string())?;
        serde_json::from_slice::<Value>(&body).map_err(|e| e.to_string())
    }
    .await;
    // shortcut: không thử lại khi lỗi, lần mở ứng dụng sau sẽ thử lại (như bản Python).
    let result = match fetched {
        Ok(rel) => shape(&current, &rel),
        Err(_) => json!({ "current": current, "available": false }),
    };
    if let Ok(mut cache) = CACHE.lock() {
        *cache = Some((Instant::now(), result.clone()));
    }
    result
}

async fn download(url: &str, timeout: u64) -> Result<Vec<u8>, String> {
    let r = client(timeout)?
        .get(url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?;
    Ok(r.bytes().await.map_err(|e| e.to_string())?.to_vec())
}

fn sha256_hex(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Kiểm tra trước khi tải: chỉ bản ứng dụng đóng gói, chỉ tải từ kho phát hành.
fn validate(info: &Value, packaged: bool) -> Result<(String, String), String> {
    if !packaged {
        return Err("Chỉ cập nhật được bản portable (.exe)".into());
    }
    let field = |k: &str| {
        info.get(k)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let (zip, sha) = (field("zip"), field("sha"));
    if info.get("available") != Some(&json!(true)) || zip.is_empty() || sha.is_empty() {
        return Err("Không có bản cập nhật kèm file .zip và .sha256".into());
    }
    if !(zip.starts_with(DOWNLOAD_PREFIX) && sha.starts_with(DOWNLOAD_PREFIX)) {
        return Err("Địa chỉ tải không thuộc kho phát hành".into());
    }
    Ok((zip, sha))
}

/// = apply_update(root): tải, kiểm SHA256, giải nén, chạy apply-update.ps1 của gói mới rồi thoát.
async fn apply(root: &Path, packaged: bool) -> Result<(), String> {
    let info = check(root).await;
    let (zip_url, sha_url) = validate(&info, packaged)?;
    let work = root.join("data").join("update");
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let data = download(&zip_url, 120).await?;
    let want = String::from_utf8_lossy(&download(&sha_url, 20).await?)
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase();
    if sha256_hex(&data) != want {
        let _ = std::fs::remove_dir_all(&work);
        return Err("SHA256 không khớp, đã hủy cập nhật".into());
    }
    std::fs::write(work.join("update.zip"), &data).map_err(|e| e.to_string())?;
    zip::ZipArchive::new(std::io::Cursor::new(data))
        .and_then(|mut z| z.extract(work.join("x")))
        .map_err(|e| e.to_string())?;
    let new_dir = work.join("x").join("MPT Call Dashboard");
    if !new_dir.join("MPT Call Dashboard.exe").exists() {
        return Err("Gói cập nhật không hợp lệ".into());
    }
    let script = new_dir.join("apply-update.ps1");
    if !script.exists() {
        return Err("Gói cập nhật thiếu apply-update.ps1".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new("powershell");
    cmd.args([
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
    ])
    .arg(&script)
    .arg("-AppPid")
    .arg(std::process::id().to_string())
    .arg("-Root")
    .arg(root)
    .arg("-New")
    .arg(&new_dir)
    .arg("-Exe")
    .arg(&exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000 | 0x0000_0008); // CREATE_NO_WINDOW | DETACHED_PROCESS
    }
    cmd.spawn().map_err(|e| e.to_string())?;
    // Thoát sau 1 giây để giao diện kịp nhận {"ok": true}; Job Object đóng luôn cửa sổ Edge.
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        std::process::exit(0);
    });
    Ok(())
}

/// GET /api/update-check
pub async fn update_check(State(s): State<Arc<AppState>>) -> Response {
    json_response(&check(&s.root).await, StatusCode::OK)
}

/// POST /api/update-apply
pub async fn update_apply(State(s): State<Arc<AppState>>) -> Response {
    match apply(&s.root, s.packaged).await {
        Ok(()) => json_response(&json!({ "ok": true }), StatusCode::OK),
        Err(e) => json_response(
            &json!({ "ok": false, "error": e }),
            StatusCode::INTERNAL_SERVER_ERROR,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_compare_and_assets() {
        assert!(ver_tuple("2.0.0") > ver_tuple("1.0.1"));
        assert!(ver_tuple("v1.10") > ver_tuple("1.9.9"));
        assert_eq!(ver_tuple("1.0.1-beta.7"), vec![1, 0, 1]);
        let base = format!("{DOWNLOAD_PREFIX}v2.0.0/");
        let rel = json!({ "tag_name": "v2.0.0", "html_url": "h", "assets": [
            { "name": "MPT-Call-Dashboard-2.0.0.zip", "browser_download_url": format!("{base}a.zip") },
            { "name": "MPT-Call-Dashboard-2.0.0.zip.sha256", "browser_download_url": format!("{base}a.sha") }] });
        let got = shape(&json!("1.0.1"), &rel);
        assert_eq!(got["available"], json!(true));
        assert_eq!(
            validate(&got, true),
            Ok((format!("{base}a.zip"), format!("{base}a.sha")))
        );
        assert!(validate(&got, false).is_err());
        assert_eq!(
            shape(&json!("2.0.0"), &rel),
            json!({ "current": "2.0.0", "available": false })
        );
        let mut foreign = got.clone();
        foreign["zip"] = json!("https://example.com/a.zip");
        assert_eq!(
            validate(&foreign, true),
            Err("Địa chỉ tải không thuộc kho phát hành".into())
        );
    }
}
