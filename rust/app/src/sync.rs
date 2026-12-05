//! Đồng bộ CDR từ MPT vào SQLite (= _sync_calldata, export_direction_aware, merge_account_exports,
//! csv_has_native_direction, tag_csv_direction, merge_csv_exports của mpt_dashboard_server.py).
//!
//! MPT giữ bộ lọc trong phiên phía máy chủ, nên mọi lần tải của một profile chạy tuần tự (khóa theo
//! profile) và mỗi tài khoản dùng một phiên mới. Chỉ tải lại những ngày còn thiếu/chưa trọn.

use crate::AppState;
use crate::mpt::MptClient;
use crate::profiles::truthy;
use crate::pycsv;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

const CLEANUP_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
const PROGRESS_TTL: Duration = Duration::from_secs(15 * 60);

/// Trạng thái kết nối MPT trong bộ nhớ (= server.clients, profile_direction_modes, khóa đồng bộ).
#[derive(Default)]
pub struct MptState {
    /// Máy khách dùng lâu dài để tải danh sách tài khoản (không dùng để xuất CDR).
    clients: tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<MptClient>>>>,
    /// "native" (CSV có cột chiều gọi) / "split" (phải tải riêng chiều đi, chiều đến).
    direction_modes: std::sync::Mutex<HashMap<String, &'static str>>,
    locks: std::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    completed: std::sync::Mutex<HashMap<String, Instant>>,
}

impl MptState {
    /// Bỏ máy khách và chế độ chiều gọi đã nhớ của profile (sau khi lưu/xóa kết nối).
    pub async fn forget(&self, profile: &str, direction_mode: bool) {
        self.clients.lock().await.remove(profile);
        if direction_mode && let Ok(mut m) = self.direction_modes.lock() {
            m.remove(profile);
        }
    }
    fn lock_for(&self, profile: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks
            .lock()
            .map(|mut m| m.entry(profile.to_string()).or_default().clone())
            .unwrap_or_default()
    }
}

fn get<'a>(p: &'a Map<String, Value>, k: &str) -> &'a str {
    p.get(k).and_then(Value::as_str).unwrap_or("")
}

impl AppState {
    /// = set_export_progress(job_id, done, total, current, stage, percent)
    pub fn progress(
        &self,
        job: &str,
        done: usize,
        total: usize,
        current: &str,
        stage: Option<&str>,
        percent: Option<i64>,
    ) {
        if job.is_empty() {
            return;
        }
        if let Ok(mut map) = self.progress.lock() {
            let previous = map.get(job).map(|(v, _)| v.clone()).unwrap_or(Value::Null);
            let stage = stage.map_or_else(
                || previous.get("stage").cloned().unwrap_or(json!("sync")),
                |s| json!(s),
            );
            let percent = percent.map_or_else(
                || previous.get("percent").cloned().unwrap_or(Value::Null),
                |p| json!(p),
            );
            map.insert(
                job.to_string(),
                (json!({ "done": done, "total": total, "current": current, "stage": stage, "percent": percent }), Instant::now()),
            );
            map.retain(|_, (_, at)| at.elapsed() <= PROGRESS_TTL);
        }
    }

    /// = account_names(profile_id): [(str(id), name)] theo thứ tự khai báo (id trùng: giữ vị trí đầu, tên sau).
    pub fn account_names(&self, profile: &str) -> Result<Vec<(String, String)>, String> {
        let mut out: Vec<(String, String)> = Vec::new();
        let p = self.profiles.get(profile)?.unwrap_or_default();
        let accounts = match p.get("accounts") {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        for item in accounts {
            let id = crate::profiles::py_str(item.get("id"));
            let name = match item.get("name") {
                None => String::new(),
                Some(Value::String(s)) => s.clone(),
                other => crate::profiles::py_str(other),
            };
            match out.iter_mut().find(|(k, _)| *k == id) {
                Some(slot) => slot.1 = name,
                None => out.push((id, name)),
            }
        }
        Ok(out)
    }

    /// = account_scopes(profile_id, account_ids)
    pub fn scopes(&self, profile: &str, account_ids: Vec<String>) -> Result<Vec<String>, String> {
        if !account_ids.is_empty() {
            return Ok(account_ids);
        }
        let all: Vec<String> = self
            .account_names(profile)?
            .into_iter()
            .map(|(k, _)| k)
            .collect();
        Ok(if all.is_empty() {
            vec!["*".into()]
        } else {
            all
        })
    }

    fn profile_with_password(&self, profile: &str) -> Result<crate::profiles::Profile, String> {
        let Some(p) = self.profiles.get(profile)? else {
            return Err("Không tìm thấy kết nối. Hãy chọn hoặc thêm kết nối trước.".into());
        };
        if !truthy(p.get("password")) {
            return Err(
                "Không giải mã được mật khẩu đã lưu. Hãy nhập lại mật khẩu và bấm Lưu kết nối."
                    .into(),
            );
        }
        Ok(p)
    }
    fn client_of(p: &crate::profiles::Profile) -> Result<MptClient, String> {
        let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        MptClient::new(&s("domain"), &s("username"), &s("password"))
    }

    /// = get_export_client: phiên mới cho mỗi lần xuất (MPT giữ bộ lọc trong phiên).
    pub fn export_client(&self, profile: &str) -> Result<MptClient, String> {
        Self::client_of(&self.profile_with_password(profile)?)
    }

    /// = get_client: máy khách dùng lại cho danh sách tài khoản.
    pub async fn cached_client(
        &self,
        profile: &str,
    ) -> Result<Arc<tokio::sync::Mutex<MptClient>>, String> {
        let p = self.profile_with_password(profile)?;
        let mut clients = self.mpt.clients.lock().await;
        if let Some(c) = clients.get(profile) {
            return Ok(c.clone());
        }
        let client = Arc::new(tokio::sync::Mutex::new(Self::client_of(&p)?));
        clients.insert(profile.to_string(), client.clone());
        Ok(client)
    }
}

/// = date.fromisoformat cho hai dạng hay gặp (YYYY-MM-DD, YYYYMMDD).
fn parse_day(s: &str) -> Option<chrono::NaiveDate> {
    match s.len() {
        10 => chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d").ok(),
        8 if s.bytes().all(|b| b.is_ascii_digit()) => {
            chrono::NaiveDate::parse_from_str(s, "%Y%m%d").ok()
        }
        _ => None,
    }
}

/// Kết quả một lần _sync_calldata: "DB" hoặc "SYNC", và khoảng ngày vừa tải lại (để vá dataset phân tích).
pub struct Synced {
    pub cache: &'static str,
    pub refresh_from: String,
    pub refresh_to: String,
}

/// = _sync_calldata(params, job_id, sync_mode)
pub async fn sync_calldata(
    s: &Arc<AppState>,
    params: &Map<String, Value>,
    job: &str,
    mode: &str,
) -> Result<Synced, String> {
    let (from, to) = (
        get(params, "from_day").to_string(),
        get(params, "to_day").to_string(),
    );
    let (Some(start), Some(end)) = (parse_day(&from), parse_day(&to)) else {
        return Err("Khoảng ngày không hợp lệ.".into());
    };
    if start > end {
        return Err("Từ ngày phải trước hoặc bằng Đến ngày.".into());
    }
    let today = analytics::clock::now().date_naive();
    if end > today {
        return Err("Đến ngày không được nằm trong tương lai.".into());
    }
    let retention_start = today - chrono::Days::new((crate::store::RETENTION_DAYS - 1) as u64);
    if start < retention_start {
        return Err(format!(
            "Chỉ hỗ trợ dữ liệu trong {} ngày gần nhất (từ {}).",
            crate::store::RETENTION_DAYS,
            retention_start.format("%Y-%m-%d")
        ));
    }
    let account_ids: Vec<String> = get(params, "account_id")
        .split(',')
        .filter(|x| !x.is_empty() && *x != "0")
        .map(String::from)
        .collect();
    let profile = get(params, "profile_id").to_string();
    let names = s.account_names(&profile)?;
    let all_ids: Vec<String> = names.iter().map(|(k, _)| k.clone()).collect();
    let scopes = if !account_ids.is_empty() {
        account_ids.clone()
    } else if !all_ids.is_empty() {
        all_ids.clone()
    } else {
        vec!["*".to_string()]
    };
    let mode = mode.to_lowercase();
    let force = matches!(mode.as_str(), "force" | "1" | "true");
    // "update" = nút Cập nhật báo cáo: tải lại mọi ngày chưa trọn ngay, không chờ hết 10 phút "còn tươi".
    let explicit = force || mode == "update";
    let allowed = !matches!(mode.as_str(), "none" | "0" | "false");
    let request_started = Instant::now();
    let mut sorted = scopes.clone();
    sorted.sort();
    let sync_key = json!([profile, sorted, from, to]).to_string();
    let mut out = Synced {
        cache: "DB",
        refresh_from: String::new(),
        refresh_to: String::new(),
    };
    if allowed {
        let lock = s.mpt.lock_for(&profile);
        let _serial = lock.lock().await;
        let completed = s
            .mpt
            .completed
            .lock()
            .ok()
            .and_then(|m| m.get(&sync_key).copied());
        // Gộp các yêu cầu force/update trùng đã chờ trong lúc một lần đồng bộ y hệt vừa xong.
        let coalesced = explicit && completed.is_some_and(|t| t >= request_started);
        let (mut sync_from, mut sync_to) = (from.clone(), to.clone());
        let should_sync = if coalesced {
            false
        } else if force {
            true
        } else {
            let max_age = if explicit {
                0
            } else {
                crate::ingest::TODAY_FRESH_SECONDS
            };
            let (st, p, sc, f, t) = (
                s.clone(),
                profile.clone(),
                scopes.clone(),
                from.clone(),
                to.clone(),
            );
            let stale =
                tokio::task::spawn_blocking(move || st.store.stale_days(&p, &sc, &f, &t, max_age))
                    .await
                    .map_err(|e| e.to_string())??;
            if let (Some(first), Some(last)) = (stale.first(), stale.last()) {
                sync_from = first.clone();
                sync_to = last.clone();
            }
            !stale.is_empty()
        };
        if should_sync {
            out.refresh_from = sync_from.clone();
            out.refresh_to = sync_to.clone();
            let total = if account_ids.is_empty() {
                all_ids.len()
            } else {
                account_ids.len()
            };
            s.progress(job, 0, total.max(1), "", Some("sync"), Some(8));
            blocking(s, {
                let (p, sc, f, t) = (
                    profile.clone(),
                    scopes.clone(),
                    sync_from.clone(),
                    sync_to.clone(),
                );
                move |st| st.store.mark_sync_started(&p, &sc, &f, &t)
            })
            .await?;
            let result = download_and_ingest(
                s,
                params,
                &profile,
                &account_ids,
                &names,
                &scopes,
                &sync_from,
                &sync_to,
                job,
            )
            .await;
            if let Err(e) = result {
                let (p, sc, f, t, msg) = (
                    profile.clone(),
                    scopes.clone(),
                    sync_from.clone(),
                    sync_to.clone(),
                    e.clone(),
                );
                let _ = blocking(s, move |st| {
                    st.store.mark_sync_failed(&p, &sc, &f, &t, &msg)
                })
                .await;
                return Err(e);
            }
            if let Ok(mut m) = s.mpt.completed.lock() {
                m.insert(sync_key, Instant::now());
            }
            out.cache = "SYNC";
        }
    }
    let due = s
        .last_cleanup
        .lock()
        .map(|t| t.elapsed() > CLEANUP_EVERY)
        .unwrap_or(false);
    if due {
        blocking(s, |st| st.store.cleanup().map_err(|e| e.to_string())).await?;
        if let Ok(mut t) = s.last_cleanup.lock() {
            *t = Instant::now();
        }
    }
    Ok(out)
}

async fn blocking<T: Send + 'static>(
    s: &Arc<AppState>,
    f: impl FnOnce(&AppState) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let st = s.clone();
    tokio::task::spawn_blocking(move || f(&st))
        .await
        .map_err(|e| e.to_string())?
}

#[expect(
    clippy::too_many_arguments,
    reason = "giữ đúng các tham số của bản Python"
)]
async fn download_and_ingest(
    s: &Arc<AppState>,
    params: &Map<String, Value>,
    profile: &str,
    account_ids: &[String],
    names: &[(String, String)],
    scopes: &[String],
    from: &str,
    to: &str,
    job: &str,
) -> Result<(), String> {
    let mut client = s.export_client(profile)?;
    // Tải lát rộng tài khoản/ngày một lần; mọi bộ lọc khác chạy trong SQLite.
    let mut source = params.clone();
    for (k, v) in [
        ("caller_number", ""),
        ("dest_number", ""),
        ("outbound", ""),
        ("hangupcause", "0"),
        ("calltype", ""),
        ("telco", "0"),
    ] {
        source.insert(k.into(), json!(v));
    }
    source.insert("from_day".into(), json!(from));
    source.insert("to_day".into(), json!(to));
    let export_ids: Vec<String> = if account_ids.is_empty() {
        names.iter().map(|(k, _)| k.clone()).collect()
    } else {
        account_ids.to_vec()
    };
    let data = if account_ids.len() == 1 || export_ids.is_empty() {
        export_direction_aware(s, profile, &mut client, &source).await?
    } else {
        merge_account_exports(s, profile, &client, &source, &export_ids, names, job).await?
    };
    let names_map: HashMap<String, String> = names.iter().cloned().collect();
    let (p, sc, f, t) = (
        profile.to_string(),
        scopes.to_vec(),
        from.to_string(),
        to.to_string(),
    );
    blocking(s, move |st| {
        st.store.ingest_csv(&p, &data, &names_map, &sc, &f, &t)
    })
    .await?;
    Ok(())
}

const DIRECTION_HEADERS: [&str; 3] = ["direction", "outbound", "calldirection"];

/// = csv_has_native_direction(csv_bytes)
fn has_native_direction(bytes: &[u8]) -> Result<bool, String> {
    if bytes.is_empty() {
        return Ok(false);
    }
    let header = pycsv::read_limit(&pycsv::decode_sig(bytes), 1)?
        .into_iter()
        .next()
        .unwrap_or_default();
    Ok(header
        .iter()
        .any(|h| DIRECTION_HEADERS.contains(&crate::ingest::key(h).as_str())))
}

fn with_bom(text: String) -> Vec<u8> {
    let mut out = "\u{feff}".as_bytes().to_vec();
    out.extend_from_slice(text.as_bytes());
    out
}

/// = tag_csv_direction(csv_bytes, direction): đặt (hoặc thêm) cột direction cho mọi dòng.
fn tag_direction(bytes: &[u8], direction: &str) -> Result<Vec<u8>, String> {
    let (fieldnames, mut rows) = pycsv::dict_read(&pycsv::decode_sig(bytes))?;
    let mut fields = fieldnames.unwrap_or_default();
    if fields.is_empty() {
        return Ok(bytes.to_vec());
    }
    let field = match fields.iter().find(|f| crate::ingest::key(f) == "direction") {
        Some(f) => f.clone(),
        None => {
            fields.push("direction".into());
            "direction".into()
        }
    };
    let mut out = String::new();
    let header: Vec<&str> = fields.iter().map(String::as_str).collect();
    pycsv::write_row(&mut out, &header);
    for row in &mut rows {
        row.set_value(&field, direction);
        if row.rest.is_some() {
            return Err("dict contains fields not in fieldnames: None".into());
        }
        let values: Vec<&str> = fields.iter().map(|f| row.get(f).unwrap_or("")).collect();
        pycsv::write_row(&mut out, &values);
    }
    Ok(with_bom(out))
}

/// Gộp nhiều lát CSV (cùng header), bỏ dòng trống và dòng trùng cột "uuid" (đúng tên chữ thường).
fn merge_exports(exports: &[Vec<u8>], mismatch: &str) -> Result<Vec<u8>, String> {
    let mut merged = Merger::default();
    for data in exports {
        merged.add(data, mismatch)?;
    }
    Ok(merged.finish())
}

/// Gộp dần từng lát ngay khi tải xong, để không giữ cùng lúc mọi bản thô + bản đã tách của mọi tài khoản.
#[derive(Default)]
struct Merger {
    header: Option<Vec<String>>,
    out: String,
    seen: std::collections::HashSet<String>,
}
impl Merger {
    fn add(&mut self, data: &[u8], mismatch: &str) -> Result<(), String> {
        let parsed = pycsv::read(&pycsv::decode_sig(data))?;
        let Some(first) = parsed.first() else {
            return Ok(());
        };
        match &self.header {
            None => {
                pycsv::write_row(
                    &mut self.out,
                    &first.iter().map(String::as_str).collect::<Vec<_>>(),
                );
                self.header = Some(first.clone());
            }
            Some(h) if h != first => return Err(mismatch.into()),
            Some(_) => {}
        }
        let uuid = first.iter().position(|c| c == "uuid");
        for row in parsed.iter().skip(1) {
            if row.is_empty() || row.iter().all(String::is_empty) {
                continue;
            }
            let key = uuid.and_then(|i| row.get(i)).cloned().unwrap_or_default();
            if !key.is_empty() && !self.seen.insert(key) {
                continue;
            }
            pycsv::write_row(
                &mut self.out,
                &row.iter().map(String::as_str).collect::<Vec<_>>(),
            );
        }
        Ok(())
    }
    fn finish(self) -> Vec<u8> {
        match self.header {
            None => Vec::new(),
            Some(_) => with_bom(self.out),
        }
    }
}

/// = export_direction_aware(profile_id, client, params)
async fn export_direction_aware(
    s: &Arc<AppState>,
    profile: &str,
    client: &mut MptClient,
    params: &Map<String, Value>,
) -> Result<Vec<u8>, String> {
    let mode = s
        .mpt
        .direction_modes
        .lock()
        .ok()
        .and_then(|m| m.get(profile).copied());
    let set_mode = |m: &'static str| {
        if let Ok(mut map) = s.mpt.direction_modes.lock() {
            map.insert(profile.to_string(), m);
        }
    };
    if mode == Some("native") {
        return client.export_csv(params).await;
    }
    if mode.is_none() {
        let broad = client.export_csv(params).await?;
        if has_native_direction(&broad)? {
            set_mode("native");
            return Ok(broad);
        }
        set_mode("split");
    }
    let mut parts = Vec::new();
    for (value, label) in [("1", "Outbound"), ("2", "Inbound")] {
        let mut scoped = params.clone();
        scoped.insert("outbound".into(), json!(value));
        parts.push(tag_direction(&client.export_csv(&scoped).await?, label)?);
    }
    merge_exports(
        &parts,
        "Các lát export MPT trả về cấu trúc cột không đồng nhất.",
    )
}

/// = merge_account_exports: từng tài khoản một phiên mới, tuần tự (MPT hay trả nhầm bộ lọc khi song song).
async fn merge_account_exports(
    s: &Arc<AppState>,
    profile: &str,
    client: &MptClient,
    params: &Map<String, Value>,
    account_ids: &[String],
    names: &[(String, String)],
    job: &str,
) -> Result<Vec<u8>, String> {
    let n = account_ids.len();
    let report = |done: usize, current: &str| {
        let percent = 8 + (45 * done / n.max(1)) as i64;
        s.progress(job, done, n, current, Some("sync"), Some(percent));
    };
    let mut merged = Merger::default();
    for (index, account) in account_ids.iter().enumerate() {
        let name = names
            .iter()
            .find(|(k, _)| k == account)
            .map(|(_, v)| v.clone())
            .unwrap_or_default();
        report(
            index,
            &if name.is_empty() {
                format!("Account {account}")
            } else {
                name
            },
        );
        let mut one = params.clone();
        one.insert("account_id".into(), json!(account));
        let mut account_client =
            MptClient::new(&client.base_url, &client.username, &client.password)?;
        let data = export_direction_aware(s, profile, &mut account_client, &one).await?;
        merged.add(&data, "Các CSV MPT không có cùng cấu trúc cột.")?;
    }
    report(n, "");
    Ok(merged.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tag_and_merge_like_python() {
        // Kết quả của tag_csv_direction / merge_csv_exports (Python 3.11).
        let tagged = tag_direction(
            "\u{feff}UUID,Call Type\r\na,External\r\nb\r\n".as_bytes(),
            "Inbound",
        )
        .unwrap();
        assert_eq!(
            String::from_utf8(tagged.clone()).unwrap(),
            "\u{feff}UUID,Call Type,direction\na,External,Inbound\nb,,Inbound\n"
        );
        let other = "uuid,x\n1,a\n1,b\n,\n2,\"c,d\"\n".as_bytes().to_vec();
        let merged = merge_exports(&[other.clone(), other, Vec::new()], "lệch").unwrap();
        assert_eq!(
            String::from_utf8(merged).unwrap(),
            "\u{feff}uuid,x\n1,a\n2,\"c,d\"\n"
        );
        assert!(merge_exports(&[b"a\n".to_vec(), b"b\n".to_vec()], "lệch").is_err());
        assert!(has_native_direction("Call Direction,x\n".as_bytes()).unwrap());
        assert!(!has_native_direction(b"").unwrap());
    }
}
