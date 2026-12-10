//! AI: cấu hình 4 nhà cung cấp, gọi model, dựng phần trình bày
//! (= LlmConfigStore của mpt_dashboard_server.py + legacy/scripts/llm_client.py + legacy/scripts/llm_providers/).
//!
//! Gọi thẳng HTTP API, không SDK (ADR-008). Lỗi Claude/Gemini theo mẫu tiếng Việt chung (ADR-019).

use crate::profiles::{SecretProtector, atomic_write, json_indent2, py_str, truthy};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

pub const PROVIDER_KEYS: [&str; 4] = ["anthropic", "gemini", "deepseek", "gateway"];
const FEATURE_KEYS: [&str; 4] = ["summary", "explain", "chat", "riskReport"];

fn default_base_url(provider: &str) -> Option<&'static str> {
    match provider {
        "deepseek" => Some("https://api.deepseek.com"),
        "gateway" => Some("http://localhost:20128/v1"),
        _ => None,
    }
}
fn label(provider: &str) -> &str {
    match provider {
        "anthropic" => "Claude",
        "gemini" => "Gemini",
        "deepseek" => "DeepSeek",
        "gateway" => "Cổng LLM",
        other => other,
    }
}

/// Cấu hình đã giải mã cho một lần gọi: {provider, apiKey, model, baseUrl}.
#[derive(Clone)]
pub struct Resolved {
    pub provider: String,
    pub api_key: String,
    pub model: String,
    pub base_url: Option<String>,
}

/// config/llm_config.json: khóa API mã hóa bằng chung SecretProtector/secret.key với mật khẩu MPT.
pub struct LlmConfig {
    path: PathBuf,
    secrets: SecretProtector,
    lock: Mutex<()>,
}

impl LlmConfig {
    pub fn new(root: &Path) -> LlmConfig {
        let config = root.join("config");
        LlmConfig {
            path: config.join("llm_config.json"),
            secrets: SecretProtector::new(config.join("secret.key")),
            lock: Mutex::new(()),
        }
    }

    /// Chế độ máy chủ: cấu hình AI riêng của một người dùng (config/users/<id>/llm_config.json), cùng secret.key.
    pub fn for_user(root: &Path, user_id: i64) -> LlmConfig {
        let config = root.join("config");
        LlmConfig {
            path: config
                .join("users")
                .join(user_id.to_string())
                .join("llm_config.json"),
            secrets: SecretProtector::new(config.join("secret.key")),
            lock: Mutex::new(()),
        }
    }

    /// Đã lưu khóa API cho ít nhất một nhà cung cấp (người dùng tự cấu hình AI).
    pub fn has_any_key(&self) -> Result<bool, String> {
        Ok(self.read_raw()?["providers"]
            .as_object()
            .is_some_and(|p| p.values().any(|v| truthy(v.get("apiKeyEncrypted")))))
    }

    fn default() -> Map<String, Value> {
        let mut providers = Map::new();
        for key in PROVIDER_KEYS {
            let mut item = Map::new();
            item.insert("apiKeyEncrypted".into(), json!(""));
            item.insert("model".into(), json!(""));
            if let Some(url) = default_base_url(key) {
                item.insert("baseUrl".into(), json!(url));
            }
            providers.insert(key.into(), Value::Object(item));
        }
        let features: Map<String, Value> = FEATURE_KEYS
            .iter()
            .map(|k| {
                (
                    (*k).to_string(),
                    json!({ "enabled": true, "provider": null }),
                )
            })
            .collect();
        let mut out = Map::new();
        out.insert("activeProvider".into(), json!(""));
        out.insert("providers".into(), Value::Object(providers));
        out.insert("features".into(), Value::Object(features));
        out
    }

    /// = _read_raw(): mặc định + phần đã lưu (dict.update từng provider/tính năng).
    fn read_raw(&self) -> Result<Map<String, Value>, String> {
        let mut merged = Self::default();
        let Ok(bytes) = std::fs::read(&self.path) else {
            return Ok(merged);
        };
        let data: Value = std::str::from_utf8(&bytes)
            .ok()
            .and_then(|t| serde_json::from_str(t).ok())
            .ok_or("config/llm_config.json bị hỏng; ứng dụng sẽ không ghi đè file này.")?;
        let Value::Object(data) = data else {
            return Err(
                "config/llm_config.json không đúng định dạng; ứng dụng sẽ không ghi đè file này."
                    .into(),
            );
        };
        if let Some(Value::String(a)) = data.get("activeProvider")
            && PROVIDER_KEYS.contains(&a.as_str())
        {
            merged.insert("activeProvider".into(), json!(a));
        }
        for (section, keys) in [
            ("providers", &PROVIDER_KEYS[..]),
            ("features", &FEATURE_KEYS[..]),
        ] {
            for key in keys {
                if let Some(Value::Object(incoming)) = data.get(section).and_then(|s| s.get(*key))
                    && let Some(Value::Object(current)) =
                        merged.get_mut(section).and_then(|s| s.get_mut(*key))
                {
                    for (k, v) in incoming {
                        current.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        Ok(merged)
    }

    /// = public_status(): không bao giờ chứa khóa API thật.
    pub fn public_status(&self) -> Result<Value, String> {
        let raw = self.read_raw()?;
        let mut providers = Map::new();
        for (key, item) in raw["providers"].as_object().into_iter().flatten() {
            let mut entry = Map::new();
            entry.insert(
                "hasApiKey".into(),
                json!(truthy(item.get("apiKeyEncrypted"))),
            );
            entry.insert(
                "model".into(),
                item.get("model").cloned().unwrap_or(json!("")),
            );
            if let Some(url) = item.get("baseUrl") {
                entry.insert("baseUrl".into(), url.clone());
            }
            providers.insert(key.clone(), Value::Object(entry));
        }
        Ok(
            json!({ "activeProvider": raw["activeProvider"], "providers": providers, "features": raw["features"] }),
        )
    }

    /// = save(payload)
    pub fn save(&self, payload: &Map<String, Value>) -> Result<Value, String> {
        let _g = self.lock.lock().map_err(|e| e.to_string())?;
        let mut raw = self.read_raw()?;
        if let Some(Value::String(a)) = payload.get("activeProvider")
            && PROVIDER_KEYS.contains(&a.as_str())
        {
            raw.insert("activeProvider".into(), json!(a));
        }
        let text = |v: Option<&Value>| if truthy(v) { py_str(v) } else { String::new() };
        if let Some(Value::Object(incoming)) = payload.get("providers") {
            for (key, inc) in incoming {
                let Value::Object(inc) = inc else { continue };
                if !PROVIDER_KEYS.contains(&key.as_str()) {
                    continue;
                }
                let api_key = text(inc.get("apiKey")).trim().to_string();
                let encrypted = if !api_key.is_empty() {
                    Some(self.secrets.protect(&api_key)?)
                } else if truthy(inc.get("clearApiKey")) {
                    Some(String::new())
                } else {
                    None
                };
                let Some(Value::Object(current)) =
                    raw.get_mut("providers").and_then(|p| p.get_mut(key))
                else {
                    continue;
                };
                if let Some(e) = encrypted {
                    current.insert("apiKeyEncrypted".into(), json!(e));
                }
                if inc.contains_key("model") {
                    current.insert("model".into(), json!(text(inc.get("model")).trim()));
                }
                if inc.contains_key("baseUrl")
                    && let Some(default) = default_base_url(key)
                {
                    let url = text(inc.get("baseUrl")).trim().to_string();
                    current.insert(
                        "baseUrl".into(),
                        json!(if url.is_empty() {
                            default.to_string()
                        } else {
                            url
                        }),
                    );
                }
            }
        }
        if let Some(Value::Object(incoming)) = payload.get("features") {
            for (key, inc) in incoming {
                let Value::Object(inc) = inc else { continue };
                let Some(Value::Object(current)) =
                    raw.get_mut("features").and_then(|f| f.get_mut(key))
                else {
                    continue;
                };
                if !FEATURE_KEYS.contains(&key.as_str()) {
                    continue;
                }
                if inc.contains_key("enabled") {
                    current.insert("enabled".into(), json!(truthy(inc.get("enabled"))));
                }
                if inc.contains_key("provider") {
                    let p = match inc.get("provider") {
                        Some(Value::String(p)) if PROVIDER_KEYS.contains(&p.as_str()) => json!(p),
                        _ => Value::Null,
                    };
                    current.insert("provider".into(), p);
                }
            }
        }
        atomic_write(&self.path, &json_indent2(&Value::Object(raw))).map_err(|e| e.to_string())?;
        drop(_g);
        self.public_status()
    }

    fn provider_cfg(&self, raw: &Map<String, Value>, provider: &str) -> Result<Resolved, String> {
        let item = raw["providers"].get(provider).cloned().unwrap_or(json!({}));
        let encrypted = item
            .get("apiKeyEncrypted")
            .and_then(Value::as_str)
            .unwrap_or("");
        Ok(Resolved {
            provider: provider.into(),
            api_key: self.secrets.unprotect(encrypted)?,
            model: item
                .get("model")
                .map(|m| py_str(Some(m)))
                .unwrap_or_default(),
            base_url: item
                .get("baseUrl")
                .filter(|v| !v.is_null())
                .map(|v| py_str(Some(v))),
        })
    }

    /// = resolve(feature): None khi tính năng tắt hoặc thiếu key/model ("chưa sẵn sàng", không phải lỗi).
    pub fn resolve(&self, feature: &str) -> Result<Option<Resolved>, String> {
        let raw = self.read_raw()?;
        let Some(f) = raw["features"].get(feature) else {
            return Ok(None);
        };
        if !truthy(f.get("enabled")) {
            return Ok(None);
        }
        let provider = if truthy(f.get("provider")) {
            py_str(f.get("provider"))
        } else {
            py_str(raw.get("activeProvider"))
        };
        if !PROVIDER_KEYS.contains(&provider.as_str()) {
            return Ok(None);
        }
        let cfg = self.provider_cfg(&raw, &provider)?;
        let has_model = truthy(raw["providers"][&provider].get("model"));
        Ok((!cfg.api_key.is_empty() && has_model).then_some(cfg))
    }

    /// = resolve_provider(provider): theo đúng một provider (nút "Kiểm tra kết nối").
    pub fn resolve_provider(&self, provider: &str) -> Result<Option<Resolved>, String> {
        if !PROVIDER_KEYS.contains(&provider) {
            return Ok(None);
        }
        let raw = self.read_raw()?;
        self.provider_cfg(&raw, provider).map(Some)
    }
}

/// Lỗi khi gọi AI: `Input` = lỗi đầu vào (thiếu key/model, chưa gọi mạng) -> 400 ở nút kiểm tra.
pub enum LlmError {
    Input(String),
    Call(String),
}
impl LlmError {
    pub fn message(self) -> String {
        match self {
            LlmError::Input(m) | LlmError::Call(m) => m,
        }
    }
}

/// "[WinError 10061] ..." như reason của URLError; còn lại là chữ của lỗi gốc.
fn reason(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return "timed out".into();
    }
    let mut source: Option<&dyn std::error::Error> = Some(e);
    while let Some(err) = source {
        if let Some(io) = err.downcast_ref::<std::io::Error>()
            && let Some(code) = io.raw_os_error()
        {
            let text = io.to_string();
            let text = text
                .split(" (os error")
                .next()
                .unwrap_or(&text)
                .trim_end_matches('.');
            return if cfg!(windows) {
                format!("[WinError {code}] {text}")
            } else {
                format!("[Errno {code}] {text}")
            };
        }
        source = err.source();
    }
    e.to_string()
}

const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/// POST JSON, trả thân JSON; lỗi theo mẫu "{label} trả lỗi HTTP …" / "Không kết nối được {label}: …".
async fn post_json(
    url: &str,
    headers: &[(&str, String)],
    body: &Value,
    label: &str,
    timeout: u64,
) -> Result<Value, LlmError> {
    let client = reqwest::Client::builder()
        .build()
        .map_err(|e| LlmError::Call(e.to_string()))?;
    let mut req = client
        .post(url)
        .timeout(Duration::from_secs(timeout))
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .header("user-agent", BROWSER_UA)
        .body(body.to_string());
    for (k, v) in headers {
        req = req.header(*k, v);
    }
    let res = req
        .send()
        .await
        .map_err(|e| LlmError::Call(format!("Không kết nối được {label}: {}", reason(&e))))?;
    let status = res.status();
    let bytes = res.bytes().await.map_err(|e| LlmError::Call(reason(&e)))?;
    if !status.is_success() {
        let detail: String = String::from_utf8_lossy(&bytes).chars().take(300).collect();
        return Err(LlmError::Call(format!(
            "{label} trả lỗi HTTP {}: {detail}",
            status.as_u16()
        )));
    }
    serde_json::from_slice(&bytes).map_err(|e| LlmError::Call(e.to_string()))
}

fn messages_json(messages: &[(String, String)]) -> Vec<Value> {
    messages
        .iter()
        .map(|(r, c)| json!({ "role": r, "content": c }))
        .collect()
}

/// = module.send(api_key, model, system, messages, base_url) của từng provider.
async fn send(
    cfg: &Resolved,
    system: &str,
    messages: &[(String, String)],
) -> Result<String, LlmError> {
    match cfg.provider.as_str() {
        "anthropic" => {
            if cfg.api_key.is_empty() {
                return Err(LlmError::Input("Thiếu API key Anthropic (Claude).".into()));
            }
            if cfg.model.is_empty() {
                return Err(LlmError::Input(
                    "Thiếu tên model Claude (vd claude-sonnet-5).".into(),
                ));
            }
            let base = std::env::var("ANTHROPIC_BASE_URL")
                .unwrap_or_else(|_| "https://api.anthropic.com".into());
            let body = json!({ "model": cfg.model, "max_tokens": 4096, "system": system, "messages": messages_json(messages) });
            let headers = [
                ("x-api-key", cfg.api_key.clone()),
                ("anthropic-version", "2023-06-01".to_string()),
            ];
            let data = post_json(
                &format!("{}/v1/messages", base.trim_end_matches('/')),
                &headers,
                &body,
                "Claude",
                600,
            )
            .await?;
            let parts: Vec<&str> = data["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str())
                .collect();
            let text = parts.join("\n").trim().to_string();
            if text.is_empty() {
                return Err(LlmError::Call(
                    "Claude không trả về nội dung văn bản.".into(),
                ));
            }
            Ok(text)
        }
        "gemini" => {
            if cfg.api_key.is_empty() {
                return Err(LlmError::Input("Thiếu API key Gemini.".into()));
            }
            if cfg.model.is_empty() {
                return Err(LlmError::Input(
                    "Thiếu tên model Gemini (vd gemini-2.5-flash).".into(),
                ));
            }
            let base = std::env::var("GOOGLE_GEMINI_BASE_URL")
                .unwrap_or_else(|_| "https://generativelanguage.googleapis.com".into());
            let contents: Vec<Value> = messages
                .iter()
                .map(|(r, c)| json!({ "role": if r == "assistant" { "model" } else { "user" }, "parts": [{ "text": c }] }))
                .collect();
            let mut body =
                json!({ "contents": contents, "generationConfig": { "maxOutputTokens": 4096 } });
            if !system.is_empty() {
                body["systemInstruction"] = json!({ "parts": [{ "text": system }] });
            }
            let url = format!(
                "{}/v1beta/models/{}:generateContent",
                base.trim_end_matches('/'),
                cfg.model
            );
            let data = post_json(
                &url,
                &[("x-goog-api-key", cfg.api_key.clone())],
                &body,
                "Gemini",
                600,
            )
            .await?;
            let text: String = data["candidates"][0]["content"]["parts"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|p| p["thought"] != json!(true))
                .filter_map(|p| p["text"].as_str())
                .collect();
            let text = text.trim().to_string();
            if text.is_empty() {
                return Err(LlmError::Call(
                    "Gemini không trả về nội dung văn bản.".into(),
                ));
            }
            Ok(text)
        }
        provider => {
            // DeepSeek và Cổng LLM: cùng định dạng OpenAI-compatible (POST /chat/completions).
            let label = label(provider);
            let base = match (provider, cfg.base_url.as_deref()) {
                ("deepseek", None | Some("")) => "https://api.deepseek.com".to_string(),
                (_, Some(b)) => b.to_string(),
                (_, None) => String::new(),
            };
            if base.is_empty() {
                return Err(LlmError::Input(format!("Thiếu Base URL của {label}.")));
            }
            if cfg.api_key.is_empty() {
                return Err(LlmError::Input(format!("Thiếu API key của {label}.")));
            }
            if cfg.model.is_empty() {
                return Err(LlmError::Input(format!("Thiếu tên model của {label}.")));
            }
            let base = base.trim_end_matches('/');
            let url = if base.ends_with("/chat/completions") {
                base.to_string()
            } else {
                format!("{base}/chat/completions")
            };
            let mut all = Vec::new();
            if !system.is_empty() {
                all.push(json!({ "role": "system", "content": system }));
            }
            all.extend(messages_json(messages));
            let body = json!({ "model": cfg.model, "messages": all, "stream": false });
            let data = post_json(
                &url,
                &[("authorization", format!("Bearer {}", cfg.api_key))],
                &body,
                label,
                60,
            )
            .await?;
            let text = data["choices"][0]["message"]["content"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_string();
            if text.is_empty() {
                return Err(LlmError::Call(format!(
                    "{label} không trả về nội dung văn bản."
                )));
            }
            Ok(text)
        }
    }
}

/// = send_for_feature(cfg, feature, messages): {text, provider, providerLabel, model[, presentation]}.
pub async fn send_for_feature(
    cfg: &Resolved,
    feature: &str,
    messages: &[(String, String)],
) -> Result<Value, String> {
    if !PROVIDER_KEYS.contains(&cfg.provider.as_str()) {
        return Err("Chưa cấu hình nhà cung cấp LLM nào. Mở menu ☰ → Cấu hình LLM.".into());
    }
    let text = send(cfg, crate::prompts::system_prompt(feature), messages)
        .await
        .map_err(LlmError::message)?;
    let mut out = json!({ "text": text, "provider": cfg.provider, "providerLabel": label(&cfg.provider), "model": cfg.model });
    if matches!(feature, "summary" | "explain" | "chat") {
        out["presentation"] = structured_presentation(&text);
    }
    Ok(out)
}

/// = test_provider(provider, api_key, model, base_url): một lời gọi rẻ để thử key/model.
pub async fn test_provider(cfg: &Resolved) -> Result<Value, LlmError> {
    if !PROVIDER_KEYS.contains(&cfg.provider.as_str()) {
        return Err(LlmError::Input(format!(
            "Provider LLM không hợp lệ: '{}'.",
            cfg.provider
        )));
    }
    let text = send(
        cfg,
        "Trả lời đúng 1 từ: OK",
        &[("user".into(), "Ping".into())],
    )
    .await?;
    Ok(json!({ "ok": true, "sample": text.chars().take(200).collect::<String>() }))
}

// ------------------------------------------------------------------ trình bày câu trả lời

/// Cắt theo ký tự như s[:n] của Python.
fn take(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// repr() của Python cho giá trị JSON (dùng khi str() gặp list/dict).
pub fn py_repr(v: &Value) -> String {
    match v {
        Value::Null => "None".into(),
        Value::Bool(b) => if *b { "True" } else { "False" }.into(),
        Value::Number(n) if n.is_f64() => n
            .as_f64()
            .map_or_else(|| n.to_string(), crate::store::py_float),
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let q = if s.contains('\'') && !s.contains('"') {
                '"'
            } else {
                '\''
            };
            let mut out = String::from(q);
            for c in s.chars() {
                match c {
                    '\\' => out.push_str("\\\\"),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\t' => out.push_str("\\t"),
                    c if c == q => {
                        out.push('\\');
                        out.push(c);
                    }
                    c if (c as u32) < 0x20 || c as u32 == 0x7f => {
                        out.push_str(&format!("\\x{:02x}", c as u32))
                    }
                    c => out.push(c),
                }
            }
            out.push(q);
            out
        }
        Value::Array(a) => format!("[{}]", a.iter().map(py_repr).collect::<Vec<_>>().join(", ")),
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, x)| format!("{}: {}", py_repr(&json!(k)), py_repr(x)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}
/// str(x) của Python cho giá trị JSON.
fn py_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => py_repr(other),
    }
}

static BACKTICK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`([^`]+)`").expect("regex"));
static BOLD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\*\*([^*]+)\*\*").expect("regex"));
static UNDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"__([^_]+)__").expect("regex"));
static HASHES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s{0,3}#{1,6}\s*").expect("regex"));
static BLANKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]+").expect("regex"));
static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^:?-{3,}:?$").expect("regex"));
static HEADING_START: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^#{1,4}\s+\d*\.?\s*").expect("regex"));
static HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(#{1,4})\s+(.+)$").expect("regex"));
static BULLET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[-*•]|\d+[.)])\s+(.+)$").expect("regex"));

/// = _clean_presentation_text
fn clean(text: &str) -> String {
    let t = BACKTICK.replace_all(text, "$1");
    let t = BOLD.replace_all(&t, "$1");
    let t = UNDER.replace_all(&t, "$1");
    let t = HASHES.replace(&t, "");
    let t = BLANKS.replace_all(&t, " ");
    t.trim_matches([' ', '\t', '\r', '\n', '-', '*'])
        .to_string()
}
fn table_cells(line: &str) -> Vec<String> {
    line.trim()
        .trim_matches('|')
        .split('|')
        .map(clean)
        .collect()
}
fn is_table_separator(line: &str) -> bool {
    line.trim()
        .trim_matches('|')
        .split('|')
        .all(|c| SEPARATOR.is_match(c.trim()))
}

/// re.sub(r"(?<!\n)(#{1,4}\s+\d*\.?\s*)", r"\n\1", text): xuống dòng trước tiêu đề markdown viết liền.
fn break_headings(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    let mut i = 0;
    let mut prev: Option<char> = None;
    while i < text.len() {
        if prev != Some('\n')
            && let Some(m) = HEADING_START.find(&text[i..])
        {
            out.push('\n');
            out.push_str(m.as_str());
            prev = m.as_str().chars().last();
            i += m.end();
            continue;
        }
        let c = text[i..].chars().next().unwrap_or('\0');
        out.push(c);
        prev = Some(c);
        i += c.len_utf8().max(1);
    }
    out
}

/// = _markdown_presentation(raw): câu trả lời dạng markdown -> khối section/table/text.
fn markdown_presentation(raw: &str) -> Value {
    let normalized = break_headings(&raw.replace("\r\n", "\n").replace('\r', "\n"));
    let lines: Vec<&str> = normalized
        .split('\n')
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let mut title = "Phân tích AI".to_string();
    let mut title_seen = false;
    let mut summary = String::new();
    let mut blocks: Vec<Value> = Vec::new();
    let mut section_title: Option<String> = None;
    let mut section_text: Vec<String> = Vec::new();
    let mut section_bullets: Vec<String> = Vec::new();
    let flush = |blocks: &mut Vec<Value>,
                 st: &mut Option<String>,
                 text: &mut Vec<String>,
                 bullets: &mut Vec<String>| {
        let joined = text
            .iter()
            .map(|l| clean(l))
            .collect::<Vec<_>>()
            .join(" ")
            .trim()
            .to_string();
        let items: Vec<String> = bullets
            .iter()
            .map(|b| clean(b))
            .filter(|b| !b.is_empty())
            .collect();
        if st.is_some() || !joined.is_empty() || !items.is_empty() {
            let t = st.clone().unwrap_or_else(|| {
                if blocks.is_empty() {
                    "Ý chính".into()
                } else {
                    "Chi tiết".into()
                }
            });
            blocks.push(json!({ "type": "section", "title": t, "text": joined, "bullets": items.into_iter().take(8).collect::<Vec<_>>() }));
        }
        *st = None;
        text.clear();
        bullets.clear();
    };
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        if let Some(h) = HEADING.captures(line) {
            flush(
                &mut blocks,
                &mut section_title,
                &mut section_text,
                &mut section_bullets,
            );
            let heading = clean(&h[2]);
            if !title_seen {
                let t = take(&heading, 160);
                if !t.is_empty() {
                    title = t;
                }
                title_seen = true;
            } else {
                section_title = Some(heading);
            }
            index += 1;
            continue;
        }
        if line.contains('|') && index + 1 < lines.len() && is_table_separator(lines[index + 1]) {
            flush(
                &mut blocks,
                &mut section_title,
                &mut section_text,
                &mut section_bullets,
            );
            let columns: Vec<String> = table_cells(line).into_iter().take(8).collect();
            let mut rows: Vec<Vec<String>> = Vec::new();
            index += 2;
            while index < lines.len()
                && lines[index].contains('|')
                && !is_table_separator(lines[index])
            {
                rows.push(
                    table_cells(lines[index])
                        .into_iter()
                        .take(columns.len())
                        .collect(),
                );
                index += 1;
            }
            rows.truncate(10);
            blocks.push(json!({ "type": "table", "title": section_title.take().unwrap_or_else(|| "Bảng số liệu".into()),
                "columns": columns, "rows": rows }));
            continue;
        }
        if let Some(b) = BULLET.captures(line) {
            section_bullets.push(b[1].to_string());
        } else {
            let c = clean(line);
            if !c.is_empty() {
                if summary.is_empty() {
                    summary = take(&c, 400);
                }
                if section_title.is_some()
                    || !section_text.is_empty()
                    || !section_bullets.is_empty()
                    || !blocks.is_empty()
                {
                    section_text.push(c);
                }
            }
        }
        index += 1;
    }
    flush(
        &mut blocks,
        &mut section_title,
        &mut section_text,
        &mut section_bullets,
    );
    if summary.is_empty()
        && let Some(first) = blocks.first()
    {
        let text = first.get("text").and_then(Value::as_str).unwrap_or("");
        summary = if !text.is_empty() {
            take(text, 400)
        } else {
            let bullets: Vec<&str> = first
                .get("bullets")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            take(&bullets.join(" "), 400)
        };
    }
    if blocks.is_empty() {
        let c = clean(raw);
        summary = take(&c, 400);
        blocks.push(json!({ "type": "text", "text": c }));
    }
    blocks.truncate(10);
    json!({ "title": title, "summary": summary, "blocks": blocks })
}

/// str.splitlines() của Python (tách cả \v \f \x1c-\x1e \x85    , \r\n là một).
fn splitlines(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut it = s.char_indices().peekable();
    while let Some((i, c)) = it.next() {
        if matches!(
            c,
            '\n' | '\r'
                | '\x0b'
                | '\x0c'
                | '\x1c'
                | '\x1d'
                | '\x1e'
                | '\u{85}'
                | '\u{2028}'
                | '\u{2029}'
        ) {
            out.push(&s[start..i]);
            let mut end = i + c.len_utf8();
            if c == '\r' && it.peek().is_some_and(|(_, n)| *n == '\n') {
                it.next();
                end += 1;
            }
            start = end;
        }
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

/// = _structured_presentation(text): JSON theo hợp đồng giao diện; không phải JSON thì đọc như markdown.
pub fn structured_presentation(text: &str) -> Value {
    let raw = text.trim();
    let mut candidate = raw.to_string();
    if candidate.starts_with("```") {
        let mut lines = splitlines(&candidate);
        if lines
            .first()
            .is_some_and(|l| l.trim_start().starts_with("```"))
        {
            lines.remove(0);
        }
        if lines.last().is_some_and(|l| l.trim() == "```") {
            lines.pop();
        }
        candidate = lines.join("\n").trim().to_string();
    }
    let Ok(Value::Object(value)) = serde_json::from_str::<Value>(&candidate) else {
        return markdown_presentation(raw);
    };
    let text_or = |k: &str, d: &str| {
        if truthy(value.get(k)) {
            py_text(&value[k])
        } else {
            d.to_string()
        }
    };
    let blocks: Vec<Value> = match value.get("blocks") {
        Some(Value::Array(b)) => b
            .iter()
            .take(10)
            .filter(|x| x.is_object())
            .cloned()
            .collect(),
        _ => Vec::new(),
    };
    json!({ "title": take(&text_or("title", "Phân tích AI"), 160), "summary": take(&text_or("summary", ""), 4000), "blocks": blocks })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_like_python() {
        // Kết quả của llm_client._structured_presentation (Python 3.11).
        let v = structured_presentation(
            "# Tiêu đề\nĐoạn **đậm** `mã`\n## Phần 2\n- ý a\n- ý b\n| A | B |\n|---|:---:|\n| 1 | 2 |\nCuối",
        );
        assert_eq!(
            v,
            json!({"title": "Tiêu đề", "summary": "Đoạn đậm mã", "blocks": [
                {"type": "section", "title": "Phần 2", "text": "", "bullets": ["ý a", "ý b"]},
                {"type": "table", "title": "Bảng số liệu", "columns": ["A", "B"], "rows": [["1", "2"]]},
                {"type": "section", "title": "Chi tiết", "text": "Cuối", "bullets": []}]})
        );
        assert_eq!(break_headings("a\n## x"), "a\n#\n# x");
        assert_eq!(break_headings("xem ## 1. Mục"), "xem \n## 1. Mục");
        let fenced = structured_presentation(
            "```json\n{\"title\": 5, \"summary\": \"s\", \"blocks\": [1, {\"type\": \"text\"}]}\n```",
        );
        assert_eq!(
            fenced,
            json!({"title": "5", "summary": "s", "blocks": [{"type": "text"}]})
        );
        assert_eq!(
            structured_presentation("chỉ chữ"),
            json!({"title": "Phân tích AI", "summary": "chỉ chữ", "blocks": [{"type": "text", "text": "chỉ chữ"}]})
        );
        assert_eq!(
            py_repr(&json!({"a": [1, "it's", null, true, 2.5]})),
            "{'a': [1, \"it's\", None, True, 2.5]}"
        );
    }
}
