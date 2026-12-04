//! Hành vi JavaScript cần giữ đúng từng ký tự: trim, toFixed, Math.round,
//! localeCompare (ICU en-US như Node), thứ tự khoá của object thường.

use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed};
use icu_locale_core::locale;
use std::cmp::Ordering;
use std::sync::LazyLock;

/// Khoảng trắng + xuống dòng theo ECMAScript (String.prototype.trim, \s), gồm cả U+FEFF.
pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

pub fn trim(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// = String(number).
pub fn number_string(f: f64) -> String {
    if f.is_nan() {
        "NaN".into()
    } else if f.is_infinite() {
        if f > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        }
    } else if f == 0.0 {
        "0".into()
    } else if f.fract() == 0.0 && f.abs() < 1e21 {
        format!("{}", f as i128)
    } else {
        format!("{f}")
    }
}

/// x có đúng dạng lẻ × 2^-(d+1), tức x·10^d kết thúc đúng bằng ...5 ở chữ số d+1?
/// Chỉ khi đó toFixed của JS (lấy số lớn hơn) và format của Rust (lấy số chẵn) khác nhau.
fn is_tie(x: f64, digits: i32) -> bool {
    let bits = x.abs().to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (mant, e) = if exp == 0 {
        (frac, -1074)
    } else {
        (frac | (1 << 52), exp - 1075)
    };
    mant != 0 && e + mant.trailing_zeros() as i32 == -(digits + 1)
}

/// = x.toFixed(digits)
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return number_string(x);
    }
    let x = if x == 0.0 { 0.0 } else { x };
    if is_tie(x, digits as i32) {
        let scale = 10f64.powi(digits as i32);
        let up = ((x.abs() * scale).floor() + 1.0) / scale;
        let s = format!("{up:.digits$}");
        if x < 0.0 { format!("-{s}") } else { s }
    } else {
        format!("{x:.digits$}")
    }
}

/// = +x.toFixed(digits)
pub fn fixed(x: f64, digits: usize) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let v: f64 = to_fixed(x, digits).parse().unwrap_or(x);
    if v == 0.0 { 0.0 } else { v } // JSON.stringify(-0) = "0"
}
pub fn fixed2(x: f64) -> f64 {
    fixed(x, 2)
}
/// JS: b ? +(a*100/b).toFixed(2) : 0
pub fn rate(a: impl Into<f64>, b: impl Into<f64>) -> f64 {
    let (a, b) = (a.into(), b.into());
    if b == 0.0 { 0.0 } else { fixed2(a * 100.0 / b) }
}
/// JS: b ? +(a/b*100).toFixed(2) : 0 (thứ tự phép tính khác `rate`)
pub fn share(a: impl Into<f64>, b: impl Into<f64>) -> f64 {
    let (a, b) = (a.into(), b.into());
    if b == 0.0 { 0.0 } else { fixed2(a / b * 100.0) }
}

/// = Math.round
pub fn round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    let f = x.floor();
    if x - f >= 0.5 { f + 1.0 } else { f }
}

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default()).unwrap_or_else(|_| {
        // INFALLIBLE: dữ liệu en-US được biên dịch sẵn trong icu_collator.
        unreachable!("thiếu dữ liệu collation en-US")
    })
});
/// = a.localeCompare(b) với Intl mặc định của Node (en-US, ICU).
pub fn locale_cmp(a: &str, b: &str) -> Ordering {
    COLLATOR.compare(a, b)
}

/// Khoá "chỉ số mảng" của JS ("0", "12"... < 2^32 - 1, không có số 0 đứng đầu):
/// Object.keys/values đưa các khoá này lên trước, tăng dần theo số.
pub fn array_index(s: &str) -> Option<u32> {
    if s.is_empty()
        || s.len() > 10
        || (s.len() > 1 && s.starts_with('0'))
        || !s.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    s.parse::<u64>()
        .ok()
        .filter(|&v| v < u64::from(u32::MAX))
        .map(|v| v as u32)
}

/// Thứ tự duyệt Object.keys/values của một object thường mà khoá thêm theo `keys`
/// (thứ tự thêm vào): khoá chỉ số mảng trước (tăng dần), rồi các khoá còn lại.
pub fn object_order<'a, K: Copy>(keys: impl IntoIterator<Item = (K, &'a str)>) -> Vec<K> {
    let mut numeric = Vec::new();
    let mut other = Vec::new();
    for (k, s) in keys {
        match array_index(s) {
            Some(n) => numeric.push((n, k)),
            None => other.push(k),
        }
    }
    numeric.sort_by_key(|&(n, _)| n);
    numeric.into_iter().map(|(_, k)| k).chain(other).collect()
}

/// So sánh chuỗi như toán tử < của JS (theo đơn vị UTF-16).
pub fn utf16_cmp(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        return a.cmp(b);
    }
    a.encode_utf16().cmp(b.encode_utf16())
}

/// = Number(x) cho giá trị JSON (dùng cho cấu hình từ giao diện).
pub fn to_number(v: Option<&serde_json::Value>) -> f64 {
    use serde_json::Value;
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let t = trim(s);
            if t.is_empty() {
                0.0
            } else {
                t.parse().unwrap_or(f64::NAN)
            }
        }
        Some(_) => f64::NAN,
    }
}
/// Giá trị JSON có "truthy" theo JS không.
pub fn truthy(v: Option<&serde_json::Value>) -> bool {
    use serde_json::Value;
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}
/// = String(x) cho giá trị JSON (chuỗi giữ nguyên, số theo cách JS in số).
pub fn to_js_string(v: Option<&serde_json::Value>) -> String {
    use serde_json::Value;
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.as_f64().map_or_else(|| n.to_string(), number_string),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|x| {
                if x.is_null() {
                    String::new()
                } else {
                    to_js_string(Some(x))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn to_fixed_matches_js() {
        assert_eq!(to_fixed(0.125, 2), "0.13");
        assert_eq!(to_fixed(2.675, 2), "2.67");
        assert_eq!(to_fixed(-0.125, 2), "-0.13");
        assert_eq!(to_fixed(0.5, 0), "1");
        assert_eq!(to_fixed(2.5, 0), "3");
        assert_eq!(to_fixed(1.25, 1), "1.3");
        assert_eq!(to_fixed(-0.0, 1), "0.0");
        assert_eq!(to_fixed(-0.001, 2), "-0.00");
        assert_eq!(fixed2(-0.001).to_bits(), 0.0f64.to_bits());
        assert_eq!(fixed2(33.333_333), 33.33);
        assert_eq!(rate(1u32, 3u32), 33.33);
    }

    #[test]
    fn js_object_key_order() {
        let keys = ["b", "10", "a", "2", "012", "4294967295"];
        let order = object_order(keys.iter().enumerate().map(|(i, s)| (i, *s)));
        assert_eq!(
            order.iter().map(|&i| keys[i]).collect::<Vec<_>>(),
            ["2", "10", "b", "a", "012", "4294967295"]
        );
    }

    #[test]
    fn locale_compare_like_node() {
        let mut v = vec!["b", "B", "a", "_x", "-x", "10", "9", "a b", "ab", "Á", "A"];
        v.sort_by(|a, b| locale_cmp(a, b));
        assert_eq!(
            v,
            ["_x", "-x", "10", "9", "a", "A", "Á", "a b", "ab", "b", "B"]
        );
    }

    #[test]
    fn math_round_and_numbers() {
        assert_eq!(round(2.5), 3.0);
        assert_eq!(round(-2.5), -2.0);
        assert_eq!(round(0.499_999_999_999_999_94), 0.0);
        assert_eq!(number_string(5.0), "5");
        assert_eq!(number_string(0.1), "0.1");
    }
}
