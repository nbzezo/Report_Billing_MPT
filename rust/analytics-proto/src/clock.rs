//! Giờ hiện tại của cả ứng dụng. `MPT_NOW=YYYY-MM-DDTHH:MM:SS` (giờ máy) đặt giờ lúc tiến trình
//! khởi động, sau đó đồng hồ chạy tiếp theo thời gian thật, để bộ ca kiểm tra cố định
//! (`app-cases/replay.mjs`, REPLAY_GOLDEN) chạy lại được vào ngày khác.

use chrono::{DateTime, Local, NaiveDateTime};
use std::sync::OnceLock;
use std::time::Instant;

pub fn now() -> DateTime<Local> {
    static PINNED: OnceLock<Option<(DateTime<Local>, Instant)>> = OnceLock::new();
    match PINNED.get_or_init(|| {
        let text = std::env::var("MPT_NOW").ok()?;
        let at = NaiveDateTime::parse_from_str(&text, "%Y-%m-%dT%H:%M:%S")
            .ok()?
            .and_local_timezone(Local)
            .single()?;
        Some((at, Instant::now()))
    }) {
        Some((at, start)) => *at + start.elapsed(),
        None => Local::now(),
    }
}
