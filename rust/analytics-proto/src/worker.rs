//! Giao thức và bộ nhớ đệm của analytics-worker.js: mỗi dòng stdin là một JSON
//! {id, op, dbPath, params, datasetKey, datasetBaseKey, ...}, trả {id, result} hoặc {id, error}.

use crate::billing::{self, BillingValue};
use crate::cube;
use crate::dataset::{self, DailyRow, Dataset};
use crate::details;
use crate::js;
use crate::rules;
use serde_json::{Map, Value, json};

const CUBE_CACHE: usize = 4;
const BILLING_CACHE: usize = 4;

pub struct Worker {
    /// DATASET_CACHE_LIMIT = 1: (khoá gốc, dataset).
    dataset: Option<(String, Dataset)>,
    threads: usize,
}

fn key_of(v: Option<&Value>) -> String {
    serde_json::to_string(v.unwrap_or(&json!({}))).unwrap_or_default()
}

impl Worker {
    pub fn new(threads: usize) -> Self {
        Worker {
            dataset: None,
            threads,
        }
    }

    fn load(&mut self, message: &Map<String, Value>) -> Result<&mut Dataset, String> {
        let revision_key = dataset::param(message, "datasetKey");
        let base = dataset::param(message, "datasetBaseKey");
        let key = if base.is_empty() {
            revision_key.clone()
        } else {
            base
        };
        let hit =
            matches!(&self.dataset, Some((k, d)) if *k == key && d.revision_key == revision_key);
        if !hit {
            // Dataset khác khoá thì bỏ trước khi nạp (JS giữ cả hai đến khi nạp xong).
            let previous = match self.dataset.take() {
                Some((k, d)) if k == key => Some(d),
                _ => None,
            };
            let loaded =
                dataset::load(message, previous, self.threads).map_err(|e| e.to_string())?;
            self.dataset = Some((key, loaded));
        }
        self.dataset
            .as_mut()
            .map(|(_, d)| d)
            .ok_or_else(|| "dataset chưa nạp".to_string())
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

    pub fn handle(&mut self, message: &Map<String, Value>) -> Result<Value, String> {
        let op = message
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if op == "invalidate" {
            self.dataset = None;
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
            let d = self.load(message)?;
            let cube = Self::cube_of(d, message.get("cubeParams"));
            let result = json!({ "cube": cube, "rows": dataset::preview_rows(&d.table, cap), "meta": d.meta });
            if let Some(path) = &cache {
                write_bundle_cache(path, &result);
            }
            return Ok(result);
        }
        if !matches!(op, "cube" | "detail" | "billing" | "billingDetail") {
            // JS nạp dataset trước rồi mới báo lệnh lạ.
            self.load(message)?;
            return Err(format!("Error: Unknown analytics operation: {op}"));
        }
        let d = self.load(message)?;
        match op {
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
        }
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
        let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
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
