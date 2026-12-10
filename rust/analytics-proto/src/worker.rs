//! Giao thức và bộ nhớ đệm của analytics-worker.js: mỗi dòng stdin là một JSON
//! {id, op, dbPath, params, datasetKey, datasetBaseKey, ...}, trả {id, result} hoặc {id, error}.

use crate::billing::{self, BillingValue};
use crate::cube;
use crate::dataset::{self, DailyRow, Dataset};
use crate::details;
use crate::js;
use crate::rules;
use serde_json::{Map, Value, json};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

const CUBE_CACHE: usize = 4;
const BILLING_CACHE: usize = 4;

/// Ô chứa một dataset; khoá riêng nên hai yêu cầu cùng dataset chạy lần lượt (dùng chung
/// cache cube/cước), còn yêu cầu trên dataset khác chạy song song (ADR-025).
type Cell = Arc<Mutex<Option<Dataset>>>;

struct Slot {
    /// Khoá gốc (datasetBaseKey, hoặc datasetKey khi không có).
    key: String,
    /// Số dòng của dataset đã nạp (0 khi đang nạp), để giới hạn RAM.
    rows: usize,
    cell: Cell,
}

pub struct Worker {
    threads: usize,
    max_datasets: usize,
    max_rows: usize,
    /// Dùng gần nhất đứng đầu. Chỉ giữ khoá này lúc tìm/thêm/bỏ ô, không giữ khi tính.
    slots: Mutex<Vec<Slot>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn key_of(v: Option<&Value>) -> String {
    serde_json::to_string(v.unwrap_or(&json!({}))).unwrap_or_default()
}

impl Worker {
    /// Giữ một dataset trong RAM (DATASET_CACHE_LIMIT = 1 của analytics-worker.js).
    pub fn new(threads: usize) -> Self {
        Self::with_limits(threads, 1, usize::MAX)
    }

    /// Giữ tối đa `max_datasets` dataset, tổng không quá `max_rows` dòng; dataset đang dùng
    /// luôn được giữ (ADR-025).
    pub fn with_limits(threads: usize, max_datasets: usize, max_rows: usize) -> Self {
        Worker {
            threads,
            max_datasets: max_datasets.max(1),
            max_rows,
            slots: Mutex::new(Vec::new()),
        }
    }

    /// Bỏ các ô dùng lâu nhất vượt giới hạn số dataset hoặc tổng số dòng; `current` luôn giữ.
    /// Ô bị bỏ mà còn yêu cầu đang dùng thì dataset được giải phóng khi yêu cầu đó xong.
    fn evict(slots: &mut Vec<Slot>, current: &Cell, max_datasets: usize, max_rows: usize) {
        let mut count = 1;
        let mut rows = slots
            .iter()
            .find(|s| Arc::ptr_eq(&s.cell, current))
            .map_or(0, |s| s.rows);
        slots.retain(|s| {
            if Arc::ptr_eq(&s.cell, current) {
                return true;
            }
            let keep = count < max_datasets && rows.saturating_add(s.rows) <= max_rows;
            if keep {
                count += 1;
                rows += s.rows;
            }
            keep
        });
    }

    /// Chạy `f` trên dataset của `message` (nạp mới, hoặc vá dataset cùng khoá gốc khi revision đổi).
    fn with_dataset<R>(
        &self,
        message: &Map<String, Value>,
        f: impl FnOnce(&mut Dataset) -> R,
    ) -> Result<R, String> {
        let revision_key = dataset::param(message, "datasetKey");
        let base = dataset::param(message, "datasetBaseKey");
        let key = if base.is_empty() {
            revision_key.clone()
        } else {
            base
        };
        let cell = {
            let mut slots = lock(&self.slots);
            let slot = match slots.iter().position(|s| s.key == key) {
                Some(pos) => slots.remove(pos),
                None => Slot {
                    key,
                    rows: 0,
                    cell: Arc::new(Mutex::new(None)),
                },
            };
            let cell = slot.cell.clone();
            slots.insert(0, slot);
            // Dataset khác khoá vượt giới hạn thì bỏ trước khi nạp (JS giữ cả hai đến khi nạp xong).
            Self::evict(&mut slots, &cell, self.max_datasets, self.max_rows);
            cell
        };
        let mut guard = match cell.lock() {
            Ok(guard) => guard,
            // Lần tính trước bị panic: dataset có thể dở dang, bỏ đi để nạp lại.
            Err(poisoned) => {
                let mut guard = poisoned.into_inner();
                *guard = None;
                cell.clear_poison();
                guard
            }
        };
        if !guard
            .as_ref()
            .is_some_and(|d| d.revision_key == revision_key)
        {
            let previous = guard.take();
            let loaded =
                dataset::load(message, previous, self.threads).map_err(|e| e.to_string())?;
            let rows = loaded.table.len();
            *guard = Some(loaded);
            let mut slots = lock(&self.slots);
            if let Some(slot) = slots.iter_mut().find(|s| Arc::ptr_eq(&s.cell, &cell)) {
                slot.rows = rows;
            }
            Self::evict(&mut slots, &cell, self.max_datasets, self.max_rows);
        }
        let d = guard
            .as_mut()
            .ok_or_else(|| "dataset chưa nạp".to_string())?;
        Ok(f(d))
    }

    fn cube_of(d: &mut Dataset, params: Option<&Value>) -> Value {
        let key = key_of(params);
        if let Some((_, v)) = d.cubes.iter().find(|(k, _)| *k == key) {
            return v.clone();
        }
        let empty = Map::new();
        let p = params.and_then(Value::as_object).unwrap_or(&empty);
        let clock = |k: &str, full: &str| {
            !js::truthy(p.get(k)) || p.get(k).and_then(Value::as_str) == Some(full)
        };
        let minutes = match &d.daily {
            Some(rows) if clock("startTime", "00:00") && clock("endTime", "23:59") => {
                let daily = DailyRow::filter(rows, p);
                Some(cube::basic::minutes_per_day(daily.iter().map(|r| {
                    (
                        r.date.as_str(),
                        r.billsec,
                        rules::direction_class(&r.direction),
                    )
                })))
            }
            _ => None,
        };
        let value = cube::build(&d.table, p, minutes);
        d.cubes.push((key, value.clone()));
        if d.cubes.len() > CUBE_CACHE {
            d.cubes.remove(0);
        }
        value
    }

    /// Vị trí kết quả billingOf(dataset, cfg) trong cache (tính nếu chưa có).
    fn billing_pos(d: &mut Dataset, cfg: Option<&Value>) -> usize {
        let key = key_of(cfg);
        if let Some(pos) = d.billing.iter().position(|(k, _)| *k == key) {
            return pos;
        }
        let empty = Map::new();
        let value = billing::billing_of(&d.table, cfg.and_then(Value::as_object).unwrap_or(&empty));
        d.billing.push((key, value));
        if d.billing.len() > BILLING_CACHE {
            d.billing.remove(0);
        }
        d.billing.len() - 1
    }

    pub fn handle(&self, message: &Map<String, Value>) -> Result<Value, String> {
        let op = message
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if op == "invalidate" {
            lock(&self.slots).clear();
            return Ok(json!({ "ok": true }));
        }
        if op == "detail"
            && let Some(result) = details::query_sql(message)
        {
            return result.map_err(|e| e.to_string());
        }
        if op == "bundle" {
            let limit = js::to_number(message.get("previewLimit"));
            let cap = (if limit == 0.0 || limit.is_nan() {
                50_000.0
            } else {
                limit
            })
            .clamp(1.0, 50_000.0) as usize;
            let cache = bundle_cache_path(message, cap);
            if let Some(hit) = cache.as_deref().and_then(read_bundle_cache) {
                return Ok(hit);
            }
            let result = self.with_dataset(message, |d| {
                let cube = Self::cube_of(d, message.get("cubeParams"));
                json!({ "cube": cube, "rows": dataset::preview_rows(&d.table, cap), "meta": d.meta })
            })?;
            if let Some(path) = &cache {
                write_bundle_cache(path, &result);
            }
            return Ok(result);
        }
        if !matches!(op, "cube" | "detail" | "billing" | "billingDetail") {
            // JS nạp dataset trước rồi mới báo lệnh lạ.
            self.with_dataset(message, |_| ())?;
            return Err(format!("Error: Unknown analytics operation: {op}"));
        }
        self.with_dataset(message, |d| match op {
            "cube" => {
                let cube = Self::cube_of(d, message.get("cubeParams"));
                Ok(json!({ "cube": cube, "meta": d.meta }))
            }
            "detail" => {
                let empty = Map::new();
                let p = message
                    .get("detailParams")
                    .and_then(Value::as_object)
                    .unwrap_or(&empty);
                let offset = {
                    let v = js::to_number(message.get("offset"));
                    if v.is_nan() { 0.0 } else { v }
                };
                let limit = if js::truthy(message.get("limit")) {
                    js::to_number(message.get("limit"))
                } else {
                    25.0
                };
                Ok(details::query_dataset(&d.table, p, offset, limit))
            }
            "billing" => {
                let pos = Self::billing_pos(d, message.get("cfg"));
                let (t, value): (&_, &BillingValue) = (&d.table, &d.billing[pos].1);
                Ok(
                    json!({ "report": value.to_json(t, false), "rowCount": value.row_count, "forecast": value.forecast,
                    "detailCount": value.detail.len() }),
                )
            }
            _ => {
                let offset = {
                    let v = js::to_number(message.get("offset"));
                    if v.is_nan() { 0.0 } else { v.max(0.0) }
                };
                let raw_limit = js::to_number(message.get("limit"));
                let limit = (if raw_limit == 0.0 || raw_limit.is_nan() {
                    5000.0
                } else {
                    raw_limit
                })
                .clamp(1.0, 10_000.0);
                let pos = Self::billing_pos(d, message.get("cfg"));
                let (t, value): (&_, &BillingValue) = (&d.table, &d.billing[pos].1);
                let rows: Vec<Value> = value
                    .detail
                    .iter()
                    .skip(offset as usize)
                    .take(limit as usize)
                    .map(|&x| value.detail_json(t, x))
                    .collect();
                Ok(
                    json!({ "rows": rows, "total": value.detail.len(), "offset": offset, "limit": limit }),
                )
            }
        })?
    }
}

// ---------------------------------------------------------------- cache bundle trên đĩa
// = bundleCachePath/readBundleCache/writeBundleCache của analytics-worker.js: kết quả bundle
// lưu ở .cache/analytics-bundles-rs (thư mục riêng, không lẫn với bản Node), tối đa 8 file.
const BUNDLE_CACHE_LIMIT: usize = 8;

fn fnv(seed: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(seed, |h, &b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    })
}
fn bundle_cache_path(message: &Map<String, Value>, cap: usize) -> Option<std::path::PathBuf> {
    if std::env::var("ANALYTICS_BUNDLE_CACHE").is_ok_and(|v| v == "0") {
        return None;
    }
    let db = message.get("dbPath").and_then(Value::as_str)?;
    let root = std::path::Path::new(db).parent()?.parent()?;
    // Bản build mới (logic có thể đổi) -> khóa mới.
    let build = std::env::current_exe()
        .ok()
        .and_then(|p| p.metadata().ok())
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    let signature = json!([
        2,
        build.to_string(),
        db,
        message.get("datasetKey"),
        message.get("params"),
        message.get("cubeParams"),
        cap
    ])
    .to_string();
    let key = format!(
        "{:016x}{:016x}",
        fnv(0xcbf2_9ce4_8422_2325, signature.as_bytes()),
        fnv(0x6c62_272e_07bb_0142, signature.as_bytes())
    );
    Some(
        root.join(".cache")
            .join("analytics-bundles-rs")
            .join(format!("{key}.json")),
    )
}
fn read_bundle_cache(path: &std::path::Path) -> Option<Value> {
    let value: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if !(value.get("cube").is_some()
        && value.get("meta").is_some()
        && value.get("rows").is_some_and(Value::is_array))
    {
        return None;
    }
    // Chạm thời gian sửa để dọn theo "dùng lâu nhất".
    let _ = std::fs::File::options()
        .append(true)
        .open(path)
        .and_then(|f| f.set_modified(std::time::SystemTime::now()));
    Some(value)
}
fn write_bundle_cache(path: &std::path::Path, value: &Value) {
    let _ = (|| -> std::io::Result<()> {
        let dir = path.parent().ok_or(std::io::ErrorKind::NotFound)?;
        std::fs::create_dir_all(dir)?;
        let tmp = path.with_extension(crate::snapshot::tmp_suffix(""));
        std::fs::write(&tmp, value.to_string())?;
        std::fs::rename(&tmp, path)?;
        let mut files: Vec<(std::time::SystemTime, std::path::PathBuf)> = std::fs::read_dir(dir)?
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        files.sort_by_key(|f| std::cmp::Reverse(f.0));
        for (_, old) in files.into_iter().skip(BUNDLE_CACHE_LIMIT) {
            let _ = std::fs::remove_file(old);
        }
        Ok(())
    })();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot(key: &str, rows: usize) -> Slot {
        Slot {
            key: key.into(),
            rows,
            cell: Arc::new(Mutex::new(None)),
        }
    }
    fn keys(slots: &[Slot]) -> Vec<&str> {
        slots.iter().map(|s| s.key.as_str()).collect()
    }

    #[test]
    fn evict_keeps_most_recent_within_count() {
        let mut slots = vec![slot("a", 10), slot("b", 10), slot("c", 10), slot("d", 10)];
        let current = slots[0].cell.clone();
        Worker::evict(&mut slots, &current, 3, usize::MAX);
        assert_eq!(keys(&slots), ["a", "b", "c"]);
        // Một dataset (ứng dụng một người): chỉ còn dataset đang dùng.
        Worker::evict(&mut slots, &current, 1, usize::MAX);
        assert_eq!(keys(&slots), ["a"]);
    }

    #[test]
    fn evict_respects_row_budget_and_never_drops_current() {
        let mut slots = vec![slot("new", 0), slot("b", 40), slot("c", 50), slot("d", 5)];
        let current = slots[0].cell.clone();
        // Bỏ c (40 + 50 > 60) nhưng vẫn giữ d (40 + 5 <= 60), theo thứ tự dùng gần nhất.
        Worker::evict(&mut slots, &current, 10, 60);
        assert_eq!(keys(&slots), ["new", "b", "d"]);
        // Dataset đang dùng lớn hơn cả ngân sách: vẫn giữ, bỏ các dataset khác.
        let current = slots[2].cell.clone();
        slots[2].rows = 100;
        Worker::evict(&mut slots, &current, 10, 60);
        assert_eq!(keys(&slots), ["d"]);
    }

    #[test]
    fn invalidate_clears_cache() {
        let worker = Worker::with_limits(1, 3, usize::MAX);
        lock(&worker.slots).push(slot("a", 1));
        let mut message = Map::new();
        message.insert("op".into(), json!("invalidate"));
        assert_eq!(worker.handle(&message), Ok(json!({ "ok": true })));
        assert!(lock(&worker.slots).is_empty());
    }

    #[test]
    fn worker_is_shared_between_threads() {
        fn assert_sync<T: Send + Sync>() {}
        assert_sync::<Worker>();
    }
}
