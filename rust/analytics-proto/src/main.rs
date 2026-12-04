//! Tiến trình phân tích thay cho analytics-worker.js: cùng giao thức (mỗi dòng stdin
//! một JSON, mỗi dòng stdout một JSON {id, result} hoặc {id, error}) và cùng kết quả
//! với dashboard-core.js, nhưng dữ liệu nằm trong bảng theo cột nên tốn ít RAM hơn.
//!
//! Dùng: analytics-proto [root]   (root bị bỏ qua, giữ chỗ cho tham số của bản Node)
//! Biến môi trường ANALYTICS_THREADS: số luồng đọc SQLite (mặc định = số nhân, tối đa 8).

mod billing;
mod cube;
mod dataset;
mod details;
mod js;
mod rules;
mod table;
mod time;
mod worker;

use serde_json::{Value, json};
use std::io::{BufRead, Write};

fn main() {
    let threads = std::env::var("ANALYTICS_THREADS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or_else(|| std::thread::available_parallelism().map_or(4, |n| n.get().min(8)));
    let mut worker = worker::Worker::new(threads);
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(Value::Object(message)) => {
                let id = message.get("id").cloned().unwrap_or(Value::Null);
                match worker.handle(&message) {
                    Ok(result) => json!({ "id": id, "result": result }),
                    Err(error) => json!({ "id": id, "error": error }),
                }
            }
            Ok(_) => json!({ "id": null, "error": "message phải là object" }),
            Err(e) => json!({ "id": null, "error": format!("SyntaxError: {e}") }),
        };
        if writeln!(stdout, "{response}")
            .and_then(|()| stdout.flush())
            .is_err()
        {
            break;
        }
    }
}
