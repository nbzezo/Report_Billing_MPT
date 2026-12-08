//! Quy tắc nghiệp vụ của dashboard-core.js: phân loại cuộc gọi, đầu số, nhà mạng, hướng gọi.

use crate::js;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[repr(u8)]
pub enum Conn {
    Fail = 0,
    CidBlocked = 1,
    NonSystem = 2,
    NoAnswer = 3,
    Cancelled = 4,
    Connected = 5,
    Unknown = 6,
}
impl Conn {
    /// Thứ tự khoá của emptyConnCounts().
    pub const ALL: [Conn; 7] = [
        Conn::Fail,
        Conn::CidBlocked,
        Conn::NonSystem,
        Conn::NoAnswer,
        Conn::Cancelled,
        Conn::Connected,
        Conn::Unknown,
    ];
    pub fn name(self) -> &'static str {
        [
            "Fail",
            "CID_Blocked",
            "Non-System Failure",
            "No Answer",
            "Cancelled",
            "Connected",
            "Unknown",
        ][self as usize]
    }
    /// Fail / CID_Blocked / No Answer / Cancelled.
    pub fn is_issue(self) -> bool {
        matches!(
            self,
            Conn::Fail | Conn::CidBlocked | Conn::NoAnswer | Conn::Cancelled
        )
    }
}

pub const FAIL_CAUSES: [&str; 23] = [
    "NO_ROUTE_DESTINATION",
    "DESTINATION_OUT_OF_ORDER",
    "NORMAL_TEMPORARY_FAILURE",
    "NETWORK_OUT_OF_ORDER",
    "SWITCH_CONGESTION",
    "CONGESTION",
    "RECOVERY_ON_TIMER_EXPIRE",
    "MANDATORY_IE_MISSING",
    "INCOMPATIBLE_DESTINATION",
    "BEARERCAPABILITY_NOTAVAIL",
    "SERVICE_NOT_IMPLEMENTED",
    "FACILITY_NOT_IMPLEMENTED",
    "MEDIA_TIMEOUT",
    "MEDIA_ERROR",
    "INTERWORKING",
    "CALL_BLOCKED",
    "OUTGOING_CALL_BARRED",
    "INCOMING_CALL_BARRED",
    "REQUESTED_CHAN_UNAVAIL",
    "UNKNOWN",
    "UNSPECIFIED",
    "CRASH",
    "SYSTEM_SHUTDOWN",
];
pub const NON_SYSTEM_CAUSES: [&str; 2] = ["UNALLOCATED_NUMBER", "INVALID_NUMBER_FORMAT"];
pub const NO_ANSWER_CAUSES: [&str; 6] = [
    "NO_USER_RESPONSE",
    "NO_ANSWER",
    "USER_BUSY",
    "USER_NOT_REGISTERED",
    "SUBSCRIBER_ABSENT",
    "NORMAL_UNSPECIFIED",
];
pub const CANCELLED_CAUSES: [&str; 4] = [
    "ORIGINATOR_CANCEL",
    "LOSE_RACE",
    "MANAGER_REQUEST",
    "BLIND_TRANSFER",
];

#[derive(Clone, Copy)]
pub enum Hangup {
    Other,
    Rejected,
    NonSystem,
    Fail,
    Cancelled,
    NoAnswer,
}
pub fn hangup_group(raw: &str) -> Hangup {
    let h = js::trim(raw).to_uppercase();
    let h = h.as_str();
    if h == "CALL_REJECTED" {
        Hangup::Rejected
    } else if NON_SYSTEM_CAUSES.contains(&h) {
        Hangup::NonSystem
    } else if FAIL_CAUSES.contains(&h) {
        Hangup::Fail
    } else if CANCELLED_CAUSES.contains(&h) {
        Hangup::Cancelled
    } else if NO_ANSWER_CAUSES.contains(&h) {
        Hangup::NoAnswer
    } else {
        Hangup::Other
    }
}
/// = classifyCall(rec); `duration`/`billsec` = Number(x || 0).
pub fn classify(duration: f64, billsec: f64, hangup: Hangup) -> Conn {
    match hangup {
        _ if billsec > 0.0 => Conn::Connected,
        Hangup::Rejected => Conn::CidBlocked,
        Hangup::NonSystem => Conn::NonSystem,
        Hangup::Fail => Conn::Fail,
        Hangup::Cancelled => Conn::Cancelled,
        Hangup::NoAnswer => Conn::NoAnswer,
        _ if duration > 0.0 => Conn::NoAnswer,
        _ if duration == 0.0 => Conn::Fail,
        _ => Conn::Unknown,
    }
}

/// = CLASSIFICATION_SQL của analytics-worker.js (dựng từ chính classifyCall).
pub fn classification_sql() -> String {
    const WS: &str = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
    let quote = |v: &str| format!("'{}'", v.replace('\'', "''"));
    let mut causes: Vec<&str> = vec!["CALL_REJECTED"];
    for c in FAIL_CAUSES
        .iter()
        .chain(&NON_SYSTEM_CAUSES)
        .chain(&NO_ANSWER_CAUSES)
        .chain(&CANCELLED_CAUSES)
    {
        if !causes.contains(c) {
            causes.push(c);
        }
    }
    let branches: Vec<String> = causes
        .iter()
        .map(|cause| {
            let zero = classify(0.0, 0.0, hangup_group(cause)).name();
            let answered = classify(0.0, 1.0, hangup_group(cause)).name();
            let result = if zero == answered {
                quote(zero)
            } else {
                format!(
                    "CASE WHEN COALESCE(billsec,0)>0 THEN {} ELSE {} END",
                    quote(answered),
                    quote(zero)
                )
            };
            format!("WHEN {} THEN {result}", quote(cause))
        })
        .collect();
    let other = |d: f64, b: f64| quote(classify(d, b, Hangup::Other).name());
    format!(
        "CASE UPPER(TRIM(COALESCE(hangup_cause,''),{WS})) {} ELSE CASE WHEN COALESCE(billsec,0)>0 THEN {} \
        WHEN COALESCE(duration,0)>0 THEN {} WHEN COALESCE(duration,0)=0 THEN {} ELSE {} END END",
        branches.join(" "),
        other(0.0, 1.0),
        other(1.0, 0.0),
        other(0.0, 0.0),
        other(-1.0, 0.0)
    )
}

/// = normalizeCidNational
pub fn normalize_cid(raw: &str) -> String {
    let d: String = raw.chars().filter(char::is_ascii_digit).collect();
    if d.is_empty() {
        d
    } else if let Some(rest) = d.strip_prefix("84") {
        format!("0{rest}")
    } else if d.starts_with('0') {
        d
    } else {
        format!("0{d}")
    }
}

pub const PREFIXES: [&str; 10] = [
    "_024", "_028", "_099", "_059", "_092", "_058", "vbn_vt", "vbn_vina", "vbn_mobi", "Other",
];
pub const PREFIX_OTHER: u8 = 9;
/// = mapPrefix -> chỉ số trong PREFIXES.
pub fn map_prefix(caller: &str) -> u8 {
    const VIETTEL: [&str; 12] = [
        "32", "33", "34", "35", "36", "37", "38", "39", "86", "96", "97", "98",
    ];
    const VINA: [&str; 8] = ["81", "82", "83", "84", "85", "88", "91", "94"];
    const MOBI: [&str; 8] = ["70", "76", "77", "78", "79", "89", "90", "93"];
    let s = normalize_cid(caller);
    if s.len() < 2 {
        return PREFIX_OTHER;
    }
    let (p2, p3, p4) = (&s[..2], s.get(..3).unwrap_or(""), s.get(..4).unwrap_or(""));
    let in3 = |set: &[&str]| p3.len() == 3 && p3.starts_with('0') && set.contains(&&p3[1..]);
    if p4 == "8424" || p2 == "24" || p3 == "024" {
        0
    } else if p4 == "8428" || p2 == "28" || p3 == "028" {
        1
    } else if p3 == "099" || p2 == "99" {
        2
    } else if p3 == "059" || p2 == "59" {
        3
    } else if p3 == "092" || p2 == "92" {
        4
    } else if p3 == "058" || p2 == "58" {
        5
    } else if VIETTEL.contains(&p2) || in3(&VIETTEL) {
        6
    } else if VINA.contains(&p2) || in3(&VINA) {
        7
    } else if MOBI.contains(&p2) || in3(&MOBI) {
        8
    } else {
        PREFIX_OTHER
    }
}

/// = normalizeTelcoName (raw = String(raw || '')).
pub fn normalize_telco(raw: &str) -> String {
    let v = js::trim(raw);
    if v.is_empty() {
        return "Unknown".into();
    }
    let key: String = v
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .collect();
    let mapped = match key.as_str() {
        "vina" | "vinaphone" | "vnpt" | "vinaphon" => "VinaPhone",
        "viettel" | "vt" => "Viettel",
        "mobi" | "mobifone" | "mobiphone" | "mphone" => "MobiFone",
        "vietnamobile" | "vietnammobile" | "vnmobile" | "vnmobi" => "Vietnamobile",
        "gmobile" | "beeline" | "gtel" => "Gmobile",
        "fixed" | "landline" | "pstn" | "local" => "Cố định",
        "itel" => "Itel",
        "wintel" => "Wintel",
        "reddi" => "Reddi",
        "vnsky" => "VNSKY",
        _ => v,
    };
    mapped.into()
}
/// = _GW_TELCO_KEY[telcoBlockCode(telco)] || 'other'
pub fn telco_block_key(telco: &str) -> &'static str {
    match normalize_telco(telco).as_str() {
        "Viettel" => "viettel",
        "MobiFone" => "mobi",
        "VinaPhone" => "vina",
        _ => "other",
    }
}

/// = isLikelyPhoneNumber trên chuỗi đã trim.
pub fn likely_phone(s: &str) -> bool {
    (9..=12).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit())
}

pub const DIRECTIONS: [&str; 3] = ["Outbound", "Inbound", "Unknown"];
/// = normalizeCallDirection -> chỉ số trong DIRECTIONS.
pub fn direction_class(raw: &str) -> u8 {
    let v = js::trim(raw).to_lowercase();
    if v.contains("outbound") || v == "out" || v == "external" || v == "1" {
        0
    } else if v.contains("inbound") || v == "in" || v == "internal" || v == "2" {
        1
    } else {
        2
    }
}

pub mod labels {
    pub const CONNECTED: &str = "Nghe máy";
    pub const NO_ANSWER: &str = "Không nghe";
    pub const FAIL: &str = "Lỗi";
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_match_core() {
        assert_eq!(map_prefix("84987654321"), 6);
        assert_eq!(map_prefix("0912345678"), 7);
        assert_eq!(map_prefix("+84 24 1234"), 0);
        assert_eq!(map_prefix("1"), PREFIX_OTHER);
        assert_eq!(normalize_telco(" Vina Phone "), "VinaPhone");
        assert_eq!(normalize_telco(""), "Unknown");
        assert_eq!(normalize_telco("Cố định"), "Cố định");
        assert_eq!(
            classify(0.0, 5.0, hangup_group(" normal_clearing ")),
            Conn::Connected
        );
        assert_eq!(
            classify(0.0, 5.0, hangup_group("CALL_REJECTED")),
            Conn::Connected
        );
        assert_eq!(
            classify(0.0, 0.0, hangup_group("CALL_REJECTED")),
            Conn::CidBlocked
        );
        assert_eq!(classify(3.0, 0.0, hangup_group("")), Conn::NoAnswer);
        assert_eq!(classify(0.0, 0.0, hangup_group("")), Conn::Fail);
        assert_eq!(classify(f64::NAN, 0.0, hangup_group("")), Conn::Unknown);
        assert_eq!(direction_class(" OUTBOUND "), 0);
        assert_eq!(direction_class("2"), 1);
        assert_eq!(telco_block_key("vt"), "viettel");
        assert!(
            likely_phone("0912345678") && !likely_phone("09123") && !likely_phone("09a2345678")
        );
    }
}
