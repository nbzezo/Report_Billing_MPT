//! Phần phân tích (= analytics-worker.js + dashboard-core.js): dùng như thư viện trong
//! máy chủ Rust (ADR-012), hoặc qua chương trình `analytics-proto` nói giao thức stdin/stdout.

mod billing;
pub mod clock;
mod cube;
mod dataset;
mod details;
mod js;
mod rules;
mod snapshot;
mod table;
mod time;
mod worker;

pub use dataset::{param, where_of};
pub use snapshot::{remove as remove_snapshot, retain as retain_snapshots};
pub use worker::Worker;
