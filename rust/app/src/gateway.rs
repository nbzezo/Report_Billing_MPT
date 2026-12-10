//! Gateway theo CID (= legacy/scripts/gateway_map.py + phần gateway/tên tài khoản của call_store.py).
//!
//! MPT không gắn tài khoản vào trang CID; người dùng gán routing_id <-> account_id (lưu SQLite).
//! Đồng bộ tải .xlsx của từng routing (`/routing/exportCid/<id>`), lưu bản thô theo routing rồi dựng
//! chỉ mục CID -> {account_id, routing_id, routing_name, gateway, telco_status}.

use crate::cid_events::normalize_cid;
use crate::mpt::MptClient;
use crate::profiles::{now_naive, py_str, truthy};
use crate::store::Store;
use quick_xml::events::Event;
use quick_xml::name::ResolveResult;
use regex::Regex;
use serde_json::{Map, Value, json};
use std::path::PathBuf;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

const NS: &str = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

// ------------------------------------------------------------------ đọc .xlsx (như ElementTree)

/// Phần tử XML tối thiểu: tên (chỉ khi thuộc namespace của SpreadsheetML), thuộc tính, .text, con.
struct Node {
    name: Option<String>,
    attrs: Vec<(String, String)>,
    text: String,
    children: Vec<Node>,
}
impl Node {
    fn is(&self, name: &str) -> bool {
        self.name.as_deref() == Some(name)
    }
    fn attr(&self, k: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(a, _)| a == k)
            .map(|(_, v)| v.as_str())
    }
    fn child(&self, name: &str) -> Option<&Node> {
        self.children.iter().find(|c| c.is(name))
    }
    /// = elem.iter(tag): chính nó và mọi con cháu theo thứ tự tài liệu.
    fn walk<'a>(&'a self, name: &str, out: &mut Vec<&'a Node>) {
        if self.is(name) {
            out.push(self);
        }
        for c in &self.children {
            c.walk(name, out);
        }
    }
    fn all(&self, name: &str) -> Vec<&Node> {
        let mut out = Vec::new();
        self.walk(name, &mut out);
        out
    }
    fn texts(&self) -> String {
        self.all("t").iter().map(|t| t.text.as_str()).collect()
    }
}

fn parse_xml(data: &[u8]) -> Result<Node, String> {
    let mut reader = quick_xml::reader::NsReader::from_reader(data);
    let mut stack: Vec<Node> = vec![Node {
        name: None,
        attrs: Vec::new(),
        text: String::new(),
        children: Vec::new(),
    }];
    let text_target = |stack: &mut Vec<Node>, s: &str| {
        let Some(top) = stack.last_mut() else { return };
        // .text của ElementTree chỉ là phần chữ trước phần tử con đầu tiên.
        if top.children.is_empty() {
            top.text.push_str(s);
        }
    };
    let mut buf = Vec::new();
    loop {
        let (ns, event) = reader
            .read_resolved_event_into(&mut buf)
            .map_err(|e| e.to_string())?;
        let ours = matches!(ns, ResolveResult::Bound(n) if n.as_ref() == NS);
        match event {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let mut attrs = Vec::new();
                for a in e.attributes().flatten() {
                    if a.key.prefix().is_none() {
                        let v = a
                            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                            .map_err(|e| e.to_string())?;
                        attrs.push((a.key.local_name().as_ref().to_string(), v.into_owned()));
                    }
                }
                let node = Node {
                    name: ours.then(|| e.local_name().as_ref().to_string()),
                    attrs,
                    text: String::new(),
                    children: Vec::new(),
                };
                if matches!(event, Event::Empty(_)) {
                    if let Some(top) = stack.last_mut() {
                        top.children.push(node);
                    }
                } else {
                    stack.push(node);
                }
            }
            Event::End(_) => {
                if stack.len() > 1 {
                    let node = stack.pop().ok_or("xml")?;
                    if let Some(top) = stack.last_mut() {
                        top.children.push(node);
                    }
                }
            }
            Event::Text(t) => text_target(&mut stack, &t.xml10_content()),
            Event::CData(t) => text_target(&mut stack, &t.xml10_content()),
            Event::GeneralRef(r) => {
                let resolved = match r.resolve_char_ref().map_err(|e| e.to_string())? {
                    Some(c) => c.to_string(),
                    None => match r.xml10_content().as_ref() {
                        "amp" => "&".into(),
                        "lt" => "<".into(),
                        "gt" => ">".into(),
                        "quot" => "\"".into(),
                        "apos" => "'".into(),
                        other => return Err(format!("undefined entity &{other};")),
                    },
                };
                text_target(&mut stack, &resolved);
            }
            Event::Eof => break,
            _ => {}
        }
        buf.clear();
    }
    stack.into_iter().next().ok_or_else(|| "xml".to_string())
}

/// = _col_to_idx("C12") -> 2
fn col_to_idx(r: &str) -> Option<usize> {
    let letters: String = r.chars().take_while(char::is_ascii_alphabetic).collect();
    if letters.is_empty() {
        return None;
    }
    let n = letters
        .to_ascii_uppercase()
        .bytes()
        .fold(0i64, |n, b| n * 26 + (b as i64 - 64));
    usize::try_from(n - 1).ok()
}

/// = read_xlsx_rows(data): mọi dòng (kể cả header) của sheet đầu.
pub fn read_xlsx_rows(data: &[u8]) -> Result<Vec<Vec<String>>, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(data)).map_err(|e| e.to_string())?;
    let names: Vec<String> = zip
        .file_names()
        .filter_map(Result::ok)
        .map(|n| n.to_string())
        .collect();
    let mut read = |name: &str| -> Result<Vec<u8>, String> {
        let mut f = zip.by_name(name).map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        std::io::Read::read_to_end(&mut f, &mut out).map_err(|e| e.to_string())?;
        Ok(out)
    };
    let mut shared = Vec::new();
    if names.iter().any(|n| n == "xl/sharedStrings.xml") {
        let root = parse_xml(&read("xl/sharedStrings.xml")?)?;
        if let Some(sst) = root.children.first() {
            shared = sst
                .children
                .iter()
                .filter(|c| c.is("si"))
                .map(Node::texts)
                .collect();
        }
    }
    let sheet = if names.iter().any(|n| n == "xl/worksheets/sheet1.xml") {
        "xl/worksheets/sheet1.xml".to_string()
    } else {
        let mut cand: Vec<&String> = names
            .iter()
            .filter(|n| n.starts_with("xl/worksheets/") && n.ends_with(".xml"))
            .collect();
        cand.sort();
        match cand.first() {
            Some(n) => (*n).clone(),
            None => return Ok(Vec::new()),
        }
    };
    let doc = parse_xml(&read(&sheet)?)?;
    let mut out = Vec::new();
    for row in doc.all("row") {
        let mut cells: Vec<String> = Vec::new();
        for c in row.children.iter().filter(|c| c.is("c")) {
            let val = match c.attr("t") {
                Some("inlineStr") => c.child("is").map(Node::texts).unwrap_or_default(),
                Some("s") => c
                    .child("v")
                    .and_then(|v| v.text.trim().parse::<usize>().ok())
                    .and_then(|i| shared.get(i).cloned())
                    .unwrap_or_default(),
                _ => c.child("v").map(|v| v.text.clone()).unwrap_or_default(),
            };
            match col_to_idx(c.attr("r").unwrap_or("")) {
                None => cells.push(val),
                Some(idx) => {
                    if cells.len() <= idx {
                        cells.resize(idx + 1, String::new());
                    }
                    cells[idx] = val;
                }
            }
        }
        out.push(cells);
    }
    Ok(out)
}

/// = parse_gateway_rows(rows): mỗi CID một bản ghi, đọc cột theo tên.
pub fn parse_gateway_rows(rows: &[Vec<String>]) -> Vec<Value> {
    let Some(header) = rows.first() else {
        return Vec::new();
    };
    let mut col: Vec<(String, usize)> = Vec::new();
    for (i, h) in header.iter().enumerate() {
        let name = h.trim().to_lowercase();
        if !name.is_empty() {
            match col.iter_mut().find(|(n, _)| *n == name) {
                Some(slot) => slot.1 = i,
                None => col.push((name, i)),
            }
        }
    }
    let cell = |r: &Vec<String>, k: &str| -> String {
        col.iter()
            .find(|(n, _)| n == k)
            .and_then(|(_, i)| r.get(*i))
            .map(|v| v.trim().to_string())
            .unwrap_or_default()
    };
    let mut out = Vec::new();
    for r in &rows[1..] {
        if r.iter().all(|x| x.trim().is_empty()) {
            continue;
        }
        let cid_raw = cell(r, "cid");
        if cid_raw.is_empty() {
            continue;
        }
        out.push(json!({ "position": cell(r, "position"), "gateway": cell(r, "gateway"), "cid_raw": cid_raw,
            "cid": normalize_cid(&cid_raw), "status": cell(r, "status"),
            "telco_status": { "viettel": cell(r, "viettel"), "mobi": cell(r, "mobi"), "vina": cell(r, "vina"), "other": cell(r, "other") },
            "notes": cell(r, "notes") }));
    }
    out
}

fn gateway_summary(rows: &[Value]) -> Map<String, Value> {
    let mut out = Map::new();
    for row in rows {
        let g = match row.get("gateway").and_then(Value::as_str) {
            Some(g) if !g.is_empty() => g.to_string(),
            _ => "(trong)".into(),
        };
        let n = out.get(&g).and_then(Value::as_i64).unwrap_or(0);
        out.insert(g, json!(n + 1));
    }
    out
}

/// repr() của chuỗi Python (ngoặc đơn, trừ khi chuỗi có ngoặc đơn mà không có ngoặc kép).
fn py_repr(s: &str) -> String {
    let quote = if s.contains('\'') && !s.contains('"') {
        '"'
    } else {
        '\''
    };
    let mut out = String::from(quote);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c == quote => {
                out.push('\\');
                out.push(c);
            }
            c if (c as u32) < 0x20 || c as u32 == 0x7f => {
                out.push_str(&format!("\\x{:02x}", c as u32))
            }
            c => out.push(c),
        }
    }
    out.push(quote);
    out
}

/// = fetch_routing_cids(client, routing_id) -> (rows, meta)
async fn fetch_routing_cids(client: &MptClient, rid: &str) -> Result<(Vec<Value>, Value), String> {
    let path = format!("/routing/exportCid/{rid}");
    let page = client.get_py(&path, 120).await?;
    if !page.body.starts_with(b"PK") {
        return Err(format!(
            "routing {rid}: MPT khong tra .xlsx (Content-Type={}, {} bytes). Kiem tra dang nhap va routing_id.",
            py_repr(&page.content_type),
            page.body.len()
        ));
    }
    let rows = parse_gateway_rows(&read_xlsx_rows(&page.body)?);
    let meta = json!({ "routing_id": rid, "url": format!("{}{path}", client.base_url), "cidCount": rows.len(),
        "gateways": gateway_summary(&rows), "fetchedAt": now_naive() });
    Ok((rows, meta))
}

static CIDS_LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<a\b[^>]*href=["'][^"']*?/routing/cids/(\d+)[^"']*["'][^>]*>(.*?)</a>"#)
        .expect("regex")
});
static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").expect("regex"));
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("regex"));

fn clean_text(fragment: &str) -> String {
    let txt = TAG.replace_all(fragment, "");
    SPACES
        .replace_all(&txt, " ")
        .nfc()
        .collect::<String>()
        .trim()
        .to_string()
}

/// = parse_monitoring_routings(html): [{routing_id, routing_name}] không trùng.
pub fn parse_monitoring_routings(html: &str) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for c in CIDS_LINK.captures_iter(html) {
        if seen.insert(c[1].to_string()) {
            out.push(json!({ "routing_id": &c[1], "routing_name": clean_text(&c[2]) }));
        }
    }
    out
}

/// = _norm_name: bỏ dấu, chữ thường, chỉ giữ a-z0-9.
fn norm_name(value: &str) -> String {
    value
        .nfkd()
        .filter(|c| unicode_normalization::char::canonical_combining_class(*c) == 0)
        .collect::<String>()
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .collect()
}

/// = match_routings_to_accounts(routings, accounts) -> (mapping, unmatched)
fn match_routings(routings: &[Value], accounts: &[Value]) -> (Map<String, Value>, Vec<Value>) {
    let mut exact: Vec<(String, String)> = Vec::new();
    let mut normed: Vec<(String, String)> = Vec::new();
    let text = |v: Option<&Value>| {
        if truthy(v) {
            py_str(v).trim().to_string()
        } else {
            String::new()
        }
    };
    for acc in accounts {
        let (aid, name) = (text(acc.get("id")), text(acc.get("name")));
        if aid.is_empty() || name.is_empty() {
            continue;
        }
        if !exact.iter().any(|(n, _)| *n == name) {
            exact.push((name.clone(), aid.clone()));
        }
        let k = norm_name(&name);
        if !normed.iter().any(|(n, _)| *n == k) {
            normed.push((k, aid));
        }
    }
    let mut mapping = Map::new();
    let mut unmatched = Vec::new();
    for r in routings {
        let rid = r["routing_id"].as_str().unwrap_or("").to_string();
        let rname = r["routing_name"].as_str().unwrap_or("").to_string();
        let found = exact
            .iter()
            .find(|(n, _)| *n == rname)
            .or_else(|| normed.iter().find(|(n, _)| *n == norm_name(&rname)))
            .map(|(_, a)| a.clone());
        let Some(aid) = found else {
            unmatched.push(r.clone());
            continue;
        };
        let entries = mapping.entry(aid).or_insert_with(|| json!([]));
        if let Value::Array(list) = entries
            && !list.iter().any(|e| e["routing_id"] == json!(rid))
        {
            list.push(json!({ "routing_id": rid, "routing_name": rname }));
        }
    }
    (mapping, unmatched)
}

/// = merge_maps(base, discovered): giữ hết mapping cũ, chỉ thêm mới. -> (merged, số dòng thêm)
fn merge_maps(
    base: &Map<String, Value>,
    discovered: &Map<String, Value>,
) -> (Map<String, Value>, usize) {
    let mut out = Map::new();
    for (acc, entries) in base {
        let acc = acc.trim();
        if !acc.is_empty() {
            out.insert(acc.to_string(), entries.clone());
        }
    }
    let mut added = 0;
    for (acc, entries) in discovered {
        let cur = out.entry(acc.clone()).or_insert_with(|| json!([]));
        let Value::Array(cur) = cur else { continue };
        for e in entries.as_array().into_iter().flatten() {
            match cur
                .iter_mut()
                .find(|x| x.get("routing_id") == e.get("routing_id"))
            {
                None => {
                    cur.push(e.clone());
                    added += 1;
                }
                Some(hit) => {
                    if !truthy(hit.get("routing_name")) && truthy(e.get("routing_name")) {
                        hit["routing_name"] = e["routing_name"].clone();
                    }
                }
            }
        }
    }
    (out, added)
}

/// json.dumps(value, ensure_ascii=False) với dấu phân cách mặc định ", " và ": ".
pub fn py_dumps(v: &Value) -> String {
    match v {
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(py_dumps).collect::<Vec<_>>().join(", ")
        ),
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, x)| format!("{}: {}", Value::String(k.clone()), py_dumps(x)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Number(n) if n.is_f64() => n
            .as_f64()
            .map_or_else(|| n.to_string(), crate::store::py_float),
        other => other.to_string(),
    }
}

/// Chữ số kiểu str.isdigit() (shortcut: chỉ chữ số ASCII; Python nhận cả chữ số Unicode, routing_id thật là ASCII).
fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// = GatewayMapStore._clean_map
fn clean_map(mapping: &Map<String, Value>) -> Map<String, Value> {
    let mut clean = Map::new();
    for (acc, entries) in mapping {
        let acc = acc.trim();
        if acc.is_empty() {
            continue;
        }
        let list = match entries {
            Value::Array(a) => a.clone(),
            other => vec![other.clone()],
        };
        let mut lst = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for e in list {
            let (rid, rname) = match &e {
                Value::Object(o) => (
                    py_str(Some(o.get("routing_id").unwrap_or(&json!(""))))
                        .trim()
                        .to_string(),
                    py_str(Some(o.get("routing_name").unwrap_or(&json!(""))))
                        .trim()
                        .to_string(),
                ),
                other => (py_str(Some(other)).trim().to_string(), String::new()),
            };
            if is_digits(&rid) && seen.insert(rid.clone()) {
                lst.push(json!({ "routing_id": rid, "routing_name": rname }));
            }
        }
        if !lst.is_empty() {
            clean.insert(acc.to_string(), Value::Array(lst));
        }
    }
    clean
}

/// Tên thư mục an toàn: mọi ký tự ngoài A-Za-z0-9_- thành "_".
pub fn safe_name(profile: &str) -> String {
    profile
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub struct GatewayStore<'a> {
    store: &'a Store,
    profile: String,
    map_path: PathBuf,
    cache_dir: PathBuf,
}

/// Chỉ mục CID của profile như đã lưu trong DB, kèm built_at (dòng cuối).
fn db_index(
    db: &rusqlite::Connection,
    profile: &str,
) -> Result<(Map<String, Value>, Option<String>), String> {
    let mut stmt = db
        .prepare("SELECT cid, account_id, routing_id, routing_name, gateway, telco_status_json, built_at FROM gateway_cids WHERE profile_id=?")
        .map_err(db_err)?;
    let mut rows = stmt.query([profile]).map_err(db_err)?;
    let mut idx = Map::new();
    let mut built: Option<String> = None;
    while let Some(r) = rows.next().map_err(db_err)? {
        let g = |i: usize| -> Result<String, String> { r.get(i).map_err(db_err) };
        built = Some(g(6)?);
        let ts = serde_json::from_str::<Value>(&g(5)?).unwrap_or(json!({}));
        idx.insert(g(0)?, json!({ "account_id": g(1)?, "routing_id": g(2)?, "routing_name": g(3)?, "gateway": g(4)?, "telco_status": ts }));
    }
    Ok((idx, built))
}

fn db_err(e: rusqlite::Error) -> String {
    e.to_string()
}

impl<'a> GatewayStore<'a> {
    pub fn new(root: &std::path::Path, profile: &str, store: &'a Store) -> GatewayStore<'a> {
        let profile = if profile.is_empty() {
            "default".to_string()
        } else {
            profile.to_string()
        };
        let config = root.join("config");
        GatewayStore {
            store,
            map_path: config.join("gateway-map.json"),
            cache_dir: config
                .join(".cache")
                .join("gateway")
                .join(safe_name(&profile)),
            profile,
        }
    }

    fn db_map(&self) -> Result<Map<String, Value>, String> {
        let db = self.store.connect().map_err(db_err)?;
        let mut stmt = db
            .prepare("SELECT account_id, routing_id, routing_name FROM gateway_mappings WHERE profile_id=?")
            .map_err(db_err)?;
        let mut rows = stmt.query([&self.profile]).map_err(db_err)?;
        let mut out = Map::new();
        while let Some(r) = rows.next().map_err(db_err)? {
            let (acc, rid, rname): (String, String, String) = (
                r.get(0).map_err(db_err)?,
                r.get(1).map_err(db_err)?,
                r.get(2).map_err(db_err)?,
            );
            if let Value::Array(list) = out.entry(acc).or_insert_with(|| json!([])) {
                list.push(json!({ "routing_id": rid, "routing_name": rname }));
            }
        }
        Ok(out)
    }

    fn save_db_map(&self, clean: &Map<String, Value>) -> Result<(), String> {
        let now = now_naive();
        let _w = self.store.write_lock();
        let mut db = self.store.connect().map_err(db_err)?;
        // Một giao dịch: lỗi giữa chừng thì mapping cũ (có phần nhập tay) còn nguyên, không mất nửa.
        let db = db.transaction().map_err(db_err)?;
        db.execute(
            "DELETE FROM gateway_mappings WHERE profile_id=?",
            [&self.profile],
        )
        .map_err(db_err)?;
        for (acc, entries) in clean {
            for e in entries.as_array().into_iter().flatten() {
                db.execute(
                    "INSERT OR REPLACE INTO gateway_mappings (profile_id, account_id, routing_id, routing_name, updated_at) VALUES (?, ?, ?, ?, ?)",
                    [&self.profile, acc, e["routing_id"].as_str().unwrap_or(""), e["routing_name"].as_str().unwrap_or(""), &now],
                )
                .map_err(db_err)?;
            }
        }
        db.commit().map_err(db_err)
    }

    /// = load_map(): bản trong DB; file JSON cũ chỉ được nhập một lần khi DB chưa có mapping nào.
    pub fn load_map(&self) -> Result<Map<String, Value>, String> {
        let map = self.db_map()?;
        if !map.is_empty() {
            return Ok(map);
        }
        let any: bool = self
            .store
            .connect()
            .map_err(db_err)?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM gateway_mappings LIMIT 1)",
                [],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        if !self.map_path.exists() || any {
            return Ok(Map::new());
        }
        let legacy = std::fs::read_to_string(&self.map_path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok());
        match legacy {
            Some(Value::Object(data)) if !data.is_empty() => {
                let clean = clean_map(&data);
                if self.save_db_map(&clean).is_err() {
                    return Ok(Map::new());
                }
                Ok(clean)
            }
            _ => Ok(Map::new()),
        }
    }

    pub fn save_map(&self, mapping: &Map<String, Value>) -> Result<Map<String, Value>, String> {
        let clean = clean_map(mapping);
        self.save_db_map(&clean)?;
        Ok(clean)
    }

    /// = routing_to_account: routing_id -> [account_id] theo thứ tự mapping.
    fn routing_to_account(mapping: &Map<String, Value>) -> Vec<(String, Vec<String>)> {
        let mut out: Vec<(String, Vec<String>)> = Vec::new();
        for (acc, entries) in mapping {
            for e in entries.as_array().into_iter().flatten() {
                let rid = e["routing_id"].as_str().unwrap_or("").to_string();
                let pos = match out.iter().position(|(r, _)| *r == rid) {
                    Some(p) => p,
                    None => {
                        out.push((rid, Vec::new()));
                        out.len() - 1
                    }
                };
                if !out[pos].1.contains(acc) {
                    out[pos].1.push(acc.clone());
                }
            }
        }
        out
    }

    fn routing_path(&self, rid: &str) -> Result<PathBuf, String> {
        let rid = rid.trim();
        if !is_digits(rid) {
            return Err("routing_id phải là số.".into());
        }
        Ok(self.cache_dir.join(format!("routing_{rid}.json")))
    }
    fn write_routing(&self, rid: &str, rows: &[Value], meta: &Value) -> Result<(), String> {
        std::fs::create_dir_all(&self.cache_dir).map_err(|e| e.to_string())?;
        std::fs::write(
            self.routing_path(rid)?,
            json!({ "meta": meta, "rows": rows }).to_string(),
        )
        .map_err(|e| e.to_string())
    }
    fn read_routing(&self, rid: &str) -> Result<Option<Value>, String> {
        let p = self.routing_path(rid)?;
        Ok(std::fs::read_to_string(p)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok()))
    }

    /// = rebuild_index(mapping): dựng lại chỉ mục CID từ cache thô, ghi DB + file.
    pub fn rebuild_index(&self, mapping: &Map<String, Value>) -> Result<Value, String> {
        let r2a = Self::routing_to_account(mapping);
        let mut rname: Vec<(String, Value)> = Vec::new();
        for e in mapping.values().filter_map(Value::as_array).flatten() {
            let rid = e["routing_id"].as_str().unwrap_or("").to_string();
            let name = e.get("routing_name").cloned().unwrap_or(json!(""));
            match rname.iter_mut().find(|(r, _)| *r == rid) {
                Some(slot) => slot.1 = name,
                None => rname.push((rid, name)),
            }
        }
        let mut index = Map::new();
        let mut conflicts = Vec::new();
        for (rid, accounts) in &r2a {
            let Some(rec) = self.read_routing(rid)? else {
                continue;
            };
            if !truthy(Some(&rec)) {
                continue;
            }
            for row in rec
                .get("rows")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let cid = match row.get("cid") {
                    Some(c) if truthy(Some(c)) => py_str(Some(c)),
                    _ => continue,
                };
                let entry = json!({ "account_id": accounts[0], "routing_id": rid,
                    "routing_name": rname.iter().find(|(r, _)| r == rid).map_or(json!(""), |(_, n)| n.clone()),
                    "gateway": row.get("gateway").cloned().unwrap_or(json!("")),
                    "telco_status": row.get("telco_status").cloned().unwrap_or(json!({})) });
                if let Some(prev) = index.get(&cid) {
                    if (prev["account_id"].clone(), prev["gateway"].clone())
                        != (entry["account_id"].clone(), entry["gateway"].clone())
                    {
                        conflicts.push(json!({ "cid": cid, "keep": prev, "drop": entry }));
                    }
                    continue;
                }
                index.insert(cid, entry);
            }
        }
        let built_at = self.save_cids(&index)?;
        let mut ids: Vec<&String> = r2a.iter().map(|(r, _)| r).collect();
        ids.sort();
        let multi: Map<String, Value> = r2a
            .iter()
            .filter(|(_, a)| a.len() > 1)
            .map(|(r, a)| (r.clone(), json!(a)))
            .collect();
        let payload = json!({ "builtAt": built_at, "cidCount": index.len(), "routingIds": ids,
            "multiAccountRoutings": multi, "conflicts": conflicts, "index": index });
        std::fs::create_dir_all(&self.cache_dir).map_err(|e| e.to_string())?;
        let _ = std::fs::write(
            self.cache_dir.join("gateway-cids.json"),
            payload.to_string(),
        );
        Ok(payload)
    }

    /// Ghi chỉ mục, trả built_at. Nội dung y hệt bản trong DB thì không ghi và giữ built_at cũ:
    /// built_at nằm trong khóa cache phân tích, đổi nó là bắt nạp lại toàn bộ dữ liệu cuộc gọi.
    fn save_cids(&self, index: &Map<String, Value>) -> Result<String, String> {
        let _w = self.store.write_lock();
        let mut db = self.store.connect().map_err(db_err)?;
        // Một giao dịch: giữ khóa ghi một lần thay vì mỗi CID một lần, và người đọc không thấy chỉ mục nửa chừng.
        let db = db.transaction().map_err(db_err)?;
        if let (old, Some(built)) = db_index(&db, &self.profile)?
            && !old.is_empty()
            && old == *index
        {
            return Ok(built);
        }
        let built_at = now_naive();
        db.execute(
            "DELETE FROM gateway_cids WHERE profile_id=?",
            [&self.profile],
        )
        .map_err(db_err)?;
        let text = |v: &Value, k: &str| match v.get(k) {
            None => String::new(),
            Some(Value::String(s)) => s.clone(),
            other => py_str(other),
        };
        for (cid, item) in index {
            db.execute(
                "INSERT OR REPLACE INTO gateway_cids (profile_id, cid, account_id, routing_id, routing_name, gateway, telco_status_json, built_at) \
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                [&self.profile, cid, &text(item, "account_id"), &text(item, "routing_id"), &text(item, "routing_name"),
                    &text(item, "gateway"), &py_dumps(item.get("telco_status").unwrap_or(&json!({}))), &built_at],
            )
            .map_err(db_err)?;
        }
        db.commit().map_err(db_err)?;
        Ok(built_at)
    }

    /// = read_index(): chỉ mục trong DB; DB trống thì file gateway-cids.json.
    pub fn read_index(&self) -> Result<Value, String> {
        let db = self.store.connect().map_err(db_err)?;
        let (idx, built) = db_index(&db, &self.profile)?;
        if !idx.is_empty() {
            return Ok(json!({ "cidCount": idx.len(), "builtAt": built, "index": idx }));
        }
        let empty = json!({ "cidCount": 0, "index": {}, "builtAt": null });
        let path = self.cache_dir.join("gateway-cids.json");
        if !path.exists() {
            return Ok(empty);
        }
        Ok(std::fs::read_to_string(path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or(empty))
    }

    /// = status(): mapping, các routing đã cache, tóm tắt chỉ mục.
    pub fn status(&self) -> Result<Value, String> {
        let mapping = self.load_map()?;
        let mut r2a = Self::routing_to_account(&mapping);
        r2a.sort_by(|a, b| a.0.cmp(&b.0));
        let mut routings = Vec::new();
        for (rid, accounts) in &r2a {
            let rec = self.read_routing(rid)?;
            let meta = rec
                .as_ref()
                .and_then(|r| r.get("meta"))
                .filter(|m| truthy(Some(m)))
                .cloned()
                .unwrap_or(json!({}));
            routings.push(json!({ "routing_id": rid, "accounts": accounts, "cached": rec.is_some(),
                "cidCount": meta.get("cidCount").cloned().unwrap_or(json!(0)), "gateways": meta.get("gateways").cloned().unwrap_or(json!({})),
                "fetchedAt": meta.get("fetchedAt") }));
        }
        let idx = self.read_index()?;
        Ok(json!({ "map": mapping, "routings": routings, "index": index_summary(&idx) }))
    }
}

/// {cidCount, builtAt, conflicts, multiAccountRoutings} của một chỉ mục.
pub fn index_summary(idx: &Value) -> Value {
    json!({ "cidCount": idx.get("cidCount").cloned().unwrap_or(json!(0)), "builtAt": idx.get("builtAt"),
        "conflicts": idx.get("conflicts").cloned().unwrap_or(json!([])),
        "multiAccountRoutings": idx.get("multiAccountRoutings").cloned().unwrap_or(json!({})) })
}

/// = sync(client, store, mapping, progress): tải .xlsx từng routing đã map rồi dựng lại chỉ mục.
pub async fn sync(
    client: &mut MptClient,
    store: &GatewayStore<'_>,
    mapping: Option<Map<String, Value>>,
    progress: &(dyn Fn(usize, usize, &str) + Sync),
) -> Result<Value, String> {
    client.login(false).await?;
    let mapping = match mapping {
        Some(m) => m,
        None => store.load_map()?,
    };
    let mut ids: Vec<String> = mapping
        .values()
        .filter_map(Value::as_array)
        .flatten()
        .filter_map(|e| e["routing_id"].as_str().map(String::from))
        .collect();
    ids.sort();
    ids.dedup();
    let (mut done, mut errors) = (Vec::new(), Vec::new());
    for (i, rid) in ids.iter().enumerate() {
        progress(i, ids.len(), rid);
        let fetched = match fetch_routing_cids(client, rid).await {
            Ok((rows, meta)) => store
                .write_routing(rid, &rows, &meta)
                .map(|_| (rows.len(), meta)),
            Err(e) => Err(e),
        };
        match fetched {
            Ok((n, meta)) => {
                done.push(json!({ "routing_id": rid, "cidCount": n, "gateways": meta["gateways"] }))
            }
            Err(e) => errors.push(json!({ "routing_id": rid, "error": e })),
        }
    }
    progress(ids.len(), ids.len(), "");
    let built = store.rebuild_index(&mapping)?;
    Ok(json!({ "routings": done, "errors": errors, "index": built_summary(&built) }))
}

fn built_summary(built: &Value) -> Value {
    json!({ "cidCount": built["cidCount"], "conflicts": built["conflicts"],
        "multiAccountRoutings": built["multiAccountRoutings"], "builtAt": built["builtAt"] })
}

/// = auto_map(client, store, accounts, do_sync, progress): suy mapping từ /routing/monitoring.
pub async fn auto_map(
    client: &mut MptClient,
    store: &GatewayStore<'_>,
    accounts: &[Value],
    do_sync: bool,
    progress: &(dyn Fn(usize, usize, &str) + Sync),
) -> Result<Map<String, Value>, String> {
    client.login(false).await?;
    let html = client.get("/routing/monitoring", 90).await?.text();
    let routings = parse_monitoring_routings(&html);
    if routings.is_empty() {
        return Err(
            "routing/monitoring: khong thay routing nao (co the het phien dang nhap).".into(),
        );
    }
    let (discovered, unmatched) = match_routings(&routings, accounts);
    let (merged, added) = merge_maps(&store.load_map()?, &discovered);
    let clean = store.save_map(&merged)?;
    let mut result = Map::new();
    result.insert("monitoringRoutings".into(), json!(routings.len()));
    result.insert("discovered".into(), Value::Object(discovered));
    result.insert("unmatched".into(), json!(unmatched));
    result.insert("added".into(), json!(added));
    result.insert("map".into(), Value::Object(clean.clone()));
    if do_sync {
        result.insert(
            "sync".into(),
            sync(client, store, Some(clean), progress).await?,
        );
    } else {
        let built = store.rebuild_index(&clean)?;
        result.insert("index".into(), built_summary(&built));
    }
    Ok(result)
}

impl Store {
    /// = load_account_names(profile_id="default")
    pub fn load_account_names(&self) -> Result<Map<String, Value>, String> {
        let db = self.connect().map_err(db_err)?;
        let mut stmt = db
            .prepare("SELECT account_id, account_name FROM account_name_maps WHERE profile_id=?")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(["default"], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(db_err)?;
        let mut out = Map::new();
        for r in rows {
            let (k, v) = r.map_err(db_err)?;
            out.insert(k, json!(v));
        }
        Ok(out)
    }

    /// = save_account_names(name_map): thay toàn bộ bảng tên của profile "default".
    pub fn save_account_names(&self, names: &Map<String, Value>) -> Result<(), String> {
        let now = now_naive();
        let _w = self.write_lock();
        let mut db = self.connect().map_err(db_err)?;
        let db = db.transaction().map_err(db_err)?;
        db.execute(
            "DELETE FROM account_name_maps WHERE profile_id=?",
            ["default"],
        )
        .map_err(db_err)?;
        for (acc, name) in names {
            let acc = acc.trim();
            if acc.is_empty() {
                continue;
            }
            let name = if truthy(Some(name)) {
                py_str(Some(name))
            } else {
                String::new()
            };
            db.execute(
                "INSERT OR REPLACE INTO account_name_maps (profile_id, account_id, account_name, updated_at) VALUES (?, ?, ?, ?)",
                ["default", acc, name.trim(), &now],
            )
            .map_err(db_err)?;
        }
        db.commit().map_err(db_err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_cids_keeps_built_at_when_unchanged() {
        let root = std::env::temp_dir().join(format!("mpt-gwcids-{}", std::process::id()));
        std::fs::create_dir_all(root.join("data")).unwrap();
        let store = Store::new(&root);
        store.connect().unwrap().execute_batch(
            "CREATE TABLE gateway_cids (profile_id TEXT NOT NULL, cid TEXT NOT NULL, account_id TEXT NOT NULL,
             routing_id TEXT NOT NULL, routing_name TEXT NOT NULL DEFAULT '', gateway TEXT NOT NULL DEFAULT '',
             telco_status_json TEXT NOT NULL DEFAULT '{}', built_at TEXT NOT NULL, PRIMARY KEY(profile_id, cid));
             INSERT INTO gateway_cids VALUES ('p','0281','514','7','R7','GW1','{\"VT\":\"ok\"}','2026-01-01 00:00:00');",
        ).unwrap();
        let gw = GatewayStore::new(&root, "p", &store);
        let mut index = Map::new();
        index.insert(
            "0281".into(),
            json!({ "account_id": "514", "routing_id": "7", "routing_name": "R7",
            "gateway": "GW1", "telco_status": { "VT": "ok" } }),
        );
        assert_eq!(gw.save_cids(&index).unwrap(), "2026-01-01 00:00:00");
        index["0281"]["gateway"] = json!("GW2");
        let built = gw.save_cids(&index).unwrap();
        assert_ne!(built, "2026-01-01 00:00:00");
        assert_eq!(db_index(&store.connect().unwrap(), "p").unwrap().0, index);
        drop(gw);
        drop(store);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_fixture_like_python() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures");
        let rows =
            read_xlsx_rows(&std::fs::read(root.join("routing_export_6151.xlsx")).unwrap()).unwrap();
        assert_eq!(rows.len(), 267);
        assert_eq!(
            rows[0],
            [
                "Position", "Gateway", "CID", "Status", "Viettel", "Mobi", "Vina", "Other", "Desc",
                "Notes"
            ]
        );
        assert_eq!(
            rows[1][..9],
            [
                "2",
                "GIP2_new",
                " 0994345507",
                "ON",
                "PAUSE",
                "ON",
                "ON",
                "ON",
                ""
            ]
        );
        let parsed = parse_gateway_rows(&rows);
        assert_eq!(parsed[2]["cid"], "02888820733");
        let html = std::fs::read_to_string(root.join("routing_monitoring.html")).unwrap();
        assert_eq!(
            parse_monitoring_routings(&html)[0],
            json!({ "routing_id": "494", "routing_name": "HNI_Onschool263_3cx" })
        );
    }

    #[test]
    fn names_and_dumps() {
        assert_eq!(norm_name("Công ty Ánh Dương"), "congtyanhduong");
        assert_eq!(
            py_dumps(&json!({ "a": "ON", "b": [1, 2.5] })),
            "{\"a\": \"ON\", \"b\": [1, 2.5]}"
        );
        assert_eq!(
            py_repr("text/html; charset=utf-8"),
            "'text/html; charset=utf-8'"
        );
        assert_eq!(col_to_idx("AA3"), Some(26));
        assert_eq!(col_to_idx("3"), None);
    }
}
