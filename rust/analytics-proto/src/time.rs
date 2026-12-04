//! Ngày giờ: mốc "YYYY-MM-DD HH:MM:SS" lưu dạng giây ngây thơ (đọc như UTC) để tái
//! tạo đúng chuỗi; đổi sang epoch ms theo múi giờ máy như `Date` của JS khi cần.

use chrono::{LocalResult, Offset, TimeZone};
use rustc_hash::FxHashMap;
use std::cell::RefCell;

pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

pub fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

pub fn days_in_month(y: i64, m: i64) -> i64 {
    match m {
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

pub fn date_string(day: i64) -> String {
    let (y, m, d) = civil_from_days(day);
    format!("{y:04}-{m:02}-{d:02}")
}
pub fn stamp_string(secs: i64) -> String {
    let t = secs.rem_euclid(86_400);
    format!(
        "{} {:02}:{:02}:{:02}",
        date_string(secs.div_euclid(86_400)),
        t / 3600,
        t % 3600 / 60,
        t % 60
    )
}
/// 0 = Chủ nhật ... 6 = thứ Bảy (1970-01-01 là thứ Năm).
pub fn weekday(day: i64) -> i64 {
    (day + 4).rem_euclid(7)
}

fn digits(b: &[u8]) -> Option<i64> {
    b.iter().try_fold(0i64, |acc, &c| {
        c.is_ascii_digit().then(|| acc * 10 + i64::from(c - b'0'))
    })
}

/// Tách "YYYY-MM-DD?HH:MM:SS" (? là `sep`) thành giây ngây thơ. `strict` = ngày phải
/// có thật trong tháng (để tái tạo đúng chuỗi); không strict thì như Date.parse của V8:
/// nhận ngày 1..31 với mọi tháng và cộng dồn sang tháng sau.
fn parse_parts(s: &str, sep: u8, strict: bool) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 19
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != sep
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let (y, mo, d) = (digits(&b[0..4])?, digits(&b[5..7])?, digits(&b[8..10])?);
    let (h, mi, sec) = (
        digits(&b[11..13])?,
        digits(&b[14..16])?,
        digits(&b[17..19])?,
    );
    let max_day = if strict { days_in_month(y, mo) } else { 31 };
    if !(1..=12).contains(&mo) || d < 1 || d > max_day || h > 23 || mi > 59 || sec > 59 {
        return None;
    }
    Some(days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + sec)
}
/// Mốc đúng khuôn, ngày có thật -> giây ngây thơ (đổi ngược ra đúng chuỗi gốc).
pub fn parse_stamp(s: &str) -> Option<i64> {
    parse_parts(s, b' ', true)
}
/// = stampToMs / Date.parse(s.replace(' ','T')) cho các khuôn hay gặp; khuôn khác -> None (NaN).
pub fn parse_loose(s: &str) -> Option<i64> {
    parse_parts(s, b' ', false).or_else(|| parse_parts(s, b'T', false))
}

thread_local! {
    static OFFSETS: RefCell<FxHashMap<i64, i64>> = RefCell::new(FxHashMap::default());
}
/// Độ lệch múi giờ máy (giây) cho giờ địa phương `naive` (nhớ theo từng giờ).
fn offset_of_local(naive: i64) -> i64 {
    let hour = naive.div_euclid(3600);
    OFFSETS.with(|m| {
        *m.borrow_mut().entry(hour).or_insert_with(|| {
            let found = |secs: i64| match chrono::DateTime::from_timestamp(secs, 0)
                .map(|d| chrono::Local.from_local_datetime(&d.naive_utc()))
            {
                Some(LocalResult::Single(t)) | Some(LocalResult::Ambiguous(t, _)) => {
                    Some(i64::from(t.offset().fix().local_minus_utc()))
                }
                _ => None,
            };
            // Giờ không tồn tại (nhảy giờ mùa hè): dùng độ lệch trước khi nhảy, như V8.
            found(hour * 3600)
                .or_else(|| found(hour * 3600 - 3600))
                .unwrap_or(0)
        })
    })
}
/// Giờ địa phương ngây thơ -> epoch ms (= new Date(y, m, d, h, mi, s).getTime()).
pub fn local_to_epoch_ms(naive: i64) -> i64 {
    (naive - offset_of_local(naive)) * 1000
}
/// epoch ms -> giây ngây thơ theo giờ địa phương (Date cắt phần lẻ ms về 0 như TimeClip).
pub fn epoch_to_local(ms: f64) -> i64 {
    let secs = (ms.trunc() as i64).div_euclid(1000);
    let offset = chrono::Local
        .timestamp_opt(secs, 0)
        .single()
        .map_or(0, |t| i64::from(t.offset().fix().local_minus_utc()));
    secs + offset
}
/// = localISODateTime(new Date(ms))
pub fn local_iso_date_time(ms: f64) -> String {
    stamp_string(epoch_to_local(ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamps_round_trip_and_roll_over_like_v8() {
        let v = parse_stamp("2026-10-06 06:18:18").unwrap_or_default();
        assert_eq!(stamp_string(v), "2026-10-06 06:18:18");
        assert_eq!(weekday(v.div_euclid(86_400)), 2); // thứ Ba
        assert_eq!(parse_stamp("2026-02-30 00:00:00"), None);
        assert_eq!(
            parse_loose("2026-02-30 00:00:00").map(stamp_string),
            Some("2026-03-02 00:00:00".into())
        );
        assert_eq!(parse_loose("2026-13-01 00:00:00"), None);
        assert!(parse_loose("2026-10-06T06:18:18").is_some());
    }

    #[test]
    fn local_time_round_trip() {
        let naive = parse_stamp("2026-11-01 08:30:15").unwrap_or_default();
        let ms = local_to_epoch_ms(naive);
        assert_eq!(local_iso_date_time(ms as f64), "2026-11-01 08:30:15");
        assert_eq!(
            local_iso_date_time(ms as f64 + 999.9),
            "2026-11-01 08:30:15"
        );
    }
}
