//! Lịch sử Block/Reactive CID từ trang MPT `routing/reports` (= legacy/scripts/routing_events.py).
//!
//! Trang chỉ trả HTML và chặn 2.000 dòng mỗi truy vấn, nên tải TỪNG NGÀY, cache xuống đĩa
//! (`.cache/cid-events/<profile>/<ngày>.json`) và giữ cửa sổ cuộn WINDOW_DAYS ngày.

use crate::mpt::MptClient;
use crate::profiles::now_naive;
use regex::Regex;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

pub const WINDOW_DAYS: i64 = 60;
const ALWAYS_REFETCH_DAYS: i64 = 2;
const ROW_CAP: usize = 2000;

static NON_DIGIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\D").expect("regex"));
static NOTE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(Block|Reactive)\s+(\w+)\s+by\s+(.+?)\s+at\s+\S+.*$").expect("regex")
});
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").expect("regex"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("regex"));
static TR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<tr[^>]*>(.*?)</tr>").expect("regex"));
static TD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)<td[^>]*>(.*?)</td>").expect("regex"));
static SELECT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?s)<select[^>]*name="routing_id"[^>]*>(.*?)</select>"#).expect("regex")
});
static OPTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?s)<option[^>]*value="([^"]*)"[^>]*>(.*?)</option>"#).expect("regex")
});

/// = normalize_cid(raw): về dạng nội địa "0...".
pub fn normalize_cid(raw: &str) -> String {
    let digits = NON_DIGIT.replace_all(raw, "").into_owned();
    if digits.is_empty() {
        return digits;
    }
    if let Some(rest) = digits.strip_prefix("84") {
        format!("0{rest}")
    } else if digits.starts_with('0') {
        digits
    } else {
        format!("0{digits}")
    }
}

fn strip_tags(html: &str) -> String {
    let txt = TAG.replace_all(html, "");
    SPACES.replace_all(&txt, " ").trim().to_string()
}

/// = parse_report_rows(html): các dòng sự kiện đã chuẩn hóa.
fn parse_report_rows(html: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for tr in TR.captures_iter(html) {
        let cells: Vec<String> = TD
            .captures_iter(&tr[1])
            .map(|c| strip_tags(&c[1]).nfc().collect())
            .collect();
        if cells.len() < 6 {
            continue;
        }
        let (routing, cid_raw, ts, notes, kind_cell) =
            (&cells[1], &cells[2], &cells[3], &cells[4], &cells[5]);
        let lower = kind_cell.trim().to_lowercase();
        let kind = if lower.starts_with("react") {
            "reactive"
        } else if lower.starts_with("block") {
            "block"
        } else {
            ""
        };
        if kind.is_empty() || cid_raw.is_empty() {
            continue;
        }
        let (telco, actor) = NOTE
            .captures(notes)
            .map_or((String::new(), String::new()), |m| {
                (m[2].to_uppercase(), m[3].trim().to_string())
            });
        out.push(
            json!({ "routing": routing, "cid": normalize_cid(cid_raw), "cid_raw": cid_raw, "ts": ts,
            "kind": kind, "telco": telco, "actor": actor }),
        );
    }
    out
}

/// = parse_routing_options(html): mọi routing trong dropdown (kể cả routing không có sự kiện).
fn parse_routing_options(html: &str) -> Vec<Value> {
    let Some(m) = SELECT.captures(html) else {
        return Vec::new();
    };
    OPTION
        .captures_iter(&m[1])
        .filter(|o| &o[1] != "0")
        .filter_map(|o| {
            let name: String = strip_tags(&o[2]).nfc().collect();
            (!name.is_empty()).then(|| json!({ "id": &o[1], "name": name }))
        })
        .collect()
}

/// Khóa bỏ trùng: không dùng ID hiển thị và Notes.
fn event_key(ev: &Value) -> String {
    let g = |k: &str| ev.get(k).cloned().unwrap_or(json!(""));
    json!([g("routing"), g("cid"), g("ts"), g("kind"), g("telco")]).to_string()
}
fn dedup(events: Vec<Value>) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    events
        .into_iter()
        .filter(|e| seen.insert(event_key(e)))
        .collect()
}

/// = day_range(days, today): các ngày của cửa sổ, cũ -> mới.
pub fn day_range(days: i64, today: chrono::NaiveDate) -> Vec<String> {
    (0..days)
        .rev()
        .map(|i| {
            (today - chrono::Days::new(i as u64))
                .format("%Y-%m-%d")
                .to_string()
        })
        .collect()
}

/// = RoutingEventCache: cache theo ngày, tách riêng từng profile.
pub struct EventCache {
    dir: PathBuf,
}
impl EventCache {
    pub fn new(root: &Path, profile: &str) -> EventCache {
        let profile = if profile.is_empty() {
            "default"
        } else {
            profile
        };
        EventCache {
            dir: root
                .join(".cache")
                .join("cid-events")
                .join(crate::gateway::safe_name(profile)),
        }
    }
    fn read_day(&self, day: &str) -> Option<serde_json::Map<String, Value>> {
        let text = std::fs::read_to_string(self.dir.join(format!("{day}.json"))).ok()?;
        serde_json::from_str::<Value>(&text)
            .ok()?
            .as_object()
            .cloned()
    }
    fn write_day(&self, day: &str, events: &[Value], truncated: bool) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let data = json!({ "day": day, "fetchedAt": now_naive(), "truncated": truncated, "events": events });
        std::fs::write(self.dir.join(format!("{day}.json")), data.to_string())
            .map_err(|e| e.to_string())
    }
    pub fn read_routings(&self) -> Value {
        std::fs::read_to_string(self.dir.join("_routings.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .filter(|v| crate::profiles::truthy(Some(v)))
            .unwrap_or(json!([]))
    }
    fn write_routings(&self, routings: &[Value]) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        std::fs::write(self.dir.join("_routings.json"), json!(routings).to_string())
            .map_err(|e| e.to_string())
    }
    /// Xóa file ngày nằm ngoài cửa sổ (file meta bắt đầu bằng "_" giữ lại).
    fn prune(&self, keep: &[String]) {
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            if !stem.starts_with('_') && !keep.iter().any(|k| k == stem) {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
    /// = load_window(days, today) -> (events, meta)
    pub fn load_window(
        &self,
        days: i64,
        today: chrono::NaiveDate,
    ) -> (Vec<Value>, serde_json::Map<String, Value>) {
        let wanted = day_range(days, today);
        let (mut events, mut missing, mut truncated) = (Vec::new(), Vec::new(), Vec::new());
        for day in &wanted {
            let Some(rec) = self.read_day(day) else {
                missing.push(day.clone());
                continue;
            };
            if crate::profiles::truthy(rec.get("truncated")) {
                truncated.push(day.clone());
            }
            if let Some(Value::Array(list)) = rec.get("events") {
                events.extend(list.iter().cloned());
            }
        }
        let mut events = dedup(events);
        let ts = |e: &Value| {
            e.get("ts")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        events.sort_by_cached_key(ts);
        let mut meta = serde_json::Map::new();
        meta.insert("days".into(), json!(wanted));
        meta.insert("missingDays".into(), json!(missing));
        meta.insert("truncatedDays".into(), json!(truncated));
        meta.insert("eventCount".into(), json!(events.len()));
        (events, meta)
    }
}

/// Tải đủ một ngày. Truy vấn chạm trần ROW_CAP là bị cắt (MPT trả dòng mới nhất trước, mất
/// phần đầu ngày), nên tách theo loại; loại nào vẫn chạm trần thì tách tiếp theo từng routing.
/// Dòng của truy vấn bị cắt vẫn giữ lại, nên không bao giờ ít hơn một truy vấn chung.
/// Trả (sự kiện đã bỏ trùng, còn bị cắt không).
// shortcut: tách tuần tự (POST đổi bộ lọc trong phiên MPT nên không chạy song song); login thấy
// hàng trăm routing sẽ chậm vài phút mỗi ngày bị cắt — nếu vậy thì tách theo nửa ngày/CID.
// Routing đã bị gỡ khỏi dropdown không tách được: vẫn có thể thiếu, ngày đó giữ cờ truncated.
async fn fetch_day<F, Fut>(
    mut fetch: F,
    routing_ids: &[String],
) -> Result<(Vec<Value>, bool), String>
where
    F: FnMut(String, &'static str) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<Value>, String>>,
{
    let mut out = fetch("0".into(), "0").await?;
    if out.len() < ROW_CAP {
        return Ok((dedup(out), false));
    }
    let mut truncated = false;
    for kind in ["block", "reactive"] {
        let rows = fetch("0".into(), kind).await?;
        let capped = rows.len() >= ROW_CAP;
        out.extend(rows);
        if !capped {
            continue;
        }
        if routing_ids.is_empty() {
            truncated = true;
        }
        for id in routing_ids {
            let rows = fetch(id.clone(), kind).await?;
            truncated |= rows.len() >= ROW_CAP;
            out.extend(rows);
        }
    }
    Ok((dedup(out), truncated))
}

/// = sync(client, cache, days, progress): bổ sung ngày còn thiếu; hôm nay và hôm qua luôn tải lại.
pub async fn sync(
    client: &mut MptClient,
    cache: &EventCache,
    days: i64,
    progress: &(dyn Fn(usize, usize, &str) + Sync),
) -> Result<Value, String> {
    client.login(false).await?;
    let today = analytics::clock::now().date_naive();
    let wanted = day_range(days, today);
    let force_from = (today - chrono::Days::new((ALWAYS_REFETCH_DAYS - 1) as u64))
        .format("%Y-%m-%d")
        .to_string();
    let todo: Vec<&String> = wanted
        .iter()
        // Ngày từng bị cắt (bản cũ chưa tách truy vấn) cũng tải lại.
        .filter(|d| {
            **d >= force_from
                || cache
                    .read_day(d)
                    .is_none_or(|r| crate::profiles::truthy(r.get("truncated")))
        })
        .collect();
    // Danh sách routing lấy trước: cần để tách ngày bị cắt. Lỗi thì giữ bản cũ.
    if let Ok(page) = client.get("/routing/reports", 60).await {
        let routings = parse_routing_options(&page.text());
        if !routings.is_empty() {
            let _ = cache.write_routings(&routings);
        }
    }
    let routing_ids: Vec<String> = cache
        .read_routings()
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|r| r.get("id").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let client = &*client;
    let mut truncated_days = Vec::new();
    for (i, day) in todo.iter().enumerate() {
        progress(i, todo.len(), day);
        let fetch = |routing_id: String, kind: &'static str| {
            let day = (*day).clone();
            async move {
                let page = client
                    .post_multipart(
                        "/routing/reports",
                        &[
                            ("routing_id", &routing_id),
                            ("cid", ""),
                            ("type", kind),
                            ("from_day", &day),
                            ("to_day", &day),
                        ],
                    )
                    .await?;
                // Hết phiên giữa chừng: báo lỗi, không ghi một ngày rỗng đè lên cache.
                if page.is_login() {
                    return Err(
                        "Phiên MPT hết hạn khi tải lịch sử khoá số, hãy tải lại.".to_string()
                    );
                }
                Ok(parse_report_rows(&page.text()))
            }
        };
        let (events, truncated) = fetch_day(fetch, &routing_ids).await?;
        cache.write_day(day, &events, truncated)?;
        if truncated {
            truncated_days.push((*day).clone());
        }
    }
    progress(todo.len(), todo.len(), "");
    cache.prune(&day_range(WINDOW_DAYS, today));
    let routing_count = match cache.read_routings() {
        Value::Array(a) => a.len(),
        Value::Object(o) => o.len(),
        _ => 0,
    };
    Ok(
        json!({ "fetchedDays": todo.len(), "truncatedDays": truncated_days, "windowDays": days, "routingCount": routing_count }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parsing_like_python() {
        assert_eq!(normalize_cid(" 842471060319"), "02471060319");
        assert_eq!(normalize_cid("919362764"), "0919362764");
        assert_eq!(normalize_cid("abc"), "");
        let html = "<table><tr><td>1</td><td> R1 </td><td>84 912</td><td>2026-12-01 10:00:00</td>\
            <td>Block <b>vt</b> by Verifier CID at 12-01 10:00:00</td><td>Block</td></tr>\
            <tr><td>2</td><td>R1</td><td>0911</td><td>t</td><td>khác</td><td>ReActive</td></tr></table>";
        let rows = parse_report_rows(html);
        assert_eq!(rows[0]["telco"], "VT");
        assert_eq!(rows[0]["actor"], "Verifier CID");
        assert_eq!(rows[0]["cid"], "0912");
        assert_eq!(rows[1]["kind"], "reactive");
        assert_eq!(rows[1]["telco"], "");
    }

    /// MPT giả: 2 routing; R1 có 1.500 block + 2.500 reactive, R2 có 300 reactive.
    /// Mỗi truy vấn trả tối đa ROW_CAP dòng.
    fn fake_mpt(routing: &str, kind: &str) -> Vec<Value> {
        let mut rows = Vec::new();
        for (r, k, n) in [
            ("1", "block", 1500),
            ("1", "reactive", 2500),
            ("2", "reactive", 300),
        ] {
            if (routing == "0" || routing == r) && (kind == "0" || kind == k) {
                rows.extend((0..n).map(|i| json!({ "routing": r, "cid": i.to_string(), "ts": "t", "kind": k, "telco": "VT" })));
            }
        }
        rows.truncate(ROW_CAP);
        rows
    }

    #[tokio::test]
    async fn truncated_day_is_split_by_kind_then_routing() {
        let calls = std::cell::RefCell::new(Vec::new());
        let fetch = |r: String, k: &'static str| {
            calls.borrow_mut().push(format!("{r}/{k}"));
            let rows = fake_mpt(&r, k);
            async move { Ok(rows) }
        };
        let ids = vec!["1".to_string(), "2".to_string()];
        let (events, truncated) = fetch_day(fetch, &ids).await.unwrap();
        // R1 reactive 2.500 vẫn vượt trần khi hỏi riêng -> còn bị cắt, nhưng đã lấy đủ phần còn lại.
        assert!(truncated);
        assert_eq!(events.len(), 1500 + ROW_CAP + 300);
        assert_eq!(
            *calls.borrow(),
            ["0/0", "0/block", "0/reactive", "1/reactive", "2/reactive"]
        );

        // Ngày không chạm trần: chỉ 1 truy vấn.
        let small = |_: String, _: &'static str| async { Ok(vec![json!({ "cid": "1" })]) };
        assert!(!fetch_day(small, &ids).await.unwrap().1);
        // Không có danh sách routing: giữ dòng đã có, báo còn bị cắt.
        let (events, truncated) = fetch_day(
            |r, k| {
                let rows = fake_mpt(&r, k);
                async move { Ok(rows) }
            },
            &[],
        )
        .await
        .unwrap();
        assert!(truncated);
        assert_eq!(events.len(), 1500 + ROW_CAP);
    }
}
